/**
 * The administrator's compute-access READS (#2085, #2086, #2088; ADR 0118, the compute-access addendum):
 * the listing's request order, its count, the account's standing and newest decision on every row, and the
 * single-account read. Through the REAL admin router and its middleware (`app.fetch`) over a real
 * migrated database (bun:sqlite behind `realD1`), with real hashed API keys; the OpenID Connect refusal
 * through the REAL Worker entry point with an access token the real flow minted. No mocks.
 *
 * What is pinned, each with a test of its own:
 *  - who may read: every new or changed read refuses no key, a member, an OIDC access token (even one
 *    minted for an administrator), and an administrator's docs or private session, exactly as the
 *    existing listing refuses them;
 *  - the count is the number of rows the listing pages through, for every state and for all of them;
 *  - `order=requested` answers the oldest open request first, ties by id, across pages with nothing lost
 *    or repeated; a wrong combination or a cursor this Worker did not make is a 400 that never echoes it;
 *  - each row carries the account's status, its two flags as booleans, `in_good_standing` by the grant's
 *    own rule (a `pending` account reads false AND the grant refuses it), and the newest decision with the
 *    reason the decision route recorded (null when there is none), in the listing, the single read and a
 *    decision's answer alike;
 *  - the single read answers in the listing's shape, and a malformed id, the system account, no such
 *    account, a deleted one and one at `none` are the same 404;
 *  - a full page of 200 binds at most D1's 100 parameters in any statement.
 *  - the newest decision is read through `idx_audit_resource` (migration 0174), never a scan of the audit
 *    log, and the request order picks its page before it reads any decision.
 *
 * MUTATIONS, each run alone: order the request page by id; drop `LISTED_WHERE` from the count; make
 * `lastDecision` ignore the reason; order the decision subquery ascending; drop `inGoodStanding` from the
 * view (always true); read the single account without the listed filter; leave migration 0174 out;
 * read the request order flat instead of through its derived table.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  computeAccessAccountResponseSchema,
  computeAccessCountResponseSchema,
  computeAccessListResponseSchema,
} from "../../shared/contract/compute-access";
import { COMPUTE_TERMS_VERSION } from "../../shared/contract/compute-terms";
import { SYSTEM_USER_ID } from "../src/lib/constants";
import {
  ACCESS_LISTED_BY_ID_SQL,
  ACCESS_LIST_BY_REQUEST_SQL,
  ACCESS_LIST_SQL,
} from "../src/routes/admin/compute-access";
import { MAX_BOUND_PARAMS } from "../src/services/dataset-filters";
import { hashCookieId } from "../src/services/web-session";
import type { Bindings } from "../src/types/bindings";
import { CAPTURE_EMAIL, withMailCapture } from "./helpers/cloudflare-email";
import {
  COMPUTE_KEYS,
  type ComputeWho,
  makeComputeApp,
  seedComputeUsers,
} from "./helpers/compute-app";
import { freshDb, realD1, wrapD1 } from "./helpers/d1";
import { authorize, redeem, registerClient, rotateKeys, sessionCookie } from "./helpers/oidc-flow";
import { ADMIN_KEY, type OidcHarness, startOidcHarness } from "./helpers/oidc-harness";

const handle = makeComputeApp();
const RECORDED_REASON = "REASON-MARKER-5120 the export review notes";

let db: Database;
let ids: Record<ComputeWho, number>;

function env(over: Partial<Bindings> = {}): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    EMAIL: CAPTURE_EMAIL,
    DEV_EMAIL_ALLOWLIST: "@nemar.test",
    FROM_EMAIL: "NEMAR <noreply@nemar.org>",
    APP_BASE_URL: "https://app.example.test",
    WEB_SESSION_COOKIE_DOMAIN: "",
    ...over,
  } as unknown as Bindings;
}

interface Seed {
  status?: string;
  compute_access?: string;
  requested_at?: string | null;
  deleted_at?: string | null;
  email_verified?: 0 | 1;
  orcid_verified?: 0 | 1;
}

/** A person at `compute_access` (requested by default), with the stamps a request leaves. */
function seedPerson(o: Seed = {}): number {
  const state = o.compute_access ?? "requested";
  const n = (db.query("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
  db.run(
    `INSERT INTO users (username, email, password_hash, status, role, signup_source, email_verified,
                        orcid_verified, given_name, family_name, affiliation, city, country,
                        account_kind, compute_access, compute_access_requested_at, compute_purpose,
                        compute_terms_version, compute_terms_accepted_at, deleted_at)
     VALUES (?, ?, 'x', ?, 'member', 'web', ?, ?, 'Ada', 'Rivers', 'Swartz Center', 'San Diego', 'USA',
             'person', ?, ?, ?, ?, ?, ?)`,
    [
      `reads${n}`,
      `cmpreads-p${n}@nemar.test`,
      o.status ?? "verified",
      o.email_verified ?? 1,
      o.orcid_verified ?? 0,
      state,
      o.requested_at !== undefined
        ? o.requested_at
        : state === "none"
          ? null
          : "2026-11-01 00:00:00",
      state === "none"
        ? null
        : "Run ICA decompositions on public EEG datasets for a methods paper.",
      state === "none" ? null : COMPUTE_TERMS_VERSION,
      state === "none" ? null : "2026-11-01 00:00:00",
      o.deleted_at ?? null,
    ],
  );
  return (db.query("SELECT id FROM users ORDER BY id DESC LIMIT 1").get() as { id: number }).id;
}

interface Called {
  status: number;
  body: Record<string, any>;
  text: string;
}

async function get(who: ComputeWho | null, path: string, e: Bindings = env()): Promise<Called> {
  const headers: Record<string, string> = {};
  if (who) headers.Authorization = `Bearer ${COMPUTE_KEYS[who]}`;
  const res = await handle(
    new Request(`http://api.test/admin/compute/access${path}`, { headers }),
    e,
  );
  const text = await res.text();
  let body: Record<string, any> = {};
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, body, text };
}

async function decide(decision: string, id: number, body: unknown): Promise<Called> {
  const res = await withMailCapture(() =>
    handle(
      new Request(`http://api.test/admin/compute/access/${decision}/by-id/${id}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${COMPUTE_KEYS.admin}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      env(),
    ),
  );
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text), text };
}

/** Every id the listing pages through for a query, `limit` at a time, by whichever cursor it answers. */
async function pageThrough(query: string, limit: number): Promise<number[]> {
  const seen: number[] = [];
  let next = "";
  for (let i = 0; i < 100; i++) {
    const res = await get("admin", `?${query}${query ? "&" : ""}limit=${limit}${next}`);
    expect(res.status).toBe(200);
    computeAccessListResponseSchema.parse(res.body);
    seen.push(...res.body.accounts.map((a: { id: number }) => a.id));
    if (res.body.next_cursor) next = `&cursor=${encodeURIComponent(res.body.next_cursor)}`;
    else if (res.body.next_after) next = `&after=${res.body.next_after}`;
    else return seen;
  }
  throw new Error("the listing never reached its last page");
}

const ids_of = (res: Called): number[] => res.body.accounts.map((a: { id: number }) => a.id);
const rowOf = (res: Called, id: number) =>
  res.body.accounts.find((a: { id: number }) => a.id === id) as Record<string, any> | undefined;

beforeEach(async () => {
  db = freshDb();
  ids = await seedComputeUsers(db);
});

/** The new and changed reads, each with an account that exists to read. */
function newReads(id: number): string[] {
  return [
    "/count",
    "/count?state=requested",
    "?state=requested&order=requested",
    `/by-id/${id}`,
    "/by-id/987654",
  ];
}

describe("who may read", () => {
  test("no key and a member are refused exactly as the listing refuses them, and read nothing", async () => {
    const id = seedPerson();
    for (const who of [null, "member"] as const) {
      const listing = await get(who, "");
      expect(listing.status).toBe(who === null ? 401 : 403);
      for (const path of newReads(id)) {
        const res = await get(who, path);
        expect([who, path, res.status, res.body]).toEqual([
          who,
          path,
          listing.status,
          listing.body,
        ]);
        expect(res.text).not.toContain("cmpreads");
      }
    }
  });

  test("an administrator and an owner read", async () => {
    const id = seedPerson();
    for (const who of ["admin", "owner"] as const) {
      for (const path of newReads(id).slice(0, 4)) {
        expect([who, path, (await get(who, path)).status]).toEqual([who, path, 200]);
      }
    }
  });
});

describe("the count (#2085)", () => {
  test("equals the number of rows the listing pages through, for each state and for all", async () => {
    for (const state of ["requested", "requested", "active", "suspended", "denied", "revoked"]) {
      seedPerson({ compute_access: state });
    }
    seedPerson({ compute_access: "requested", requested_at: null });
    seedPerson({ compute_access: "none" });
    seedPerson({ compute_access: "requested", deleted_at: "2026-11-02 00:00:00" });
    seedPerson({ compute_access: "active", deleted_at: "2026-11-02 00:00:00" });
    // The catalog's sentinel owner is no account, whatever its column says.
    db.run("UPDATE users SET compute_access = 'requested' WHERE id = ?", [SYSTEM_USER_ID]);

    const all = await get("admin", "/count");
    expect(all.status).toBe(200);
    expect(computeAccessCountResponseSchema.parse(all.body)).toEqual({ state: null, count: 7 });
    expect((await pageThrough("", 2)).length).toBe(7);

    const expected: Record<string, number> = {
      requested: 3,
      active: 1,
      suspended: 1,
      denied: 1,
      revoked: 1,
    };
    for (const [state, count] of Object.entries(expected)) {
      const res = await get("admin", `/count?state=${state}`);
      expect([state, res.body]).toEqual([state, { state, count }]);
      expect([state, (await pageThrough(`state=${state}`, 2)).length]).toEqual([state, count]);
    }
    expect((await pageThrough("state=requested&order=requested", 2)).length).toBe(3);
  });

  test("refuses `none`, an unknown state and any other parameter", async () => {
    for (const q of ["?state=none", "?state=granted", "?limit=5", "?order=requested"]) {
      const res = await get("admin", `/count${q}`);
      expect([q, res.status, res.body.code]).toEqual([q, 400, "invalid_query"]);
    }
  });
});

describe("the request order (#2085)", () => {
  test("oldest request first, ties by id, across pages with no row lost or repeated", async () => {
    // Made in an order that is NOT the request order, with a tie and a request with no time.
    const late = seedPerson({ requested_at: "2026-11-20 09:00:00" });
    const tieB = seedPerson({ requested_at: "2026-11-10 09:00:00" });
    const early = seedPerson({ requested_at: "2026-11-05 09:00:00" });
    const tieA = seedPerson({ requested_at: "2026-11-10 09:00:00" });
    const noTime = seedPerson({ requested_at: null });
    seedPerson({ compute_access: "active", requested_at: "2026-10-01 00:00:00" });
    seedPerson({ requested_at: "2026-10-01 00:00:00", deleted_at: "2026-11-02 00:00:00" });
    const expected = [noTime, early, tieB, tieA, late];
    expect(tieB).toBeLessThan(tieA);

    const whole = await get("admin", "?state=requested&order=requested&limit=200");
    expect(ids_of(whole)).toEqual(expected);
    expect(whole.body.next_cursor).toBeNull();
    expect(whole.body).not.toHaveProperty("next_after");

    const first = await get("admin", "?state=requested&order=requested&limit=2");
    expect(ids_of(first)).toEqual([noTime, early]);
    expect(typeof first.body.next_cursor).toBe("string");
    // The tie is split across the page boundary: the cursor carries the id, not only the time.
    const second = await get(
      "admin",
      `?state=requested&order=requested&limit=2&cursor=${first.body.next_cursor}`,
    );
    expect(ids_of(second)).toEqual([tieB, tieA]);
    const third = await get(
      "admin",
      `?state=requested&order=requested&limit=2&cursor=${second.body.next_cursor}`,
    );
    expect(ids_of(third)).toEqual([late]);
    expect(third.body.next_cursor).toBeNull();
    const pagedOne = await pageThrough("state=requested&order=requested", 1);
    expect(pagedOne).toEqual(expected);

    // The default stays the id order and its cursor, unchanged for old clients.
    const byId = await get("admin", "?state=requested");
    expect(ids_of(byId)).toEqual([late, tieB, early, tieA, noTime]);
    expect(byId.body.next_after).toBeNull();
    expect(byId.body).not.toHaveProperty("next_cursor");
    expect(ids_of(await get("admin", "?state=requested&order=id"))).toEqual(ids_of(byId));
  });

  test("a wrong combination, or a cursor this Worker did not make, is a 400 that never echoes it", async () => {
    seedPerson();
    const forged = btoa("'; DROP TABLE users; --|1").replace(/=+$/, "");
    const cases = [
      "?order=requested",
      "?state=active&order=requested",
      "?state=requested&order=requested&after=3",
      "?state=requested&order=id&cursor=MjAyNi0xMS0wMSAwMDowMDowMHwx",
      "?state=requested&cursor=MjAyNi0xMS0wMSAwMDowMDowMHwx",
      "?state=requested&order=oldest",
      `?state=requested&order=requested&cursor=${forged}`,
      "?state=requested&order=requested&cursor=CURSOR-MARKER-not-base64!!",
      `?state=requested&order=requested&cursor=${"A".repeat(400)}`,
      // Decodes to `2026-11-01 00:00:00|0`: an id of zero is no account.
      "?state=requested&order=requested&cursor=MjAyNi0xMS0wMSAwMDowMDowMHww",
    ];
    for (const q of cases) {
      const res = await get("admin", q);
      expect([q, res.status, res.body.code]).toEqual([q, 400, "invalid_query"]);
      expect(res.text).not.toContain("CURSOR-MARKER");
      expect(res.text).not.toContain("MjAy");
      expect(res.text).not.toContain(forged);
    }
    // The same cursor, well formed, is accepted with the order it belongs to.
    const ok = await get(
      "admin",
      "?state=requested&order=requested&cursor=MjAyNi0xMS0wMSAwMDowMDowMHwx",
    );
    expect(ok.status).toBe(200);
  });
});

describe("the account's standing and newest decision on every row (#2086)", () => {
  test("the reason the decision route recorded is read back, the newest decision wins, and none is null", async () => {
    const decided = seedPerson();
    const untouched = seedPerson();
    const denied = await decide("deny", decided, { reason: RECORDED_REASON });
    expect(denied.status).toBe(200);
    // The decision's own answer already carries it.
    expect(denied.body.account.last_decision).toMatchObject({
      decision: "deny",
      by: ids.admin,
      reason: RECORDED_REASON,
    });

    const list = await get("admin", "");
    const row = rowOf(list, decided);
    expect(row?.last_decision).toEqual({
      decision: "deny",
      at: expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
      by: ids.admin,
      reason: RECORDED_REASON,
    });
    expect(rowOf(list, untouched)?.last_decision).toBeNull();
    computeAccessListResponseSchema.parse(list.body);
    expect(() =>
      computeAccessListResponseSchema.parse({
        accounts: [{ ...row, last_decision: { ...row?.last_decision, decision: "approve" } }],
      }),
    ).toThrow();
    expect((await get("admin", `/by-id/${decided}`)).body.account.last_decision).toEqual(
      row?.last_decision,
    );

    // A second decision, with no reason, is the newest; the older reason is not carried over.
    const granted = await decide("grant", decided, {});
    expect(granted.status).toBe(200);
    expect(granted.body.account.last_decision).toMatchObject({
      decision: "grant",
      by: ids.admin,
      reason: null,
    });
    const again = (await get("admin", `/by-id/${decided}`)).body.account.last_decision;
    expect(again).toMatchObject({ decision: "grant", by: ids.admin, reason: null });
    // An unrelated audit row for the same id is not a decision.
    db.run(
      "INSERT INTO audit_log (user_id, action, resource_type, resource_id, details) VALUES (?, 'user_role_changed', 'user', ?, ?)",
      [ids.owner, String(decided), JSON.stringify({ reason: "not a compute decision" })],
    );
    expect((await get("admin", `/by-id/${decided}`)).body.account.last_decision).toEqual(again);
  });

  test("a malformed audit detail reads as no reason, never a failed page", async () => {
    const id = seedPerson();
    db.run(
      "INSERT INTO audit_log (user_id, action, resource_type, resource_id, details) VALUES (?, 'compute_access_denied', 'user', ?, 'not json')",
      [ids.admin, String(id)],
    );
    const res = await get("admin", "");
    expect(res.status).toBe(200);
    expect(rowOf(res, id)?.last_decision).toMatchObject({
      decision: "deny",
      by: ids.admin,
      reason: null,
    });
  });

  test("status, the two flags and in_good_standing; a pending account reads false and the grant refuses it", async () => {
    const fit = seedPerson({ email_verified: 1, orcid_verified: 1, status: "approved" });
    const pending = seedPerson({ status: "pending", email_verified: 0 });
    const res = await get("admin", "");
    expect(rowOf(res, fit)).toMatchObject({
      status: "approved",
      email_verified: true,
      orcid_verified: true,
      in_good_standing: true,
    });
    expect(rowOf(res, pending)).toMatchObject({
      status: "pending",
      email_verified: false,
      orcid_verified: false,
      in_good_standing: false,
    });
    const grant = await decide("grant", pending, {});
    expect([grant.status, grant.body.code]).toEqual([409, "account_not_in_good_standing"]);
    expect((await get("admin", `/by-id/${pending}`)).body.account.in_good_standing).toBe(false);
    expect((await decide("grant", fit, {})).status).toBe(200);
  });
});

describe("the single-account read (#2088)", () => {
  test("answers the listing's row for an account the listing shows", async () => {
    const id = seedPerson({ compute_access: "suspended" });
    const res = await get("admin", `/by-id/${id}`);
    expect(res.status).toBe(200);
    computeAccessAccountResponseSchema.parse(res.body);
    expect(res.body.account).toEqual(rowOf(await get("admin", ""), id));
    expect(res.text).not.toContain("password");
  });

  test("a malformed id, the system account, no account, a deleted one and one at none are one 404", async () => {
    const deleted = seedPerson({ deleted_at: "2026-11-02 00:00:00" });
    const never = seedPerson({ compute_access: "none" });
    db.run("UPDATE users SET compute_access = 'requested' WHERE id = ?", [SYSTEM_USER_ID]);
    const answers: Called[] = [];
    for (const bad of [
      "abc",
      "0",
      "01",
      "1.5",
      "9999999999999999",
      String(SYSTEM_USER_ID),
      "987654",
      String(deleted),
      String(never),
    ]) {
      const res = await get("admin", `/by-id/${bad}`);
      expect([bad, res.status, res.body.code]).toEqual([bad, 404, "account_not_found"]);
      answers.push(res);
    }
    // The same body for each: the answer does not tell which it was.
    expect(new Set(answers.map((a) => a.text)).size).toBe(1);
  });
});

describe("a full page stays within D1's bound-parameter limit", () => {
  test("no statement of a 200-row page, its count or a single read binds more than 100 parameters", async () => {
    for (let i = 0; i < 201; i++) {
      seedPerson({
        requested_at: `2026-11-01 00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`,
      });
    }
    const binds: number[] = [];
    const sqls: string[] = [];
    const counting = {
      ...env(),
      DB: wrapD1(realD1(db), (sql, b) => {
        binds.push(b.length);
        sqls.push(sql);
      }),
    } as Bindings;
    const byRequest = await get("admin", "?state=requested&order=requested&limit=200", counting);
    expect(byRequest.body.accounts).toHaveLength(200);
    const byId = await get("admin", "?state=requested&limit=200", counting);
    expect(byId.body.accounts).toHaveLength(200);
    expect((await get("admin", "/count", counting)).body.count).toBe(201);
    expect((await get("admin", `/by-id/${ids_of(byId)[0]}`, counting)).status).toBe(200);
    // The page's own statements, not only the authentication's.
    expect(sqls.filter((s) => s.includes("last_decision")).length).toBe(3);
    expect(Math.max(...binds)).toBeLessThanOrEqual(MAX_BOUND_PARAMS);
    for (const sql of sqls) expect(sql).not.toMatch(/IN \(\?/);
  });
});

describe("the newest decision is read through an index, for the page's rows only", () => {
  // Migration 0174. Without `idx_audit_resource` the planner, given real statistics, scans the whole audit
  // log once per row (measured on a scratch database in #2663: about a second for a 200-row page).
  const plan = (sql: string, binds: unknown[]): string[] =>
    (
      db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(binds as never[])) as Array<{ detail: string }>
    ).map((r) => r.detail);

  test("every account read searches the audit log by resource, never scans it", () => {
    for (const [name, sql, binds] of [
      ["request order", ACCESS_LIST_BY_REQUEST_SQL, ["requested", "", 0, 201]],
      ["id order", ACCESS_LIST_SQL, [null, 0, 201]],
      ["single read", ACCESS_LISTED_BY_ID_SQL, [null, 5]],
    ] as const) {
      const steps = plan(sql, [...binds]);
      expect([name, steps.some((d) => d.includes("USING INDEX idx_audit_resource"))]).toEqual([
        name,
        true,
      ]);
      expect([name, steps.some((d) => /^SCAN a\b/.test(d))]).toEqual([name, false]);
    }
  });

  test("the request order picks its page before it reads any decision", () => {
    const steps = plan(ACCESS_LIST_BY_REQUEST_SQL, ["requested", "", 0, 201]);
    const page = steps.findIndex((d) => d.startsWith("CO-ROUTINE"));
    const decision = steps.findIndex((d) => d.startsWith("CORRELATED SCALAR SUBQUERY"));
    expect(page).toBe(0);
    expect(decision).toBeGreaterThan(page);
    // The subquery belongs to the outer read of the page, not to the scan that picks it.
    expect(steps.slice(page, decision).some((d) => d === "SCAN users")).toBe(true);
  });
});

describe("an OpenID Connect access token reads nothing here", () => {
  let h: OidcHarness;
  let token: string;
  let target: number;

  beforeAll(async () => {
    h = await startOidcHarness({ HOST_PREFIXED_SESSION_COOKIE: "1" });
    await rotateKeys(h);
    const client = await registerClient(h);
    // A token for an ADMINISTRATOR: the strongest account a token could speak for.
    const cookie = await sessionCookie(h, h.ids.admin);
    const code = await authorize(h, client, cookie, { scope: "openid profile" });
    const res = await redeem(h, client, code);
    expect(res.status).toBe(200);
    token = (res.json as { access_token: string }).access_token;
    h.db.run(
      "UPDATE users SET compute_access = 'requested', compute_access_requested_at = '2026-11-01 00:00:00' WHERE id = ?",
      [h.ids.member],
    );
    target = h.ids.member;
  }, 60_000);

  test("refused as the listing refuses it, on every new or changed read", async () => {
    const listing = await h.call("GET", "/admin/compute/access", { key: token });
    expect([listing.status, listing.json?.code]).toEqual([401, "oidc_token_not_accepted"]);
    for (const path of newReads(target)) {
      const res = await h.call("GET", `/admin/compute/access${path}`, { key: token });
      expect([path, res.status, res.json]).toEqual([path, listing.status, listing.json]);
    }
    // The same reads with the administrator's own key do answer, so the refusal is the token's.
    const ok = await h.call("GET", `/admin/compute/access/by-id/${target}`, {
      key: ADMIN_KEY,
    });
    expect(ok.status).toBe(200);
  });

  test("a docs session and a private session are refused as the listing refuses them", async () => {
    // The administrator's app session, then a docs session minted from it by the real grant and exchange.
    const app = await sessionCookie(h, h.ids.admin);
    const granted = await h.call("POST", "/auth/docs/grant", {
      headers: { Cookie: app, Origin: "https://app.nemar.org" },
    });
    expect(granted.status).toBe(200);
    const exchanged = await h.call("POST", "/auth/docs/exchange", {
      body: { code: (granted.json as { code: string }).code },
    });
    expect(exchanged.status).toBe(200);
    const docs = (exchanged.json as { session: string }).session;
    // A private session: a live session row of scope `private` (its mint is an RPC method, so the row is
    // seeded as that mint writes it, from a session issued by the real service).
    const priv = await sessionCookie(h, h.ids.admin);
    const privRaw = priv.slice(priv.indexOf("=") + 1);
    const changed = h.db
      .query("UPDATE web_sessions SET scope = 'private' WHERE cookie_id_hash = ?")
      .run(await hashCookieId(privRaw));
    expect(changed.changes).toBe(1);

    // The app session itself reads, so a refusal below is the session's scope and nothing else.
    const control = await h.call("GET", `/admin/compute/access/by-id/${target}`, {
      headers: { Cookie: app },
    });
    expect(control.status).toBe(200);

    for (const [kind, cookie] of [
      ["docs", `__Host-nemar_session=${docs}`],
      ["private", priv],
    ] as const) {
      const listing = await h.call("GET", "/admin/compute/access", { headers: { Cookie: cookie } });
      expect([kind, listing.status]).toEqual([kind, 401]);
      for (const path of newReads(target)) {
        const res = await h.call("GET", `/admin/compute/access${path}`, {
          headers: { Cookie: cookie },
        });
        expect([kind, path, res.status, res.json]).toEqual([
          kind,
          path,
          listing.status,
          listing.json,
        ]);
        expect(res.text).not.toContain("oidcmember");
      }
    }
  });
});
