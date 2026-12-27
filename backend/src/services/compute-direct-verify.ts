/**
 * Verifying a direct product's files in groups (ADR 0175 decision 4): the next files of a row stored direct, checked
 * a few at a time where they are, and one decision for all of them. `storeDirectRow` in `compute-derivatives.ts` is
 * the caller: it owns the row, its budgets and every write.
 *
 * ONE FILE. Its size and SHA-256 must be the manifest's. A signal (`.bzx`) is checked by one HEAD in checksum mode and
 * never read; a public `.json` or `.tsv` file of a `checked` version by one GET, hashed and checked for a runner fact
 * from the same bytes (`checkPublicText`); any other public file by the same HEAD, and read back only when S3 holds no
 * verified digest for it; a private file from the records bucket. An object served under a content encoding is not
 * the manifest's file: a client would read other bytes.
 *
 * ONE GROUP, decided after every file of it, by severity and never by which answer came first:
 *   1. a runner fact in any file: `facts`, whatever else was found;
 *   2. a file that is absent or not the manifest's: `mismatch`;
 *   3. otherwise the unbroken run of verified files at its start. A file that could not be read ends the run there.
 * No file is counted that was not verified, and nothing after an unread file is.
 *
 * A FILE THAT CANNOT BE READ is tried again at once, at most `DIRECT_TRIES` times in all and while the pass has
 * retries left, for what may pass (a broken connection, 429 or 5xx). One that still fails is left to a later turn, and
 * `reached` says whether the store answered a request of the same method for another file of the product: only then is
 * the failure this file's own, and only those turns count toward the row's end, so an outage ends no row, not even one
 * of GETs alone. A group in which `DIRECT_UNREAD_STOP` files failed starts no other file: a store that hangs would
 * cost a time limit for each. Such a group is not decided `mismatch`, because a file it never asked for may hold a
 * fact.
 *
 * WHAT IS NOT COVERED. A row that ends for a file nobody could read is looked over once for a runner fact in its other
 * files (`findDirectFacts`), as far as that pass's budget goes. A fact in the unread file itself, in a file past the
 * budget, or in one that also could not be read then is not found: the row ends `upload_mismatch`, not
 * `runner_facts_public`, and the public files stay readable by their address until the orphan sweep deletes them, at
 * least 7 days after the job ended. So does a row that ends for a wrong file: only its own group was looked at.
 */

import { isSignalFile } from "../../../shared/compute-recipes.js";
import { isPrivate } from "../../../shared/contract/derivative-public-view.js";
import { RUNNER_FACT_WHOLE_MAX_BYTES } from "../lib/runner-fact-scan.js";
import {
  type LocatedDerivative,
  type StoreEnv,
  StoreReadError,
  type StoreRef,
  checkPublicText,
  derivativeFileRef,
  hashStoreObject,
  headPublicChecksum,
  publicObjectAnswers,
} from "./compute-product-location.js";
import { DerivativeHeadError } from "./s3.js";

/** The requests in flight at most: a Worker may have six waiting for headers, and ADR 0195 leaves the sixth free. */
export const DIRECT_IN_FLIGHT = 5;

/** The files of a group at most. */
export const DIRECT_GROUP_FILES = 250;

/** The bytes a group reads at most, unless one larger file is a group of its own. Signals are not read. */
export const DIRECT_GROUP_READ_BYTES = 16 * 1024 * 1024;

/** The tries of one request, the first included. */
export const DIRECT_TRIES = 3;

/** The files of a group that may fail to be read before it starts no other. */
export const DIRECT_UNREAD_STOP = 5;

/** The longest pause before a try, times the number of the try that failed. */
const RETRY_PAUSE_MS = 200;

/** The most a checked row's public `.json` and `.tsv` files are read for the runner-fact check, each and all. */
export const DIRECT_CHECK_MAX_BYTES = 64 * 1024 * 1024;

/** A file of the product: its path in the derivative, its size and its SHA-256, as the manifest says. */
export interface DirectFile {
  path: string;
  size: number;
  sha256: string;
}

/** What verifying a group needs to know of its product. */
export interface DirectProduct {
  env: StoreEnv;
  row: LocatedDerivative;
  /** Every file of the product, in the order `copied` counts in. */
  files: readonly DirectFile[];
  /** Whether the version's public text files are checked for runner facts (`directRule`). */
  checked: boolean;
  /** The requests this pass may still send again. */
  retries: { left: number };
}

export type GroupVerdict =
  /** Files hold a runner fact, or are text the check cannot read: how many facts, an unreadable file as one. */
  | { kind: "facts"; count: number }
  | { kind: "mismatch" }
  /** The files verified in a row from the group's start, and the failure that ended them, if one did. */
  | { kind: "verified"; files: number; unread: { error: unknown; reached: boolean } | null };

const isCheckedText = (path: string): boolean => path.endsWith(".json") || path.endsWith(".tsv");

/**
 * Where the group that starts at `start` ends (exclusive): at most `most` files and `DIRECT_GROUP_FILES`, and at most
 * `DIRECT_GROUP_READ_BYTES` to read, a larger file in a group of its own. `read` is what the turn has read already
 * and `readMax` its limit: a file that would pass it waits for another turn, unless it is the first that is read.
 */
export function directGroupEnd(
  files: readonly DirectFile[],
  start: number,
  most: number,
  read: number,
  readMax: number,
): number {
  let end = start;
  let bytes = 0;
  for (; end < files.length && end - start < Math.min(most, DIRECT_GROUP_FILES); end++) {
    const file = files[end] as DirectFile;
    const signal = isSignalFile(file.path);
    const size = signal ? 0 : file.size;
    if (!signal && read + bytes > 0 && read + bytes + size > readMax) break;
    if (end > start && bytes + size > DIRECT_GROUP_READ_BYTES) break;
    bytes += size;
  }
  return end;
}

/** What the files of a group count against the turn's read limit: their sizes, signals none. */
export const directReadBytes = (files: readonly DirectFile[]): number =>
  files.reduce((sum, file) => sum + (isSignalFile(file.path) ? 0 : file.size), 0);

/** Whether a request that failed so may succeed if it is sent again now. A time limit that passed is not tried again. */
function mayPass(err: unknown): boolean {
  if (err instanceof StoreReadError || err instanceof DerivativeHeadError) {
    return err.status === 429 || err.status >= 500;
  }
  return !(err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
}

/** How a file is asked for: a request to S3 by its method, or a read from the records bucket. */
type Method = "GET" | "HEAD" | "records";

/** A request for a file that stayed unanswered, and how it was asked. */
class UnansweredError extends Error {
  constructor(
    readonly method: Method,
    cause: unknown,
  ) {
    super("a file could not be read", { cause });
    this.name = "UnansweredError";
  }
}

/**
 * `request`, sent again after a short random pause while it may pass, there are tries and the pass has retries, each
 * as many requests as a read of that method takes. Notes the method in `answered` when it is answered.
 */
async function withTries<T>(
  { retries, answered }: { retries: { left: number }; answered: Set<Method> },
  method: Method,
  request: () => Promise<T>,
): Promise<T> {
  const cost = method === "records" ? 2 : 1;
  for (let attempt = 1; ; attempt++) {
    try {
      const answer = await request();
      answered.add(method);
      return answer;
    } catch (err) {
      if (attempt >= DIRECT_TRIES || retries.left < cost || !mayPass(err)) {
        throw new UnansweredError(method, err);
      }
      retries.left -= cost;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * RETRY_PAUSE_MS * attempt));
    }
  }
}

/** One file's finding. A request that could not be answered throws. */
type Finding = { kind: "verified" } | { kind: "mismatch" } | { kind: "facts"; count: number };

const MISMATCH: Finding = { kind: "mismatch" };

const sameFile = (file: DirectFile, found: { size: number; sha256: string }): Finding =>
  found.size === file.size && found.sha256 === file.sha256 ? { kind: "verified" } : MISMATCH;

const notConfigured = (method: Method): Error =>
  new UnansweredError(method, new Error("the store is not configured"));

async function verifyFile(
  { env, checked, ...tries }: DirectProduct & { answered: Set<Method> },
  file: DirectFile,
  ref: StoreRef,
): Promise<Finding> {
  if (ref.store === "public") {
    if (checked && isCheckedText(file.path)) {
      if (file.size > DIRECT_CHECK_MAX_BYTES) return MISMATCH;
      const read = await withTries(tries, "GET", () => checkPublicText(env, ref, file));
      if (read.kind === "later") throw notConfigured("GET");
      if (read.kind !== "checked") return MISMATCH;
      if (read.verdict.kind === "clean") return { kind: "verified" };
      return { kind: "facts", count: read.verdict.kind === "fact" ? read.verdict.count : 1 };
    }
    const head = await withTries(tries, "HEAD", () => headPublicChecksum(env, ref.key));
    if (head.kind === "later") throw notConfigured("HEAD");
    if (head.kind === "absent" || head.encoded) return MISMATCH;
    // S3 verified this digest when the object was uploaded with a signed checksum: it is not read back.
    if (head.sha256 !== null) return sameFile(file, { size: head.size, sha256: head.sha256 });
  }
  // A signal goes direct only with a signed checksum, into the public store: without one it is never read back to
  // make up for it (ADR 0176 decision 8).
  if (isSignalFile(file.path)) return MISMATCH;
  const method = ref.store === "public" ? "GET" : "records";
  const read = await withTries(tries, method, () => hashStoreObject(env, ref));
  if (read.kind === "later") throw notConfigured(method);
  return read.kind === "absent" ? MISMATCH : sameFile(file, read);
}

/**
 * Whether S3 answers a request of `method` for a file of the product outside `[start, end)`: one request, for the
 * first one there is. False when there is none, so a product whose every file is unread is never blamed for it.
 */
async function storeAnswers(
  product: DirectProduct,
  start: number,
  end: number,
  method: "GET" | "HEAD",
): Promise<boolean> {
  for (const [index, file] of product.files.entries()) {
    if (index >= start && index < end) continue;
    const ref = derivativeFileRef(product.row, file.path, isPrivate);
    if (ref.store !== "public") continue;
    return publicObjectAnswers(product.env, ref.key, method);
  }
  return false;
}

/**
 * Verify the files `[start, end)` of a product, at most `DIRECT_IN_FLIGHT` at a time, and decide them together (see
 * the header). Text over `RUNNER_FACT_WHOLE_MAX_BYTES` that is checked as it streams is read one file at a time:
 * what one such check holds is bounded, and an isolate has 128 MB for all of them.
 */
export async function verifyDirectGroup(
  product: DirectProduct,
  start: number,
  end: number,
): Promise<GroupVerdict> {
  const refOf = (index: number): StoreRef =>
    derivativeFileRef(product.row, (product.files[index] as DirectFile).path, isPrivate);
  const streamed: number[] = [];
  const others: number[] = [];
  for (let index = start; index < end; index++) {
    const file = product.files[index] as DirectFile;
    const streams =
      product.checked && isCheckedText(file.path) && file.size > RUNNER_FACT_WHOLE_MAX_BYTES;
    (streams && !isPrivate(file.path) ? streamed : others).push(index);
  }
  const findings = new Map<number, Finding>();
  const failures = new Map<number, unknown>();
  const asking = { ...product, answered: new Set<Method>() };
  let facts = 0;
  // The first lane alone takes the streamed files, before any other.
  const lane = async (takesStreamed: boolean): Promise<void> => {
    while (facts === 0 && failures.size < DIRECT_UNREAD_STOP) {
      const index = (takesStreamed ? streamed.shift() : undefined) ?? others.shift();
      if (index === undefined) return;
      try {
        const finding = await verifyFile(asking, product.files[index] as DirectFile, refOf(index));
        findings.set(index, finding);
        if (finding.kind === "facts") facts += finding.count;
      } catch (err) {
        failures.set(index, err);
      }
    }
  };
  await Promise.all(Array.from({ length: DIRECT_IN_FLIGHT }, (_, i) => lane(i === 0)));
  if (facts > 0) return { kind: "facts", count: facts };
  const unasked = streamed.length + others.length > 0;
  if (!unasked && [...findings.values()].some((f) => f.kind === "mismatch")) return MISMATCH_GROUP;

  let index = start;
  while (index < end && findings.get(index)?.kind === "verified") index++;
  if (index === end) return { kind: "verified", files: end - start, unread: null };
  const [, failure] = [...failures].sort(([a], [b]) => a - b)[0] as [number, unknown];
  const method = failure instanceof UnansweredError ? failure.method : null;
  // The declaration and the manifest of this turn came from R2, so a file of the records bucket fails by itself. S3 is
  // known to answer when it answered so for another file, in this group or else in one more request.
  const reached =
    method === "records" ||
    (method !== null &&
      (asking.answered.has(method) || (await storeAnswers(product, start, end, method))));
  const error = failure instanceof UnansweredError ? failure.cause : failure;
  return { kind: "verified", files: index - start, unread: { error, reached } };
}

/**
 * How many runner facts the public text files from `start` on hold, as the first group that holds one says: each file
 * looked at is one of `budget`, and at most `readMax` bytes are read. 0 when none was found, which is not that there
 * is none (see the header).
 */
export async function findDirectFacts(
  product: DirectProduct,
  start: number,
  budget: { left: number },
  readMax: number,
): Promise<number> {
  if (!product.checked) return 0;
  const files = product.files
    .slice(start)
    .filter((file) => isCheckedText(file.path) && !isPrivate(file.path));
  const rest = { ...product, files };
  let read = 0;
  for (let at = 0; at < files.length && budget.left > 0; ) {
    const end = directGroupEnd(files, at, budget.left, read, readMax);
    if (end === at) return 0;
    budget.left -= end - at;
    const verdict = await verifyDirectGroup(rest, at, end);
    if (verdict.kind === "facts") return verdict.count;
    read += directReadBytes(files.slice(at, end));
    at = end;
  }
  return 0;
}

const MISMATCH_GROUP: GroupVerdict = { kind: "mismatch" };
