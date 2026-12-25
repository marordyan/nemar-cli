/**
 * The compute gateway's routes, mounted at `/compute` (epic #2005 phase A5, #2010; ADR 0118).
 *
 *   POST /compute/jobs/:id/bundle             the launcher, with its job token (no session)
 *   POST /compute/jobs/:id/serving-index      the launcher, with its job token (no session): the staged
 *                                             serving index (ADR 0141)
 *   POST /compute/jobs/:id/outputs            the launcher, with its job token (no session)
 *   POST /compute/jobs/:id/outputs/complete   the launcher, with its job token (no session)
 *   POST /compute/jobs/:id/progress           a NEMAR pipeline job on Tapis, with its job token: live
 *                                             progress (ADR 0134, epic #2324 phase 2)
 *   POST /compute/jobs/:id/cancel             the job's owner, signed in: cancel it (a job that had already
 *                                             ended answers 200 with its state and `cancelled: false`)
 *   POST /compute/jobs/:id/links              the job's owner, signed in: 7-day links to the results,
 *                                             1,000 at a time (an optional `{ "after": path }` body pages on)
 *   POST /compute/jobs, /jobs/:id/finalize, GET /jobs/:id/logs, /jobs/:id/results, POST /jobs/:id/results/renew
 *                                             the person's submission, log and results (`./jobs.ts`, phase D3, #2024)
 *   POST /compute/holds, /jobs/:id/report, DELETE /holds/:id
 *                                             the partner's reserve, report and release (`./partner.ts`,
 *                                             phase D4, #2025): an access token with `compute.reserve`
 *   POST /compute/observer                    the observer, with a token for one run (phase A7, #2012;
 *                                             no session: see `routes/callbacks/compute-observer.ts`)
 *   GET  /compute/me                          the caller's access, pools, limits and queue estimates
 *   GET  /compute/me/usage                    the caller's net charge by day, app, partition, source and pool
 *   GET  /compute/me/jobs                     the caller's jobs, newest first, paged
 *   GET  /compute/me/jobs/:id                 one of the caller's jobs (a live one refreshed from Tapis)
 *   GET  /compute/open                        whether compute is open, for anyone: two booleans, no
 *                                             credential, `Cache-Control: public, max-age=60` (#2090)
 *   GET  /compute/stats                       platform-wide aggregates, for a partner's CLIENT
 *                                             (the read routes: `./read.ts`, phase D2, #2023; their
 *                                             credential rule, a key, the cookie or an access token with
 *                                             `compute.read` for `/me*` and a client credentials token
 *                                             with `compute.stats` for `/stats`: `./auth.ts`)
 *
 * The callbacks are registered FIRST and carry no middleware of their own beyond the Worker's global
 * ones: the launcher has no account. Every route that has a person behind it declares its own
 * authentication ON THE ROUTE (`authMiddleware`, then `cookieOriginGuard`, which a write made with a
 * session cookie must pass; the read routes' own rule is `./auth.ts`): there is no `use("*")` here,
 * which would put a session in front of a launcher. `backend/test/compute-route-inventory.test.ts` pins every entry of this router.
 *
 * THE ANSWERS ARE CONTRACTS. `shared/contract/compute-responses.ts` declares the answers of `cancel`,
 * `links` and the observer as open schemas, and `backend/test/compute-person-responses.test.ts` parses the
 * real output against them. The wire is snake_case throughout.
 *
 * THE CLI. `cancel` has a command, `nemar compute cancel` (phase D3b, `src/commands/compute-jobs.ts`).
 * `links` has none: `nemar compute results` reads the job's results through `./jobs.ts` (`GET
 * /jobs/:id/results` and `POST /jobs/:id/results/renew`, phase D3), not through `links`. A person's other
 * front door is the website's job page (nemarOrg/website#495). An administrator cancels with
 * `nemar admin compute jobs cancel`.
 *
 * THE OWNER ONLY. A job is the person's own: any other signed-in account, an administrator included
 * (an administrator has `/admin/compute/jobs/:id/cancel`), is answered `job_not_found`, which never
 * says whether the job exists for someone else. Neither route reads the compute switch: a person can
 * always cancel what is running and fetch what they have been given.
 */

import { Hono } from "hono";
import {
  COMPUTE_REFUSAL_STATUS,
  COMPUTE_ROUTE_SENTENCES,
  type ComputeRouteSentenceCode,
} from "../../../../shared/compute-state.js";
import { COMPUTE_CANCEL_ENDED_OUTCOME } from "../../../../shared/contract/compute-submit.js";
import { isSafeComputePath } from "../../../../shared/contract/compute.js";
import { authMiddleware, cookieOriginGuard } from "../../middleware/auth.js";
import { requestComputeCancel } from "../../services/compute-lifecycle.js";
import { mintResultLinks } from "../../services/compute-results.js";
import type { Bindings, Variables } from "../../types/bindings.js";
import { readBoundedJsonObject } from "../callbacks/bounded-json.js";
import { registerComputeJobCallbackRoutes } from "../callbacks/compute-job-callbacks.js";
import { registerComputeObserverRoute } from "../callbacks/compute-observer.js";
import { registerComputeJobRoutes } from "./jobs.js";
import { registerComputePartnerRoutes } from "./partner.js";
import { registerComputeReadRoutes } from "./read.js";
import { ownJob } from "./shared.js";

/** The most bytes the links route reads: a cursor is at most 512 characters, which is 2 KiB at four bytes each. */
export const LINKS_BODY_MAX_BYTES = 4096;

export const computeRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>();

registerComputeJobCallbackRoutes(computeRoutes);
registerComputeObserverRoute(computeRoutes);
registerComputeReadRoutes(computeRoutes);
registerComputeJobRoutes(computeRoutes);
registerComputePartnerRoutes(computeRoutes);

const refuse = (
  c: { json: (body: unknown, status: number) => Response },
  code: ComputeRouteSentenceCode,
) => c.json({ error: COMPUTE_ROUTE_SENTENCES[code], code }, COMPUTE_REFUSAL_STATUS[code]);

computeRoutes.post("/jobs/:id/cancel", authMiddleware, cookieOriginGuard, async (c) => {
  const job = await ownJob(c.env, c.req.param("id") as string, c.get("user").id);
  if (!job) return refuse(c, "job_not_found");
  const result = await requestComputeCancel(c.env, job.id, "user");
  if (!result.ok) {
    if (result.outcome === "job_not_found") return refuse(c, "job_not_found");
    // A job that had already finished or failed: answered, not refused (phase D3, #2024). It says what
    // state the job is in and that this call cancelled nothing.
    return c.json({
      ok: true,
      state: result.state,
      outcome: COMPUTE_CANCEL_ENDED_OUTCOME,
      cancelled: false,
    });
  }
  return c.json({ ok: true, state: result.state, outcome: result.outcome, cancelled: true });
});

computeRoutes.post("/jobs/:id/links", authMiddleware, cookieOriginGuard, async (c) => {
  const job = await ownJob(c.env, c.req.param("id") as string, c.get("user").id);
  if (!job) return refuse(c, "job_not_found");
  // An optional JSON body `{ "after": "<an output path>" }` asks for the page that starts after it. Read
  // under a small bound like every other compute route's body: a cursor is at most 512 characters.
  let after: string | null = null;
  const hasBody = c.req.raw.body !== null && c.req.header("Content-Length") !== "0";
  if (hasBody) {
    const read = await readBoundedJsonObject(c, LINKS_BODY_MAX_BYTES);
    if (!read.ok) {
      return c.json(
        { error: COMPUTE_ROUTE_SENTENCES.invalid_spec, code: "invalid_spec" },
        read.status,
      );
    }
    const cursor = read.body.after;
    if (cursor !== undefined && cursor !== null) {
      if (typeof cursor !== "string" || !isSafeComputePath(cursor, 512)) {
        return refuse(c, "invalid_spec");
      }
      after = cursor;
    }
  }
  const result = await mintResultLinks(c.env, job, after);
  if (!result.ok) return refuse(c, result.code);
  // Bearer links: returned to the owner in this answer and nowhere else, never logged.
  return c.json({
    links: result.links,
    expires_at: result.expires_at,
    total: result.total,
    truncated: result.truncated,
    next_after: result.next_after,
    // A direct job's product went to the derivative store and is not linked (card D2 decision 13).
    ...(result.product_location === undefined ? {} : { product_location: result.product_location }),
  });
});
