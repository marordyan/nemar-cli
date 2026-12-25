/**
 * Tests for the consistent retry engine + blocklist (epic #967 Phase 2, #969):
 *   - migration 0058 columns/defaults
 *   - the exact candidate queries, run against real in-memory SQLite (no
 *     mocks) with every migration applied, mirroring archive-retry.test.ts
 *   - the pure decision functions: decideRetryAction (window boundary,
 *     backoff, no-source, recover-on-complete), retryBackoffMs,
 *     planRetryTick (per-tick dispatch cap), decideMaintainerNotification
 *   - the prod-only guard on sweepImportRetries / reclassifyCompleteRows
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import {
  NEMAR_ANNEX_UUID_CONFLICT_MARKER,
  OPENNEURO_MIRROR_LAG_MARKER,
  OPENNEURO_UPSTREAM_MOVED_MARKER,
} from "../../shared/import-markers";
import webhooks from "../src/routes/webhooks";
import {
  AUTO_IMPORT_BACKOFF_STATE_QUERY,
  PER_DATASET_CONCURRENCY_GROUP,
  readBackoffState,
} from "../src/services/auto-import";
import { OPENNEURO_UPSTREAM_MARKER } from "../src/services/import-recovery";
import {
  AUTO_IMPORT_DISPATCH_ACTION,
  AUTO_IMPORT_DISPATCH_REFUSED_ACTION,
  BLOCKLIST_RECHECK_QUERY,
  FAST_FIRST_RETRY_QUERY,
  IMPORT_RETRY_BATCH,
  IMPORT_RETRY_CANDIDATES_QUERY,
  MAX_RECOVERY_DISPATCHES_PER_TICK,
  QUARANTINE_RECOVERED_ACTION,
  QUARANTINE_RECOVERY_CANDIDATES_QUERY,
  RECLASSIFY_CANDIDATES_QUERY,
  RETRY_WINDOW_MS,
  type RetryCandidateInput,
  UPSTREAM_OBJECT_REFUSAL_NOTE,
  decideMaintainerNotification,
  decideRetryAction,
  planRetryTick,
  reclassifyCompleteRows,
  recoverQuarantinedImports,
  recoverRow,
  retryBackoffMs,
  retryCandidateInput,
  runDailyRetryTick,
  runFastFirstRetries,
  sendMaintainerReportIfDue,
  stampMaintainerNotified,
  sweepImportRetries,
} from "../src/services/import-retry";
import type { Bindings } from "../src/types/bindings";
import { CAPTURE_EMAIL, subjects, withMailCapture } from "./helpers/cloudflare-email";
import { freshDb, realD1 } from "./helpers/d1";

// ---------------------------------------------------------------------------
// decideRetryAction
// ---------------------------------------------------------------------------

describe("decideRetryAction", () => {
  const base = {
    now: Date.parse("2026-07-20T00:00:00Z"),
    verified: { complete: false },
    firstIncompleteAtMs: Date.parse("2026-07-19T00:00:00Z"),
    lastError: null as string | null,
    recoveryAttempts: 0,
    hasSourceId: true,
  };

  test("verified complete always recovers, regardless of window/source", () => {
    expect(decideRetryAction({ ...base, verified: { complete: true } })).toEqual({
      action: "recover",
    });
    expect(
      decideRetryAction({ ...base, verified: { complete: true }, hasSourceId: false }),
    ).toEqual({ action: "recover" });
  });

  test("no source_id blocklists immediately, independent of the window", () => {
    expect(decideRetryAction({ ...base, hasSourceId: false })).toEqual({
      action: "blocklist",
      reason: "no_source",
    });
  });

  test("inside the window always dispatches, even with an upstream-inaccessible error", () => {
    const decision = decideRetryAction({
      ...base,
      lastError: `some prepare failure ${OPENNEURO_UPSTREAM_MARKER}`,
      firstIncompleteAtMs: base.now - (RETRY_WINDOW_MS - 1),
    });
    expect(decision.action).toBe("dispatch");
  });

  test("past the window but NOT upstream-inaccessible still dispatches (not parked forever)", () => {
    const decision = decideRetryAction({
      ...base,
      lastError: "some generic copy failure",
      firstIncompleteAtMs: base.now - (RETRY_WINDOW_MS + 1),
    });
    expect(decision.action).toBe("dispatch");
  });

  test("window boundary: 1h under 14 days still dispatches, 1h over blocklists (upstream-inaccessible)", () => {
    const hour = 60 * 60 * 1000;
    const justUnder = decideRetryAction({
      ...base,
      lastError: OPENNEURO_UPSTREAM_MARKER,
      firstIncompleteAtMs: base.now - (RETRY_WINDOW_MS - hour),
    });
    const justOver = decideRetryAction({
      ...base,
      lastError: OPENNEURO_UPSTREAM_MARKER,
      firstIncompleteAtMs: base.now - (RETRY_WINDOW_MS + hour),
    });
    expect(justUnder.action).toBe("dispatch");
    expect(justOver).toEqual({ action: "blocklist", reason: "upstream_403_after_window" });
  });

  test("exactly at the window boundary (>=) blocklists", () => {
    const atBoundary = decideRetryAction({
      ...base,
      lastError: OPENNEURO_UPSTREAM_MARKER,
      firstIncompleteAtMs: base.now - RETRY_WINDOW_MS,
    });
    expect(atBoundary).toEqual({ action: "blocklist", reason: "upstream_403_after_window" });
  });

  test("a scrub refusal a retry cannot clear is parked for a person, not re-dispatched (ADR 0089)", () => {
    // The CLI's own refusal line, as the prepare reporter posts it. The words are pinned to the
    // CLI's list in test/import-scrub.test.ts.
    for (const word of [
      "bound-exceeded",
      "already-imported-unscrubbed",
      "unsupported-key-backend",
    ]) {
      expect(
        decideRetryAction({
          ...base,
          lastError: `[nemar-identifier-scrub] refused: ${word} (2 recording(s) to scrub). Nothing was pushed, and the copy phase did not run.`,
        }),
      ).toEqual({ action: "blocklist", reason: "identifier_scrub_refused" });
    }
  });

  test("a scrub refusal that can clear on its own is retried", () => {
    for (const word of ["header-unreadable", "upload-failed", "content-mismatch", "scrub-failed"]) {
      const decision = decideRetryAction({
        ...base,
        lastError: `[nemar-identifier-scrub] refused: ${word} (1 of 4 recording header(s) could not be read: network x1). Nothing was pushed, and the copy phase did not run.`,
      });
      expect(decision.action).toBe("dispatch");
    }
  });

  test("an upstream move of a released mirror is parked at once, never re-dispatched (ADR 0111)", () => {
    const moved = `${OPENNEURO_UPSTREAM_MOVED_MARKER} ds004362: on004362 has released a version and its main records upstream tag 1.0.0; this import is at 1.0.1.`;
    // Inside the window and on the first attempt: a retry refuses again before writing anything.
    expect(decideRetryAction({ ...base, lastError: moved })).toEqual({
      action: "blocklist",
      reason: "upstream_moved",
    });
  });

  test("an annex-uuid conflict is parked at once, in both wordings (#1320)", () => {
    for (const lastError of [
      // git-annex's own, from a CLI older than the preflight.
      "Failed to configure S3 remote: The bucket already exists, and its annex-uuid file indicates it is used by a different special remote.",
      // the preflight's.
      `${NEMAR_ANNEX_UUID_CONFLICT_MARKER} bucket 1a2b3c4d-0000-4000-8000-000000000001; branch none.`,
    ]) {
      expect(decideRetryAction({ ...base, lastError })).toEqual({
        action: "blocklist",
        reason: "annex_uuid_conflict",
      });
    }
  });

  test("a mirror lag is retried for its whole window, then parked as mirror_lag (ADR 0111)", () => {
    const lag = `${OPENNEURO_MIRROR_LAG_MARKER} ds004362: upstream tag 1.0.2 is not on github.com/OpenNeuroDatasets/ds004362 yet. Nothing was created; the retry engine retries it.`;
    const hour = 60 * 60 * 1000;
    expect(
      decideRetryAction({
        ...base,
        lastError: lag,
        firstIncompleteAtMs: base.now - (RETRY_WINDOW_MS - hour),
      }).action,
    ).toBe("dispatch");
    expect(
      decideRetryAction({
        ...base,
        lastError: lag,
        firstIncompleteAtMs: base.now - RETRY_WINDOW_MS,
      }),
    ).toEqual({ action: "blocklist", reason: "mirror_lag" });
    // Never parked early, however many times it has been tried.
    expect(decideRetryAction({ ...base, lastError: lag, recoveryAttempts: 40 }).action).toBe(
      "dispatch",
    );
  });

  test("dispatch bumps recoveryAttempts and computes next_retry_at via retryBackoffMs", () => {
    const decision = decideRetryAction({ ...base, recoveryAttempts: 2 });
    expect(decision).toEqual({
      action: "dispatch",
      nextRecoveryAttempt: 3,
      nextRetryAt: base.now + retryBackoffMs(3),
    });
  });
});

describe("retryBackoffMs", () => {
  test("doubles per attempt starting from the base", () => {
    expect(retryBackoffMs(1)).toBe(6 * 60 * 60 * 1000);
    expect(retryBackoffMs(2)).toBe(12 * 60 * 60 * 1000);
    expect(retryBackoffMs(3)).toBe(24 * 60 * 60 * 1000);
  });

  test("caps at 48h and never exceeds it for large attempt counts", () => {
    expect(retryBackoffMs(4)).toBe(48 * 60 * 60 * 1000);
    expect(retryBackoffMs(10)).toBe(48 * 60 * 60 * 1000);
    expect(retryBackoffMs(100)).toBe(48 * 60 * 60 * 1000);
  });

  test("attempt 0 or negative does not underflow below the base", () => {
    expect(retryBackoffMs(0)).toBe(6 * 60 * 60 * 1000);
    expect(retryBackoffMs(-5)).toBe(6 * 60 * 60 * 1000);
  });
});

// ---------------------------------------------------------------------------
// planRetryTick
// ---------------------------------------------------------------------------

describe("planRetryTick", () => {
  const now = Date.parse("2026-07-20T00:00:00Z");

  function dispatchCandidate(id: string): RetryCandidateInput {
    return {
      datasetId: id,
      sourceId: `ds${id}`,
      verified: { complete: false },
      firstIncompleteAtMs: now - 60_000,
      lastError: null,
      recoveryAttempts: 0,
    };
  }

  test("the per-tick bound is a rate safeguard of 25, a full candidate batch (ADR 0158)", () => {
    expect(MAX_RECOVERY_DISPATCHES_PER_TICK).toBe(25);
    expect(MAX_RECOVERY_DISPATCHES_PER_TICK).toBe(IMPORT_RETRY_BATCH);
  });

  test("respects the per-tick dispatch cap; excess dispatch candidates are omitted", () => {
    const candidates = Array.from({ length: MAX_RECOVERY_DISPATCHES_PER_TICK + 5 }, (_, i) =>
      dispatchCandidate(`on${String(i + 1).padStart(6, "0")}`),
    );
    const plan = planRetryTick(candidates, {
      now,
      maxDispatches: MAX_RECOVERY_DISPATCHES_PER_TICK,
    });
    const dispatches = plan.filter((p) => p.decision.action === "dispatch");
    expect(dispatches.length).toBe(MAX_RECOVERY_DISPATCHES_PER_TICK);
    expect(plan.length).toBe(MAX_RECOVERY_DISPATCHES_PER_TICK); // over-cap candidates simply absent
    expect(dispatches.map((d) => d.datasetId)).toEqual(
      candidates.slice(0, MAX_RECOVERY_DISPATCHES_PER_TICK).map((c) => c.datasetId),
    );
  });

  test("recover and blocklist decisions never count against the dispatch cap", () => {
    const candidates: RetryCandidateInput[] = [
      { ...dispatchCandidate("on000001"), verified: { complete: true } }, // recover
      { ...dispatchCandidate("on000002"), sourceId: null }, // blocklist (no_source)
      dispatchCandidate("on000003"),
      dispatchCandidate("on000004"),
      dispatchCandidate("on000005"),
      dispatchCandidate("on000006"), // would be the 4th dispatch -> deferred
    ];
    const plan = planRetryTick(candidates, { now, maxDispatches: 3 });
    expect(plan.length).toBe(5); // recover + blocklist + 3 dispatches; on000006 deferred
    expect(plan.find((p) => p.datasetId === "on000001")?.decision.action).toBe("recover");
    expect(plan.find((p) => p.datasetId === "on000002")?.decision.action).toBe("blocklist");
    expect(plan.find((p) => p.datasetId === "on000006")).toBeUndefined();
  });

  test("empty input produces an empty plan", () => {
    expect(planRetryTick([], { now, maxDispatches: 3 })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// decideMaintainerNotification
// ---------------------------------------------------------------------------

describe("decideMaintainerNotification", () => {
  test("already-notified always skips, regardless of flag/recipient", () => {
    expect(
      decideMaintainerNotification({ enabled: true, hasRecipient: true, alreadyNotified: true }),
    ).toBe("skip_already_notified");
  });

  test("flag on + recipient configured -> send", () => {
    expect(
      decideMaintainerNotification({ enabled: true, hasRecipient: true, alreadyNotified: false }),
    ).toBe("send");
  });

  test("flag off -> dry_run even with a recipient configured", () => {
    expect(
      decideMaintainerNotification({ enabled: false, hasRecipient: true, alreadyNotified: false }),
    ).toBe("dry_run");
  });

  test("flag on but no recipient configured -> dry_run, never sends into the void", () => {
    expect(
      decideMaintainerNotification({ enabled: true, hasRecipient: false, alreadyNotified: false }),
    ).toBe("dry_run");
  });
});

// ---------------------------------------------------------------------------
// Migration 0058
// ---------------------------------------------------------------------------

function insertJob(
  db: Database,
  j: {
    dataset_id: string;
    source_id?: string | null;
    status?: string;
    blocklisted?: number;
    blocklist_reason?: string | null;
    first_incomplete_at?: string | null;
    next_retry_at?: string | null;
    last_error?: string | null;
    maintainer_notified_at?: string | null;
    updated_at?: string;
    integrity_checked_at?: string | null;
  },
): void {
  db.prepare(
    `INSERT INTO import_jobs
       (dataset_id, source, source_id, status, blocklisted, blocklist_reason,
        first_incomplete_at, next_retry_at, last_error, maintainer_notified_at,
        integrity_checked_at, updated_at)
     VALUES (?, 'openneuro', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    j.dataset_id,
    j.source_id ?? `ds${j.dataset_id}`,
    j.status ?? "preparing",
    j.blocklisted ?? 0,
    j.blocklist_reason ?? null,
    j.first_incomplete_at ?? null,
    j.next_retry_at ?? null,
    j.last_error ?? null,
    j.maintainer_notified_at ?? null,
    j.integrity_checked_at ?? null,
    j.updated_at ??
      new Date()
        .toISOString()
        .replace("T", " ")
        .replace(/\.\d+Z$/, ""),
  );
}

describe("migration 0058: retry-engine + blocklist columns", () => {
  test("adds the new columns with the documented defaults", () => {
    const db = freshDb();
    insertJob(db, { dataset_id: "on000001" });
    const row = db
      .prepare(
        `SELECT recovery_attempts, first_incomplete_at, next_retry_at, blocklisted,
                blocklist_reason, maintainer_notified_at, integrity_checked_at
           FROM import_jobs WHERE dataset_id = ?`,
      )
      .get("on000001") as {
      recovery_attempts: number;
      first_incomplete_at: string | null;
      next_retry_at: string | null;
      blocklisted: number;
      blocklist_reason: string | null;
      maintainer_notified_at: string | null;
      integrity_checked_at: string | null;
    };
    expect(row.recovery_attempts).toBe(0);
    expect(row.first_incomplete_at).toBeNull();
    expect(row.next_retry_at).toBeNull();
    expect(row.blocklisted).toBe(0);
    expect(row.blocklist_reason).toBeNull();
    expect(row.maintainer_notified_at).toBeNull();
    expect(row.integrity_checked_at).toBeNull();
  });

  test("'incomplete' is a legal status value (no CHECK constraint)", () => {
    const db = freshDb();
    expect(() => insertJob(db, { dataset_id: "on000002", status: "incomplete" })).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Candidate queries (real SQLite, production SQL)
// ---------------------------------------------------------------------------

const NOW_SQL = "2026-07-20 00:00:00";

describe("IMPORT_RETRY_CANDIDATES_QUERY", () => {
  function candidateIds(db: Database): string[] {
    return (
      db.prepare(IMPORT_RETRY_CANDIDATES_QUERY).all(NOW_SQL, 25) as { dataset_id: string }[]
    ).map((r) => r.dataset_id);
  }

  test("selects incomplete and failed rows unconditionally", () => {
    const db = freshDb();
    insertJob(db, { dataset_id: "on000001", status: "incomplete" });
    insertJob(db, { dataset_id: "on000002", status: "failed" });
    expect(candidateIds(db).sort()).toEqual(["on000001", "on000002"]);
  });

  test("excludes complete and rolled_back rows", () => {
    const db = freshDb();
    insertJob(db, { dataset_id: "on000001", status: "complete" });
    insertJob(db, { dataset_id: "on000002", status: "rolled_back" });
    expect(candidateIds(db)).toEqual([]);
  });

  test("excludes blocklisted rows even if status otherwise qualifies", () => {
    const db = freshDb();
    insertJob(db, { dataset_id: "on000001", status: "incomplete", blocklisted: 1 });
    expect(candidateIds(db)).toEqual([]);
  });

  test("respects next_retry_at gating: future is excluded, past/NULL is included", () => {
    const db = freshDb();
    insertJob(db, {
      dataset_id: "on000001",
      status: "failed",
      next_retry_at: "2026-07-21 00:00:00",
    });
    insertJob(db, {
      dataset_id: "on000002",
      status: "failed",
      next_retry_at: "2026-07-19 00:00:00",
    });
    insertJob(db, { dataset_id: "on000003", status: "failed", next_retry_at: null });
    expect(candidateIds(db).sort()).toEqual(["on000002", "on000003"]);
  });

  test("quarantined rows qualify ONLY with the upstream-inaccessible marker in last_error", () => {
    const db = freshDb();
    insertJob(db, {
      dataset_id: "on000001",
      status: "quarantined",
      // The message production actually stores: the CLI's own marker line,
      // preserved through recovery by the ADR 0051 rule. This fixture used to
      // read `quarantined: ${OPENNEURO_UPSTREAM_MARKER}` -- a string no writer
      // ever produced -- which let this test pass green while the real recovery
      // path wrote "quarantined: upstream_inaccessible", dropped the bracketed
      // marker, and left such rows permanently un-retryable. That end-to-end
      // behaviour is now pinned in import-error.test.ts against the real
      // runImportRecovery; this test covers the query predicate alone.
      last_error: `${OPENNEURO_UPSTREAM_MARKER} OpenNeuro objects not anonymously readable; NEMAR has no signed OpenNeuro login (see run log)`,
    });
    insertJob(db, {
      dataset_id: "on000002",
      status: "quarantined",
      last_error: "quarantined: has_doi",
    });
    insertJob(db, {
      dataset_id: "on000003",
      status: "quarantined",
      last_error: "quarantined: made_public",
    });
    insertJob(db, {
      dataset_id: "on000004",
      status: "quarantined",
      last_error: "quarantined: system_owned",
    });
    insertJob(db, { dataset_id: "on000005", status: "quarantined", last_error: null });
    expect(candidateIds(db)).toEqual(["on000001"]);
  });

  test("a quarantined mirror lag qualifies too, whatever reason recovery gave it", () => {
    const db = freshDb();
    const lag = `${OPENNEURO_MIRROR_LAG_MARKER} ds000001: upstream tag 1.0.2 is not on github.com/OpenNeuroDatasets/ds000001 yet. Nothing was created; the retry engine retries it.`;
    // What this Worker writes: recovery keeps the CLI's line (ADR 0051).
    insertJob(db, { dataset_id: "on000001", status: "quarantined", last_error: lag });
    // A CLI released before its Worker: an older Worker quarantined the same refusal as
    // not_found_dataset, and kept the same line. The query reads the line, so it is picked up.
    insertJob(db, { dataset_id: "on000002", status: "quarantined", last_error: lag });
    insertJob(db, {
      dataset_id: "on000003",
      status: "quarantined",
      last_error: "quarantined: not_found_dataset",
    });
    expect(candidateIds(db).sort()).toEqual(["on000001", "on000002"]);
  });
});

describe("BLOCKLIST_RECHECK_QUERY", () => {
  function candidateIds(db: Database): string[] {
    return (db.prepare(BLOCKLIST_RECHECK_QUERY).all(NOW_SQL, 25) as { dataset_id: string }[]).map(
      (r) => r.dataset_id,
    );
  }

  test("only selects blocklisted rows due for recheck", () => {
    const db = freshDb();
    insertJob(db, {
      dataset_id: "on000001",
      status: "quarantined",
      blocklisted: 1,
      next_retry_at: null,
    });
    insertJob(db, {
      dataset_id: "on000002",
      status: "quarantined",
      blocklisted: 1,
      next_retry_at: "2026-07-19 00:00:00",
    });
    insertJob(db, {
      dataset_id: "on000003",
      status: "quarantined",
      blocklisted: 1,
      next_retry_at: "2026-07-21 00:00:00",
    });
    insertJob(db, { dataset_id: "on000004", status: "quarantined", blocklisted: 0 });
    expect(candidateIds(db).sort()).toEqual(["on000001", "on000002"]);
  });
});

/** Minimal `datasets` row insert -- only the columns RECLASSIFY_CANDIDATES_QUERY's
 *  withdrawn-dataset NOT EXISTS clause reads. Foreign keys are unenforced on
 *  this in-memory bun:sqlite (no PRAGMA foreign_keys=ON in any migration), so
 *  owner_user_id=1 needs no matching users row, matching the pattern other
 *  suites in this package use for a bare datasets insert. */
function insertDataset(
  db: Database,
  d: { dataset_id: string; withdrawn_at?: string | null },
): void {
  db.prepare(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, withdrawn_at)
     VALUES (?, ?, 1, ?)`,
  ).run(d.dataset_id, d.dataset_id, d.withdrawn_at ?? null);
}

describe("RECLASSIFY_CANDIDATES_QUERY", () => {
  test("only complete rows never integrity-checked, batch-bounded", () => {
    const db = freshDb();
    insertJob(db, { dataset_id: "on000001", status: "complete", integrity_checked_at: null });
    insertJob(db, { dataset_id: "on000002", status: "complete", integrity_checked_at: null });
    insertJob(db, {
      dataset_id: "on000003",
      status: "complete",
      integrity_checked_at: "2026-07-01 00:00:00",
    });
    insertJob(db, { dataset_id: "on000004", status: "failed", integrity_checked_at: null });

    const all = (db.prepare(RECLASSIFY_CANDIDATES_QUERY).all(25) as { dataset_id: string }[]).map(
      (r) => r.dataset_id,
    );
    expect(all.sort()).toEqual(["on000001", "on000002"]);

    const bounded = (
      db.prepare(RECLASSIFY_CANDIDATES_QUERY).all(1) as { dataset_id: string }[]
    ).map((r) => r.dataset_id);
    expect(bounded.length).toBe(1);
  });

  // Issue #1141: a withdrawn dataset's import_jobs row must never be
  // reclassified back to `incomplete` -- withdrawal (migration 0060) is a
  // deliberate terminal call on a dataset whose content is not recoverable,
  // and re-arming the retry sweep against it would fight that decision.
  test("excludes a row whose dataset is withdrawn (#1141)", () => {
    const db = freshDb();
    insertDataset(db, { dataset_id: "on000005", withdrawn_at: "2026-08-01 00:00:00" });
    insertJob(db, { dataset_id: "on000005", status: "complete", integrity_checked_at: null });
    insertDataset(db, { dataset_id: "on000006", withdrawn_at: null });
    insertJob(db, { dataset_id: "on000006", status: "complete", integrity_checked_at: null });

    const all = (db.prepare(RECLASSIFY_CANDIDATES_QUERY).all(25) as { dataset_id: string }[]).map(
      (r) => r.dataset_id,
    );
    expect(all).toEqual(["on000006"]);
  });

  // An import_jobs row deliberately outlives its datasets row (deleted /
  // rolled-back dataset, 0044's module doc) -- such a row must stay a
  // reclassify candidate exactly as before, not silently dropped by the new
  // NOT EXISTS clause.
  test("still includes a row whose dataset was deleted (no matching datasets row)", () => {
    const db = freshDb();
    insertJob(db, { dataset_id: "on000007", status: "complete", integrity_checked_at: null });

    const all = (db.prepare(RECLASSIFY_CANDIDATES_QUERY).all(25) as { dataset_id: string }[]).map(
      (r) => r.dataset_id,
    );
    expect(all).toEqual(["on000007"]);
  });
});

// ---------------------------------------------------------------------------
// Prod-only guard (mirrors cron-dev-safety.test.ts's probe pattern)
// ---------------------------------------------------------------------------

describe("prod-only guard", () => {
  function probe(): { db: D1Database; touched: () => boolean } {
    let reached = false;
    const db = {
      prepare() {
        reached = true;
        throw new Error("probe: candidate query reached");
      },
    } as unknown as D1Database;
    return { db, touched: () => reached };
  }

  for (const environment of ["development", "staging", "test"]) {
    test(`sweepImportRetries never queries D1 when ENVIRONMENT=${environment}`, async () => {
      const p = probe();
      await sweepImportRetries({ ENVIRONMENT: environment, DB: p.db } as unknown as Bindings);
      expect(p.touched()).toBe(false);
    });

    test(`reclassifyCompleteRows never queries D1 when ENVIRONMENT=${environment}`, async () => {
      const p = probe();
      await reclassifyCompleteRows({ ENVIRONMENT: environment, DB: p.db } as unknown as Bindings);
      expect(p.touched()).toBe(false);
    });
  }

  for (const environment of ["production", "", undefined, "prod", "Production"]) {
    test(`sweepImportRetries still runs when ENVIRONMENT=${JSON.stringify(environment)}`, async () => {
      const p = probe();
      await sweepImportRetries({ ENVIRONMENT: environment, DB: p.db } as unknown as Bindings);
      expect(p.touched()).toBe(true);
    });
  }

  test("reclassifyCompleteRows returns a zero result off-prod", async () => {
    const p = probe();
    const result = await reclassifyCompleteRows({
      ENVIRONMENT: "development",
      DB: p.db,
    } as unknown as Bindings);
    expect(result).toEqual({ checked: 0, reclassified: 0 });
  });
});

// NOTE: sweepImportRetries/reclassifyCompleteRows' on-prod bodies call
// verifyDatasetVersionS3, which does real S3 network I/O (listObjectSizes)
// even on the "no manifest" fallback path -- there is no way to exercise them
// end-to-end without live AWS credentials. Consistent with
// archiveRetrySweep/reconcileReservedVersionDois (also untested at that
// level), coverage here stops at the prod-only guard above plus the pure
// decision functions and query text tested elsewhere in this file.
//
// recoverRow, stampMaintainerNotified, and sendMaintainerReportIfDue's
// dry-run path are D1-only (no S3, no email network) -- real end-to-end
// coverage below, no excuse to skip it.

describe("recoverRow (real D1)", () => {
  test("un-parks a blocklisted quarantined row unconditionally", async () => {
    const db = freshDb();
    insertJob(db, {
      dataset_id: "on000001",
      status: "quarantined",
      blocklisted: 1,
      blocklist_reason: "upstream_403_after_window",
      first_incomplete_at: "2026-07-01 00:00:00",
      next_retry_at: "2026-07-25 00:00:00",
    });

    await recoverRow(realD1(db), "on000001");

    const row = db
      .prepare(
        `SELECT status, blocklisted, blocklist_reason, first_incomplete_at, next_retry_at,
                integrity_checked_at
           FROM import_jobs WHERE dataset_id = ?`,
      )
      .get("on000001") as {
      status: string;
      blocklisted: number;
      blocklist_reason: string | null;
      first_incomplete_at: string | null;
      next_retry_at: string | null;
      integrity_checked_at: string | null;
    };
    expect(row.status).toBe("complete");
    expect(row.blocklisted).toBe(0);
    expect(row.blocklist_reason).toBeNull();
    expect(row.first_incomplete_at).toBeNull();
    expect(row.next_retry_at).toBeNull();
    expect(row.integrity_checked_at).not.toBeNull();
  });

  test("un-parks a blocklisted failed row too (blocklisting never changes status)", async () => {
    const db = freshDb();
    insertJob(db, {
      dataset_id: "on000002",
      status: "failed",
      blocklisted: 1,
      blocklist_reason: "upstream_403_after_window",
    });

    await recoverRow(realD1(db), "on000002");

    const row = db
      .prepare("SELECT status, blocklisted FROM import_jobs WHERE dataset_id = ?")
      .get("on000002") as { status: string; blocklisted: number };
    expect(row.status).toBe("complete");
    expect(row.blocklisted).toBe(0);
  });

  test("writes an import_recovered audit row", async () => {
    const db = freshDb();
    insertJob(db, { dataset_id: "on000003", status: "incomplete" });

    await recoverRow(realD1(db), "on000003");

    const audit = db
      .prepare("SELECT action, resource_id FROM audit_log WHERE action = 'import_recovered'")
      .get() as { action: string; resource_id: string } | undefined;
    expect(audit?.resource_id).toBe("on000003");
  });

  test("leaves no stale stage, and the old error reads as recovered, once (ADR 0158)", async () => {
    const db = freshDb();
    insertJob(db, {
      dataset_id: "on000004",
      status: "quarantined",
      last_error: "[copy 2/8] 3 of 9 files failed (see run log)",
    });
    db.run("UPDATE import_jobs SET stage = 'copy' WHERE dataset_id = 'on000004'");
    insertJob(db, { dataset_id: "on000005", status: "incomplete" });

    await recoverRow(realD1(db), "on000004");
    await recoverRow(realD1(db), "on000004");
    await recoverRow(realD1(db), "on000005");

    const rows = db
      .prepare("SELECT dataset_id, status, stage, last_error FROM import_jobs ORDER BY dataset_id")
      .all() as { dataset_id: string; status: string; stage: string; last_error: string | null }[];
    expect(rows).toEqual([
      {
        dataset_id: "on000004",
        status: "complete",
        stage: "finalize",
        last_error: "[copy 2/8] 3 of 9 files failed (see run log); recovered",
      },
      { dataset_id: "on000005", status: "complete", stage: "finalize", last_error: null },
    ]);
  });
});

// ---------------------------------------------------------------------------
// ADR 0158: the lease, the fast first retry, and quarantine recovery by cause
// ---------------------------------------------------------------------------

function leaseRow(db: Database, sourceId: string, until: string): number {
  db.prepare("INSERT INTO audit_log (action, resource_id, details) VALUES (?, ?, ?)").run(
    AUTO_IMPORT_DISPATCH_ACTION,
    sourceId,
    JSON.stringify({ dispatched_until: until }),
  );
  return (db.prepare("SELECT MAX(id) AS id FROM audit_log").get() as { id: number }).id;
}

describe("the dispatch lease keeps the retry lane off a queued run", () => {
  const candidateIds = (db: Database, now = NOW_SQL) =>
    (db.prepare(IMPORT_RETRY_CANDIDATES_QUERY).all(now, 25) as { dataset_id: string }[]).map(
      (r) => r.dataset_id,
    );

  test("a leased failed import is no candidate until dispatched_until", () => {
    const db = freshDb();
    insertJob(db, { dataset_id: "on000001", source_id: "ds000001", status: "failed" });
    leaseRow(db, "ds000001", "2026-07-20 03:00:00");
    expect(candidateIds(db)).toEqual([]);
    expect(candidateIds(db, "2026-07-20 03:00:01")).toEqual(["on000001"]);
  });

  test("a dispatch GitHub refused ends its lease; a malformed reservation never breaks the read", () => {
    const db = freshDb();
    insertJob(db, { dataset_id: "on000001", source_id: "ds000001", status: "failed" });
    leaseRow(db, "ds000001", "2026-07-20 03:00:00");
    db.prepare("INSERT INTO audit_log (action, resource_id, details) VALUES (?, ?, ?)").run(
      AUTO_IMPORT_DISPATCH_REFUSED_ACTION,
      "ds000001",
      "{}",
    );
    db.prepare("INSERT INTO audit_log (action, resource_id, details) VALUES (?, ?, ?)").run(
      AUTO_IMPORT_DISPATCH_ACTION,
      "ds000002",
      "not json",
    );
    expect(candidateIds(db)).toEqual(["on000001"]);
  });
});

describe("FAST_FIRST_RETRY_QUERY (ADR 0158)", () => {
  const due = (db: Database) =>
    (
      db.prepare(FAST_FIRST_RETRY_QUERY).all(NOW_SQL, 25, "2026-07-19 23:30:00") as {
        dataset_id: string;
      }[]
    ).map((r) => r.dataset_id);

  test("a never-retried failure 30 minutes old is due; incomplete, retried, recent and leased are not", () => {
    const db = freshDb();
    const failedAt = (id: string, at: string) =>
      db.run("UPDATE import_jobs SET completed_at = ? WHERE dataset_id = ?", [at, id]);
    insertJob(db, { dataset_id: "on000001", status: "failed" });
    failedAt("on000001", "2026-07-19 23:20:00");
    insertJob(db, {
      dataset_id: "on000002",
      status: "quarantined",
      last_error: `${OPENNEURO_MIRROR_LAG_MARKER} ds000002: 1.0.1 is not on the mirror yet`,
    });
    failedAt("on000002", "2026-07-19 23:30:00");
    insertJob(db, { dataset_id: "on000003", status: "incomplete" });
    failedAt("on000003", "2026-07-19 20:00:00");
    insertJob(db, { dataset_id: "on000004", status: "failed" });
    failedAt("on000004", "2026-07-19 20:00:00");
    db.run("UPDATE import_jobs SET recovery_attempts = 1 WHERE dataset_id = 'on000004'");
    insertJob(db, { dataset_id: "on000005", status: "failed" });
    failedAt("on000005", "2026-07-19 23:45:00");
    insertJob(db, { dataset_id: "on000006", source_id: "ds000006", status: "failed" });
    failedAt("on000006", "2026-07-19 20:00:00");
    leaseRow(db, "ds000006", "2026-07-20 01:00:00");
    expect(due(db)).toEqual(["on000001", "on000002"]);
  });
});

/**
 * The copy failure line of nemarDatasets/.github run 45103382851 (ds009133, shard 3 of 8, 2026-11-23),
 * as the reporter posted it: 600 characters, cut inside its third object.
 */
const REFUSED_COPY_LINE =
  "[copy 3/8] 228 of 228 files failed SHA256E-s468832--c5dc2ba880c7fee5f4aa10669efa7d02b91d273599965dd8d7158ee31efc0b8e.txt: server-side failed (fatal error: An error occurred (403) when calling the HeadObject operation: Forbidden); fallback failed (curl exit 22) SHA256E-s473467--589580c59ed8d40ab4021f80002874a1d748b77d147826715e82eb497d1c3b3e.txt: server-side failed (fatal error: An error occurred (403) when calling the HeadObject operation: Forbidden); fallback failed (curl exit 22) SHA256E-s468648--5fd8dca5b9a660ea55c94c93e66d9d5a3c10d93cb95a396760ac1edf7eaaf99e.txt: server-side failed (fatal ";

describe("recoverQuarantinedImports: every quarantine retried, reclassified as reached, or listed", () => {
  const NOW = Date.parse("2026-12-03T12:00:00Z");
  function quarantined(db: Database, id: string, stage: string, lastError: string): void {
    insertJob(db, {
      dataset_id: id,
      source_id: `ds${id.slice(2)}`,
      status: "quarantined",
      last_error: lastError,
    });
    db.run(
      "UPDATE import_jobs SET stage = ?, integrity_checked_at = '2026-11-01 00:00:00' WHERE dataset_id = ?",
      [stage, id],
    );
  }
  const row = (db: Database, id: string) =>
    db
      .prepare(
        "SELECT status, last_error, integrity_checked_at, next_retry_at FROM import_jobs WHERE dataset_id = ?",
      )
      .get(id) as {
      status: string;
      last_error: string | null;
      integrity_checked_at: string | null;
      next_retry_at: string | null;
    };

  test("reached_complete goes back through the verify path, never straight to complete", async () => {
    const db = freshDb();
    quarantined(db, "on000001", "prepare", "quarantined: reached_complete");
    const r = await recoverQuarantinedImports(realD1(db), { now: NOW, discovered: null });
    expect(r.toVerify).toBe(1);
    expect(row(db, "on000001")).toEqual({
      status: "incomplete",
      last_error: "quarantined: reached_complete",
      integrity_checked_at: null,
      next_retry_at: "2026-12-03 12:00:00",
    });
    // The daily engine reads the bucket for it before anything else.
    expect(
      (
        db.prepare(IMPORT_RETRY_CANDIDATES_QUERY).all("2026-12-03 12:00:00", 25) as {
          dataset_id: string;
        }[]
      ).map((c) => c.dataset_id),
    ).toEqual(["on000001"]);
  });

  test("a prepare or copy failure with no failure line enters the retry lane; a finalize one is left to ADR 0156", async () => {
    const db = freshDb();
    quarantined(
      db,
      "on000002",
      "prepare",
      "prepare failed with no CLI failure line captured (see run log)",
    );
    quarantined(
      db,
      "on000003",
      "copy",
      "copy failed with no CLI failure line captured (see run log)",
    );
    quarantined(db, "on000004", "copy", "quarantined: unambiguous_orphan");
    quarantined(db, "on000005", "finalize", "quarantined: unambiguous_orphan");
    const r = await recoverQuarantinedImports(realD1(db), { now: NOW, discovered: null });
    expect(r.toRetry).toBe(3);
    expect(
      ["on000002", "on000003", "on000004", "on000005"].map((id) => row(db, id).status),
    ).toEqual(["failed", "failed", "failed", "quarantined"]);
  });

  test("a copy OpenNeuro refused is listed upstream, waits the base back-off, and is never fast", async () => {
    const db = freshDb();
    quarantined(db, "on009133", "copy", REFUSED_COPY_LINE);
    const r = await recoverQuarantinedImports(realD1(db), { now: NOW, discovered: null });
    expect(r.upstreamRefused).toBe(1);
    const after = row(db, "on009133");
    expect(after.status).toBe("quarantined");
    expect(after.next_retry_at).toBe("2026-12-03 18:00:00");
    expect(
      after.last_error?.startsWith(`${REFUSED_COPY_LINE}; ${OPENNEURO_UPSTREAM_MARKER} `),
    ).toBe(true);
    const daily = (at: string) =>
      (db.prepare(IMPORT_RETRY_CANDIDATES_QUERY).all(at, 25) as { dataset_id: string }[]).map(
        (c) => c.dataset_id,
      );
    const fast = (at: string, cut: string) =>
      (db.prepare(FAST_FIRST_RETRY_QUERY).all(at, 25, cut) as { dataset_id: string }[]).map(
        (c) => c.dataset_id,
      );
    expect(daily("2026-12-03 12:00:00")).toEqual([]);
    expect(daily("2026-12-03 18:00:00")).toEqual(["on009133"]);
    // Failed long ago and never retried, so only the refusal keeps it out of the fast lane.
    db.run(
      "UPDATE import_jobs SET completed_at = '2026-12-01 00:00:00', updated_at = '2026-12-01 00:00:00' WHERE dataset_id = 'on009133'",
    );
    expect(daily("2026-12-04 00:00:00")).toEqual(["on009133"]);
    expect(fast("2026-12-04 00:00:00", "2026-12-03 23:30:00")).toEqual([]);
  });

  test("the refused-copy read takes the legacy text and the status-naming texts, and marks no 5xx", async () => {
    // `curl -sfS` (from nemar-cli #2641 on) names the anonymous status where `curl -sf` wrote
    // "curl exit 22". Rows of either text must reach the pass through the SQL read and be
    // decided by the text rule; a 503 on the anonymous read is not a refusal.
    const signed =
      "server-side failed (fatal error: An error occurred (403) when calling the HeadObject operation: Forbidden)";
    const copyLine = (fallback: string) =>
      `[copy 1/8] 1 of 9 files failed SHA256E-s1--a.edf: ${signed}; fallback failed (${fallback})`;
    const db = freshDb();
    quarantined(db, "on000021", "copy", copyLine("curl exit 22"));
    quarantined(
      db,
      "on000022",
      "copy",
      copyLine("curl: (22) The requested URL returned error: 403"),
    );
    quarantined(
      db,
      "on000023",
      "copy",
      copyLine("curl: (22) The requested URL returned error: 404"),
    );
    quarantined(
      db,
      "on000024",
      "copy",
      copyLine("curl: (22) The requested URL returned error: 503"),
    );
    const read = (
      db.prepare(QUARANTINE_RECOVERY_CANDIDATES_QUERY).all() as { dataset_id: string }[]
    ).map((c) => c.dataset_id);
    expect(read).toEqual(["on000021", "on000022", "on000023", "on000024"]);

    const r = await recoverQuarantinedImports(realD1(db), { now: NOW, discovered: null });
    expect(r).toEqual({ toVerify: 0, toRetry: 0, notFoundUpstream: 0, upstreamRefused: 3 });
    for (const id of ["on000021", "on000022", "on000023"]) {
      const after = row(db, id);
      expect(after.status).toBe("quarantined");
      expect(after.last_error).toContain(`; ${UPSTREAM_OBJECT_REFUSAL_NOTE}`);
      expect(after.next_retry_at).toBe("2026-12-03 18:00:00");
    }
    // The 503 row is untouched: no marker, no refusal phrase, listed for a person.
    expect(row(db, "on000024")).toMatchObject({
      status: "quarantined",
      last_error: copyLine("curl: (22) The requested URL returned error: 503"),
      next_retry_at: null,
    });
  });

  test("not_found_dataset waits for discovery; then listed -> retried, absent -> noted", async () => {
    const db = freshDb();
    quarantined(db, "on000006", "prepare", "quarantined: not_found_dataset");
    quarantined(db, "on000007", "prepare", "quarantined: not_found_dataset");
    const none = await recoverQuarantinedImports(realD1(db), { now: NOW, discovered: null });
    expect(none).toEqual({ toVerify: 0, toRetry: 0, notFoundUpstream: 0, upstreamRefused: 0 });
    const r = await recoverQuarantinedImports(realD1(db), {
      now: NOW,
      discovered: {
        listed: new Set(["ds000006"]),
        unsettled: new Set(),
        countsExact: true,
        unresolvedErrors: 0,
      },
    });
    expect(r).toEqual({ toVerify: 0, toRetry: 1, notFoundUpstream: 1, upstreamRefused: 0 });
    expect(row(db, "on000006").status).toBe("failed");
    expect(row(db, "on000007")).toMatchObject({
      status: "quarantined",
      last_error:
        "quarantined: not_found_dataset (not listed by OpenNeuro's in-scope discovery on 2026-12-03)",
    });
  });

  test("upstream, mirror-lag and specific quarantines stay; each decision is made once, at most `limit` a pass", async () => {
    const db = freshDb();
    quarantined(db, "on000008", "prepare", `${OPENNEURO_UPSTREAM_MARKER} not anonymously readable`);
    quarantined(
      db,
      "on000009",
      "prepare",
      `${OPENNEURO_MIRROR_LAG_MARKER} ds000009: 1.0.0 not mirrored`,
    );
    quarantined(db, "on000010", "prepare", "[nemar-import-scrub] refused: unreadable header");
    quarantined(db, "on000011", "prepare", "quarantined: has_doi");
    for (const id of ["on000012", "on000013", "on000014"]) {
      quarantined(db, id, "copy", "copy failed with no CLI failure line captured (see run log)");
    }
    const first = await recoverQuarantinedImports(realD1(db), {
      now: NOW,
      discovered: null,
      limit: 2,
    });
    expect(first.toRetry).toBe(2);
    const second = await recoverQuarantinedImports(realD1(db), {
      now: NOW,
      discovered: null,
      limit: 2,
    });
    expect(second.toRetry).toBe(1);
    // A recovered job that fails the same way again is not recovered a second time.
    db.run("UPDATE import_jobs SET status = 'quarantined' WHERE dataset_id = 'on000012'");
    const third = await recoverQuarantinedImports(realD1(db), { now: NOW, discovered: null });
    expect(third).toEqual({ toVerify: 0, toRetry: 0, notFoundUpstream: 0, upstreamRefused: 0 });
    expect(
      ["on000008", "on000009", "on000010", "on000011", "on000012"].map((id) => row(db, id).status),
    ).toEqual(["quarantined", "quarantined", "quarantined", "quarantined", "quarantined"]);
    const decisions = db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?")
      .get(QUARANTINE_RECOVERED_ACTION) as { n: number };
    expect(decisions.n).toBe(3);
  });
});

describe("stampMaintainerNotified (real D1) -- the #969 placeholder/bind fix", () => {
  test("stamps exactly the given ids when they are a strict SUBSET of a larger candidate set", async () => {
    // Reproduces the exact shape of the bug: sendMaintainerReportIfDue is
    // called with a candidates array, but only a subset (`due`) is still
    // eligible after the maintainer_notified_at IS NULL filter. Passing a
    // shorter `datasetIds` than some OTHER, larger array's placeholder count
    // is exactly what threw "wrong number of parameter bindings" before the
    // fix; here the function's own placeholder count always matches its own
    // argument, so this must not throw.
    const db = freshDb();
    insertJob(db, { dataset_id: "on000001" });
    insertJob(db, { dataset_id: "on000002" });
    insertJob(db, { dataset_id: "on000003" });

    await expect(stampMaintainerNotified(realD1(db), ["on000002"])).resolves.toBeUndefined();

    const rows = db
      .prepare("SELECT dataset_id, maintainer_notified_at FROM import_jobs ORDER BY dataset_id")
      .all() as { dataset_id: string; maintainer_notified_at: string | null }[];
    expect(rows.find((r) => r.dataset_id === "on000001")?.maintainer_notified_at).toBeNull();
    expect(rows.find((r) => r.dataset_id === "on000002")?.maintainer_notified_at).not.toBeNull();
    expect(rows.find((r) => r.dataset_id === "on000003")?.maintainer_notified_at).toBeNull();
  });

  test("empty array is a no-op (does not run a malformed IN () query)", async () => {
    const db = freshDb();
    insertJob(db, { dataset_id: "on000001" });
    await expect(stampMaintainerNotified(realD1(db), [])).resolves.toBeUndefined();
    const row = db
      .prepare("SELECT maintainer_notified_at FROM import_jobs WHERE dataset_id = ?")
      .get("on000001") as { maintainer_notified_at: string | null };
    expect(row.maintainer_notified_at).toBeNull();
  });
});

describe("sendMaintainerReportIfDue (real D1, no email network)", () => {
  test("skips the maintainer report without EMAIL and retries it with EMAIL", async () => {
    using db = freshDb();
    const datasetId = "on000001";
    const sourceId = "ds000001";
    const recipient = "maintainer@example.test";
    insertJob(db, {
      dataset_id: datasetId,
      source_id: sourceId,
      status: "quarantined",
      blocklisted: 1,
    });
    const env = {
      DB: realD1(db),
      ENVIRONMENT: "production",
      FROM_EMAIL: "NEMAR <noreply@example.test>",
      OPENNEURO_MAINTAINER_EMAIL_ENABLED: "true",
      OPENNEURO_SUPPORT_EMAIL: recipient,
      EMAIL: undefined,
    } as Bindings;
    const candidates = [{ datasetId, sourceId }];
    const stamp = db.query("SELECT maintainer_notified_at FROM import_jobs WHERE dataset_id = ?");

    await withMailCapture(async (sent) => {
      const errors = spyOn(console, "error").mockImplementation(() => {});
      try {
        await sendMaintainerReportIfDue(env, candidates);
        expect(errors.mock.calls).toContainEqual([
          "[import-retry] maintainer report send skipped: the EMAIL send_email binding is not configured",
        ]);
        expect(errors.mock.calls.map(([message]) => message)).not.toContain(
          "[import-retry] maintainer report send failed:",
        );
      } finally {
        errors.mockRestore();
      }
      expect(sent).toHaveLength(0);
      expect(stamp.get(datasetId)).toEqual({ maintainer_notified_at: null });

      await sendMaintainerReportIfDue({ ...env, EMAIL: CAPTURE_EMAIL }, candidates);
      expect(sent).toMatchObject([
        { to: recipient, subject: "NEMAR: 1 OpenNeuro dataset(s) appear inaccessible" },
      ]);
      expect(stamp.get(datasetId)).toEqual({ maintainer_notified_at: expect.any(String) });
    });
  });

  test("mixed batch (one already-notified, one new): filters correctly, no throw, nothing stamped when the flag is unset", async () => {
    const db = freshDb();
    insertJob(db, {
      dataset_id: "on000001",
      source_id: "ds000001",
      status: "quarantined",
      blocklisted: 1,
      maintainer_notified_at: null, // due
    });
    insertJob(db, {
      dataset_id: "on000002",
      source_id: "ds000002",
      status: "quarantined",
      blocklisted: 1,
      maintainer_notified_at: "2026-07-01 00:00:00", // already notified -- must be excluded
    });

    const env = {
      DB: realD1(db),
      // OPENNEURO_MAINTAINER_EMAIL_ENABLED left unset: dry run, never reaches
      // the network send.
    } as unknown as Bindings;

    await expect(
      sendMaintainerReportIfDue(env, [
        { datasetId: "on000001", sourceId: "ds000001" },
        { datasetId: "on000002", sourceId: "ds000002" },
      ]),
    ).resolves.toBeUndefined();

    const rows = db
      .prepare("SELECT dataset_id, maintainer_notified_at FROM import_jobs ORDER BY dataset_id")
      .all() as { dataset_id: string; maintainer_notified_at: string | null }[];
    // Dry run: neither row is stamped -- on000002 was already stamped from an
    // earlier cycle and must stay untouched (still non-null, unchanged), and
    // on000001 must stay NULL (not silently marked "notified" without a send).
    expect(rows.find((r) => r.dataset_id === "on000001")?.maintainer_notified_at).toBeNull();
    expect(rows.find((r) => r.dataset_id === "on000002")?.maintainer_notified_at).toBe(
      "2026-07-01 00:00:00",
    );

    const audit = db
      .prepare("SELECT details FROM audit_log WHERE action = 'import_maintainer_report_computed'")
      .get() as { details: string } | undefined;
    expect(audit).toBeDefined();
    const details = JSON.parse(audit?.details ?? "{}");
    expect(details.decision).toBe("dry_run");
    // Only the still-due dataset (on000001) is in the computed report --
    // on000002 was already filtered out by maintainer_notified_at IS NULL.
    expect(details.datasets).toEqual(["on000001"]);
  });

  test("all candidates already notified: no-op, no audit row", async () => {
    const db = freshDb();
    insertJob(db, {
      dataset_id: "on000001",
      maintainer_notified_at: "2026-07-01 00:00:00",
    });

    const env = { DB: realD1(db) } as unknown as Bindings;
    await sendMaintainerReportIfDue(env, [{ datasetId: "on000001", sourceId: "ds000001" }]);

    const audit = db
      .prepare(
        "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'import_maintainer_report_computed'",
      )
      .get() as { n: number };
    expect(audit.n).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// ADR 0158 round 2: the claim, the attempt in progress, the daily budget, #2161
// ---------------------------------------------------------------------------

/** GitHub stand-in: the queue's depth, the org copy of the workflow, and dispatches. */
const gh = {
  queued: 0,
  orgGroup: true,
  dispatchAnswers: [] as number[],
  sent: [] as string[],
};
let ghServer: ReturnType<typeof Bun.serve>;
let ghBase = "";
beforeAll(() => {
  ghServer = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/repos/nemarDatasets/.github/actions/runs") {
        return Response.json({ total_count: gh.queued, workflow_runs: [] });
      }
      if (url.pathname === "/nemarDatasets/.github/main/.github/workflows/onboard-openneuro.yml") {
        return new Response(
          `concurrency:\n  group: ${gh.orgGroup ? PER_DATASET_CONCURRENCY_GROUP : "onboard-openneuro-${{ github.ref }}"}\n`,
        );
      }
      if (req.method === "POST" && url.pathname === "/repos/nemarDatasets/.github/dispatches") {
        const status = gh.dispatchAnswers.shift() ?? 204;
        const body = (await req.json()) as { client_payload: { openneuro_ids: string } };
        if (status !== 204) return new Response("refused", { status });
        gh.sent.push(body.client_payload.openneuro_ids);
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  ghBase = `http://127.0.0.1:${ghServer.port}`;
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = ghBase;
});
afterAll(() => {
  Reflect.deleteProperty(globalThis as { NEMAR_GITHUB_API_URL?: string }, "NEMAR_GITHUB_API_URL");
  ghServer.stop(true);
});
function resetGh(): void {
  gh.queued = 0;
  gh.orgGroup = true;
  gh.dispatchAnswers = [];
  gh.sent = [];
}
const retryEnv = (db: Database) =>
  ({
    DB: realD1(db),
    ENVIRONMENT: "production",
    GITHUB_ADMIN_PAT: "test-pat",
    GITHUB_RAW_BASE: ghBase,
  }) as unknown as Bindings;
const at = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d+Z$/, "");

function failedJob(db: Database, id: string, failedAtMs: number, status = "failed"): void {
  insertJob(db, {
    dataset_id: id,
    source_id: `ds${id.slice(2)}`,
    status,
    last_error:
      status === "quarantined"
        ? `${OPENNEURO_MIRROR_LAG_MARKER} ds${id.slice(2)}: 1.0.0 not on the mirror yet`
        : "copy failed with no CLI failure line captured (see run log)",
    updated_at: at(failedAtMs),
  });
  db.run("UPDATE import_jobs SET completed_at = ? WHERE dataset_id = ?", [at(failedAtMs), id]);
}

describe("a retry is claimed before it is sent: the daily sweep and the fast first retry never both send", () => {
  test.each(["failed", "incomplete"])(
    "an engine retry of a %s job can post its unchecked record",
    async (status) => {
      resetGh();
      using db = freshDb();
      const now = Date.now();
      const id = "on000001";
      failedJob(db, id, now - 60 * 60 * 1000, status);
      const rows = db.prepare(IMPORT_RETRY_CANDIDATES_QUERY).all(at(now), 25) as never[];
      const inputs = rows.map((r) => retryCandidateInput(r, { complete: false }, now));
      const env = { ...retryEnv(db), NEMAR_WEBHOOK_TOKEN: "test-attestation-token" };
      expect((await runDailyRetryTick(env, inputs, now)).dispatched).toBe(1);
      expect(gh.sent).toEqual(["ds000001"]);

      const state = db.prepare(
        "SELECT status, stage, attempt_started_at, last_error FROM import_jobs WHERE dataset_id = ?",
      );
      const before = state.get(id);
      expect(before).toMatchObject({ status, attempt_started_at: expect.any(String) });
      const app = new Hono();
      app.route("/webhooks", webhooks);
      const recordings = [
        {
          path: "sub-01/meg/sub-01_task-rest_meg.fif",
          key: "WORM-s5-m17--recording.fif",
          word: "fif-corrupt",
        },
      ];
      const response = await app.request(
        "/webhooks/import-state",
        {
          method: "POST",
          headers: {
            "X-Webhook-Token": env.NEMAR_WEBHOOK_TOKEN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            dataset_id: id,
            source: "openneuro",
            source_id: "ds000001",
            stage: "prepare",
            status: "preparing",
            scrub_unchecked: recordings,
            scrub_unchecked_total: 1,
          }),
        },
        env,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ scrub_unchecked_recorded: true });
      expect(state.get(id)).toEqual(before);
      expect(
        db
          .prepare(
            "SELECT scrub_unchecked, scrub_unchecked_total FROM import_jobs WHERE dataset_id = ?",
          )
          .get(id),
      ).toEqual({ scrub_unchecked: JSON.stringify(recordings), scrub_unchecked_total: 1 });
    },
  );

  test("the daily sweep's stale read loses to the fast first retry's claim", async () => {
    resetGh();
    const db = freshDb();
    const now = Date.now();
    failedJob(db, "on000001", now - 60 * 60 * 1000);
    const read = db.prepare(IMPORT_RETRY_CANDIDATES_QUERY).all(at(now), 25) as never[];
    expect(read).toHaveLength(1);
    const fast = await runFastFirstRetries(retryEnv(db), { now, budget: 5 });
    expect(fast.dispatched).toBe(1);
    const daily = await runDailyRetryTick(
      retryEnv(db),
      read.map((r) => retryCandidateInput(r, { complete: false }, now)),
      now,
    );
    expect(daily.dispatched).toBe(0);
    expect(gh.sent).toEqual(["ds000001"]);
  });

  test("and the fast first retry's stale read loses to the daily sweep's claim", async () => {
    resetGh();
    const db = freshDb();
    const now = Date.now();
    failedJob(db, "on000001", now - 60 * 60 * 1000);
    const read = db.prepare(IMPORT_RETRY_CANDIDATES_QUERY).all(at(now), 25) as never[];
    const inputs = read.map((r) => retryCandidateInput(r, { complete: false }, now));
    const daily = await runDailyRetryTick(retryEnv(db), inputs, now);
    expect(daily.dispatched).toBe(1);
    const again = await runDailyRetryTick(retryEnv(db), inputs, now);
    expect(again.dispatched).toBe(0);
    const fast = await runFastFirstRetries(retryEnv(db), { now, budget: 5 });
    expect(fast.dispatched).toBe(0);
    expect(gh.sent).toEqual(["ds000001"]);
  });
});

describe("a lane's stale read loses to a lease taken since", () => {
  test("the tick leased the dataset after the sweep read it: the claim refuses, nothing is sent", async () => {
    resetGh();
    const db = freshDb();
    const now = Date.now();
    failedJob(db, "on000001", now - 8 * 3600_000);
    const inputs = (db.prepare(IMPORT_RETRY_CANDIDATES_QUERY).all(at(now), 25) as never[]).map(
      (r) => retryCandidateInput(r, { complete: false }, now),
    );
    db.prepare("INSERT INTO audit_log (action, resource_id, details) VALUES (?, ?, ?)").run(
      AUTO_IMPORT_DISPATCH_ACTION,
      "ds000001",
      JSON.stringify({ dispatched_until: at(now + 3 * 3600_000) }),
    );
    const r = await runDailyRetryTick(retryEnv(db), inputs, now);
    expect(r.dispatched).toBe(0);
    expect(gh.sent).toEqual([]);
  });
});

describe("a job whose attempt started after its failure is in neither lane", () => {
  test("for six hours after that start; then a lost dispatch is retried", () => {
    const db = freshDb();
    insertJob(db, { dataset_id: "on000001", status: "failed" });
    db.run(
      `UPDATE import_jobs SET completed_at = '2026-07-19 20:00:00',
                              attempt_started_at = '2026-07-19 22:00:00'
        WHERE dataset_id = 'on000001'`,
    );
    const ids = (now: string) =>
      (db.prepare(IMPORT_RETRY_CANDIDATES_QUERY).all(now, 25) as { dataset_id: string }[]).map(
        (r) => r.dataset_id,
      );
    expect(ids("2026-07-20 03:59:59")).toEqual([]);
    expect(ids("2026-07-20 04:00:01")).toEqual(["on000001"]);
  });
});

describe("the daily sweep keeps to the dispatch budget", () => {
  function three(db: Database, now: number): RetryCandidateInput[] {
    for (const id of ["on000001", "on000002", "on000003"]) failedJob(db, id, now - 8 * 3600_000);
    return (db.prepare(IMPORT_RETRY_CANDIDATES_QUERY).all(at(now), 25) as never[]).map((r) =>
      retryCandidateInput(r, { complete: false }, now),
    );
  }

  test("39 queued leave room for one; the old org copy allows one", async () => {
    resetGh();
    gh.queued = 39;
    const db = freshDb();
    const now = Date.now();
    expect((await runDailyRetryTick(retryEnv(db), three(db, now), now)).dispatched).toBe(1);
    resetGh();
    gh.orgGroup = false;
    const db2 = freshDb();
    expect((await runDailyRetryTick(retryEnv(db2), three(db2, now), now)).dispatched).toBe(1);
  });

  test("a running back-off sends nothing; a 429 stops the sweep and backs off", async () => {
    resetGh();
    gh.dispatchAnswers = [429];
    const db = freshDb();
    const now = Date.now();
    const inputs = three(db, now);
    const first = await runDailyRetryTick(retryEnv(db), inputs, now);
    expect(first.dispatched).toBe(0);
    const state = readBackoffState(db.query(AUTO_IMPORT_BACKOFF_STATE_QUERY).get() as never);
    expect(state.lastMinutes).toBe(15);
    const during = await runDailyRetryTick(
      retryEnv(db),
      (db.prepare(IMPORT_RETRY_CANDIDATES_QUERY).all(at(now), 25) as never[]).map((r) =>
        retryCandidateInput(r, { complete: false }, now),
      ),
      now + 60_000,
    );
    expect(during.dispatched).toBe(0);
    expect(gh.sent).toEqual([]);
  });
});

describe("a retried quarantine records its run's own failure (#2161)", () => {
  test("the claim moves it to failed, so the annex-uuid conflict lands and ends the retries", async () => {
    resetGh();
    const db = freshDb();
    const now = Date.now();
    insertJob(db, {
      dataset_id: "on009082",
      source_id: "ds009082",
      status: "quarantined",
      last_error: `${OPENNEURO_UPSTREAM_MARKER} [nemar-identifier-scrub] refused: header-unreadable`,
      updated_at: at(now - 3600_000),
    });
    db.run("UPDATE import_jobs SET completed_at = ? WHERE dataset_id = 'on009082'", [
      at(now - 3600_000),
    ]);
    const fast = await runFastFirstRetries(retryEnv(db), { now, budget: 5 });
    expect(fast.dispatched).toBe(1);
    expect(
      (
        db.prepare("SELECT status FROM import_jobs WHERE dataset_id = 'on009082'").get() as {
          status: string;
        }
      ).status,
    ).toBe("failed");

    const app = new Hono();
    app.route("/webhooks", webhooks);
    const pending: Promise<unknown>[] = [];
    const conflict = `${NEMAR_ANNEX_UUID_CONFLICT_MARKER} the bucket's annex-uuid is not the remote the dataset's git-annex branch records (branch none)`;
    const res = await app.request(
      "/webhooks/import-state",
      {
        method: "POST",
        headers: { "X-Webhook-Token": "tok", "Content-Type": "application/json" },
        body: JSON.stringify({
          dataset_id: "on009082",
          source: "openneuro",
          source_id: "ds009082",
          stage: "prepare",
          status: "failed",
          error_message: conflict,
          workflow_run_url: "https://github.com/nemarDatasets/.github/actions/runs/3",
        }),
      },
      { DB: realD1(db), NEMAR_WEBHOOK_TOKEN: "tok", ENVIRONMENT: "test" } as never,
      { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as never,
    );
    expect(res.status).toBe(200);
    await Promise.allSettled(pending);
    const job = db
      .prepare("SELECT status, last_error FROM import_jobs WHERE dataset_id = 'on009082'")
      .get() as { status: string; last_error: string };
    expect(job).toEqual({ status: "quarantined", last_error: conflict });
    // No upstream marker any more: neither lane re-sends it.
    expect(db.prepare(IMPORT_RETRY_CANDIDATES_QUERY).all(at(now + 7 * 86400_000), 25)).toEqual([]);
  });
});

describe("the recovery read cannot be starved by jobs it leaves alone", () => {
  test("501 specific quarantines older than one reached_complete do not hide it", async () => {
    const db = freshDb();
    for (let i = 0; i < 501; i++) {
      insertJob(db, {
        dataset_id: `on5${String(i).padStart(5, "0")}`,
        status: "quarantined",
        last_error: "[nemar-import-scrub] refused: unreadable header",
        updated_at: "2026-01-01 00:00:00",
      });
    }
    insertJob(db, {
      dataset_id: "on000001",
      status: "quarantined",
      last_error: "quarantined: reached_complete",
      updated_at: "2026-06-01 00:00:00",
    });
    const r = await recoverQuarantinedImports(realD1(db), {
      now: Date.parse("2026-12-03T12:00:00Z"),
      discovered: null,
    });
    expect(r.toVerify).toBe(1);
  });
});

describe("the claim takes only a job still in a retry status", () => {
  test("a manual import that moved the job to preparing after the read is not sent again", async () => {
    resetGh();
    const db = freshDb();
    const now = Date.now();
    failedJob(db, "on000001", now - 8 * 3600_000);
    const inputs = (db.prepare(IMPORT_RETRY_CANDIDATES_QUERY).all(at(now), 25) as never[]).map(
      (r) => retryCandidateInput(r, { complete: false }, now),
    );
    // What POST /admin/datasets/import's seed does when an operator starts the import meanwhile.
    db.run(
      "UPDATE import_jobs SET status = 'preparing', stage = 'prepare', last_error = NULL WHERE dataset_id = 'on000001'",
    );
    const r = await runDailyRetryTick(retryEnv(db), inputs, now);
    expect(r.dispatched).toBe(0);
    expect(gh.sent).toEqual([]);
  });
});

describe("a retried quarantine mails the admins only for a new cause (through the import-state callback)", () => {
  const ADMIN = "retryadmin@example.org";
  async function retryThenFail(errorMessage: string): Promise<string[]> {
    resetGh();
    const db = freshDb();
    const now = Date.now();
    db.run(
      `INSERT INTO users (username, email, password_hash, status, role, email_verified)
       VALUES ('retryadmin', ?, 'x', 'approved', 'admin', 1)`,
      [ADMIN],
    );
    insertJob(db, {
      dataset_id: "on009082",
      source_id: "ds009082",
      status: "quarantined",
      last_error: `${OPENNEURO_UPSTREAM_MARKER} OpenNeuro objects not anonymously readable`,
      updated_at: at(now - 3600_000),
    });
    db.run("UPDATE import_jobs SET completed_at = ? WHERE dataset_id = 'on009082'", [
      at(now - 3600_000),
    ]);
    expect((await runFastFirstRetries(retryEnv(db), { now, budget: 5 })).dispatched).toBe(1);
    return withMailCapture(async (mailed) => {
      const app = new Hono();
      app.route("/webhooks", webhooks);
      const pending: Promise<unknown>[] = [];
      const res = await app.request(
        "/webhooks/import-state",
        {
          method: "POST",
          headers: { "X-Webhook-Token": "tok", "Content-Type": "application/json" },
          body: JSON.stringify({
            dataset_id: "on009082",
            source: "openneuro",
            source_id: "ds009082",
            stage: "prepare",
            status: "failed",
            error_message: errorMessage,
            workflow_run_url: "https://github.com/nemarDatasets/.github/actions/runs/4",
          }),
        },
        {
          DB: realD1(db),
          NEMAR_WEBHOOK_TOKEN: "tok",
          ENVIRONMENT: "test",
          DEV_ADMIN_NOTIFICATIONS: "1",
          DEV_EMAIL_ALLOWLIST: ADMIN,
          EMAIL: CAPTURE_EMAIL,
        } as never,
        {
          waitUntil: (p: Promise<unknown>) => pending.push(p),
          passThroughOnException() {},
        } as never,
      );
      expect(res.status).toBe(200);
      await Promise.allSettled(pending);
      return subjects(mailed).filter((subject) => subject.startsWith("NEMAR import quarantined"));
    });
  }

  test("upstream again after an upstream quarantine: no mail", async () => {
    expect(
      await retryThenFail(
        `${OPENNEURO_UPSTREAM_MARKER} OpenNeuro objects not anonymously readable`,
      ),
    ).toEqual([]);
  });

  test("an annex-uuid conflict on the retry: one mail", async () => {
    expect(
      await retryThenFail(
        `${NEMAR_ANNEX_UUID_CONFLICT_MARKER} bucket annex-uuid belongs to another remote`,
      ),
    ).toEqual(["NEMAR import quarantined: on009082"]);
  });
});
