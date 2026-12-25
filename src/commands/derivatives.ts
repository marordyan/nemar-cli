/**
 * `nemar derivatives list`, `files` and `get`: read the public derivative store, signed in or not.
 *
 * The store answers JSON listings at `/` (every dataset with derivatives; `list` with no dataset),
 * `/<dataset>/` and `/<dataset>/<folder>/`, and a file at
 * `/<dataset>/<folder>/<path>` with a redirect to the public object; paths, shapes and words are
 * `shared/contract/derivative-host.ts`. The store is the one that goes with the API in use
 * (`derivativeStoreForApi`), or the one `--store` names. No API key or cookie is ever sent to it:
 * every request here is a bare `fetch` with no credentials.
 *
 * `get` writes each file under `<dir>/<folder>/`, at most four at once, first to a temporary name;
 * the bytes are counted and hashed as they arrive, and only a file whose size and SHA-256 match the
 * listing is renamed into place. A mismatch deletes the temporary file and fails the command. A file
 * already in place with the listed size and digest is skipped. The whole listing is checked before
 * anything is written: a path that leaves the folder, names one file twice (by case or Unicode
 * normalization) or is another file's directory refuses the listing.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import chalk from "chalk";
import { Command } from "commander";
import { formatBytesCli } from "../../shared/bytes.js";
import {
  DERIVATIVE_HOST_DATASETS_FORMAT,
  DERIVATIVE_HOST_DATASET_FORMAT,
  DERIVATIVE_HOST_FOLDER_FORMAT,
  type DerivativeHostDatasetAnswer,
  type DerivativeHostDatasetsAnswer,
  type DerivativeHostFile,
  type DerivativeHostFolder,
  type DerivativeHostFolderAnswer,
  UNREVIEWED_CANARY_LABEL,
  derivativeHostDatasetPath,
  derivativeHostFilePath,
  derivativeHostFolderPath,
  derivativeMadeBy,
  isReviewedRetention,
  readDerivativeHostProvenance,
} from "../../shared/contract/derivative-host.js";
import {
  DERIVATIVE_FOLDER_RE,
  RETENTION_CLASSES,
  type RetentionClass,
} from "../../shared/contract/derivatives.js";
import { failMessage } from "../lib/admin-command.js";
import { getApiUrl } from "../lib/api/client.js";
import { dataHostTimeoutMs, describeError, isPermittedTransport } from "../lib/data-hosts.js";
import { derivativeStoreForApi, parseDerivativeStore } from "../lib/derivative-store.js";
import { writeJson } from "../lib/json-output.js";
import { plain } from "../lib/terminal-text.js";

/** How many files `get` downloads at once. */
export const PARALLEL_DOWNLOADS = 4;

/** How many redirects a file read may follow (the store answers one, to the public object). */
const MAX_REDIRECTS = 5;

/** How long a request may go without progress before it is given up. */
const STALL_MS = 60_000;

/** A dataset id on the store: two letters and six digits. */
const DATASET_ID_RE = /^[a-z]{2}[0-9]{6}$/;

const SHA256_RE = /^[0-9a-f]{64}$/;

interface CommonOptions {
  json?: boolean;
  store?: string;
}

/** A failure that already has the sentence to print, and whether it is the store's own answer. */
class StoreFailure extends Error {
  constructor(
    message: string,
    readonly answered: boolean,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "StoreFailure";
  }
}

/** The store to read, or a failure saying why there is none. */
function resolveStore(option: string | undefined): string {
  if (option !== undefined) {
    const origin = parseDerivativeStore(option);
    if (origin === null) {
      throw new StoreFailure(
        `--store must be an https origin, like https://derivatives.nemar.org; got ${JSON.stringify(option)}.`,
        true,
      );
    }
    return origin;
  }
  let apiUrl: string | null = null;
  try {
    apiUrl = getApiUrl();
  } catch {
    apiUrl = null;
  }
  const store = apiUrl === null ? null : derivativeStoreForApi(apiUrl);
  if (store === null) {
    throw new StoreFailure(
      "This API has no default derivative store.",
      true,
      "Name one with --store, like --store https://derivatives.nemar.org.",
    );
  }
  return store;
}

function checkDataset(raw: string): string {
  if (DATASET_ID_RE.test(raw)) return raw;
  throw new StoreFailure(`"${plain(raw)}" is not a dataset id (like nm000108).`, true);
}

function checkFolder(raw: string): string {
  if (DERIVATIVE_FOLDER_RE.test(raw)) return raw;
  throw new StoreFailure(
    `"${plain(raw)}" is not a derivative folder name; see \`nemar derivatives list <dataset>\`.`,
    true,
  );
}

/**
 * A listed file path as local path segments, or null when it could address anything outside the
 * folder: an empty, `.` or `..` segment, a leading slash, a backslash or a control character.
 */
export function safeRelativePath(path: string): string[] | null {
  if (path === "" || path.startsWith("/") || /[\\\p{Cc}]/u.test(path)) return null;
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  return segments;
}

interface StoreRequest {
  response: Response;
  /** Restart the stall timer: call it on every chunk that arrives. */
  stall: () => void;
  /** Whether the stall timer ended the request. */
  stalled: () => boolean;
  /** How long a request may go without data, in seconds, for a sentence. */
  stallSeconds: number;
  done: () => void;
}

/**
 * A request with no credentials, a stall timeout, and redirects followed only over https. `accept` is
 * the `Accept` header; `identity` asks for the bytes as stored, so the digest is of what is listed.
 */
async function storeFetch(
  store: string,
  path: string,
  accept: string,
  identity = false,
): Promise<StoreRequest> {
  const abort = new AbortController();
  const stallMs = dataHostTimeoutMs(STALL_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stalled = false;
  const stall = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      abort.abort();
    }, stallMs);
  };
  const done = () => {
    if (timer !== undefined) clearTimeout(timer);
  };
  const request = { stall, stalled: () => stalled, stallSeconds: stallMs / 1000, done };
  const headers: Record<string, string> = { Accept: accept };
  if (identity) headers["Accept-Encoding"] = "identity";
  let url = new URL(path, store);
  try {
    for (let hop = 0; ; hop++) {
      stall();
      const response = await fetch(url, {
        headers,
        redirect: "manual",
        credentials: "omit",
        signal: abort.signal,
      });
      if (response.status < 300 || response.status >= 400 || response.status === 304) {
        return { response, ...request };
      }
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (location === null || hop >= MAX_REDIRECTS) {
        throw new StoreFailure(
          "The derivative store answered a redirect that cannot be followed.",
          false,
        );
      }
      const next = new URL(location, url);
      if (!isPermittedTransport(next, store) || next.username !== "" || next.password !== "") {
        throw new StoreFailure(
          "The derivative store redirected to an address that is not https.",
          true,
        );
      }
      url = next;
    }
  } catch (error) {
    done();
    if (error instanceof StoreFailure) throw error;
    if (stalled) {
      throw new StoreFailure(
        `The derivative store at ${store} sent no answer for ${request.stallSeconds} s.`,
        true,
        "Check your network and try again.",
      );
    }
    throw new StoreFailure(
      `The derivative store at ${store} could not be reached (${describeError(error)}).`,
      false,
      "Check your network and try again.",
    );
  }
}

/** The failure for a refusal: the store's word, said as a sentence. */
async function refusal(response: Response, notFound: string): Promise<StoreFailure> {
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  const word = typeof body?.error === "string" ? body.error : undefined;
  if (response.status === 404) {
    return new StoreFailure(
      notFound,
      true,
      "Only stored derivatives of public datasets are listed; the store answers the same for anything else.",
    );
  }
  if (response.status === 503 || word === "unavailable") {
    return new StoreFailure(
      "The derivative store is unavailable now.",
      true,
      "Try again in a minute.",
    );
  }
  if (word === "store_error") {
    return new StoreFailure(
      "The derivative store failed to read its storage.",
      true,
      "Try again later.",
    );
  }
  return new StoreFailure(
    `The derivative store answered ${response.status}${word ? ` (${plain(word)})` : ""}.`,
    false,
  );
}

async function readJson<T>(store: string, path: string, notFound: string): Promise<T> {
  const { response, done } = await storeFetch(store, path, "application/json");
  try {
    if (!response.ok) throw await refusal(response, notFound);
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof StoreFailure) throw error;
    throw new StoreFailure("The derivative store answered something that is not JSON.", false);
  } finally {
    done();
  }
}

type ReadableFolder = Omit<DerivativeHostFolder, "generated_by"> & { generated_by?: unknown };
type ReadableDatasetAnswer = Omit<DerivativeHostDatasetAnswer, "folders"> & {
  folders: ReadableFolder[];
};
type ReadableFolderAnswer = Omit<DerivativeHostFolderAnswer, "folder"> & {
  folder: ReadableFolder;
};

function isFolder(value: unknown): value is ReadableFolder {
  const f = value as Partial<ReadableFolder> | null;
  return (
    typeof f === "object" &&
    f !== null &&
    typeof f.folder === "string" &&
    typeof f.recipe === "string" &&
    typeof f.recipe_version === "string" &&
    typeof f.version === "string" &&
    typeof f.input === "string" &&
    typeof f.retention === "string" &&
    typeof f.reviewed === "boolean" &&
    typeof f.stored_at === "string" &&
    typeof f.object_count === "number" &&
    typeof f.bytes === "number"
  );
}

function isFile(value: unknown): value is DerivativeHostFile {
  const f = value as Partial<DerivativeHostFile> | null;
  return (
    typeof f === "object" &&
    f !== null &&
    typeof f.path === "string" &&
    typeof f.size === "number" &&
    Number.isSafeInteger(f.size) &&
    f.size >= 0 &&
    typeof f.sha256 === "string" &&
    SHA256_RE.test(f.sha256)
  );
}

const unexpected = () =>
  new StoreFailure(
    "The derivative store answered a listing this CLI does not read.",
    false,
    "Update the CLI.",
  );

async function readRoot(store: string): Promise<DerivativeHostDatasetsAnswer> {
  const answer = await readJson<DerivativeHostDatasetsAnswer>(
    store,
    "/",
    `The derivative store at ${store} lists no datasets.`,
  );
  if (
    answer?.format !== DERIVATIVE_HOST_DATASETS_FORMAT ||
    !Array.isArray(answer.datasets) ||
    !answer.datasets.every(
      (d) => typeof d?.dataset_id === "string" && typeof d.folders === "number",
    )
  ) {
    throw unexpected();
  }
  return answer;
}

async function readDataset(store: string, dataset: string): Promise<ReadableDatasetAnswer> {
  const answer = await readJson<ReadableDatasetAnswer>(
    store,
    derivativeHostDatasetPath(dataset),
    `${dataset} has no public derivatives at ${store}.`,
  );
  if (
    answer?.format !== DERIVATIVE_HOST_DATASET_FORMAT ||
    !Array.isArray(answer.folders) ||
    !answer.folders.every(isFolder)
  ) {
    throw unexpected();
  }
  return answer;
}

async function readFolder(
  store: string,
  dataset: string,
  folder: string,
): Promise<ReadableFolderAnswer> {
  const answer = await readJson<ReadableFolderAnswer>(
    store,
    derivativeHostFolderPath(dataset, folder),
    `${dataset} has no public derivative ${folder} at ${store}.`,
  );
  if (
    answer?.format !== DERIVATIVE_HOST_FOLDER_FORMAT ||
    !isFolder(answer.folder) ||
    !Array.isArray(answer.files) ||
    !answer.files.every(isFile)
  ) {
    throw unexpected();
  }
  return answer;
}

/** `canary (Unreviewed canary)`, or the class alone for a reviewed derivative. */
export function classLabel(folder: Pick<DerivativeHostFolder, "retention" | "reviewed">): string {
  const known = (RETENTION_CLASSES as readonly string[]).includes(folder.retention);
  const unreviewed =
    !folder.reviewed || (known && !isReviewedRetention(folder.retention as RetentionClass));
  return unreviewed
    ? `${plain(folder.retention)} (${UNREVIEWED_CANARY_LABEL})`
    : plain(folder.retention);
}

const day = (iso: string): string => plain(iso).slice(0, 10);

function printFolder(f: ReadableFolder): void {
  const row = (label: string, value: string) => console.log(`    ${label.padEnd(9)} ${value}`);
  console.log(`  ${chalk.bold(plain(f.folder))}`);
  row("recipe", `${plain(f.recipe)} ${plain(f.recipe_version)}`);
  row("dataset", `${plain(f.version)}, ${plain(f.input)} input`);
  const label = classLabel(f);
  row("class", f.reviewed ? label : chalk.yellow(label));
  row("stored", day(f.stored_at));
  row("files", `${f.object_count}, ${formatBytesCli(f.bytes)}`);
  if (typeof f.license === "string" && f.license !== "") row("license", plain(f.license));
}

function fail(error: unknown, json: boolean | undefined): void {
  if (error instanceof StoreFailure) {
    failMessage(error.message, { json, answered: error.answered, hint: error.hint });
    return;
  }
  failMessage(`The command failed (${describeError(error)}).`, { json, answered: false });
}

async function listAction(datasetArg: string | undefined, options: CommonOptions): Promise<void> {
  try {
    if (datasetArg === undefined) {
      await listRoot(resolveStore(options.store), options.json);
      return;
    }
    const dataset = checkDataset(datasetArg);
    const store = resolveStore(options.store);
    const answer = await readDataset(store, dataset);
    if (options.json) {
      await writeJson({ ...answer, store }, 2);
      return;
    }
    const n = answer.folders.length;
    console.log(`${dataset}: ${n} public derivative${n === 1 ? "" : "s"} at ${store}`);
    for (const f of answer.folders) {
      console.log("");
      printFolder(f);
    }
  } catch (error) {
    fail(error, options.json);
  }
}

/** `nemar derivatives list` with no dataset: every dataset the store lists. */
async function listRoot(store: string, json: boolean | undefined): Promise<void> {
  const answer = await readRoot(store);
  if (json) {
    await writeJson({ ...answer, store }, 2);
    return;
  }
  const n = answer.datasets.length;
  console.log(`${n} dataset${n === 1 ? "" : "s"} with public derivatives at ${store}`);
  for (const d of answer.datasets) {
    console.log(`  ${plain(d.dataset_id)}  ${d.folders} folder${d.folders === 1 ? "" : "s"}`);
  }
}

async function filesAction(
  datasetArg: string,
  folderArg: string,
  options: CommonOptions,
): Promise<void> {
  try {
    const dataset = checkDataset(datasetArg);
    const folder = checkFolder(folderArg);
    const store = resolveStore(options.store);
    const answer = await readFolder(store, dataset, folder);
    if (options.json) {
      await writeJson({ ...answer, store }, 2);
      return;
    }
    const total = answer.files.reduce((sum, f) => sum + f.size, 0);
    console.log(
      `${dataset}/${folder}: ${answer.files.length} files, ${formatBytesCli(total)} (${classLabel(answer.folder)})`,
    );
    const generated = readDerivativeHostProvenance(answer.folder.generated_by);
    if (generated !== null) {
      console.log(
        `  Made by ${derivativeMadeBy(generated, (value) => plain(stripVTControlCharacters(value)))}`,
      );
    }
    const width = Math.max(0, ...answer.files.map((f) => formatBytesCli(f.size).length));
    for (const f of answer.files) {
      console.log(`  ${formatBytesCli(f.size).padStart(width)}  ${f.sha256}  ${plain(f.path)}`);
    }
  } catch (error) {
    fail(error, options.json);
  }
}

interface GetOptions extends CommonOptions {
  to?: string;
  file?: string;
}

interface ListedFile {
  path: string;
  size: number;
  sha256: string;
}

/** Why a file was not kept: the store's answer, bytes that do not match the listing, or this machine. */
type FailureKind = "store" | "mismatch" | "local";

type FileOutcome =
  | (ListedFile & { status: "downloaded" })
  | (ListedFile & { status: "skipped" })
  | (ListedFile & { status: "failed"; failure: FailureKind; reason: string });

/** The infix of a file's temporary name while it downloads. */
const PART_INFIX = ".nemar-part-";

/** The random suffix of a temporary name: six bytes as twelve hexadecimal digits. */
const PART_SUFFIX_BYTES = 6;

/** Whether `name` is a temporary name this command made for the file named `base`. */
export function isPartOf(name: string, base: string): boolean {
  if (!name.startsWith(`${base}${PART_INFIX}`)) return false;
  return new RegExp(`^[0-9a-f]{${PART_SUFFIX_BYTES * 2}}$`).test(
    name.slice(base.length + PART_INFIX.length),
  );
}

/** The SHA-256 of a file on disk. */
async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Whether `path` already holds exactly this listed file. */
async function alreadyHere(path: string, file: DerivativeHostFile): Promise<boolean> {
  if (!existsSync(path)) return false;
  const stat = statSync(path);
  if (!stat.isFile() || stat.size !== file.size) return false;
  return (await sha256OfFile(path)) === file.sha256;
}

/** Delete the temporary files an earlier, interrupted run left beside `target`. */
function removeParts(target: string): void {
  const base = basename(target);
  for (const name of readdirSync(dirname(target))) {
    if (isPartOf(name, base)) rmSync(join(dirname(target), name), { force: true });
  }
}

/** Download one listed file to `target`, through a temporary name, checked before it is renamed. */
async function downloadOne(
  store: string,
  dataset: string,
  folder: string,
  file: DerivativeHostFile,
  target: string,
): Promise<FileOutcome> {
  const base = { path: file.path, size: file.size, sha256: file.sha256 };
  const failed = (failure: FailureKind, reason: string): FileOutcome => ({
    ...base,
    status: "failed",
    failure,
    reason,
  });
  try {
    if (await alreadyHere(target, file)) return { ...base, status: "skipped" };
    mkdirSync(dirname(target), { recursive: true });
    removeParts(target);
  } catch (error) {
    return failed("local", `cannot write here (${describeError(error)})`);
  }
  let request: StoreRequest;
  try {
    request = await storeFetch(
      store,
      derivativeHostFilePath(dataset, folder, file.path),
      "*/*",
      true,
    );
  } catch (error) {
    return failed("store", error instanceof Error ? error.message : "the store could not be read");
  }
  const { response, stall, stalled, stallSeconds, done } = request;
  const temp = `${target}${PART_INFIX}${randomBytes(PART_SUFFIX_BYTES).toString("hex")}`;
  // Whether the step that failed wrote to this machine or read from the network.
  let writing = false;
  try {
    if (!response.ok || response.body === null) {
      return failed("store", (await refusal(response, "the store does not serve it")).message);
    }
    const encoding = response.headers.get("content-encoding");
    const coding = encoding?.trim().toLowerCase() ?? "";
    if (coding !== "" && coding !== "identity") {
      return failed(
        "store",
        `the store sent the file encoded (${plain(encoding)}), so its digest cannot be checked`,
      );
    }
    const hash = createHash("sha256");
    let received = 0;
    let tooLong = false;
    writing = true;
    const handle = await open(temp, "w");
    try {
      writing = false;
      for await (const chunk of response.body) {
        stall();
        received += chunk.byteLength;
        if (received > file.size) {
          tooLong = true;
          break;
        }
        hash.update(chunk);
        writing = true;
        await handle.write(chunk);
        writing = false;
      }
    } finally {
      await handle.close();
    }
    if (tooLong || received !== file.size) {
      rmSync(temp, { force: true });
      return failed(
        "mismatch",
        `size mismatch: the listing says ${file.size} bytes, ${tooLong ? "more" : `${received}`} arrived`,
      );
    }
    if (hash.digest("hex") !== file.sha256) {
      rmSync(temp, { force: true });
      return failed("mismatch", "SHA-256 mismatch: the bytes are not the listed file");
    }
    writing = true;
    renameSync(temp, target);
    return { ...base, status: "downloaded" };
  } catch (error) {
    rmSync(temp, { force: true });
    if (writing) return failed("local", `cannot write here (${describeError(error)})`);
    if (stalled()) return failed("store", `no data for ${stallSeconds} s; run again to resume`);
    return failed("store", `the download was interrupted (${describeError(error)})`);
  } finally {
    await response.body?.cancel().catch(() => {});
    done();
  }
}

/** Run `work` over `items`, at most `limit` at once, keeping the order of the results. */
async function pooled<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const runner = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
  return results;
}

/**
 * Where each listed file goes under `root`, or a failure when the listing could write anywhere else
 * or write one place twice: a path that leaves the folder, two paths that are the same file on a
 * case-insensitive or normalizing file system, a path that is also another path's directory, and a
 * name this command uses for its temporary files.
 */
export function planTargets(
  files: DerivativeHostFile[],
  root: string,
): { file: DerivativeHostFile; target: string }[] {
  const refuse = (what: string, path: string) =>
    new StoreFailure(
      `The listing names ${what} (${JSON.stringify(plain(path))}); nothing was written.`,
      false,
    );
  const planned: { file: DerivativeHostFile; target: string }[] = [];
  const fileKeys = new Map<string, string>();
  const dirKeys = new Map<string, string>();
  for (const file of files) {
    const segments = safeRelativePath(file.path);
    const target = segments === null ? null : join(root, ...segments);
    if (segments === null || target === null || !target.startsWith(root + sep)) {
      throw refuse("a file outside the folder", file.path);
    }
    if ((segments[segments.length - 1] as string).includes(PART_INFIX)) {
      throw refuse("a file with the name of a temporary download", file.path);
    }
    const keys = segments.map(nameKey);
    const key = keys.join("/");
    if (fileKeys.has(key)) throw refuse("the same file twice", file.path);
    fileKeys.set(key, file.path);
    for (let i = 1; i < keys.length; i++) dirKeys.set(keys.slice(0, i).join("/"), file.path);
    planned.push({ file, target });
  }
  for (const [key, path] of fileKeys) {
    if (dirKeys.has(key)) throw refuse("a file that is also a directory", path);
  }
  return planned;
}

/**
 * One name as a case-insensitive, normalizing file system compares it: NFC, full case folding (upper
 * then lower, so the long s and both sigmas meet their plain letters), and without the trailing dots
 * and spaces Windows drops.
 */
function nameKey(segment: string): string {
  return segment
    .normalize("NFC")
    .toUpperCase()
    .toLowerCase()
    .replace(/[. ]+$/, "");
}

/** A failure when `dir` exists and is not a directory. */
function checkDirectory(dir: string): void {
  if (existsSync(dir) && !statSync(dir).isDirectory()) {
    throw new StoreFailure(`${dir} is not a directory.`, true);
  }
}

async function getAction(
  datasetArg: string,
  folderArg: string,
  options: GetOptions,
): Promise<void> {
  try {
    const dataset = checkDataset(datasetArg);
    const folder = checkFolder(folderArg);
    const store = resolveStore(options.store);
    const to = resolve(options.to ?? ".");
    const root = join(to, folder);
    checkDirectory(to);
    checkDirectory(root);
    const answer = await readFolder(store, dataset, folder);
    // The whole listing is checked, so a hostile listing is refused whichever file is asked for.
    let planned = planTargets(answer.files, root);
    if (options.file !== undefined) {
      const wanted = options.file.replace(/^\/+/, "");
      planned = planned.filter(({ file }) => file.path === wanted);
      if (planned.length === 0) {
        throw new StoreFailure(
          `${dataset}/${folder} has no file ${JSON.stringify(plain(options.file))}.`,
          true,
          `See its files with \`nemar derivatives files ${dataset} ${folder}\`.`,
        );
      }
    }
    const outcomes = await pooled(planned, PARALLEL_DOWNLOADS, async ({ file, target }) => {
      const outcome = await downloadOne(store, dataset, folder, file, target);
      if (!options.json) {
        const name = plain(file.path);
        if (outcome.status === "downloaded") console.log(`  ${chalk.green("downloaded")} ${name}`);
        else if (outcome.status === "skipped")
          console.log(`  ${chalk.dim("already here")} ${name}`);
        else console.log(`  ${chalk.red("failed")} ${name}: ${outcome.reason}`);
      }
      return outcome;
    });
    const failed = outcomes.filter((o) => o.status === "failed");
    if (options.json) {
      await writeJson({ store, dataset_id: dataset, folder, to: root, files: outcomes }, 2);
    } else {
      const fetched = outcomes.filter((o) => o.status === "downloaded").length;
      const skipped = outcomes.filter((o) => o.status === "skipped").length;
      console.log(
        `${dataset}/${folder}: ${fetched} downloaded, ${skipped} already here, ${failed.length} failed, in ${root}`,
      );
    }
    if (failed.length > 0) {
      const n = failed.length;
      throw new StoreFailure(
        `${n} file${n === 1 ? " was" : "s were"} not downloaded; see the reasons above.`,
        // A store answer or a mismatch is an answer; only an unexpected local error may be a bug.
        failed.every((o) => o.failure !== "local"),
        "Run the command again to resume; files already in place are skipped.",
      );
    }
  } catch (error) {
    fail(error, options.json);
  }
}

const STORE_OPTION = "--store <url>";
const STORE_DESCRIPTION =
  "The derivative store to read (https); by default the one that goes with the API in use";

export const derivativesCommand = new Command("derivatives").description(
  "List and download the public derivatives of a dataset (no sign-in needed)",
);

derivativesCommand
  .command("list")
  .description(
    "List a dataset's public derivative folders, or with no dataset every dataset that has some",
  )
  .argument("[dataset]", "Dataset id (like nm000108)")
  .option("--json", "Print the store's listing as JSON")
  .option(STORE_OPTION, STORE_DESCRIPTION)
  .action(listAction);

derivativesCommand
  .command("files")
  .description("List the files of one derivative folder, with sizes and SHA-256 digests")
  .argument("<dataset>", "Dataset id (like nm000108)")
  .argument("<folder>", "The derivative folder, as `nemar derivatives list` names it")
  .option("--json", "Print the store's listing as JSON")
  .option(STORE_OPTION, STORE_DESCRIPTION)
  .action(filesAction);

derivativesCommand
  .command("get")
  .description("Download a derivative folder, or one of its files, checking each file's SHA-256")
  .argument("<dataset>", "Dataset id (like nm000108)")
  .argument("<folder>", "The derivative folder, as `nemar derivatives list` names it")
  .option("--to <dir>", "Directory to download into; files go under <dir>/<folder>/ (default: .)")
  .option("--file <path>", "Download only this file of the folder")
  .option("--json", "Print what was downloaded as JSON")
  .option(STORE_OPTION, STORE_DESCRIPTION)
  .addHelpText(
    "after",
    `
Each file is written under a temporary name, checked against the listed size and SHA-256,
then renamed into place; a file that does not match is deleted and the command fails.
A file already in place with the listed digest is skipped, so a second run resumes.

Examples:
  $ nemar derivatives list
  $ nemar derivatives list nm000108
  $ nemar derivatives files nm000108 <folder>
  $ nemar derivatives get nm000108 <folder> --to ./derivatives`,
  )
  .action(getAction);
