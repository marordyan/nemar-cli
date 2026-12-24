import { z } from "zod";
import { sifFileNameForDigest } from "../../../../shared/contract/compute-launch.js";
import {
  COMPUTE_IMAGE_DIGEST_RE,
  PIPELINE_RELEASE_LABEL_RE,
  PipelineCanarySettingsSchema,
  PipelineRecomputeSchema,
} from "../../../../shared/contract/compute.js";
import { isoDateTime } from "../../../../shared/contract/iso-datetime.js";
import {
  MANIFEST_V1,
  PIPELINE_RELEASE_PREFIX,
  detectManifestFormat,
  releaseDiffView,
} from "../../../../shared/contract/pipeline-release.js";
import { AUDIT_LOG_INSERT_SQL } from "../../db/audit-log.js";
import {
  dispatchPipelineJob,
  pipelineDryRun,
  syncPipelineStamps,
} from "../../services/compute-pipeline.js";
import { POLICY_NOTE_MAX, getPolicy, waitingRevokedJobs } from "../../services/compute-policy.js";
import { candidateRelease } from "../../services/pipeline-release-resolve.js";
import {
  RELEASE_ERRORS,
  ReleaseRefusal,
  admitRelease,
  canaryVerdict,
  clearRelease,
  currentManifest,
  pointerHistory,
  pointerOf,
  promoteRelease,
  readReleaseObject,
  releaseBucket,
  revokeRelease,
  rollbackRelease,
  setCandidate,
} from "../../services/pipeline-release.js";
import { type Ctx, fail, readJson, requireOwner } from "./compute.js";
import type { AdminRouter } from "./shared.js";

const digest = z.string().regex(COMPUTE_IMAGE_DIGEST_RE);
const apply = z.boolean().optional();
const admitBody = z
  .object({
    image: z.string(),
    manifest: z.string(),
    release: z.string().optional(),
    flavor: z.enum(["cpu", "cuda"]).optional(),
    sif_digest: z.string().optional(),
    admitted_by: z.literal("workflow").optional(),
    run_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    apply,
  })
  .strict()
  .refine(({ admitted_by, run_id }) => (admitted_by === undefined) === (run_id === undefined));
const requireOwnerForLegacy: typeof requireOwner = async (c, next) => {
  if (c.get("user").role !== "owner") {
    const raw = await readJson(c);
    const manifest = raw && typeof raw === "object" && "manifest" in raw ? raw.manifest : null;
    if (typeof manifest !== "string" || detectManifestFormat(manifest) !== MANIFEST_V1)
      return requireOwner(c, next);
  }
  await next();
};
const changeBody = z
  .object({ note: z.string().min(1).max(POLICY_NOTE_MAX).optional(), apply })
  .strict();
const applyBody = z.object({ apply }).strict();
const candidateBody = changeBody.extend({
  canary: PipelineCanarySettingsSchema.optional(),
  accept: z.boolean().optional(),
});
const promoteBody = changeBody.extend({
  cuda: digest,
  cpu: digest.optional(),
  accept: z.boolean().optional(),
  recompute: z.unknown().optional(),
});
const listMetadata = z.object({
  release: z.string().regex(PIPELINE_RELEASE_LABEL_RE),
  flavor: z.enum(["cuda", "cpu"]),
  admitted_at: isoDateTime(),
});
// The installed R2ListOptions omits the binding's metadata selector.
const listOptions = {
  prefix: PIPELINE_RELEASE_PREFIX,
  include: ["customMetadata"],
  limit: 1000,
};
async function listReleases(bucket: R2Bucket) {
  const releases = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ ...listOptions, cursor });
    for (const { key, customMetadata } of page.objects) {
      const id = digest.safeParse(`sha256:${key.slice(PIPELINE_RELEASE_PREFIX.length, -5)}`);
      const metadata = listMetadata.safeParse(customMetadata);
      if (id.success && key.endsWith(".json") && metadata.success)
        releases.push({ digest: id.data, ...metadata.data });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  releases.sort(
    (a, b) => b.admitted_at.localeCompare(a.admitted_at) || a.digest.localeCompare(b.digest),
  );
  return {
    releases: releases.slice(0, listOptions.limit),
    truncated: releases.length > listOptions.limit,
  };
}

async function answer(c: Ctx, run: () => Promise<object>) {
  try {
    return c.json(await run());
  } catch (err) {
    if (err instanceof ReleaseRefusal) {
      return c.json(
        { code: err.code, error: err.message, ...err.details },
        RELEASE_ERRORS[err.code].status,
      );
    }
    return fail(c, err);
  }
}

function write<T>(schema: z.ZodType<T>, run: (c: Ctx, input: T) => Promise<object>) {
  return (c: Ctx) =>
    answer(c, async () => {
      const parsed = schema.safeParse(await readJson(c));
      if (!parsed.success) throw new ReleaseRefusal("invalid_body");
      return run(c, parsed.data);
    });
}

function pathDigest(c: Ctx) {
  const id = digest.safeParse(c.req.param("digest"));
  if (!id.success) throw new ReleaseRefusal("invalid_digest");
  return id.data;
}

async function runCanary(c: Ctx, requested: { apply?: boolean }) {
  const id = pathDigest(c);
  const image_file = sifFileNameForDigest(id);
  if (image_file === null) throw new ReleaseRefusal("invalid_digest");
  const { policy } = await getPolicy(c.env.DB);
  const { canary } = policy.pipelines;
  if (!canary) throw new ReleaseRefusal("no_canary_policy");
  const release = await candidateRelease(c.env, policy, id);
  if (release.kind === "refused") throw new ReleaseRefusal(release.word);
  const actor = { kind: "admin", userId: c.get("user").id } as const;
  if (requested.apply) {
    await syncPipelineStamps(c.env);
    await c.env.DB.prepare(AUDIT_LOG_INSERT_SQL)
      .bind(actor.userId, "compute.release.canary", "compute_release", id, null)
      .run();
  }
  const pairs = [];
  let stopped = false;
  for (const datasetId of new Set(canary.datasets)) {
    for (const recipe of new Set(canary.recipes)) {
      if (stopped) {
        pairs.push({ dataset_id: datasetId, recipe, result: "not_tried" });
        continue;
      }
      let result = "recipe_not_in_release";
      let job_id: string | undefined;
      if (Object.hasOwn(release.manifest.recipes, recipe)) {
        const input = {
          datasetId,
          recipe,
          input: canary.input,
          executor: "runner",
          releaseDigest: id,
        } as const;
        if (requested.apply) {
          // The rerun claim atomically uses the latest success, or makes an ordinary claim if none exists.
          try {
            const run = await dispatchPipelineJob(c.env, { ...input, actor, rerun: true });
            result = run.ok ? run.submit : run.code;
            if (run.ok) job_id = run.jobId;
          } catch (err) {
            console.error(
              `[admin/compute-release] canary_dispatch_failed class=${err instanceof Error ? err.name : typeof err}`,
            );
            result = "run_failed";
            stopped = true;
          }
        } else {
          const dry = await pipelineDryRun(c.env, input);
          result = !dry.ok ? dry.code : (dry.blocked?.code ?? "would_dispatch");
        }
      }
      pairs.push({ dataset_id: datasetId, recipe, result, job_id });
    }
  }
  return { dry_run: requested.apply !== true, image_file, stopped, pairs };
}

export function registerComputeReleaseRoutes(admin: AdminRouter): void {
  admin.post(
    "/compute/releases",
    requireOwnerForLegacy,
    write(admitBody, (c, input) =>
      admitRelease(c.env, {
        ref: input.image,
        manifestRaw: input.manifest,
        release: input.release,
        flavor: input.flavor,
        sifDigest: input.sif_digest,
        runId: input.run_id,
        apply: input.apply,
        userId: c.get("user").id,
      }),
    ),
  );
  admin.get("/compute/releases", (c) =>
    answer(c, async () => {
      const [current, history, { releases, truncated }] = await Promise.all([
        getPolicy(c.env.DB),
        pointerHistory(c.env.DB),
        listReleases(releaseBucket(c.env)),
      ]);
      const withVerdicts = await Promise.all(
        releases.map(async (entry, index) => {
          if (index >= 20) return { ...entry, verdict: "not_read" };
          const reading = await readReleaseObject(c.env, entry.digest, true);
          if (!reading?.ok) return { ...entry, verdict: "unavailable" };
          const { verdict } = await canaryVerdict(
            c.env,
            entry.digest,
            current.policy,
            reading.manifest,
          );
          return { ...entry, verdict };
        }),
      );
      return {
        current: pointerOf(current.policy),
        releases: withVerdicts,
        history,
        truncated,
      };
    }),
  );
  admin.get("/compute/releases/:digest", (c) =>
    answer(c, async () => {
      const id = pathDigest(c);
      const [reading, { policy }] = await Promise.all([
        readReleaseObject(c.env, id, true),
        getPolicy(c.env.DB),
      ]);
      const waiting_revoked_jobs = await waitingRevokedJobs(
        c.env.DB,
        policy.pipelines.revoked?.includes(id) ? [id] : [],
      );
      if (reading === null) throw new ReleaseRefusal("release_unknown", { waiting_revoked_jobs });
      if (!reading.ok)
        return {
          object: reading.object,
          verification: reading.word === "release_tampered" ? "tampered" : "unreadable",
          waiting_revoked_jobs,
        };
      return {
        object: reading.object,
        verification: "verified",
        diff: releaseDiffView(await currentManifest(c.env, pointerOf(policy)), reading.manifest),
        canary: await canaryVerdict(c.env, id, policy, reading.manifest),
        waiting_revoked_jobs,
      };
    }),
  );
  admin.post(
    "/compute/releases/:digest/candidate",
    requireOwner,
    write(candidateBody, (c, input) => setCandidate(c.env, c.get("user").id, pathDigest(c), input)),
  );
  admin.post("/compute/releases/:digest/canary", write(applyBody, runCanary));
  admin.post(
    "/compute/releases/:digest/revoke",
    requireOwner,
    write(changeBody, (c, input) => revokeRelease(c.env, c.get("user").id, pathDigest(c), input)),
  );
  admin.post(
    "/compute/releases/promote",
    requireOwner,
    write(promoteBody, (c, { recompute, ...input }) => {
      const scope = PipelineRecomputeSchema.optional().safeParse(recompute);
      if (!scope.success) throw new ReleaseRefusal("invalid_recompute");
      return promoteRelease(c.env, c.get("user").id, { ...input, recompute: scope.data });
    }),
  );
  admin.post(
    "/compute/releases/rollback",
    requireOwner,
    write(changeBody, (c, input) => rollbackRelease(c.env, c.get("user").id, input)),
  );
  admin.post(
    "/compute/releases/clear",
    requireOwner,
    write(changeBody, (c, input) => clearRelease(c.env, c.get("user").id, input)),
  );
}
