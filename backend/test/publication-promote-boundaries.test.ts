/**
 * An approval that was under way before `s3_promote` existed finishes as it did before (ADR 0194, #3322).
 *
 * A request keeps the steps it has done by name, so one that started under the earlier Worker lacks the
 * new step. For a dataset at its public root that changes nothing: this drives `/approve` once for a
 * request stopped after each of the 17 earlier steps and compares the answer, the request's row and
 * every S3 request with what the Worker before the step gave. The new step's own name is all that may
 * differ, in the two places it may appear. The record is in
 * `fixtures/approve-before-promotion.json`, made at 3ef0c592e by this file with
 * `RECORD_APPROVE_BOUNDARIES=1`. It is a record of a Worker that is gone: do not record it again.
 *
 * CI TIER: unit-pure. Offline: GitHub and S3 are local servers, and any other host answers 503 here.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "bun";
import { Hono } from "hono";
import { adminRoutes } from "../src/routes/admin";
import { buildPublicAccessPolicy } from "../src/services/bucket-policy";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { mainRefAnswer, markDatasetScreensClean } from "./helpers/identifier-screen";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const ADMIN_KEY = "boundary-admin-key-0123456789abcdef0123456789abcdef";
const ID = "nm098765";
const BUCKET = "standin-bucket";
const FIXTURE = join(import.meta.dir, "fixtures", "approve-before-promotion.json");
const RECORD = process.env.RECORD_APPROVE_BOUNDARIES === "1";

/** The steps of the Worker the record was made with, written out: the list now has one more. */
const EARLIER_STEPS = [
  "ci_check",
  "enrichment_check",
  "s3_public_read",
  "repo_public",
  "tag_protect",
  "doi_create",
  "update_metadata",
  "update_readme",
  "add_license",
  "create_tag",
  "create_release",
  "upload_to_zenodo",
  "publish_doi",
  "version_doi",
  "s3_lock",
  "sync_nemar",
  "notify_user",
] as const;

interface Outcome {
  status: number;
  body: Record<string, unknown>;
  row: Record<string, unknown>;
  s3: string[];
  visibility: string;
}

let db: Database;
let s3: S3ManifestStandin;
let github: Server;
const realFetch = globalThis.fetch;

beforeEach(async () => {
  db = freshDb();
  s3 = startS3ManifestStandin();
  s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, [ID, "nm000111"]));
  github = Bun.serve({
    port: 0,
    // 400: an answer nothing retries, so a step that asks GitHub stops at once.
    fetch: (req) => mainRefAnswer(req) ?? Response.json({ message: "stand-in" }, { status: 400 }),
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL =
    `http://127.0.0.1:${github.port}`;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1") return realFetch(input, init);
    return new Response("stand-in", { status: 503 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  github.stop(true);
  s3.stop();
  db.close(false);
});

async function runFrom(done: readonly string[]): Promise<Outcome> {
  const { id } = db
    .query<{ id: number }, []>(
      `INSERT INTO users (username, email, password_hash, status, role, email_verified, given_name, family_name)
       VALUES ('boundary', 'boundary@example.org', 'x', 'approved', 'admin', 1, 'Bound', 'Ary') RETURNING id`,
    )
    .get() as { id: number };
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    id,
    await hashApiKey(ADMIN_KEY),
    ADMIN_KEY.slice(0, 8),
  );
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, visibility)
     VALUES (?, 'Boundary', ?, ?, ?)`,
  ).run(ID, id, `nemarDatasets/${ID}`, done.includes("repo_public") ? "public" : "private");
  db.query(
    `INSERT INTO publication_requests (dataset_id, status, requested_by, requested_at, steps_completed)
     VALUES (?, 'approving', ?, datetime('now'), ?)`,
  ).run(ID, id, JSON.stringify(done));
  markDatasetScreensClean(db, ID);

  const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/admin", adminRoutes);
  const background: Promise<unknown>[] = [];
  const env = {
    DB: realD1(db),
    ENVIRONMENT: "test",
    S3_BUCKET: BUCKET,
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "ASIASTANDINONLY00000",
    AWS_SECRET_ACCESS_KEY: "standin-secret-never-real",
    S3_ENDPOINT_URL: s3.url,
    GITHUB_ADMIN_PAT: "standin",
  } as Bindings;
  const response = await app.request(
    `/admin/publish/${ID}/approve`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ resume: true, skip_ci_check: true }),
    },
    env,
    {
      waitUntil: (p: Promise<unknown>) => background.push(p.catch(() => {})),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext,
  );
  const body = (await response.json()) as Record<string, unknown>;
  await Promise.all(background);
  for (const result of (body.step_results as Array<Record<string, unknown>>) ?? []) {
    result.duration_ms = 0;
  }
  return {
    status: response.status,
    // Ports differ between runs.
    body: JSON.parse(JSON.stringify(body).replace(/127\.0\.0\.1:\d+/g, "stand-in")),
    row: db
      .query<Record<string, unknown>, [string]>(
        "SELECT status, current_step, last_error, steps_completed FROM publication_requests WHERE dataset_id = ?",
      )
      .get(ID) as Record<string, unknown>,
    s3: s3.log.map((r) => `${r.method} ${r.path} ${r.status}`),
    visibility: (
      db
        .query<{ visibility: string }, [string]>(
          "SELECT visibility FROM datasets WHERE dataset_id = ?",
        )
        .get(ID) as { visibility: string }
    ).visibility,
  };
}

const recorded: Record<string, Outcome> = existsSync(FIXTURE)
  ? JSON.parse(readFileSync(FIXTURE, "utf8"))
  : {};

/** The outcome without the step, and where it was named. */
function withoutPromotion(outcome: Outcome): { outcome: Outcome; named: string[] } {
  const named: string[] = [];
  const drop = (where: string, steps: unknown) =>
    (steps as string[]).filter((step) => {
      if (step === "s3_promote") named.push(where);
      return step !== "s3_promote";
    });
  const body = { ...outcome.body };
  if (Array.isArray(body.steps_completed)) {
    body.steps_completed = drop("answer's steps", body.steps_completed);
  }
  if (Array.isArray(body.step_results)) {
    body.step_results = (body.step_results as Array<{ step: string; status: string }>).filter(
      (result) => {
        if (result.step === "s3_promote") named.push(`result ${result.status}`);
        return result.step !== "s3_promote";
      },
    );
  }
  const steps = drop("row's steps", JSON.parse(outcome.row.steps_completed as string));
  return {
    outcome: { ...outcome, body, row: { ...outcome.row, steps_completed: JSON.stringify(steps) } },
    named,
  };
}

describe("an approval stopped before s3_promote existed", () => {
  for (let count = 0; count <= EARLIER_STEPS.length; count++) {
    const last = EARLIER_STEPS[count - 1] ?? "nothing";
    test(`after ${last}: a dataset at its public root finishes as before`, async () => {
      const ran = await runFrom(EARLIER_STEPS.slice(0, count));
      if (RECORD) {
        recorded[last] = ran;
        writeFileSync(FIXTURE, `${JSON.stringify(recorded, null, 2)}\n`);
        return;
      }
      const { outcome, named } = withoutPromotion(ran);
      expect(outcome).toEqual(recorded[last] as Outcome);
      // Recorded with the first step that changes something, and never for a run past it. The one other
      // place is the whole list that ends a finished run's answer.
      const passed = EARLIER_STEPS.indexOf("s3_public_read") < count;
      const listed = ran.body.message === "Dataset published successfully";
      expect(named).toEqual(
        passed
          ? listed
            ? ["answer's steps"]
            : []
          : ["answer's steps", "result skipped", "row's steps"],
      );
    }, 60_000);
  }

  test("a failed s3_public_read does not say the run has started: the step is not recorded", async () => {
    // Recorded on its own it would exempt the resume from the gates, for content pushed since.
    s3.setPolicyPutStatus(400);
    const ran = await runFrom(["ci_check", "enrichment_check"]);
    expect(ran.body.step).toBe("s3_public_read");
    expect(JSON.parse(ran.row.steps_completed as string)).toEqual(["ci_check", "enrichment_check"]);
  });
});
