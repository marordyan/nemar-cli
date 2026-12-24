/**
 * The heartbeat ledger's push door and its public read (the ADR "Every scheduled job reports to one
 * heartbeat ledger"; the registry's PUSH SOURCES say who may push).
 *
 * `POST /heartbeat`: a host crontab line (through `scripts/ops/heartbeat-run.sh`) or a workflow of
 * this repository reports a run's outcome, credential states, or both.
 *  - TOKEN. `Authorization: Bearer <source>.<hex>`, where `hex` is HMAC-SHA256 of the Worker secret
 *    `HEARTBEAT_PUSH_SECRET` over `nemar-heartbeat-v1\n<source>`, compared in constant time. A token
 *    speaks only for its own source. The secret unset (or shorter than 32 characters) answers 503:
 *    the door is unavailable, which is not the caller's fault. Any malformed or wrong token is one
 *    401 that does not say which part failed.
 *  - BODY. At most 8 KiB (413 above), a strict JSON object; see `PUSH_BODY`. `job` must be a host line
 *    whose `pushSource` is the token's source, with `outcome` and `finished_at`; `finished_at` lies
 *    within the last 24 hours and at most 5 minutes ahead. If supplied, `started_at` lies within
 *    the seven days ending at `finished_at`. Credential labels must be listed for the token's
 *    source. A refusal is a 400 that names the field and never echoes a value. A valid report is
 *    handled in one batch: the line's row by `beat`'s upsert with an ordering guard (`last_error`
 *    is `error` or the outcome word on a failure), each credential's row with `checked_at` now.
 *    An older or equal job finish leaves the job row as it was. The answer is 204 either way.
 *
 * `GET /heartbeat`: public and never cached, `{ "last_check_at": <ISO-8601> | null }`, the last
 * success of the daily check (`heartbeat-check`), so a watcher outside the Worker can see the Worker
 * stop. Nothing else is read or answered; a D1 failure is the D1 guard's 503.
 *
 * No log line, error or answer carries a token or the secret: a token reaches nothing but the HMAC.
 */

import { z } from "zod";
import { isoDateTime } from "../../../../shared/contract/iso-datetime.js";
import { timingSafeEqual } from "../../lib/constant-time.js";
import {
  PUSH_SOURCES,
  credentialLabelsFor,
  pushedLineFor,
} from "../../services/heartbeat-registry.js";
import {
  type HeartbeatOutcome,
  UPSERT_HEARTBEAT_SQL,
  ledgerTime,
} from "../../services/heartbeat.js";
import type { WebhookContext, WebhookRouter } from "../webhooks/shared.js";
import { readBoundedJsonObject } from "./bounded-json.js";

/** The HMAC's domain tag: a token for another purpose under the same key can never be this one. */
export const HEARTBEAT_TOKEN_DOMAIN = "nemar-heartbeat-v1\n";

/** The shortest `HEARTBEAT_PUSH_SECRET` the door accepts; a shorter one counts as unset. */
export const MIN_HEARTBEAT_SECRET_LENGTH = 32;

/** The largest report the door reads. A real one is a few hundred bytes. */
export const MAX_HEARTBEAT_BODY_BYTES = 8 * 1024;

/** The most credential states one report carries. */
export const MAX_PUSHED_CREDENTIALS = 20;

/** How far back a pushed `finished_at` may lie, and how far ahead (clock skew). */
export const FINISHED_AT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const FINISHED_AT_MAX_AHEAD_MS = 5 * 60 * 1000;

/** The longest a pushed job may have run, measured from its finish. */
const STARTED_AT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** The daily check's ledger id, whose last success `GET /heartbeat` answers. */
export const HEARTBEAT_CHECK_JOB_ID = "heartbeat-check";

// Compare canonical UTC timestamps at the ledger's second precision in the upsert itself, so a
// late arrival or replay can't replace a fresher row or change the consecutive failure count.
const UPSERT_PUSHED_HEARTBEAT_SQL = `${UPSERT_HEARTBEAT_SQL}
  WHERE job_heartbeats.last_finished_at IS NULL
    OR excluded.last_finished_at > job_heartbeats.last_finished_at`;

/** One credential's state into `credential_states`. Binds: label, source kind, state, expiry, checked. */
export const UPSERT_CREDENTIAL_STATE_SQL = `INSERT INTO credential_states
    (label, source, state, expires_at, checked_at)
  VALUES (?1, ?2, ?3, ?4, ?5)
  ON CONFLICT (label) DO UPDATE SET
    source = excluded.source,
    state = excluded.state,
    expires_at = excluded.expires_at,
    checked_at = excluded.checked_at`;

/** The daily check's last success. Binds: its job id. */
export const SELECT_LAST_CHECK_SQL = "SELECT last_ok_at FROM job_heartbeats WHERE job_id = ?1";

/** `<kind>:<name>.<64 lowercase hex>`; the source's kind and name as the registry spells them. */
const TOKEN_SHAPE = /^([a-z]+:[a-z0-9-]{1,64})\.([0-9a-f]{64})$/;

const isoTime = isoDateTime({ offset: true });

/** A report, as the module comment says. Strict: an unknown field is refused, not dropped. */
export const PUSH_BODY = z
  .object({
    job: z
      .string()
      .regex(/^[a-z0-9-]{1,64}$/)
      .optional(),
    outcome: z.enum(["ok", "failed", "cancelled", "timed_out"]).optional(),
    started_at: isoTime.optional(),
    finished_at: isoTime.optional(),
    error: z
      .string()
      .regex(/^[a-z0-9_-]{1,64}$/)
      .optional(),
    credentials: z
      .array(
        z
          .object({
            label: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
            state: z.enum(["ok", "expiring", "expired", "rejected", "no_expiry"]),
            expires_at: isoTime.nullable(),
          })
          .strict(),
      )
      .min(1)
      .max(MAX_PUSHED_CREDENTIALS)
      .optional(),
  })
  .strict();

type PushBody = z.infer<typeof PUSH_BODY>;

let clock: () => Date = () => new Date();

/** Tests only: the clock the `finished_at` window and `checked_at` read; no argument restores it. */
export function __setHeartbeatPushClockForTests(now?: () => Date): void {
  clock = now ?? (() => new Date());
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The push token for `source` under `secret`: `<source>.<hex>`. */
export async function heartbeatPushToken(secret: string, source: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(HEARTBEAT_TOKEN_DOMAIN + source));
  return `${source}.${toHex(mac)}`;
}

/** The source an `Authorization` header's token speaks for, or null for any token that is not one. */
async function tokenSource(secret: string, header: string | undefined): Promise<string | null> {
  if (!header?.startsWith("Bearer ")) return null;
  const presented = header.slice("Bearer ".length);
  const shape = TOKEN_SHAPE.exec(presented);
  const source = shape?.[1];
  if (!source || !PUSH_SOURCES.includes(source)) return null;
  const expected = await heartbeatPushToken(secret, source);
  return timingSafeEqual(expected, presented) ? source : null;
}

type Refusal = { field: string; error: string };

/** The first reason `body` cannot be stored for `source`, or null when all of it can. */
function refusal(body: PushBody, source: string, nowMs: number): Refusal | null {
  if (body.job === undefined) {
    if (body.credentials === undefined) {
      return { field: "job", error: "A report names a job, credentials, or both" };
    }
    for (const field of ["outcome", "started_at", "finished_at", "error"] as const) {
      if (body[field] !== undefined) return { field, error: "Only a job's report carries this" };
    }
  } else {
    if (pushedLineFor(source, body.job) === null) {
      return { field: "job", error: "Not a job this token reports" };
    }
    if (body.outcome === undefined) return { field: "outcome", error: "A job's report needs it" };
    if (body.finished_at === undefined) {
      return { field: "finished_at", error: "A job's report needs it" };
    }
    const finished = Date.parse(body.finished_at);
    if (finished < nowMs - FINISHED_AT_MAX_AGE_MS) {
      return { field: "finished_at", error: "More than 24 hours ago" };
    }
    if (finished > nowMs + FINISHED_AT_MAX_AHEAD_MS) {
      return { field: "finished_at", error: "More than 5 minutes ahead" };
    }
    if (body.started_at !== undefined) {
      const started = Date.parse(body.started_at);
      if (started > finished) {
        return { field: "started_at", error: "After finished_at" };
      }
      if (started < finished - STARTED_AT_MAX_AGE_MS) {
        return { field: "started_at", error: "More than 7 days before finished_at" };
      }
    }
    if (body.outcome === "ok" && body.error !== undefined) {
      return { field: "error", error: "An ok run carries no error" };
    }
  }
  const labels = credentialLabelsFor(source);
  for (const [i, credential] of (body.credentials ?? []).entries()) {
    if (!labels.includes(credential.label)) {
      return { field: `credentials.${i}.label`, error: "Not a credential this token reports" };
    }
  }
  return null;
}

/** `YYYY-MM-DD HH:MM:SS` (UTC, as the ledger stores it) as ISO-8601. */
function isoOfLedgerTime(value: string): string {
  return `${value.replace(" ", "T")}Z`;
}

async function push(c: WebhookContext): Promise<Response> {
  const secret = c.env.HEARTBEAT_PUSH_SECRET;
  if (!secret || secret.length < MIN_HEARTBEAT_SECRET_LENGTH) {
    console.error("[heartbeat] push refused: not configured");
    return c.json({ error: "Heartbeat push is not configured" }, 503);
  }
  const source = await tokenSource(secret, c.req.header("Authorization"));
  if (source === null) {
    console.warn("[heartbeat] push refused: invalid token");
    return c.json({ error: "Invalid heartbeat token" }, 401);
  }
  const read = await readBoundedJsonObject(c, MAX_HEARTBEAT_BODY_BYTES);
  if (!read.ok) {
    console.warn(`[heartbeat] push refused: source=${source} status=${read.status}`);
    return c.json({ error: read.error }, read.status);
  }
  const parsed = PUSH_BODY.safeParse(read.body);
  if (!parsed.success) {
    // Every path element is a key of the schema or an index: never a value, never a stranger's key.
    const field = parsed.error.issues[0]?.path.join(".") || "body";
    console.warn(`[heartbeat] push refused: source=${source} field=${field}`);
    return c.json({ error: "Not a heartbeat report", field }, 400);
  }
  const body = parsed.data;
  const now = clock();
  const refused = refusal(body, source, now.getTime());
  if (refused) {
    console.warn(`[heartbeat] push refused: source=${source} field=${refused.field}`);
    return c.json(refused, 400);
  }

  const db = c.env.DB;
  const statements: D1PreparedStatement[] = [];
  const line = body.job === undefined ? null : pushedLineFor(source, body.job);
  if (line && body.outcome !== undefined && body.finished_at !== undefined) {
    const outcome: HeartbeatOutcome = body.outcome;
    const finished = ledgerTime(new Date(body.finished_at));
    const started =
      body.started_at === undefined ? finished : ledgerTime(new Date(body.started_at));
    const error = outcome === "ok" ? null : (body.error ?? outcome);
    statements.push(
      db
        .prepare(UPSERT_PUSHED_HEARTBEAT_SQL)
        .bind(line.id, line.source, started, finished, outcome, error, null, null),
    );
  }
  const kind = source.slice(0, source.indexOf(":"));
  const checked = ledgerTime(now);
  for (const credential of body.credentials ?? []) {
    const expires =
      credential.expires_at === null ? null : ledgerTime(new Date(credential.expires_at));
    statements.push(
      db
        .prepare(UPSERT_CREDENTIAL_STATE_SQL)
        .bind(credential.label, kind, credential.state, expires, checked),
    );
  }
  await db.batch(statements);
  console.log(
    `[heartbeat] push accepted: source=${source} job=${body.job ?? "-"} outcome=${body.outcome ?? "-"} credentials=${body.credentials?.length ?? 0}`,
  );
  return c.body(null, 204);
}

async function lastCheck(c: WebhookContext): Promise<Response> {
  const row = await c.env.DB.prepare(SELECT_LAST_CHECK_SQL)
    .bind(HEARTBEAT_CHECK_JOB_ID)
    .first<{ last_ok_at: string | null }>();
  c.header("Cache-Control", "no-store");
  const at = row?.last_ok_at;
  return c.json({ last_check_at: at ? isoOfLedgerTime(at) : null });
}

export function registerHeartbeatRoutes(webhooks: WebhookRouter): void {
  webhooks.post("/heartbeat", push);
  webhooks.get("/heartbeat", lastCheck);
}
