/**
 * A real environment for the compute gateway's storage and job suites (epic #2005 phase A3, #2008).
 *
 * Nothing here replaces business logic:
 *  - the database is bun:sqlite carrying EVERY production migration (`freshDb`), and, when asked
 *    for, a Miniflare D1 carrying the same migrations (the implementation `wrangler --local` runs);
 *  - the two private buckets are Miniflare's R2, the implementation `wrangler dev` runs, reached
 *    through the very bindings the Worker uses (`COMPUTE_RECORDS`, `COMPUTE_RESULTS`);
 *  - the S3 interface the signer addresses is one real local HTTP server over those same two
 *    buckets (`startComputeS3Standin`), reached through `globalThis.NEMAR_COMPUTE_S3_URL`, the
 *    override the production code honours, so the bindings are tested in a PRODUCTION-flagged
 *    environment and a presigned PUT lands in the bucket a binding then reads.
 *
 * `COMPUTE_R2_S3_ENDPOINT` is set to an address nothing listens on: if the override ever stopped
 * applying, a signed request would fail loudly instead of reaching anything.
 *
 * Under bun, reading `.body` of an object that Miniflare's Node-side proxy returns throws
 * `DataCloneError`; read `arrayBuffer()` or `text()`, as the code under test does.
 */

import type { Database } from "bun:sqlite";
import { Miniflare } from "miniflare";
import type { Bindings } from "../../src/types/bindings";
import { type ComputeS3Standin, startComputeS3Standin } from "./compute-s3-standin";
import { freshDb, realD1 } from "./d1";
import { startMiniflareWithD1Template } from "./miniflare-d1";
import { MINIFLARE_RECOVERY_BUDGET_MS, MiniflareKeeper, selectOne } from "./miniflare-lifecycle";
import { retryInfrastructure } from "./neurobagel-harness";

export const HARNESS_BUCKETS = {
  records: "nemar-compute-records",
  results: "nemar-compute-results",
} as const;

/** Recovery plus the default hook allowance for bucket cleanup, SQLite setup and caller seeds. */
export const COMPUTE_RESET_BUDGET_MS = MINIFLARE_RECOVERY_BUDGET_MS + 5_000;

export interface ComputeHarness {
  mf: Miniflare;
  records: R2Bucket;
  results: R2Bucket;
  standin: ComputeS3Standin;
  db: Database;
  /**
   * Only with `withD1`: a Miniflare D1 with every migration applied. It is never reset, except that a
   * new instance (see `reset`) starts from the migrations and the caller's `setup` again.
   */
  d1?: D1Database;
  /** Bindings: production-shaped (`ENVIRONMENT` is `production`) unless overridden. */
  env(over?: Partial<Bindings>): Bindings;
  /** Every key of a bucket. */
  keys(bucket: R2Bucket): Promise<string[]>;
  /**
   * Replace the Miniflare instance if it does not answer (a test abandoned at its timeout takes workerd
   * with it, see `miniflare-lifecycle.ts`), then empty both buckets, start a new database, and clear the
   * stand-in's log and failures. `mf`, `records`, `results` and `d1` are the new instance's afterwards:
   * read them after a reset, never keep them from before one.
   *
   * Give the calling hook the recovery budget plus its existing allowance for cleanup and seeding.
   */
  reset(): Promise<void>;
  dispose(): Promise<void>;
}

async function emptyBucket(bucket: R2Bucket): Promise<void> {
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ cursor });
    // One call per 1000 keys (the R2 bound), not one per object: a bucket holding the 2500-output
    // test's records otherwise outlasts the hook timeout and takes the workerd process with it.
    const keys = listed.objects.map((o) => o.key);
    for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

async function listKeys(bucket: R2Bucket): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ cursor });
    for (const o of listed.objects) out.push(o.key);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return out.sort();
}

/** One Miniflare instance of the harness: what `setup` receives, and what a replacement renews. */
export interface ComputeHarnessInstance {
  mf: Miniflare;
  records: R2Bucket;
  results: R2Bucket;
  d1?: D1Database;
}

export interface ComputeHarnessOptions {
  /** A Miniflare D1 with every migration applied, as `d1`. */
  withD1?: boolean;
  /**
   * Seed the instance. It runs after the migrations on the first start and again on every replacement
   * (`reset`), within the start budget, so D1 rows a suite seeds belong here: a row seeded once in a
   * `beforeAll` is gone after a replacement. Objects put in a bucket here do not outlast the next `reset`,
   * which empties both buckets.
   */
  setup?: (instance: ComputeHarnessInstance) => Promise<void>;
}

export async function startComputeHarness(
  opts: ComputeHarnessOptions = {},
): Promise<ComputeHarness> {
  const start = () =>
    retryInfrastructure("miniflare", async (): Promise<ComputeHarnessInstance> => {
      return startMiniflareWithD1Template(
        opts.withD1 ? ["DB"] : undefined,
        (d1Persist) =>
          new Miniflare({
            d1Persist,
            modules: true,
            script: "export default { fetch() { return new Response('ok') } }",
            compatibilityDate: "2024-12-01",
            r2Buckets: ["COMPUTE_RECORDS", "COMPUTE_RESULTS"],
            ...(opts.withD1 ? { d1Databases: ["DB"] } : {}),
          }),
        async (mf) => {
          const records = (await mf.getR2Bucket("COMPUTE_RECORDS")) as unknown as R2Bucket;
          const results = (await mf.getR2Bucket("COMPUTE_RESULTS")) as unknown as R2Bucket;
          await records.list({ limit: 1 });
          await results.list({ limit: 1 });
          let d1: D1Database | undefined;
          if (opts.withD1) {
            d1 = (await mf.getD1Database("DB")) as unknown as D1Database;
          }
          const instance = { mf, records, results, d1 };
          await opts.setup?.(instance);
          return instance;
        },
      );
    });
  const keeper = await MiniflareKeeper.start({
    start,
    // A bucket list where there is no D1: the R2-only harness has nothing to `SELECT 1` on.
    probe: (live) => (live.d1 ? selectOne(live.d1) : live.records.list({ limit: 1 })),
  });
  const infra = keeper.current;

  const buckets: Record<string, R2Bucket> = {
    [HARNESS_BUCKETS.records]: infra.records,
    [HARNESS_BUCKETS.results]: infra.results,
  };
  // The stand-in reads this map on every request, so a replacement instance's buckets go in here.
  const standin = startComputeS3Standin({ buckets });
  const previous = (globalThis as { NEMAR_COMPUTE_S3_URL?: string }).NEMAR_COMPUTE_S3_URL;
  (globalThis as { NEMAR_COMPUTE_S3_URL?: string }).NEMAR_COMPUTE_S3_URL = standin.url;

  const harness: ComputeHarness = {
    mf: infra.mf,
    records: infra.records,
    results: infra.results,
    standin,
    db: freshDb(),
    d1: infra.d1,
    env(over = {}) {
      return {
        DB: realD1(harness.db),
        ENVIRONMENT: "production",
        COMPUTE_RECORDS: harness.records,
        COMPUTE_RESULTS: harness.results,
        COMPUTE_RECORDS_BUCKET_NAME: HARNESS_BUCKETS.records,
        COMPUTE_RESULTS_BUCKET_NAME: HARNESS_BUCKETS.results,
        COMPUTE_R2_ACCESS_KEY_ID: standin.accessKeyId,
        COMPUTE_R2_SECRET_ACCESS_KEY: standin.secretAccessKey,
        // Nothing listens here: the global override must be what the signer addresses.
        COMPUTE_R2_S3_ENDPOINT: "http://127.0.0.1:1",
        ...over,
      } as Bindings;
    },
    keys: listKeys,
    async reset() {
      if (await keeper.ensureAlive()) {
        const live = keeper.current;
        harness.mf = live.mf;
        harness.records = live.records;
        harness.results = live.results;
        harness.d1 = live.d1;
        buckets[HARNESS_BUCKETS.records] = live.records;
        buckets[HARNESS_BUCKETS.results] = live.results;
      }
      // Emptying is idempotent, so a platform-proxy connection that workerd closed while a test sat idle
      // (seen as ECONNRESET after a test that waits five seconds on a stalled stand-in, under load) is
      // retried, and only that: any other error is thrown at once (`isInfrastructureError`).
      await retryInfrastructure("miniflare r2 (reset)", () => emptyBucket(harness.records));
      await retryInfrastructure("miniflare r2 (reset)", () => emptyBucket(harness.results));
      harness.db.close();
      harness.db = freshDb();
      harness.standin.log.length = 0;
      harness.standin.clearFailures();
      harness.standin.clock.now = () => Date.now();
    },
    async dispose() {
      (globalThis as { NEMAR_COMPUTE_S3_URL?: string }).NEMAR_COMPUTE_S3_URL = previous;
      await keeper.dispose();
      harness.standin.stop();
    },
  };
  return harness;
}
