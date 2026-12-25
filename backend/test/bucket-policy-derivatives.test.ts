/**
 * The derivative carve-outs of the bucket policy (ADR 0145, amendment of 2026-12-10).
 *
 * A public dataset whose `license_tier` is `noderiv` or `unknown` keeps its derivative folder
 * (`<id>/nemar-derivatives/`) private with one `NotResource` entry; a private dataset needs none (its
 * whole prefix is carved out). Every policy write rebuilds the entries from D1, a license-tier change
 * that crosses into or out of those tiers rewrites the policy, and an administrator can rewrite it.
 * The dataset carve-outs come first: when the exact entries do not fit, one closed entry keeps every
 * derivative folder private in their place, and a write is refused only when even that does not fit.
 *
 * The writers run unchanged against the local S3 stand-in (reached through `endpointUrl` and
 * `S3_ENDPOINT_URL`), so every assertion reads the policy the stand-in actually stored; D1 is bun:sqlite
 * with every migration behind realD1, and admin mail goes to the recording EMAIL binding.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type BucketPolicy,
  MAX_BUCKET_POLICY_BYTES,
  POLICY_DERIVATIVES_CLOSED_TAG,
  PUBLIC_ACCESS_SID,
  STAGING_PREFIX,
  addPrivateDataset,
  areDerivativesClosed,
  buildPublicAccessPolicy,
  closedDerivativesArn,
  derivativesArn,
  hasHeadroomForNewDataset,
  isDatasetPrivate,
  isDerivativeCarveOutTier,
  isDerivativesPrivate,
  listDerivativeCarveOuts,
  listPrivateDatasets,
  policyByteSize,
  prefixArn,
  removePrivateDataset,
  withDerivativeCarveOuts,
  withExactDerivativeCarveOuts,
} from "../src/services/bucket-policy";
import {
  DERIVATIVE_REWRITE_FAILED_TAG,
  writeDatasetCatalogFields,
} from "../src/services/dataset-metadata-columns";
import {
  BucketPolicyFullError,
  type PresignedUrlOptions,
  listDerivativeCarveOutCandidates,
  markDatasetPrivate,
  markDatasetPublic,
  rewriteDerivativeCarveOuts,
} from "../src/services/s3";
import {
  alertIfPolicyFull,
  notifyStoragePolicyAlert,
  policyWriteContext,
} from "../src/services/storage-policy-alert";
import { hashApiKey } from "../src/services/token";
import type { Bindings } from "../src/types/bindings";
import { CAPTURE_EMAIL, sendsTo, withMailCapture } from "./helpers/cloudflare-email";
import { freshDb, realD1 } from "./helpers/d1";
import { makePrQueueApp } from "./helpers/pr-queue-app";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const BUCKET = "nemar";
const ADMIN = "storage-admin@example.org";
const FULL_SUBJECT = "[NEMAR] ALERT: bucket policy full, dataset creation refused";
const CLOSED_SUBJECT = "[NEMAR] ALERT: bucket policy full, every derivative folder closed";
const DERIVATIVES_FULL_SUBJECT =
  "[NEMAR] ALERT: bucket policy full, derivative carve-outs not rewritten";
const REWRITE_FAILED_SUBJECT = "[NEMAR] ALERT: derivative carve-out rewrite failed";

let s3: S3ManifestStandin;
let db: Database;

function opts(): PresignedUrlOptions {
  return {
    bucket: BUCKET,
    region: "us-east-2",
    accessKeyId: "ASIASTANDINONLY00000",
    secretAccessKey: "standin-secret-never-real",
    endpointUrl: s3.url,
  };
}

function env(): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    S3_BUCKET: BUCKET,
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "ASIASTANDINONLY00000",
    AWS_SECRET_ACCESS_KEY: "standin-secret-never-real",
    S3_ENDPOINT_URL: s3.url,
    DEV_ADMIN_NOTIFICATIONS: "1",
    DEV_EMAIL_ALLOWLIST: ADMIN,
    EMAIL: CAPTURE_EMAIL,
    FROM_EMAIL: "NEMAR <noreply@nemar.org>",
  } as Bindings;
}

function stored(): BucketPolicy {
  return s3.getBucketPolicy() as BucketPolicy;
}

function notResource(policy: BucketPolicy): string[] {
  const stmt = policy.Statement.find((s) => s.Sid === PUBLIC_ACCESS_SID);
  if (!stmt) throw new Error("public-access statement missing");
  return stmt.NotResource as string[];
}

function puts(): number {
  return s3.log.filter((r) => r.method === "PUT").length;
}

/** Sparse private ids (never sharing a decade), so each costs one explicit entry. */
function sparse(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `on${String(i * 10).padStart(6, "0")}`);
}

/** The dataset-only policy of `extra` and the fewest sparse private ids for which `over` holds. */
function paddedUntil(extra: string[], over: (p: BucketPolicy) => boolean): BucketPolicy {
  let n = 0;
  while (!over(buildPublicAccessPolicy(BUCKET, [...extra, ...sparse(n)]))) n++;
  return buildPublicAccessPolicy(BUCKET, [...extra, ...sparse(n)]);
}

/** `policy` with the closed derivative entry appended, as a write that closes them stores it. */
function closedOf(policy: BucketPolicy): BucketPolicy {
  const [stmt, ...rest] = policy.Statement;
  if (!stmt) throw new Error("public-access statement missing");
  const arns = [...(stmt.NotResource as string[]), closedDerivativesArn(BUCKET)];
  return { ...policy, Statement: [{ ...stmt, NotResource: arns } as never, ...rest] };
}

/** Collect console.error lines while `run` runs. */
async function errorsDuring(run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const real = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await run();
  } finally {
    console.error = real;
  }
  return lines;
}

let ownerId = 0;

function seedOwner(): void {
  db.run(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified)
     VALUES ('dsowner', 'dsowner@example.org', 'x', 'approved', 'user', 1)`,
  );
  ownerId = (db.query("SELECT id FROM users WHERE username = 'dsowner'").get() as { id: number })
    .id;
}

function seedDataset(id: string, tier: string, visibility: "public" | "private"): void {
  db.run(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, visibility, license_tier)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
    [id, `Dataset ${id}`, ownerId, `nemarDatasets/${id}`, visibility, tier],
  );
}

/** A publication under way: its request is `approving` until every step is done. */
function seedApproval(id: string, status = "approving", steps = '["s3_public_read"]'): void {
  db.run(
    `INSERT INTO publication_requests (dataset_id, requested_by, status, steps_completed)
     VALUES (?, ?, ?, ?)`,
    [id, ownerId, status, steps],
  );
}

function seedAdmin(): void {
  db.run(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified)
     VALUES ('storageadmin', ?, 'x', 'approved', 'admin', 1)`,
    [ADMIN],
  );
}

beforeEach(() => {
  s3 = startS3ManifestStandin();
  db = freshDb();
  seedOwner();
});

afterEach(() => {
  s3.stop();
});

describe("the policy algebra", () => {
  test("only noderiv and unknown keep their derivatives private", () => {
    expect(isDerivativeCarveOutTier("noderiv")).toBe(true);
    expect(isDerivativeCarveOutTier("unknown")).toBe(true);
    for (const tier of ["public", "attribution", "sharealike", "noncommercial", null, undefined]) {
      expect(isDerivativeCarveOutTier(tier)).toBe(false);
    }
  });

  test("a derivative entry is written for a public id, never for a private one, and does not make a dataset private", () => {
    const base = buildPublicAccessPolicy(BUCKET, ["nm000201"]);
    const next = withDerivativeCarveOuts(base, BUCKET, ["nm000202", "nm000201", "nm000203"]);
    expect(notResource(next)).toEqual([
      prefixArn(BUCKET, STAGING_PREFIX),
      "arn:aws:s3:::nemar/prepublish/*",
      prefixArn(BUCKET, "nm000201"),
      derivativesArn(BUCKET, "nm000202"),
      derivativesArn(BUCKET, "nm000203"),
    ]);
    expect(listDerivativeCarveOuts(next, BUCKET)).toEqual(["nm000202", "nm000203"]);
    expect(listPrivateDatasets(next, BUCKET)).toEqual(["nm000201"]);
    expect(isDatasetPrivate(next, BUCKET, "nm000202")).toBe(false);
  });

  test("isDerivativesPrivate: the derivative entry, an explicit private prefix, a wildcard-covered one and the closed entry", () => {
    const policy = withDerivativeCarveOuts(
      buildPublicAccessPolicy(BUCKET, [
        "nm000111",
        ...Array.from({ length: 10 }, (_, d) => `nm00054${d}`),
      ]),
      BUCKET,
      ["nm000202"],
    );
    expect(notResource(policy)).toContain(prefixArn(BUCKET, "nm00054?"));
    expect(isDerivativesPrivate(policy, BUCKET, "nm000202")).toBe(true);
    expect(isDerivativesPrivate(policy, BUCKET, "nm000111")).toBe(true);
    expect(isDerivativesPrivate(policy, BUCKET, "nm000543")).toBe(true);
    expect(isDerivativesPrivate(policy, BUCKET, "nm000203")).toBe(false);
    expect(isDerivativesPrivate(null, BUCKET, "nm000202")).toBe(false);
    const closed = closedOf(buildPublicAccessPolicy(BUCKET, ["nm000111"]));
    for (const id of ["nm000202", "nm000203", "on000001", "nm000111"]) {
      expect(isDerivativesPrivate(closed, BUCKET, id)).toBe(true);
    }
    // The closed entry is read back, not kept as an unknown entry, and makes no dataset private.
    expect(areDerivativesClosed(closed, BUCKET)).toBe(true);
    expect(listPrivateDatasets(closed, BUCKET)).toEqual(["nm000111"]);
  });

  test("a write without a D1 set keeps the policy's own entries, less a dataset made private", () => {
    const policy = withDerivativeCarveOuts(buildPublicAccessPolicy(BUCKET, []), BUCKET, [
      "nm000202",
      "nm000203",
    ]);
    const priv = addPrivateDataset(policy, BUCKET, "nm000202");
    expect(listDerivativeCarveOuts(priv, BUCKET)).toEqual(["nm000203"]);
    // Made public again without D1, its entry is not invented; with D1 it is.
    expect(listDerivativeCarveOuts(removePrivateDataset(priv, BUCKET, "nm000202"), BUCKET)).toEqual(
      ["nm000203"],
    );
    expect(
      listDerivativeCarveOuts(
        removePrivateDataset(priv, BUCKET, "nm000202", ["nm000202", "nm000203"]),
        BUCKET,
      ),
    ).toEqual(["nm000202", "nm000203"]);
  });

  test("the measured carve-out list plus the 44 measured derivative entries fits under the cap", () => {
    const lines = readFileSync(
      join(import.meta.dir, "fixtures/bucket-policy/carveout-2026-11-27.txt"),
      "utf8",
    )
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "" && l !== STAGING_PREFIX);
    const live = buildPublicAccessPolicy(BUCKET, lines);
    const priv = new Set(listPrivateDatasets(live, BUCKET));
    const publicIds: string[] = [];
    for (let n = 1; publicIds.length < 44; n++) {
      const id = `on${String(n).padStart(6, "0")}`;
      if (!priv.has(id)) publicIds.push(id);
    }
    const next = withDerivativeCarveOuts(live, BUCKET, publicIds);
    const before = policyByteSize(live);
    const after = policyByteSize(next);
    expect(listDerivativeCarveOuts(next, BUCKET)).toHaveLength(44);
    expect(after - before).toBe(44 * (derivativesArn(BUCKET, "on000001").length + 3));
    expect(areDerivativesClosed(next, BUCKET)).toBe(false);
    expect(after).toBeLessThan(MAX_BUCKET_POLICY_BYTES);
    // The headroom check still prices a new private dataset on top of them.
    expect(hasHeadroomForNewDataset(next, BUCKET).ok).toBe(true);
    console.log(`[fixture] measured list ${before} bytes, with 44 derivative entries ${after}`);
  });
});

describe("every policy write rebuilds the entries from D1", () => {
  test("public unknown and noderiv datasets get their entries, a public attribution one and a private unknown one do not", async () => {
    seedDataset("nm000201", "unknown", "public");
    seedDataset("nm000202", "noderiv", "public");
    seedDataset("nm000203", "attribution", "public");
    seedDataset("nm000204", "unknown", "private");
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, ["nm000204"]));

    // Any write rebuilds them: here the creation of another private dataset.
    seedDataset("nm000205", "unknown", "private");
    await markDatasetPrivate(opts(), "nm000205", policyWriteContext(env()));

    const after = stored();
    expect(listDerivativeCarveOuts(after, BUCKET)).toEqual(["nm000201", "nm000202"]);
    expect(notResource(after)).not.toContain(derivativesArn(BUCKET, "nm000203"));
    expect(notResource(after)).not.toContain(derivativesArn(BUCKET, "nm000204"));
    expect(isDerivativesPrivate(after, BUCKET, "nm000204")).toBe(true);
    expect(isDerivativesPrivate(after, BUCKET, "nm000203")).toBe(false);
    expect(listPrivateDatasets(after, BUCKET)).toEqual(["nm000204", "nm000205"]);
  });

  test("publishing an unknown dataset adds its entry in the same write; unpublishing drops it", async () => {
    seedDataset("nm000201", "unknown", "private");
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, ["nm000201"]));

    await markDatasetPublic(opts(), "nm000201", policyWriteContext(env()));
    expect(puts()).toBe(1);
    expect(isDatasetPrivate(stored(), BUCKET, "nm000201")).toBe(false);
    expect(isDerivativesPrivate(stored(), BUCKET, "nm000201")).toBe(true);
    expect(listDerivativeCarveOuts(stored(), BUCKET)).toEqual(["nm000201"]);

    // Idempotent: nothing to write.
    await markDatasetPublic(opts(), "nm000201", policyWriteContext(env()));
    expect(puts()).toBe(1);

    await markDatasetPrivate(opts(), "nm000201", policyWriteContext(env()));
    expect(listDerivativeCarveOuts(stored(), BUCKET)).toEqual([]);
    expect(isDerivativesPrivate(stored(), BUCKET, "nm000201")).toBe(true);
  });

  test("publishing an attribution dataset adds no entry", async () => {
    seedDataset("nm000203", "attribution", "private");
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, ["nm000203"]));
    await markDatasetPublic(opts(), "nm000203", policyWriteContext(env()));
    expect(listDerivativeCarveOuts(stored(), BUCKET)).toEqual([]);
    expect(isDerivativesPrivate(stored(), BUCKET, "nm000203")).toBe(false);
  });

  test("a publication whose exact entries do not fit writes the closed entry, logs it every time and mails once a day", async () => {
    seedAdmin();
    seedDataset("nm000201", "unknown", "private");
    seedDataset("nm000202", "noderiv", "public");
    seedDataset("nm000203", "unknown", "public");
    const ids = ["nm000201", "nm000202", "nm000203"];
    // The fewest dataset carve-outs that leave no room for the three exact entries once nm000201
    // is public; the closed entry still fits.
    const live = paddedUntil(["nm000201"], (p) => {
      const pub = removePrivateDataset(p, BUCKET, "nm000201", []);
      return (
        policyByteSize(withExactDerivativeCarveOuts(pub, BUCKET, ids)) > MAX_BUCKET_POLICY_BYTES
      );
    });
    expect(
      policyByteSize(closedOf(removePrivateDataset(live, BUCKET, "nm000201", []))),
    ).toBeLessThanOrEqual(MAX_BUCKET_POLICY_BYTES);
    s3.setBucketPolicy(live);

    await withMailCapture(async (calls) => {
      const errors = await errorsDuring(() =>
        markDatasetPublic(opts(), "nm000201", policyWriteContext(env())),
      );
      expect(errors.some((e) => e.startsWith(POLICY_DERIVATIVES_CLOSED_TAG))).toBe(true);
      // A second closed write the same day logs again and mails nothing more.
      seedDataset("nm000204", "unknown", "public");
      const again = await errorsDuring(() =>
        markDatasetPublic(opts(), "on000000", policyWriteContext(env())),
      );
      expect(again.some((e) => e.startsWith(POLICY_DERIVATIVES_CLOSED_TAG))).toBe(true);
      expect(sendsTo(calls, ADMIN).map((m) => m.subject)).toEqual([CLOSED_SUBJECT]);
    });
    const after = stored();
    expect(isDatasetPrivate(after, BUCKET, "nm000201")).toBe(false);
    expect(notResource(after)).toContain(closedDerivativesArn(BUCKET));
    expect(listDerivativeCarveOuts(after, BUCKET)).toEqual([]);
    for (const id of [...ids, "nm000204", "nm000299"]) {
      expect(isDerivativesPrivate(after, BUCKET, id)).toBe(true);
    }
    expect(policyByteSize(after)).toBeLessThanOrEqual(MAX_BUCKET_POLICY_BYTES);
  });

  test("the next write that fits restores the exact entries", async () => {
    seedDataset("nm000202", "noderiv", "public");
    seedDataset("nm000205", "attribution", "private");
    s3.setBucketPolicy(closedOf(buildPublicAccessPolicy(BUCKET, [...sparse(20), "nm000205"])));
    await markDatasetPublic(opts(), "nm000205", policyWriteContext(env()));
    expect(areDerivativesClosed(stored(), BUCKET)).toBe(false);
    expect(listDerivativeCarveOuts(stored(), BUCKET)).toEqual(["nm000202"]);
  });

  test("a write without D1 keeps a closed entry closed", () => {
    const closed = closedOf(buildPublicAccessPolicy(BUCKET, ["nm000201"]));
    const next = removePrivateDataset(closed, BUCKET, "nm000201");
    expect(areDerivativesClosed(next, BUCKET)).toBe(true);
    expect(isDerivativesPrivate(next, BUCKET, "nm000201")).toBe(true);
  });

  test("a publication is refused only when the dataset carve-outs and the closed entry pass the cap", async () => {
    seedDataset("nm000201", "unknown", "private");
    const live = paddedUntil(["nm000201"], (p) => {
      const pub = removePrivateDataset(p, BUCKET, "nm000201", []);
      return policyByteSize(closedOf(pub)) > MAX_BUCKET_POLICY_BYTES;
    });
    // Without the dataset's derivative folder it would fit: the closed entry is what does not.
    expect(policyByteSize(removePrivateDataset(live, BUCKET, "nm000201", []))).toBeLessThanOrEqual(
      MAX_BUCKET_POLICY_BYTES,
    );
    s3.setBucketPolicy(live);
    const before = JSON.stringify(stored());
    let caught: unknown;
    try {
      await markDatasetPublic(opts(), "nm000201", policyWriteContext(env()));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BucketPolicyFullError);
    expect(puts()).toBe(0);
    expect(JSON.stringify(stored())).toBe(before);
  });

  test("the create route's headroom check prices derivative entries at the closed entry", () => {
    const derivatives = ["nm000202", "nm000203", "nm000204", "nm000205", "nm000206"];
    // Dataset carve-outs that leave room for one more id beside the closed entry, but not for the
    // exact entries.
    const live = paddedUntil([], (p) => {
      const exact = withExactDerivativeCarveOuts(p, BUCKET, derivatives);
      return policyByteSize(exact) > MAX_BUCKET_POLICY_BYTES;
    });
    const written = withDerivativeCarveOuts(live, BUCKET, derivatives);
    expect(areDerivativesClosed(written, BUCKET)).toBe(true);
    expect(hasHeadroomForNewDataset(written, BUCKET).ok).toBe(true);
    // A live policy holding EXACT entries that fit, but would not with one more private id:
    // still headroom, because the new id's write closes them.
    const exactFits = paddedUntil([], (p) => {
      const withOne = buildPublicAccessPolicy(BUCKET, [
        ...listPrivateDatasets(p, BUCKET),
        "on999991",
      ]);
      return (
        policyByteSize(withExactDerivativeCarveOuts(withOne, BUCKET, derivatives)) >
        MAX_BUCKET_POLICY_BYTES
      );
    });
    const exactLive = withExactDerivativeCarveOuts(exactFits, BUCKET, derivatives);
    expect(policyByteSize(exactLive)).toBeLessThanOrEqual(MAX_BUCKET_POLICY_BYTES);
    expect(listDerivativeCarveOuts(exactLive, BUCKET)).toEqual(derivatives);
    expect(hasHeadroomForNewDataset(exactLive, BUCKET).ok).toBe(true);
    // Full when the dataset carve-outs themselves leave no room for one more beside the closed entry.
    const full = closedOf(
      paddedUntil([], (p) => !hasHeadroomForNewDataset(closedOf(p), BUCKET).ok),
    );
    expect(hasHeadroomForNewDataset(full, BUCKET).ok).toBe(false);
    expect(policyByteSize(addPrivateDataset(full, BUCKET, "on999991"))).toBeGreaterThan(
      MAX_BUCKET_POLICY_BYTES,
    );
  });

  test("the D1 read keeps only dataset ids of the two tiers", async () => {
    seedDataset("nm000201", "unknown", "public");
    seedDataset("nm000202", "noderiv", "private");
    seedDataset("nm000203", "noncommercial", "public");
    expect((await listDerivativeCarveOutCandidates(realD1(db))).sort()).toEqual([
      "nm000201",
      "nm000202",
    ]);
  });
});

describe("a license-tier change rewrites the policy", () => {
  test("unknown to attribution removes the entry, attribution to noderiv adds it back", async () => {
    seedDataset("nm000201", "unknown", "public");
    s3.setBucketPolicy(
      withDerivativeCarveOuts(buildPublicAccessPolicy(BUCKET, []), BUCKET, ["nm000201"]),
    );

    await writeDatasetCatalogFields(env().DB, "nm000201", { license: "CC-BY-4.0" }, env());
    expect(listDerivativeCarveOuts(stored(), BUCKET)).toEqual([]);
    expect(isDerivativesPrivate(stored(), BUCKET, "nm000201")).toBe(false);

    await writeDatasetCatalogFields(env().DB, "nm000201", { license: "CC-BY-NC-ND-4.0" }, env());
    expect(listDerivativeCarveOuts(stored(), BUCKET)).toEqual(["nm000201"]);
    expect(isDerivativesPrivate(stored(), BUCKET, "nm000201")).toBe(true);
  });

  test("a change that stays on one side writes no policy", async () => {
    seedDataset("nm000201", "attribution", "public");
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, []));
    await writeDatasetCatalogFields(env().DB, "nm000201", { license: "CC0" }, env());
    await writeDatasetCatalogFields(env().DB, "nm000201", { readme: "hello" }, env());
    expect(s3.log).toHaveLength(0);
  });

  test("a change for a private dataset reads the policy and writes nothing", async () => {
    seedDataset("nm000204", "attribution", "private");
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, ["nm000204"]));
    await writeDatasetCatalogFields(env().DB, "nm000204", { license: "CC-BY-ND-4.0" }, env());
    expect(puts()).toBe(0);
    expect(listDerivativeCarveOuts(stored(), BUCKET)).toEqual([]);
  });

  test("a change rewrites whatever D1 says of visibility: a dataset the policy already shows gets its entry", async () => {
    // Mid-publication: the policy was written public, the D1 row not yet flipped.
    seedDataset("nm000206", "attribution", "private");
    seedApproval("nm000206");
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, []));
    await writeDatasetCatalogFields(env().DB, "nm000206", { license: "CC-BY-ND-4.0" }, env());
    expect(puts()).toBe(1);
    expect(listDerivativeCarveOuts(stored(), BUCKET)).toEqual(["nm000206"]);
  });

  test("a rewrite that fails for another reason keeps the D1 tier, logs, and mails derivatives_rewrite_failed", async () => {
    seedAdmin();
    seedDataset("nm000201", "attribution", "public");
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, []));
    s3.stop();
    try {
      await withMailCapture(async (calls) => {
        const errors = await errorsDuring(() =>
          writeDatasetCatalogFields(env().DB, "nm000201", { license: "CC-BY-ND-4.0" }, env()),
        );
        expect(errors.some((e) => e.startsWith(DERIVATIVE_REWRITE_FAILED_TAG))).toBe(true);
        const mails = sendsTo(calls, ADMIN);
        expect(mails.map((m) => m.subject)).toEqual([REWRITE_FAILED_SUBJECT]);
        const body = JSON.stringify(mails[0]);
        expect(body).toContain("nm000201");
        // One daily stamp: the mail says other datasets may have failed unmailed, and how to fix all.
        expect(body).toContain(
          "This alert is sent at most once a day: license-tier changes of other datasets may also have failed since then without a mail",
        );
        expect(body).toContain("so one run corrects them all.");
      });
      const row = db
        .query("SELECT license_tier FROM datasets WHERE dataset_id = 'nm000201'")
        .get() as { license_tier: string };
      expect(row.license_tier).toBe("noderiv");
    } finally {
      // A new stand-in, so a failed assertion above never leaves later tests on a stopped S3.
      s3 = startS3ManifestStandin();
    }
  });

  test("a tier change whose exact entry does not fit writes the closed entry, keeps the D1 tier, and alerts", async () => {
    seedAdmin();
    seedDataset("nm000201", "attribution", "public");
    const others = ["nm000202", "nm000203", "nm000204"];
    for (const id of others) seedDataset(id, "noderiv", "public");
    const live = paddedUntil(
      [],
      (p) =>
        policyByteSize(withExactDerivativeCarveOuts(p, BUCKET, ["nm000201", ...others])) >
        MAX_BUCKET_POLICY_BYTES,
    );
    s3.setBucketPolicy(live);
    await withMailCapture(async (calls) => {
      await writeDatasetCatalogFields(env().DB, "nm000201", { license: "CC-BY-ND-4.0" }, env());
      // The closed alert, beside the near-cap one the written size earns.
      expect(sendsTo(calls, ADMIN).map((m) => m.subject)).toContain(CLOSED_SUBJECT);
    });
    expect(puts()).toBe(1);
    expect(areDerivativesClosed(stored(), BUCKET)).toBe(true);
    expect(isDerivativesPrivate(stored(), BUCKET, "nm000201")).toBe(true);
    const row = db
      .query("SELECT license_tier FROM datasets WHERE dataset_id = 'nm000201'")
      .get() as { license_tier: string };
    expect(row.license_tier).toBe("noderiv");
  });

  test("a tier change is never refused: when even the closed entry does not fit, the tier is written and the admins are told", async () => {
    seedAdmin();
    seedDataset("nm000201", "attribution", "public");
    const live = paddedUntil([], (p) => policyByteSize(closedOf(p)) > MAX_BUCKET_POLICY_BYTES);
    s3.setBucketPolicy(live);
    const before = JSON.stringify(stored());
    await withMailCapture(async (calls) => {
      const changed = await writeDatasetCatalogFields(
        env().DB,
        "nm000201",
        { license: "CC-BY-ND-4.0" },
        env(),
      );
      // Written, not refused: the row's tier is checked below. Not `toBe(1)`: bun 1.4.3's
      // `changes` also counts the rows the datasets triggers write (10 here), bun 1.4.5's does not.
      expect(changed.changes).toBeGreaterThan(0);
      expect(sendsTo(calls, ADMIN).map((m) => m.subject)).toEqual([DERIVATIVES_FULL_SUBJECT]);
    });
    expect(puts()).toBe(0);
    expect(JSON.stringify(stored())).toBe(before);
    const row = db
      .query("SELECT license_tier FROM datasets WHERE dataset_id = 'nm000201'")
      .get() as { license_tier: string };
    expect(row.license_tier).toBe("noderiv");
  });
});

describe("the administrator's rewrite", () => {
  test("a policy that lacks only the static prepublish entry gets it, once", async () => {
    const live = buildPublicAccessPolicy(BUCKET, ["nm000204"]);
    const entry = "arn:aws:s3:::nemar/prepublish/*";
    const stmt = live.Statement[0] as { NotResource: string[] };
    stmt.NotResource = stmt.NotResource.filter((arn) => arn !== entry);
    s3.setBucketPolicy(live);

    const plan = await rewriteDerivativeCarveOuts(opts(), policyWriteContext(env()), {
      dryRun: true,
    });
    expect(plan).toMatchObject({ added: [], removed: [], addsPrepublish: true, written: false });
    expect(puts()).toBe(0);

    const done = await rewriteDerivativeCarveOuts(opts(), policyWriteContext(env()));
    expect(done).toMatchObject({ addsPrepublish: true, written: true });
    expect(notResource(s3.getBucketPolicy() as BucketPolicy)).toContain(entry);
    expect(listPrivateDatasets(s3.getBucketPolicy() as BucketPolicy, BUCKET)).toEqual(["nm000204"]);

    const again = await rewriteDerivativeCarveOuts(opts(), policyWriteContext(env()));
    expect(again).toMatchObject({ addsPrepublish: false, written: false });
    expect(puts()).toBe(1);
  });

  test("a dry run answers what it would add and remove and the size, and writes nothing", async () => {
    seedDataset("nm000201", "unknown", "public");
    seedDataset("nm000202", "noderiv", "public");
    const live = withDerivativeCarveOuts(buildPublicAccessPolicy(BUCKET, ["nm000204"]), BUCKET, [
      "nm000209",
    ]);
    s3.setBucketPolicy(live);

    const plan = await rewriteDerivativeCarveOuts(opts(), policyWriteContext(env()), {
      dryRun: true,
    });
    expect(plan).toEqual({
      added: ["nm000201", "nm000202"],
      removed: ["nm000209"],
      entries: 2,
      closed: false,
      addsPrepublish: false,
      bytesBefore: policyByteSize(live),
      bytesAfter: policyByteSize(withDerivativeCarveOuts(live, BUCKET, ["nm000201", "nm000202"])),
      fits: true,
      written: false,
    });
    expect(puts()).toBe(0);
    expect(stored()).toEqual(live);

    const done = await rewriteDerivativeCarveOuts(opts(), policyWriteContext(env()));
    expect(done.written).toBe(true);
    expect(done.bytesAfter).toBe(policyByteSize(stored()));
    expect(listDerivativeCarveOuts(stored(), BUCKET)).toEqual(["nm000201", "nm000202"]);
    expect(listPrivateDatasets(stored(), BUCKET)).toEqual(["nm000204"]);

    // Already current: nothing to write.
    const again = await rewriteDerivativeCarveOuts(opts(), policyWriteContext(env()));
    expect(again).toMatchObject({ added: [], removed: [], written: false });
    expect(puts()).toBe(1);
  });

  test("a dry run reports the closed entry when the exact entries do not fit, and the rewrite writes it", async () => {
    seedDataset("nm000201", "unknown", "public");
    seedDataset("nm000202", "noderiv", "public");
    const live = paddedUntil(
      [],
      (p) =>
        policyByteSize(withExactDerivativeCarveOuts(p, BUCKET, ["nm000201", "nm000202"])) >
        MAX_BUCKET_POLICY_BYTES,
    );
    s3.setBucketPolicy(live);
    const plan = await rewriteDerivativeCarveOuts(opts(), policyWriteContext(env()), {
      dryRun: true,
    });
    expect(plan).toMatchObject({ closed: true, entries: 0, fits: true, written: false });
    expect(puts()).toBe(0);
    const done = await rewriteDerivativeCarveOuts(opts(), policyWriteContext(env()));
    expect(done).toMatchObject({ closed: true, written: true });
    expect(areDerivativesClosed(stored(), BUCKET)).toBe(true);
  });

  test("a rewrite whose dataset carve-outs and closed entry pass the cap is refused and writes nothing", async () => {
    seedDataset("nm000201", "unknown", "public");
    const live = paddedUntil([], (p) => policyByteSize(closedOf(p)) > MAX_BUCKET_POLICY_BYTES);
    s3.setBucketPolicy(live);
    const plan = await rewriteDerivativeCarveOuts(opts(), policyWriteContext(env()), {
      dryRun: true,
    });
    expect(plan.fits).toBe(false);
    await expect(
      rewriteDerivativeCarveOuts(opts(), policyWriteContext(env())),
    ).rejects.toBeInstanceOf(BucketPolicyFullError);
    expect(puts()).toBe(0);
  });
});

describe("a rewrite that overlaps another policy write", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  /** Run `other` once, right after the first policy request with `method` was answered. */
  function overlapAfter(method: "GET" | "PUT", other: () => Promise<unknown>): void {
    let armed = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const isPolicy = new URL(req.url).searchParams.has("policy") && req.method === method;
      const res = await realFetch(req);
      if (!isPolicy || !armed) return res;
      armed = false;
      const answered = new Response(res.body === null ? null : await res.text(), res);
      await other();
      return answered;
    }) as typeof fetch;
  }

  const rewrite = () => rewriteDerivativeCarveOuts(opts(), policyWriteContext(env()));
  const markPrivate = (id: string) => markDatasetPrivate(opts(), id, policyWriteContext(env()));
  const markPublic = (id: string) => markDatasetPublic(opts(), id, policyWriteContext(env()));
  const priv = () => listPrivateDatasets(stored(), BUCKET);
  /** Not a dataset the rewrite would take for a new one. */
  const age = (id: string) =>
    db.run("UPDATE datasets SET created_at = datetime('now', '-1 day') WHERE dataset_id = ?", [id]);

  beforeEach(() => {
    seedDataset("nm000201", "noderiv", "public");
    seedDataset("nm000204", "attribution", "private");
    age("nm000204");
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, ["nm000204"]));
  });

  test("a create that wrote its entry between the read and the write keeps it", async () => {
    overlapAfter("GET", async () => {
      seedDataset("nm000222", "attribution", "private");
      await markPrivate("nm000222");
    });
    const done = await rewrite();
    expect(done).toMatchObject({ written: true, added: ["nm000201"] });
    expect(priv()).toEqual(["nm000204", "nm000222"]);
    expect(done.bytesAfter).toBe(policyByteSize(stored()));
  });

  test("a create that landed after the write is kept, and the answer says what was written", async () => {
    overlapAfter("PUT", async () => {
      seedDataset("nm000222", "attribution", "private");
      await markPrivate("nm000222");
    });
    const done = await rewrite();
    expect(done).toMatchObject({ written: true, added: ["nm000201"] });
    expect(priv()).toEqual(["nm000204", "nm000222"]);
    expect(done.bytesAfter).toBe(policyByteSize(stored()));
  });

  test("a stale write that drops an older private dataset's entry is put right", async () => {
    overlapAfter("PUT", async () => {
      const stale = withDerivativeCarveOuts(buildPublicAccessPolicy(BUCKET, []), BUCKET, [
        "nm000201",
      ]);
      s3.setBucketPolicy(stale);
    });
    await rewrite();
    expect(priv()).toEqual(["nm000204"]);
  });

  // Either sign of a publication is enough: a request being approved, or its S3 step already done.
  for (const [status, steps] of [
    ["approving", "[]"],
    ["blocked", '["s3_public_read"]'],
  ]) {
    test(`a publication that landed after the write is not undone (${status}, ${steps})`, async () => {
      seedApproval("nm000204", status, steps);
      overlapAfter("PUT", () => markPublic("nm000204"));
      await rewrite();
      expect(priv()).toEqual([]);
      expect(listDerivativeCarveOuts(stored(), BUCKET)).toEqual(["nm000201"]);
    });
  }

  test("a direct publish, which has no request, ends public when its row changes during the restore", async () => {
    overlapAfter("PUT", async () => {
      await markPublic("nm000204");
      // The next policy write is the rewrite putting the entry back; the row turns public right after.
      overlapAfter("PUT", async () => {
        expect(priv()).toEqual(["nm000204"]);
        db.run("UPDATE datasets SET visibility = 'public' WHERE dataset_id = 'nm000204'");
      });
    });
    const done = await rewrite();
    expect(priv()).toEqual([]);
    expect(listDerivativeCarveOuts(stored(), BUCKET)).toEqual(["nm000201"]);
    expect(done.bytesAfter).toBe(policyByteSize(stored()));
  });
});

describe("the closed alert's daily stamp is its own", () => {
  /** A policy whose exact entries for nm000202 and nm000203 do not fit, with nm000201 private. */
  function closingPolicy(): BucketPolicy {
    seedDataset("nm000201", "unknown", "private");
    seedDataset("nm000202", "noderiv", "public");
    seedDataset("nm000203", "unknown", "public");
    return paddedUntil(
      ["nm000201"],
      (p) =>
        policyByteSize(withExactDerivativeCarveOuts(p, BUCKET, ["nm000202", "nm000203"])) >
        MAX_BUCKET_POLICY_BYTES,
    );
  }

  test("a full alert sent today does not silence the closed alert", async () => {
    seedAdmin();
    s3.setBucketPolicy(closingPolicy());
    await withMailCapture(async (calls) => {
      await notifyStoragePolicyAlert(env(), {
        condition: "full",
        bytes: 20_500,
        capBytes: MAX_BUCKET_POLICY_BYTES,
      });
      await rewriteDerivativeCarveOuts(opts(), policyWriteContext(env()));
      expect(sendsTo(calls, ADMIN).map((m) => m.subject)).toEqual([FULL_SUBJECT, CLOSED_SUBJECT]);
    });
  });

  test("a closed alert sent today does not silence the full alert", async () => {
    seedAdmin();
    s3.setBucketPolicy(closingPolicy());
    await withMailCapture(async (calls) => {
      await rewriteDerivativeCarveOuts(opts(), policyWriteContext(env()));
      await notifyStoragePolicyAlert(env(), {
        condition: "full",
        bytes: 20_500,
        capBytes: MAX_BUCKET_POLICY_BYTES,
      });
      expect(sendsTo(calls, ADMIN).map((m) => m.subject)).toEqual([CLOSED_SUBJECT, FULL_SUBJECT]);
    });
  });

  test("a full alert sent today does not silence a refused derivative rewrite, nor the reverse", async () => {
    seedAdmin();
    const refused = new BucketPolicyFullError("refused", 20_600, "derivatives");
    const dataset = new BucketPolicyFullError("refused", 20_600);
    await withMailCapture(async (calls) => {
      await alertIfPolicyFull(env(), dataset);
      await alertIfPolicyFull(env(), refused);
      await alertIfPolicyFull(env(), refused);
      await alertIfPolicyFull(env(), dataset);
      expect(sendsTo(calls, ADMIN).map((m) => m.subject)).toEqual([
        FULL_SUBJECT,
        DERIVATIVES_FULL_SUBJECT,
      ]);
    });
  });
});

describe("POST /admin/storage/policy/rewrite", () => {
  const ADMIN_KEY = "route-storage-admin-key-0123456789abcdef0123456789abcdef";
  const app = makePrQueueApp();

  async function seedAdminKey(): Promise<void> {
    seedAdmin();
    const row = db.query("SELECT id FROM users WHERE username = 'storageadmin'").get() as {
      id: number;
    };
    db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
      row.id,
      await hashApiKey(ADMIN_KEY),
      ADMIN_KEY.slice(0, 8),
    );
  }

  async function post(body: string): Promise<Response> {
    return app(
      new Request("http://local/admin/storage/policy/rewrite", {
        method: "POST",
        headers: { Authorization: `Bearer ${ADMIN_KEY}`, "Content-Type": "application/json" },
        body,
      }),
      env(),
    );
  }

  test("a body that is not JSON, and a body with an unknown key, are refused with invalid_body", async () => {
    await seedAdminKey();
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, []));
    for (const body of ["{not json", JSON.stringify({ dry_run: true, apply: true })]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("invalid_body");
    }
    expect(s3.log).toHaveLength(0);
  });

  test("a bucket with no policy is refused with no_bucket_policy (409) and none is created", async () => {
    await seedAdminKey();
    seedDataset("nm000201", "unknown", "public");
    for (const body of ["", JSON.stringify({ dry_run: true })]) {
      const res = await post(body);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe("no_bucket_policy");
    }
    expect(puts()).toBe(0);
    expect(s3.getBucketPolicy()).toBeNull();
  });

  test("policy_full (503) mails the derivatives_full alert and writes nothing", async () => {
    await seedAdminKey();
    seedDataset("nm000201", "unknown", "public");
    s3.setBucketPolicy(
      paddedUntil([], (p) => policyByteSize(closedOf(p)) > MAX_BUCKET_POLICY_BYTES),
    );
    await withMailCapture(async (calls) => {
      const res = await post("");
      expect(res.status).toBe(503);
      expect(((await res.json()) as { code: string }).code).toBe("policy_full");
      expect(sendsTo(calls, ADMIN).map((m) => m.subject)).toEqual([DERIVATIVES_FULL_SUBJECT]);
    });
    expect(puts()).toBe(0);
  });

  test("a write left above 80% of the cap mails the near-cap alert", async () => {
    await seedAdminKey();
    seedDataset("nm000201", "unknown", "public");
    s3.setBucketPolicy(
      paddedUntil(
        [],
        (p) =>
          policyByteSize(withExactDerivativeCarveOuts(p, BUCKET, ["nm000201"])) >
          MAX_BUCKET_POLICY_BYTES * 0.85,
      ),
    );
    await withMailCapture(async (calls) => {
      const res = await post("");
      expect(res.status).toBe(200);
      const answer = (await res.json()) as { written: boolean; audit_written: boolean | null };
      expect(answer).toMatchObject({ written: true, audit_written: true });
      expect(sendsTo(calls, ADMIN).map((m) => m.subject)).toEqual([
        "[NEMAR] Bucket policy above 80% of its size cap",
      ]);
    });
  });

  test("an audit row that cannot be written is logged, and the answer still says the policy was written", async () => {
    await seedAdminKey();
    seedDataset("nm000201", "unknown", "public");
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, []));
    db.run(
      "CREATE TRIGGER fail_rewrite_audit BEFORE INSERT ON audit_log WHEN NEW.action = 'storage.policy.rewrite' BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    let res: Response | undefined;
    const errors = await errorsDuring(async () => {
      res = await post("");
    });
    expect(res?.status).toBe(200);
    expect(await res?.json()).toMatchObject({ written: true, audit_written: false });
    expect(
      errors.some((e) => e.includes("[admin/storage] audit write failed after a policy write")),
    ).toBe(true);
    expect(listDerivativeCarveOuts(stored(), BUCKET)).toEqual(["nm000201"]);
  });
});
