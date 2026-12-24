/**
 * Pins the admin router's route table across the #902/#903 admin.ts split.
 *
 * Hono's `.routes` lists one entry per handler in each registration chain, so
 * a route registered with extra middleware (zValidator, ownerMiddleware, ...)
 * appears once per handler. Pinning the per-route ENTRY COUNT therefore also
 * catches a validator or middleware silently dropped while code moves between
 * files — not just a lost route.
 *
 * Counts are compared as an unordered map: the split regroups registrations
 * by domain file, and no admin path/method pair is ambiguous with another
 * (static segments outrank params in Hono's RegExpRouter), so registration
 * order is not load-bearing.
 *
 * Expected values were captured from admin.ts as of #903 commit 1, BEFORE any
 * code moved. If this test fails after an intentional route change, update
 * the map in the same commit and say so in the commit message.
 */

import { describe, expect, test } from "bun:test";
import { adminMiddleware, authMiddleware, cookieOriginGuard } from "../backend/src/middleware/auth";
import { adminRoutes } from "../backend/src/routes/admin";

const EXPECTED_ENTRIES: Record<string, number> = {
  // Router-level middleware (authMiddleware + adminMiddleware + cookieOriginGuard, #1603/#1584).
  "ALL /*": 3,

  // Epic #1893 phase 3b (ADR 0112): support tickets. Each is one handler; the owner-only ones
  // check the role inside it, not in extra middleware.
  "GET /mail/tickets": 1,
  "GET /mail/tickets/:id": 1,
  "GET /mail/unread-count": 1,
  "POST /mail/tickets/:id/reply": 1,
  "POST /mail/tickets/:id/note": 1,
  "POST /mail/tickets/:id/assign": 1,
  "POST /mail/tickets/:id/status": 1,
  "POST /mail/tickets/:id/escalate": 1,
  "POST /mail/tickets/:id/spam": 1,
  "GET /mail/blocklist": 1,
  "POST /mail/blocklist": 1,
  "DELETE /mail/blocklist/:id": 1,
  "GET /mail/queues": 1,
  "PUT /mail/queues/:tag": 1,
  "GET /mail/availability": 1,
  "PUT /mail/availability": 1,
  "GET /mail/availability/:userId": 1,
  "PUT /mail/availability/:userId": 1,
  "POST /mail/reprocess": 1,
  "PUT /mail/tickets/:id/summary": 1,

  // Epic #2731: the MeSH mirror's state and one sync step per request. One handler each.
  "GET /mesh": 1,
  "POST /mesh/sync": 1,

  // Epic #2005 phase A2 (ADR 0118): the compute policy and the allocation pools. The owner-only
  // ones are two handlers (the owner check, then the handler); an admin's are one.
  "GET /compute/policy": 2,
  "PUT /compute/policy": 2,
  // Release changes have an owner check and handler. Reads and canary dispatch use the admin gate.
  "POST /compute/releases": 2,
  "GET /compute/releases": 1,
  "GET /compute/releases/:digest": 1,
  "POST /compute/releases/promote": 2,
  "POST /compute/releases/rollback": 2,
  "POST /compute/releases/clear": 2,
  "POST /compute/releases/:digest/candidate": 2,
  "POST /compute/releases/:digest/canary": 1,
  "POST /compute/releases/:digest/revoke": 2,
  "GET /compute/pools": 1,
  "GET /compute/pools/by-id/:accountId": 1,
  "POST /compute/pools/by-id/:accountId/grant": 1,
  "POST /compute/pools/by-id/:accountId/adjust": 1,
  "POST /compute/pools/platform/:key/grant": 2,
  "POST /compute/pools/platform/:key/adjust": 2,
  // Epic #2005 phase A4 (ADR 0118): the status of the switches, Tapis and the storage. One handler:
  // the router's admin middleware is the whole gate.
  "GET /compute/status": 1,
  // Epic #2005 phase A5 (ADR 0118): an administrator cancels a job, or takes it one step on (the way a
  // job advances in development, where no compute cron runs). One handler each: the router's admin
  // middleware is the whole gate.
  "POST /compute/jobs/:id/cancel": 1,
  "POST /compute/jobs/:id/advance": 1,
  // Phase D4 (#2025): the owner moves the charge of a job that skipped the reservation to a person.
  "POST /compute/jobs/:id/move-charge": 2,
  // Epic #2005 phase A6 (ADR 0118): NEMAR's own pipelines. Admin-only through the router's middleware;
  // one handler each.
  // Epic #2005 phase A7 (ADR 0118): reporting, legal holds, the observer's token and the ACCESS report
  // re-queue. Admin-only through the router's middleware; the owner-only ones are two handlers (the
  // owner check, then the handler), an admin's are one.
  "GET /compute/jobs": 1,
  "GET /compute/records/:ref": 1,
  "POST /compute/records/:ref/read": 2,
  "GET /compute/report": 1,
  // Portable compute, card S6: every runner's usage in a date range. Admin-only through the router's
  // middleware; one handler.
  "GET /compute/reports/runners": 1,
  "GET /compute/access-report": 1,
  "GET /compute/holds": 1,
  "POST /compute/holds": 2,
  "DELETE /compute/holds/:id": 2,
  "GET /compute/access-reports": 1,
  "POST /compute/access-reports/:jobId/requeue": 2,
  "POST /compute/observer-runs": 1,
  "POST /compute/pipeline/run": 1,
  "GET /compute/pipeline/status": 1,
  // Epic #2324 phase 4a (ADR 0134 decision 5): the grid, the coverage card and a run's drill-down; read only.
  "GET /compute/pipeline/grid": 1,
  "GET /compute/pipeline/coverage": 1,
  "GET /compute/pipeline/runs/:stamp": 1,
  // Epic #2324 phase B3: a run's quality (its derivative's word and its succeeded recordings).
  "GET /compute/pipeline/runs/:stamp/quality": 1,
  // Epic #2324 phase B3b: a run's quality record and files by stamp, canaries included. One handler: the
  // router's middleware is the whole gate, and it must stay after the run's quality page.
  "GET /compute/pipeline/runs/:stamp/quality/*": 1,
  // Portable compute, card DM-05: the owner's runner registry. `requireOwner` then the handler, each.
  "POST /compute/runners": 2,
  "GET /compute/runners": 2,
  "POST /compute/runners/:id/revoke": 2,
  // Portable compute, card V1b: the derivative store. Admin-only through the router's middleware, one
  // handler each: `published` is the owner's alone, and that check is the service's (`promoteDerivative`),
  // so no route carries an owner middleware.
  "GET /compute/derivatives": 1,
  "GET /compute/derivatives/:key": 1,
  "POST /compute/derivatives/sync": 1,
  // ADR 0145, amendment of 2026-12-10: the derivative carve-outs rewritten on demand.
  "POST /storage/policy/rewrite": 1,
  // ADR 0194, #3323: a private dataset's move to `prepublish/`. Admin-only through the router's middleware.
  "GET /storage/migrations": 1,
  "POST /storage/migrations/:id": 1,
  "POST /compute/derivatives/:key/retention": 1,
  // Plan derivative-store-direct card K2: the owner's takedown, whose owner check is the service's
  // (`takedownDerivative`, the rule of `published`), so no route carries an owner middleware.
  "POST /compute/derivatives/:key/takedown": 1,
  // Plan derivative-store-direct card D3: one bounded step of moving a stored row from d/<key>/ into its folder.
  // Admin-only through the router's middleware, one handler.
  "POST /compute/derivatives/:key/relocate": 1,

  // Epic #2021 phase D1 (ADR 0118, the compute-access addendum): a person's compute access. One
  // handler each (the router's admin middleware is the only gate; the decisions are an administrator's,
  // not only an owner's). The by-id twins exist for an account with no username.
  "GET /compute/access": 1,
  // #2085 and #2088: the count the listing pages through, and one account in its shape. One handler
  // each: the router's admin middleware is the whole gate.
  "GET /compute/access/count": 1,
  "GET /compute/access/by-id/:id": 1,
  "POST /compute/access/grant/:username": 1,
  "POST /compute/access/grant/by-id/:id": 1,
  "POST /compute/access/deny/:username": 1,
  "POST /compute/access/deny/by-id/:id": 1,
  "POST /compute/access/suspend/:username": 1,
  "POST /compute/access/suspend/by-id/:id": 1,
  "POST /compute/access/revoke/:username": 1,
  "POST /compute/access/revoke/by-id/:id": 1,

  // Users / accounts
  "GET /users": 1,
  "GET /users/:username": 1,
  "POST /users/:username/role": 3,
  // #1284, epic #1272 phase 4 (ADR 0048): account kinds.
  "POST /users/:username/kind": 3,
  // Owner recovery for a stuck pending account: ownerMiddleware plus the handler.
  "POST /users/by-id/:id/verify": 2,
  "GET /users/:username/keys": 2,
  "POST /users/:username/keys": 3,
  "DELETE /users/:username/keys/:id": 2,
  "POST /approve/:username": 1,
  // #1012: id-keyed approve for web/ORCID accounts (username = NULL).
  "POST /approve/by-id/:id": 1,
  "POST /revoke/:username": 1,
  // #1274: id-keyed revoke, the mirror of approve/by-id for accounts with no
  // username (ADR 0040 -- revoke is the eraser of what approval wrote).
  "POST /revoke/by-id/:id": 1,
  "DELETE /users/by-id/:id": 2,
  "POST /regenerate-iam/:username": 1,
  "GET /stats": 1,
  "GET /audit": 1,
  "GET /email-preferences": 1,
  "PUT /email-preferences": 2,
  "POST /notify": 2,
  // Epic #1893 phase 2: progress of a queued announcement (handler only; the router gates).
  "GET /notify/:id": 1,
  "POST /test-fixtures/seed-web-user": 2,
  // #1255, epic #1250: ORCID name backfill (zValidator + handler).
  "POST /users/backfill-names": 2,
  // #1253, epic #1250 (ADR 0042): username backfill (zValidator + handler).
  "POST /users/backfill-usernames": 2,
  // #1254, epic #1250 (ADR 0043): the duplicate-account report and the
  // identity-conflict flag it reports on. `/users/duplicates` is reachable
  // ONLY because registerUserDuplicateRoutes runs before registerUsersRoutes
  // -- `GET /users/:username` matches it too, and the fallback router takes
  // the first matching handler in registration order (pinned below).
  "GET /users/duplicates": 1,
  "POST /users/:id/clear-identity-conflict": 1,
  // #1267: the records of an IAM cleanup that a revoke or a delete could not finish, and an owner's
  // resolve of one (ownerMiddleware plus the handler). `/users/iam-cleanup` is reachable only
  // registered before `GET /users/:username`, like the duplicate report (pinned below).
  "GET /users/iam-cleanup": 1,
  "POST /users/iam-cleanup/:id/resolve": 2,
  // #2196: the GitHub removals still owed after a grant ended. Its own first segment, so no
  // username pattern can match it and no name is reserved for it.
  "GET /github-removals": 1,
  // An owner's close of a record marked as needing a person (ownerMiddleware plus the handler).
  "POST /github-removals/:id/close": 2,
  // #2196: an administrator re-reads, and on command repairs, collaborator grants (the body
  // validator plus the handler). Dry run unless `apply`; an invitation only with `reinvite` too.
  "POST /collaborators/reconcile": 2,
  // ADR 0096: one account's details and an admin edit of it, keyed by id because
  // a web/ORCID account has no username. The PATCH is a single handler on
  // purpose: owner-only applies to three of its eight fields, so the
  // permission check lives in parseAdminUserEdit and not in a middleware.
  "GET /users/by-id/:id": 1,
  "PATCH /users/by-id/:id": 1,
  // ADR 0119 (epic #2014 phase #2015): resolve an OpenID Connect subject to its account.
  // ownerMiddleware plus the handler; the subject is in no other admin response.
  "GET /users/by-oidc-subject/:sub": 2,

  // DOI / enrichment
  "POST /datasets/:id/doi/concept": 2,
  "POST /datasets/:id/doi/publish": 2,
  "GET /datasets/:id/doi": 1,
  // Epic #2182 card D1 (ADR 0139 decision 7): the upstream license lineage, read-only.
  "GET /datasets/:id/license-lineage": 1,
  "POST /datasets/:id/doi/update": 2,
  "POST /datasets/:id/enrichment": 2,
  "GET /datasets/:id/files": 1,
  "DELETE /zenodo/deposition/:id": 1,

  // Fleet governance / visibility / CI
  // Retired to a bare refusal (409): one handler, no validator.
  "PATCH /datasets/:id/visibility": 1,
  // ADR 0125: the one way a published dataset goes back to private. zValidator + handler.
  "POST /datasets/:id/unpublish": 2,
  "POST /datasets/:id/version-tag/delete": 2,
  // ADR 0173: the operator's re-purge of one dataset's cached public gate answer. One handler.
  "POST /datasets/:id/purge-gate": 1,
  "GET /fleet/drift": 1,
  // ADR 0184: the published OpenNeuro mirrors the branch-ruleset backfill would protect. One handler.
  "GET /fleet/mirror-rulesets": 1,
  "POST /datasets/:id/enforce": 2,
  "POST /datasets/:id/revalidate": 1,
  "POST /datasets/enforce/bulk": 2,
  // ADR 0107: the required pull-request review's ruleset. Both are zValidator + handler on a
  // strict body, and the bulk one checks for the owner inside the handler.
  "POST /datasets/:id/review-ruleset": 2,
  "POST /datasets/review-ruleset/bulk": 2,
  "GET /datasets/:id/ci": 1,
  "POST /datasets/:id/ci": 1,
  "POST /datasets/:id/ci/validate": 1,
  "POST /datasets/:id/ci/sync": 1,

  // Publication workflow
  "GET /publish/requests": 1,
  // ADR 0102: the review of the active request, with its history.
  "GET /publish/:id/review": 1,
  // ADR 0102: start (or start again) the review of the screened commit; one route, no `--all`.
  "POST /publish/:id/review/start": 1,
  // ADR 0102: mail the depositor an administrator's typed message and leave the request open; the
  // body is parsed by hand, so there is one handler and no validator.
  "POST /publish/:id/comment": 1,
  // ADR 0086 amendment of 2026-11-25: a paced re-screen. Create takes a validated body (a validator
  // and a handler); close is one handler. The re-run route, `POST /publish/:id/identifier-screen`,
  // takes its optional `{ batch_id }` body by hand, so its entry count is unchanged.
  "POST /publish/screen-batches": 2,
  "POST /publish/screen-batches/:batch/close": 1,
  "POST /publish/:id/deny": 2,
  // ADR 0139, decision 4: restore a denied request; a validated body (a validator and a handler).
  "POST /publish/:id/restore": 2,
  // ADR 0139, decision 7 (amendment of 2026-11-25): record license permission evidence; a
  // validated body (a validator and a handler).
  "POST /publish/:id/license-permission": 2,
  "POST /publish/:id/approve": 2,
  // ADR 0080: launch an approval from the web by dispatching it to an executor.
  "POST /publish/:id/approve-dispatch": 1,
  // Epic #1610 phase 4: re-run the identifier screen of an active request.
  "POST /publish/:id/identifier-screen": 1,
  // Epic #2182 card D3: batch acknowledgment on a public upstream; the body is parsed by hand.
  "POST /publish/acknowledge-batch": 1,
  "POST /datasets/:id/s3-lock": 1,

  // Dataset lifecycle (sweeps, doctor, deletion, reindex, manifests)
  "POST /datasets/archive-sweep": 1,
  "POST /datasets/zarr-sweep": 1,
  "POST /datasets/channel-montage-sweep": 1,
  "POST /datasets/recording-stats-sweep": 1,
  "POST /datasets/signal-defaults-sweep": 1,
  "POST /datasets/hed-sweep": 1,
  "POST /datasets/availability-report-sweep": 1,
  "POST /datasets/data-integrity-sweep": 1,
  "POST /doctor/scan": 1,
  "POST /doctor/fix": 1,
  "POST /datasets/:id/reset": 1,
  "DELETE /datasets/:id": 1,
  "POST /datasets/bulk-delete": 2,
  "POST /datasets/:id/reindex": 1,
  "POST /datasets/reindex/bulk": 1,
  "POST /vectorize/reindex-all": 1,
  "POST /datasets/:id/manifest/:version": 1,
  "POST /datasets/:id/availability-report": 1,
  "POST /manifest/dispatch": 2,
  "GET /summary/coverage": 1,

  // OpenNeuro imports
  "POST /datasets/import": 4,
  "GET /imports": 1,
  // Epic #2713 (#2717): time to publish and availability of the OpenNeuro mirrors.
  "GET /imports/publish-metrics": 1,
  // Epic #2713 (#2715, ADR 0157): the held mirror imports and their causes.
  "GET /imports/held": 1,
  // #2868 (ADR 0164): a mirror's content-recovery report, recorded by an applied recovery run and
  // read by the import tree gate. One handler each: the router's admin middleware is the gate.
  "GET /imports/:id/recovery-report": 1,
  "POST /imports/:id/recovery-report": 1,
  "POST /imports/:id/rollback": 1,
  "POST /imports/:id/retry": 1,
  "POST /imports/:id/verify": 1,
  "POST /imports/dispatch-cooldown": 2,
  "POST /imports/dispatch-lease": 2,
  "POST /imports/issue-triage": 1,

  // Staging exemplars (epic #923, Phase 5)
  "POST /datasets/exemplar": 2,
  "POST /datasets/:id/exemplar/remint-dois": 1,

  // Notices
  "GET /notices": 1,
  "POST /notices": 2,
  "DELETE /notices/:id": 1,

  // News posts and their images (#1551). zValidator + handler on the two
  // writes that take a NewsInput body; the image upload reads a raw body.
  "GET /news": 1,
  "GET /news/:id": 1,
  "POST /news": 2,
  "PUT /news/:id": 2,
  "DELETE /news/:id": 1,
  "POST /news/media": 1,

  // Withdrawal / restore (epic #967 phase 4, #971)
  "POST /datasets/:id/withdraw": 2,
  "POST /datasets/:id/restore": 2,

  // Zarr catalog (issue #1062, epic #1181 phase 2)
  "POST /zarr-catalog/publish": 1,

  // Zarr fidelity verification sweep (issue #1068, epic #1181 phase 8)
  "POST /datasets/zarr-fidelity-sweep": 1,
  "POST /datasets/anonymity-sweep": 1,

  // Upstream snapshot backfill (epic #1046 phase 2, #1908; ADR 0111): dry run by default.
  "POST /datasets/upstream-backfill": 1,

  // Upstream staleness report (epic #1046 phase 4a, #1910; ADR 0111): read-only.
  "GET /upstream-status": 1,

  // The record of an upstream re-pull (epic #1046 phase 6, #1912; ADR 0111): create and
  // transition carry a zod validator beside the handler; the two reads are the handler alone.
  "POST /repulls": 2,
  "GET /repulls": 1,
  // The automatic re-pull's switches (epic #1046 phase 7, #1913): a handler alone, registered
  // BEFORE `GET /repulls/:id`, which would otherwise answer 400 for "switches".
  "GET /repulls/switches": 1,
  // The automatic path's dispatches (epic #1046 phase 7h): a handler alone, before `:id` for the
  // same reason.
  "GET /repulls/dispatches": 1,
  "GET /repulls/:id": 1,
  "POST /repulls/:id/transition": 2,
  // The re-pull's screen and its verified facts (epic #1046 phase 6, #1912; ADR 0111): every write
  // carries a zod validator beside the handler; the screens read is the handler alone.
  "GET /repulls/:id/screens": 1,
  "POST /repulls/:id/screen": 2,
  "POST /repulls/:id/screen/acknowledge": 2,
  "POST /repulls/:id/merge-claim/release": 2,
  "POST /repulls/:id/merge-claim/check": 2,
  "POST /repulls/:id/merged": 2,
  // ADR 0111, the amendment of 2026-10-29 (#1996): the acceptance of a merge made without its
  // trailers, its body validated like the merged and released routes'.
  "POST /repulls/:id/merge-trailers/accept": 2,
  "POST /repulls/:id/released": 2,

  // Import coverage sweep (issue #1311, epic #1306 phase 3)
  "POST /imports/coverage-sweep": 1,

  // Weekly import summary (issue #1312, epic #1306 phase 4)
  "POST /imports/weekly-summary": 1,
  "GET /heartbeats": 1,

  // Neurobagel artifact store (epic #1586 phase 4, ADR 0084): the status read, and
  // the dry-run-by-default regeneration (zValidator + handler on the strict body).
  "GET /neurobagel/status": 1,
  "POST /neurobagel/regenerate": 2,
  // Epic #1586 phase 6: the verification sweep on demand. No body, so no validator.
  "POST /neurobagel/verify": 1,
  // Scheduled identifier sweep (epic #1610 phase 5, ADR 0088): the weekly report on
  // demand (read-only) and a rescreen request (a D1 write the production tick answers).
  "GET /identifier-sweep": 1,
  "POST /identifier-sweep/:id/rescreen": 1,

  // Dataset pull-request review queue (ADR 0093, following ADR 0092): the open pull requests
  // joined with their reviews, one pull request, and the controls over who is reviewed. The
  // contributor routes sit under their own prefix because `pr-reviews/:dataset/:pr` has the same
  // shape as `pr-reviews/authors/:login`. The PUT is zValidator + handler (a strict body).
  "GET /pr-reviews": 1,
  "GET /pr-reviews/:dataset/:pr": 1,
  "POST /pr-reviews/:dataset/:pr/start": 1,
  // The naming rule's one override (ADR 0107): zValidator + handler (a strict body).
  "POST /pr-reviews/:dataset/:pr/allow": 2,
  "GET /pr-review-authors/:login": 1,
  "PUT /pr-review-authors/:login": 2,
  "DELETE /pr-review-authors/:login": 1,

  // The OpenID Connect provider's client registry and signing keys (epic #2014 phase #2016, ADR
  // 0119): one `use` for the whole prefix carries three handlers (the owner check, the surface
  // check that makes every route 404 off the issuer's host, and the no-store header), so a route
  // added under /oidc/ inherits all three, and each route is its handler alone. A body is read and
  // checked inside the handler (a contract shape, unknown fields refused by name), not by a validator.
  "ALL /oidc/*": 3,
  "POST /oidc/clients": 1,
  "GET /oidc/clients": 1,
  "GET /oidc/clients/:client_id": 1,
  "POST /oidc/clients/:client_id/rotate-secret": 1,
  "POST /oidc/clients/:client_id/disable": 1,
  "GET /oidc/keys": 1,
  "POST /oidc/keys/rotate": 1,
  "POST /oidc/keys/:kid/revoke": 1,
  // Phase #2019: the owner's command for the manual merge and the incident tool. A route added under
  // /oidc/ inherits the three above and is its handler alone.
  "POST /oidc/accounts/:id/end": 1,
  // The owner's read view of the back-channel logouts owed to clients.
  "GET /oidc/logout-deliveries": 1,
};

describe("admin route inventory", () => {
  test("route table matches the pre-split pin exactly", () => {
    const actual: Record<string, number> = {};
    for (const r of adminRoutes.routes) {
      const key = `${r.method} ${r.path}`;
      actual[key] = (actual[key] ?? 0) + 1;
    }
    expect(actual).toEqual(EXPECTED_ENTRIES);
  });

  test("GET /users/duplicates is registered BEFORE GET /users/:username", () => {
    // Both patterns match `/users/duplicates`, and this router's path set makes
    // Hono's RegExpRouter throw UnsupportedPathError, so the app falls back to
    // a router that runs every matching handler in REGISTRATION order and
    // takes the first response. Registered second, the duplicate report is
    // unreachable -- the username lookup 404s first, which is what happened
    // before the order in admin/index.ts was fixed.
    //
    // Pinned here rather than left to a comment because nothing else fails:
    // every other test in the suite passes with the order reversed, and the
    // route just quietly stops existing.
    const paths = adminRoutes.routes.map((r) => `${r.method} ${r.path}`);
    const dup = paths.indexOf("GET /users/duplicates");
    const byUsername = paths.indexOf("GET /users/:username");
    expect(dup).toBeGreaterThanOrEqual(0);
    expect(byUsername).toBeGreaterThanOrEqual(0);
    expect(dup).toBeLessThan(byUsername);
  });

  // The same for the IAM cleanup records (#1267): `:username` would match "iam-cleanup" and 404.
  test("GET /users/iam-cleanup is registered BEFORE GET /users/:username", () => {
    const paths = adminRoutes.routes.map((r) => `${r.method} ${r.path}`);
    const records = paths.indexOf("GET /users/iam-cleanup");
    const byUsername = paths.indexOf("GET /users/:username");
    expect(records).toBeGreaterThanOrEqual(0);
    expect(byUsername).toBeGreaterThanOrEqual(0);
    expect(records).toBeLessThan(byUsername);
  });

  // `GET /repulls/switches` is reachable only registered before `GET /repulls/:id`, for the reason
  // the duplicate report above gives: `:id` would match "switches" first and answer 400.
  test("GET /repulls/switches is registered before GET /repulls/:id", () => {
    const paths = adminRoutes.routes.map((r) => `${r.method} ${r.path}`);
    const switches = paths.indexOf("GET /repulls/switches");
    const byId = paths.indexOf("GET /repulls/:id");
    expect(switches).toBeGreaterThanOrEqual(0);
    expect(byId).toBeGreaterThanOrEqual(0);
    expect(switches).toBeLessThan(byId);
  });

  // The same for `GET /repulls/dispatches`: both patterns match it, the router takes the first
  // handler in registration order, and `:id` would answer 400 `invalid-id` for "dispatches".
  test("GET /repulls/dispatches is registered before GET /repulls/:id", () => {
    const paths = adminRoutes.routes.map((r) => `${r.method} ${r.path}`);
    const dispatches = paths.indexOf("GET /repulls/dispatches");
    const byId = paths.indexOf("GET /repulls/:id");
    expect(dispatches).toBeGreaterThanOrEqual(0);
    expect(byId).toBeGreaterThanOrEqual(0);
    expect(dispatches).toBeLessThan(byId);
  });

  test("a run's quality views sit behind the router middleware, after the run's quality page", () => {
    const paths = adminRoutes.routes.map((r) => `${r.method} ${r.path}`);
    const views = paths.indexOf("GET /compute/pipeline/runs/:stamp/quality/*");
    expect(views).toBeGreaterThan(paths.indexOf("GET /compute/pipeline/runs/:stamp/quality"));
    expect(views).toBeGreaterThan(paths.lastIndexOf("ALL /*"));
  });

  test("entry total is pinned", () => {
    expect(adminRoutes.routes.length).toBe(327);
  });

  // The count pin above can't see a SWAP of the router-level middleware
  // entries. Order is load-bearing: authMiddleware resolves the user and the
  // `authMethod` that adminMiddleware's role check and cookieOriginGuard read,
  // and the guard answers after the role check so a member hears "Admin
  // access required" and is not asked about an Origin.
  test("router-level middleware order is pinned (auth, admin, then the cookie Origin guard)", () => {
    const star = adminRoutes.routes.filter((r) => r.method === "ALL" && r.path === "/*");
    expect(star.map((r) => r.handler)).toEqual([
      authMiddleware,
      adminMiddleware,
      cookieOriginGuard,
    ]);
  });
});
