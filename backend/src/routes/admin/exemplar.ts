/**
 * Admin routes: staging exemplar datasets (epic #923, Phase 5).
 *
 * A curated fleet of xx-prefixed "exemplar" copies of real datasets that pass
 * through the full publish / DOI / reindex pipeline on the staging environment
 * (test.nemar.org). These endpoints are the FIRST writers of `is_exemplar=1`;
 * they 403 in production so a prod D1 row can never carry the flag — the Phase 4
 * visibility carve-outs rely on that invariant (see services/exemplar.ts).
 * Modeled on routes/admin/imports.ts (repo-create -> D1-insert -> rollback).
 */

import { z } from "zod";
import type { DatasetSource } from "../../../../shared/contract/dataset.js";
import { auditLogStatement } from "../../db/audit-log";
import { zValidator } from "../../middleware/validator";
import { isAnonymous } from "../../services/anonymity";
import type { DataCiteEnrichment } from "../../services/datacite";
import {
  buildOrcidEnrichment,
  createConceptDoi as dispatchCreateConceptDoi,
} from "../../services/doi";
import { isNonProductionEnv } from "../../services/environment";
import { type GitHubRepo, createRepository, deleteRepository } from "../../services/github";
import { getDatasetsToken } from "../../services/github-auth";
import { ORG_NAME } from "../../services/github/shared";
import { extractRepoName, readRepoMetadata } from "../../services/repo-metadata";
import { requiresUploaderName, resolveOwnerIdentity } from "../../services/uploader-identity";
import type { AdminRouter } from "./shared";

/** Exemplar id band xx099900-xx099999 (canonical 8-char id: xx + 6 digits). */
export const EXEMPLAR_ID_RE = /^xx0999\d{2}$/;
/** Source dataset the exemplar is cloned from (an nm/on dataset). */
const SOURCE_ID_RE = /^(nm|on)\d{6}$/;
/** An OpenNeuro dataset id, the `ds` a mirror names. */
const MIRROR_RE = /^ds\d{6}$/;

/**
 * What an exemplar's row records as its source, always a member of `datasetSourceSchema` so the
 * `source` facet can match it (#1441). An ordinary exemplar records the NEMAR dataset it was cloned
 * from (`nemar`, `source_id` the nm/on id); `is_exemplar = 1` is what marks the row as a copy.
 * Rows written before that carried `nemar-exemplar`, outside the enum; migration 0173 rewrote them.
 * A mirror rehearsal fixture (`mirror`, ADR 0111's Phase 6 amendment) records what a re-pull reads: `openneuro`, and the `ds`
 * it mirrors, which must be the one its `on` source mirrors (`on004362` mirrors `ds004362`); the id
 * it was cloned from then lives in the audit row. Null when the pair is not one: an `nm` source
 * mirrors nothing.
 */
export function exemplarSource(args: {
  source_id: string;
  mirror?: string;
}): { source: Extract<DatasetSource, "nemar" | "openneuro">; source_id: string } | null {
  if (args.mirror === undefined) return { source: "nemar", source_id: args.source_id };
  if (!MIRROR_RE.test(args.mirror) || args.source_id !== `on${args.mirror.slice(2)}`) return null;
  return { source: "openneuro", source_id: args.mirror };
}

/**
 * The 409 code for an id that already holds a row which is not an exemplar of the requested source
 * (#955). The CLI resumes an earlier attempt on a plain "already exists" 409, so this one has to be
 * told apart: resuming on it would mix two datasets in one exemplar. The CLI declares the same
 * string (`src/lib/exemplar-clone.ts`), and a test keeps the two equal.
 */
export const EXEMPLAR_SOURCE_MISMATCH = "exemplar_source_mismatch";

/**
 * Whether an existing row is the exemplar this request would create: `is_exemplar = 1` and the
 * source the request records. A NULL source or source_id is not counted against it, so a row
 * written before those columns were filled is still resumable. Pure, for the test.
 */
export function isSameExemplar(
  row: { is_exemplar: number | null; source: string | null; source_id: string | null },
  recorded: { source: string; source_id: string },
): boolean {
  if (row.is_exemplar !== 1) return false;
  if (row.source !== null && row.source !== recorded.source) return false;
  if (row.source_id !== null && row.source_id !== recorded.source_id) return false;
  return true;
}

export function registerExemplarRoutes(admin: AdminRouter): void {
  const createExemplarSchema = z.object({
    dataset_id: z
      .string()
      .regex(EXEMPLAR_ID_RE, "Exemplar id must be in the xx099900-xx099999 band"),
    source_id: z
      .string()
      .regex(SOURCE_ID_RE, "source_id must be an nm/on dataset id (e.g. nm000132)"),
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().optional(),
    /**
     * RETIRED (#1434, ADR 0068). Still declared, and REFUSED when present.
     *
     * It created the fleet's standing ANONYMOUS deposit (#1407), which lived at
     * xx099907 until this field's premise was withdrawn: `xx` publishes only
     * through the exemplar exception, so an anonymous exemplar can take no
     * publish path at all. A row created with this flag was permanently
     * unpublishable, and its refusal read "Cannot publish sandbox datasets",
     * which names the band rather than the anonymity term that actually fired.
     * The standing anonymous deposit is now `nm099998`, a reserved `nm` id
     * built through the normal upload path.
     *
     * Declared rather than deleted BECAUSE the answer must not be silent. Zod
     * strips an unknown key, so removing the field outright would take
     * `anonymous: true` from a caller who means it, create a NAMED exemplar,
     * and report success. That is the same failure `invalid_anonymous` refuses
     * on the publication route: someone who asked to be concealed must never be
     * told yes and published under their own name. `scripts/exemplar-fleet.json`
     * and its loader refuse the key the same way (#1433).
     *
     * The constraint the original rationale described is still real, and is why
     * this cannot be softened into "create it, then flip it": `anonymous = 1` is
     * only unconditionally legal at INSERT, while `first_published_at` is NULL
     * and migration 0085's triggers allow it. An exemplar that has been through
     * the normal publish-and-mint flow can never be made anonymous again.
     */
    anonymous: z.literal(true).optional(),
    /**
     * A mirror rehearsal fixture (ADR 0111's Phase 6 amendment): the `ds` the `on` source mirrors.
     * The row then says `source = 'openneuro'` and `source_id = <ds>`, which is what a re-pull
     * reads, so an upstream re-pull can be rehearsed on an `xx` id on staging. Nothing else of an
     * exemplar changes: it is staging-only like every exemplar, and it publishes, as every exemplar
     * does, only through the exemplar exception.
     */
    mirror: z
      .string()
      .regex(MIRROR_RE, "mirror must be an OpenNeuro dataset id (e.g. ds004362)")
      .optional(),
  });

  /**
   * POST /admin/datasets/exemplar
   *
   * Create a staging exemplar: a private nemarDatasets/<xx> repo + a D1 row with
   * is_exemplar=1. The CLI clone tool then copies data into the dev bucket and
   * publishes. 403 in production (staging-only fleet).
   */
  admin.post("/datasets/exemplar", zValidator("json", createExemplarSchema), async (c) => {
    // is_exemplar=1 must never exist in a production D1 (Phase 4 gate invariant).
    if (!isNonProductionEnv(c.env)) {
      return c.json(
        {
          error: "Exemplar creation is disabled in production",
          message:
            "Exemplar (xx099900-xx099999) datasets are a staging-only fleet; create them on the dev/test worker.",
        },
        403,
      );
    }

    const { dataset_id, source_id, name, description, anonymous, mirror } = c.req.valid("json");

    // Refused before anything is created (#1434): no GitHub repository, no row,
    // nothing to roll back. See the field's declaration for why it is refused
    // rather than deleted.
    if (anonymous) {
      return c.json(
        {
          error: "exemplar_anonymous_retired",
          message:
            "An exemplar can no longer be created anonymous. The `xx` band publishes only through the exemplar exception, so an anonymous exemplar could take no publish path at all and was permanently stuck. The standing anonymous deposit is nm099998, built through the normal upload path (ADR 0068).",
        },
        400,
      );
    }

    // A mirror fixture names the `ds` its `on` source mirrors; any other pair is refused here,
    // before anything is created.
    const recorded = exemplarSource({ source_id, ...(mirror !== undefined ? { mirror } : {}) });
    if (!recorded) {
      return c.json(
        {
          error: "exemplar_mirror_mismatch",
          message: `A mirror fixture is cloned from the on dataset that mirrors ${mirror}, on${mirror?.slice(2)}; ${source_id} is not it.`,
        },
        400,
      );
    }

    const db = c.env.DB;
    const adminUser = c.get("user");
    const displayName = name || `[TEST COPY] ${source_id}`;

    const existing = await db
      .prepare("SELECT is_exemplar, source, source_id FROM datasets WHERE dataset_id = ?")
      .bind(dataset_id)
      .first<{ is_exemplar: number | null; source: string | null; source_id: string | null }>();
    if (existing) {
      // An earlier attempt's row of this same exemplar: the CLI resumes it (#955). Anything else
      // must not be resumed, so it gets its own code.
      if (!isSameExemplar(existing, recorded)) {
        return c.json(
          {
            error: EXEMPLAR_SOURCE_MISMATCH,
            message: `Dataset ${dataset_id} already exists and is not an exemplar of ${source_id}${mirror !== undefined ? ` mirroring ${mirror}` : ""}: it is ${existing.is_exemplar === 1 ? "an exemplar" : "not an exemplar"}, source ${existing.source ?? "unrecorded"} ${existing.source_id ?? "unrecorded"}.`,
          },
          409,
        );
      }
      return c.json({ error: `Dataset ${dataset_id} already exists` }, 409);
    }

    const pat = await getDatasetsToken(c.env);
    let githubRepo: GitHubRepo;
    try {
      githubRepo = await createRepository(
        dataset_id,
        `${displayName} - NEMAR staging exemplar (cloned from ${source_id})`,
        true,
        pat,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("already exists")) {
        return c.json({ error: `GitHub repo nemarDatasets/${dataset_id} already exists` }, 409);
      }
      console.error("Failed to create GitHub repo for exemplar:", error);
      return c.json({ error: `Failed to create GitHub repository: ${msg}` }, 500);
    }

    try {
      await db
        .prepare(
          `INSERT INTO datasets (dataset_id, name, description, owner_user_id, github_repo, is_sandbox, is_exemplar, visibility, anonymous, source, source_id, last_activity_at)
           VALUES (?, ?, ?, ?, ?, 1, 1, 'private', ?, ?, ?, datetime('now'))`,
        )
        .bind(
          dataset_id,
          displayName,
          description || null,
          adminUser.id,
          githubRepo.full_name,
          // Always 0: the only path that set it is refused above. Written as a
          // literal rather than dropped from the statement so the column stays
          // visible at the one place it could ever have been set.
          0,
          recorded.source,
          recorded.source_id,
        )
        .run();
    } catch (error) {
      console.error("Failed to insert exemplar record:", error);
      const dbMsg = error instanceof Error ? error.message : String(error);
      try {
        await deleteRepository(dataset_id, pat);
      } catch (cleanupErr) {
        console.error("Failed to clean up GitHub repo after D1 failure:", cleanupErr);
        // Record the orphan durably. `exemplar create --all` runs unattended and
        // continues past a failed entry, so an orphaned repo with no dataset row
        // would otherwise be discoverable only by reading Worker logs. Writing it
        // to audit_log makes it queryable later. Best-effort by necessity: D1 is
        // already misbehaving on this path, so a failure here must not mask the
        // 500 the caller needs to see.
        try {
          await auditLogStatement(db, {
            userId: adminUser.id,
            action: "exemplar_create_orphaned_repo",
            details: JSON.stringify({
              dataset_id,
              source_id,
              github_repo: `${ORG_NAME}/${dataset_id}`,
              d1_error: dbMsg,
              cleanup_error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
            }),
          }).run();
        } catch (auditErr) {
          console.error(`Failed to audit-log orphaned repo for ${dataset_id}:`, auditErr);
        }
        return c.json(
          {
            error: `Failed to create exemplar record: ${dbMsg}. GitHub repo ${ORG_NAME}/${dataset_id} was created but could not be cleaned up. Manual deletion required.`,
          },
          500,
        );
      }
      return c.json({ error: `Failed to create exemplar record: ${dbMsg}` }, 500);
    }

    try {
      await auditLogStatement(db, {
        userId: adminUser.id,
        action: "exemplar_created",
        details: JSON.stringify({
          dataset_id,
          source_id,
          name: displayName,
          ...(mirror !== undefined ? { mirror } : {}),
        }),
      }).run();
    } catch (err) {
      console.error(`Failed to write audit log for exemplar ${dataset_id}:`, err);
    }

    return c.json(
      {
        dataset_id,
        name: displayName,
        github_repo: githubRepo.full_name,
        source: recorded.source,
        source_id: recorded.source_id,
        cloned_from: source_id,
      },
      201,
    );
  });

  /**
   * POST /admin/datasets/:id/exemplar/remint-dois
   *
   * Idempotent EZID re-mint of an exemplar's concept DOI (sandbox shoulder).
   * EZID identifiers are deterministic and the client tolerates "already
   * exists", so re-running recovers from a reset EZID sandbox or a drifted
   * _target. Version DOIs re-mint through the normal publish/version-doi flow.
   * 403 in production.
   */
  admin.post("/datasets/:id/exemplar/remint-dois", async (c) => {
    if (!isNonProductionEnv(c.env)) {
      return c.json({ error: "Exemplar DOI re-mint is disabled in production" }, 403);
    }
    const datasetId = c.req.param("id");
    const db = c.env.DB;
    if (!EXEMPLAR_ID_RE.test(datasetId)) {
      return c.json({ error: "Not an exemplar id (xx099900-xx099999)" }, 400);
    }

    const dataset = await db
      .prepare(
        `SELECT d.dataset_id, d.name, d.description, d.github_repo, d.concept_doi, d.is_exemplar,
                d.anonymous,
                u.username as owner_username, u.orcid as owner_orcid,
                u.given_name as owner_given_name, u.family_name as owner_family_name
         FROM datasets d JOIN users u ON d.owner_user_id = u.id WHERE d.dataset_id = ?`,
      )
      .bind(datasetId)
      .first<{
        dataset_id: string;
        name: string;
        description: string | null;
        github_repo: string | null;
        concept_doi: string | null;
        is_exemplar: number | null;
        anonymous: number | null;
        owner_username: string;
        owner_orcid: string | null;
        owner_given_name: string | null;
        owner_family_name: string | null;
      }>();
    if (!dataset) {
      return c.json({ error: "Dataset not found" }, 404);
    }
    if (dataset.is_exemplar !== 1) {
      return c.json({ error: "Not an exemplar dataset" }, 400);
    }

    // Assemble metadata like the concept-DOI route, then re-mint (sandbox).
    // One resolve, threaded to both the enrichment and the mint options.
    const uploader = resolveOwnerIdentity(dataset);
    let bidsDescription: Record<string, unknown> | undefined;
    let repoEnrichment: DataCiteEnrichment | undefined;
    if (dataset.github_repo) {
      const repoName = extractRepoName(dataset.github_repo);
      if (repoName) {
        const baseEnrichment = buildOrcidEnrichment(undefined, uploader);
        const repoMeta = await readRepoMetadata(
          repoName,
          await getDatasetsToken(c.env),
          baseEnrichment,
          dataset.name,
        );
        bidsDescription = repoMeta.bidsDescription;
        repoEnrichment = repoMeta.enrichment;
      }
    }

    try {
      const result = await dispatchCreateConceptDoi(
        {
          provider: "ezid",
          datasetId,
          datasetName: dataset.name,
          datasetDescription: dataset.description,
          githubRepo: dataset.github_repo,
          bidsDescription,
          enrichment: repoEnrichment,
          uploader,
          // Exemplars are exempt: their owner row is an admin/service account
          // and they mint on the EZID sandbox shoulder (requiresUploaderName).
          uploaderRequired: requiresUploaderName(dataset),
          // #1409: an anonymous row re-minted by the same maintenance command
          // as every other one is the shortest path from a concealed deposit
          // to a permanent DataCite record naming its depositor. The flag is
          // read from the ROW, so it holds whether or not the fleet declares
          // an anonymous entry -- and since #1433 it declares none, which is
          // why this is written as a general rule about anonymous rows rather
          // than about one named fixture. `resolveOwnerIdentity` above
          // reads the real name, ORCID and username straight off the joined
          // `users` row; without this flag they would be minted as the curator
          // and the identifier advertised as public.
          anonymousDeposit: isAnonymous(dataset),
          sandbox: true,
        },
        {
          EZID_USERNAME: c.env.EZID_USERNAME,
          EZID_PASSWORD: c.env.EZID_PASSWORD,
          EZID_SANDBOX_USERNAME: c.env.EZID_SANDBOX_USERNAME,
          EZID_SANDBOX_PASSWORD: c.env.EZID_SANDBOX_PASSWORD,
          ZENODO_API_KEY: c.env.ZENODO_API_KEY,
          ZENODO_SANDBOX_API_KEY: c.env.ZENODO_SANDBOX_API_KEY,
          FRONTEND_URL: c.env.FRONTEND_URL,
          DATASET_LANDING_BASE_URL: c.env.DATASET_LANDING_BASE_URL,
        },
      );
      await db
        .prepare(
          // ezid_identifier/doi_provider are no longer stored (#1182):
          // the identifier derives from concept_doi and EZID is the sole
          // provider (ADR 0007).
          "UPDATE datasets SET concept_doi = ?, ezid_status = ?, updated_at = datetime('now') WHERE dataset_id = ?",
        )
        .bind(result.doi, result.status, datasetId)
        .run();
      return c.json(
        {
          dataset_id: datasetId,
          concept_doi: result.doi,
          status: result.status,
          warnings: result.warnings,
        },
        200,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`Failed to re-mint exemplar DOIs for ${datasetId}:`, error);
      return c.json({ error: `Failed to re-mint DOIs: ${msg}` }, 500);
    }
  });
}
