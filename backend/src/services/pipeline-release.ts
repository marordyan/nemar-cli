import { NOTHING_TO_PROCESS_WORD } from "../../../shared/compute-recipes.js";
import {
  COMPUTE_ADMIN_ERROR_STATUS,
  PIPELINE_RELEASE_REFUSALS,
} from "../../../shared/contract/compute-admin.js";
import {
  COMPUTE_IMAGE_DIGEST_RE,
  type ComputePolicy,
  ComputePolicyReadSchema,
  ComputePolicySchema,
  DEFAULT_PIPELINE_RECOMPUTE,
  PIPELINE_RELEASE_LABEL_RE,
  type PipelineCanarySettings,
  type PipelineRecompute,
  type PipelineReleasePointer,
} from "../../../shared/contract/compute.js";
import {
  FIRST_PARTY_IMAGE_REPOSITORY,
  MANIFEST_V0,
  MANIFEST_V1,
  PIPELINE_RELEASE_FORMAT,
  type PipelineReleaseObject,
  PipelineReleaseObjectSchema,
  type ReleaseManifest,
  detectManifestFormat,
  manifestSha256,
  manifestText,
  parseManifest,
  releaseDiffView,
  releaseObjectKey,
} from "../../../shared/contract/pipeline-release.js";
import type { Bindings } from "../types/bindings.js";
import { TUPLE_MISMATCH_WORD, recomputeCounts } from "./compute-pipeline.js";
import {
  POLICY_CHANGED_SENTENCE,
  type PolicyView,
  getPolicy,
  issuesOf,
  putPolicy,
  waitingRevokedJobs,
} from "./compute-policy.js";
import { putOnce } from "./compute-records.js";
import { imageFacts } from "./compute-runtime-image.js";
import {
  candidateRelease,
  candidateTupleConflict,
  fallbackManifest,
} from "./pipeline-release-resolve.js";

type ReleaseEnv = Pick<Bindings, "COMPUTE_RECORDS" | "DB">;

/**
 * The words a release route answers with: the release table declared once in the shared contract, and the
 * policy's own `policy_changed`. Nothing here declares a word, a status or a sentence of its own.
 */
export const RELEASE_ERRORS = {
  ...PIPELINE_RELEASE_REFUSALS,
  policy_changed: {
    status: COMPUTE_ADMIN_ERROR_STATUS.policy_changed,
    sentence: POLICY_CHANGED_SENTENCE,
  },
} as const;

export class ReleaseRefusal extends Error {
  constructor(
    readonly code: keyof typeof RELEASE_ERRORS,
    readonly details: object = {},
    message: string = RELEASE_ERRORS[code].sentence,
  ) {
    super(message);
  }
}

export function releaseBucket(env: Pick<ReleaseEnv, "COMPUTE_RECORDS">): R2Bucket {
  if (!env.COMPUTE_RECORDS) throw new ReleaseRefusal("release_unavailable");
  return env.COMPUTE_RECORDS;
}

type Verified = { ok: true; object: PipelineReleaseObject; manifest: ReleaseManifest };
type Unverified = {
  ok: false;
  word: "release_unreadable" | "release_tampered";
  object: PipelineReleaseObject | null;
};
type Reading = Verified | Unverified | null;
const verified = new Map<string, Verified>();

/** Readers of immutable releases can reuse verified bytes. Owner commands recheck the bucket. */
export async function readReleaseObject(
  env: Pick<ReleaseEnv, "COMPUTE_RECORDS">,
  digest: string,
  fresh = false,
): Promise<Reading> {
  const cached = verified.get(digest);
  if (!fresh && cached) return cached;
  verified.delete(digest);
  const body = await releaseBucket(env).get(releaseObjectKey(digest));
  if (body === null) return null;
  const text = await body.text();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  }
  const parsed = PipelineReleaseObjectSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, word: "release_unreadable", object: null };
  const object = parsed.data;
  if (
    object.image.digest !== digest ||
    (await manifestSha256(object.manifest_text)) !== object.manifest_sha256
  )
    return { ok: false, word: "release_tampered", object };
  const manifest = parseManifest(object.manifest_format, object.manifest_text);
  if (
    !manifest.ok ||
    manifest.manifest.flavor !== object.flavor ||
    (manifest.manifest.format === MANIFEST_V1 &&
      (manifest.manifest.release !== object.release ||
        manifest.manifest.provider !== object.provider)) ||
    !object.image.ref.replace(/^docker:\/\//, "").startsWith(`${FIRST_PARTY_IMAGE_REPOSITORY}@`) ||
    !object.image.ref.endsWith(`@${digest}`)
  )
    return { ok: false, word: "release_unreadable", object };
  const result: Verified = { ok: true, object, manifest: manifest.manifest };
  verified.set(digest, result);
  return result;
}

export async function admitRelease(
  env: Pick<ReleaseEnv, "COMPUTE_RECORDS">,
  {
    ref,
    manifestRaw,
    release: expectedRelease,
    flavor: expectedFlavor,
    sifDigest,
    runId,
    userId,
    apply,
  }: {
    ref: string;
    manifestRaw: string;
    release?: string;
    flavor?: "cpu" | "cuda";
    sifDigest?: string;
    runId?: number;
    userId: number;
    apply?: boolean;
  },
) {
  const facts = imageFacts(ref);
  if (!facts) throw new ReleaseRefusal("invalid_image");
  if (!facts.ref.replace(/^docker:\/\//, "").startsWith(`${FIRST_PARTY_IMAGE_REPOSITORY}@`))
    throw new ReleaseRefusal("image_not_first_party");
  const text = manifestText(manifestRaw);
  const parsed = parseManifest(detectManifestFormat(text), text);
  if (!parsed.ok) {
    const field = "reason" in parsed ? parsed.reason : parsed.field;
    if (field === "provider_not_first_party") throw new ReleaseRefusal(field);
    throw new ReleaseRefusal("invalid_manifest", { field });
  }
  const manifest = parsed.manifest;
  if (expectedFlavor !== undefined && expectedFlavor !== manifest.flavor)
    throw new ReleaseRefusal("flavor_differs");
  let release = expectedRelease;
  if (manifest.format === MANIFEST_V1) {
    if (expectedRelease !== undefined && expectedRelease !== manifest.release)
      throw new ReleaseRefusal("release_label_differs");
    if (sifDigest === undefined) throw new ReleaseRefusal("sif_digest_required");
    if (!COMPUTE_IMAGE_DIGEST_RE.test(sifDigest)) throw new ReleaseRefusal("invalid_sif_digest");
    release = manifest.release;
  } else {
    if (sifDigest !== undefined) throw new ReleaseRefusal("sif_digest_refused");
    if (runId !== undefined) throw new ReleaseRefusal("invalid_body");
  }
  if (release === undefined || !PIPELINE_RELEASE_LABEL_RE.test(release))
    throw new ReleaseRefusal("invalid_release");
  const { digest } = facts;
  const person = { at: new Date().toISOString(), by: "person" as const, user_id: userId };
  const common = {
    format: PIPELINE_RELEASE_FORMAT,
    provider: "nemar" as const,
    release,
    flavor: manifest.flavor,
    image: { ref: facts.ref, digest },
  } as const;
  const print = {
    manifest_text: text,
    manifest_sha256: await manifestSha256(text),
  };
  // Preserve the original v0 object's serialized order for byte-identical retries.
  const object: PipelineReleaseObject =
    sifDigest === undefined
      ? { ...common, manifest_format: MANIFEST_V0, ...print, admitted: person }
      : {
          ...common,
          manifest_format: MANIFEST_V1,
          sif_digest: sifDigest,
          ...print,
          admitted: runId === undefined ? person : { ...person, by: "workflow", run_id: runId },
        };
  if (!apply) return { object, dry_run: true };
  const bucket = releaseBucket(env);
  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = await readReleaseObject(env, digest, true);
    if (
      existing?.ok &&
      existing.object.manifest_sha256 === object.manifest_sha256 &&
      existing.object.image.ref === object.image.ref &&
      existing.object.release === release
    ) {
      if (existing.object.admitted.user_id !== userId)
        throw new ReleaseRefusal(
          "release_exists",
          {},
          `This image digest was admitted by another ${existing.object.manifest_format === MANIFEST_V0 ? "owner" : "user"}.`,
        );
      object.admitted.at = existing.object.admitted.at;
    }
    const bytes = new TextEncoder().encode(`${JSON.stringify(object, null, 2)}\n`);
    const written = await putOnce(
      bucket,
      releaseObjectKey(digest),
      bytes,
      "application/json",
      "compare",
      {
        release,
        flavor: object.flavor,
        admitted_at: object.admitted.at,
      },
    );
    if (written !== "conflict") return { object, dry_run: false, created: written === "written" };
    if (existing !== null) break;
    // A concurrent admit won the conditional put. Read its timestamp and compare the full bytes.
  }
  throw new ReleaseRefusal("release_exists");
}

export const pointerOf = (policy: ComputePolicy): PipelineReleasePointer | null =>
  policy.pipelines.release ?? null;
function samePointer(a: PipelineReleasePointer | null, b: PipelineReleasePointer | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    JSON.stringify({ ...a, recompute: a.recompute ?? DEFAULT_PIPELINE_RECOMPUTE }) ===
    JSON.stringify({ ...b, recompute: b.recompute ?? DEFAULT_PIPELINE_RECOMPUTE })
  );
}
const historyLimit = 200;

export async function pointerHistory(db: D1Database, limit = historyLimit, before?: number) {
  const select = "SELECT version, policy_json, created_at FROM compute_policy";
  const order = "ORDER BY version DESC LIMIT ?1";
  const count = Math.min(limit, historyLimit);
  const query =
    before === undefined
      ? db.prepare(`${select} ${order}`).bind(count)
      : db.prepare(`${select} WHERE version < ?2 ${order}`).bind(count, before);
  const { results } = await query.all<{
    version: number;
    policy_json: string;
    created_at: string;
  }>();
  return results.map(({ version, created_at, policy_json }) => {
    const header = { version, created_at };
    try {
      const parsed = ComputePolicyReadSchema.safeParse(JSON.parse(policy_json));
      if (parsed.success) return { ...header, pointer: pointerOf(parsed.data) };
    } catch {
      // Report an unreadable version without echoing its contents.
    }
    return { ...header, pointer: "unreadable" as const };
  });
}

async function verifiedRelease(env: ReleaseEnv, digest: string): Promise<Verified> {
  const result = await readReleaseObject(env, digest, true);
  if (result === null) throw new ReleaseRefusal("release_unknown");
  if (!result.ok) throw new ReleaseRefusal(result.word);
  return result;
}

function entryOf({ image, manifest_sha256 }: PipelineReleaseObject) {
  return { digest: image.digest, manifest_sha256 };
}

async function pointerManifests(
  env: Pick<ReleaseEnv, "COMPUTE_RECORDS">,
  pointer: PipelineReleasePointer | null,
  current: boolean,
) {
  if (!pointer) return { cuda: fallbackManifest() };
  const { images, release } = pointer;
  async function verify(flavor: "cpu" | "cuda", entry: PipelineReleasePointer["images"]["cuda"]) {
    const result = await readReleaseObject(env, entry.digest, true);
    if (!result?.ok) {
      const code = result?.word ?? "release_unknown";
      throw new ReleaseRefusal(current ? "current_release_unreadable" : code);
    }
    const { object } = result;
    if (
      object.manifest_sha256 !== entry.manifest_sha256 ||
      object.release !== release ||
      object.flavor !== flavor
    )
      throw new ReleaseRefusal(current ? "current_release_unreadable" : "release_tampered");
    return result.manifest;
  }
  const cuda = await verify("cuda", images.cuda);
  const cpu = images.cpu && (await verify("cpu", images.cpu));
  return { cuda, cpu };
}

export async function currentManifest(
  env: Pick<ReleaseEnv, "COMPUTE_RECORDS">,
  pointer: PipelineReleasePointer | null,
) {
  return (await pointerManifests(env, pointer, true)).cuda;
}

type Change = { note?: string; apply?: boolean };

async function policyWithPointer(
  env: ReleaseEnv,
  current: ComputePolicy,
  pointer: PipelineReleasePointer | null,
) {
  const { release: _previous, ...pipelines } = current.pipelines;
  const policy = {
    ...current,
    pipelines: pointer === null ? pipelines : { ...pipelines, release: pointer },
  };
  const candidate = pipelines.canary?.candidate;
  if (candidate && candidate.digest !== pointer?.images.cuda.digest) {
    const release = await candidateRelease(env, policy, candidate.digest);
    if (release.kind === "refused") throw new ReleaseRefusal(release.word);
  }
  return policy;
}

async function writeReleasePolicy(
  env: ReleaseEnv,
  ownerId: number,
  current: PolicyView,
  policy: ComputePolicy,
  { note, apply }: Change,
  action: true | "candidate" | "clear" = true,
) {
  const pointer = pointerOf(policy);
  if (!apply) {
    const parsed = ComputePolicySchema.safeParse(policy);
    if (!parsed.success)
      throw new ReleaseRefusal("invalid_policy", { issues: issuesOf(parsed.error, "policy") });
    return { pointer, policy, dry_run: true };
  }
  const result = await putPolicy(env.DB, ownerId, policy, note, "policy", {
    releaseChange: action,
    expectedVersion: current.version,
  });
  if (result.ok) return { pointer, version: result.version, dry_run: false };
  if (result.code === "not_owner") throw new ReleaseRefusal("owner_only");
  if (result.code === "release_clear_waiting_jobs")
    throw new ReleaseRefusal(result.code, { count: result.count });
  if (
    result.code === "policy_changed" ||
    result.code === "invalid_note" ||
    result.code === "release_revoked_while_current"
  )
    throw new ReleaseRefusal(result.code);
  if (result.code === "invalid_policy")
    throw new ReleaseRefusal(result.code, { issues: result.issues });
  throw new ReleaseRefusal("invalid_policy");
}

function refuseRevoked(policy: ComputePolicy, ...digests: (string | undefined)[]) {
  if (policy.pipelines.revoked?.some((digest) => digests.includes(digest)))
    throw new ReleaseRefusal("release_revoked");
}

export async function setCandidate(
  env: ReleaseEnv,
  ownerId: number,
  digest: string,
  input: Change & { canary?: PipelineCanarySettings; accept?: boolean },
) {
  const current = await getPolicy(env.DB);
  refuseRevoked(current.policy, digest);
  const canary = input.canary ?? current.policy.pipelines.canary;
  if (!canary) throw new ReleaseRefusal("no_canary_policy");
  const { object, manifest } = await verifiedRelease(env, digest);
  if (object.flavor !== "cuda") throw new ReleaseRefusal("release_flavor");
  const baseline = await currentManifest(env, pointerOf(current.policy));
  const { classification: changes, refusals } = releaseDiffView(baseline, manifest);
  if (changes.some((entry) => entry.class === "release"))
    throw new ReleaseRefusal("release_incompatible", { changes, refusals });
  const added = changes
    .filter(({ change }) => change === "recipe_added")
    .map(({ recipe }) => recipe);
  if (input.apply && input.accept !== true && added.length)
    throw new ReleaseRefusal(
      "owner_changes_need_accept",
      { changes },
      "Accept the added recipes with --accept to bind this candidate.",
    );
  const candidate = entryOf(object);
  const policy = {
    ...current.policy,
    pipelines: { ...current.policy.pipelines, canary: { ...canary, candidate } },
  };
  const conflict = await candidateTupleConflict(env, policy, manifest);
  if (conflict) throw new ReleaseRefusal(conflict);
  const note =
    input.note ??
    (added.length
      ? `candidate ${object.release} bound; recipes added: ${added.join(", ")}`
      : undefined);
  return {
    ...(await writeReleasePolicy(env, ownerId, current, policy, { ...input, note }, "candidate")),
    candidate,
    changes,
  };
}

export async function revokeRelease(
  env: ReleaseEnv,
  ownerId: number,
  digest: string,
  input: Change,
) {
  const current = await getPolicy(env.DB);
  const { release, canary, revoked = [] } = current.policy.pipelines;
  if (digest === release?.images.cuda.digest || digest === release?.images.cpu?.digest)
    throw new ReleaseRefusal("release_revoked_while_current");
  refuseRevoked(current.policy, digest);
  const policy = {
    ...current.policy,
    pipelines: {
      ...current.policy.pipelines,
      ...(canary?.candidate?.digest === digest && { canary: { ...canary, candidate: undefined } }),
      revoked: [...revoked, digest],
    },
  };
  return writeReleasePolicy(env, ownerId, current, policy, input);
}

const CANARY_VERDICT_SQL = `WITH pairs AS (
    SELECT d.value AS dataset_id, json_extract(r.value, '$[0]') AS recipe,
           json_extract(r.value, '$[1]') AS version, json_extract(r.value, '$[2]') AS engine
    FROM json_each(?2) d CROSS JOIN json_each(?3) r
  ), binding AS (
    SELECT json_extract(details, '$.after_stamp_id') AS after_stamp_id FROM audit_log
    WHERE resource_type = 'compute_release' AND resource_id = ?5 AND action = 'compute.release.candidate'
    ORDER BY id DESC LIMIT 1
  ), holds AS (
    SELECT EXISTS (
      SELECT 1 FROM compute_pipeline_stamps h JOIN compute_jobs j ON j.id = h.job_id
      WHERE h.refusal_code = ?4 AND j.image_digest = ?1
    ) AS held
  )
  SELECT p.dataset_id, p.recipe, s.id AS stamp_id, s.state, s.refusal_code, s.job_id, holds.held
  FROM holds LEFT JOIN pairs p ON TRUE LEFT JOIN compute_pipeline_stamps s ON s.id = (
    SELECT newest.id FROM compute_pipeline_stamps newest LEFT JOIN compute_jobs j ON j.id = newest.job_id
    WHERE newest.dataset_id = p.dataset_id AND newest.recipe = p.recipe
      AND (j.image_digest = ?1 OR (newest.job_id IS NULL AND newest.state IN ('refused', 'failed')
        AND newest.id > (SELECT after_stamp_id FROM binding)
        AND newest.recipe_version = p.version AND newest.engine = p.engine AND newest.input = ?6))
    ORDER BY newest.id DESC LIMIT 1
  )`;

/** One read, returning at most the policy's 80 pairs and the digest's hold flag. */
export async function canaryVerdict(
  env: ReleaseEnv,
  digest: string,
  policy: ComputePolicy,
  manifest: ReleaseManifest,
) {
  const { canary } = policy.pipelines;
  if (!canary) return { verdict: "no_canary_policy" as const, pairs: [] };
  const recipes = [...new Set(canary.recipes)].flatMap((recipe) => {
    const entry = manifest.recipes[recipe];
    return Object.hasOwn(manifest.recipes, recipe) && entry
      ? [[recipe, entry.version, entry.engine]]
      : [];
  });
  // The hold applies even if the release offers none of the policy's recipes.
  const { results } = await env.DB.prepare(CANARY_VERDICT_SQL)
    .bind(
      digest,
      JSON.stringify([...new Set(canary.datasets)]),
      JSON.stringify(recipes),
      TUPLE_MISMATCH_WORD,
      canary.candidate?.digest === digest ? digest : null,
      canary.input,
    )
    .all<{
      dataset_id: string | null;
      recipe: string | null;
      stamp_id: number | null;
      state: string | null;
      refusal_code: string | null;
      job_id: string | null;
      held: number;
    }>();
  const pairs = results.flatMap(({ dataset_id, recipe, held: _held, job_id, ...pair }) =>
    dataset_id === null || recipe === null ? [] : [{ ...pair, dataset_id, recipe, job_id }],
  );
  const passed = ({ state, refusal_code, job_id }: (typeof pairs)[number]) =>
    job_id !== null &&
    (state === "succeeded" || (state === "failed" && refusal_code === NOTHING_TO_PROCESS_WORD));
  const failed =
    results.some(({ held }) => held !== 0) ||
    pairs.some((pair) => (pair.state === "failed" || pair.state === "refused") && !passed(pair));
  const verdict = failed
    ? "failed"
    : pairs.length > 0 && pairs.every(passed)
      ? "passed"
      : "pending";
  return { verdict, pairs: pairs.map(({ job_id: _job, ...pair }) => pair) };
}

export async function promoteRelease(
  env: ReleaseEnv & Pick<Bindings, "ENVIRONMENT">,
  ownerId: number,
  input: Change & { cuda: string; cpu?: string; accept?: boolean; recompute?: PipelineRecompute },
) {
  const current = await getPolicy(env.DB);
  refuseRevoked(current.policy, input.cuda, input.cpu);
  const previous = pointerOf(current.policy);
  const baseline = await pointerManifests(env, previous, true);
  const cuda = await verifiedRelease(env, input.cuda);
  const cpu = input.cpu === undefined ? undefined : await verifiedRelease(env, input.cpu);
  if (cuda.object.flavor !== "cuda" || (cpu && cpu.object.flavor !== "cpu"))
    throw new ReleaseRefusal("release_flavor");
  const release = cuda.object.release;
  if (cpu && cpu.object.release !== release) throw new ReleaseRefusal("release_mismatch");
  const recompute = input.recompute ?? DEFAULT_PIPELINE_RECOMPUTE;
  const pointer: PipelineReleasePointer = {
    provider: "nemar",
    release,
    images: { cuda: entryOf(cuda.object), ...(cpu && { cpu: entryOf(cpu.object) }) },
    recompute,
  };
  if (samePointer(previous, pointer)) throw new ReleaseRefusal("release_current");
  const policy = await policyWithPointer(env, current.policy, pointer);
  const cudaDiff = releaseDiffView(baseline.cuda, cuda.manifest);
  const diffs = cpu
    ? [cudaDiff, releaseDiffView(baseline.cpu ?? baseline.cuda, cpu.manifest)]
    : [cudaDiff];
  const diff = {
    changes: diffs.flatMap((view) => view.changes),
    refusals: [...new Set(diffs.flatMap((view) => view.refusals))],
    classification: diffs.flatMap((view) => view.classification),
  };
  if (diff.classification.some((entry) => entry.class === "release"))
    throw new ReleaseRefusal("release_incompatible", {
      changes: diff.classification,
      refusals: diff.refusals,
    });
  const canary = await canaryVerdict(env, input.cuda, current.policy, cuda.manifest);
  const added = [
    ...new Set(
      diff.classification
        .filter(({ change, class: kind }) => change === "recipe_added" && kind === "owner")
        .map(({ recipe }) => recipe),
    ),
  ];
  if (input.apply && input.accept !== true && added.length)
    throw new ReleaseRefusal("owner_changes_need_accept", { changes: diff.classification, canary });
  if (input.apply && input.accept !== true && canary.verdict !== "passed")
    throw new ReleaseRefusal("canary_not_passed", { canary, changes: diff.classification });
  if (
    input.apply &&
    input.accept !== true &&
    diff.classification.some((entry) => entry.class === "owner")
  )
    throw new ReleaseRefusal("owner_changes_need_accept", { changes: diff.classification, canary });
  const result = await writeReleasePolicy(env, ownerId, current, policy, {
    ...input,
    note:
      input.note ??
      `release ${release} promoted${added.length ? `; recipes added: ${added.join(", ")}` : ""}; recompute ${recompute}`,
  });
  return {
    ...result,
    diff,
    canary,
    objects: cpu ? [cuda.object, cpu.object] : [cuda.object],
    ...(result.dry_run && {
      recompute: {
        chosen: recompute,
        upper_bound: true as const,
        counts: await recomputeCounts(env, cuda.manifest, current.policy.pipelines.revoked ?? []),
      },
    }),
  };
}

export async function rollbackRelease(env: ReleaseEnv, ownerId: number, input: Change) {
  const current = await getPolicy(env.DB);
  const pointer = pointerOf(current.policy);
  await currentManifest(env, pointer);
  let before = current.version ?? 0;
  let previous: PipelineReleasePointer | null | undefined;
  while (before > 0) {
    const history = await pointerHistory(env.DB, historyLimit, before);
    // An unreadable row may have held the previous release.
    const earlier = history.find(
      (row) => row.pointer === "unreadable" || !samePointer(row.pointer, pointer),
    );
    if (earlier) {
      if (earlier.pointer === "unreadable") throw new ReleaseRefusal("no_previous_release");
      previous = earlier.pointer;
      break;
    }
    before = history.length === historyLimit ? (history.at(-1)?.version ?? 0) : 0;
  }
  if (previous === undefined && pointer === null) throw new ReleaseRefusal("no_previous_release");
  const target = previous ?? null;
  refuseRevoked(current.policy, target?.images.cuda.digest, target?.images.cpu?.digest);
  await pointerManifests(env, target, false);
  const policy = await policyWithPointer(env, current.policy, target);
  return writeReleasePolicy(env, ownerId, current, policy, input);
}

/**
 * Drop the pointer, canary and revocation keys before rolling back to a Worker that ignores or rejects them.
 * Save the dry run's policy. After clear, suspend run --eligible until the next promotion.
 */
export async function clearRelease(env: ReleaseEnv, ownerId: number, input: Change) {
  const current = await getPolicy(env.DB);
  const { release, canary, revoked, ...pipelines } = current.policy.pipelines;
  if (!release && !canary && !revoked) throw new ReleaseRefusal("no_release");
  if (!input.apply) {
    const count = await waitingRevokedJobs(env.DB, revoked ?? []);
    if (count > 0) throw new ReleaseRefusal("release_clear_waiting_jobs", { count });
  }
  return writeReleasePolicy(
    env,
    ownerId,
    current,
    { ...current.policy, pipelines },
    input,
    "clear",
  );
}
