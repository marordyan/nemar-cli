/**
 * NEMAR API client: the compute gateway's policy and allocation pools (epic #2005 phase A2, #2007;
 * ADR 0118), `/admin/compute`. Owner and admin roles.
 *
 * Every response is parsed with an OPEN schema (shared/contract/compute-admin.ts): a Worker that
 * adds a key, at the top level or nested, must not break a released CLI. The strict schema of the
 * owner policy is for what `policy set` sends, and `policy show` never parses a response with it.
 * A refusal answers `{ error: <sentence>, code: <word> }`: the sentence is `ApiError.message`, and
 * the word is in `ApiError.rawBody.code` (never `ApiError.code`, which is the body's `error`, the
 * sentence, under this convention); `computeRefusalCode` below reads it, and `pipeline run` uses it.
 */

import {
  type ComputeAccessRequestBody,
  type ComputeAccessRequestResponse,
  computeAccessRequestResponseSchema,
} from "../../../shared/contract/compute-access.js";
import {
  type ComputeAccessReportResponse,
  ComputeAccessReportResponseSchema,
  type ComputeAccessReportsResponse,
  ComputeAccessReportsResponseSchema,
  type ComputeAccountPoolsResponse,
  ComputeAccountPoolsResponseSchema,
  type ComputeAccountReportResponse,
  ComputeAccountReportResponseSchema,
  type ComputeHoldResponse,
  ComputeHoldResponseSchema,
  type ComputeHoldsResponse,
  ComputeHoldsResponseSchema,
  type ComputeJobAdminResponse,
  ComputeJobAdminResponseSchema,
  type ComputeJobsListResponse,
  ComputeJobsListResponseSchema,
  type ComputeMoveChargeResponse,
  ComputeMoveChargeResponseSchema,
  type ComputeObserverRunResponse,
  ComputeObserverRunResponseSchema,
  type ComputePipelineGridResponse,
  ComputePipelineGridResponseSchema,
  type ComputePipelineRunDetailResponse,
  ComputePipelineRunDetailResponseSchema,
  type ComputePipelineRunRequest,
  type ComputePipelineRunResponse,
  ComputePipelineRunResponseSchema,
  type ComputePipelineStatusResponse,
  ComputePipelineStatusResponseSchema,
  type ComputePolicyResponse,
  ComputePolicyResponseSchema,
  type ComputePoolAdjustRequest,
  type ComputePoolGrantRequest,
  type ComputePoolHolderKind,
  type ComputePoolWriteResponse,
  ComputePoolWriteResponseSchema,
  type ComputePoolsResponse,
  ComputePoolsResponseSchema,
  type ComputeRecordReadResponse,
  ComputeRecordReadResponseSchema,
  type ComputeRecordResponse,
  ComputeRecordResponseSchema,
  ComputeReleaseAdmitResponseSchema,
  ComputeReleaseCanaryResponseSchema,
  ComputeReleaseCandidateResponseSchema,
  ComputeReleaseChangeResponseSchema,
  ComputeReleaseListResponseSchema,
  ComputeReleasePromoteResponseSchema,
  ComputeReleaseShowResponseSchema,
  type ComputeRequeueResponse,
  ComputeRequeueResponseSchema,
  type ComputeRunQualityResponse,
  ComputeRunQualityResponseSchema,
  type ComputeStatusResponse,
  ComputeStatusResponseSchema,
  type ComputeUnmatchedResponse,
  ComputeUnmatchedResponseSchema,
  type DerivativeRelocateResponse,
  DerivativeRelocateResponseSchema,
  type DerivativeTakedownCategory,
  type DerivativeTakedownResponse,
  DerivativeTakedownResponseSchema,
} from "../../../shared/contract/compute-admin.js";
import {
  type ComputeCancelResponse,
  ComputeCancelResponseSchema,
} from "../../../shared/contract/compute-responses.js";
import type {
  ComputeFinalizeRequest,
  ComputeSubmitRequest,
} from "../../../shared/contract/compute-submit-request.js";
import {
  COMPUTE_IDEMPOTENCY_HEADER,
  COMPUTE_LOG_COPY_CUT_HEADER,
  COMPUTE_LOG_TAIL_QUERY,
  COMPUTE_LOG_WINDOW_HEADER,
  COMPUTE_TRUNCATED_HEADER,
  type ComputeFinalizeResponse,
  ComputeFinalizeResponseSchema,
  type ComputeLogWindow,
  type ComputeResultsResponse,
  ComputeResultsResponseSchema,
  type ComputeSubmitResponse,
  ComputeSubmitResponseSchema,
} from "../../../shared/contract/compute-submit.js";
import {
  type ComputeMeResponse,
  ComputeMeResponseSchema,
  type ComputeUsageResponse,
  ComputeUsageResponseSchema,
  type ComputeUserJobResponse,
  ComputeUserJobResponseSchema,
  type ComputeUserJobsResponse,
  ComputeUserJobsResponseSchema,
} from "../../../shared/contract/compute-user.js";
import type {
  PipelineCanarySettings,
  PipelineRecompute,
} from "../../../shared/contract/compute.js";
import { type RequestOptions, request } from "./client.js";
import { ApiError } from "./errors.js";

/** `GET /admin/compute/policy` (owner): the policy in force, or the default while none is set. */
export async function getComputePolicy(): Promise<ComputePolicyResponse> {
  return request("/admin/compute/policy", {}, true, ComputePolicyResponseSchema);
}

/** `PUT /admin/compute/policy` (owner): the next version, which the Worker validates strictly again. */
export async function putComputePolicy(
  policy: unknown,
  note?: string,
  forcePartnerOff = false,
): Promise<ComputePolicyResponse> {
  return request(
    "/admin/compute/policy",
    {
      method: "PUT",
      body: JSON.stringify({
        policy,
        ...(note === undefined ? {} : { note }),
        ...(forcePartnerOff ? { force_partner_off: true } : {}),
      }),
    },
    true,
    ComputePolicyResponseSchema,
  );
}

const RELEASE_PATH = "/admin/compute/releases";
const releasePost = (body: object) => ({ method: "POST", body: JSON.stringify(body) });

export const admitComputeRelease = (input: {
  image: string;
  manifest: string;
  release?: string;
  flavor?: "cpu" | "cuda";
  sif_digest?: string;
  admitted_by?: "workflow";
  run_id?: number;
  apply?: boolean;
}) => request(RELEASE_PATH, releasePost(input), true, ComputeReleaseAdmitResponseSchema);

export const showComputeRelease = (digest: string) =>
  request(
    `${RELEASE_PATH}/${encodeURIComponent(digest)}`,
    {},
    true,
    ComputeReleaseShowResponseSchema,
  );

export const listComputeReleases = () =>
  request(RELEASE_PATH, {}, true, ComputeReleaseListResponseSchema);

type ReleaseChange = { note?: string; apply?: boolean };
export const revokeComputeRelease = (digest: string, input: ReleaseChange) =>
  request(
    `${RELEASE_PATH}/${encodeURIComponent(digest)}/revoke`,
    releasePost(input),
    true,
    ComputeReleaseChangeResponseSchema,
  );

export const setComputeReleaseCandidate = (
  digest: string,
  input: ReleaseChange & { canary?: PipelineCanarySettings; accept?: boolean },
) =>
  request(
    `${RELEASE_PATH}/${encodeURIComponent(digest)}/candidate`,
    releasePost(input),
    true,
    ComputeReleaseCandidateResponseSchema,
  );

export const runComputeReleaseCanary = (digest: string, apply?: boolean) =>
  request(
    `${RELEASE_PATH}/${encodeURIComponent(digest)}/canary`,
    releasePost({ apply }),
    true,
    ComputeReleaseCanaryResponseSchema,
  );
export const promoteComputeRelease = (
  input: ReleaseChange & {
    cuda: string;
    cpu?: string;
    accept?: boolean;
    recompute?: PipelineRecompute;
  },
) =>
  request(`${RELEASE_PATH}/promote`, releasePost(input), true, ComputeReleasePromoteResponseSchema);

export const changeComputeRelease = (action: "rollback" | "clear", input: ReleaseChange) =>
  request(
    `${RELEASE_PATH}/${action}`,
    releasePost(input),
    true,
    ComputeReleaseChangeResponseSchema,
  );

/** `GET /admin/compute/pools` (admin): a keyset page, at most 200; `next_after` continues it. */
export async function listComputePools(
  q: { holderKind?: ComputePoolHolderKind; after?: number; limit?: number } = {},
): Promise<ComputePoolsResponse> {
  const params = new URLSearchParams();
  if (q.holderKind) params.set("holder_kind", q.holderKind);
  if (q.after !== undefined) params.set("after", String(q.after));
  if (q.limit !== undefined) params.set("limit", String(q.limit));
  const query = params.toString() ? `?${params.toString()}` : "";
  return request(`/admin/compute/pools${query}`, {}, true, ComputePoolsResponseSchema);
}

/** `GET /admin/compute/pools/by-id/:accountId` (admin): the account's pools; none yet is an empty list. */
export async function getAccountComputePools(
  accountId: number,
): Promise<ComputeAccountPoolsResponse> {
  return request(
    `/admin/compute/pools/by-id/${accountId}`,
    {},
    true,
    ComputeAccountPoolsResponseSchema,
  );
}

function post(
  path: string,
  body: unknown,
  idempotencyKey: string,
): Promise<ComputePoolWriteResponse> {
  return request(
    path,
    {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Idempotency-Key": idempotencyKey },
    },
    true,
    ComputePoolWriteResponseSchema,
  );
}

/** `POST /admin/compute/pools/by-id/:accountId/grant` (admin). One key for one request, ever. */
export async function grantAccountComputePool(
  accountId: number,
  body: ComputePoolGrantRequest,
  idempotencyKey: string,
): Promise<ComputePoolWriteResponse> {
  return post(`/admin/compute/pools/by-id/${accountId}/grant`, body, idempotencyKey);
}

/** `POST /admin/compute/pools/by-id/:accountId/adjust` (admin). */
export async function adjustAccountComputePool(
  accountId: number,
  body: ComputePoolAdjustRequest,
  idempotencyKey: string,
): Promise<ComputePoolWriteResponse> {
  return post(`/admin/compute/pools/by-id/${accountId}/adjust`, body, idempotencyKey);
}

/** `POST /admin/compute/pools/platform/:key/grant` (owner): a platform budget. */
export async function grantPlatformComputePool(
  key: string,
  body: ComputePoolGrantRequest,
  idempotencyKey: string,
): Promise<ComputePoolWriteResponse> {
  return post(
    `/admin/compute/pools/platform/${encodeURIComponent(key)}/grant`,
    body,
    idempotencyKey,
  );
}

/** `POST /admin/compute/pools/platform/:key/adjust` (owner). */
export async function adjustPlatformComputePool(
  key: string,
  body: ComputePoolAdjustRequest,
  idempotencyKey: string,
): Promise<ComputePoolWriteResponse> {
  return post(
    `/admin/compute/pools/platform/${encodeURIComponent(key)}/adjust`,
    body,
    idempotencyKey,
  );
}

/**
 * `GET /admin/compute/status` (admin): the switches as the Worker reads them, whether Tapis, the two
 * compute buckets with their signing secrets and the ACCESS key are configured, and one token mint
 * and one health call, as booleans and fixed words (epic #2005 phase A4, #2009).
 */
export async function getComputeStatus(): Promise<ComputeStatusResponse> {
  return request("/admin/compute/status", {}, true, ComputeStatusResponseSchema);
}

/**
 * `POST /admin/compute/jobs/:id/cancel` (admin): cancel a job at Tapis (a job that never started is ended
 * here and its hold released). The Worker records the intent and carries it out; a job Tapis could not be
 * asked about is retried by the Worker's own sweep.
 */
export async function cancelComputeJobAsAdmin(jobId: string): Promise<ComputeJobAdminResponse> {
  return request(
    `/admin/compute/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: "POST" },
    true,
    ComputeJobAdminResponseSchema,
  );
}

/**
 * `POST /admin/compute/jobs/:id/advance` (admin): one step of a job, wherever it is: a `created` job is
 * submitted, a submitted one is read back from Tapis and applied, and a finished one gets what it is
 * owed. The way a job advances in development, where no compute cron runs.
 */
export async function advanceComputeJobAsAdmin(jobId: string): Promise<ComputeJobAdminResponse> {
  return request(
    `/admin/compute/jobs/${encodeURIComponent(jobId)}/advance`,
    { method: "POST" },
    true,
    ComputeJobAdminResponseSchema,
  );
}

/**
 * `POST /admin/compute/jobs/:id/move-charge` (owner): move the charge of a job that skipped the reservation
 * from the partner's pool to one account's pool. One batch on the Worker; a repeat of the same move is a
 * replay.
 */
export async function moveComputeCharge(
  jobId: string,
  toAccountId: number,
  confirmUnprovenOwner = false,
): Promise<ComputeMoveChargeResponse> {
  return request(
    `/admin/compute/jobs/${encodeURIComponent(jobId)}/move-charge`,
    {
      method: "POST",
      body: JSON.stringify({
        to_account_id: toAccountId,
        ...(confirmUnprovenOwner ? { confirm_unproven_owner: true } : {}),
      }),
    },
    true,
    ComputeMoveChargeResponseSchema,
  );
}

/**
 * `POST /admin/compute/pipeline/run` (admin): run a recipe over one dataset version, or over the next
 * datasets it has not been run over (`eligible` with a `limit`), or say what that would do (`dry_run`,
 * which reads only). A refusal about the one named dataset answers an error with its word in
 * `rawBody.code` (see {@link computeRefusalCode}); a run over the queue answers 200 with each dataset's
 * outcome and the word that stopped it, if one did (epic #2005 phase A6, #2011).
 */
export async function runComputePipeline(
  body: ComputePipelineRunRequest,
): Promise<ComputePipelineRunResponse> {
  return request(
    "/admin/compute/pipeline/run",
    { method: "POST", body: JSON.stringify(body) },
    true,
    ComputePipelineRunResponseSchema,
  );
}

/** What `GET /admin/compute/pipeline/status` filters by; `before` continues a page. */
export interface ComputePipelineStatusQuery {
  recipe?: string;
  dataset?: string;
  state?: string;
  before?: number;
  limit?: number;
}

/**
 * `GET /admin/compute/pipeline/status` (admin): the stamps, newest first, after the Worker synced them
 * with their jobs. `next_before` continues the page.
 */
export async function getComputePipelineStatus(
  q: ComputePipelineStatusQuery = {},
): Promise<ComputePipelineStatusResponse> {
  const params = new URLSearchParams();
  if (q.recipe) params.set("recipe", q.recipe);
  if (q.dataset) params.set("dataset", q.dataset);
  if (q.state) params.set("state", q.state);
  if (q.before !== undefined) params.set("before", String(q.before));
  if (q.limit !== undefined) params.set("limit", String(q.limit));
  const query = params.toString() ? `?${params.toString()}` : "";
  return request(
    `/admin/compute/pipeline/status${query}`,
    {},
    true,
    ComputePipelineStatusResponseSchema,
  );
}

/** What `GET /admin/compute/pipeline/grid` filters by; `after` continues a page. */
export interface ComputePipelineGridQuery {
  recipe: string;
  recipeVersion?: string;
  /** `tapis` or `runner`. */
  executor?: string;
  /** A runner registration's id. */
  runner?: string;
  /** A grid status word. */
  status?: string;
  dataset?: string;
  after?: string;
  limit?: number;
  /** Bring the open stamps up to date with their jobs first (the CLI asks; the website never does). */
  sync?: boolean;
}

/**
 * `GET /admin/compute/pipeline/grid` (admin; ADR 0134 decision 5, epic #2324 phase 4a): datasets by
 * checkpoints for one recipe, a page by dataset id, with the totals over the whole filtered set.
 */
export async function getComputePipelineGrid(
  q: ComputePipelineGridQuery,
): Promise<ComputePipelineGridResponse> {
  const params = new URLSearchParams();
  params.set("recipe", q.recipe);
  if (q.recipeVersion) params.set("recipe_version", q.recipeVersion);
  if (q.executor) params.set("executor", q.executor);
  if (q.runner) params.set("runner", q.runner);
  if (q.status) params.set("status", q.status);
  if (q.dataset) params.set("dataset", q.dataset);
  if (q.after) params.set("after", q.after);
  if (q.limit !== undefined) params.set("limit", String(q.limit));
  if (q.sync) params.set("sync", "1");
  return request(
    `/admin/compute/pipeline/grid?${params.toString()}`,
    {},
    true,
    ComputePipelineGridResponseSchema,
  );
}

/** `GET /admin/compute/pipeline/runs/:stamp` (admin): one run's checkpoints and the failures each lists. */
export async function getComputePipelineRun(
  stampId: number,
): Promise<ComputePipelineRunDetailResponse> {
  return request(
    `/admin/compute/pipeline/runs/${encodeURIComponent(String(stampId))}`,
    {},
    true,
    ComputePipelineRunDetailResponseSchema,
  );
}

/**
 * `GET /admin/compute/pipeline/runs/:stamp/quality` (admin; epic #2324 phase B3): where the run's derivative
 * stands, and a page of its succeeded recordings after `after`.
 */
export async function getComputeRunQuality(
  stampId: number,
  after?: string,
): Promise<ComputeRunQualityResponse> {
  const query = after === undefined ? "" : `?${new URLSearchParams({ after }).toString()}`;
  return request(
    `/admin/compute/pipeline/runs/${encodeURIComponent(String(stampId))}/quality${query}`,
    {},
    true,
    ComputeRunQualityResponseSchema,
  );
}

// --- Reporting, holds, ACCESS reports and the observer (epic #2005 phase A7, #2012) ---------------------------

/** What `GET /admin/compute/jobs` filters by; `after` continues a page. */
export interface ComputeJobsQuery {
  flag?: string;
  state?: string;
  account?: number;
  /** `tapis` or `runner`. */
  executor?: string;
  /** `su` or `none`. */
  accounting?: string;
  /** A runner registration's id. */
  runner?: string;
  limit?: number;
  after?: number;
}

const queryString = (params: URLSearchParams) => (params.toString() ? `?${params.toString()}` : "");

/** `GET /admin/compute/jobs` (admin): jobs by flag, state and account, newest first. No identity. */
export async function listComputeJobs(q: ComputeJobsQuery = {}): Promise<ComputeJobsListResponse> {
  const params = new URLSearchParams();
  if (q.flag) params.set("flag", q.flag);
  if (q.state) params.set("state", q.state);
  if (q.account !== undefined) params.set("account", String(q.account));
  if (q.executor) params.set("executor", q.executor);
  if (q.accounting) params.set("accounting", q.accounting);
  if (q.runner) params.set("runner", q.runner);
  if (q.limit !== undefined) params.set("limit", String(q.limit));
  if (q.after !== undefined) params.set("after", String(q.after));
  return request(
    `/admin/compute/jobs${queryString(params)}`,
    {},
    true,
    ComputeJobsListResponseSchema,
  );
}

/** `GET /admin/compute/jobs?unmatched=1` (admin): Expanse's rows that no job claims. */
export async function listUnmatchedComputeRows(limit?: number): Promise<ComputeUnmatchedResponse> {
  const params = new URLSearchParams({ unmatched: "1" });
  if (limit !== undefined) params.set("limit", String(limit));
  return request(
    `/admin/compute/jobs${queryString(params)}`,
    {},
    true,
    ComputeUnmatchedResponseSchema,
  );
}

/**
 * `GET /admin/compute/records/:ref` (admin): one job by its NEMAR id, Tapis uuid or Slurm id. The answer
 * is parsed OPEN (unknown keys kept), never with a strict compute schema.
 */
export async function getComputeRecord(ref: string): Promise<ComputeRecordResponse> {
  return request(
    `/admin/compute/records/${encodeURIComponent(ref)}`,
    {},
    true,
    ComputeRecordResponseSchema,
  );
}

/** `POST /admin/compute/records/:ref/read` (owner): one record, with a stated reason, audited first. */
export async function readComputeRecord(
  ref: string,
  name: string,
  reason: string,
): Promise<ComputeRecordReadResponse> {
  return request(
    `/admin/compute/records/${encodeURIComponent(ref)}/read`,
    { method: "POST", body: JSON.stringify({ name, reason }) },
    true,
    ComputeRecordReadResponseSchema,
  );
}

/** `GET /admin/compute/report` (admin): one account's jobs and charge from one date to another. */
export async function getComputeAccountReport(q: {
  account: number;
  from: string;
  to: string;
}): Promise<ComputeAccountReportResponse> {
  const params = new URLSearchParams({
    account: String(q.account),
    from: q.from,
    to: q.to,
  });
  return request(
    `/admin/compute/report${queryString(params)}`,
    {},
    true,
    ComputeAccountReportResponseSchema,
  );
}

/** `GET /admin/compute/access-report` (admin): for ACCESS, a quarter's distinct gateway users and jobs. */
export async function getComputeAccessReport(
  quarter: string,
): Promise<ComputeAccessReportResponse> {
  const params = new URLSearchParams({ quarter });
  return request(
    `/admin/compute/access-report${queryString(params)}`,
    {},
    true,
    ComputeAccessReportResponseSchema,
  );
}

/** `GET /admin/compute/holds` (admin): the active legal holds, optionally for one target. */
export async function listComputeHolds(
  q: { scope?: string; ref?: string } = {},
): Promise<ComputeHoldsResponse> {
  const params = new URLSearchParams();
  if (q.scope) params.set("scope", q.scope);
  if (q.ref) params.set("ref", q.ref);
  return request(
    `/admin/compute/holds${queryString(params)}`,
    {},
    true,
    ComputeHoldsResponseSchema,
  );
}

/** `POST /admin/compute/holds` (owner): a legal hold on a job or an account. */
export async function placeComputeHold(body: {
  scope: string;
  ref: string;
  reason: string;
}): Promise<ComputeHoldResponse> {
  return request(
    "/admin/compute/holds",
    { method: "POST", body: JSON.stringify(body) },
    true,
    ComputeHoldResponseSchema,
  );
}

/** `DELETE /admin/compute/holds/:id` (owner): release a hold (the row stays). */
export async function releaseComputeHold(id: number): Promise<ComputeHoldResponse> {
  return request(
    `/admin/compute/holds/${id}`,
    { method: "DELETE" },
    true,
    ComputeHoldResponseSchema,
  );
}

/** `GET /admin/compute/access-reports` (admin): ACCESS report rows in one state, and `failed` ones by word. */
export async function listComputeAccessReports(
  q: { state?: string; limit?: number; after?: string } = {},
): Promise<ComputeAccessReportsResponse> {
  const params = new URLSearchParams();
  if (q.state) params.set("state", q.state);
  if (q.limit !== undefined) params.set("limit", String(q.limit));
  if (q.after) params.set("after", q.after);
  return request(
    `/admin/compute/access-reports${queryString(params)}`,
    {},
    true,
    ComputeAccessReportsResponseSchema,
  );
}

/**
 * `POST /admin/compute/access-reports/:jobId/requeue` (owner): put a `failed` ACCESS report back to
 * `pending`. The body carries the owner's explicit acknowledgement that ACCESS did NOT record it: an
 * unknown outcome is never resent by code (a report may be lost, never doubled).
 */
export async function requeueComputeAccessReport(jobId: string): Promise<ComputeRequeueResponse> {
  return request(
    `/admin/compute/access-reports/${encodeURIComponent(jobId)}/requeue`,
    { method: "POST", body: JSON.stringify({ confirmed_not_recorded: true }) },
    true,
    ComputeRequeueResponseSchema,
  );
}

/** `POST /admin/compute/observer-runs` (admin): mint the observer's one-hour token. Shown once. */
export async function mintComputeObserverRun(): Promise<ComputeObserverRunResponse> {
  return request(
    "/admin/compute/observer-runs",
    { method: "POST" },
    true,
    ComputeObserverRunResponseSchema,
  );
}

/**
 * `POST /admin/compute/derivatives/:key/takedown` (the owner; plan derivative-store-direct card K2): date one
 * `canary` or `catalog` derivative now, for good, so the next daily pass ends it. A category word and an
 * optional reference (an issue or ticket id), never free text.
 */
export async function takedownComputeDerivative(
  key: string,
  category: DerivativeTakedownCategory,
  reference?: string,
): Promise<DerivativeTakedownResponse> {
  return request(
    `/admin/compute/derivatives/${encodeURIComponent(key)}/takedown`,
    {
      method: "POST",
      body: JSON.stringify(reference === undefined ? { category } : { category, reference }),
    },
    true,
    DerivativeTakedownResponseSchema,
  );
}

/**
 * `POST /admin/compute/derivatives/:key/relocate` (admin; plan derivative-store-direct card D3): one bounded step
 * of moving a stored derivative from `d/<key>/` in the private derivative bucket into its folder of the public
 * store. The answer names the step (`copying`, `switched`, `cleaning`, `done`) and this call's counts; the
 * caller repeats it until `done`.
 */
export async function relocateComputeDerivative(key: string): Promise<DerivativeRelocateResponse> {
  return request(
    `/admin/compute/derivatives/${encodeURIComponent(key)}/relocate`,
    { method: "POST", body: "{}" },
    true,
    DerivativeRelocateResponseSchema,
    "json",
    RELOCATE_REQUEST_TIMEOUT_MS,
  );
}

/**
 * How long the command waits on one relocation call: above the Worker's working budget (two minutes from its claim)
 * and the last request it may still have in flight (one more), so a call that hangs ends as a network failure.
 */
const RELOCATE_REQUEST_TIMEOUT_MS = 180_000;

/**
 * The fixed word of a compute route's refusal (`rawBody.code`) and, for a refused dataset, the terms of
 * the eligibility predicate that block it (`rawBody.blocked_by`), its reason and required MiB when present.
 */
export function computeRefusalCode(
  err: unknown,
): { code: string; blockedBy: string[]; reason?: string; memoryMb?: number } | undefined {
  if (!(err instanceof ApiError)) return undefined;
  const body = err.rawBody;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const {
    code,
    blocked_by: blocked,
    reason,
    memory_mb: memoryMb,
  } = body as Record<string, unknown>;
  if (typeof code !== "string") return undefined;
  const blockedBy = Array.isArray(blocked)
    ? blocked.filter((t): t is string => typeof t === "string")
    : [];
  return {
    code,
    blockedBy,
    ...(typeof reason === "string" ? { reason } : {}),
    ...(typeof memoryMb === "number" ? { memoryMb } : {}),
  };
}

/**
 * `POST /users/me/compute-access/request` (the signed-in person): ask for compute access, once (epic
 * #2021 phase D1, ADR 0118). A refusal is `{ error: <code>, message, missing }` like upload access's:
 * the code is `ApiError.code` (one of `COMPUTE_ACCESS_ERROR_CODES`), the sentence is `ApiError.message`
 * and the account fields still to fix are `ApiError.missing`. The answer is read with an open schema.
 */
export async function requestComputeAccess(
  body: ComputeAccessRequestBody,
): Promise<ComputeAccessRequestResponse> {
  return request(
    "/users/me/compute-access/request",
    { method: "POST", body: JSON.stringify(body) },
    true,
    computeAccessRequestResponseSchema,
  );
}

// --- A person's own reads (epic #2021 phase D2, #2023) ------------------------------------------------------
//
// `/compute/me*` answer for the signed-in account in every access state. A refusal is `{ error: <sentence>,
// code: <word> }` (`computeRefusalCode` reads the word). The responses are `shared/contract/compute-user.ts`,
// parsed open. `listMyComputeJobs` and `getMyComputeJob` carry "My" because `listComputeJobs` above is the
// administrator's listing of every account's jobs.

/** `GET /compute/me`: access, pools, limits and queue estimates. */
export async function getComputeMe(): Promise<ComputeMeResponse> {
  return request("/compute/me", {}, true, ComputeMeResponseSchema);
}

/** `GET /compute/me/usage`: the net charge by `group` (day, app, partition, source, pool) over `from` to `to` (UTC days). */
export async function getComputeUsage(
  q: { from?: string; to?: string; group?: string[] } = {},
): Promise<ComputeUsageResponse> {
  const params = new URLSearchParams();
  if (q.from) params.set("from", q.from);
  if (q.to) params.set("to", q.to);
  if (q.group && q.group.length > 0) params.set("group", q.group.join(","));
  return request(`/compute/me/usage${queryString(params)}`, {}, true, ComputeUsageResponseSchema);
}

/** `GET /compute/me/jobs`: the caller's jobs, newest first; `after` is the previous page's `next_after`. */
export async function listMyComputeJobs(
  q: { state?: string; limit?: number; after?: string } = {},
): Promise<ComputeUserJobsResponse> {
  const params = new URLSearchParams();
  if (q.state) params.set("state", q.state);
  if (q.limit !== undefined) params.set("limit", String(q.limit));
  if (q.after) params.set("after", q.after);
  return request(`/compute/me/jobs${queryString(params)}`, {}, true, ComputeUserJobsResponseSchema);
}

/**
 * `GET /compute/me/jobs/:id`: one of the caller's jobs; a live one is refreshed from Tapis when stale.
 * `signal` and `timeoutMs` are for a poll: an abort or a hung connection ends the read as a network failure.
 */
export async function getMyComputeJob(
  jobId: string,
  options: { signal?: AbortSignal; timeoutMs?: number } & Pick<
    RequestOptions,
    "retryTransient"
  > = {},
): Promise<ComputeUserJobResponse> {
  return request(
    `/compute/me/jobs/${encodeURIComponent(jobId)}`,
    {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.retryTransient === undefined ? {} : { retryTransient: options.retryTransient }),
    },
    true,
    ComputeUserJobResponseSchema,
    "json",
    options.timeoutMs,
  );
}

// --- A person's own jobs: submit, upload, logs, results, cancel (epic #2021 phase D3b, #2024) --------------------
//
// `shared/contract/compute-submit.ts` has the open responses and `compute-submit-request.ts` the strict
// requests. A refusal is `{ error: <sentence>, code: <word> }` (`computeRefusalCode` reads the word); a
// `503 storage_unavailable` that came after the hold also carries `job_id` in `rawBody`.

/**
 * `POST /compute/jobs`: submit a job. `Idempotency-Key` makes a repeat of this call (after a lost answer, a
 * 503) the same job again, and the same key with another body `422 idempotency_conflict`. A bundle job is
 * answered `uploading` with the one `upload` address; an image job is submitted at once.
 */
export async function submitComputeJob(
  body: ComputeSubmitRequest,
  idempotencyKey: string,
): Promise<ComputeSubmitResponse> {
  return request(
    "/compute/jobs",
    {
      method: "POST",
      body: JSON.stringify(body),
      headers: { [COMPUTE_IDEMPOTENCY_HEADER]: idempotencyKey },
    },
    true,
    ComputeSubmitResponseSchema,
  );
}

/** `POST /compute/jobs/:id/finalize`: the bundle is uploaded; the manifest is sent again and the job is submitted. */
export async function finalizeComputeJob(
  jobId: string,
  manifest: ComputeFinalizeRequest,
): Promise<ComputeFinalizeResponse> {
  return request(
    `/compute/jobs/${encodeURIComponent(jobId)}/finalize`,
    { method: "POST", body: JSON.stringify(manifest) },
    true,
    ComputeFinalizeResponseSchema,
  );
}

/** The log of a job: at most 1 MiB of it, and which end, as the Worker's headers say. */
export interface ComputeLogAnswer {
  text: string;
  /** Bytes were left out (`X-Nemar-Truncated: true`): after the text for a head, before it for a tail. */
  truncated: boolean;
  /** `tail` when the text is the log's end; `head` (also from a Worker that predates #2094) its beginning. */
  window: ComputeLogWindow;
  /** The stored copy of the log was itself cut when the job ended: the end shown is not its last line. */
  copyCut: boolean;
}

/**
 * `GET /compute/jobs/:id/logs[?tail_bytes=]`: plain text, not JSON. `404 logs_not_available` before the job
 * started. With `tailBytes` the Worker serves the log's end when it can (`window` says whether it did).
 */
export async function getComputeLogs(jobId: string, tailBytes?: number): Promise<ComputeLogAnswer> {
  const query =
    tailBytes === undefined
      ? ""
      : `?${new URLSearchParams({ [COMPUTE_LOG_TAIL_QUERY]: String(tailBytes) }).toString()}`;
  const answer = await request<{ text: string; headers: Headers }>(
    `/compute/jobs/${encodeURIComponent(jobId)}/logs${query}`,
    {},
    true,
    undefined,
    "text",
  );
  return {
    text: answer.text,
    truncated: answer.headers.get(COMPUTE_TRUNCATED_HEADER)?.toLowerCase() === "true",
    window:
      answer.headers.get(COMPUTE_LOG_WINDOW_HEADER)?.toLowerCase() === "tail" ? "tail" : "head",
    copyCut: answer.headers.get(COMPUTE_LOG_COPY_CUT_HEADER)?.toLowerCase() === "true",
  };
}

const afterQuery = (after?: string) =>
  after === undefined ? "" : `?${new URLSearchParams({ after }).toString()}`;

/**
 * `GET /compute/jobs/:id/results[?after=]`: seven-day BEARER links to a finished job's outputs, at most
 * 1,000 a page; `next_after` continues. `410 results_expired` once they are past retention.
 */
export async function getComputeResults(
  jobId: string,
  after?: string,
): Promise<ComputeResultsResponse> {
  return request(
    `/compute/jobs/${encodeURIComponent(jobId)}/results${afterQuery(after)}`,
    {},
    true,
    ComputeResultsResponseSchema,
  );
}

/** `POST /compute/jobs/:id/results/renew[?after=]`: the same links, made again while the objects exist. */
export async function renewComputeResults(
  jobId: string,
  after?: string,
): Promise<ComputeResultsResponse> {
  return request(
    `/compute/jobs/${encodeURIComponent(jobId)}/results/renew${afterQuery(after)}`,
    { method: "POST" },
    true,
    ComputeResultsResponseSchema,
  );
}

/**
 * `POST /compute/jobs/:id/cancel`: cancel one of your jobs. A job that had already ended is a 200 with its
 * state unchanged and `cancelled: false`.
 */
export async function cancelComputeJob(jobId: string): Promise<ComputeCancelResponse> {
  return request(
    `/compute/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: "POST" },
    true,
    ComputeCancelResponseSchema,
  );
}
