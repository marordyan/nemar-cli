/**
 * Finalize's data check through the import-state callback (ADR 0156).
 *
 * The CLI builds the body (`dataVerifiedPayload`, the function finalize posts); the Worker's route
 * runs for real over bun:sqlite with every migration applied. The order of the release matters:
 * the onboard workflow's org copy and the CLI ship before the Worker that reads the fields, so the
 * body must pass the validator as `dev` had it (a frozen copy), which ignores fields it does not
 * know, and the route as it was must have left the row as the ordinary `finalizing` post would.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { Miniflare } from "miniflare";
import { dataVerifiedPayload } from "../../src/lib/import-openneuro";
import { keySetDigest } from "../../src/lib/key-set-digest";
import { assertLoopbackApi } from "../../test/helpers/loopback-api";
import { adminRoutes } from "../src/routes/admin";
import { validateImportStateBody } from "../src/routes/callbacks/import-state";
import webhooks from "../src/routes/webhooks";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { validateImportStateBodyAtDev } from "./fixtures/import-state-dev/validator";
import { freshDb, freshDbWithForeignKeys, realD1 } from "./helpers/d1";
import { keepMiniflareForFile, selectOne, startMiniflare } from "./helpers/miniflare-lifecycle";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const body = () => dataVerifiedPayload("ds000123", "on000123", { commit: COMMIT, keys: 184 });

describe("the unchecked attestation on workerd D1", () => {
  const adminKey = "unchecked-test-admin-key-0123456789abcdef";
  const token = "test-attestation-token";
  const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/webhooks", webhooks);
  app.route("/admin", adminRoutes);

  const kept = keepMiniflareForFile({
    start: () =>
      startMiniflare(
        () =>
          new Miniflare({
            modules: true,
            script: "export default { fetch() { return new Response(null, { status: 204 }); } };",
            compatibilityDate: "2024-12-01",
            d1Databases: ["DB"],
          }),
        async (mf) => {
          const db = await mf.getD1Database("DB");
          // Install the finalized SQLite fixture schema without replaying migrations against D1.
          using schema = freshDbWithForeignKeys();
          const tables = schema
            .query<{ sql: string }, []>(
              `SELECT sql FROM sqlite_schema WHERE type = 'table'
               AND name IN ('users', 'tokens', 'datasets', 'import_jobs', 'audit_log') ORDER BY rowid`,
            )
            .all();
          await db.batch([
            ...tables.map(({ sql }) => db.prepare(sql)),
            db.prepare(
              "INSERT INTO users (id, username, email, password_hash, role, status, email_verified) VALUES (1, 'attestationadmin', 'admin@example.test', 'x', 'admin', 'approved', 1)",
            ),
            db
              .prepare(
                "INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (1, ?, ?)",
              )
              .bind(await hashApiKey(adminKey), adminKey.slice(0, 8)),
          ]);
          const env = {
            DB: db as unknown as Bindings["DB"],
            NEMAR_WEBHOOK_TOKEN: token,
            ENVIRONMENT: "test",
          } as Bindings;
          return { db, env };
        },
      ),
    probe: async ({ mf }) => selectOne(await mf.getD1Database("DB")),
  });

  const request = (path: string, method = "GET") =>
    app.request(
      path,
      { method, headers: { Authorization: `Bearer ${adminKey}` } },
      kept.current.env,
    );

  const statusText = async (...args: string[]) => {
    const { env } = kept.current;
    const home = mkdtempSync(join(tmpdir(), "nemar-import-status-"));
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req, env) });
    try {
      const apiUrl = `http://127.0.0.1:${server.port}`;
      writeFileSync(
        join(home, "config.json"),
        JSON.stringify({
          activeAccount: "attestation-test",
          accounts: { "attestation-test": { apiKey: adminKey, apiUrl } },
        }),
      );
      const cli = join(import.meta.dir, "../../src/index.ts");
      const childEnv = {
        HOME: home,
        TMPDIR: home,
        NEMAR_CONFIG_DIR: home,
        NEMAR_NO_UPDATE_CHECK: "1",
        PATH: process.env.PATH ?? "",
      };
      assertLoopbackApi(childEnv, "admin import status test");
      const child = Bun.spawn(
        [process.execPath, "--no-env-file", cli, "admin", "import", "status", ...args],
        {
          env: childEnv,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(code, err).toBe(0);
      return out;
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  };

  test("the unchecked attestation is private, moves no status and clears on re-dispatch", async () => {
    const { db, env } = kept.current;
    await db
      .prepare(
        "INSERT INTO import_jobs (dataset_id, source, source_id, stage, status, last_error, attempt_started_at) VALUES ('on000123', 'openneuro', 'ds000123', 'prepare', 'preparing', 'previous error', '2026-01-01 00:00:00')",
      )
      .run();
    const post = (dataset_id = "on000123", attestation: Record<string, unknown> = {}) =>
      app.request(
        "/webhooks/import-state",
        {
          method: "POST",
          headers: { "X-Webhook-Token": token, "Content-Type": "application/json" },
          body: JSON.stringify({
            dataset_id,
            source: "openneuro",
            source_id: "ds000123",
            stage: "prepare",
            status: "preparing",
            scrub_unchecked: recordings,
            scrub_unchecked_total: 201,
            ...attestation,
          }),
        },
        env,
      );
    const recordings = [
      {
        path: "sub-01/meg/sub-01_task-test_meg.fif",
        key: "WORM-s5-m17--recording.fif",
        word: "fif-corrupt",
      },
    ];
    const report = async () => {
      const response = await request("/admin/imports?dataset=on000123");
      expect(response.status).toBe(200);
      return (await response.json()).imports[0];
    };

    expect((await app.request("/admin/imports?dataset=on000123", {}, env)).status).toBe(401);
    expect((await post("on000124")).status).toBe(409);
    expect(await (await post()).json()).toEqual({ scrub_unchecked_recorded: true });
    expect(await report()).toMatchObject({
      stage: "prepare",
      status: "preparing",
      last_error: "previous error",
      attempt_started_at: "2026-01-01 00:00:00",
      scrub_unchecked: recordings,
      scrub_unchecked_total: 201,
      scrub_unchecked_keys: null,
      scrub_unchecked_digest: null,
    });

    const wholeList = [
      ...recordings,
      {
        path: "sub-02/meg/sub-02_task-test_meg.fif",
        key: "WORM-s6-m18--recording.fif",
        word: "fif-corrupt",
      },
    ];
    const whole = {
      scrub_unchecked: wholeList,
      scrub_unchecked_total: 2,
      scrub_unchecked_keys: 2,
      scrub_unchecked_digest: keySetDigest(wholeList.map(({ key }) => key)),
    };
    const wrongDigest = await post("on000123", {
      ...whole,
      scrub_unchecked_digest: keySetDigest(["WORM--other.fif", "WORM--another.fif"]),
    });
    expect(wrongDigest.status).toBe(400);
    expect(await wrongDigest.json()).toEqual({
      error: "scrub_unchecked_digest does not match the listed keys",
    });
    expect((await post("on000123", { ...whole, scrub_unchecked_keys: 1 })).status).toBe(400);
    expect(await report()).toMatchObject({
      scrub_unchecked: recordings,
      scrub_unchecked_total: 201,
      scrub_unchecked_keys: null,
      scrub_unchecked_digest: null,
    });
    expect(await (await post("on000123", whole)).json()).toEqual({
      scrub_unchecked_recorded: true,
    });
    expect(await report()).toMatchObject(whole);

    const status = () => statusText("on000123");
    const out = await status();
    expect(out).toContain("unchecked recordings (2 of 2):");
    expect(out).toContain(`${recordings[0].path}  ${recordings[0].key}  fif-corrupt`);
    expect(out).toContain("attested key set: 2 key(s)");
    expect(out).not.toContain(whole.scrub_unchecked_digest);

    await db
      .prepare(
        "UPDATE import_jobs SET scrub_unchecked_digest = 'invalid' WHERE dataset_id = 'on000123'",
      )
      .run();
    const malformed = await status();
    expect(malformed).toContain("import attestation malformed: invalid key digest");
    expect(malformed).not.toContain("attested key set: 2 key(s)");

    await db
      .prepare(
        "UPDATE import_jobs SET status = 'complete', scrub_unchecked_keys = NULL, scrub_unchecked_digest = NULL WHERE dataset_id = 'on000123'",
      )
      .run();
    expect(await status()).toContain("attested key set: 2 key(s)");
    await db
      .prepare(
        "UPDATE import_jobs SET status = 'preparing', scrub_unchecked_total = 201 WHERE dataset_id = 'on000123'",
      )
      .run();
    expect(await status()).toContain(
      "no attested key set: the server will not acknowledge this mirror by itself",
    );
    expect(await (await post("on000123", whole)).json()).toEqual({
      scrub_unchecked_recorded: true,
    });

    for (const status of ["complete", "quarantined"]) {
      await db
        .prepare("UPDATE import_jobs SET status = ? WHERE dataset_id = 'on000123'")
        .bind(status)
        .run();
      expect((await post()).status, status).toBe(409);
    }
    await db
      .prepare(
        "UPDATE import_jobs SET status = 'failed', completed_at = datetime(attempt_started_at, '+1 hour') WHERE dataset_id = 'on000123'",
      )
      .run();
    expect((await post()).status, "failed attempt completed after its start").toBe(409);
    expect((await request("/admin/imports/on000123/retry", "POST")).status).toBe(200);
    expect(await report()).toMatchObject({
      status: "preparing",
      scrub_unchecked: null,
      scrub_unchecked_total: null,
      scrub_unchecked_keys: null,
      scrub_unchecked_digest: null,
    });
  }, 30_000);

  test("a corrupt unchecked attestation leaves import status available", async () => {
    const { db } = kept.current;
    await db
      .prepare(
        `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status, scrub_unchecked, scrub_unchecked_total)
         VALUES ('on000125', 'openneuro', 'ds000125', 'finalize', 'complete', '{', 1),
                ('on000126', 'openneuro', 'ds000126', 'finalize', 'complete', NULL, NULL)`,
      )
      .run();

    const response = await request("/admin/imports");
    expect(response.status).toBe(200);
    expect((await response.json()).imports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ dataset_id: "on000125", scrub_unchecked: "{" }),
        expect.objectContaining({ dataset_id: "on000126", scrub_unchecked: null }),
      ]),
    );
    const out = await statusText();
    expect(out).toContain("import attestation malformed: invalid unchecked recording JSON");
    expect(out).toContain("on000126");
  }, 30_000);
});

describe("the data check's payload", () => {
  test("passes the import-state validator as dev had it: the new fields are ignored, not refused", () => {
    expect(validateImportStateBodyAtDev(body())).toBeNull();
    // The control: the frozen validator does refuse a body that is wrong in a field it knows.
    expect(validateImportStateBodyAtDev({ ...body(), status: "verified" })).not.toBeNull();
  });

  test("passes the current validator, which checks the two fields", () => {
    expect(validateImportStateBody(body())).toBeNull();
    const { data_verified_keys: _keys, ...commitOnly } = body();
    expect(validateImportStateBody(commitOnly)).toBe(
      "data_verified_commit and data_verified_keys are sent together",
    );
    expect(validateImportStateBody({ ...body(), data_verified_commit: "abc" })).toContain(
      "full commit id",
    );
    expect(validateImportStateBody({ ...body(), data_verified_keys: -1 })).toContain(
      "non-negative integer",
    );
  });
});

describe("the import-state route", () => {
  const TOKEN = "import-state-token";
  const post = async (db: ReturnType<typeof freshDb>, b: unknown) => {
    const app = new Hono();
    app.route("/webhooks", webhooks);
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => pending.push(p),
      passThroughOnException() {},
    };
    const res = await app.request(
      "/webhooks/import-state",
      {
        method: "POST",
        headers: { "X-Webhook-Token": TOKEN, "Content-Type": "application/json" },
        body: JSON.stringify(b),
      },
      { DB: realD1(db), NEMAR_WEBHOOK_TOKEN: TOKEN, ENVIRONMENT: "test" } as never,
      ctx as never,
    );
    await Promise.allSettled(pending);
    return res;
  };
  const row = (db: ReturnType<typeof freshDb>) =>
    db
      .query(
        "SELECT status, attempt_started_at, data_verified_at, data_verified_commit, data_verified_keys FROM import_jobs WHERE dataset_id = 'on000123'",
      )
      .get() as Record<string, unknown>;

  test("a preparing post stamps the attempt and clears the previous attempt's check", async () => {
    const db = freshDb();
    db.run(
      `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status, data_verified_at,
                                data_verified_commit, data_verified_keys)
       VALUES ('on000123', 'openneuro', 'ds000123', 'finalize', 'complete', '2026-01-01', ?, 9)`,
      [COMMIT],
    );
    // Even a preparing post that carries a check records none: the attempt has copied nothing.
    const res = await post(db, { ...body(), status: "preparing", stage: "prepare" });
    expect(res.status).toBe(200);
    const r = row(db);
    expect(r.status).toBe("preparing");
    expect(typeof r.attempt_started_at).toBe("string");
    expect(r.data_verified_at).toBeNull();
    expect(r.data_verified_commit).toBeNull();
    expect(r.data_verified_keys).toBeNull();
  });

  test("finalize's post records the check and moves nothing else", async () => {
    const db = freshDb();
    await post(db, { ...body(), status: "preparing", stage: "prepare" });
    db.run("UPDATE import_jobs SET status = 'finalizing', stage = 'finalize'");
    const res = await post(db, body());
    expect(res.status).toBe(200);
    const r = row(db);
    expect(r.status).toBe("finalizing");
    expect(r.data_verified_commit).toBe(COMMIT);
    expect(r.data_verified_keys).toBe(184);
    expect(typeof r.data_verified_at).toBe("string");
  });

  test("a check posted after the job completed is still recorded; a rolled-back job's is not", async () => {
    const db = freshDb();
    db.run(
      "INSERT INTO import_jobs (dataset_id, source, source_id, stage, status) VALUES ('on000123', 'openneuro', 'ds000123', 'finalize', 'complete')",
    );
    expect((await post(db, body())).status).toBe(200);
    expect(row(db).status).toBe("complete");
    expect(row(db).data_verified_commit).toBe(COMMIT);
    db.run(
      "UPDATE import_jobs SET status = 'rolled_back', data_verified_commit = NULL, data_verified_keys = NULL",
    );
    expect((await post(db, body())).status).toBe(200);
    expect(row(db).data_verified_commit).toBeNull();
  });
});
