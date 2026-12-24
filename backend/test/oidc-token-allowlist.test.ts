/**
 * An OpenID Connect access token authenticates NOTHING outside the OIDC routes (epic #2014 phase
 * #2018; ADR 0119 rule 4).
 *
 * The request list is the Worker's own route table (`__workerRouteTable`), not a list written here,
 * so a route added later is called by this test the day it exists. Every route is called twice
 * through the REAL Worker, once with a live access token minted by the real flow (for an account that
 * passes every rule, holding every scope a person can grant) and once with an unknown key of the API
 * key's shape, and the two answers must agree: the same status, the same body for a success (the
 * anonymous answer), and the same kind of refusal otherwise. Wherever the unknown key meets the
 * API-key refusal, the access token must meet the OIDC one (`oidc_token_not_accepted`), which is what
 * proves the token was recognized and refused rather than looked up as a key. And no answer to the
 * access token may carry anything of its account.
 *
 * The OIDC routes themselves are the allowlist: discovery, the key set and the four `/oauth`
 * endpoints. `oidcBearer` is checked by reference on the same table: it may sit only on userinfo.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { COMPOSED_HANDLER } from "hono/utils/constants";
// Side-effect import: loading the entry registers the route table that __workerRouteTable reads. Must stay.
import "../src/index";
import { isOidcBearerMiddleware } from "../src/middleware/oidc-bearer";
import { resolvePrincipal } from "../src/rpc/principal";
import { hashApiKey } from "../src/services/token";
import { __workerRouteTable } from "../src/services/worker-route-table";
import {
  authorize,
  redeem,
  registerClient,
  rotateKeys,
  seedAccount,
  sessionCookie,
} from "./helpers/oidc-flow";
import { type OidcHarness, startOidcHarness } from "./helpers/oidc-harness";

/** The OIDC routes, under either mount: the only paths an OIDC token may be meant for. */
const OIDC_ROUTE_RE =
  /^(\/nemar)?(\/\.well-known\/openid-configuration|\/oauth\/(jwks|token|userinfo|revoke|introspect))$/;

/**
 * The compute read routes (epic #2021 phase D2, ADR 0119 addendum): the only other paths that accept an
 * access token, each for the scope `routes/compute/auth.ts` names (`COMPUTE_OIDC_ROUTES`). They are
 * excluded from the table-wide comparison below, which would otherwise see them answer a token with a
 * scope refusal and not the key path's; `compute-read-credentials.test.ts` pins what they do answer.
 * `GET` only: the compute router's writes stay in the comparison and must refuse the token.
 */
const COMPUTE_READ_RE = /^(\/nemar)?\/compute\/(me|me\/usage|me\/jobs|me\/jobs\/:id|stats)$/;

/**
 * The partner contract's three routes (epic #2021 phase D4, ADR 0119 addendum): the only WRITE paths that
 * accept an access token, each for `compute.reserve` and for a person's token whose audience names this API.
 * They are excluded from the table-wide comparison, which would see them answer a token with a scope refusal
 * and not the key path's; `compute-partner-credentials.test.ts` pins what they do answer. Method and path,
 * exactly: every other write of the compute router stays in the comparison and must refuse the token.
 */
const COMPUTE_PARTNER_ROUTES = [
  "POST /compute/holds",
  "POST /compute/jobs/:id/report",
  "DELETE /compute/holds/:id",
] as const;
const COMPUTE_PARTNER_RE =
  /^(POST (\/nemar)?\/compute\/holds|POST (\/nemar)?\/compute\/jobs\/:id\/report|DELETE (\/nemar)?\/compute\/holds\/:id)$/;

/** Where `oidcBearer` may sit: the resource routes that serve a scope. Today, userinfo only. */
const OIDC_BEARER_ROUTE_RE = /^(\/nemar)?\/oauth\/userinfo$/;

/** A dataset the token's account owns and nobody else may read: what an accepted token would reveal. */
const PRIVATE_DATASET = "nm000901";

/** The account's own API key, so a test can show what an authenticated answer looks like. */
const OWN_KEY = `nm_${"K".repeat(43)}`;

/** An admin-only notice: what the notices route would show an owner it authenticated. */
const ADMIN_NOTICE = "admin-only notice for the allowlist test";

/**
 * A value for every path parameter the table uses: the account's PRIVATE dataset for `:id` (so a
 * dataset route that honoured the token would answer differently), and an absent data-plane dataset,
 * client, key or account for the rest.
 */
const PARAM_VALUES: Record<string, string> = {
  id: PRIVATE_DATASET,
  dataset_id: PRIVATE_DATASET,
  datasetId: "nm099900",
  dataset: "nm099900",
  version: "1.0.0",
  client_id: `oc_${"0".repeat(24)}`,
  kid: "0".repeat(16),
  sub: `nmu_${"0".repeat(32)}`,
  batch: "1",
  userId: "999999",
  accountId: "999999",
  jobId: "x",
  key: "x",
  token: "x",
  ref: "x",
  username: "nobody-zz",
  login: "nobody-zz",
  name: "x",
  pr: "1",
  slug: "x",
  sourceId: "ds999999",
  tag: "x",
  file: "x",
  // ADR 0134 phase 4a: the admin pipeline drill-down, `/admin/compute/pipeline/runs/:stamp`.
  stamp: "1",
  digest: `sha256:${"0".repeat(64)}`,
};

/** An API key nobody holds: `nm_` and 43 base64url characters, the shape `generateApiKey` makes. */
const UNKNOWN_KEY = `nm_${"Q".repeat(43)}`;

/** What `resolveBearerUser` answers for a key that is not live. */
const API_KEY_REFUSAL = "Invalid or expired API key";

interface Call {
  method: string;
  path: string;
}

/** Every distinct (method, path) of the table, with path parameters filled in; middleware left out. */
function requestList(): Call[] {
  const seen = new Set<string>();
  const out: Call[] = [];
  for (const route of __workerRouteTable()) {
    // `use(...)` registers as ALL with a wildcard: that is middleware, not a route. `app.all(path)`
    // without one is a route, called with GET and POST.
    if (route.method === "ALL" && route.path.includes("*")) continue;
    if (OIDC_ROUTE_RE.test(route.path)) continue;
    if (route.method === "GET" && COMPUTE_READ_RE.test(route.path)) continue;
    if (COMPUTE_PARTNER_RE.test(`${route.method} ${route.path}`)) continue;
    const methods = route.method === "ALL" ? ["GET", "POST"] : [route.method];
    const path = route.path
      .replace(/:([A-Za-z_]+)(\{[^}]*\})?/g, (_m, name: string) => {
        const value = PARAM_VALUES[name];
        if (value === undefined) throw new Error(`no test value for the path parameter :${name}`);
        return value;
      })
      .replace(/\*/g, "x");
    for (const method of methods) {
      const key = `${method} ${path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ method, path });
    }
  }
  return out;
}

/**
 * A success body with the values that differ between any two calls blanked: times, request ids, and
 * what a public route mints afresh for every caller (the device flow's codes and its address that
 * carries one). Keys only, so a value that names an account still differs and still fails.
 */
function stable(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), (key, value) =>
      /time|date|_at$|^at$|request_?id|nonce|etag|_code$|_complete$/i.test(key)
        ? "<varies>"
        : value,
    );
  } catch {
    return text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>");
  }
}

/** What kind of refusal a body is: its top-level keys, or its content type when it is not JSON. */
function refusalClass(res: { json: Record<string, unknown> | null; headers: Headers }): string {
  if (res.json) return Object.keys(res.json).sort().join(",");
  return `non-json:${res.headers.get("Content-Type") ?? ""}`;
}

let h: OidcHarness;
let accessToken: string;
let refreshToken: string;
let clientSecret: string;
let accountFingerprints: string[];

beforeAll(async () => {
  h = await startOidcHarness({ HOST_PREFIXED_SESSION_COOKIE: "1" });
  await rotateKeys(h);
  const client = await registerClient(h);
  const orcid = "0000-0002-1825-0097";
  const userId = seedAccount(h, {
    status: "approved",
    serviceAccess: true,
    orcid,
    identity: orcid,
  });
  // An administrator, so a route that would honour the token would have every reason to.
  h.db.query("UPDATE users SET role = 'owner' WHERE id = ?").run(userId);
  // What only this account may see: its private dataset, an admin-only notice, and its own API key.
  h.db
    .query(
      `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox)
       VALUES (?, 'A private dataset only its owner may read', ?, 'active', 'private', 0)`,
    )
    .run(PRIVATE_DATASET, userId);
  h.db
    .query(
      "INSERT INTO notices (message, level, scope, created_by) VALUES (?, 'warning', 'admins', ?)",
    )
    .run(ADMIN_NOTICE, userId);
  h.db
    .query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)")
    .run(userId, await hashApiKey(OWN_KEY), OWN_KEY.slice(0, 8));
  const cookie = await sessionCookie(h, userId);
  const code = await authorize(h, client, cookie, {
    scope: "openid profile email orcid nemar.account offline_access",
  });
  const res = await redeem(h, client, code);
  expect(res.status).toBe(200);
  const issued = res.json as { access_token: string; refresh_token: string };
  accessToken = issued.access_token;
  refreshToken = issued.refresh_token;
  clientSecret = client.secret;
  const account = h.db
    .query<{ username: string; email: string; oidc_subject: string }, [number]>(
      "SELECT username, email, oidc_subject FROM users WHERE id = ?",
    )
    .get(userId);
  accountFingerprints = [
    account?.username as string,
    account?.email as string,
    account?.oidc_subject as string,
  ];
  // The token is live where it is meant to be.
  const info = await h.call("GET", "/oauth/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  expect(info.status).toBe(200);
});

async function callWith(call: Call, token: string) {
  const write = !["GET", "HEAD", "OPTIONS"].includes(call.method);
  return h.call(call.method, call.path, {
    key: token,
    ...(write ? { body: {} } : {}),
  });
}

describe("an OIDC access token is refused by every route that is not an OIDC route", () => {
  test("the table is read, and is large enough that this is not vacuous", () => {
    const list = requestList();
    expect(list.length).toBeGreaterThan(300);
    // The OIDC routes are in the table and are the ones left out.
    const all = __workerRouteTable().map((r) => r.path);
    for (const path of ["/oauth/token", "/oauth/userinfo", "/oauth/revoke", "/oauth/introspect"]) {
      expect(all).toContain(path);
    }
    // Each admin release route must stay in the table-wide refusal comparison.
    const walked = list.map(({ method, path }) => `${method} ${path}`);
    for (const mount of ["", "/nemar"]) {
      const base = `${mount}/admin/compute/releases`;
      for (const route of [
        `GET ${base}`,
        `GET ${base}/${PARAM_VALUES.digest}`,
        `POST ${base}`,
        `POST ${base}/promote`,
        `POST ${base}/rollback`,
        `POST ${base}/clear`,
      ]) {
        expect(walked).toContain(route);
      }
    }
  });

  test("the person's job routes (phase D3, #2024) are in the walk, so the token is refused on each: `compute.submit` is granted to no client yet", () => {
    // They are not OIDC routes (not in COMPUTE_OIDC_ROUTES, not matched by COMPUTE_READ_RE), so the walk
    // below calls every one of them with the token and holds the answer to an unknown key's.
    const walked = requestList().map(
      (c) => `${c.method} ${c.path.replace(PRIVATE_DATASET, ":id")}`,
    );
    for (const route of [
      "POST /compute/jobs",
      "POST /compute/jobs/:id/finalize",
      "GET /compute/jobs/:id/logs",
      "GET /compute/jobs/:id/results",
      "POST /compute/jobs/:id/results/renew",
    ]) {
      expect(walked).toContain(route);
      expect(COMPUTE_READ_RE.test(route.split(" ")[1] as string)).toBe(false);
    }
  });

  test("the partner's three routes are the only compute writes left out of the walk, and they are in the router", () => {
    const walked = requestList().map(
      (c) =>
        `${c.method} ${c.path.replace(PRIVATE_DATASET, ":id").replace(/job_[0-9a-f]{24}|x/, ":id")}`,
    );
    const table = __workerRouteTable().map((r) => `${r.method} ${r.path}`);
    for (const route of COMPUTE_PARTNER_ROUTES) {
      expect(table, route).toContain(route);
      expect(COMPUTE_PARTNER_RE.test(route), route).toBe(true);
    }
    // The walk still holds the rest of the compute router's writes to the unknown-key answer.
    for (const route of [
      "POST /compute/jobs/:id/cancel",
      "POST /compute/jobs/:id/links",
      "POST /compute/jobs/:id/finalize",
      "POST /compute/jobs",
    ]) {
      expect(table, route).toContain(route);
      expect(COMPUTE_PARTNER_RE.test(route), route).toBe(false);
    }
    // And no partner route is walked as an ordinary one (it would answer a scope refusal, not a key's).
    for (const route of COMPUTE_PARTNER_ROUTES) {
      expect(walked.filter((w) => w === route)).toEqual([]);
    }
  });

  test(
    "every route answers the access token exactly as it answers an unknown API key",
    async () => {
      const list = requestList();
      const mismatches: string[] = [];
      const leaks: string[] = [];
      let oidcRefusals = 0;
      let calls = 0;
      for (const call of list) {
        calls += 1;
        const unknown = await callWith(call, UNKNOWN_KEY);
        const oidc = await callWith(call, accessToken);
        const label = `${call.method} ${call.path}`;
        for (const fingerprint of accountFingerprints) {
          if (oidc.text.includes(fingerprint)) leaks.push(label);
        }
        if (oidc.status !== unknown.status) {
          mismatches.push(`${label}: status ${oidc.status} vs ${unknown.status}`);
          continue;
        }
        if (unknown.status < 400) {
          if (stable(oidc.text) !== stable(unknown.text)) mismatches.push(`${label}: body`);
          continue;
        }
        if (unknown.json?.error === API_KEY_REFUSAL) {
          // The key path refused the unknown key; it must have recognized the OIDC token as one.
          if (oidc.json?.code !== "oidc_token_not_accepted") {
            mismatches.push(`${label}: not refused as an OIDC token (${oidc.text.slice(0, 80)})`);
          } else {
            oidcRefusals += 1;
          }
          continue;
        }
        if (refusalClass(oidc) !== refusalClass(unknown)) {
          mismatches.push(`${label}: refusal ${refusalClass(oidc)} vs ${refusalClass(unknown)}`);
        }
      }
      expect(mismatches).toEqual([]);
      expect(leaks).toEqual([]);
      expect(calls).toBe(list.length);
      // Most authenticated routes go through the key path; a handful is a sign the token was not sent.
      expect(oidcRefusals).toBeGreaterThan(100);
    },
    { timeout: 120_000 },
  );

  test("an optional-auth route answers the token as a credential it cannot use, and the owner's key differently", async () => {
    // The table-wide comparison above sees a regression in `optionalAuthMiddleware` only where the
    // owner's view differs from an anonymous one; these routes are seeded so that it does, and the
    // owner's own key proves each comparison can fail. The reference is an unknown key's answer: a
    // rejected bearer sets `authAttempted`, so a private dataset tells it "your key was rejected"
    // rather than "not found". Where that flag plays no part (`/notices`), the token's answer is also
    // exactly the answer to no credential at all.
    for (const path of [
      "/notices",
      `/datasets/${PRIVATE_DATASET}`,
      `/datasets/${PRIVATE_DATASET}/manifest`,
    ]) {
      const unknown = await h.call("GET", path, { key: UNKNOWN_KEY });
      const token = await h.call("GET", path, { key: accessToken });
      const owner = await h.call("GET", path, { key: OWN_KEY });
      expect({ path, status: token.status, body: stable(token.text) }).toEqual({
        path,
        status: unknown.status,
        body: stable(unknown.text),
      });
      expect({
        path,
        sameAsUnknown:
          owner.status === unknown.status && stable(owner.text) === stable(unknown.text),
      }).toEqual({ path, sameAsUnknown: false });
    }
    const anonymous = await h.call("GET", "/notices");
    const token = await h.call("GET", "/notices", { key: accessToken });
    expect(stable(token.text)).toBe(stable(anonymous.text));
    // The notice itself, to be plain about what the difference is.
    expect((await h.call("GET", "/notices", { key: OWN_KEY })).text).toContain(ADMIN_NOTICE);
    expect(token.text).not.toContain(ADMIN_NOTICE);
  });

  test("the refresh token and the client secret are refused the same way", async () => {
    for (const token of [refreshToken, clientSecret]) {
      // Routes behind the key path. An optional-auth route (`/datasets?mine=true`) answers both
      // tokens with its anonymous branch, which the table-wide test above already compares.
      for (const path of ["/users/me", "/auth/keys", "/admin/users"]) {
        const res = await h.call("GET", path, { key: token });
        expect({ path, status: res.status, code: res.json?.code }).toEqual({
          path,
          status: 401,
          code: "oidc_token_not_accepted",
        });
      }
    }
  });

  test("the service-binding entrypoint resolves an OIDC token to no one", async () => {
    for (const value of [accessToken, refreshToken]) {
      expect(await resolvePrincipal(h.env, { kind: "api_key", value })).toEqual({
        ok: false,
        error: "invalid_credential",
      });
    }
  });
});

describe("oidcBearer sits only on the routes that serve a scope", () => {
  test("every route that carries it is an allowlisted resource route, and userinfo carries it", () => {
    // Mounting a sub-app that has its own error handler wraps each of its handlers and keeps the
    // original under Hono's COMPOSED_HANDLER key (`app.route`), so unwrap before comparing.
    const unwrap = (handler: unknown): unknown => {
      let current = handler;
      while (typeof current === "function" && COMPOSED_HANDLER in current) {
        current = (current as unknown as Record<string, unknown>)[COMPOSED_HANDLER];
      }
      return current;
    };
    const carriers = __workerRouteTable().filter((r) => isOidcBearerMiddleware(unwrap(r.handler)));
    for (const route of carriers) {
      expect({
        route: `${route.method} ${route.path}`,
        allowed: OIDC_BEARER_ROUTE_RE.test(route.path),
      }).toEqual({ route: `${route.method} ${route.path}`, allowed: true });
    }
    const methods = carriers.filter((r) => r.path === "/oauth/userinfo").map((r) => r.method);
    expect(methods.sort()).toEqual(["GET", "POST"]);
  });
});
