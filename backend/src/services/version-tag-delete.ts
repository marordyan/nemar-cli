import { z } from "zod";
import { toVersionTag } from "../../../shared/contract/version.js";
import { auditLogStatement } from "../db/audit-log";
import type { Bindings } from "../types/bindings";
import { getDatasetsToken } from "./github-auth";
import { GITHUB_API, ORG_NAME, errText, ghHeaders } from "./github/shared";
import { publicationEvidence, readPublicationFacts } from "./publication-evidence";
import { archiveKey, deleteObjects, headArchiveKey, s3OptionsFromEnv } from "./s3";
import { loadStorageRoot } from "./storage-root.js";

export const VERSION_TAG = /^v\d+\.\d+\.\d+$/;
const TAG_REF_PREFIX = "refs/tags/";
const MAX_TAGS = 20;

type Tag = { tag: string; commit: string | null; release_id: number | null };
type Archive = { key: string; present: boolean };
type Stage = "release" | "tag" | "archive";
type StageStatus = "deleted" | "absent" | "failed" | "not_run";
type Options =
  | { dryRun: true; tag?: string }
  | { dryRun: false; tag: string; reason: string; actorUserId: number };

async function checkDeletionAllowed(db: D1Database, datasetId: string) {
  try {
    const facts = await readPublicationFacts(db, datasetId);
    if (!facts) return { status: 404, body: { error: "dataset_not_found" } } as const;
    const evidence = publicationEvidence(facts);
    if (evidence.length) {
      return { status: 409, body: { error: "dataset_published", evidence } } as const;
    }
    if (facts.approving) {
      return { status: 409, body: { error: "publication_underway" } } as const;
    }
  } catch (error) {
    console.error(`[version-tag-delete] D1 query failed for ${datasetId}:`, error);
    return { status: 503, body: { error: "Database unavailable" } } as const;
  }
}

async function githubHttpError(response: Response): Promise<Error> {
  const body = await response.text().catch(() => "");
  return new Error(`HTTP ${response.status}: ${body.slice(0, 300)}`.trim());
}

async function readGitHub<T>(
  request: (path: string) => Promise<Response>,
  path: string,
  schema: z.ZodType<T>,
): Promise<T | null> {
  const response = await request(path);
  if (response.status === 404) return null;
  if (response.status !== 200) throw await githubHttpError(response);
  return schema.parse(await response.json());
}

export async function deleteVersionTag(env: Bindings, datasetId: string, options: Options) {
  const refusal = await checkDeletionAllowed(env.DB, datasetId);
  if (refusal) return refusal;

  const base = `${GITHUB_API()}/repos/${ORG_NAME}/${encodeURIComponent(datasetId)}`;
  let headers: Record<string, string>;
  // workerd supports manual redirects. The read and delete status checks reject any 3xx.
  const request = (path: string, method = "GET") =>
    fetch(base + path, { method, headers, redirect: "manual" });
  const tags: Tag[] = [];
  try {
    headers = ghHeaders(await getDatasetsToken(env));
    let names: string[];
    if (options.tag) {
      names = [options.tag];
    } else {
      const refs = await readGitHub(
        request,
        "/git/matching-refs/tags/v?per_page=100",
        z.array(z.object({ ref: z.string() })),
      );
      names = (refs ?? [])
        .filter(({ ref }) => ref.startsWith(TAG_REF_PREFIX))
        .map(({ ref }) => ref.slice(TAG_REF_PREFIX.length))
        .filter((name) => VERSION_TAG.test(name));
      if (names.length > MAX_TAGS) {
        return { status: 409, body: { error: "too_many_tags" } } as const;
      }
    }
    for (const tag of names) {
      const commit = await readGitHub(
        request,
        `/commits/refs/tags/${tag}`,
        z.object({ sha: z.string().min(1) }),
      );
      const release = await readGitHub(
        request,
        `/releases/tags/${tag}`,
        z.object({ id: z.number().int().positive() }),
      );
      tags.push({ tag, commit: commit?.sha ?? null, release_id: release?.id ?? null });
    }
  } catch (error) {
    return { status: 502, body: { error: "github_unreadable", detail: errText(error) } } as const;
  }

  let archive: Archive | null = null;
  const s3 = s3OptionsFromEnv(env);
  if (options.tag) {
    try {
      const root = await loadStorageRoot(env.DB, datasetId);
      const key = archiveKey(root, toVersionTag(options.tag.slice(1)));
      archive = { key, present: await headArchiveKey(s3, key) };
    } catch (error) {
      return { status: 502, body: { error: "s3_unreadable", detail: errText(error) } } as const;
    }
  }
  const result = { dataset_id: datasetId, dry_run: options.dryRun, tags, archive };
  if (options.dryRun) return { status: 200, body: result } as const;

  const [tag] = tags;
  const stages: Record<Stage, StageStatus> = {
    release: "not_run",
    tag: "not_run",
    archive: "not_run",
  };
  const removeGitHub = async (path: string) => {
    const response = await request(path, "DELETE");
    if (response.status !== 204) throw await githubHttpError(response);
  };
  const deletions: [Stage, (() => Promise<void>) | null][] = [
    ["release", tag.release_id === null ? null : () => removeGitHub(`/releases/${tag.release_id}`)],
    ["tag", tag.commit === null ? null : () => removeGitHub(`/git/refs/tags/${tag.tag}`)],
    [
      "archive",
      archive?.present
        ? async () => {
            const deleted = await deleteObjects(s3, [archive.key]);
            if (deleted.deleted !== 1 || deleted.failed.length) {
              throw new Error(deleted.failed[0]?.error ?? "S3 did not confirm deletion");
            }
          }
        : null,
    ],
  ];
  let blocked: Awaited<ReturnType<typeof checkDeletionAllowed>>;
  let failure: string | undefined;
  for (const [stage, remove] of deletions) {
    if (!remove) {
      stages[stage] = "absent";
      continue;
    }
    // Publication can advance during a GitHub or S3 round trip.
    blocked = await checkDeletionAllowed(env.DB, datasetId);
    if (blocked) break;
    try {
      await remove();
      stages[stage] = "deleted";
    } catch (error) {
      stages[stage] = "failed";
      failure = `${stage}_delete_failed: ${errText(error)}`;
      break;
    }
  }

  let warning: string | undefined;
  try {
    await auditLogStatement(env.DB, {
      userId: options.actorUserId,
      action: "version_tag_deleted",
      resourceType: "dataset",
      resourceId: datasetId,
      details: JSON.stringify({
        reason: options.reason,
        tag: tag.tag,
        commit: tag.commit,
        release_id: tag.release_id,
        archive_key: archive?.key,
        stages,
      }),
    }).run();
  } catch (error) {
    warning = `Audit write failed: ${errText(error)}`;
  }
  if (blocked) return { status: blocked.status, body: { ...blocked.body, stages, warning } };
  const body = { ...result, stages, warning };
  if (failure) return { status: 502, body: { ...body, error: failure } } as const;
  return { status: 200, body } as const;
}
