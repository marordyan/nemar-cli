// CI TIER: unit-pure. In-process routes and RPC on local Miniflare D1.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Hono } from "hono";
import { authDeviceRoutes } from "../src/routes/auth-device";
import { authDocsRoutes } from "../src/routes/auth-docs";
import { exchangePrivateGrant } from "../src/rpc/private-session";
import { hashGrantCode } from "../src/services/docs-auth";
import { SESSION_IP_INFO, keyedPseudonym, logPseudonym } from "../src/services/log-pseudonym";
import { hashApiKey } from "../src/services/token";
import { hashCookieId, hashIp, issueSession } from "../src/services/web-session";
import type { Bindings, Variables } from "../src/types/bindings";
import {
  MIGRATIONS_DIR,
  type MiniflareD1,
  d1PoolForFile,
  migrationCall,
  migrationFiles,
} from "./helpers/miniflare-d1";

const SECRET = "s3cret";
const ADDRESS = "192.0.2.1";
const ORIGIN = "http://localhost";
const ADDRESS_HEADERS = { "CF-Connecting-IP": ADDRESS };
const pool = d1PoolForFile(4);

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
app.route("/auth", authDocsRoutes);
app.route("/auth", authDeviceRoutes);

function bindings(db: MiniflareD1, secret: string | undefined): Bindings {
  return {
    DB: db,
    APP_BASE_URL: ORIGIN,
    ENVIRONMENT: "test",
    ...(secret === undefined ? {} : { ENCRYPTION_KEY: secret }),
  } as unknown as Bindings;
}

async function seedAdmin(db: MiniflareD1): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO users (username, email, password_hash, status, role, signup_source,
                         email_verified, account_kind)
       VALUES ('test-admin', 'test-admin@example.test', 'x', 'approved', 'admin', 'web', 1, 'person')`,
    )
    .run();
  return result.meta.last_row_id;
}

async function expectSession(
  db: MiniflareD1,
  cookie: string,
  scope: string,
  expected: string | null,
): Promise<void> {
  const row = await db
    .prepare("SELECT scope, ip_hash FROM web_sessions WHERE cookie_id_hash = ?")
    .bind(await hashCookieId(cookie))
    .first<{ scope: string; ip_hash: string | null }>();
  expect(row).toEqual({ scope, ip_hash: expected });
}

describe("stored address hashes", () => {
  test("use a dedicated HKDF label and need both an address and a secret", async () => {
    const stored = await hashIp(SECRET, ADDRESS);
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(stored).toBe("611c35f7f9bc969c6501a342497ac78bb0e3896296b85c5bc4253c08f918f1c3");
    expect(SESSION_IP_INFO).toBe("nemar/session-ip/v1");
    expect(stored).toBe(await keyedPseudonym(SECRET, SESSION_IP_INFO, ADDRESS));
    expect(stored).not.toBe(createHash("sha256").update(ADDRESS).digest("hex"));
    expect(stored).not.toBe(await logPseudonym(SECRET, ADDRESS));
    expect(await hashIp(undefined, ADDRESS)).toBeNull();
    expect(await hashIp(SECRET, null)).toBeNull();
  });

  test("preserve the log pseudonym vector from the unchanged epic head", async () => {
    expect(await logPseudonym(SECRET, ADDRESS)).toBe(
      "f4aece9b4e61f517ce9f400d0d2b7d4dde8a56879f8fb4b4ae2c9f88f03a7b68",
    );
  });

  test.each([
    ["keyed hashes", SECRET],
    ["NULLs without the secret", undefined],
  ] as const)("writes %s in app, docs, private and device audit rows", async (_label, secret) => {
    const db = await pool.next();
    const env = bindings(db, secret);
    const userId = await seedAdmin(db);
    const expected = secret === undefined ? null : await hashIp(secret, ADDRESS);

    const { cookieIdRaw } = await issueSession(env, userId, false, "test-agent", ADDRESS);
    await expectSession(db, cookieIdRaw, "app", expected);

    const grant = await app.request(
      "/auth/docs/grant",
      { method: "POST", headers: { Cookie: `nemar_session=${cookieIdRaw}`, Origin: ORIGIN } },
      env,
    );
    expect(grant.status).toBe(200);
    const { code } = (await grant.json()) as { code: string };
    const exchange = await app.request(
      "/auth/docs/exchange",
      {
        method: "POST",
        headers: { ...ADDRESS_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      },
      env,
    );
    expect(exchange.status).toBe(200);
    await expectSession(
      db,
      ((await exchange.json()) as { session: string }).session,
      "docs",
      expected,
    );

    const apiKey = "nm_session-ip-test-0123456789abcdef0123456789";
    await db
      .prepare("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)")
      .bind(userId, await hashApiKey(apiKey), apiKey.slice(0, 8))
      .run();
    const cli = await app.request(
      "/auth/docs/cli-session",
      { method: "POST", headers: { ...ADDRESS_HEADERS, Authorization: `Bearer ${apiKey}` } },
      env,
    );
    expect(cli.status).toBe(200);
    await expectSession(db, ((await cli.json()) as { session: string }).session, "docs", expected);

    const privateCode = "one-time-private-grant";
    const state = "a".repeat(43);
    await db
      .prepare(
        `INSERT INTO private_grants (code_hash, state_hash, user_id, expires_at)
         VALUES (?, ?, ?, datetime('now', '+60 seconds'))`,
      )
      .bind(await hashGrantCode(privateCode), await hashGrantCode(state), userId)
      .run();
    const privateSession = await exchangePrivateGrant(env, {
      code: privateCode,
      state,
      clientIp: ADDRESS,
    });
    if (!privateSession.ok) throw new Error(`Private exchange refused: ${privateSession.error}`);
    await expectSession(db, privateSession.session, "private", expected);

    const device = await app.request(
      "/auth/device/start",
      {
        method: "POST",
        headers: { ...ADDRESS_HEADERS, "X-CLI-Version": "0.10.78" },
        body: JSON.stringify({ machine_name: "test-device" }),
      },
      env,
    );
    expect(device.status).toBe(200);
    const audit = await db
      .prepare("SELECT details FROM audit_log WHERE action = 'device_auth_started'")
      .first<{ details: string }>();
    expect(JSON.parse(audit?.details ?? "{}")).toEqual({
      machine_name: "test-device",
      cli_version: "0.10.78",
      ip_hash: expected,
    });
  });
});

async function clearOldHashes(db: MiniflareD1) {
  const migration = migrationFiles().find((file) => file.endsWith("_clear_unkeyed_ip_hashes.sql"));
  if (!migration) throw new Error("Address hash migration is missing");
  const sql = await Bun.file(join(MIGRATIONS_DIR, migration)).text();
  return db.prepare(migrationCall(sql)).run();
}

describe("the address hash migration", () => {
  test("clears only the session and device audit hashes and is idempotent", async () => {
    const db = await pool.next();
    const user = await seedAdmin(db);
    const plain = createHash("sha256").update(ADDRESS).digest("hex");
    const details = JSON.stringify({
      ip_hash: plain,
      machine_name: "laptop",
      cli_version: "0.10.78",
    });
    const nullDetails = '{"ip_hash": null, "machine_name": "x"}';
    await db
      .prepare(
        `INSERT INTO web_sessions (user_id, cookie_id_hash, remember, expires_at, user_agent, ip_hash)
         VALUES (?, 'cookie-hash', 1, '2027-01-01 00:00:00', 'test-agent', ?),
                (?, 'null-ip-hash', 0, '2027-01-01 00:00:00', 'test-agent', NULL)`,
      )
      .bind(user, plain, user)
      .run();
    await db
      .prepare(
        `INSERT INTO audit_log (action, details)
         VALUES ('device_auth_started', ?), ('another_action', ?),
                ('device_auth_started', '{"machine_name":"no address"}'),
                ('device_auth_started', ?)`,
      )
      .bind(details, details, nullDetails)
      .run();

    const sessions = async () =>
      (await db.prepare("SELECT * FROM web_sessions ORDER BY id").all<{ ip_hash: string | null }>())
        .results;
    const [before, alreadyNull] = await sessions();
    expect(before.ip_hash).toBe(plain);
    expect(alreadyNull.ip_hash).toBeNull();
    expect((await clearOldHashes(db)).meta.changes).toBe(2);
    expect(await sessions()).toEqual([{ ...before, ip_hash: null }, alreadyNull]);
    const { results } = await db
      .prepare(
        "SELECT details, json_type(details, '$.ip_hash') AS hash_type FROM audit_log ORDER BY id",
      )
      .all<{ details: string; hash_type: string | null }>();
    expect(results.map((row) => row.hash_type)).toEqual(["null", "text", null, "null"]);
    expect(JSON.parse(results[0].details)).toEqual({
      ip_hash: null,
      machine_name: "laptop",
      cli_version: "0.10.78",
    });
    expect(results[1].details).toBe(details);
    expect(results[2].details).toBe('{"machine_name":"no address"}');
    expect(results[3].details).toBe(nullDetails);
    expect((await clearOldHashes(db)).meta.changes).toBe(0);
  });

  test("leaves malformed audit details untouched without failing", async () => {
    const db = await pool.next();
    await db
      .prepare("INSERT INTO audit_log (action, details) VALUES ('device_auth_started', 'not JSON')")
      .run();
    expect((await clearOldHashes(db)).meta.changes).toBe(0);
    expect(await db.prepare("SELECT details FROM audit_log").first<{ details: string }>()).toEqual({
      details: "not JSON",
    });
  });
});
