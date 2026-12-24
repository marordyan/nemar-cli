/**
 * What the person is told and given when a job has results (epic #2005 phase A5, #2010; ADR 0118;
 * design section 7, "Results").
 *
 * THE MAIL LINKS TO A PAGE, NEVER TO A FILE. The "results ready" email carries one address,
 * `<APP_BASE_URL>/compute/jobs/<id>`, and nothing that would let a reader of the mail (or of a
 * forwarded copy of it) download a result: a presigned address is a bearer link, so it is made only
 * when the owner asks for it on the page (`mintResultLinks`), never put in a mail and never logged.
 * Nothing the job wrote is in the mail: not its name, its output paths or its log.
 *
 * LINKS ARE BEARER LINKS. `mintResultLinks` makes a 7-day presigned GET for each declared output of a
 * finished, verified job, only for the job's owner (the route checks), only while the objects exist
 * (a head finds them gone: `results_expired`), and at most `RESULT_LINKS_MAX` at a time. Anyone who
 * holds a link can download until it expires, and the terms say so. A link is returned to the owner and
 * never logged, never mailed and never stored. Every link is signed with `response-content-disposition:
 * attachment` and the output's own file name (#2095), so a browser saves a result rather than rendering it
 * (an HTML result opened inline would run in the store's origin).
 *
 * A DIRECT JOB'S PRODUCT IS NOT LINKED (plan derivative-store-direct, card D2 decision 13). A job whose
 * `declared.json` names a `product_location` uploaded its `product/` files into the derivative store, never the
 * results bucket: its links leave those files out and the answer carries `product_location` (the public prefix)
 * instead. No read address into the public bucket or the records bucket is ever signed for a result link.
 */

import { RECIPE_PRODUCT_OUTPUT_PREFIX } from "../../../shared/compute-recipes.js";
import { COMPUTE_REFUSAL_STATUS } from "../../../shared/compute-state.js";
import { isPrivate } from "../../../shared/contract/derivative-public-view.js";
import { escapeHtml } from "../lib/escape.js";
import type { Bindings } from "../types/bindings.js";
import type { ComputeJobRow } from "./compute-jobs.js";
import { getPolicy } from "./compute-policy.js";
import { headStoreObject, jobOutputRef, resultsKeyOf } from "./compute-product-location.js";
import { COMPUTE_PRESIGN_MAX_SECONDS, computeS3, presignGet } from "./compute-s3.js";
import { declaredProduct, readDeclared } from "./compute-verify.js";
import { buildContentDisposition } from "./data-router.js";
import { resolveEmailConfig, sendEmail } from "./email.js";
import { appBase } from "./environment.js";

/** The page a job's results are on: the one address the mail carries. */
export function computeJobPageUrl(env: Pick<Bindings, "APP_BASE_URL">, jobId: string): string {
  return `${appBase(env)}/compute/jobs/${jobId}`;
}

interface MailRecipient {
  email: string | null;
  given_name: string | null;
  account_kind: string | null;
  deleted_at: string | null;
}

/** The columns a notification takes of the person, and nothing else about them. */
export const RESULTS_RECIPIENT_SQL = `SELECT email, given_name, account_kind, deleted_at
  FROM users WHERE id = ?1`;

export type ResultsMailOutcome =
  | "sent"
  | "skipped_pipeline"
  | "skipped_no_account"
  | "skipped_service_account"
  | "skipped_no_address";

/**
 * Tell the person their job's results are ready, with a link to the job's page. Skipped (not failed)
 * for a pipeline job, a job with no account, a service account, a deleted account and an account with
 * no address. Called after the job is `finished` and committed, by the caller that won the
 * transition, inside a try and catch: mail never fails the action, and a failed send is not retried
 * (the page and the owner's own request for links do not depend on it). The send goes through the
 * Worker's one mail path, so the development fence (`DEV_EMAIL_ALLOWLIST`) applies to it unchanged.
 */
export async function sendComputeResultsReadyEmail(
  env: Bindings,
  job: ComputeJobRow,
): Promise<ResultsMailOutcome> {
  if (job.source === "pipeline") return "skipped_pipeline";
  if (job.account_id === null) return "skipped_no_account";
  const person = await env.DB.prepare(RESULTS_RECIPIENT_SQL)
    .bind(job.account_id)
    .first<MailRecipient>();
  if (!person || person.deleted_at !== null) return "skipped_no_address";
  if (person.account_kind === "service") return "skipped_service_account";
  if (typeof person.email !== "string" || person.email.trim() === "") return "skipped_no_address";

  const { fromEmail, replyTo, isDev } = resolveEmailConfig(env);
  const greeting = person.given_name?.trim() ? escapeHtml(person.given_name.trim()) : "there";
  const url = escapeHtml(computeJobPageUrl(env, job.id));
  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
  <h1 style="color: #16a34a;">Your compute job has finished</h1>

  <p>Hello ${greeting}, the results of your NEMAR compute job are ready.</p>

  <p style="margin: 24px 0;">
    <a href="${url}" style="color: #2563eb; word-break: break-all;">${url}</a>
  </p>

  <p style="color: #666; font-size: 14px;">Sign in and open the page to download your results.
  Results are kept for a limited time, and the page shows how long.</p>

  <p style="color: #999; font-size: 12px; margin-top: 30px;">
    <a href="https://nemar.org" style="color: #999;">NEMAR</a> - Neuroelectromagnetic Data Archive and Tools Resource
  </p>
</body>
</html>
  `;
  await sendEmail(
    person.email,
    "Your NEMAR compute job has finished",
    html,
    fromEmail,
    replyTo,
    isDev,
    env,
  );
  return "sent";
}

// --- Links ---------------------------------------------------------------------------------------

/** What a result link lives: seven days, S3's and R2's own maximum. */
export const RESULT_LINK_SECONDS = COMPUTE_PRESIGN_MAX_SECONDS;

/** The most links one call makes: a response is a few hundred kilobytes, never a megabyte per thousand. */
export const RESULT_LINKS_MAX = 1000;

export interface ResultLink {
  path: string;
  size: number;
  /** The SHA-256 the launcher declared, which the person checks after the download. */
  sha256: string;
  url: string;
}

export type LinksResult =
  | {
      ok: true;
      links: ResultLink[];
      expires_at: string;
      total: number;
      truncated: boolean;
      /** Pass as `after` to get the next page; null when this page is the last. */
      next_after: string | null;
      /** A direct job's public prefix, where its product went (its files are not linked); absent otherwise. */
      product_location?: string;
    }
  | { ok: false; code: "bad_state" | "results_expired" | "compute_disabled"; status: number };

const linkRefusal = (code: "bad_state" | "results_expired" | "compute_disabled"): LinksResult => ({
  ok: false,
  code,
  status: COMPUTE_REFUSAL_STATUS[code],
});

/**
 * The owner's results retention in days (`retention.resultsDays`, 30 by default), or null when the policy
 * cannot be read. Read once per request by a caller that judges many jobs.
 */
export async function resultsRetentionDays(db: D1Database): Promise<number | null> {
  try {
    return (await getPolicy(db)).policy.retention.resultsDays;
  } catch {
    return null;
  }
}

/**
 * THE ONE RULE of when a job's results stop being kept (#2096): its end plus `days`, in milliseconds since
 * the epoch, or null when the job has not ended, its end cannot be read, or the policy could not be read
 * (`days` null). The results are kept while now is not after it. `resultsRetentionPassed` and the job
 * view's `results_expires_at` both call this, so they cannot disagree.
 */
export function resultsExpireMs(endedAt: string | null, days: number | null): number | null {
  if (endedAt === null || days === null) return null;
  const raw = endedAt.replace(" ", "T");
  const endedMs = Date.parse(/(?:[zZ]|[+-]\d\d:?\d\d)$/.test(raw) ? raw : `${raw}Z`);
  return Number.isFinite(endedMs) ? endedMs + days * 86_400_000 : null;
}

/**
 * Whether the owner's results retention has passed since the job ended ({@link resultsExpireMs}). A job
 * with no end time has not passed it. An unreadable policy does not expire anything: the bucket's own
 * check still stands.
 */
export async function resultsRetentionPassed(
  env: Bindings,
  job: ComputeJobRow,
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (job.ended_at === null) return false;
  const expires = resultsExpireMs(job.ended_at, await resultsRetentionDays(env.DB));
  return expires !== null && nowMs > expires;
}

/**
 * 7-day presigned GETs for a finished job's declared outputs, in path order, at most `RESULT_LINKS_MAX`
 * (`truncated` says there are more, `total` how many there are in all, and `next_after` is the cursor of
 * the next page: the last path of this one). `after` starts the page at the first output whose path sorts
 * strictly after it, so every output of a job of any size is reachable in pages (round 1 of #2041: the
 * first 1,000 alone left the rest unreachable). The job must be `finished` and verified
 * (`bad_state` otherwise). The objects must still be there: the declared file and the first output are
 * read with a head through the binding, and one that is gone is `results_expired` (the bucket's rule
 * deletes results after their retention; a renewal never makes a link for an object that is not there).
 * The caller has already checked that the person is the job's owner.
 */
export async function mintResultLinks(
  env: Bindings,
  job: ComputeJobRow,
  after: string | null = null,
): Promise<LinksResult> {
  if (job.state !== "finished" || job.results_verified_at === null) return linkRefusal("bad_state");
  // The retention in force, counted from the job's end: past it the results are expired whether or not
  // the bucket's own rule has removed the objects yet (a lifecycle rule runs lazily). The bucket's
  // objects being gone is the second check, below.
  if (await resultsRetentionPassed(env, job)) return linkRefusal("results_expired");
  const bucket = env.COMPUTE_RESULTS;
  const s3 = computeS3(env);
  if (!bucket || !s3) return linkRefusal("compute_disabled");
  const declared = await readDeclared(bucket, job.id);
  if (declared.kind !== "ok") return linkRefusal("results_expired");
  // A direct job's product is in the derivative store: only what the results bucket holds is linked.
  const product = declaredProduct(declared.value);
  const outputs = declared.value.outputs
    .filter((o) => product === null || !o.path.startsWith(RECIPE_PRODUCT_OUTPUT_PREFIX))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const remaining = after === null ? outputs : outputs.filter((o) => o.path > after);
  const first = remaining[0];
  if (first !== undefined) {
    const head = await headStoreObject(env, jobOutputRef(job, product, first.path, isPrivate));
    if (head.kind === "later") return linkRefusal("compute_disabled");
    if (head.kind === "absent") return linkRefusal("results_expired");
  }
  const chosen = remaining.slice(0, RESULT_LINKS_MAX);
  const links: ResultLink[] = [];
  let expires = "";
  for (const o of chosen) {
    // A link is signed into the results bucket only (`resultsKeyOf` throws for any other store).
    const ref = jobOutputRef(job, product, o.path, isPrivate);
    const signed = await presignGet(s3, "results", resultsKeyOf(ref), {
      expiresIn: RESULT_LINK_SECONDS,
      // A download, never a page: the output's own file name, made safe for the header.
      contentDisposition: buildContentDisposition(o.path.slice(o.path.lastIndexOf("/") + 1)),
    });
    links.push({ path: o.path, size: o.size, sha256: o.sha256, url: signed.url });
    expires = expires === "" || signed.expires_at < expires ? signed.expires_at : expires;
  }
  if (expires === "") {
    expires = new Date(Date.now() + RESULT_LINK_SECONDS * 1000).toISOString();
  }
  return {
    ok: true,
    links,
    expires_at: expires,
    total: outputs.length,
    truncated: remaining.length > chosen.length,
    next_after: remaining.length > chosen.length ? (chosen[chosen.length - 1]?.path ?? null) : null,
    ...(product === null ? {} : { product_location: product.product_location }),
  };
}
