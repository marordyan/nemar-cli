/**
 * NEMAR API client: publication workflow endpoints (user-facing requests and
 * the admin approve orchestrator client).
 *
 * Split from lib/api.ts by endpoint group (#908, epic #902); bodies moved
 * verbatim.
 */

import {
  OVERRIDE_FIELD,
  type PublicationCommentBody,
  type PublicationCommentResponse,
  type PublicationDispatchRun,
  type PublicationReviewDetail,
  type PublicationReviewGateRefusalBody,
  type PublicationReviewOverride,
  type PublicationReviewSummary,
  type RequestBlockedRefusalBody,
  type StartPublicationReviewBody,
  type StartPublicationReviewResponse,
  type StartedPublicationReview,
} from "../../../shared/contract/publication-review-admin.js";
import { APPROVAL_DISPATCH_TOKEN_HEADER } from "../../../shared/contract/publication.js";
import type { ActionRequiredOutcome } from "../../../shared/license-lineage.js";
import type { RecordedMail } from "../../../shared/license-permission.js";
import { APPROVE_RETRY_DELAY_MS } from "../../../shared/publication-retry.js";
import { PUBLICATION_STEPS } from "../../../shared/publication-steps.js";
import { isExactIdMatch, matchesListSearch } from "../../../shared/publish-list-search.js";
import type { PreviousDenialBy } from "../../../shared/resubmission-note.js";
import type { AckBatchRequest, AckBatchResponse } from "../../../shared/upstream-ack.js";
import type { IdentifierScreenView } from "../identifier-screen-display.js";
import { request } from "./client.js";
import { ApiError, MaintenanceError } from "./errors.js";

// ============================================================================
// Publication Workflow
// ============================================================================

// `identifier_screen` (epic #1610, phase 4) is the request's identifier screen as
// the backend's `describeScreen` worded it. Optional on every response below,
// because an older backend does not send it.
export type { IdentifierScreenView };

// The publication review's wire shapes (ADR 0102), declared once in `shared/contract` and
// re-exported so a command imports them from the client like every other response type.
export type {
  PublicationCommentResponse,
  PublicationReviewDetail,
  PublicationReviewGateRefusalBody,
  PublicationReviewOverride,
  PublicationReviewSummary,
  RequestBlockedRefusalBody,
  StartPublicationReviewResponse,
  StartedPublicationReview,
};

export interface PublishStatusResponse {
  dataset_id: string;
  status: string;
  requested_at?: string;
  requested_by?: string;
  approved_at?: string | null;
  denied_at?: string | null;
  denied_reason?: string | null;
  // Who denied the request (ADR 0139, decision 5): null for anything but a denial that was not a
  // withdrawal. Absent from an older backend, which means unknown, never "an administrator".
  denied_by_kind?: PreviousDenialBy | null;
  /** `license_evidence_needed` for a request NEMAR closed for license evidence (migration 0165). */
  closed_outcome?: string | null;
  // True when the depositor ended the request themselves; `status` is still
  // "denied" so older clients read a finished request. Absent from an older
  // backend, which means unknown, never "no".
  withdrawn?: boolean;
  withdrawn_at?: string | null;
  steps_completed?: string[];
  current_step?: string | null;
  last_error?: string | null;
  /** The move of a staged dataset to public storage, while it is under way (ADR 0194). `key` names the
   *  file it stopped at, which `last_error` never does. */
  promotion?: {
    state: "running" | "stopped";
    phase: string | null;
    key: string | null;
    reason: string | null;
    /** How far it is. Absent from a Worker before 0.10.81; null when its files are not copied in lanes. */
    pass?: number | null;
    done?: { objects: number; bytes: number } | null;
    total?: { objects: number; bytes: number } | null;
    /** Whether nobody has worked on it for some minutes, so that it waits for an approval. */
    quiet?: boolean;
  };
  updated_at?: string;
  message?: string;
  block_reason?: string | null;
  // Present when status='blocked': link to the dataset repo's Actions tab so the
  // user can see the BIDS validation run (#428).
  ci_url?: string;
  // Present when block_reason='min_requirements_failed' (#1087): the itemized
  // submission-minimums failures persisted at request time, plus the policy
  // they come from.
  reasons?: string[];
  policy_url?: string;
  // Non-blocking pre-screen advisory (#756): present when the screen flagged a
  // concern. The request is NOT blocked by this.
  advisory?: { source: "prescreen"; reasons: string[]; issue_url?: string };
  // #1408: which of the two runs is queued. This is the only place a depositor
  // can confirm, before an admin acts, that `--anonymous` was recorded.
  // Optional because an older backend does not send it -- absent means
  // unknown, never "no".
  anonymous?: boolean;
  identifier_screen?: IdentifierScreenView;
  /**
   * The reproducibility record of the request's newest reported review (ADR 0139, decision 9),
   * and the lines every surface prints for it, fixed words and checked values. Absent from an
   * older server.
   */
  review_record?: unknown;
  review_record_lines?: string[];
  /**
   * What the depositor is asked to send when the review's license lineage needs action, or that an
   * administrator recorded the evidence (ADR 0139, decision 7, amendment of 2026-11-25). Absent
   * from an older server.
   */
  license_permission_lines?: string[];
}

export interface PublishRequestsResponse {
  requests: Array<{
    id: number;
    dataset_id: string;
    status: string;
    requested_at: string;
    requested_by_username: string;
    requested_by_email: string;
    // Set when the depositor withdrew the request; its status is "denied".
    withdrawn_at?: string | null;
    // Set when an administrator unpublished the dataset; the status stays "published" (ADR 0125).
    unpublished_at?: string | null;
    dataset_name?: string | null;
    steps_completed: string[];
    current_step: string | null;
    last_error: string | null;
    prescreen_status?: string | null;
    prescreen_reasons?: string | null;
    prescreen_issue_url?: string | null;
    // #1408: 1 when this request asks for an ANONYMOUS release rather than a
    // publication. The list names this column, so clients can distinguish the outcomes.
    anonymous?: number | null;
    identifier_screen?: IdentifierScreenView;
    // The review of the request (ADR 0102), re-derived by the Worker on every list. Optional
    // because an older backend sends none: absent is "this server has no review", not a pass.
    publication_review?: PublicationReviewSummary;
    // ADR 0080: a web approval holds the request (a live lease), so an administrator's approval
    // would run beside it. Already on the wire; optional for the same reason.
    approval_in_flight?: boolean;
    // The request's block reason when it is blocked.
    block_reason?: string | null;
    // The depositor's note (decision 5 of "A confirmed review fail denies a publication request automatically, and says so").
    // Absent from an older backend, which means unknown. The review detail names the denial it answers.
    resubmission_note?: string | null;
  }>;
  count: number;
}

export interface StepResult {
  step: string;
  status: "completed" | "failed" | "skipped";
  attempts: number;
  duration_ms: number;
  error?: string;
}

/**
 * The 200 answer of `POST /datasets/:id/publish/request`. `request_notice` is the
 * Worker's copy of the neutral notice (ADR 0090, amendment "what an accepted request is told"), for API
 * clients; the CLI prints its own from the same shared definition, so it does not
 * read this field and an older Worker cannot make it print less.
 */
export interface PublishRequestResponse {
  message: string;
  dataset_id: string;
  status: string;
  anonymous?: boolean;
  // Whether the note sent with the request was recorded (ADR 0139, decision 5). Echoed like
  // `anonymous`; absent from an older backend, which means unknown, never "dropped".
  resubmission_note_recorded?: boolean;
  upstream_source_derived?: { previous: string | null; current: string };
  identifier_screen?: IdentifierScreenView;
  request_notice?: string[];
}

export interface PublishApproveResponse {
  message: string;
  dataset_id: string;
  status?: string;
  steps_completed?: string[];
  step_results?: StepResult[];
  error?: string;
  step?: string;
  hasMore?: boolean;
  /** S3 ListObjectsV2 continuation token returned by the server while
   *  streaming object-lock batches. The CLI threads it back unchanged on
   *  the next invocation until `hasMore` is false. Replaced the legacy
   *  `s3_lock_offset` field as of #385.
   */
  s3_lock_continuation_token?: string;
  /** Total object count under the dataset's `objects/` prefix, computed
   *  once on the first s3_lock call. The CLI threads it back via the
   *  request body on subsequent calls so progress reporting survives
   *  across Worker invocations. See #284.
   */
  s3_lock_total?: number;
  /** Number of objects locked in the most recent batch. The CLI sums
   *  these across pages to render a running total against `s3_lock_total`.
   */
  s3_lock_batch_count?: number;
  /** Where the move to public storage stopped (`s3_promote`, ADR 0194); threaded back like the
   *  lock's. Losing it costs the server a look over what is done, never a file. */
  s3_promote_continuation_token?: string;
  s3_promote_pass?: number;
  s3_promote_done?: PromotionProgress["done"];
  s3_promote_total?: PromotionProgress["total"];
  /** Legacy field — kept on the response type for back-compat but no
   *  longer populated by current servers. */
  s3_lock_offset?: number;
  /** Non-fatal warning(s) from the orchestrator (e.g. notify_user email
   *  failure, audit log failure). Publication succeeded; operator should
   *  review and follow up manually. Multiple warnings are joined with " | ". */
  warning?: string;
}

/**
 * Request publication of a dataset (user)
 *
 * `anonymous` asks for a RELEASE rather than a publication (#1408): the data
 * goes public while the repository stays private, the DOI stays reserved with
 * no curator, and the depositor is withheld everywhere NEMAR writes them. The
 * body is only sent when the flag or a note is set, so an ordinary request stays
 * exactly the bodyless POST it has always been.
 *
 * `note` is the resubmission note (ADR 0139, decision 5), already read by
 * `readResubmissionNote`; the Worker reads it again and refuses what it cannot keep.
 */
export async function requestPublication(
  datasetId: string,
  options: { anonymous?: boolean; note?: string } = {},
): Promise<PublishRequestResponse> {
  // `anonymous` is echoed by the server (#1408). The caller must print from
  // the ECHO rather than from `options.anonymous`: what matters to a depositor
  // is what was recorded, not what was typed, and the two diverge exactly in
  // the cases worth catching -- a dropped body, a proxy that rewrites it, an
  // older backend that does not know the flag.
  return request<PublishRequestResponse>(
    `/datasets/${datasetId}/publish/request`,
    options.anonymous || options.note !== undefined
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(options.anonymous ? { anonymous: true } : {}),
            ...(options.note !== undefined ? { resubmission_note: options.note } : {}),
          }),
        }
      : { method: "POST" },
    true,
  );
}

/**
 * Get publication status (user)
 */
export async function getPublishStatus(datasetId: string): Promise<PublishStatusResponse> {
  return request<PublishStatusResponse>(`/datasets/${datasetId}/publish/status`, {}, true);
}

/**
 * Resend publication notification (user)
 */
export async function resendPublishNotification(datasetId: string): Promise<{ message: string }> {
  return request<{ message: string }>(
    `/datasets/${datasetId}/publish/resend`,
    { method: "POST" },
    true,
  );
}

/** What `listPublishRequests` can narrow the list by. */
export interface PublishListFilter {
  /** Request statuses to include; none means every request. */
  statuses?: string[];
  /** Substring of the dataset id, requester username or dataset name. */
  search?: string;
}

/**
 * Withdraw the caller's own publication request (dataset owner; no admin step)
 */
export async function withdrawPublishRequest(
  datasetId: string,
): Promise<{ message: string; dataset_id: string }> {
  return request<{ message: string; dataset_id: string }>(
    `/datasets/${datasetId}/publish/withdraw`,
    { method: "POST" },
    true,
  );
}

/**
 * List publication requests (admin).
 *
 * Two call shapes are accepted. A string is one status, which is how this
 * function began (`listPublishRequests("requested")`) and how other callers
 * still use it; an empty string means no filter. The options object is the
 * current shape and carries several statuses and a search. A string must NOT
 * fall through to the object path: `"requested".search` is
 * `String.prototype.search`, a function, and would be sent as the search text
 * while the status was silently dropped and every request listed.
 */
export async function listPublishRequests(
  filter: string | PublishListFilter = {},
): Promise<PublishRequestsResponse> {
  const { statuses, search }: PublishListFilter =
    typeof filter === "string" ? { statuses: filter ? [filter] : [] } : filter;
  const first = await fetchPublishRequests(statuses, search);

  let answer = first;
  if (statuses !== undefined && statuses.length > 1 && first.requests.length === 0) {
    // A Worker that predates the multi-status filter (0.10.18) ran `WHERE pr.status = ?` with the
    // whole comma string, so it matches nothing and the empty answer is false. This cannot be told
    // from a true empty one, so ask once per status, which that Worker takes, and merge the rows
    // the way it orders them. On a current Worker the answer was true and these are empty too:
    // a few small reads, only when the list is empty, and the result is the same.
    // One after the other: three small reads, in the order the caller named the statuses.
    const each: PublishRequestsResponse[] = [];
    for (const status of new Set(statuses)) each.push(await fetchPublishRequests([status], search));
    const requests = each.flatMap((one) => one.requests).sort(newestFirst);
    answer = { ...first, requests, count: requests.length };
  }

  return search ? keepSearchMatches(answer, search) : answer;
}

/** The route's `ORDER BY pr.requested_at DESC`. `sort` is stable, so a tie keeps its order. */
function newestFirst(a: { requested_at: string }, b: { requested_at: string }): number {
  return a.requested_at < b.requested_at ? 1 : a.requested_at > b.requested_at ? -1 : 0;
}

async function fetchPublishRequests(
  statuses: string[] | undefined,
  search: string | undefined,
): Promise<PublishRequestsResponse> {
  const params = new URLSearchParams();
  if (statuses && statuses.length > 0) params.set("status", statuses.join(","));
  if (search) params.set("search", search);
  const query = params.size > 0 ? `?${params}` : "";
  return request<PublishRequestsResponse>(`/admin/publish/requests${query}`, {}, true);
}

/**
 * Keep the rows that match the search, in the order the route lists them (an exact dataset id
 * first, then newest first). A Worker that read `search` has already done both, so on its answer
 * this changes nothing; a Worker that ignored it (0.10.18) answered with rows that do not match,
 * which a person must not be shown as if they did. The route matches the dataset's name too, which
 * an old row does not carry, so such a row cannot be confirmed and is left out.
 */
function keepSearchMatches(
  answer: PublishRequestsResponse,
  search: string,
): PublishRequestsResponse {
  const kept = answer.requests.filter((row) =>
    matchesListSearch(search, [row.dataset_id, row.requested_by_username, row.dataset_name]),
  );
  const rank = (row: { dataset_id: string }) => (isExactIdMatch(row.dataset_id, search) ? 0 : 1);
  // `sort` is stable, so rows the route would tie keep the order they came in.
  const requests = [...kept].sort((a, b) => rank(a) - rank(b) || newestFirst(a, b));
  return { ...answer, requests, count: requests.length };
}

/**
 * Deny publication request (admin). `requestId` is the request the administrator looked at: the
 * Worker refuses (409 `request_mismatch`) when it is not the newest active one, so a request
 * withdrawn or denied and filed again since is never denied in its place (#1579, ADR 0105
 * decision 7). Left out, the newest active request is denied, as before.
 */
export async function denyPublication(
  datasetId: string,
  reason: string,
  requestId?: number,
): Promise<{ message: string }> {
  return request<{ message: string }>(
    `/admin/publish/${datasetId}/deny`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reason,
        ...(requestId !== undefined ? { request_id: requestId } : {}),
      }),
    },
    true,
  );
}

/**
 * Restore a dataset's denied publication request to waiting for its decision (admin; ADR 0139,
 * decision 4). `requestId` names the request the administrator read; the API refuses it when it is
 * not the dataset's newest request.
 */
export async function restorePublication(
  datasetId: string,
  requestId?: number,
): Promise<{ message: string; dataset_id: string; request_id: number }> {
  return request<{ message: string; dataset_id: string; request_id: number }>(
    `/admin/publish/${datasetId}/restore`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestId !== undefined ? { request_id: requestId } : {}),
    },
    true,
  );
}

/** One source behind a lineage outcome, as `POST /admin/publish/:id/license-permission` lists it. */
export interface LicensePermissionSource {
  id: string;
  license: string | null;
  license_version: string | null;
  outcome: string;
}

/** The answer of `POST /admin/publish/:id/license-permission`, a dry run or a recorded permission. */
export interface LicensePermissionAnswer {
  applied: boolean;
  message: string;
  dataset_id: string;
  /**
   * What it is recorded against: the active request, or, with none open, the dataset itself and
   * the basis computed then (ADR 0139, decision 7, amendment of 2026-11-28). An older Worker sends
   * none, and always records against a request.
   */
  against?: "request" | "dataset";
  /** Against the dataset: the open request it will cover, when one is open but not yet reviewed. */
  open_request_id?: number | null;
  /** Null when recorded against the dataset. */
  request_id: number | null;
  review_id: number | null;
  outcome: ActionRequiredOutcome;
  target_license: string | null;
  sources: LicensePermissionSource[];
  ticket_id: number;
  /** The ticket's subject and sender, shown so the administrator confirms it holds the evidence. */
  ticket_subject: string;
  ticket_sender: string;
  ticket_sender_is_depositor: boolean;
  ticket_warning: string | null;
  request_line: string;
  permission_id?: number;
  line?: string | null;
  /** What the record sent: the administrators' "Ready to approve" mail and the depositor's mail. */
  mail?: RecordedMail;
}

/**
 * Record license permission evidence against a dataset's active publication request, or, with none
 * open, against the dataset (admin; ADR 0139 decision 7, amendments of 2026-11-25 and 2026-11-28).
 * A dry run unless `apply`; `requestId` names the request the administrator read, refused when it
 * is not the active one. The evidence is the
 * administrator's own summary of what the support ticket holds; the API never echoes it.
 */
export async function recordLicensePermission(
  datasetId: string,
  body: { ticketId: number; evidence: string; requestId?: number; apply: boolean },
): Promise<LicensePermissionAnswer> {
  return request<LicensePermissionAnswer>(
    `/admin/publish/${datasetId}/license-permission`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticket_id: body.ticketId,
        evidence: body.evidence,
        ...(body.requestId !== undefined ? { request_id: body.requestId } : {}),
        ...(body.apply ? { apply: true } : {}),
      }),
    },
    true,
  );
}

/**
 * Re-run the identifier screen of a dataset's active publication request
 * (admin; epic #1610, phase 4). The admins are mailed when it reports.
 */
export async function rerunIdentifierScreen(
  datasetId: string,
  batchId?: number,
): Promise<{
  dataset_id: string;
  request_id: number;
  status: string;
  identifier_screen: IdentifierScreenView;
}> {
  // With a batch id this is one screen of a paced re-screen: the Worker mails no per-request
  // message and counts the screen toward the batch's digest.
  return request(
    `/admin/publish/${datasetId}/identifier-screen`,
    batchId === undefined
      ? { method: "POST" }
      : { method: "POST", body: JSON.stringify({ batch_id: batchId }) },
    true,
  );
}

/**
 * Create a paced re-screen for the active requests of `datasetIds` (admin; ADR 0086 amendment of
 * 2026-11-25). `skipped` are the ids with no open request that is screened.
 */
export async function createScreenBatch(datasetIds: string[]): Promise<{
  batch_id: number;
  total: number;
  skipped: string[];
}> {
  return request(
    "/admin/publish/screen-batches",
    { method: "POST", body: JSON.stringify({ dataset_ids: datasetIds }) },
    true,
  );
}

/** Stop a batch's dispatching: its digest follows when the screens already started report. */
export async function closeScreenBatch(batchId: number): Promise<{ closed: boolean }> {
  return request(`/admin/publish/screen-batches/${batchId}/close`, { method: "POST" }, true);
}

/**
 * One call of the batch acknowledgment on a public upstream (card D3):
 * `POST /admin/publish/acknowledge-batch`, a dry run unless the body says `apply: true`.
 */
export async function acknowledgeBatch(body: AckBatchRequest): Promise<AckBatchResponse> {
  return request<AckBatchResponse>(
    "/admin/publish/acknowledge-batch",
    { method: "POST", body: JSON.stringify(body) },
    true,
  );
}

/**
 * The review of a dataset's active publication request (admin; ADR 0102): the outcome and its
 * reasons in the shared words, the review in force with its findings and summary, the request's
 * screen, and the facts `approve` and `next` decide from. `GET /admin/publish/:id/review`.
 *
 * Throws {@link ApiError}. This route answers `{ error: sentence, code: word }`, so the closed word
 * (`not_found`, `bad_dataset`, `internal`) is in `rawBody.code`, which {@link reviewErrorCode}
 * reads; `ApiError.code` is the body's `error`, here the sentence.
 */
export async function getPublicationReview(
  datasetId: string,
  o: { closed?: boolean } = {},
): Promise<PublicationReviewDetail> {
  // `closed`: `show` also reads the newest request when it was closed for license evidence and none
  // is active (ADR 0139, decision 7, amendment of 2026-11-28); the approval never asks for it.
  return request<PublicationReviewDetail>(
    `/admin/publish/${datasetId}/review${o.closed === true ? "?closed=1" : ""}`,
    {},
    true,
  );
}

/** A failed read leaves the dispatch unconfirmed, but does not prevent a guarded POST. */
export async function readDispatchSnapshot(
  datasetId: string,
): Promise<PublicationReviewDetail | null> {
  try {
    return await getPublicationReview(datasetId);
  } catch {
    return null;
  }
}

/** Only a lost response warrants a second read to find a change in the stored dispatch. */
export async function readDispatchAfterFailure(
  datasetId: string,
  error: unknown,
): Promise<PublicationReviewDetail | null> {
  if (!(error instanceof ApiError)) return null;
  if (error.statusCode !== 0 && (error.statusCode < 500 || error.statusCode >= 600)) return null;
  return readDispatchSnapshot(datasetId);
}

/** The run in a dispatch refusal. Older Workers can answer without it. */
export function dispatchRunOf(error: ApiError): PublicationDispatchRun | undefined {
  const body = error.rawBody;
  if (typeof body !== "object" || body === null || !("run" in body)) return;
  const run = body.run;
  if (typeof run !== "object" || run === null) return;
  const { id, state, started_at } = run as Partial<PublicationDispatchRun>;
  if (
    typeof id === "number" &&
    Number.isSafeInteger(id) &&
    (state === "dispatched" || state === "pending") &&
    typeof started_at === "string"
  ) {
    return { id, state, started_at };
  }
}

/**
 * Start the automated review of a dataset's current screened commit, or start again one that
 * ended without a report (admin; ADR 0102). `POST /admin/publish/:id/review/start`.
 *
 * Resolves on the 202 only: a run that is going (`dispatched`, `redispatched`) or already stands
 * (`dispatch_claimed`). A request that cannot be started (409) and a review that could not be
 * handed over (502) throw {@link ApiError}, with the closed word in `rawBody.code`
 * ({@link reviewErrorCode}) and the route's sentence as the message.
 *
 * `again` is the administrator's re-review: a review that has reported is kept as history and a new
 * one takes its place. Nothing is sent for the default, so a start without it is the request an
 * older Worker already understands.
 */
export async function startPublicationReview(
  datasetId: string,
  options: { again?: boolean } = {},
): Promise<StartedPublicationReview> {
  const path = `/admin/publish/${datasetId}/review/start`;
  if (options.again !== true)
    return request<StartedPublicationReview>(path, { method: "POST" }, true);
  const body: StartPublicationReviewBody = { again: true };
  return request<StartedPublicationReview>(
    path,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    true,
  );
}

/**
 * Mail the depositor an administrator's typed message and leave the request open (admin; ADR
 * 0102). `POST /admin/publish/:id/comment`. The message is the administrator's own words and is
 * the only thing sent: nothing of the review.
 */
export async function commentOnPublication(
  datasetId: string,
  message: string,
): Promise<PublicationCommentResponse> {
  const body: PublicationCommentBody = { message };
  return request<PublicationCommentResponse>(
    `/admin/publish/${datasetId}/comment`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    true,
  );
}

/**
 * The closed word of a review route's refusal, or undefined.
 *
 * The backend answers in two conventions. The review routes (the detail, the start and the
 * comment) put a fixed SENTENCE in `error` and a closed word in `code`: `ApiError.message` is the
 * sentence, `ApiError.code` (which is the body's `error`) is the sentence too, and the word is in
 * `rawBody.code`. The publish routes, the approval refusals included, put the word in `error` and
 * the sentence in `message`: there `ApiError.code` is the word and the client leads with the
 * sentence. Reading `ApiError.code` of a review route as a word is the trap this function is for.
 */
export function reviewErrorCode(err: unknown): string | undefined {
  if (!(err instanceof ApiError)) return undefined;
  const body = err.rawBody;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const code = (body as Record<string, unknown>).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Info passed to `onRetry` when the orchestrator hits a transient failure
 * and the CLI is about to wait and re-invoke.
 */
export interface PublishRetryInfo {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  step?: string;
  error: string;
}

/**
 * Progress information emitted by `approvePublication` while the
 * orchestrator runs. Two flavors:
 *   - step transitions: `step` advances and `s3LockLocked`/`s3LockTotal`
 *     are undefined.
 *   - s3_lock pagination: `step === "s3_lock"` and the counters are set
 *     after each batch response.
 *
 * `stepIndex` is 1-based against `stepTotal` so the CLI can render
 * "Step n/total: s3 lock" without re-deriving from a step list.
 */
export interface PublishProgressInfo {
  /** Current step name as reported by the orchestrator (e.g. "s3_lock"). */
  step: string;
  /** 1-based position of this step in the orchestrator step list. */
  stepIndex: number;
  /** Total number of orchestrator steps. */
  stepTotal: number;
  /** Number of S3 objects locked so far across all pages this run. */
  s3LockLocked?: number;
  /** Total S3 objects to lock, once known. */
  s3LockTotal?: number;
  /**
   * True when emitting s3_lock progress after a Worker retry. The outer
   * retry loop (on 5xx/timeout) re-invokes the Worker with the persisted
   * continuation token so locking resumes from the right page; however
   * the visible counter can appear lower than the pre-retry value while
   * the new invocation re-accumulates its batches. Setting this flag lets
   * the CLI append "(resumed)" to the spinner line so the display is
   * honest rather than misleading. (#284)
   */
  s3LockResumed?: boolean;
  /** How far the move of a staged dataset to public storage is (`s3_promote`). */
  promotion?: PromotionProgress;
}

/** How far a promotion is. `total` is null when the server did not count. */
export interface PromotionProgress {
  /** 0 while the files are checked, before anything is changed; 1 while they are copied; later passes look for files that arrived meanwhile. */
  pass: number;
  done: { objects: number; bytes: number };
  total: { objects: number; bytes: number } | null;
}

/**
 * Ordered list of orchestrator step names. Single-sourced from
 * `shared/publication-steps.ts` — the exact list the backend orchestrator
 * executes — so the CLI's step labels/indices can no longer drift from the
 * backend (#904; the previous hand-mirrored copy had steps 3/4 swapped).
 * Used both for `stepIndex`/`stepTotal` computation in `approvePublication`
 * and to label progress in the CLI.
 */
export { PUBLICATION_STEPS };

/**
 * Resolve a step name to its 1-based index in `PUBLICATION_STEPS`, or
 * fall back to `stepsCompleted.length + 1` when the name isn't known
 * (defensive for future steps the CLI hasn't shipped a label for).
 */
export function stepIndexFor(step: string | undefined, stepsCompleted: string[] = []): number {
  if (step) {
    const idx = (PUBLICATION_STEPS as readonly string[]).indexOf(step);
    if (idx >= 0) return idx + 1;
  }
  return Math.min(stepsCompleted.length + 1, PUBLICATION_STEPS.length);
}

/**
 * Decide whether a failed `approvePublication` request is worth re-invoking
 * from a fresh Worker. The orchestrator persists progress in D1, so a
 * re-invocation skips already-completed steps and only re-attempts the one
 * that failed — that makes wait-and-retry safe and idempotent for the
 * transient failures admins actually see in practice:
 *
 *   - 5xx / 429 from the Worker itself or upstream services (EZID 503,
 *     Cloudflare "Too many subrequests by single Worker invocation",
 *     transient GitHub 5xx). In practice this is the dominant retry path:
 *     the orchestrator wraps every step failure as HTTP 500 with the
 *     upstream message in the body, so propagation 5xx and even GitHub's
 *     "Repository has been locked" 403 (re-wrapped as 500) match here.
 *   - Network-layer drops surfaced by the request helper as `statusCode === 0`
 *   - A bare HTTP 403 whose message still contains "repository has been
 *     locked" — defensive coverage for any future code path that returns
 *     the GitHub 403 directly without wrapping it in a 500.
 *
 * Real input errors (CI failure 422, sandbox-prefix rejection 400, missing
 * auth 401/403, dataset-not-found 404) are NOT retried — they will not fix
 * themselves with time and the admin needs to act.
 *
 * Exported for direct unit testing — kept as a pure predicate over
 * `ApiError` so the retry surface can be locked in by the test suite.
 */
export function isRetryablePublishError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  // A 503, but it does not pass in seconds: stop at once, and resume after maintenance (#3310).
  if (err instanceof MaintenanceError) return false;
  if (err.statusCode === 0) return true;
  if (err.statusCode === 429) return true;
  if (err.statusCode >= 500 && err.statusCode < 600) return true;
  if (err.statusCode === 403 && /repository has been locked/i.test(err.message)) return true;
  return false;
}

/**
 * The wait between attempts: `APPROVE_RETRY_DELAY_MS`, or less when `NEMAR_APPROVE_RETRY_DELAY_MS`
 * names a whole number of milliseconds from 0 up to it. It exists so a test of the retry does not
 * sleep ten seconds per attempt. It can only SHORTEN the wait, because the backend's lease holds
 * a failed run for longer than the default (`shared/publication-retry.ts`); anything else, a
 * longer wait included, leaves the default.
 */
function retryDelayMs(): number {
  const raw = process.env.NEMAR_APPROVE_RETRY_DELAY_MS;
  if (raw === undefined || !/^\d+$/.test(raw)) return APPROVE_RETRY_DELAY_MS;
  const ms = Number(raw);
  return Number.isSafeInteger(ms) && ms <= APPROVE_RETRY_DELAY_MS ? ms : APPROVE_RETRY_DELAY_MS;
}

/**
 * Who an approval run is for, beyond the dataset: the request it was started for and, for a run
 * the website started, the token that ties it to that click.
 *
 * `requestId` is sent in the body of EVERY call of the run (the first, each batch of the lock, each
 * retry), so a request that is denied and filed again while the run is going is refused by the
 * Worker (409 `request_mismatch`) and not approved in the old one's place (#1579, ADR 0105
 * decision 7). A Worker that predates the field ignores it. `dispatchToken` is the per-claim token
 * of a run a web click started (#1604, ADR 0105 decision 3): it is sent as the
 * `X-Approval-Dispatch-Token` header on EVERY call of the run, batches and retries included,
 * because the Worker checks it at the top of each call and records the administrator who clicked
 * only for a call that carries it. It is a header and never part of the body, and it is a secret:
 * the debug log redacts it by name, and nothing prints it. A run with no token is its caller's own
 * act.
 */
export interface ApprovalIdentity {
  requestId?: number;
  dispatchToken?: string;
}

/**
 * Approve publication request (admin) - runs orchestrator with
 * retry-with-delay across Worker invocations.
 *
 * The pipeline's flakiest steps (tag protection, EZID DOI mint, S3 Object
 * Lock) hit transient failures: GitHub propagation lag right after the
 * repo visibility flip, EZID rate limits, and Cloudflare per-invocation
 * subrequest limits. Inline retry inside a single Worker (`withRetry` in
 * the backend) made S3 Object Lock worse — each retry re-issued ~40 S3
 * PUTs in the same invocation and tripped CF's subrequest cap.
 *
 * Instead we drive retries from the CLI: each retry is a *fresh* Worker
 * invocation with a fresh subrequest budget, and the 10s gap between
 * attempts gives GitHub/EZID propagation a real chance to clear. The
 * orchestrator's persisted progress means the retry only re-runs the
 * failed step, not the whole pipeline.
 */
export async function approvePublication(
  datasetId: string,
  resume = false,
  sandbox = false,
  skipCiCheck = false,
  onRetry?: (info: PublishRetryInfo) => void,
  onProgress?: (info: PublishProgressInfo) => void,
  acknowledgeIdentifierScreen?: string,
  overridePublicationReview?: PublicationReviewOverride,
  identity?: ApprovalIdentity,
): Promise<PublishApproveResponse> {
  const MAX_ATTEMPTS = 5;
  const RETRY_DELAY_MS = retryDelayMs();

  let s3_promote_continuation_token: string | undefined;
  // Once the promotion of a staged dataset has answered, its recorded reason is in the audit log, and
  // the gate reads the record: sent again it would write one row for each of the promotion's calls.
  let acknowledged = false;
  let s3_lock_continuation_token: string | undefined;
  // Total object count for s3_lock — computed by the server on the first
  // s3_lock call and threaded back on every subsequent call so the
  // server doesn't have to re-count per page. See #284.
  let s3_lock_total: number | undefined;
  // Running locked-objects count accumulated across all hasMore=true pages
  // AND across outer retries. Kept at function scope so a Worker timeout
  // mid-s3_lock doesn't reset the counter to 0 on retry.
  let s3LockLocked = 0;
  // Set to true after the first outer-loop retry so s3_lock progress events
  // can carry the s3LockResumed flag — the spinner text can then say
  // "(resumed)" to clarify that the counter reflects pre-retry work plus
  // new batches from the fresh Worker, not a fresh start from 0. (#284)
  let s3LockIsResumed = false;
  let lastReportedStep: string | undefined;
  let useResume = resume;
  const accumulatedStepResults: StepResult[] = [];
  let lastError: unknown;

  /**
   * Emit a progress event whenever the orchestrator's reported step
   * changes (or s3_lock is making intra-step progress). Centralised so
   * step-only events and s3_lock-batch events share the same dedup logic.
   */
  function emitProgress(
    step: string,
    stepsCompleted: string[],
    s3Locked?: number,
    s3Total?: number,
    promotion?: PromotionProgress,
  ) {
    if (!onProgress) return;
    onProgress({
      step,
      stepIndex: stepIndexFor(step, stepsCompleted),
      stepTotal: PUBLICATION_STEPS.length,
      s3LockLocked: s3Locked,
      s3LockTotal: s3Total,
      s3LockResumed: step === "s3_lock" && s3LockIsResumed ? true : undefined,
      ...(promotion === undefined ? {} : { promotion }),
    });
  }

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      let result: PublishApproveResponse;
      // Inner loop handles S3 lock pagination (CF Workers ~50 subrequest
      // limit per invocation). On the first call, pass the caller's
      // `resume` flag so the orchestrator either starts fresh or resumes
      // from persisted progress. On subsequent iterations (S3 lock
      // batching) always pass resume=true so we skip already-completed
      // steps and only continue locking objects.
      let isFirstCall = true;
      do {
        result = await request<PublishApproveResponse>(
          `/admin/publish/${datasetId}/approve`,
          {
            method: "POST",
            // Approval owns its resume-aware retry ladder.
            retryTransient: false,
            headers: {
              "Content-Type": "application/json",
              // #1604: the proof that this run is the web click's, on every call of it (the
              // first, each lock batch, each retry): the Worker reads it at the top of each one.
              ...(identity?.dispatchToken
                ? { [APPROVAL_DISPATCH_TOKEN_HEADER]: identity.dispatchToken }
                : {}),
            },
            body: JSON.stringify({
              resume: isFirstCall ? useResume : true,
              sandbox,
              s3_promote_continuation_token,
              s3_lock_continuation_token,
              s3_lock_total,
              skip_ci_check: skipCiCheck,
              // Epic #1610 phase 4: the admin's recorded reason for approving
              // over a screen that needs a person to look. Sent on every call:
              // a retry that lands before the run is marked approving passes
              // the gate again, and must carry the same reason.
              ...(acknowledgeIdentifierScreen !== undefined && !acknowledged
                ? { acknowledge_identifier_screen: acknowledgeIdentifierScreen }
                : {}),
              // ADR 0102: what the administrator approves over, the review shown and the reasons
              // shown. Sent on every call for the same reason as the acknowledgment: a retry
              // that lands before the run is marked approving, or a resume before it has started
              // publishing, passes the review gate again.
              ...(overridePublicationReview !== undefined
                ? { [OVERRIDE_FIELD]: overridePublicationReview }
                : {}),
              // #1579: the request this run is for, on every call for the same reason as the
              // override: each call finds the newest active request by itself, and one that was
              // denied and filed again since must be refused and not approved in its place.
              ...(identity?.requestId !== undefined ? { request_id: identity.requestId } : {}),
            }),
          },
          true,
        );
        isFirstCall = false;

        if (result.step_results) {
          accumulatedStepResults.push(...result.step_results);
        }

        // Cache the server-computed total so the next request doesn't
        // force a re-count. Server returns this in every s3_lock response.
        if (result.s3_lock_total !== undefined) {
          s3_lock_total = result.s3_lock_total;
        }
        // Accumulate locked count across pages. s3LockLocked is at
        // function scope so it persists across outer retries and the
        // counter never resets mid-stream. (#284)
        if (result.s3_lock_batch_count !== undefined) {
          s3LockLocked += result.s3_lock_batch_count;
        }

        // Emit progress when the current step changes or when s3_lock is
        // paging. `result.step` is populated on hasMore responses; on the
        // final non-paging response we fall back to the last completed
        // step in `step_results` so the caller sees the last transition.
        const promotion =
          result.step === "s3_promote" && result.s3_promote_done !== undefined
            ? {
                pass: result.s3_promote_pass ?? 1,
                done: result.s3_promote_done,
                total: result.s3_promote_total ?? null,
              }
            : undefined;
        const currentStep =
          result.step ?? result.step_results?.[result.step_results.length - 1]?.step;
        if (
          currentStep &&
          (currentStep !== lastReportedStep || currentStep === "s3_lock" || promotion)
        ) {
          emitProgress(
            currentStep,
            result.steps_completed ?? [],
            currentStep === "s3_lock" ? s3LockLocked : undefined,
            currentStep === "s3_lock" ? s3_lock_total : undefined,
            promotion,
          );
          lastReportedStep = currentStep;
        }

        if (result.hasMore && result.s3_promote_continuation_token !== undefined) {
          s3_promote_continuation_token = result.s3_promote_continuation_token;
          acknowledged = true;
          // A promotion may take hours of calls, and each that answers has moved it on: the attempts are
          // for failures in a row.
          attempt = 1;
        } else if (result.hasMore && result.s3_lock_continuation_token !== undefined) {
          s3_lock_continuation_token = result.s3_lock_continuation_token;
        } else {
          break;
        }
      } while (result.hasMore);

      if (accumulatedStepResults.length > 0) {
        // Dedupe by step name, keeping the most recent entry. Without this,
        // a step that failed-then-succeeded across a retry boundary appears
        // twice in the post-publication summary (once failed, once
        // completed) and the admin can't trust the count.
        result.step_results = dedupeStepResults(accumulatedStepResults);
      }
      return result;
    } catch (err) {
      lastError = err;
      const lastAttempt = attempt === MAX_ATTEMPTS;
      if (lastAttempt || !isRetryablePublishError(err)) {
        if (err instanceof ApiError && accumulatedStepResults.length > 0) {
          // Attach the per-attempt step timeline to the thrown error so the
          // CLI handler can show the full retry history (which step failed
          // when, and how many attempts each took) instead of just the
          // final raw 500 message.
          (err as ApiError & { stepResults?: StepResult[] }).stepResults =
            dedupeStepResults(accumulatedStepResults);
        }
        throw err;
      }

      const apiErr = err as ApiError;
      onRetry?.({
        attempt,
        maxAttempts: MAX_ATTEMPTS,
        delayMs: RETRY_DELAY_MS,
        step: apiErr.step,
        error: apiErr.message,
      });

      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      // Anything that succeeded in the failed attempt is already persisted
      // in D1; the next attempt must resume to skip it.
      useResume = true;
      // If the failure happened during s3_lock (continuation token is set,
      // meaning we were mid-stream), mark subsequent s3_lock progress events
      // as resumed so the CLI can append "(resumed)" to the spinner line.
      // The counter (s3LockLocked) is kept from before the failure so the
      // display shows the true running total rather than appearing to restart.
      if (s3_lock_continuation_token !== undefined) {
        s3LockIsResumed = true;
      }
    }
  }

  throw lastError;
}

/**
 * Dedupe step results by step name, keeping the latest entry per step.
 * Used to collapse multi-attempt retry timelines into a single summary
 * where each step appears once with its final status.
 */
function dedupeStepResults(results: StepResult[]): StepResult[] {
  const byStep = new Map<string, StepResult>();
  for (const r of results) byStep.set(r.step, r);
  return Array.from(byStep.values());
}
