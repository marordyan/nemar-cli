/**
 * Where a job's output or a derivative's file lives, and the one way to read it (derivative-store-direct, card
 * D1). Every reader of the backend that names such an object asks this module for its `StoreRef` (a store and a
 * key) and reads it with `readStoreObject` or `headStoreObject`, which reach the ref's store through its own
 * binding or, for the public bucket, its own signer; none builds a key by hand. A writer takes the binding from
 * `storeBucket`, a server-side copy the bucket's name from `computeBucketOf`, and an upload or a result link is
 * signed only for a results ref (`resultsKeyOf`).
 *
 * THE FOUR STORES:
 *   `results`  the R2 results bucket (`COMPUTE_RESULTS`): a job's launcher files and, for a job that uploaded
 *              there, its outputs at `jobs/{id}/outputs/{path}` (`resultsOutputKey`)
 *   `records`  the private R2 records bucket (`COMPUTE_RECORDS`): a direct derivative's full files that carry the
 *              runner's hardware facts, at `derivative-records/{dataset}/{folder}/{path}`
 *   `legacy`   the R2 derivative bucket (`COMPUTE_DERIVATIVES`): a derivative row copied there, at its row's
 *              `location` (`d/{key}/`) and the file's path
 *   `public`   the public S3 bucket (`S3_BUCKET`): a direct derivative's public files, at
 *              `{dataset}/nemar-derivatives/{folder}/{path}`, beside the Zarr serving copy's `{dataset}/zarr/`
 * The folder grammar and the two prefixes are the shared contract's (`derivativeFolder`,
 * `derivativePublicPrefix`, `derivativeRecordsPrefix`).
 *
 * WHICH JOBS ARE DIRECT (card D2). A job's product goes direct when its outputs route decided so at its first
 * accepted request (`compute-outputs.ts`, behind the owner's `COMPUTE_PRODUCT_DIRECT`), and the decision is written
 * into the job's `declared.json` as `product_location` (the public prefix), `product_records` (the records prefix)
 * and `product_rule` (D6's `directRule`). `readJobProduct` reads those once per job, and every reader of a job's
 * outputs passes what it read to `jobOutputRef` (null: a results job). A row stored direct has a NULL `location`:
 * the store's insert writes NULL only for a stamp whose `product_signed_until` is set, and migration 0196's trigger
 * (`compute_derivatives_legacy_location`) writes `d/<key>/` on any row inserted without one whose stamp's product
 * was not signed direct, which covers a row an older Worker makes during a deploy. Whether a product file is the
 * private runner file is D6's `isPrivate` (`shared/contract/derivative-public-view.ts`), which every caller passes
 * as `isPrivateFull`; `NO_PRIVATE_FULL` stays for a caller that knows no file is private.
 *
 * A STORE THAT CANNOT BE REACHED IS `later`. An R2 binding that is absent, or an S3 configuration that is
 * incomplete, reads as `later` (try again), never as a refusal or an absence. A store that answers with an error
 * throws, as an R2 binding throws: each caller already treats a throw as a transient fault.
 */

import { createHash } from "node:crypto";
import { RECIPE_PRODUCT_OUTPUT_PREFIX } from "../../../shared/compute-recipes.js";
import { resultsLauncherKey, resultsOutputKey } from "../../../shared/contract/compute-launch.js";
import { LAUNCHER_FILES } from "../../../shared/contract/compute.js";
import { COMPUTE_JOB_ID_RE } from "../../../shared/contract/compute.js";
import type { DirectRule } from "../../../shared/contract/derivative-public-view.js";
import {
  DERIVATIVE_FOLDER_RE,
  DERIVATIVE_PUBLIC_PREFIX,
  DERIVATIVE_RECORDS_PREFIX,
  type DerivativeLocationFields,
  derivativePublicPrefix,
  derivativeRecordsPrefix,
} from "../../../shared/contract/derivatives.js";
import { type RunnerFactVerdict, runnerFactCheck } from "../lib/runner-fact-scan.js";
import type { Bindings } from "../types/bindings.js";
import { DERIVATIVE_OBJECT_PREFIX } from "./compute-derivative-constants.js";
import type { ComputeBucket } from "./compute-s3.js";
import {
  type DerivativeHead,
  derivativeRequestLimitMs,
  derivativeRequestSignal,
  fetchS3Object,
  headDerivativeChecksum,
  isContentEncoded,
  listDerivativeObjects,
  s3OptionsFromEnv,
} from "./s3.js";

/** The four stores an output or a derivative file can be in (see the header). */
export type StoreName = "results" | "records" | "legacy" | "public";

/** Where one object is: its store and its key in that store. */
export interface StoreRef {
  store: StoreName;
  key: string;
}

/**
 * What a reader may reach: the three R2 bindings and the public bucket's S3 configuration. A Worker's `Bindings`
 * is one; a reader that holds a single bucket passes that binding alone (`{ COMPUTE_RESULTS: bucket }`).
 */
export type StoreEnv = Partial<
  Pick<
    Bindings,
    | "COMPUTE_RESULTS"
    | "COMPUTE_RECORDS"
    | "COMPUTE_DERIVATIVES"
    | "S3_BUCKET"
    | "AWS_REGION"
    | "AWS_ACCESS_KEY_ID"
    | "AWS_SECRET_ACCESS_KEY"
    | "S3_ENDPOINT_URL"
    | "ENVIRONMENT"
  >
>;

/** Whether a product file (its path under `product/`) is one of the full files kept private in the records bucket. */
export type IsPrivateFull = (path: string) => boolean;

/** No product file is private: the predicate every caller passes until the redaction contract defines one. */
export const NO_PRIVATE_FULL: IsPrivateFull = () => false;

// --- The switch -----------------------------------------------------------------------------------------------

/**
 * The owner's switch of the direct store (card D2 decision 14; ADR 0175 decision 1): on only as the exact string
 * `"1"`. It is in no table of `backend/wrangler-sccn.toml` (`compute-product-direct-flag.test.ts`).
 */
export function productDirectEnabled(env: Pick<Bindings, "COMPUTE_PRODUCT_DIRECT">): boolean {
  const value: unknown = env.COMPUTE_PRODUCT_DIRECT;
  return typeof value === "string" && value === "1";
}

// --- A job's product, as its declaration says ------------------------------------------------------------------

/** The file the Worker keeps of what the launcher declared, under the job's prefix in the results bucket. */
export const DECLARED_FILE_NAME = "declared.json";

/** `jobs/{id}/declared.json`. A malformed job id throws. */
export function declaredKey(jobId: string): string {
  if (typeof jobId !== "string" || !COMPUTE_JOB_ID_RE.test(jobId)) {
    throw new RangeError("not a job id");
  }
  return `jobs/${jobId}/${DECLARED_FILE_NAME}`;
}

/**
 * Where a direct job's product goes, as its `declared.json` records it (card D2 decisions 1 and 3): the public
 * prefix, the records prefix, and how the store treats it (`as_written` or `checked`).
 */
export interface JobProduct {
  product_location: string;
  product_records: string;
  product_rule: DirectRule;
}

const PUBLIC_PREFIX_RE = new RegExp(`^([a-z]{2}[0-9]{6})/${DERIVATIVE_PUBLIC_PREFIX}/([^/]+)/$`);

/**
 * The folder two prefixes name together, when they are a well-formed pair: the public prefix
 * `{dataset}/nemar-derivatives/{folder}/` and the records prefix `derivative-records/{dataset}/{folder}/` of ONE
 * dataset and folder, the folder one `DERIVATIVE_FOLDER_RE` matches. Null otherwise.
 */
function productFolder(product: JobProduct): { dataset: string; folder: string } | null {
  const m = PUBLIC_PREFIX_RE.exec(product.product_location);
  if (m === null) return null;
  const [, dataset, folder] = m as unknown as [string, string, string];
  if (!DERIVATIVE_FOLDER_RE.test(folder)) return null;
  if (product.product_records !== `${DERIVATIVE_RECORDS_PREFIX}/${dataset}/${folder}/`) return null;
  return { dataset, folder };
}

/**
 * The product members of a parsed `declared.json`: a `JobProduct` when it names one (well formed, a rule D6
 * knows), null when it names none (a results job). A declaration that names a malformed one throws: it is the
 * Worker's own file, so that is a fault, not a results job.
 */
export function jobProductOf(declared: unknown): JobProduct | null {
  if (typeof declared !== "object" || declared === null || Array.isArray(declared)) {
    throw new RangeError("the declaration is not an object");
  }
  const d = declared as Record<string, unknown>;
  if (d.product_location === undefined && d.product_records === undefined) return null;
  const product = {
    product_location: d.product_location,
    product_records: d.product_records,
    product_rule: d.product_rule,
  };
  if (
    typeof product.product_location !== "string" ||
    typeof product.product_records !== "string" ||
    (product.product_rule !== "as_written" && product.product_rule !== "checked") ||
    productFolder(product as JobProduct) === null
  ) {
    throw new RangeError("the declaration names a malformed product");
  }
  return product as JobProduct;
}

/** The most of `declared.json` read to learn a job's product (the outputs body's own ceiling). */
const DECLARED_READ_MAX_BYTES = 64 * 1024 * 1024;

/**
 * A job's product, read once from its `declared.json` in the results bucket (card D2 decision 22): the
 * `JobProduct` of a direct job, or null for a job that uploaded to the results bucket or declared nothing yet.
 * A results bucket that is not bound, a read that fails, and a malformed declaration throw: each caller already
 * answers a throw as `later`.
 */
export async function readJobProduct(env: StoreEnv, jobId: string): Promise<JobProduct | null> {
  const read = await readStoreObject(
    env,
    { store: "results", key: declaredKey(jobId) },
    DECLARED_READ_MAX_BYTES,
  );
  if (read.kind === "later") throw new Error("the results store is not bound");
  if (read.kind === "absent") return null;
  if (read.kind === "too_large") throw new RangeError("the declaration is too large");
  return jobProductOf(JSON.parse(new TextDecoder().decode(read.bytes)));
}

// --- Locations ------------------------------------------------------------------------------------------------

/**
 * Where a job's declared output is. `product` is where a direct job's product goes, as the derivative location's
 * fields or as its declaration's two prefixes (`readJobProduct`), or null for a job that uploaded to the results
 * bucket. A null product, or an output outside `product/`, is in `results` at `resultsOutputKey(job.id,
 * outputPath)`; a direct job's `product/{p}` is in `records` under the records prefix when `isPrivateFull(p)`,
 * else in `public` under the public prefix. A product whose job is not this job (its folder does not end in the
 * job's id), an unsafe path, or a field outside the contract's rule throws.
 */
export function jobOutputRef(
  job: { id: string },
  product: DerivativeLocationFields | JobProduct | null,
  outputPath: string,
  isPrivateFull: IsPrivateFull,
): StoreRef {
  const results: StoreRef = { store: "results", key: resultsOutputKey(job.id, outputPath) };
  if (product === null || !outputPath.startsWith(RECIPE_PRODUCT_OUTPUT_PREFIX)) return results;
  const path = outputPath.slice(RECIPE_PRODUCT_OUTPUT_PREFIX.length);
  if ("product_location" in product) {
    const at = productFolder(product);
    if (at === null) throw new RangeError("the product location is malformed");
    if (!at.folder.endsWith(`_${job.id}`)) {
      throw new RangeError("the product location is another job's");
    }
    resultsOutputKey(job.id, outputPath); // the path's own checks
    return isPrivateFull(path)
      ? { store: "records", key: `${product.product_records}${path}` }
      : { store: "public", key: `${product.product_location}${path}` };
  }
  if (product.job_id !== job.id) throw new RangeError("the product location is another job's");
  return directRef(product, path, isPrivateFull);
}

/** A direct derivative's file `path` (relative to its folder): in `records` when it is a private full file, else `public`. */
function directRef(
  fields: DerivativeLocationFields,
  path: string,
  isPrivateFull: IsPrivateFull,
): StoreRef {
  return isPrivateFull(path)
    ? { store: "records", key: `${derivativeRecordsPrefix(fields)}${path}` }
    : { store: "public", key: `${derivativePublicPrefix(fields)}${path}` };
}

/** The columns of a derivative row that say where its files are. */
export interface LocatedDerivative {
  dataset_id: string;
  version: string;
  recipe: string;
  recipe_version: string;
  input: string;
  job_id: string;
  /**
   * Set for a row whose files were copied to the R2 derivative bucket (`d/{key}/`); null for a row stored direct,
   * whose files are under its folder's prefixes.
   */
  location: string | null;
}

/** The location fields of a row stored direct, from its own columns. */
const locationFieldsOf = (row: LocatedDerivative): DerivativeLocationFields => ({
  dataset: row.dataset_id,
  recipe: row.recipe,
  recipe_version: row.recipe_version,
  version: row.version,
  input: row.input,
  job_id: row.job_id,
});

/**
 * Where a derivative's file is, `path` relative to the derivative (as `product/{path}` was in its job): `legacy`
 * at `${location}${path}` for a row whose `location` is set; otherwise `records` or `public` as `jobOutputRef`
 * says for a direct job, from the row's own columns. An empty `path` is the prefix the derivative's files are under.
 */
export function derivativeFileRef(
  row: LocatedDerivative,
  path: string,
  isPrivateFull: IsPrivateFull,
): StoreRef {
  if (row.location !== null) return { store: "legacy", key: `${row.location}${path}` };
  return directRef(locationFieldsOf(row), path, isPrivateFull);
}

/** Where a job's outputs are listed in the results bucket: `jobs/{id}/outputs/`. A malformed job id throws. */
export function resultsOutputsPrefix(jobId: string): string {
  return resultsOutputKey(jobId, "x").slice(0, -1);
}

/** Where a job's launcher files are listed in the results bucket: `jobs/{id}/launcher/`. */
export function resultsLauncherPrefix(jobId: string): string {
  return resultsLauncherKey(jobId, LAUNCHER_FILES.result).slice(0, -LAUNCHER_FILES.result.length);
}

/** The location a row copied to the R2 derivative bucket has: `d/{key}/`. */
export function legacyDerivativeLocation(key: string): string {
  return `${DERIVATIVE_OBJECT_PREFIX}${key}/`;
}

/** The same location as SQL, for a statement that writes it from a key expression (`?1`, `key`). */
export function legacyDerivativeLocationSql(keyExpression: string): string {
  return `'${DERIVATIVE_OBJECT_PREFIX}' || ${keyExpression} || '/'`;
}

/**
 * The location an administrator reads for a row: its `location` when it was copied to the R2 derivative bucket,
 * else the public prefix of its folder (its private full files, when the predicate names any, are under the
 * records prefix).
 */
export function effectiveDerivativeLocation(row: LocatedDerivative): string {
  return row.location ?? derivativePublicPrefix(locationFieldsOf(row));
}

// --- Stores ---------------------------------------------------------------------------------------------------

/** The R2 binding of an R2 store, or null for the public bucket or a binding that is absent. */
export function storeBucket(env: StoreEnv, store: StoreName): R2Bucket | null {
  if (store === "results") return env.COMPUTE_RESULTS ?? null;
  if (store === "records") return env.COMPUTE_RECORDS ?? null;
  if (store === "legacy") return env.COMPUTE_DERIVATIVES ?? null;
  return null;
}

/** The name the compute S3 interface (server-side copies) gives an R2 store, or null for the public bucket. */
export function computeBucketOf(store: StoreName): ComputeBucket | null {
  if (store === "results") return "results";
  if (store === "records") return "records";
  if (store === "legacy") return "derivatives";
  return null;
}

/**
 * The key of a ref in the results bucket, the one bucket a result link or an upload address is signed for here.
 * Any other store throws: an address into another store is a separate, reviewed path, never this one.
 */
export function resultsKeyOf(ref: StoreRef): string {
  if (ref.store !== "results") throw new RangeError("no address is signed here for that store");
  return ref.key;
}

const present = (value: string | undefined): boolean =>
  typeof value === "string" && value.trim() !== "";

/** The public bucket's read options, or null when any of the four settings is absent. */
function publicOptions(env: StoreEnv) {
  if (
    !present(env.S3_BUCKET) ||
    !present(env.AWS_REGION) ||
    !present(env.AWS_ACCESS_KEY_ID) ||
    !present(env.AWS_SECRET_ACCESS_KEY)
  ) {
    return null;
  }
  // `s3OptionsFromEnv` reads only these four and the test-only endpoint override (with `ENVIRONMENT`).
  return s3OptionsFromEnv(env as Bindings);
}

/** The public bucket answered something other than the object or its absence. */
export class StoreReadError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`the public bucket answered ${status}`);
    this.name = "StoreReadError";
    this.status = status;
  }
}

/** An S3 entity tag without its quotes, as R2's `etag` is. */
const bareEtag = (value: string | null): string => (value ?? "").replace(/^"|"$/g, "");

/** A byte range of an object: `length` bytes from `offset`. */
export interface StoreRange {
  offset: number;
  length: number;
}

/**
 * One object's bytes, at most `maxBytes`: `ok` with the bytes, the object's size and its entity tag; `absent`;
 * `too_large` (its body is never read into memory); or `later` when the store cannot be reached. With `range`
 * only those bytes are read and `maxBytes` bounds them (a longer range is `too_large` with `size` the range's
 * length, and nothing is read); `size` is otherwise still the whole object's.
 */
export type StoreRead =
  | { kind: "ok"; bytes: Uint8Array; size: number; etag: string }
  | { kind: "absent" }
  | { kind: "too_large"; size: number }
  | { kind: "later" };

/** One object's size and entity tag, `absent`, or `later` when the store cannot be reached. */
export type StoreHead =
  | { kind: "ok"; size: number; etag: string }
  | { kind: "absent" }
  | { kind: "later" };

/**
 * Release a body that is not read. Best effort: one that cannot be cancelled is released by the runtime. The body
 * is reached inside the guard (`() => object.body`): a proxied R2 body can throw on cancel, and that must not
 * escape.
 */
async function release(body: () => ReadableStream | null | undefined): Promise<void> {
  try {
    await body()?.cancel();
  } catch {
    /* the runtime releases it */
  }
}

/**
 * Read one object through the store's own binding, or, for `public`, a GET signed with `s3OptionsFromEnv`. A
 * larger object than `maxBytes` is `too_large` and its body is never read; the bytes read are checked again,
 * because the object may change under the read.
 */
export async function readStoreObject(
  env: StoreEnv,
  ref: StoreRef,
  maxBytes: number,
  range?: StoreRange,
): Promise<StoreRead> {
  // A range longer than the bound is refused before anything is read: its bytes would be buffered first.
  if (range !== undefined && range.length > maxBytes)
    return { kind: "too_large", size: range.length };
  if (ref.store === "public") return readPublic(env, ref.key, maxBytes, range);
  const bucket = storeBucket(env, ref.store);
  if (bucket === null) return { kind: "later" };
  const object = await bucket.get(ref.key, range === undefined ? undefined : { range });
  if (object === null) return { kind: "absent" };
  if (range === undefined && object.size > maxBytes) {
    await release(() => object.body);
    return { kind: "too_large", size: object.size };
  }
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (bytes.byteLength > maxBytes) return { kind: "too_large", size: bytes.byteLength };
  return { kind: "ok", bytes, size: object.size, etag: object.etag };
}

/** A public object's bytes, read at most `maxBytes` (a body that runs past them is cancelled, `too_large`). */
async function readPublic(
  env: StoreEnv,
  key: string,
  maxBytes: number,
  range?: StoreRange,
): Promise<StoreRead> {
  const options = publicOptions(env);
  if (options === null) return { kind: "later" };
  const response = await fetchS3Object(options, key, {
    method: "GET",
    range:
      range === undefined
        ? undefined
        : `bytes=${range.offset}-${range.offset + Math.max(range.length, 1) - 1}`,
  });
  if (response.status === 404) {
    await release(() => response.body);
    return { kind: "absent" };
  }
  if (!response.ok) {
    await release(() => response.body);
    throw new StoreReadError(response.status);
  }
  const size = objectSizeOf(response);
  if (range === undefined && size !== null && size > maxBytes) {
    await release(() => response.body);
    return { kind: "too_large", size };
  }
  const bytes = await boundedBody(response.body, maxBytes);
  if (bytes === null) return { kind: "too_large", size: size ?? maxBytes + 1 };
  return {
    kind: "ok",
    bytes,
    size: size ?? bytes.byteLength,
    etag: bareEtag(response.headers.get("ETag")),
  };
}

/** The whole object's size an S3 answer states: a range's total, else its length; null when it states none. */
function objectSizeOf(response: Response): number | null {
  const total = /\/([0-9]+)$/.exec(response.headers.get("Content-Range") ?? "")?.[1];
  const text = total ?? response.headers.get("Content-Length");
  if (text === null || text === undefined || !/^[0-9]+$/.test(text)) return null;
  return Number(text);
}

/** A body's bytes, or null (and the body cancelled) once more than `maxBytes` have arrived. */
async function boundedBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/** One object's size and entity tag, through the store's own binding or, for `public`, a signed HEAD. */
export async function headStoreObject(env: StoreEnv, ref: StoreRef): Promise<StoreHead> {
  if (ref.store === "public") {
    const options = publicOptions(env);
    if (options === null) return { kind: "later" };
    const response = await fetchS3Object(options, ref.key, { method: "HEAD" });
    await release(() => response.body);
    if (response.status === 404) return { kind: "absent" };
    if (!response.ok) throw new StoreReadError(response.status);
    const size = objectSizeOf(response);
    if (size === null) throw new StoreReadError(response.status);
    return { kind: "ok", size, etag: bareEtag(response.headers.get("ETag")) };
  }
  const bucket = storeBucket(env, ref.store);
  if (bucket === null) return { kind: "later" };
  const head = await bucket.head(ref.key);
  if (head === null) return { kind: "absent" };
  return { kind: "ok", size: head.size, etag: head.etag };
}

/** What a listing says of one object: its size, and the SHA-256 the store returned (R2 only), else null. */
export interface StoreListed {
  size: number;
  sha256: string | null;
}

function hexOf(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += (bytes[i] as number).toString(16).padStart(2, "0");
  return out;
}

/**
 * Every object under `prefix` in one store, by full key (a listing is one subrequest per 1,000 objects): through
 * the store's binding, or, for `public`, a signed `ListObjectsV2` of one derivative folder (a prefix that is not
 * one throws). Null when the store cannot be reached (`later`).
 */
export async function listStoreObjects(
  env: StoreEnv,
  store: StoreName,
  prefix: string,
): Promise<Map<string, StoreListed> | null> {
  const found = new Map<string, StoreListed>();
  if (store === "public") {
    const options = publicOptions(env);
    if (options === null) return null;
    for (const o of await listDerivativeObjects(options, prefix)) {
      found.set(o.key, { size: o.size, sha256: null });
    }
    return found;
  }
  const bucket = storeBucket(env, store);
  if (bucket === null) return null;
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor });
    for (const object of listed.objects) {
      const checksum = (object as { checksums?: { sha256?: ArrayBuffer } }).checksums?.sha256;
      found.set(object.key, {
        size: object.size,
        sha256: checksum ? hexOf(new Uint8Array(checksum)) : null,
      });
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return found;
}

/** The public bucket's options, or null when its configuration is incomplete (the direct store is then dark). */
export function publicStoreOptions(env: StoreEnv) {
  return publicOptions(env);
}

/**
 * Where a row stored direct keeps a file of its folder in the records bucket, whatever `isPrivate` says of it: the
 * full `derivative.json` (card D2 decision 7) is there, beside the runner file. A copied row throws.
 */
export function derivativeRecordsRef(row: LocatedDerivative, path: string): StoreRef {
  if (row.location !== null) throw new RangeError("a copied row has no records prefix");
  return { store: "records", key: `${derivativeRecordsPrefix(locationFieldsOf(row))}${path}` };
}

/** The public prefix of a row stored direct (`{dataset}/nemar-derivatives/{folder}/`). A copied row throws. */
export function derivativePublicPrefixOf(row: LocatedDerivative): string {
  if (row.location !== null) throw new RangeError("a copied row has no public prefix");
  return derivativePublicPrefix(locationFieldsOf(row));
}

/** The records prefix of a row stored direct. A copied row throws. */
export function derivativeRecordsPrefixOf(row: LocatedDerivative): string {
  if (row.location !== null) throw new RangeError("a copied row has no records prefix");
  return derivativeRecordsPrefix(locationFieldsOf(row));
}

/** One object's size and SHA-256 (lowercase hex), `absent`, or `later` when the store cannot be reached. */
export type StoreHash =
  | { kind: "ok"; size: number; sha256: string }
  | { kind: "absent" }
  | { kind: "later" };

/** The bytes one ranged read of an R2 object takes when it is hashed. */
export const HASH_CHUNK_BYTES = 16 * 1024 * 1024;

/** The most one checked read may take in all, in request limits: five minutes, so 64 MiB passes at 0.25 MB a second. */
const CHECKED_READ_LIMITS = 5;

/**
 * The time limit of a read that may be long: its signal aborts (`TimeoutError`) when nothing has arrived for the
 * request limit (`derivativeRequestLimitMs`), and, with `limits`, once the whole read has taken that many of them.
 */
function readLimit(limits?: number): { signal: AbortSignal; arrived(): void; end(): void } {
  const controller = new AbortController();
  const ms = derivativeRequestLimitMs();
  const abandon = () =>
    controller.abort(new DOMException("the read took too long", "TimeoutError"));
  let stall = setTimeout(abandon, ms);
  const whole = limits === undefined ? undefined : setTimeout(abandon, ms * limits);
  return {
    signal: controller.signal,
    arrived() {
      clearTimeout(stall);
      stall = setTimeout(abandon, ms);
    },
    end() {
      clearTimeout(stall);
      if (whole !== undefined) clearTimeout(whole);
    },
  };
}

/**
 * Read one object and hash it chunk by chunk (`node:crypto`'s `createHash`, card D2 decision 22): never more than a
 * chunk in memory, whatever its size. For `public`, the body of a signed GET as it streams; for an R2 store, ranged
 * reads of `HASH_CHUNK_BYTES` through its binding (a binding's body stream cannot be read under the local R2 the
 * tests use, and a ranged read is the same bytes; the records bucket holds only a job's small runner file). A
 * refusal other than an absence throws, and so does a signed GET from which nothing arrives for
 * `DERIVATIVE_REQUEST_TIMEOUT_MS`: the limit is on the wait for the next bytes and not on the whole read, because the
 * file may be a gigabyte.
 */
export async function hashStoreObject(env: StoreEnv, ref: StoreRef): Promise<StoreHash> {
  if (ref.store !== "public") {
    const bucket = storeBucket(env, ref.store);
    if (bucket === null) return { kind: "later" };
    const head = await bucket.head(ref.key);
    if (head === null) return { kind: "absent" };
    const hash = createHash("sha256");
    let size = 0;
    for (let offset = 0; offset < head.size; offset += HASH_CHUNK_BYTES) {
      const length = Math.min(HASH_CHUNK_BYTES, head.size - offset);
      const part = await bucket.get(ref.key, { range: { offset, length } });
      if (part === null) return { kind: "absent" };
      const bytes = new Uint8Array(await part.arrayBuffer());
      size += bytes.byteLength;
      hash.update(bytes);
    }
    return { kind: "ok", size, sha256: hash.digest("hex") };
  }
  const options = publicOptions(env);
  if (options === null) return { kind: "later" };
  const limit = readLimit();
  try {
    const response = await fetchS3Object(options, ref.key, { method: "GET", signal: limit.signal });
    if (response.status === 404) {
      await release(() => response.body);
      return { kind: "absent" };
    }
    if (!response.ok) {
      await release(() => response.body);
      throw new StoreReadError(response.status);
    }
    const hash = createHash("sha256");
    let size = 0;
    if (response.body !== null) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        limit.arrived();
        size += value.byteLength;
        hash.update(value);
      }
    }
    return { kind: "ok", size, sha256: hash.digest("hex") };
  } finally {
    limit.end();
  }
}

/**
 * What one read of a public text file found: `checked` with the runner-fact verdict of its bytes, given only when
 * their size and SHA-256 are the expected ones; `mismatch` when they are not, or when the object is served under a
 * content encoding (nothing is said of facts, because the bytes are not the product's); `absent`; or `later` when the
 * store cannot be reached.
 */
export type PublicTextRead =
  | { kind: "checked"; verdict: RunnerFactVerdict }
  | { kind: "mismatch" }
  | { kind: "absent" }
  | { kind: "later" };

/**
 * Read one public `.json` or `.tsv` file once, hashing its bytes and checking them for a runner fact as they stream
 * (`runnerFactCheck`): never the whole file in memory, unless it is a small one. The read is abandoned when nothing
 * arrives for `DERIVATIVE_REQUEST_TIMEOUT_MS`, or once it has taken `CHECKED_READ_LIMITS` times that in all.
 * A refusal other than an absence, a body cut short of the length S3 stated (the runtime's own error), and a read
 * that is abandoned throw: nothing is known of the file, and the caller tries again. A body of another size than
 * expected is not read to its end.
 */
export async function checkPublicText(
  env: StoreEnv,
  ref: StoreRef,
  expected: { size: number; sha256: string },
): Promise<PublicTextRead> {
  if (ref.store !== "public" || !/\.(json|tsv)$/.test(ref.key)) {
    throw new RangeError("not a public text file");
  }
  const options = publicOptions(env);
  if (options === null) return { kind: "later" };
  const limit = readLimit(CHECKED_READ_LIMITS);
  try {
    const response = await fetchS3Object(options, ref.key, { method: "GET", signal: limit.signal });
    if (response.status === 404) {
      await release(() => response.body);
      return { kind: "absent" };
    }
    if (!response.ok) {
      await release(() => response.body);
      throw new StoreReadError(response.status);
    }
    if (isContentEncoded(response.headers)) {
      await release(() => response.body);
      return { kind: "mismatch" };
    }
    const stated = objectSizeOf(response);
    if (stated !== null && stated !== expected.size) {
      await release(() => response.body);
      return { kind: "mismatch" };
    }
    const hash = createHash("sha256");
    const check = runnerFactCheck(ref.key, expected.size);
    let size = 0;
    if (response.body !== null) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        limit.arrived();
        size += value.byteLength;
        if (size > expected.size) {
          await reader.cancel().catch(() => undefined);
          return { kind: "mismatch" };
        }
        hash.update(value);
        check.push(value);
      }
    }
    if (size !== expected.size || hash.digest("hex") !== expected.sha256)
      return { kind: "mismatch" };
    return { kind: "checked", verdict: check.finish() };
  } finally {
    limit.end();
  }
}

/**
 * A public object's size and the SHA-256 S3 verified at its upload (a HEAD in checksum mode, card D2 decision
 * 15), null when it was uploaded without a checksum, and whether it is served under a content encoding; `absent`; or
 * `later`. Only a derivative file's key.
 */
export async function headPublicChecksum(
  env: StoreEnv,
  key: string,
): Promise<DerivativeHead | { kind: "later" }> {
  const options = publicOptions(env);
  if (options === null) return { kind: "later" };
  return headDerivativeChecksum(options, key);
}

/**
 * Whether S3 answers a request of this method for a public object: with the object (a GET asks for its first byte
 * and waits for it) or with its absence. Any refusal, a broken connection and a time limit are no.
 */
export async function publicObjectAnswers(
  env: StoreEnv,
  key: string,
  method: "GET" | "HEAD",
): Promise<boolean> {
  const options = publicOptions(env);
  if (options === null) return false;
  try {
    const response = await fetchS3Object(options, key, {
      method,
      range: method === "GET" ? "bytes=0-0" : undefined,
      signal: derivativeRequestSignal(),
    });
    const reader = response.ok ? response.body?.getReader() : undefined;
    await reader?.read();
    await (reader ?? response.body)?.cancel().catch(() => undefined);
    // 416: the object is there and has no first byte.
    return response.ok || response.status === 404 || response.status === 416;
  } catch {
    return false;
  }
}
