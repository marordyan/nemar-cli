/**
 * Admin alerts about the local MeSH mirror, evaluated by the daily sync cron before its steps (on
 * the state earlier runs left, so a run the platform ends mid-load still alerts) and again after.
 *
 * Five conditions, each mailed at most once a week under the `mesh_alerts` category:
 *
 *  - `empty`: no release is served, at least one check has been attempted, and no load is in
 *    progress: a first load spans two runs, and the mirror is not news while it is still being
 *    filled. A loading release is in progress only while it advances: no error recorded on it,
 *    written to within the last 48 hours, and started within the last 72;
 *  - `behind_year`: the served release's year is below the UTC year, from 4 January on, so the
 *    first days of a year (before NLM publishes, and before the cron has had a chance) stay quiet;
 *  - `newer_release_unloaded`: the last check saw a file other than the one served, and has seen
 *    it for 3 days, long enough for the cron to have loaded it;
 *  - `check_failing`: no check of NLM has succeeded for more than 35 days, which is 5 daily
 *    retries past the 30-day check interval;
 *  - `load_refused`: the newest file seen is the one whose load was refused, so the cron will not
 *    load it again until it changes or an administrator forces a sync.
 *
 * The weekly stamp is an `audit_log` row (action `mesh_mirror_alert`, `resource_id` the
 * condition), claimed by one conditional INSERT before anything is sent, so two runs racing do not
 * both mail; a claim that reached nobody (no recipients, or every send failed) is released, so the
 * next run tries again. The stamp is dated by the run's `now`, not the database clock, so the
 * week is counted in the cron's own time. Recipients come from `getAdminEmailsForCategory`, which
 * is production-only. A failure here never fails the cron.
 */

import type { Bindings } from "../../types/bindings.js";
import {
  type AdminAlertCategory,
  getAdminEmailsForCategory,
  isAdminNotificationAllowed,
  resolveEmailConfig,
  sendMeshMirrorAlertEmail,
} from "../email.js";
import {
  type MeshMirrorState,
  meshMirrorFreshness,
  readMeshMirrorState,
  sameMeshFile,
} from "./store";

export const MESH_ALERT_ACTION = "mesh_mirror_alert";
export const MESH_ALERT_CATEGORY: AdminAlertCategory = "mesh_alerts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A condition is mailed at most once in this long. */
export const MESH_ALERT_REPEAT_MS = 7 * DAY_MS;
/** How long a newer file may be seen and not loaded before it is mailed. */
export const MESH_ALERT_UNLOADED_GRACE_MS = 3 * DAY_MS;
/** How long without a successful check before it is mailed. */
export const MESH_ALERT_CHECK_FAILING_MS = 35 * DAY_MS;
/** A loading release not written to within this long has stalled. */
export const MESH_ALERT_LOAD_STALLED_MS = 48 * 60 * 60 * 1000;
/** A load started longer ago than this has overrun the two daily runs a load is designed to take. */
export const MESH_ALERT_LOAD_OVERRUN_MS = 72 * 60 * 60 * 1000;
/** `behind_year` is mailed only from this day of January (UTC) on. */
export const MESH_ALERT_BEHIND_YEAR_FROM_DAY = 4;

export type MeshAlertCondition =
  | "empty"
  | "behind_year"
  | "newer_release_unloaded"
  | "check_failing"
  | "load_refused";

export interface MeshAlertEvaluation {
  /** The conditions that hold at `now`. */
  conditions: MeshAlertCondition[];
  /** The conditions mailed by this evaluation, to at least one admin. */
  mailed: MeshAlertCondition[];
}

function olderThan(at: string | null, now: Date, ms: number): boolean {
  if (at === null) return false;
  const t = Date.parse(at);
  return !Number.isNaN(t) && now.getTime() - t > ms;
}

/** The conditions that hold for `state` at `now`, in a fixed order. */
export function meshAlertConditions(state: MeshMirrorState, now: Date): MeshAlertCondition[] {
  const conditions: MeshAlertCondition[] = [];
  const freshness = meshMirrorFreshness(state, now);
  const loading = state.loading;
  // A load is in progress only while it advances. A failing step records its error and moves
  // `updated_at` forward too, so recency alone would keep a load that fails every day silent.
  const loadInProgress =
    loading !== null &&
    loading.lastError === null &&
    now.getTime() - Date.parse(loading.updatedAt) < MESH_ALERT_LOAD_STALLED_MS &&
    now.getTime() - Date.parse(loading.startedAt) < MESH_ALERT_LOAD_OVERRUN_MS;
  if (freshness.status === "empty" && state.sync.lastCheckAt !== null && !loadInProgress) {
    conditions.push("empty");
  }
  const fromDay = Date.UTC(now.getUTCFullYear(), 0, MESH_ALERT_BEHIND_YEAR_FROM_DAY);
  if (freshness.reasons.includes("behind_year") && now.getTime() >= fromDay) {
    conditions.push("behind_year");
  }
  const seen = state.sync.newestSeen;
  if (
    freshness.reasons.includes("newer_release_unloaded") &&
    seen !== null &&
    seen.at !== null &&
    now.getTime() - Date.parse(seen.at) >= MESH_ALERT_UNLOADED_GRACE_MS
  ) {
    conditions.push("newer_release_unloaded");
  }
  // A mirror that has never had a successful check is `empty` once a check was attempted.
  if (olderThan(state.sync.lastCheckOkAt, now, MESH_ALERT_CHECK_FAILING_MS)) {
    conditions.push("check_failing");
  }
  const refused = state.sync.refused;
  if (refused !== null && seen !== null && sameMeshFile(refused, seen)) {
    conditions.push("load_refused");
  }
  return conditions;
}

function fmt(value: string | number | null | undefined): string {
  return value === null || value === undefined ? "none" : String(value);
}

function describe(
  condition: MeshAlertCondition,
  state: MeshMirrorState,
  now: Date,
): { subject: string; headline: string; lines: string[] } {
  const active = state.active;
  const seen = state.sync.newestSeen;
  const refused = state.sync.refused;
  const headline: Record<MeshAlertCondition, string> = {
    empty: "The MeSH mirror serves no release",
    behind_year: `The MeSH mirror serves a release from before ${now.getUTCFullYear()}`,
    newer_release_unloaded: "The MeSH mirror has not loaded the newer file NLM publishes",
    check_failing: "The MeSH mirror has not reached NLM for more than 35 days",
    load_refused: "The MeSH mirror refused to load NLM's newest file",
  };
  const lines = [
    `Condition: ${condition}.`,
    active
      ? `Served release: MeSH ${active.meshYear}, Last-Modified ${fmt(active.sourceLastModified)}, ${active.descriptorCount} descriptors and ${active.termCount} terms.`
      : "Served release: none.",
    seen
      ? `Newest file seen: desc${seen.year}.gz, Last-Modified ${fmt(seen.lastModified)}, first seen ${fmt(seen.at)}.`
      : "Newest file seen: none.",
    `Last check: ${fmt(state.sync.lastCheckAt)}; last successful check: ${fmt(state.sync.lastCheckOkAt)}; error: ${fmt(state.sync.lastCheckError)}.`,
  ];
  if (refused) {
    lines.push(
      `Refused file: desc${refused.year}.gz, Last-Modified ${fmt(refused.lastModified)}, reason ${fmt(refused.reason)}, at ${fmt(refused.at)}.`,
    );
  }
  return {
    subject: `[NEMAR] MeSH mirror: ${headline[condition]}`,
    headline: headline[condition],
    lines,
  };
}

/** SQLite's own `datetime` text, the form every other `audit_log` timestamp is written in. */
function sqliteTime(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

/** Claim this week's stamp for `condition`: the new row id, or null when one is held. */
async function claimWeeklyStamp(
  db: D1Database,
  condition: MeshAlertCondition,
  details: string,
  now: Date,
): Promise<number | null> {
  const result = await db
    .prepare(
      `INSERT INTO audit_log (timestamp, action, resource_type, resource_id, details)
       SELECT ?, ?, 'mesh_mirror', ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM audit_log
         WHERE action = ? AND resource_id = ? AND timestamp > ?
       )`,
    )
    .bind(
      sqliteTime(now),
      MESH_ALERT_ACTION,
      condition,
      details,
      MESH_ALERT_ACTION,
      condition,
      sqliteTime(new Date(now.getTime() - MESH_ALERT_REPEAT_MS)),
    )
    .run();
  if ((result.meta?.changes ?? 0) === 0) return null;
  return Number(result.meta?.last_row_id);
}

async function releaseStamp(db: D1Database, stampId: number): Promise<void> {
  try {
    await db
      .prepare("DELETE FROM audit_log WHERE id = ? AND action = ?")
      .bind(stampId, MESH_ALERT_ACTION)
      .run();
  } catch (err) {
    console.error(
      `[mesh-sync:alert] could not release stamp ${stampId}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

async function notify(
  env: Bindings,
  condition: MeshAlertCondition,
  state: MeshMirrorState,
  now: Date,
): Promise<boolean> {
  let stampId: number | null = null;
  let delivered = 0;
  try {
    const text = describe(condition, state, now);
    stampId = await claimWeeklyStamp(env.DB, condition, JSON.stringify(text.lines), now);
    if (stampId === null) return false;
    const adminEmails = await getAdminEmailsForCategory(env.DB, MESH_ALERT_CATEGORY, env);
    if (adminEmails.length === 0) {
      console.error(`[mesh-sync:alert] no admin recipients for ${condition}`);
    } else {
      const { fromEmail, replyTo, isDev } = resolveEmailConfig(env);
      delivered = await sendMeshMirrorAlertEmail(adminEmails, text, fromEmail, replyTo, isDev, env);
    }
  } catch (err) {
    console.error(
      `[mesh-sync:alert] could not notify admins of ${condition}:`,
      err instanceof Error ? err.message : err,
    );
  }
  if (stampId !== null && delivered === 0) await releaseStamp(env.DB, stampId);
  return delivered > 0;
}

/**
 * Evaluate the mirror at `now` and mail each condition that holds and was not mailed in the last
 * week. Never throws.
 */
export async function evaluateMeshAlert(env: Bindings, now: Date): Promise<MeshAlertEvaluation> {
  const evaluation: MeshAlertEvaluation = { conditions: [], mailed: [] };
  try {
    if (!isAdminNotificationAllowed(env)) return evaluation;
    const state = await readMeshMirrorState(env.DB);
    evaluation.conditions = meshAlertConditions(state, now);
    for (const condition of evaluation.conditions) {
      if (await notify(env, condition, state, now)) evaluation.mailed.push(condition);
    }
  } catch (err) {
    console.error(
      "[mesh-sync:alert] evaluation failed:",
      err instanceof Error ? (err.stack ?? err.message) : err,
    );
  }
  return evaluation;
}
