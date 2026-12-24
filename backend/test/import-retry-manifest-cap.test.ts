/**
 * Every manifest read of the daily invocation is capped (#3300): the import retry engine's three
 * lanes and the import-failure issue sweep pass SCHEDULED_VERSION_READ, a manifest over
 * SCHEDULED_MANIFEST_MAX_BYTES reads as unknown (never complete, never incomplete) and is reported
 * as `manifest_too_large` with its byte size, and a lane's row is claimed before its read, so a
 * refused row, or a read that ends the run, cannot hold the front of its lane.
 *
 * The reads are the real ones (`verifyDatasetVersionS3`) against a local S3 stand-in, which the
 * read honors outside production only. The engine's lanes run in production only, so each is given
 * the read as its dependency: the real read, over the stand-in, called with the limits the lane
 * passes. Nothing else is replaced.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Server } from "bun";
import {
  SCHEDULED_MANIFEST_MAX_BYTES,
  verifyDatasetVersionS3,
} from "../src/services/import-integrity";
import {
  IMPORT_FAILURE_ISSUE_LABEL,
  importFailureIssueTitle,
} from "../src/services/import-issue-identity";
import { runImportIssueSweep } from "../src/services/import-issue-sweep";
import {
  type ScheduledVerify,
  VERIFY_CLAIM_DEFER_MS,
  reclassifyCompleteRows,
  sweepImportRetries,
  verifyClaimedRow,
} from "../src/services/import-retry";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

const ID = "on000701";
const ANNEX_KEY = "SHA256E-s5--abc.edf";
const MANIFEST = `{"files":{"sub-01/eeg/a.edf":{"key":"${ANNEX_KEY}","size":5}}}`;

/** A VALID one-file manifest (whitespace pads it) one byte over the cap: read and parsed, it would
 *  find its one file present, so only the cap tells the two outcomes apart. */
const OVER_CAP = MANIFEST.padEnd(SCHEDULED_MANIFEST_MAX_BYTES + 1, " ");

let s3: Server;
let db: Database;
/** What the manifest GET answers. */
let manifest: () => Response;
/** Called when the manifest GET arrives, before it answers. */
let onManifestRead: (() => void) | undefined;

beforeAll(() => {
  s3 = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Contents><Key>${prefix}${ANNEX_KEY}</Key><Size>5</Size></Contents><IsTruncated>false</IsTruncated></ListBucketResult>`,
        );
      }
      if (/^\/[^/]+\/version\/v1\.0\.0\.json$/.test(url.pathname)) {
        onManifestRead?.();
        return manifest();
      }
      return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
    },
  });
});

afterAll(() => {
  s3.stop(true);
});

beforeEach(() => {
  db = freshDb();
  manifest = () => new Response(MANIFEST);
  onManifestRead = undefined;
  db.run(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, latest_version_doi)
     VALUES (?, ?, 1, ?, 0, ?)`,
    [ID, ID, `nemarDatasets/${ID}`, `10.82901/nemar.${ID}.v1.0.0`],
  );
});

/** The over-cap manifest, sent with its Content-Length as S3 sends one. */
const overCap = () =>
  new Response(OVER_CAP, { headers: { "content-length": String(OVER_CAP.length) } });

/** The real bucket read, over the stand-in, with whatever limits the lane passes. */
const realRead: ScheduledVerify = (_env, datasetId, version, limits) =>
  verifyDatasetVersionS3(
    {
      DB: realD1(db),
      ENVIRONMENT: "development",
      S3_BUCKET: "nemar",
      AWS_REGION: "us-east-2",
      AWS_ACCESS_KEY_ID: "test-access-key",
      AWS_SECRET_ACCESS_KEY: "test-secret-key",
      S3_ENDPOINT_URL: `http://127.0.0.1:${s3.port}`,
    } as Bindings,
    datasetId,
    version,
    limits,
  );

const prod = () => ({ DB: realD1(db), ENVIRONMENT: "production" }) as unknown as Bindings;

function job(status: string, extra = ""): void {
  db.run(
    `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status${extra ? ", next_retry_at" : ""})
     VALUES (?, 'openneuro', 'ds000701', 'finalize', ?${extra ? ", ?" : ""})`,
    extra ? [ID, status, extra] : [ID, status],
  );
}

const jobRow = () =>
  db
    .query(
      "SELECT status, integrity_checked_at, next_retry_at FROM import_jobs WHERE dataset_id = ?",
    )
    .get(ID) as {
    status: string;
    integrity_checked_at: string | null;
    next_retry_at: string | null;
  };

const dataComplete = () =>
  (
    db.query("SELECT data_complete FROM datasets WHERE dataset_id = ?").get(ID) as {
      data_complete: number | null;
    }
  ).data_complete;

describe("the reclassify lane", () => {
  test("a manifest over the cap is unknown: the row stays complete and claimed, the dataset unstamped", async () => {
    job("complete");
    manifest = overCap;
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await reclassifyCompleteRows(prod(), 10, { verify: realRead });
      expect(result).toEqual({ checked: 1, reclassified: 0 });
      expect(
        errors.mock.calls.some((c) =>
          String(c[0]).includes(
            `manifest_too_large: ${ID}@1.0.0 manifest is ${OVER_CAP.length} bytes`,
          ),
        ),
      ).toBe(true);
    } finally {
      errors.mockRestore();
    }
    const row = jobRow();
    expect(row.status).toBe("complete");
    // Claimed, so it leaves the lane instead of holding its front on every tick.
    expect(row.integrity_checked_at).not.toBeNull();
    // Never complete, never incomplete: the catalog is not stamped from a read that did not happen.
    expect(dataComplete()).toBeNull();
  });

  test("the check stamp is claimed before the manifest is read", async () => {
    job("complete");
    let atRead: string | null | undefined;
    onManifestRead = () => {
      atRead = jobRow().integrity_checked_at;
    };
    await reclassifyCompleteRows(prod(), 10, { verify: realRead });
    expect(atRead).not.toBeNull();
    expect(atRead).toBeDefined();
    // The read answered complete: settled, the catalog stamped.
    expect(dataComplete()).toBe(1);
  });

  test("a read that fails releases the claim: the row is a candidate again", async () => {
    job("complete");
    manifest = () => new Response("<Error/>", { status: 500 });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await reclassifyCompleteRows(prod(), 10, { verify: realRead })).toEqual({
        checked: 1,
        reclassified: 0,
      });
    } finally {
      errors.mockRestore();
    }
    expect(jobRow().integrity_checked_at).toBeNull();
  });
});

describe("the retry and blocklist lanes' claimed read", () => {
  const NOW = Date.parse("2026-12-18T03:00:00Z");
  const CLAIM = new Date(NOW + VERIFY_CLAIM_DEFER_MS).toISOString().replace("T", " ").slice(0, 19);
  const PAST = "2026-12-01 00:00:00";

  test("next_retry_at is claimed before the read and restored after an answer", async () => {
    job("incomplete", PAST);
    let atRead: string | null | undefined;
    onManifestRead = () => {
      atRead = jobRow().next_retry_at;
    };
    const verified = await verifyClaimedRow(prod(), ID, NOW, "verify", realRead);
    expect(atRead).toBe(CLAIM);
    expect(verified?.complete).toBe(true);
    expect(jobRow().next_retry_at).toBe(PAST);
  });

  test("a manifest over the cap is undecided and keeps the claim", async () => {
    job("incomplete", PAST);
    manifest = overCap;
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await verifyClaimedRow(prod(), ID, NOW, "verify", realRead)).toBeNull();
      expect(
        errors.mock.calls.some((c) =>
          String(c[0]).includes(
            `manifest_too_large: ${ID}@1.0.0 manifest is ${OVER_CAP.length} bytes`,
          ),
        ),
      ).toBe(true);
    } finally {
      errors.mockRestore();
    }
    expect(jobRow().next_retry_at).toBe(CLAIM);
    expect(jobRow().status).toBe("incomplete");
  });

  test("a read that fails restores the row's own next_retry_at", async () => {
    job("failed", PAST);
    manifest = () => new Response("<Error/>", { status: 500 });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await verifyClaimedRow(prod(), ID, NOW, "verify", realRead)).toBeNull();
    } finally {
      errors.mockRestore();
    }
    expect(jobRow().next_retry_at).toBe(PAST);
  });
});

describe("the claimed read keeps a concurrent write", () => {
  test("a next_retry_at written between the claim and the release survives the release", async () => {
    const NOW = Date.parse("2026-12-18T03:00:00Z");
    job("incomplete", "2026-12-01 00:00:00");
    // Another writer (a dispatch's retry claim, say) moves next_retry_at while the read is open.
    onManifestRead = () => {
      db.run("UPDATE import_jobs SET next_retry_at = '2026-12-25 00:00:00' WHERE dataset_id = ?", [
        ID,
      ]);
    };
    expect((await verifyClaimedRow(prod(), ID, NOW, "verify", realRead))?.complete).toBe(true);
    expect(jobRow().next_retry_at).toBe("2026-12-25 00:00:00");
  });
});

describe("sweepImportRetries reads both of its lanes through the claimed read", () => {
  test("a retry-lane row and a blocklisted row, both over the cap, each keep the claim", async () => {
    const BLOCKED = "on000702";
    db.run(
      `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, latest_version_doi)
       VALUES (?, ?, 1, ?, 0, ?)`,
      [BLOCKED, BLOCKED, `nemarDatasets/${BLOCKED}`, `10.82901/nemar.${BLOCKED}.v1.0.0`],
    );
    job("incomplete", "2026-12-01 00:00:00");
    db.run(
      `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status, blocklisted, next_retry_at)
       VALUES (?, 'openneuro', 'ds000702', 'finalize', 'incomplete', 1, '2026-12-01 00:00:00')`,
      [BLOCKED],
    );
    manifest = overCap;
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const logs = spyOn(console, "log").mockImplementation(() => {});
    const started = Date.now();
    try {
      await sweepImportRetries(prod(), { verify: realRead });
    } finally {
      errors.mockRestore();
      logs.mockRestore();
    }
    const next = (id: string) =>
      Date.parse(
        `${(db.query("SELECT next_retry_at AS at FROM import_jobs WHERE dataset_id = ?").get(id) as { at: string }).at.replace(" ", "T")}Z`,
      );
    // Both deferred by the claim, which a refusal keeps: neither is first on the next tick.
    for (const id of [ID, BLOCKED]) {
      expect(next(id)).toBeGreaterThanOrEqual(started - 1_000 + VERIFY_CLAIM_DEFER_MS);
    }
  });
});

describe("an import job whose dataset row is gone (a rolled-back import keeps its job)", () => {
  // The default read, with no S3 configured: such a job must be decided without one.
  test("the retry lane reads it as incomplete, not as a failed read (MUTATION: let the missing row throw)", async () => {
    db.run("DELETE FROM datasets WHERE dataset_id = ?", [ID]);
    job("failed", "2026-12-01 00:00:00");
    const verified = await verifyClaimedRow(prod(), ID, Date.now(), "verify");
    expect(verified).toMatchObject({ complete: false, version: null, presentCount: 0 });
    expect(jobRow().next_retry_at).toBe("2026-12-01 00:00:00");
  });

  test("the reclassify lane settles it as incomplete", async () => {
    db.run("DELETE FROM datasets WHERE dataset_id = ?", [ID]);
    job("complete");
    expect(await reclassifyCompleteRows(prod(), 10)).toEqual({ checked: 1, reclassified: 1 });
    expect(jobRow().status).toBe("incomplete");
  });
});

describe("the import-failure issue sweep", () => {
  test("a manifest over the cap keeps the issue, planned as manifest_too_large with its size", async () => {
    job("failed");
    manifest = overCap;
    const closed: number[] = [];
    const result = await runImportIssueSweep(
      { DB: realD1(db), ENVIRONMENT: "test" } as unknown as Bindings,
      { apply: true },
      {
        token: async () => "test-token",
        listOpenIssues: async () => [
          {
            number: 7,
            html_url: "https://github.com/nemarDatasets/.github/issues/7",
            state: "open",
            title: importFailureIssueTitle(ID, "ds000701"),
            labels: [{ name: IMPORT_FAILURE_ISSUE_LABEL }],
          },
        ],
        verify: realRead,
        close: async (_repo, n) => {
          closed.push(n);
        },
        setLabels: async () => {},
        comment: async () => {},
      },
    );
    expect(result.plan.map((p) => ({ kind: p.kind, reason: p.reason }))).toEqual([
      {
        kind: "keep",
        reason: `manifest_too_large: ${ID}@1.0.0 manifest is ${OVER_CAP.length} bytes, over the ${SCHEDULED_MANIFEST_MAX_BYTES}-byte cap; not read`,
      },
    ]);
    expect(closed).toEqual([]);
    expect(result.errors).toEqual([]);
  });
});
