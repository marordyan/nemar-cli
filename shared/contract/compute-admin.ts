/**
 * The owner and admin routes of the compute gateway's allocation ledger and policy (epic #2005
 * phase A2, #2007; ADR 0118): their error words, request shapes and the RESPONSES the command-line
 * interface (CLI) parses.
 *
 * Every response schema here is open. A released CLI must keep working when the Worker adds a key,
 * so each object accepts and keeps one it does not know, at the top level and nested, and a word
 * the Worker may grow (a holder kind, a ledger kind) is a string here and not an enum. The strict
 * schema of the owner policy (`ComputePolicySchema` in `./compute.ts`) checks what the owner SENDS
 * and what the Worker WRITES; no response is parsed with it, and this file never imports it (a test
 * keeps every file under shared/contract but `compute.ts` and `compute-launch.ts` from doing so).
 *
 * It also holds the status route's response (epic #2005 phase A4, #2009): booleans and fixed words
 * only, never a secret value, an address or a name of the tenant.
 *
 * Money is whole thousandths of a service unit (SU) throughout: `*_milli` is an integer, `12.5`
 * SU is 12500 (`parseSuToMilli` and `formatSu` in `./compute.ts`).
 */

import { z } from "zod";
import { PIPELINE_STAMP_STATES, type RecipeInput } from "../compute-recipes.js";
import {
  COMPUTE_REFUSAL_STATUS,
  type ComputeExecutor,
  type ComputeRefusalCode,
  RUNNER_REFUSAL_STATUS,
} from "../compute-state.js";
import {
  type ComputePool,
  INVALID_PIPELINE_RECOMPUTE,
  PipelineRecomputeSchema,
} from "./compute.js";

// --- Words -----------------------------------------------------------------------------------

/**
 * Every refusal word of a pipeline release, with its HTTP status and its sentence, declared once (ADR 0118):
 * the owner's release routes answer with these (the Worker's `RELEASE_ERRORS` is this table plus the policy's
 * own `policy_changed`), and a pipeline run refused over its release answers the words of
 * `PIPELINE_RUN_RELEASE_REFUSALS` with the same status and sentence. Each sentence is true of every
 * route that sends its word, so it says nothing about a dispatch a release command never makes.
 */
export const PIPELINE_RELEASE_REFUSALS = {
  /** The compute gate's answer to a non-owner, and the policy insert's when its own owner check refuses. */
  owner_only: { status: 403, sentence: "Only an owner can do that." },
  invalid_body: { status: 400, sentence: "The release request body is invalid." },
  invalid_recompute: { status: 400, sentence: INVALID_PIPELINE_RECOMPUTE },
  invalid_digest: {
    status: 400,
    sentence: "Use an image digest of the form sha256:<64 lowercase hex digits>.",
  },
  invalid_image: { status: 400, sentence: "Use a digest-only image reference." },
  image_not_first_party: {
    status: 400,
    sentence: "Use a nemarorg/nemar-python image from GitHub Container Registry.",
  },
  invalid_manifest: { status: 400, sentence: "The image's manifest is invalid." },
  sif_digest_required: { status: 400, sentence: "A version 1 manifest requires a SIF digest." },
  sif_digest_refused: { status: 400, sentence: "A version 0 print cannot name a SIF digest." },
  invalid_sif_digest: {
    status: 400,
    sentence: "Use a SIF digest of the form sha256:<64 lowercase hex digits>.",
  },
  release_label_differs: {
    status: 400,
    sentence: "The release label differs from the image's manifest.",
  },
  flavor_differs: { status: 400, sentence: "The image flavor differs from the image's manifest." },
  provider_not_first_party: {
    status: 400,
    sentence: "The image's manifest must name the nemar provider.",
  },
  invalid_release: {
    status: 400,
    sentence:
      "Use a release label of 1 to 64 letters, digits, dots, underscores, plus signs or hyphens.",
  },
  invalid_note: { status: 400, sentence: "A note must be 1 to 500 characters." },
  invalid_policy: { status: 400, sentence: "The resulting policy is invalid." },
  release_exists: {
    status: 409,
    sentence: "This image digest already has a different release object.",
  },
  release_unknown: { status: 404, sentence: "No release object exists for that digest." },
  release_unreadable: { status: 409, sentence: "The release object cannot be read." },
  release_tampered: {
    status: 409,
    sentence: "The release object does not match its digest or manifest hash.",
  },
  current_release_unreadable: {
    status: 409,
    sentence: "The policy's current release object is missing or altered; run release clear.",
  },
  /** A promotion's CUDA or CPU slot, or a canary candidate (always the CUDA slot), names the other flavor. */
  release_flavor: { status: 409, sentence: "The release object's flavor does not match its slot." },
  /** A release command over a revoked digest, or a run whose promoted or candidate image is revoked. */
  release_revoked: { status: 409, sentence: "This image digest is revoked." },
  release_revoked_while_current: {
    status: 409,
    sentence: "Move the current release pointer before revoking an image it names.",
  },
  release_tuple_shared: {
    status: 409,
    sentence: "The candidate must change a recipe version or the engine for each shared tuple.",
  },
  release_not_candidate: {
    status: 409,
    sentence: "This digest is not the policy's canary candidate.",
  },
  no_canary_policy: { status: 409, sentence: "The policy has no canary datasets and recipes." },
  canary_not_passed: {
    status: 409,
    sentence: "The canary has not passed. Use --accept to promote this release anyway.",
  },
  release_clear_waiting_jobs: {
    status: 409,
    sentence: "Cancel the waiting jobs of revoked images before clearing the release.",
  },
  release_mismatch: {
    status: 409,
    sentence: "The CUDA and CPU images must name the same release.",
  },
  release_incompatible: {
    status: 409,
    sentence: "The release is incompatible with the compiled recipe offer.",
  },
  owner_changes_need_accept: {
    status: 409,
    sentence: "Accept the owner-class changes with --accept to promote this release.",
  },
  release_current: { status: 409, sentence: "The policy already names this release." },
  no_previous_release: {
    status: 409,
    sentence: "There is no previous release pointer to restore.",
  },
  no_release: { status: 409, sentence: "The policy has no release pointer to clear." },
  /**
   * The release record store is not bound, or the promoted or candidate release object is absent, unreadable or
   * altered: the same word for each, so the sentence names no one cause.
   */
  release_unavailable: {
    status: 503,
    sentence:
      "The pipeline release cannot be read or verified. See nemar admin compute release show.",
  },
  /** The promoted release recomputes nothing over the eligible datasets. */
  recompute_none: {
    status: 409,
    sentence:
      "The promoted release recomputes nothing (recompute none); run one dataset with --dataset, or promote with another scope.",
  },
  /** The promoted release does not offer this recipe. */
  recipe_not_in_release: {
    status: 422,
    sentence: "The promoted pipeline release does not include this recipe; nothing was dispatched.",
  },
  /** The run's bound manifest does not offer the version recorded on its stamp. */
  release_recipe_mismatch: {
    status: 409,
    sentence:
      "The run's bound release does not offer its recorded recipe version. This mismatch is permanent.",
  },
} as const satisfies Record<string, { status: number; sentence: string }>;

export type PipelineReleaseRefusal = keyof typeof PIPELINE_RELEASE_REFUSALS;

/** Whether a word from a response is one of the release words (a CLI matches on the type, not on a copy). */
export const isPipelineReleaseRefusal = (word: unknown): word is PipelineReleaseRefusal =>
  typeof word === "string" && Object.hasOwn(PIPELINE_RELEASE_REFUSALS, word);

/** The release words a pipeline run can be refused with; each is in `COMPUTE_PIPELINE_ONLY_REFUSAL_STATUS`. */
export const PIPELINE_RUN_RELEASE_REFUSALS = [
  "release_unavailable",
  "recompute_none",
  "release_revoked",
  "release_tuple_shared",
  "release_not_candidate",
  "release_unknown",
  "release_flavor",
  "recipe_not_in_release",
  "release_recipe_mismatch",
] as const satisfies readonly PipelineReleaseRefusal[];

export type PipelineRunReleaseRefusal = (typeof PIPELINE_RUN_RELEASE_REFUSALS)[number];

/** Whose pool it is: a person, one of NEMAR's two platform budgets, or a partner client. */
export const COMPUTE_POOL_HOLDER_KINDS = ["account", "platform", "partner"] as const;

export type ComputePoolHolderKind = (typeof COMPUTE_POOL_HOLDER_KINDS)[number];

/** NEMAR's own pipelines' share of the platform budget, and the one nobody else's spend is counted against. */
export const COMPUTE_PIPELINES_BUDGET = "pipelines" as const;

/** Everyone else's share: the budget every account's and partner's spend is counted against. */
export const COMPUTE_PEOPLE_BUDGET = "people" as const;

/** NEMAR's own two budgets. The migration seeds each of them, for cpu and for gpu. */
export const COMPUTE_PLATFORM_KEYS = [COMPUTE_PIPELINES_BUDGET, COMPUTE_PEOPLE_BUDGET] as const;

export type ComputePlatformKey = (typeof COMPUTE_PLATFORM_KEYS)[number];

/** Whether a word is the key of one of the platform's budgets. */
export function isComputePlatformKey(word: string): word is ComputePlatformKey {
  return (COMPUTE_PLATFORM_KEYS as readonly string[]).includes(word);
}

/**
 * The most SU one request may grant or move, in milli-SU: 2^40, about a billion SU, far above any
 * grant and far below the 2^53 - 1 that a stored total may not pass (a total that would pass it is
 * refused too, as `would_exceed_limit`).
 */
export const COMPUTE_REQUEST_MILLI_MAX = 2 ** 40;

/** Which total an admin's adjustment corrects. */
export const COMPUTE_ADJUST_TARGETS = ["granted", "charged"] as const;

export type ComputeAdjustTarget = (typeof COMPUTE_ADJUST_TARGETS)[number];

/** The most pools a listing answers with at once. */
export const COMPUTE_POOLS_PAGE_MAX = 200;

/**
 * The `Idempotency-Key` header a grant or an adjustment must carry: 8 to 100 letters, digits and
 * `. _ -` (a UUID fits). The ledger stores it behind a prefix of its own, so a key an admin sends
 * can never be the key of an entry the Worker writes for a job.
 */
export const COMPUTE_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._-]{8,100}$/;

/** The words an administrator's route answers with, in `{ error: <sentence>, code: <word> }`. */
export const COMPUTE_ADMIN_ERROR_CODES = [
  "invalid_body",
  "invalid_query",
  "idempotency_key_required",
  "idempotency_key_invalid",
  "idempotency_conflict",
  "owner_only",
  "account_not_found",
  "pool_not_found",
  "would_go_negative",
  "would_exceed_limit",
  "policy_unreadable",
  "internal",
  // Phase A7 (#2012): reporting, legal holds, the observer and the ACCESS re-queue.
  "job_not_found",
  "hold_exists",
  "hold_not_found",
  "target_not_found",
  "acknowledgement_required",
  "report_not_found",
  "invalid_reason",
  "record_missing",
  "compute_disabled",
  "audit_failed",
  // Phase D4 (#2025): moving the charge of a job that skipped the reservation to a person.
  "job_reserved",
  "no_unreserved_charge",
  "already_moved",
  "target_not_in_good_standing",
  "target_has_no_pool",
  "owner_not_proven",
  "partner_reservations_open",
  "release_pointer_changed",
  "release_revoked_while_current",
  "policy_changed",
  // ADR 0134 phase 4a (#2326): the pipeline grid's drill-down names a stamp that does not exist.
  "stamp_not_found",
] as const;

export type ComputeAdminErrorCode = (typeof COMPUTE_ADMIN_ERROR_CODES)[number];

/** The HTTP status of each word, declared once so no route picks its own. */
export const COMPUTE_ADMIN_ERROR_STATUS = {
  invalid_body: 400,
  invalid_query: 400,
  idempotency_key_required: 400,
  idempotency_key_invalid: 400,
  idempotency_conflict: 409,
  owner_only: 403,
  account_not_found: 404,
  pool_not_found: 404,
  would_go_negative: 409,
  would_exceed_limit: 409,
  policy_unreadable: 503,
  internal: 500,
  job_not_found: 404,
  hold_exists: 409,
  hold_not_found: 404,
  target_not_found: 404,
  acknowledgement_required: 400,
  report_not_found: 404,
  invalid_reason: 400,
  record_missing: 404,
  compute_disabled: 503,
  audit_failed: 500,
  job_reserved: 409,
  no_unreserved_charge: 409,
  already_moved: 409,
  target_not_in_good_standing: 409,
  target_has_no_pool: 409,
  owner_not_proven: 409,
  partner_reservations_open: 409,
  release_pointer_changed: 409,
  release_revoked_while_current: PIPELINE_RELEASE_REFUSALS.release_revoked_while_current.status,
  policy_changed: 409,
  stamp_not_found: 404,
} as const satisfies Record<ComputeAdminErrorCode, number>;

// --- Requests (plain types: the Worker validates them, the CLI builds them) -------------------

/** `PUT /admin/compute/policy`: the whole policy (the strict schema decides) and an optional note. */
export interface ComputePolicyPutRequest {
  policy: unknown;
  note?: string;
  /** Write a policy that turns the partner contract off although partner reservations are open (they are frozen). */
  force_partner_off?: boolean;
}

/** `POST /admin/compute/pools/.../grant`: SU into one pool. The reason is a fixed word. */
export interface ComputePoolGrantRequest {
  pool: ComputePool;
  amount_milli: number;
  reason?: string;
}

/** `POST /admin/compute/pools/.../adjust`: a correction of the grant or of the charge, either way. */
export interface ComputePoolAdjustRequest {
  pool: ComputePool;
  target: ComputeAdjustTarget;
  /** Never 0; negative takes away. */
  delta_milli: number;
  reason: string;
}

// --- Responses (open) ------------------------------------------------------------------------

const milli = z.number().int();

/** A pool as the Worker reports it; `available_milli` is granted - held - charged and may be negative. */
export const ComputePoolViewSchema = z
  .object({
    id: z.number().int(),
    holder_kind: z.string(),
    holder_ref: z.string(),
    pool: z.string(),
    granted_milli: milli,
    held_milli: milli,
    charged_milli: milli,
    available_milli: milli,
    frozen: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .passthrough();

export type ComputePoolView = z.infer<typeof ComputePoolViewSchema>;

/** One ledger entry. */
export const ComputeLedgerEntryViewSchema = z
  .object({
    id: z.number().int(),
    kind: z.string(),
    pool_id: z.number().int(),
    budget_pool_id: z.number().int().nullable(),
    granted_delta_milli: milli,
    held_delta_milli: milli,
    charged_delta_milli: milli,
    job_id: z.string().nullable(),
    hold_ref: z.number().int().nullable(),
    reason: z.string().nullable(),
    actor_user_id: z.number().int().nullable(),
    created_at: z.string(),
  })
  .passthrough();

export type ComputeLedgerEntryView = z.infer<typeof ComputeLedgerEntryViewSchema>;

/** `GET /admin/compute/pools`: a keyset page, newest last; `next_after` continues it. */
export const ComputePoolsResponseSchema = z
  .object({
    pools: z.array(ComputePoolViewSchema),
    next_after: z.number().int().nullable(),
  })
  .passthrough();

export type ComputePoolsResponse = z.infer<typeof ComputePoolsResponseSchema>;

/** `GET /admin/compute/pools/by-id/:accountId`: the account's pools; none yet is an empty list. */
export const ComputeAccountPoolsResponseSchema = z
  .object({
    account_id: z.number().int(),
    pools: z.array(ComputePoolViewSchema),
  })
  .passthrough();

export type ComputeAccountPoolsResponse = z.infer<typeof ComputeAccountPoolsResponseSchema>;

/** A grant or an adjustment: the pool afterwards, the entry, and whether the key had been used. */
export const ComputePoolWriteResponseSchema = z
  .object({
    pool: ComputePoolViewSchema,
    entry: ComputeLedgerEntryViewSchema,
    replayed: z.boolean(),
  })
  .passthrough();

export type ComputePoolWriteResponse = z.infer<typeof ComputePoolWriteResponseSchema>;

/**
 * `GET` and `PUT /admin/compute/policy`. `version` is null and `is_default` true while no version
 * has been set (the policy in force is then the default); `policy` is the policy as an open object,
 * so a key the Worker adds later still reaches the CLI.
 */
export const ComputePolicyResponseSchema = z
  .object({
    version: z.number().int().nullable(),
    is_default: z.boolean(),
    policy: z.object({}).passthrough(),
    set_by: z.number().int().nullable(),
    note: z.string().nullable(),
    created_at: z.string().nullable(),
  })
  .passthrough();

export type ComputePolicyResponse = z.infer<typeof ComputePolicyResponseSchema>;

/**
 * `GET /admin/compute/status` (epic #2005 phase A4, #2009): what the Worker reads of the two dark
 * switches, whether Tapis, the two compute buckets with their signing secrets and the ACCESS key are
 * configured, and the result of ONE token mint and ONE health call, as fixed words. Booleans and
 * words only: no secret value, no address, no tenant name, no username.
 *
 *  - `switches.environment` is `production`, `development` or `other`, never the value;
 *  - `tapis.strategy` is `password`, `service` or null (not usable); `tapis.problems` are the names
 *    of what is wrong (`TAPIS_PASSWORD:missing`), empty when it is usable;
 *  - `tapis.token` and `tapis.health` are `ok`, `unconfigured`, `skipped` (no username to probe
 *    with under the service strategy) or the kind of the error the call failed with
 *    (`unauthorized`, `not_found`, `rejected`, `unavailable`, `invalid_response`): a string here,
 *    not an enum, so a word the Worker adds does not break a released CLI;
 *  - `runtime_image` is whether the runtime image variable is set and valid, and its digest;
 *  - `prerequisites`, `reconciliation` and `attention` are presence booleans and counts (see each field).
 */
export const ComputeStatusResponseSchema = z
  .object({
    switches: z
      .object({
        environment: z.string(),
        compute_enabled: z.boolean(),
        pipelines_dispatch_enabled: z.boolean(),
        /**
         * The owner's `COMPUTE_PRODUCT_DIRECT` is exactly "1" (plan derivative-store-direct, card D2): a
         * pipeline job's product may go straight into the derivative store. Optional, so a CLI that reads an
         * older Worker still parses its answer.
         */
        product_direct: z.boolean().optional(),
      })
      .passthrough(),
    tapis: z
      .object({
        configured: z.boolean(),
        strategy: z.string().nullable(),
        problems: z.array(z.string()),
        token: z.string(),
        health: z.string(),
      })
      .passthrough(),
    storage: z
      .object({
        records_binding: z.boolean(),
        results_binding: z.boolean(),
        signing_configured: z.boolean(),
        results_stored: z
          .object({
            first_party_bytes: z.number().int().nonnegative(),
            others_bytes: z.number().int().nonnegative(),
            total_limit_bytes: z.number().int().nonnegative(),
          })
          .passthrough()
          .nullable()
          .optional(),
      })
      .passthrough(),
    /**
     * Whether the two secrets the ACCESS reports wait for are SET (presence only, never a value): the key
     * and, optional so a CLI that reads a Worker from before the field existed still parses its answer,
     * the resource name.
     */
    access: z
      .object({ key_configured: z.boolean(), resource_name_configured: z.boolean().optional() })
      .passthrough(),
    /**
     * `COMPUTE_RUNTIME_IMAGE`, NEMAR's own image for a `python` job: whether it is `set`, whether it is a
     * `valid` digest-pinned reference, and its `digest` (null unless valid; the reference is never sent).
     * Optional so a CLI that reads a Worker from before the field existed still parses its answer.
     */
    runtime_image: z
      .object({ set: z.boolean(), valid: z.boolean(), digest: z.string().nullable() })
      .passthrough()
      .optional(),
    /**
     * What every launch needs besides the Tapis credential and the buckets, as presence only (never a
     * value): the callback secret that signs the job, webhook and observer tokens, the API base address
     * the launcher calls back, NEMAR's pipelines service account (approved, kind service), a current
     * owner policy, and a grant on the `people` and `pipelines` platform pools. Optional so a CLI that
     * reads an older Worker still parses its answer.
     */
    prerequisites: z
      .object({
        callback_secret: z.boolean(),
        api_base_url: z.boolean(),
        pipelines_account: z.boolean(),
        policy_set: z.boolean(),
        people_pool_granted: z.boolean(),
        pipelines_pool_granted: z.boolean(),
      })
      .passthrough()
      .optional(),
    /**
     * Whether the reconciliation that follows jobs without a webhook is paused: the tenant sweep (the
     * week-mode final settlement, the failed ACCESS report listing and the following of rows nobody
     * reserved) does not run while compute is switched off, so a job that ended while it was off waits.
     */
    reconciliation: z.object({ paused: z.boolean() }).passthrough().optional(),
    /**
     * Counts of things that need a person to look, by fixed word. Each value today is a count and zero
     * means nothing waits; the value is not narrowed, so a key the Worker adds in another shape (open,
     * like every response here) does not break a released CLI, which prints only the positive counts.
     * Today: `access_reports_failed` (ACCESS reports that ended failed), `cancel_pending_failed` (a
     * recorded cancel still not carried out an hour after it was asked for) and `copy_abandoned` (a
     * terminal job whose launcher files were never copied and no longer will be),
     * `partner_capped_no_final` (a partner job capped at its hold whose final settlement has not come for a
     * week, so its excess is billed to no one), `tenant_over_ceiling` (slots occupied above the tenant
     * ceiling: a job NEMAR did not admit, or a ceiling lowered below what is already live) and
     * `policy_unreadable` (1 when the stored owner policy cannot be read, which fails every hold, run and
     * limit closed; then `tenant` is absent).
     */
    attention: z.record(z.string(), z.unknown()).optional(),
    /**
     * NEMAR's tenant-wide ceiling on live jobs (issue #2121, phase P2): the owner's `ceiling`, the slots
     * `occupied` by NEMAR's own count (live jobs and the orphans not yet canceled), the count `by_class`
     * and the floors `reserved` per class. Optional so a CLI that reads an older Worker still parses its
     * answer, and open like every response here. Absent when the policy cannot be read just now.
     */
    tenant: z
      .object({
        ceiling: z.number(),
        occupied: z.number(),
        by_class: z
          .object({
            people: z.number(),
            pipelines: z.number(),
            partner: z.number(),
            other: z.number(),
          })
          .passthrough(),
        reserved: z
          .object({ people: z.number(), pipelines: z.number(), partner: z.number() })
          .passthrough(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type ComputeStatusResponse = z.infer<typeof ComputeStatusResponseSchema>;

const nullableString = z.string().nullable();

/**
 * A job as an administrator's command prints it (epic #2005 phase A5, #2010): fixed words, numbers and
 * times. No identity, no specification, no token, no address and no log. `platform_failure` is an
 * INFORMATION flag, true when NEMAR, the node, the runtime or the contract caused the failure, so that an
 * administrator can compensate it by a manual grant: nothing is refunded automatically. Every word is a
 * string here, not an enum, so a word the Worker adds does not break a released CLI.
 */
export const ComputeJobViewSchema = z
  .object({
    id: z.string(),
    account_id: z.number().int().nullable(),
    source: z.string(),
    kind: z.string(),
    state: z.string(),
    tapis_status: nullableString,
    failure_code: nullableString,
    failure_detail: nullableString,
    platform_failure: z.boolean(),
    cancel_requested: z.boolean(),
    cancel_reason: nullableString,
    partition: z.string(),
    pool: z.string(),
    held_milli: milli,
    charged_milli: milli,
    settled: z.boolean(),
    flags: z.array(z.string()),
    created_at: z.string(),
    submitted_at: nullableString,
    started_at: nullableString,
    ended_at: nullableString,
    tapis_synced_at: nullableString,
    outputs_completed: z.boolean(),
    results_verified: z.boolean(),
    /**
     * The bytes the job's outputs request claimed against the results quota: only what sits in the results bucket
     * (the launcher's four files and every output uploaded there). A job whose product went straight into the
     * derivative store shows its launcher's files and none of its product (ADR 0175, amendment of 2026-12-10).
     */
    results_bytes: z.number().int().nullable(),
    records_copied: z.boolean(),
    /**
     * A partner's reservation (phase D4, #2025): `pending` (a Tapis job is bound and not verified yet),
     * `verified` or `mismatch` (refused); null for a reservation nothing was reported under and for a job
     * that is not a partner's. Optional: an older Worker does not send it.
     */
    partner_state: nullableString.optional(),
    /**
     * The fixed word an administrator is shown for a partner's job: `owner_mismatch`, `app_mismatch`,
     * `resources_mismatch`, `hold_ended` (why a report was refused), `ambiguous_tag`, `tapis_unreachable`
     * or `tapis_job_in_use`.
     */
    partner_flag: nullableString.optional(),
    /**
     * Portable compute (ADR 0121): who runs the job and how it is accounted, and, for a runner job, the
     * runner's claim and the usage it measured (a runner's own figures, never SU). Optional so a CLI that
     * reads an older Worker still parses its answer; a Tapis job shows `tapis` and `su` and nulls.
     */
    executor: z.string().optional(),
    accounting: z.string().optional(),
    runner_backend: nullableString.optional(),
    runner_id: nullableString.optional(),
    runner_claimed_at: nullableString.optional(),
    runner_wall_seconds: z.number().int().nullable().optional(),
    runner_cpu_seconds: z.number().int().nullable().optional(),
    runner_max_rss_mb: z.number().int().nullable().optional(),
    /**
     * Whether the runner marked its usage partial (Docker or Podman cannot always measure all of it): true
     * or false once it reported, null for a Tapis job or a runner job that has not completed. Carried by
     * the report views (`jobs list`, `jobs record`); absent from an older Worker.
     */
    runner_usage_partial: z.boolean().nullable().optional(),
  })
  .passthrough();

export type ComputeJobView = z.infer<typeof ComputeJobViewSchema>;

/** `POST /admin/compute/jobs/:id/cancel` and `.../advance`: what happened, and the job as it is now. */
export const ComputeJobAdminResponseSchema = z
  .object({
    ok: z.boolean(),
    outcome: z.string(),
    submit: z.string().optional(),
    job: ComputeJobViewSchema.nullable(),
  })
  .passthrough();

export type ComputeJobAdminResponse = z.infer<typeof ComputeJobAdminResponseSchema>;

// --- NEMAR's own pipelines (epic #2005 phase A6, #2011) ---------------------------------------------------

/**
 * The attention words of the runner queue (portable compute, ADR 0121), counted in `GET /admin/compute/status`'s
 * `attention` block and printed by `nemar admin compute status` as `Attention: <word> <n>` when positive:
 * `runner_cancel_pending_failed` (a live runner job whose recorded cancel is more than 60 minutes old: its
 * runner never took it) and `runner_copy_abandoned` (a terminal runner job whose records copy never happened
 * and no longer will) and `runner_records_unwritten` (a waiting runner job whose records never landed and were
 * neither replayed nor given up on well past the window: the lease sweep is not running or is starved) and
 * `runner_waiting_stale` (a runner job that has waited unclaimed for more than a day: no runner of its pool
 * is polling, or none fits it).
 */
export const COMPUTE_RUNNER_ATTENTION_WORDS = [
  "runner_cancel_pending_failed",
  "runner_copy_abandoned",
  "runner_records_unwritten",
  "runner_waiting_stale",
] as const;

/**
 * The most datasets one `--eligible` request may ASK for. It is not what a run dispatches: a run is also
 * bounded by the policy's live cap, the policy's daily cap and {@link COMPUTE_PIPELINE_RUN_PER_INVOCATION},
 * whichever is smallest, and the answer's `room` says which one it was.
 */
export const COMPUTE_PIPELINE_RUN_LIMIT_MAX = 100;

/**
 * The most datasets ONE invocation dispatches, whoever asks and whatever the limit and the caps say. A
 * Worker request cannot be trusted to carry 100 dispatches: one dispatch is about 25 subrequests (the
 * dataset and version reads, the claim, the job's batch and records, the submit), so 100 are about 2,500,
 * inside 10,000 subrequests (SUBREQUESTS_PER_INVOCATION in backend/src/lib/invocation-budget.ts), but their
 * D1 statements count against D1_QUERIES_PER_INVOCATION as well, and no measurement has been taken for this
 * route; and each one waits on the job platform in turn. The count of about 25 treats every D1 and R2
 * binding call as a subrequest, as Cloudflare's Workers limits page does.
 * It is also the daily dispatcher's bound per tick (`CRON_DISPATCH_PER_TICK` is this constant); a run
 * that wants more is asked again. Raising it needs a measurement first.
 */
export const COMPUTE_PIPELINE_RUN_PER_INVOCATION = 10;

/**
 * What bounded a run over the eligible datasets, the smallest of: the number asked for (`limit`), the
 * per-invocation bound, what is left of the daily cap (`daily_cap`), what is left of the live cap of
 * the recipe's pool (`live_cap`) and what is left of NEMAR's tenant ceiling for the pipelines' class
 * (`tenant`, issue #2121). On a tie the first of these in this order is named, so a run that ends at exactly
 * the number it was asked for was not "limited", and the tenant is named only when it alone is the smallest.
 */
export const COMPUTE_PIPELINE_LIMITED_BY = [
  "limit",
  "per_invocation",
  "daily_cap",
  "live_cap",
  "tenant",
] as const;

export type ComputePipelineLimitedBy = (typeof COMPUTE_PIPELINE_LIMITED_BY)[number];

/** The default number of datasets an `--eligible` run takes when none is named. */
export const COMPUTE_PIPELINE_RUN_LIMIT_DEFAULT = 10;

/** The states a stamp is filtered by: the registry's own list (`shared/compute-recipes.ts`), not a copy of it. */
export const COMPUTE_PIPELINE_STAMP_STATES = PIPELINE_STAMP_STATES;

/** The most stamps one status page answers with. */
export const COMPUTE_PIPELINE_STATUS_PAGE_MAX = 200;

/**
 * `POST /admin/compute/pipeline/run`: a recipe, then ONE dataset (with an optional version) or the
 * queue (`eligible`, with a `limit`), and `dry_run`. The Worker validates it strictly; the request
 * names nothing else, because the dataset row, the version row, the account and the pool are the
 * Worker's own.
 */
export interface ComputePipelineRunRequest {
  recipe: string;
  /**
   * Who runs the job: `tapis` (the default) or `runner`. A recipe lists the executors it supports.
   * A runner run names one dataset or uses `eligible` to take the runner queue over Zarr.
   */
  executor?: ComputeExecutor;
  /**
   * What the run reads (plan D12): `bids` (the dataset's files, on Tapis) or `zarr` (its Zarr serving copy, on a
   * runner). The executor's own when absent: `bids` for `tapis`, `zarr` for `runner`. An input the recipe does
   * not list, or one the executor does not run, is refused `invalid_spec` naming `input`, before anything is
   * written.
   */
  input?: RecipeInput;
  dataset?: string;
  version?: string;
  eligible?: boolean;
  limit?: number;
  dry_run?: boolean;
  /**
   * An administrator's rerun of ONE named dataset (ADR 0118, amendment of 2026-11-30), never with `eligible` or
   * `dry_run`: the run may claim a tuple whose last run finished (`succeeded` or `failed`), and is still refused
   * `live_attempt_exists` while a run of the tuple is in flight. The daily dispatcher never sets it.
   */
  rerun?: boolean;
}

/**
 * The refusal words only a pipeline run has. Their statuses are declared here; every other word a run
 * is refused with is one of the ledger's (`COMPUTE_REFUSAL_CODES`) and keeps the status
 * `COMPUTE_REFUSAL_STATUS` gives it, so no status is declared twice.
 *  - `runners_disabled`: a runner run while the runners switch is off (503, the runner protocol's status).
 *  - `create_failed`: the job could not be written (502); `run_failed`: the run stopped on an
 *    unexpected error (500), a platform fault and not a refusal of the request.
 *  - `daily_cap_reached`: NEMAR's pipelines have made as many jobs today as the owner allows (409). It
 *    stops a run over the eligible datasets; a single named dataset is counted and never refused by it.
 *    No path answers it as an HTTP status today: it appears only as `stopped_by` of a 200 or 201 run, and
 *    the status is declared because every word a run can stop with has one.
 *
 * `tapis_unconfigured` (503) is not in this list: it is a ledger word, shared with a person's job and a
 * partner's new reservation, and a Tapis-executor run while the Worker has no usable Tapis configuration is
 * refused with it before any stamp, hold, ledger entry, job, record or audit row is written; it is the same
 * for every dataset, recipe and pool, so it stops a run over the queue and ends the daily one.
 */
export const COMPUTE_PIPELINE_ONLY_REFUSAL_STATUS = {
  recipe_not_automatic: 422,
  recipe_placeholder: 422,
  registry_drift: 409,
  // The release words a run can be refused with: their statuses are the release table's.
  release_unavailable: PIPELINE_RELEASE_REFUSALS.release_unavailable.status,
  recompute_none: PIPELINE_RELEASE_REFUSALS.recompute_none.status,
  release_revoked: PIPELINE_RELEASE_REFUSALS.release_revoked.status,
  release_tuple_shared: PIPELINE_RELEASE_REFUSALS.release_tuple_shared.status,
  release_not_candidate: PIPELINE_RELEASE_REFUSALS.release_not_candidate.status,
  release_unknown: PIPELINE_RELEASE_REFUSALS.release_unknown.status,
  release_flavor: PIPELINE_RELEASE_REFUSALS.release_flavor.status,
  recipe_not_in_release: PIPELINE_RELEASE_REFUSALS.recipe_not_in_release.status,
  release_recipe_mismatch: PIPELINE_RELEASE_REFUSALS.release_recipe_mismatch.status,
  /** A Zarr recipe over a version older than the newest, whose copy the row does not describe (DM-06). */
  zarr_version_not_newest: 422,
  /** A Zarr recipe over a dataset whose copy is not `ready` with a store. */
  zarr_copy_not_ready: 409,
  /**
   * A Zarr recipe over a dataset whose serving copy could not be shown to be the version's data (DM-06b): not the
   * tag's commit and not a metadata-only step after it, or a check out of its limits; the `reason` says which.
   */
  zarr_source_mismatch: 409,
  /**
   * The serving copy's commit or the tag's commit could not be read (a timeout, a refusal, no index, no
   * credentials in production): nothing is known, so nothing is dispatched, and the same dispatch may succeed
   * later (DM-06b).
   */
  zarr_source_unverifiable: 503,
  /**
   * A run of the archive whose serving index could not be staged for a temporary fault (GitHub or the index
   * could not be read, or the copy could not be kept; ADR 0141): nothing is dispatched, a `refused` stamp
   * records the deferral, and a later pass tries again; 24 hours after the run's first deferral it goes ahead
   * without the index (`runs_without_index_after` says when).
   */
  serving_index_deferred: 503,
  /**
   * A run of the archive whose version's tag commit GitHub could not give (a fault, or no credentials; ADR 0143):
   * nothing is dispatched, a `refused` stamp records the deferral, and a later pass tries again. A run of the
   * archive is never dispatched without its commit, so the deferral has no end but the fault's.
   */
  source_commit_deferred: 503,
  /**
   * A run of the archive whose version has no tag in the dataset's repository (ADR 0143): refused with nothing
   * written, because a run without its commit could never be keyed; an administrator restores the tag.
   */
  version_tag_absent: 409,
  /** The runners switch is off (portable compute): the status is the runner protocol's, declared once. */
  runners_disabled: RUNNER_REFUSAL_STATUS.runners_disabled,
  /** Exhaustive stop words. The eligible queue reports these in a successful response as `stopped_by`. */
  no_runner: 409,
  live_cap: 409,
  scan_budget: 409,
  daily_cap_reached: 409,
  create_failed: 502,
  run_failed: 500,
  /**
   * A recipe that writes derivative signals over a dataset whose serving index does not state every EEG store's
   * channels and samples (card SIG1c; ADR 0176 decision 11): its job's byte bound cannot be sized, so nothing is
   * dispatched and a `refused` stamp records the word.
   */
  index_unsized: 409,
  /** The largest recording needs a larger CPU runner. A `refused` stamp records the word. */
  needs_runner_memory: 409,
} as const;

/** Every word a pipeline run can be refused with. */
export type ComputePipelineRefusal =
  | ComputeRefusalCode
  | keyof typeof COMPUTE_PIPELINE_ONLY_REFUSAL_STATUS;

/** The sentence of each release word a pipeline run can be refused with, from the one release table. */
export const PIPELINE_RELEASE_REFUSAL_SENTENCES = Object.fromEntries(
  PIPELINE_RUN_RELEASE_REFUSALS.map((word) => [word, PIPELINE_RELEASE_REFUSALS[word].sentence]),
) as {
  readonly [K in PipelineRunReleaseRefusal]: (typeof PIPELINE_RELEASE_REFUSALS)[K]["sentence"];
};

export const PIPELINE_RUNNER_STOP_SENTENCES = {
  runners_disabled: "Runners are not switched on.",
  no_runner: "No live runner is registered for this pool.",
  live_cap: "The runner pool has reached its live cap.",
  scan_budget:
    "The run read its 50 serving indexes without filling the room; run it again, or repair the unsized indexes it skipped.",
} as const;

/**
 * The HTTP status of each word a pipeline run is refused with, declared once so no route picks its own.
 * Typed against the union of the words, so a word added to it without a status here does not compile,
 * and the route has no fallback status to hide the omission.
 */
export const COMPUTE_PIPELINE_REFUSAL_STATUS: Readonly<Record<ComputePipelineRefusal, number>> = {
  ...COMPUTE_REFUSAL_STATUS,
  ...COMPUTE_PIPELINE_ONLY_REFUSAL_STATUS,
};

/** One dataset's outcome in a run: dispatched (a job and a stamp) or refused (a word). Words are strings. */
export const ComputePipelineResultSchema = z
  .object({
    dataset_id: z.string(),
    ok: z.boolean(),
    version: z.string().optional(),
    job_id: z.string().optional(),
    stamp_id: z.number().int().optional(),
    attempt: z.number().int().optional(),
    /** A rerun only: the id of the succeeded stamp it follows. */
    rerun_of: z.number().int().optional(),
    submit: z.string().optional(),
    /** A runner job only: false when its records did not land (`submit` is then `records_not_written`). */
    records_written: z.boolean().optional(),
    code: z.string().optional(),
    blocked_by: z.array(z.string()).optional(),
    /** For `needs_runner_memory`, the MiB needed to run the largest recording at width one. */
    memory_mb: z.number().int().positive().optional(),
    /**
     * A Zarr source refusal's reason (`zarr_source_mismatch`, `zarr_source_unverifiable`), or the fault of a
     * `serving_index_deferred` or a `source_commit_deferred`: a fixed word.
     */
    reason: z.string().optional(),
    /** `serving_index_deferred` only: when the run goes ahead without the index, 24 hours after its first deferral. */
    runs_without_index_after: z.string().optional(),
  })
  .passthrough();

export type ComputePipelineResult = z.infer<typeof ComputePipelineResultSchema>;

/**
 * The room a run over the eligible datasets had: what is left of the daily cap, what is left of the live
 * cap of the recipe's pool, both read before the run, and what bounded the run (see
 * {@link COMPUTE_PIPELINE_LIMITED_BY}). A dry run reports the same, so its preview matches a live run.
 * `tenant_left` is the slots the pipelines' class could take under the tenant ceiling (optional, so a CLI
 * that reads an older Worker still parses its answer).
 */
export const ComputePipelineRoomSchema = z
  .object({
    daily_left: z.number().int(),
    live_left: z.number().int(),
    tenant_left: z.number().int().optional(),
    limited_by: z.string(),
  })
  .passthrough();

export type ComputePipelineRoom = z.infer<typeof ComputePipelineRoomSchema>;

/**
 * What a runner run has room for: the live `accounting = 'none'` runner jobs of the recipe's pool against the
 * owner's `runners.maxLiveJobs` for it. Neither the daily cap nor the tenant ceiling applies to a runner job.
 */
const ComputePipelineRunnerRoomSchema = z
  .object({ live_left: z.number().int(), live_cap: z.number().int() })
  .passthrough();

export type ComputePipelineRunnerRoom = z.infer<typeof ComputePipelineRunnerRoomSchema>;

/**
 * The answer of a pipeline run, live or dry. A live run has `results`, `dispatched` and `stopped_by`;
 * a dry run has the estimate, the config a real run needs, what would be dispatched and what blocks the
 * rest. Every field of the other kind is optional, so one schema reads both, and the response is open.
 */
const ComputePipelineRunResponseBaseSchema = z
  .object({
    ok: z.boolean(),
    dry_run: z.boolean(),
    recipe: z.string(),
    results: z.array(ComputePipelineResultSchema).optional(),
    dispatched: z.number().int().optional(),
    stopped_by: z.string().nullable().optional(),
    /** What the run read (`bids` or `zarr`); absent from a Worker from before inputs, whose runs all read `bids`. */
    input: z.string().optional(),
    recompute: PipelineRecomputeSchema.optional(),
    /** Runner queue candidates skipped because their serving index did not size every EEG store. */
    unsized: z.number().int().nonnegative().optional(),
    /** Runner queue skips by refusal word. */
    skipped: z.record(z.string(), z.number().int().nonnegative()).optional(),
    /** For a named runner dry run: the room under the runners' live cap. */
    runner_room: ComputePipelineRunnerRoomSchema.optional(),
    /** True when the run was made and the Worker could not write its audit row: nothing is lost but the row. */
    audit_pending: z.boolean().optional(),
    estimate_milli_per_job: milli.optional(),
    estimate_milli_total: milli.optional(),
    config: z
      .object({
        compute_enabled: z.boolean(),
        runtime_image: z.boolean(),
        release: z.enum(["none", "ok", "unavailable"]).optional(),
        pipelines_account: z.boolean(),
        /** Portable compute: `computeRunnersEnabled`; optional for an older Worker. */
        runners_enabled: z.boolean().optional(),
        /** Whether a Tapis job could be submitted; only in the dry run of a Tapis run, optional for an older Worker. */
        tapis_configured: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
    would_dispatch: z
      .array(
        z
          .object({
            dataset_id: z.string(),
            version: z.string(),
            /** A runner run's dataset: the memory its job would be granted, in MiB (ADR 0163). */
            memory_mb: z.number().int().positive().optional(),
            /** `sized` from the serving index, or the registry's figure. */
            memory_basis: z.enum(["sized", "registry"]).optional(),
          })
          .passthrough(),
      )
      .optional(),
    blocked: z
      .object({
        code: z.string(),
        blocked_by: z.array(z.string()),
        version: z.string().optional(),
        reason: z.string().optional(),
        /** For `needs_runner_memory`, the MiB needed to run the largest recording at width one. */
        memory_mb: z.number().int().positive().optional(),
      })
      .passthrough()
      .optional(),
    blocked_by_term: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export const ComputePipelineRunResponseSchema = z.union([
  ComputePipelineRunResponseBaseSchema.extend({
    executor: z.literal("runner"),
    /** The runner queue's free live slots and cap. */
    room: ComputePipelineRunnerRoomSchema.optional(),
  }),
  ComputePipelineRunResponseBaseSchema.extend({
    /** Older Workers only support Tapis and omit the executor. */
    executor: z.literal("tapis").optional(),
    /** The Tapis run's room and the limit that bounded it. */
    room: ComputePipelineRoomSchema.optional(),
  }),
]);

export type ComputePipelineRunResponse = z.infer<typeof ComputePipelineRunResponseSchema>;

/** A stamp as an administrator is shown it: a tuple, a state, a job and a fixed word. */
export const ComputePipelineStampViewSchema = z
  .object({
    id: z.number().int(),
    dataset_id: z.string(),
    version: z.string(),
    recipe: z.string(),
    recipe_version: z.string(),
    engine: z.string(),
    /**
     * What the run reads, the fifth word of the tuple (`bids` or `zarr`). Optional so a CLI that reads a
     * Worker from before inputs still parses its answer; every stamp that Worker made read `bids`.
     */
    input: z.string().optional(),
    attempt: z.number().int(),
    state: z.string(),
    job_id: nullableString,
    refusal_code: nullableString,
    /** A succeeded Zarr stamp: the reader that decoded the stores (`eegprep-lean@<version>+<commit>`). */
    reader: nullableString.optional(),
    /** A succeeded Zarr stamp: the Zarr engine version of the serving index the run read. */
    input_engine: nullableString.optional(),
    /** A succeeded stamp: `sha256:` and what a Zarr run read, or `git:` and the commit a BIDS run read. */
    input_digest: nullableString.optional(),
    /** An administrator's rerun: the id of the succeeded stamp it follows; null for an ordinary run. */
    rerun_of: z.number().int().nullable().optional(),
    created_at: z.string(),
    /** While `dispatched`: when the Worker last examined the stamp. Once ended: when it ended. */
    updated_at: z.string(),
  })
  .passthrough();

export type ComputePipelineStampView = z.infer<typeof ComputePipelineStampViewSchema>;

/** `GET /admin/compute/pipeline/status`: a page of stamps, newest first, after the stamps were synced. */
export const ComputePipelineStatusResponseSchema = z
  .object({
    stamps: z.array(ComputePipelineStampViewSchema),
    next_before: z.number().int().nullable(),
  })
  .passthrough();

export type ComputePipelineStatusResponse = z.infer<typeof ComputePipelineStatusResponseSchema>;

// --- The pipeline grid (ADR 0134 decision 5, epic #2324 phase 4a) ---------------------------------------------
//
// Every list and bound below is a literal, so the website's drift tests read them from this file's text
// (`test/compute-admin-contract.unit.test.ts` ties each to its source of truth). The schemas are open and
// every word is a string: a word the Worker grows never breaks a released CLI.

/** What a dataset's row shows: `not_started` (no run), or its run's status (`pipelineRunStatus`). */
export const COMPUTE_PIPELINE_GRID_STATUSES = [
  "not_started",
  "waiting",
  "running",
  "stalled",
  "finished",
  "failed",
  "interrupted",
  "held",
] as const;

/** The mark of a cell (`pipelineCellMark` in shared/compute-checkpoints.ts). */
export const COMPUTE_PIPELINE_CELL_MARKS = [
  "not_started",
  "waiting",
  "running",
  "stalled",
  "pending",
  "no_counts",
  "passed",
  "failed",
  "skipped",
  "interrupted",
  "held",
] as const;

/** What reconciliation decided for a run that ended (migration 0156's words). */
export const COMPUTE_PIPELINE_RUN_OUTCOMES = [
  "reconciled",
  "table_missing",
  "table_unreadable",
  "no_checkpoint_map",
  "recipe_unknown",
] as const;

/** Rows of the grid per page, by default and at most. */
export const COMPUTE_PIPELINE_GRID_PAGE_DEFAULT = 100;
export const COMPUTE_PIPELINE_GRID_PAGE_MAX = 500;

/** Days of the coverage card's failure trend, by default and at most. */
export const COMPUTE_PIPELINE_TREND_DAYS_DEFAULT = 30;
export const COMPUTE_PIPELINE_TREND_DAYS_MAX = 90;

/** A pipeline stamp id: declared in the import-free leaf `compute-stamp.ts`, re-exported here. */
export { COMPUTE_PIPELINE_STAMP_ID_RE } from "./compute-stamp.js";

/** A recipe version, as the stamps and the registry write it. */
export const COMPUTE_PIPELINE_RECIPE_VERSION_RE = /^[0-9A-Za-z._+-]{1,64}$/;

/** A cell's counts. */
export const ComputePipelineCountsSchema = z
  .object({
    passed: z.number().int(),
    failed: z.number().int(),
    skipped: z.number().int(),
    total: z.number().int(),
  })
  .passthrough();

/**
 * The run a row shows: its stamp (the newest of the recipe for the dataset), its job and the run its stamp
 * carries. Times are D1's own (`YYYY-MM-DD HH:MM:SS`, UTC). No identity: a runner is named by its id and its fixed
 * name.
 */
export const ComputePipelineRunViewSchema = z
  .object({
    stamp_id: z.number().int(),
    dataset_id: z.string(),
    recipe: z.string(),
    version: z.string(),
    /** The stamp is at the dataset's newest version. */
    current_version: z.boolean(),
    recipe_version: z.string(),
    engine: z.string(),
    input: z.string(),
    attempt: z.number().int(),
    stamp_state: z.string(),
    /** The stamp's refusal or failure word, or null. */
    code: nullableString,
    job_id: nullableString,
    job_state: nullableString,
    executor: nullableString,
    runner_id: nullableString,
    runner_name: nullableString,
    /** The checkpoint of the last report, or null. */
    checkpoint: nullableString,
    reported_at: nullableString,
    reports: z.number().int(),
    /** The run has an outcome (reconciliation reached it). */
    reconciled: z.boolean(),
    /** Reconciliation's word, or null while it has none. */
    outcome: nullableString,
    disagreement: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .passthrough();

export type ComputePipelineRunView = z.infer<typeof ComputePipelineRunViewSchema>;

/** One cell: its mark, its counts (null when the run has none there yet) and how many failures it lists. */
export const ComputePipelineCellSchema = z
  .object({
    mark: z.string(),
    counts: ComputePipelineCountsSchema.nullable(),
    reconciled: z.boolean(),
    disagreement: z.boolean(),
    /** Failures the cell lists (at most ten), out of its failed and skipped recordings. */
    listed: z.number().int(),
  })
  .passthrough();

export type ComputePipelineCell = z.infer<typeof ComputePipelineCellSchema>;

/** One dataset: its newest version, what its run shows and one cell per column. */
export const ComputePipelineGridRowSchema = z
  .object({
    dataset_id: z.string(),
    newest_version: nullableString,
    status: z.string(),
    run: ComputePipelineRunViewSchema.nullable(),
    /**
     * One cell per column, keyed by checkpoint; parse each with {@link ComputePipelineCellSchema}. Open
     * here so a key a newer Worker adds at this level never breaks the page.
     */
    cells: z.record(z.string(), z.object({}).passthrough()),
  })
  .passthrough();

export type ComputePipelineGridRow = z.infer<typeof ComputePipelineGridRowSchema>;

/** Counts by grid status, every status present (zero when none); a number per word. */
const byStatus = z.record(z.string(), z.unknown());

/**
 * A recipe's coverage over the eligible datasets: `covered` is a succeeded run at the dataset's newest
 * version with the registry's current recipe version (any engine, any input); `complete` is covered with
 * every recording passed at the last declared checkpoint and, once the derivative store has decided the run,
 * every recording stored (a derivative it skipped for good or lost is not complete); `covered_any_version` is
 * covered at any recipe version.
 */
export const ComputePipelineRecipeSummarySchema = z
  .object({
    recipe: z.string(),
    recipe_version: z.string(),
    placeholder: z.boolean(),
    auto_dispatch: z.boolean(),
    columns: z.array(z.string()),
    eligible: z.number().int(),
    covered: z.number().int(),
    complete: z.number().int(),
    covered_any_version: z.number().int(),
    by_status: byStatus,
  })
  .passthrough();

export type ComputePipelineRecipeSummary = z.infer<typeof ComputePipelineRecipeSummarySchema>;

/** `GET /admin/compute/pipeline/grid`: a page of datasets by id; `next_after` continues it. */
export const ComputePipelineGridResponseSchema = z
  .object({
    as_of: z.string(),
    stalled_after_seconds: z.number().int(),
    recipe: z.string(),
    columns: z.array(z.string()),
    summary: ComputePipelineRecipeSummarySchema,
    /** Over the whole filtered set, not only this page. */
    matched: z.object({ total: z.number().int(), by_status: byStatus }).passthrough(),
    facets: z
      .object({
        recipe_versions: z.array(z.string()),
        runners: z.array(z.object({ id: z.string(), name: z.string() }).passthrough()),
      })
      .passthrough(),
    rows: z.array(ComputePipelineGridRowSchema),
    next_after: nullableString,
  })
  .passthrough();

export type ComputePipelineGridResponse = z.infer<typeof ComputePipelineGridResponseSchema>;

/**
 * One day of the failure trend (UTC). `value` counts failed runs excluding interruptions;
 * `total` counts all ended runs. New Workers also return `interrupted` separately.
 */
export const ComputePipelineTrendPointSchema = z
  .object({
    at: z.string(),
    value: z.number().int(),
    total: z.number().int(),
    interrupted: z.number().int().optional(),
  })
  .passthrough();

/** `GET /admin/compute/pipeline/coverage`: one card per recipe, each with its daily failure trend. */
export const ComputePipelineCoverageResponseSchema = z
  .object({
    as_of: z.string(),
    days: z.number().int(),
    recipes: z.array(
      z.discriminatedUnion("offered", [
        ComputePipelineRecipeSummarySchema.extend({
          offered: z.literal(true),
          trend: z.array(ComputePipelineTrendPointSchema),
        }),
        z.object({ recipe: z.string(), offered: z.literal(false) }).passthrough(),
      ]),
    ),
  })
  .passthrough();

export type ComputePipelineCoverageResponse = z.infer<typeof ComputePipelineCoverageResponseSchema>;

/** `GET /admin/compute/pipeline/runs/:stamp`: a run's checkpoints and the failures each lists. */
export const ComputePipelineRunDetailResponseSchema = z
  .object({
    status: z.string(),
    newest_version: nullableString,
    run: ComputePipelineRunViewSchema,
    checkpoints: z.array(
      z
        .object({
          checkpoint: z.string(),
          mark: z.string(),
          counts: ComputePipelineCountsSchema.nullable(),
          /** The last live report's counts, kept after reconciliation; null when it never reported. */
          live: ComputePipelineCountsSchema.nullable(),
          reconciled: z.boolean(),
          disagreement: z.boolean(),
          reported_at: nullableString,
          failures: z.array(
            z.object({ path: z.string(), code: z.string(), step: nullableString }).passthrough(),
          ),
          listed: z.number().int(),
          /**
           * Recordings that first stopped at this checkpoint (failed or skipped here, not at an earlier one)
           * and that the list leaves out; a recording stopped earlier is another checkpoint's to list.
           */
          unlisted: z.number().int(),
          failures_unreadable: z.boolean(),
        })
        .passthrough(),
    ),
    listed_codes: z.array(
      z.object({ checkpoint: z.string(), code: z.string(), count: z.number().int() }).passthrough(),
    ),
  })
  .passthrough();

export type ComputePipelineRunDetailResponse = z.infer<
  typeof ComputePipelineRunDetailResponseSchema
>;

// --- A run's quality (ADR 0137 decision 7, epic #2324 phase B3) -----------------------------------------------
//
// `GET /admin/compute/pipeline/runs/:stamp/quality`: where the run's derivative stands, in one word, and a
// page of the recordings that succeeded, from the recordings table stored under the derivative's key. The
// lists and the bound are literals for the website's drift tests, like the grid's.

/**
 * Where a run's derivative stands, one word, decided in this order:
 *  - `run_in_progress`: the stamp is `dispatched`: its job has not ended, so there is nothing to key yet;
 *  - `run_not_succeeded`: the stamp failed or was refused, so no derivative is made of it;
 *  - `not_keyed`: it succeeded and the derivative store decided to make none (`skip` names why;
 *    `duplicate_key` means an earlier run with the same inputs holds the derivative under that key);
 *  - `awaiting_derivative`: it succeeded and the store has not decided yet;
 *  - `failed`: the copy could not be trusted (`derivative.failure` names why);
 *  - `expired`: the row expired, or its date has passed (outside production, a canary 30 days after it was
 *    stored; in production, a row its dataset's deletion dated), so its files are deleted or about to be;
 *  - `copying`: its files are being copied;
 *  - `canary`: stored, and seen by administrators only;
 *  - `current`: stored, and the row public pages read while the dataset is public (`dataset_public`
 *    says whether it is now);
 *  - `superseded`: a stored `catalog` row a later one replaced;
 *  - `not_current`: stored and of a public class, but another such row of its dataset and recipe is newer,
 *    so it is not the row public pages read while the dataset is public.
 */
export const COMPUTE_RUN_QUALITY_STATES = [
  "run_in_progress",
  "run_not_succeeded",
  "not_keyed",
  "awaiting_derivative",
  "failed",
  "expired",
  "copying",
  "canary",
  "current",
  "superseded",
  "not_current",
] as const;

export type ComputeRunQualityState = (typeof COMPUTE_RUN_QUALITY_STATES)[number];

/**
 * What the recordings list holds, one word:
 *  - `listed`: the succeeded recordings, a page at a time;
 *  - `not_stored`: the derivative's files do not stand whole (no derivative, copying, failed or expired);
 *  - `store_unavailable`: the derivatives store is not bound, or could not be reached (logged);
 *  - `table_missing`: the stored derivative has no recordings table;
 *  - `table_too_large`: the table is over the read bound and was not read;
 *  - `table_unreadable`: the table does not parse as a recordings table (logged).
 */
export const COMPUTE_RUN_QUALITY_RECORDINGS_STATES = [
  "listed",
  "not_stored",
  "store_unavailable",
  "table_missing",
  "table_too_large",
  "table_unreadable",
] as const;

export type ComputeRunQualityRecordingsState =
  (typeof COMPUTE_RUN_QUALITY_RECORDINGS_STATES)[number];

/** Succeeded recordings per page. */
export const COMPUTE_RUN_QUALITY_PAGE_SIZE = 100;

/** `GET /admin/compute/pipeline/runs/:stamp/quality`: the run's derivative and a page of its recordings. */
export const ComputeRunQualityResponseSchema = z
  .object({
    stamp_id: z.number().int(),
    dataset_id: z.string(),
    version: z.string(),
    recipe: z.string(),
    recipe_version: z.string(),
    input: z.string(),
    stamp_state: z.string(),
    /**
     * Whether the dataset passes the quality route's gate now (active, public, not concealed, first
     * published, not withdrawn, not tombstoned): a `current` row is what its public page shows only then.
     */
    dataset_public: z.boolean(),
    /** One of {@link COMPUTE_RUN_QUALITY_STATES}; a string so a word the Worker grows never breaks a CLI. */
    quality: z.string(),
    /** The stamp's skip word (`derivative_skip`) when the store decided to make no derivative, or null. */
    skip: nullableString,
    derivative: z
      .object({
        key: z.string(),
        state: z.string(),
        retention: z.string(),
        failure: nullableString,
        created_at: z.string(),
        stored_at: nullableString,
        expires_at: nullableString,
        superseded_at: nullableString,
        serving_index: nullableString,
        /**
         * How many stores in scope the run left unread, for a partial derivative (ADR 0123, amendment
         * 2026-12-04); null for one that lacks none. Absent from a Worker older than the field.
         */
        unread_stores: z.number().int().nullable().optional(),
      })
      .passthrough()
      .nullable(),
    recordings: z
      .object({
        /** One of {@link COMPUTE_RUN_QUALITY_RECORDINGS_STATES}. */
        state: z.string(),
        /** Succeeded recordings the table lists, or null when it was not read. */
        succeeded: z.number().int().nullable(),
        /**
         * Succeeded rows left out: a path that is not a recording path the quality route takes. A table that
         * lists one path twice is refused whole (`table_unreadable`).
         */
        unlisted: z.number().int(),
        items: z.array(z.object({ path: z.string() }).passthrough()),
        /** The last path of this page when there are more; pass it as `after`. */
        next_after: nullableString,
      })
      .passthrough(),
  })
  .passthrough();

export type ComputeRunQualityResponse = z.infer<typeof ComputeRunQualityResponseSchema>;

// --- Reporting, holds, the observer and ACCESS reports (epic #2005 phase A7, #2012) ---------------------------

/** The most rows a listing answers with at once. */
export const COMPUTE_REPORT_PAGE_MAX = 200;

/** The shortest and longest reason an owner states for reading a record (the records bucket's own bounds). */
export const COMPUTE_RECORD_REASON_MIN = 8;
export const COMPUTE_RECORD_REASON_MAX = 200;

/** `GET /admin/compute/jobs`: a page of jobs, newest first; `next_after` continues it. */
export const ComputeJobsListResponseSchema = z
  .object({
    jobs: z.array(ComputeJobViewSchema),
    next_after: z.number().int().nullable(),
  })
  .passthrough();

export type ComputeJobsListResponse = z.infer<typeof ComputeJobsListResponseSchema>;

/** `GET /admin/compute/jobs?unmatched=1`: Expanse's rows that no job claims. */
export const ComputeUnmatchedResponseSchema = z
  .object({
    rows: z.array(
      z
        .object({
          slurm_job_id: z.string(),
          partition: z.string(),
          state: z.string(),
          elapsed_seconds: z.number().int(),
          alloc_nodes: z.number().int(),
          alloc_cpus: z.number().int(),
          alloc_gpus: z.number().int(),
          charged_milli: z.number().int().nullable(),
          ingested_at: z.string(),
        })
        .passthrough(),
    ),
    total: z.number().int(),
  })
  .passthrough();

export type ComputeUnmatchedResponse = z.infer<typeof ComputeUnmatchedResponseSchema>;

/** What reading one record for a job's summary found: present, absent, or present and unusable. */
export const COMPUTE_RECORD_STATUSES = ["ok", "missing", "unreadable"] as const;
export type ComputeRecordStatus = (typeof COMPUTE_RECORD_STATUSES)[number];

/**
 * `GET /admin/compute/records/:ref`: one job's index row, ledger entries, provenance and manifest summary.
 * OPEN (passthrough): the CLI never parses it with a strict compute schema (the amendment on #2006).
 */
export const ComputeRecordResponseSchema = z
  .object({
    job: ComputeJobViewSchema,
    identifiers: z.object({}).passthrough(),
    ledger: z.array(z.object({}).passthrough()),
    provenance: z.object({}).passthrough().nullable(),
    // Why `provenance` or `manifest` is null: the object is not there (`missing`) or is there and
    // cannot be read (`unreadable`); `ok` means the value is present, however empty. Optional so a
    // CLI newer than its Worker still reads the answer.
    provenance_status: z.enum(COMPUTE_RECORD_STATUSES).optional(),
    manifest: z
      .object({ files: z.number().int(), bytes: z.number().int() })
      .passthrough()
      .nullable(),
    manifest_status: z.enum(COMPUTE_RECORD_STATUSES).optional(),
    legal_hold: z.boolean(),
    retention_until: z.string().nullable().optional(),
    launcher_files: z.array(z.string()).optional(),
  })
  .passthrough();

export type ComputeRecordResponse = z.infer<typeof ComputeRecordResponseSchema>;

/** `POST /admin/compute/records/:ref/read`: an owner's reasoned read of one record. */
export const ComputeRecordReadResponseSchema = z
  .object({
    job_id: z.string(),
    name: z.string(),
    kind: z.string(),
    content: z.unknown().optional(),
    url: z.string().optional(),
    expires_at: z.string().optional(),
  })
  .passthrough();

export type ComputeRecordReadResponse = z.infer<typeof ComputeRecordReadResponseSchema>;

/** `GET /admin/compute/report`: one account's jobs and charge in a date range. */
export const ComputeAccountReportResponseSchema = z
  .object({
    account_id: z.number().int(),
    from: z.string(),
    to: z.string(),
    // `unsettled` and `open_hold_milli` are optional so a CLI newer than its Worker still reads the
    // answer; a job whose hold is open has charged nothing yet, and these say how much it still holds.
    totals: z
      .object({
        jobs: z.number().int(),
        charged_milli: z.number().int(),
        unsettled: z.number().int().optional(),
        open_hold_milli: z.number().int().optional(),
      })
      .passthrough(),
    // Each value is an open object (`jobs`, `charged_milli`, `unsettled`, `open_hold_milli`): a word the Worker adds is kept.
    by_pool: z.record(z.string(), z.object({}).passthrough()),
    /**
     * Runner jobs, kept APART from the service-unit totals above (ADR 0121: a runner-reported core-hour is
     * never added to an SU total): `totals` and `by_pool` count `accounting = 'su'` jobs only. `core_hours`
     * is the runners' own CPU seconds over 3600, rounded down to three decimals, and `partial_jobs` counts
     * the jobs whose usage the runner marked partial (a lower bound). Optional so a CLI that reads an
     * older Worker still parses its answer.
     */
    runner_totals: z
      .object({
        jobs: z.number().int(),
        wall_seconds: z.number().int(),
        cpu_seconds: z.number().int(),
        core_hours: z.number(),
        partial_jobs: z.number().int(),
        // How many of `jobs` have reported usage (below `jobs`, a zero sum is not zero usage) and how many of
        // those reported with no partial mark (completed before it was stored). Optional: an older Worker.
        reported_jobs: z.number().int().optional(),
        unmarked_jobs: z.number().int().optional(),
      })
      .passthrough()
      .optional(),
    jobs: z.array(z.object({}).passthrough()),
    truncated: z.boolean(),
  })
  .passthrough();

export type ComputeAccountReportResponse = z.infer<typeof ComputeAccountReportResponseSchema>;

/** The longest range, in days (both ends counted), `GET /admin/compute/reports/runners` answers for. */
export const COMPUTE_RUNNER_REPORT_DAYS_MAX = 366;

/**
 * What a human view appends to every runner figure the runner marked PARTIAL: under Docker or Podman it
 * cannot always measure all of a job's usage, so the figure is a lower bound (risk K14).
 */
export const COMPUTE_PARTIAL_USAGE_NOTE = " (partial: Docker or Podman)";

/**
 * What a human view appends to a runner figure that has usage but no mark: the job completed before the
 * mark was stored, so whether the figure is whole is UNKNOWN. Never shown as complete.
 */
export const COMPUTE_UNKNOWN_PARTIAL_NOTE = " (partial: unknown)";

/**
 * The clauses a runner total ends with, so a sum is never read as whole when it may not be: the jobs whose
 * usage the runner marked partial (a lower bound) and those that reported with no mark (unknown). Empty when
 * both counts are zero or absent.
 */
export function runnerMarkNotes(t: { partial_jobs: number; unmarked_jobs?: number }): string {
  const lower =
    t.partial_jobs > 0
      ? `; usage of ${t.partial_jobs} job(s) is a lower bound${COMPUTE_PARTIAL_USAGE_NOTE}`
      : "";
  const unknown =
    (t.unmarked_jobs ?? 0) > 0
      ? `; usage of ${t.unmarked_jobs} job(s) has no partial mark${COMPUTE_UNKNOWN_PARTIAL_NOTE}`
      : "";
  return lower + unknown;
}

/** The last line of the runners' usage report: whose figures these are, and that they are not service units. */
export const COMPUTE_RUNNER_USAGE_FOOTER = "Runner-reported usage; never service units.";

/**
 * `GET /admin/compute/reports/runners?from=&to=` (administrator): every runner registration's usage over a
 * date range, in the RUNNER'S OWN FIGURES (wall and CPU seconds, the largest resident memory) and never in
 * service units. A registration is named by its id and its fixed words; no identity is carried. OPEN, so a
 * field the Worker adds is kept.
 */
export const ComputeRunnersUsageResponseSchema = z
  .object({
    from: z.string(),
    to: z.string(),
    runners: z.array(
      z
        .object({
          id: z.string(),
          name: z.string(),
          site: z.string(),
          trust: z.string(),
          revoked: z.boolean(),
          jobs: z.number().int(),
          // Fixed state word to count; open, so a state the Worker adds is kept as it came.
          by_state: z.record(z.string(), z.unknown()),
          wall_seconds: z.number().int(),
          cpu_seconds: z.number().int(),
          core_hours: z.number(),
          max_rss_mb: z.number().int().nullable(),
          partial_jobs: z.number().int(),
          // As in `runner_totals` of the account report: optional for an older Worker.
          reported_jobs: z.number().int().optional(),
          unmarked_jobs: z.number().int().optional(),
        })
        .passthrough(),
    ),
    totals: z
      .object({
        jobs: z.number().int(),
        wall_seconds: z.number().int(),
        cpu_seconds: z.number().int(),
        core_hours: z.number(),
        partial_jobs: z.number().int(),
        reported_jobs: z.number().int().optional(),
        unmarked_jobs: z.number().int().optional(),
      })
      .passthrough(),
  })
  .passthrough();

export type ComputeRunnersUsageResponse = z.infer<typeof ComputeRunnersUsageResponseSchema>;

/** `GET /admin/compute/access-report`: for ACCESS, distinct gateway users and jobs by partition and source. */
export const ComputeAccessReportResponseSchema = z
  .object({
    quarter: z.string(),
    rows: z.array(
      z
        .object({
          partition: z.string(),
          source: z.string(),
          distinct_users: z.number().int(),
          jobs: z.number().int(),
        })
        .passthrough(),
    ),
    totals: z.object({ distinct_users: z.number().int(), jobs: z.number().int() }).passthrough(),
  })
  .passthrough();

export type ComputeAccessReportResponse = z.infer<typeof ComputeAccessReportResponseSchema>;

/** A legal hold. */
export const ComputeHoldViewSchema = z
  .object({
    id: z.number().int(),
    scope: z.string(),
    ref: z.string(),
    reason: z.string(),
    placed_by: z.number().int(),
    placed_at: z.string(),
    released_at: z.string().nullable(),
  })
  .passthrough();

export type ComputeHoldView = z.infer<typeof ComputeHoldViewSchema>;

/** `GET /admin/compute/holds`. */
export const ComputeHoldsResponseSchema = z
  .object({
    holds: z.array(ComputeHoldViewSchema),
    // True when more than 200 holds are active and this list is the oldest 200. Optional so a CLI that
    // reads an older Worker (which cut the list without saying so) still parses its answer.
    truncated: z.boolean().optional(),
  })
  .passthrough();

export type ComputeHoldsResponse = z.infer<typeof ComputeHoldsResponseSchema>;

/** `POST` and `DELETE /admin/compute/holds`. */
export const ComputeHoldResponseSchema = z.object({ hold: ComputeHoldViewSchema }).passthrough();

export type ComputeHoldResponse = z.infer<typeof ComputeHoldResponseSchema>;

/** `GET /admin/compute/access-reports`: ACCESS report rows in one state, and the `failed` rows counted by word. */
export const ComputeAccessReportsResponseSchema = z
  .object({
    rows: z.array(
      z
        .object({
          job_id: z.string(),
          state: z.string(),
          attempts: z.number().int(),
          last_error_code: z.string().nullable(),
          next_attempt_at: z.string(),
          sent_at: z.string().nullable(),
          created_at: z.string(),
        })
        .passthrough(),
    ),
    // Fixed word to count; open, so a word the Worker adds is kept as it came.
    failed_by_word: z.record(z.string(), z.unknown()),
    next_after: z.string().nullable(),
  })
  .passthrough();

export type ComputeAccessReportsResponse = z.infer<typeof ComputeAccessReportsResponseSchema>;

/** `POST /admin/compute/access-reports/:jobId/requeue`. */
export const ComputeRequeueResponseSchema = z
  .object({ ok: z.boolean(), job_id: z.string(), previous: z.string().nullable() })
  .passthrough();

export type ComputeRequeueResponse = z.infer<typeof ComputeRequeueResponseSchema>;

/** `POST /admin/compute/observer-runs`: the run and its token, shown once. */
export const ComputeObserverRunResponseSchema = z
  .object({ run_id: z.string(), token: z.string(), expires_in_minutes: z.number().int() })
  .passthrough();

export type ComputeObserverRunResponse = z.infer<typeof ComputeObserverRunResponseSchema>;

/**
 * `POST /admin/compute/jobs/:id/move-charge` (owner only, phase D4, #2025): the charge of a job that
 * skipped the reservation, which the tenant sweep wrote to the partner's pool `tenant`, moved to a
 * person's pool. `moved_milli` is the whole of that charge, in milli-SU; `pool` is the word of the two
 * pools; `replayed` is true when the move had already been made to this account. The `people` budget is
 * counted once: the unreserved entry counted the consumption, and the move does not count it again.
 */
export const ComputeMoveChargeResponseSchema = z
  .object({
    job_id: z.string(),
    to_account_id: z.number().int(),
    pool: z.string(),
    moved_milli: z.number().int(),
    replayed: z.boolean(),
    /** The account the job's Tapis owner mapped to, or null; the move names another only on the owner's word. */
    attributed_account_id: z.number().int().nullable().optional(),
    /** Whether the target is the account the job was attributed to. */
    owner_proven: z.boolean().optional(),
  })
  .passthrough();

export type ComputeMoveChargeResponse = z.infer<typeof ComputeMoveChargeResponseSchema>;

// `POST /admin/compute/derivatives/:key/takedown` (the owner; plan derivative-store-direct card K2, ADR 0174
// amendment of 2026-12-10): end one stored derivative. The body is `{ "category": <word>, "reference"?: <id> }`
// and holds no free text: a takedown may answer a request under the General Data Protection Regulation (GDPR),
// and its audit row is long-lived. The answer is the row, dated now.

/** Why a derivative is taken down, one word; the full reason lives where `reference` points. */
export const DERIVATIVE_TAKEDOWN_CATEGORIES = [
  "gdpr",
  "license",
  "defect",
  "superseded",
  "other",
] as const;

export type DerivativeTakedownCategory = (typeof DERIVATIVE_TAKEDOWN_CATEGORIES)[number];

/** A pointer to where the full reason lives (an issue or a ticket id), never prose: no space, 1 to 100 characters. */
export const DERIVATIVE_TAKEDOWN_REFERENCE_RE = /^[A-Za-z0-9#:/._-]{1,100}$/;

/**
 * The answer to a takedown: the derivative's row, dated now (`expires_at`) and marked (`taken_down_at`), still
 * `copying` or `stored` until the next daily pass marks it `expired` and deletes its objects. Open, so a column
 * the Worker adds is kept.
 */
export const DerivativeTakedownResponseSchema = z
  .object({
    ok: z.literal(true),
    derivative: z
      .object({
        key: z.string(),
        dataset_id: z.string(),
        state: z.string(),
        retention: z.string(),
        expires_at: z.string().nullable(),
        doi: z.string().nullable(),
        location: z.string().nullable().optional(),
        taken_down_at: z.string().nullable().optional(),
        /** `legacy` or `folder` (`derivativeLayout`); absent from a Worker older than the field. */
        layout: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();

export type DerivativeTakedownResponse = z.infer<typeof DerivativeTakedownResponseSchema>;

// The layout of a derivative's files, as an administrator's view of a row names it (plan
// derivative-store-direct, card D3): `legacy` while the row's `location` column is set (its files are under
// `d/{key}/` in the R2 derivative bucket, and it is never promoted), `folder` once it is NULL (its files are in
// its own job's folder of the public store, and its private files under the records prefix). Derived, never
// stored: the view's `location` member is where the files are, whichever layout holds them.

/** The two layouts of a derivative's files. */
export const DERIVATIVE_LAYOUTS = ["legacy", "folder"] as const;

export type DerivativeLayout = (typeof DERIVATIVE_LAYOUTS)[number];

/** A row's layout, from its raw `location` column: `legacy` while it is set, `folder` once it is NULL. */
export function derivativeLayout(location: string | null): DerivativeLayout {
  return location === null ? "folder" : "legacy";
}

// `POST /admin/compute/derivatives/:key/relocate` (admin; plan derivative-store-direct card D3, ADR 0175
// decision 5): move one stored `legacy` derivative into the public store, a bounded step a call. The body is
// empty. Each call answers the step it took, in this order over the calls of one relocation:
//  - `copying`: it copied some files to their targets, and some are still to copy;
//  - `switched`: every file was at its target, both descriptions were written and the row now names its folder;
//  - `cleaning`: it deleted some of the old `d/{key}/` objects, and some are left;
//  - `done`: nothing is left under `d/{key}/`.
// A refusal is `{ error, code }`; a call that changed nothing says so by its word.

/** The steps of a relocation, in the order its calls take them. */
export const DERIVATIVE_RELOCATE_STEPS = ["copying", "switched", "cleaning", "done"] as const;

export type DerivativeRelocateStep = (typeof DERIVATIVE_RELOCATE_STEPS)[number];

/**
 * The answer to one relocation call: its step, the counts of this call (`copied` files written, `skipped` files
 * found already at their targets, `deleted` old objects), how many files the derivative has and how many stand at
 * their targets after the call, and the row as it now stands. Open, so a member the Worker adds is kept; `step`
 * is a string here, since a released command must not break on a step it does not know.
 */
export const DerivativeRelocateResponseSchema = z
  .object({
    ok: z.literal(true),
    step: z.string(),
    files: z.number().int(),
    at_target: z.number().int(),
    copied: z.number().int(),
    skipped: z.number().int(),
    deleted: z.number().int(),
    derivative: z
      .object({
        key: z.string(),
        dataset_id: z.string(),
        state: z.string(),
        retention: z.string(),
        location: z.string().nullable(),
        layout: z.string(),
      })
      .passthrough(),
  })
  .passthrough();

export type DerivativeRelocateResponse = z.infer<typeof DerivativeRelocateResponseSchema>;

// `POST /admin/compute/derivatives/sync` (admin; portable compute card V1b, ADR 0123): one bounded pass of the
// derivative store, answered as its counts. The counts of the direct store (card D2) and of the orphan sweep (card
// D4: folders of direct products that never became a stored derivative, swept 7 days after their job ended) are
// optional, so a released command reads a Worker from before them.

/**
 * The answer to a sync: what the pass did, counts only, never a key or a path. Open, so a count the Worker adds is
 * kept; `derivative_unkeyable` maps a fixed word to how many stamps it skipped, and a value that is not a number is
 * kept too (a reader prints the numbers).
 */
export const DerivativeSyncResponseSchema = z
  .object({
    ok: z.literal(true),
    examined: z.number(),
    created: z.number(),
    duplicate: z.number(),
    derivative_unkeyable: z.record(z.string(), z.unknown()),
    copied: z.number(),
    stored: z.number(),
    failed: z.number(),
    expired: z.number(),
    deleted: z.number(),
    later: z.number(),
    errored: z.number(),
    /** The direct store's counts (card D2); absent from an older Worker. */
    awaiting_addresses: z.number().optional(),
    verified: z.number().optional(),
    /** Orphaned folders swept this pass (card D4); absent from an older Worker. */
    orphans_deleted: z.number().optional(),
    /** Orphaned folders decided and not yet swept, the whole backlog (card D4); absent from an older Worker. */
    orphans_waiting: z.number().optional(),
    /** Of those, the folders whose job ended 7 days ago or more that a pass has not finished (card D4). */
    orphans_overdue: z.number().optional(),
    /** Finished products ended 7 days ago that no sync has decided, never deleted (card D4). */
    orphans_undecided: z.number().optional(),
    /** Deleted datasets that still owe a purge of their derivatives after this pass (card D8); absent from an older Worker. */
    datasets_purging: z.number().optional(),
    /** Object versions, delete markers and records objects of deleted datasets purged this pass (card D8). */
    objects_purged: z.number().optional(),
  })
  .passthrough();

export type DerivativeSyncResponse = z.infer<typeof DerivativeSyncResponseSchema>;

const releasePointerView = z
  .object({
    release: z.string(),
    recompute: PipelineRecomputeSchema.optional(),
    images: z
      .object({
        cuda: z.object({ digest: z.string() }).passthrough(),
        cpu: z.object({ digest: z.string() }).passthrough().optional(),
      })
      .passthrough(),
  })
  .passthrough();
const releaseObjectView = z
  .object({
    release: z.string(),
    flavor: z.string(),
    image: z.object({ ref: z.string(), digest: z.string() }).passthrough(),
    manifest_format: z.string().optional(),
    manifest_text: z.string(),
    sif_digest: z.string().optional(),
  })
  .passthrough();
const releaseChanges = z.array(
  z.object({ recipe: z.string(), change: z.string(), class: z.string() }).passthrough(),
);
const releaseDiffView = z
  .object({
    changes: z.array(z.object({ recipe: z.string(), fields: z.array(z.string()) }).passthrough()),
    refusals: z.array(z.string()),
    classification: releaseChanges.optional(),
  })
  .passthrough();
const releasePair = z.object({ dataset_id: z.string(), recipe: z.string() });
const canaryVerdicts = ["no_canary_policy", "passed", "failed", "pending"] as const;
export const ComputeCanaryVerdictSchema = z
  .object({
    verdict: z.enum(canaryVerdicts),
    pairs: z.array(
      releasePair
        .extend({
          stamp_id: z.number().nullable(),
          state: z.string().nullable(),
          refusal_code: z.string().nullable(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export const ComputeReleaseCanaryResponseSchema = z
  .object({
    dry_run: z.boolean(),
    image_file: z.string(),
    stopped: z.boolean().optional(),
    pairs: z.array(
      releasePair
        .extend({
          result: z.enum([
            "would_dispatch",
            "waiting_for_runner",
            "records_not_written",
            "not_tried",
            ...(Object.keys(COMPUTE_PIPELINE_REFUSAL_STATUS) as ComputePipelineRefusal[]),
          ]),
          job_id: z.string().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export const ComputeReleaseAdmitResponseSchema = z
  .object({
    object: releaseObjectView,
    dry_run: z.boolean(),
    created: z.boolean().optional(),
  })
  .passthrough();
export const ComputeReleaseShowResponseSchema = z
  .object({
    object: releaseObjectView.nullable(),
    verification: z.enum(["verified", "tampered", "unreadable"]),
    diff: releaseDiffView.optional(),
    canary: ComputeCanaryVerdictSchema.optional(),
    waiting_revoked_jobs: z.number().optional(),
  })
  .passthrough();
export const ComputeReleaseListResponseSchema = z
  .object({
    current: releasePointerView.nullable(),
    releases: z.array(
      z
        .object({
          digest: z.string(),
          release: z.string(),
          flavor: z.string(),
          admitted_at: z.string(),
          verdict: z.enum([...canaryVerdicts, "not_read", "unavailable"]).optional(),
        })
        .passthrough(),
    ),
    history: z.array(
      z
        .object({
          version: z.number().int(),
          created_at: z.string(),
          pointer: z.union([releasePointerView, z.literal("unreadable")]).nullable(),
        })
        .passthrough(),
    ),
    truncated: z.boolean(),
  })
  .passthrough();
export const ComputeReleaseChangeResponseSchema = z
  .object({
    dry_run: z.boolean(),
    pointer: releasePointerView.nullable(),
    version: z.number().int().optional(),
    policy: z.object({}).passthrough().optional(),
  })
  .passthrough();
export const ComputeReleasePromoteResponseSchema = ComputeReleaseChangeResponseSchema.extend({
  diff: releaseDiffView,
  objects: z.array(releaseObjectView),
  canary: ComputeCanaryVerdictSchema.optional(),
  recompute: z
    .object({
      chosen: PipelineRecomputeSchema,
      upper_bound: z.literal(true).optional(),
      counts: z.array(
        z
          .object({
            recipe: z.string(),
            input: z.string(),
            new: z.number().int().nonnegative(),
            all: z.number().int().nonnegative(),
          })
          .passthrough(),
      ),
    })
    .passthrough()
    .optional(),
});
export const ComputeReleaseCandidateResponseSchema = ComputeReleaseChangeResponseSchema.extend({
  candidate: z.object({ digest: z.string(), manifest_sha256: z.string() }).passthrough(),
  changes: releaseChanges.optional(),
});
