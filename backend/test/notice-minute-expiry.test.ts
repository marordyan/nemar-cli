/**
 * `nemar admin notices create --expires 2026-12-20T10:00Z` still creates the notice after the move
 * to zod 4 (issue #1316).
 *
 * zod 4's `.datetime()` requires the seconds, where zod 3's took them as optional; the route reads
 * `expires_at` with `isoDateTime({ offset: true })` (shared/contract/iso-datetime.ts), which keeps
 * zod 3's forms. This drives the command-line client's own `createNotice` call through a loopback
 * stand-in into the Worker entry, with the real admin router, auth and a migrated bun:sqlite D1
 * behind realD1. No mocks.
 *
 * CI TIER: unit-pure. A D1 in memory and one loopback stand-in; no process is spawned.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_URL_OVERRIDE_ENV } from "../../src/lib/api/client";
import { createNotice } from "../../src/lib/api/notices";
import { __resetStoreCacheForTesting, setConfig } from "../../src/lib/config";
import worker from "../src/index";
import { hashApiKey } from "../src/services/token";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

const ADMIN_KEY = "minute-expiry-admin-key-0123456789abcdef01234567";

const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    p.catch(() => {});
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

describe("a notice created with a minute-precision expiry", () => {
  let db: Database | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let previousApiUrl: string | undefined;
  let previousConfigDir: string | undefined;
  // A configuration of its own, so no key of the person running the test is read or sent.
  const configDir = mkdtempSync(join(tmpdir(), "notice-minute-expiry-"));

  beforeAll(async () => {
    const opened = freshDb();
    db = opened;
    opened
      .query(
        `INSERT INTO users (username, email, password_hash, status, role, email_verified, service_access)
         VALUES ('minuteadmin', 'minuteadmin@example.org', 'x', 'approved', 'admin', 1, 1)`,
      )
      .run();
    const { id } = opened.query("SELECT id FROM users WHERE username = 'minuteadmin'").get() as {
      id: number;
    };
    opened
      .query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)")
      .run(id, await hashApiKey(ADMIN_KEY), ADMIN_KEY.slice(0, 8));

    previousApiUrl = process.env[API_URL_OVERRIDE_ENV];
    previousConfigDir = process.env.NEMAR_CONFIG_DIR;
    process.env.NEMAR_CONFIG_DIR = configDir;
    __resetStoreCacheForTesting();
    setConfig("apiKey", ADMIN_KEY);
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const url = new URL(req.url);
        return worker.fetch(
          new Request(`https://api.nemar.org${url.pathname}${url.search}`, req),
          // `development` takes the documented rate-limit bypass: `caches.default` does not exist here.
          { DB: realD1(opened), ENVIRONMENT: "development" } as unknown as Bindings,
          ctx,
        );
      },
    });
    process.env[API_URL_OVERRIDE_ENV] = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server?.stop(true);
    db?.close();
    if (previousApiUrl === undefined) Reflect.deleteProperty(process.env, API_URL_OVERRIDE_ENV);
    else process.env[API_URL_OVERRIDE_ENV] = previousApiUrl;
    if (previousConfigDir === undefined) Reflect.deleteProperty(process.env, "NEMAR_CONFIG_DIR");
    else process.env.NEMAR_CONFIG_DIR = previousConfigDir;
    __resetStoreCacheForTesting();
    rmSync(configDir, { recursive: true, force: true });
  });

  // MUTATION: the route's expires_at back to zod's .datetime({ offset: true }).
  test("is stored, the minute read as UTC", async () => {
    const notice = await createNotice({
      message: "Maintenance window.",
      expires_at: "2026-12-20T10:00Z",
    });
    expect(notice.message).toBe("Maintenance window.");
    const row = db?.query("SELECT expires_at FROM notices").get() as { expires_at: string };
    expect(row.expires_at).toBe("2026-12-20 10:00:00");
  });
});
