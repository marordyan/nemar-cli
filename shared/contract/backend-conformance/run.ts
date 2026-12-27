/**
 * The conformance suite of the backend contract, `nemar-backend` 1.0.0 (ADR 0197): does a backend do
 * what its descriptor says? {@link runBackendConformance} asks the backend through the `fetch` it is
 * given and answers one {@link CaseResult} for each case, so the same suite runs in a backend's own
 * tests, in process, and against a live origin. README.md beside this file lists the cases.
 *
 * ONE RULE WITH THE CLIENT. The suite reads a backend only through the functions of the contract
 * module, never through a copy of their rules, so the suite and a client cannot disagree. What a client
 * leaves out in silence, a word it does not know, the suite looks for in the raw document, because
 * nobody else would ever say that it was mistyped.
 *
 * WHAT IT SENDS. Only `GET` and `HEAD`, so a run changes nothing. A credential goes to the backend's own
 * origin and nowhere else ({@link ask}, the one place that attaches it), and no redirect is left to
 * `fetch` to follow. What it reads of an answer is bounded, as the contract asks of every client, and so
 * is the time it waits: a backend that never answers is a failure, never a run that hangs.
 *
 * WHAT IT SAYS. A `detail` holds statuses, header names, field names, counts and the contract's own
 * words, never a credential, a body or an address: it goes into public CI logs. At most
 * {@link BACKEND_TEXT_MAX} of its characters are the backend's choice.
 *
 * WHAT A PASS MEANS. A case passes only on what it saw. One that could not be asked, or whose answer
 * would be the same from a backend that does it wrong, is `skipped`; and one that a declared capability
 * keeps from being asked, because another is not declared, fails.
 *
 * It imports the contract module and nothing else and compiles under `strict`,
 * `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`, so a backend that is not built from this
 * repository copies the directory and the module byte for byte and holds them to `manifest.json`.
 */

import {
  BACKEND_API_VERSION_HEADER,
  BACKEND_CONTRACT_VERSION,
  BACKEND_DESCRIPTOR_MAX_BYTES,
  BACKEND_DESCRIPTOR_PATH,
  BACKEND_LIST_PAGES_MAX,
  type BackendCapability,
  type BackendCatalogPage,
  type BackendDescriptor,
  type BackendPath,
  type BackendRouteName,
  type BackendRouteValues,
  catalogListPath,
  currentManifestPath,
  expandBackendRoute,
  matchesDatasetId,
  parseBackendDescriptor,
  readCatalogListPage,
  resolveJsonPointer,
} from "../backend";

/** One request header that signs a caller in, as `{ header: "Authorization", value: "Bearer ..." }`. */
export interface ConformanceHeader {
  readonly header: string;
  readonly value: string;
}

/** An account, by what its client sends. */
export interface ConformanceCredential extends ConformanceHeader {
  /**
   * What git sends for the same account: `Basic`, with the API key as the password (ADR 0114). Without
   * it, the cases that ask the git route as this account are skipped.
   */
  readonly git?: ConformanceHeader;
}

/** The backend a run asks, and what only the caller can know about it. */
export interface ConformanceTarget {
  /** The backend's bare origin, as `https://api.example.org`. */
  readonly base: string;
  /** Sends one request. It leaves a redirect alone when `request.redirect` is "manual". */
  readonly fetch: (request: Request) => Promise<Response>;
  /**
   * A dataset the backend holds and `credential` (or, without one, anyone) may read, with a current
   * state that has a file git tracks and an annexed one.
   */
  readonly dataset: string;
  /** An id that matches the backend's `datasets.ids` and that it never holds. */
  readonly unknown: string;
  /**
   * The dataset the `errors` cases ask about: one that `credential` may read and `otherCredential` may
   * not. `dataset` when it is not given, which fails those cases when everyone may read `dataset`.
   */
  readonly restricted?: string;
  readonly credential?: ConformanceCredential;
  /** An account that may not read `restricted`. */
  readonly otherCredential?: ConformanceCredential;
  /** The longest one request may take, its body included, in milliseconds. */
  readonly requestTimeoutMs?: number;
  /** The longest the whole run may take, in milliseconds. */
  readonly runTimeoutMs?: number;
}

export interface CaseResult {
  /** Stable: a case keeps its id for as long as it asks the same question. */
  readonly id: string;
  readonly capability: "descriptor" | BackendCapability;
  /** "skipped" is a case that could not be asked, and why is in `detail`: it is not a pass. */
  readonly outcome: "pass" | "fail" | "skipped";
  readonly detail: string;
}

/** The most the suite reads of a manifest, in bytes; of any other answer but the descriptor. */
const MANIFEST_MAX_BYTES = 128 * 1024 * 1024;
const ANSWER_MAX_BYTES = 16 * 1024 * 1024;

/**
 * The deadlines when the caller gives none. Two minutes let the largest manifest the suite reads
 * through at just over 1 MiB a second, and ten hold a hundred requests of an ordinary backend many
 * times over.
 */
const REQUEST_TIMEOUT_MS = 120_000;
const RUN_TIMEOUT_MS = 600_000;

/** The longest a timer can be set for; a longer one fires at once. */
const TIMEOUT_MAX_MS = 2 ** 31 - 1;

/** The most redirects followed from a file's address to its bytes. */
const REDIRECTS_MAX = 5;

/** The most characters of one detail that a backend chose, as so many names of so many characters. */
const BACKEND_TEXT_MAX = 200;
const NAMES_MAX = 5;
const NAME_MAX = BACKEND_TEXT_MAX / NAMES_MAX;

/** The media type of git's smart HTTP advertisement of a fetch, which git compares whole. */
const GIT_ADVERTISEMENT = "application/x-git-upload-pack-advertisement";

/** The `checksum_algorithm` of a manifest entry whose bytes git itself holds; any other is annexed. */
const GIT_TRACKED = "git";

/** A git-annex key no backend holds: an object of one byte cannot have the digest zero. */
const ABSENT_KEY = `SHA256E-s1--${"0".repeat(64)}`;

/** A ref no dataset has. */
const ABSENT_REF = "conformance-no-such-ref";

/** Stands in a route for the value to be read out of an address ({@link valueInAddress}). */
const MARK = "conformance-mark";

/** Asks for the bytes as they are: an edge that compresses an answer takes its Content-Length off. */
const AS_IS = { "Accept-Encoding": "identity" };

/**
 * The headers a detail names. The answers they are read from came to a credential, which the name of any
 * other could repeat, whole or in part.
 */
const NAMED_HEADERS: readonly string[] = [
  "accept-ranges",
  "access-control-allow-origin",
  "age",
  "allow",
  "cache-control",
  "cf-cache-status",
  "cf-ray",
  "content-disposition",
  "content-encoding",
  "content-length",
  "content-range",
  "content-type",
  "date",
  "etag",
  "expires",
  "last-modified",
  "link",
  "location",
  "retry-after",
  "server",
  "server-timing",
  "set-cookie",
  "vary",
  "www-authenticate",
  "x-cache",
  "x-request-id",
];

/** Ends a case that does not pass. Thrown, so that a case reads as the steps of its question. */
class CaseEnd extends Error {
  readonly outcome: "fail" | "skipped";

  constructor(outcome: "fail" | "skipped", detail: string) {
    super(detail);
    this.outcome = outcome;
  }
}

function fail(detail: string): never {
  throw new CaseEnd("fail", detail);
}

function skip(detail: string): never {
  throw new CaseEnd("skipped", detail);
}

/** What the suite reads of a manifest entry; {@link badEntryField} is the whole rule. */
interface ManifestEntry {
  readonly path: string;
  readonly size: number;
  readonly bytes_url: string;
  readonly checksum_algorithm?: string;
}

/** What the cases of one run have learned so far; a case that lacks something is skipped. */
interface Run {
  readonly target: ConformanceTarget;
  readonly origin: string;
  readonly requestTimeoutMs: number;
  readonly runTimeoutMs: number;
  /** When the run ends, on the clock of `performance.now()`. */
  readonly endsAt: number;
  /** The run's deadline has passed: no case is asked any more. */
  over?: boolean;
  /** The descriptor's answer to a caller with no credential. */
  answer?: { readonly headers: Headers; readonly bytes: Uint8Array; readonly document: unknown };
  descriptor?: BackendDescriptor;
  /** How many entries the largest first page of the list held. */
  listed?: number;
  /** The catalog item answer of `target.dataset`. */
  item?: { readonly document: unknown };
  entries?: readonly ManifestEntry[];
  /** The manifest of `target.restricted`, when it is another dataset, as its reader is given it. */
  restrictedEntries?: Promise<readonly ManifestEntry[]>;
}

/** `value`, or the end of a case that cannot go on because the case `id` did not pass. */
function needs<T>(value: T | undefined, id: string): T {
  return value === undefined ? skip(`needs ${id}`) : value;
}

/** A name out of an answer, as a detail may hold it: a plain word, never text that could be more. */
function printable(name: string): string {
  return name.length <= NAME_MAX && /^[\w.-]+$/.test(name) ? name : "(no plain word)";
}

const listOfNames = (names: readonly string[]): string => names.slice(0, NAMES_MAX).join(", ");

// ---------------------------------------------------------------------------------------------------
// Asking and reading
// ---------------------------------------------------------------------------------------------------

/** How much of a body to read, and whether its bytes are wanted or only their number. */
interface Reading {
  readonly max: number;
  readonly keep: boolean;
}

interface Ask {
  readonly method?: "GET" | "HEAD";
  readonly headers?: Readonly<Record<string, string>>;
  readonly credential?: ConformanceHeader | undefined;
  /** What to read of an answer, by its status. A body nobody asks for is let go of. */
  readonly read?: (status: number, headers: Headers) => Reading | undefined;
}

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly bytes: Uint8Array;
  /** How many bytes were read. */
  readonly length: number;
  /** The body is longer than what was to be read of it, which is this many bytes. */
  readonly longerThan?: number;
}

/** Reads the body of a 200, whole. */
const wholeDocument =
  (max: number) =>
  (status: number): Reading | undefined =>
    status === 200 ? { max, keep: true } : undefined;

const isSuccess = (status: number): boolean => status >= 200 && status < 300;
const isRedirect = (status: number): boolean => status >= 300 && status < 400;

/** Reads the body of anything but a success, to compare it. */
const refusalBody = (status: number): Reading | undefined =>
  isSuccess(status) ? undefined : { max: ANSWER_MAX_BYTES, keep: true };

/** Reads any body, up to what is read of an ordinary answer. */
const anyBody = (): Reading => ({ max: ANSWER_MAX_BYTES, keep: true });

/** What kept a request from being answered, in one word: the message can hold an address or a header. */
function errorWord(error: unknown): string {
  if (!(error instanceof Error)) return "error";
  const { code } = error as Error & { readonly code?: unknown };
  return printable(typeof code === "string" ? code : error.name);
}

/** When a request has to be over, and how it ends when it is not. */
interface Deadline {
  readonly at: number;
  readonly signal: AbortSignal;
  readonly pass: () => CaseEnd;
}

/**
 * One request and its answer. THE CREDENTIAL IS ATTACHED HERE AND NOWHERE ELSE, and only to an address
 * on the backend's own origin (ADR 0114): a manifest or a redirect may name any other.
 *
 * The deadline covers the body too, and does not trust `fetch` to give up when it is told to.
 */
async function ask(run: Run, what: string, url: URL, options: Ask = {}): Promise<Answer> {
  const now = performance.now();
  const at = Math.min(run.endsAt, now + run.requestTimeoutMs);
  const pass = () => {
    if (at < run.endsAt) {
      return new CaseEnd("fail", `no whole answer at ${what} in ${run.requestTimeoutMs} ms`);
    }
    run.over = true;
    const over = `the run's ${run.runTimeoutMs} ms were over before ${what} had answered`;
    return new CaseEnd("fail", over);
  };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(pass());
      controller.abort();
    }, at - now);
  });
  const deadline = { at, signal: controller.signal, pass };
  let answer: Answer;
  try {
    answer = await Promise.race([exchange(run, what, url, options, deadline), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  // Not waited for and not asked again: how long to wait is the backend's to say and the caller's to do.
  return answer.status === 429 ? fail(`429 at ${what}: rate-limited, so not judged`) : answer;
}

/** Lets go of a body, without waiting for whoever sends it. */
function letGo(body: { cancel(): Promise<void> } | null | undefined): void {
  // A body that is broken already has nothing left to let go of.
  body?.cancel().catch(() => {});
}

async function exchange(
  run: Run,
  what: string,
  url: URL,
  { method = "GET", headers: given, credential, read }: Ask,
  deadline: Deadline,
): Promise<Answer> {
  const headers: Record<string, string> = { ...given };
  if (credential !== undefined && url.origin === run.origin) {
    headers[credential.header] = credential.value;
  }
  const { at, signal, pass } = deadline;
  let response: Response;
  try {
    const request = new Request(url.href, { method, headers, redirect: "manual", signal });
    response = await run.target.fetch(request);
  } catch (error) {
    return fail(`no answer at ${what} (${errorWord(error)})`);
  }
  if (performance.now() >= at) {
    letGo(response.body);
    throw pass();
  }
  const { status } = response;
  const reading = read?.(status, response.headers);
  if (reading === undefined) {
    letGo(response.body);
    return { status, headers: response.headers, bytes: new Uint8Array(0), length: 0 };
  }
  const body = await readBody(response, reading, what, deadline);
  return { status, headers: response.headers, ...body };
}

/**
 * A body up to `max` bytes, and whether there was more. The clock is read at every chunk, because chunks
 * that are there at once, each of a byte or of none, would keep the timer from ever running; and the
 * reader lets go when the deadline passes, because a body may go on for as long as somebody reads it.
 */
async function readBody(
  response: Response,
  { max, keep }: Reading,
  what: string,
  { at, signal, pass }: Deadline,
): Promise<Pick<Answer, "bytes" | "length" | "longerThan">> {
  const reader = response.body?.getReader();
  const stop = () => letGo(reader);
  signal.addEventListener("abort", stop);
  // Grown by doubling: a list of the chunks would hold an object for each byte of a slow answer.
  let bytes = new Uint8Array(0);
  let length = 0;
  try {
    while (reader !== undefined) {
      let chunk: { readonly done: boolean; readonly value?: Uint8Array | undefined };
      try {
        chunk = await reader.read();
      } catch (error) {
        return fail(`${response.status} at ${what}, and the body broke off (${errorWord(error)})`);
      }
      if (performance.now() >= at) {
        stop();
        throw pass();
      }
      if (chunk.done || chunk.value === undefined) break;
      const start = length;
      length += chunk.value.byteLength;
      if (length > max) {
        stop();
        return { bytes: new Uint8Array(0), length, longerThan: max };
      }
      if (!keep) continue;
      if (length > bytes.byteLength) {
        const larger = new Uint8Array(Math.min(max, Math.max(length, 2 * bytes.byteLength)));
        larger.set(bytes.subarray(0, start));
        bytes = larger;
      }
      bytes.set(chunk.value, start);
    }
  } finally {
    signal.removeEventListener("abort", stop);
  }
  return { bytes: keep ? bytes.subarray(0, length) : bytes, length };
}

/**
 * One request as `target.credential`, unless `options` gives the form of it that git sends. A 401 to a
 * run that has none is not the backend's failure: the case needs a credential.
 */
async function askAsReader(run: Run, what: string, url: URL, options: Ask = {}): Promise<Answer> {
  const credential = options.credential ?? run.target.credential;
  const answer = await ask(run, what, url, { ...options, credential });
  return answer.status === 401 && credential === undefined
    ? skip(`401 at ${what}: needs a credential`)
    : answer;
}

/** The answer at the end of an address's redirects, and the statuses on the way to it. */
interface Followed {
  readonly answer: Answer;
  readonly statuses: readonly [number, ...number[]];
}

const inTurn = ({ statuses }: Followed): string => statuses.join(", then ");

/**
 * The same, following a redirect to where the bytes are, as a reader does. Each step is a request of
 * ours, so the credential stays behind when the address is another origin's.
 */
async function askForBytes(run: Run, what: string, url: URL, options: Ask): Promise<Followed> {
  let answer = await askAsReader(run, what, url, options);
  const statuses: [number, ...number[]] = [answer.status];
  let from = url;
  let at = what;
  for (;;) {
    const location = answer.headers.get("Location");
    if (!isRedirect(answer.status) || location === null) return { answer, statuses };
    if (statuses.length > REDIRECTS_MAX) return fail(`more than ${REDIRECTS_MAX} redirects`);
    const next = httpAddress(location, from.href);
    if (next === undefined) return fail(`${answer.status} at ${at} to no HTTP address`);
    from = next;
    at = `where ${what} redirects to`;
    answer = await askAsReader(run, at, next, options);
    statuses.push(answer.status);
  }
}

/** Ends the case unless the answer has this status. */
function expectStatus(answer: Answer, status: number, what: string): void {
  if (answer.status !== status) fail(`${answer.status} at ${what}, not ${status}`);
}

/** The bytes of a 200, or the end of the case: part of an answer is never judged. */
function bytesOf(answer: Answer, what: string): Uint8Array {
  expectStatus(answer, 200, what);
  return answer.longerThan === undefined
    ? answer.bytes
    : fail(`200 at ${what}, longer than the ${answer.longerThan} bytes the suite reads`);
}

function textOf(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** The JSON document of a 200, or the end of the case. */
function documentOf(answer: Answer, what: string): unknown {
  const text = textOf(bytesOf(answer, what));
  try {
    if (text !== undefined) return JSON.parse(text);
  } catch {
    // Said below, as for bytes that are no text.
  }
  return fail(`200 at ${what}, but the body is not JSON`);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && a.every((byte, at) => byte === b[at]);
}

/** The address of a path the contract's functions built; null is a value that cannot be in a path. */
function addressOf(run: Run, path: BackendPath | null, what: string): URL {
  return path === null ? fail(`no address can be built for ${what}`) : new URL(path, run.origin);
}

/** The address of a declared route for `values`. The parser made sure that the route is there. */
function routeAddress(
  run: Run,
  descriptor: BackendDescriptor,
  name: BackendRouteName,
  values: BackendRouteValues,
): URL {
  const template = descriptor.routes[name];
  return addressOf(run, template === undefined ? null : expandBackendRoute(template, values), name);
}

function pathSegments(path: string): string[] | undefined {
  try {
    return path.split("/").map(decodeURIComponent);
  } catch {
    return undefined;
  }
}

/**
 * What an address on the backend's origin holds where `marked`, a path of the same route, holds
 * {@link MARK}; undefined for an address that is not of that route. The segments are compared decoded,
 * because a backend may escape a character that `expandBackendRoute` leaves as it is, or the reverse.
 */
function valueInAddress(run: Run, marked: BackendPath | null, address: string): string | undefined {
  const url = httpAddress(address, run.origin);
  if (marked === null || url?.origin !== run.origin) return undefined;
  const wanted = pathSegments(marked);
  const given = pathSegments(url.pathname);
  if (wanted === undefined || given?.length !== wanted.length) return undefined;
  let value: string | undefined;
  for (const [at, segment] of wanted.entries()) {
    const actual = given[at] ?? "";
    const mark = segment.indexOf(MARK);
    if (mark === -1) {
      if (actual !== segment) return undefined;
      continue;
    }
    const before = segment.slice(0, mark);
    const after = segment.slice(mark + MARK.length);
    if (actual.length <= before.length + after.length) return undefined;
    if (!actual.startsWith(before) || !actual.endsWith(after)) return undefined;
    value = actual.slice(before.length, actual.length - after.length);
  }
  return value;
}

/** `address` as a reader at `from` resolves it, or undefined unless it is for HTTP. */
function httpAddress(address: string, from: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(address, from);
  } catch {
    return undefined;
  }
  return url.protocol === "https:" || url.protocol === "http:" ? url : undefined;
}

// ---------------------------------------------------------------------------------------------------
// descriptor
// ---------------------------------------------------------------------------------------------------

const DESCRIPTOR = "the descriptor's path";

const descriptorAddress = (run: Run): URL => new URL(BACKEND_DESCRIPTOR_PATH, run.origin);

async function descriptorAnswers(run: Run): Promise<string> {
  const read = wholeDocument(BACKEND_DESCRIPTOR_MAX_BYTES);
  const answer = await ask(run, DESCRIPTOR, descriptorAddress(run), { read });
  const document = documentOf(answer, DESCRIPTOR);
  run.answer = { headers: answer.headers, bytes: answer.bytes, document };
  return "200";
}

async function descriptorParses(run: Run): Promise<string> {
  const { document } = needs(run.answer, "descriptor.answers");
  const parsed = parseBackendDescriptor(document);
  if (!parsed.ok) return fail(`a client refuses it: ${parsed.reason}`);
  run.descriptor = parsed.descriptor;
  return "a client reads it";
}

async function descriptorVersion(run: Run): Promise<string> {
  const { contract_version: version } = needs(run.descriptor, "descriptor.parses");
  return version === BACKEND_CONTRACT_VERSION
    ? version
    : fail(`contract_version is ${version}, and this suite judges ${BACKEND_CONTRACT_VERSION}`);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * What the parser left out: every key and word of the raw document, at any depth the contract gives a
 * meaning to, that is not in what the parser `kept` of it.
 */
function leftOut(raw: unknown, kept: unknown, at = ""): string[] {
  if (Array.isArray(raw) && Array.isArray(kept)) {
    const words = raw.filter((word) => !kept.includes(word));
    return words.map((word) => `${at}: ${printable(String(word))}`);
  }
  if (!isObject(raw) || !isObject(kept)) return [];
  const inside = at === "" ? "" : `${at}.`;
  return Object.entries(raw).flatMap(([key, value]) =>
    Object.hasOwn(kept, key)
      ? leftOut(value, kept[key], `${inside}${key}`)
      : [`${inside}${printable(key)}`],
  );
}

async function descriptorWords(run: Run): Promise<string> {
  const { document } = needs(run.answer, "descriptor.answers");
  const unknown = leftOut(document, needs(run.descriptor, "descriptor.parses"));
  // No auth method at all is the parser's refusal; none that it knows is a word it left out.
  return unknown.length === 0
    ? "every key and word is the contract's"
    : fail(`not in contract version ${BACKEND_CONTRACT_VERSION}: ${listOfNames(unknown)}`);
}

async function descriptorCapabilities(run: Run): Promise<string> {
  const { capabilities } = needs(run.descriptor, "descriptor.parses");
  const without = capabilities.filter((word) => !CASES.some((c) => c.capability === word));
  return without.length === 0
    ? `${capabilities.length} declared, each with cases`
    : fail(`declared with no case in suite ${BACKEND_CONTRACT_VERSION}: ${without.join(", ")}`);
}

/** Whether a string would be an address of its own: a URL parser drops the white space before it. */
const isAbsoluteAddress = (text: string): boolean => /^\s*https?:/i.test(text);

/** A place in the document, cut off where a detail may hold no more of it. */
const placeIn = (at: string, key: string): string => {
  const place = `${at}/${printable(key)}`;
  return place.length <= BACKEND_TEXT_MAX ? place : `${place.slice(0, BACKEND_TEXT_MAX - 3)}...`;
};

async function descriptorPaths(run: Run): Promise<string> {
  const { document } = needs(run.answer, "descriptor.answers");
  // A list of what is left to look at, not a recursion: the document may be nested to any depth.
  const left: { readonly at: string; readonly value: unknown }[] = [{ at: "", value: document }];
  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    const { at, value } = next;
    if (typeof value === "string" && isAbsoluteAddress(value)) {
      return fail(`an absolute address at ${at === "" ? "the top" : at}`);
    }
    if (typeof value !== "object" || value === null) continue;
    for (const [key, member] of Object.entries(value)) {
      if (isAbsoluteAddress(key)) return fail(`an absolute address as a key of ${at}/`);
      left.push({ at: placeIn(at, key), value: member });
    }
  }
  return "no absolute address";
}

async function descriptorHeaders(run: Run): Promise<string> {
  const { headers } = needs(run.answer, "descriptor.answers");
  const descriptor = needs(run.descriptor, "descriptor.parses");
  if (!headers.get("Cache-Control")) return fail("no Cache-Control header");
  const version = headers.get(BACKEND_API_VERSION_HEADER);
  if (version === null) return fail(`no ${BACKEND_API_VERSION_HEADER} header`);
  return version === descriptor.api_version
    ? `Cache-Control, ${BACKEND_API_VERSION_HEADER}`
    : fail(`the ${BACKEND_API_VERSION_HEADER} header is not api_version`);
}

async function descriptorHead(run: Run): Promise<string> {
  const { headers } = needs(run.answer, "descriptor.answers");
  const what = `HEAD of ${DESCRIPTOR}`;
  const answer = await ask(run, what, descriptorAddress(run), { method: "HEAD" });
  expectStatus(answer, 200, what);
  for (const name of ["Cache-Control", BACKEND_API_VERSION_HEADER]) {
    if (answer.headers.get(name) !== headers.get(name)) {
      return fail(`the ${name} header at ${what} is not that of a GET`);
    }
  }
  return "200";
}

async function descriptorIsOpen(run: Run): Promise<string> {
  const { credential } = run.target;
  if (credential === undefined) return skip("needs a credential");
  const { bytes } = needs(run.answer, "descriptor.answers");
  const what = `${DESCRIPTOR} with a credential`;
  const read = wholeDocument(BACKEND_DESCRIPTOR_MAX_BYTES);
  const answer = await ask(run, what, descriptorAddress(run), { credential, read });
  return sameBytes(bytes, bytesOf(answer, what))
    ? "the same bytes with a credential"
    : fail("other bytes with a credential than without");
}

/** Whether a text is an OpenAPI document, in either of its two notations, by its version field. */
function isOpenApi(text: string): boolean {
  try {
    return typeof resolveJsonPointer(JSON.parse(text), "/openapi") === "string";
  } catch {
    return /^openapi:\s*["']?[0-9]/m.test(text);
  }
}

async function descriptorOpenApi(run: Run): Promise<string> {
  const { openapi } = needs(run.descriptor, "descriptor.parses");
  const url = new URL(openapi.path, run.origin);
  const read = wholeDocument(ANSWER_MAX_BYTES);
  let answer = await ask(run, "openapi.path", url, { read });
  let said = "200";
  if (openapi.auth === "required") {
    if (answer.status !== 401 && answer.status !== 403) {
      return fail(
        `${answer.status} at openapi.path without a credential, and openapi.auth is required`,
      );
    }
    said = `${answer.status} without a credential`;
    const { credential } = run.target;
    if (credential === undefined) return skip(`${said}, and with one: needs a credential`);
    answer = await ask(run, "openapi.path", url, { credential, read });
    said += ", 200 with one";
  }
  const text = textOf(bytesOf(answer, "openapi.path"));
  return text !== undefined && isOpenApi(text)
    ? said
    : fail("200 at openapi.path, but no OpenAPI document");
}

// ---------------------------------------------------------------------------------------------------
// catalog
// ---------------------------------------------------------------------------------------------------

async function catalogIds(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const { dataset, unknown, restricted = dataset } = run.target;
  for (const [name, id] of Object.entries({ dataset, unknown, restricted })) {
    if (!matchesDatasetId(descriptor, id)) return fail(`datasets.ids does not match ${name}`);
  }
  return "datasets.ids matches each";
}

type ReadPage = Extract<BackendCatalogPage, { readonly ok: true }>;

/** One page of the list as the contract's own function reads it, or the end of the case. */
function pageOf(
  descriptor: BackendDescriptor,
  answer: Answer,
  what: string,
  readBefore: number,
  limit?: number,
): ReadPage {
  const page = readCatalogListPage(descriptor, documentOf(answer, what), readBefore, limit);
  return page.ok ? page : fail(`datasets.list does not read the answer at ${what}: ${page.reason}`);
}

async function catalogList(run: Run, descriptor: BackendDescriptor): Promise<string> {
  // No page size: the largest that the descriptor names.
  const url = addressOf(run, catalogListPath(descriptor), "catalog_list");
  const read = wholeDocument(ANSWER_MAX_BYTES);
  const answer = await askAsReader(run, "catalog_list", url, { read });
  const page = pageOf(descriptor, answer, "catalog_list", 0);
  if (page.dropped > 0) {
    return fail(`datasets.ids does not match ${page.dropped} of ${page.read} entries`);
  }
  run.listed = page.read;
  return page.read === 0 ? skip("the list has no entry to read") : `200, ${page.read} entries`;
}

async function catalogPaging(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const paging = descriptor.datasets.list?.paging;
  const read = wholeDocument(ANSWER_MAX_BYTES);
  const firstUrl = addressOf(run, catalogListPath(descriptor, 1), "catalog_list");
  const first = pageOf(
    descriptor,
    await askAsReader(run, "the first page", firstUrl, { read }),
    "the first page",
    0,
    1,
  );
  if (paging?.style !== "none" && paging?.limit !== undefined && first.read > 1) {
    return fail(`${first.read} entries in a page that was asked to hold 1`);
  }
  if (first.next === null || first.read === 0) return skip("the list has one page");
  const nextUrl = addressOf(run, first.next, "catalog_list");
  const second = pageOf(
    descriptor,
    await askAsReader(run, "the next page", nextUrl, { read }),
    "the next page",
    first.read,
    1,
  );
  const seen = new Set(first.entries.map(({ id }) => id));
  if (second.entries.length > 0 && second.entries.every(({ id }) => seen.has(id))) {
    return fail("the next page holds the entries of the first again");
  }
  // With an offset, a page with no entry ends the list; with a cursor it says nothing.
  if (paging?.style === "offset" && second.read === 0 && (run.listed ?? 0) > first.read) {
    return fail(`the next page is empty, and the list has ${run.listed} entries`);
  }
  return `${first.read} entries, then ${second.read} others`;
}

async function catalogItem(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const url = routeAddress(run, descriptor, "catalog_item", { id: run.target.dataset });
  const read = wholeDocument(ANSWER_MAX_BYTES);
  const answer = await askAsReader(run, "catalog_item", url, { read });
  run.item = { document: documentOf(answer, "catalog_item") };
  return "200";
}

async function catalogUnknown(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const url = routeAddress(run, descriptor, "catalog_item", { id: run.target.unknown });
  expectStatus(
    await askAsReader(run, "catalog_item of unknown", url),
    404,
    "catalog_item of unknown",
  );
  return "404";
}

// ---------------------------------------------------------------------------------------------------
// manifest
// ---------------------------------------------------------------------------------------------------

const isText = (value: unknown): boolean => typeof value === "string" && value !== "";
const isOptionalText = (value: unknown): boolean =>
  value === undefined || typeof value === "string";

/**
 * The fields of a data-plane manifest entry, `dataPlaneManifestEntrySchema` of nemar-cli's
 * `shared/contract/data-plane.ts` said again without its library; any other field is allowed.
 */
const ENTRY_FIELDS: readonly (readonly [string, (value: unknown) => boolean])[] = [
  ["path", isText],
  ["size", (value) => Number.isSafeInteger(value) && (value as number) >= 0],
  ["bytes_url", isText],
  ["checksum", isOptionalText],
  ["checksum_algorithm", isOptionalText],
  ["url", (value) => value === null || isOptionalText(value)],
  ["error", isOptionalText],
];

/** The first field of a value that keeps it from being a manifest entry, or undefined for an entry. */
function badEntryField(value: unknown): string | undefined {
  return ENTRY_FIELDS.find(([name, holds]) => !holds(resolveJsonPointer(value, `/${name}`)))?.[0];
}

/** The path of `datasetId`'s manifest at the current state of the dataset whose item this is. */
function manifestAddress(
  run: Run,
  descriptor: BackendDescriptor,
  datasetId: string,
  item: Run["item"],
): URL {
  // Only a backend whose item names the current ref needs the item.
  if (descriptor.datasets.current_ref !== undefined && item === undefined) {
    return descriptor.capabilities.includes("catalog")
      ? skip("needs catalog.item")
      : fail("datasets.current_ref is given, and no catalog to read it from");
  }
  const manifest = currentManifestPath(descriptor, datasetId, item?.document);
  return manifest.ok ? new URL(manifest.path, run.origin) : fail(`no address: ${manifest.reason}`);
}

const readManifest = wholeDocument(MANIFEST_MAX_BYTES);

/** The entries of a manifest answer, or the end of the case. */
function entriesOf(answer: Answer, what: string): readonly ManifestEntry[] {
  if (answer.status === 413) {
    return skip(`413 at ${what}: more files than one answer holds, so give a smaller dataset`);
  }
  const document = documentOf(answer, what);
  if (!Array.isArray(document)) return fail(`200 at ${what}, but the body is not a bare array`);
  if (document.length === 0) return fail(`200 at ${what} with no entry, where a 404 is due`);
  for (const [at, entry] of document.entries()) {
    const field = badEntryField(entry);
    if (field !== undefined) return fail(`entry ${at} of ${document.length} has no valid ${field}`);
  }
  return document;
}

async function manifestEntries(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const url = manifestAddress(run, descriptor, run.target.dataset, run.item);
  const answer = await askAsReader(run, "manifest", url, { read: readManifest });
  run.entries = entriesOf(answer, "manifest");
  return `200, ${run.entries.length} entries`;
}

/** The entries of `target.dataset`, for a case of a capability that is told of its files by them. */
function knownEntries(run: Run, descriptor: BackendDescriptor): readonly ManifestEntry[] {
  // Not skipped: a backend could otherwise keep a route from being asked by not declaring another.
  if (!descriptor.capabilities.includes("manifest")) {
    return fail("manifest is not declared, so no file is known to ask for");
  }
  return needs(run.entries, "manifest.entries");
}

type Tracking = "git-tracked" | "annexed";

const isTracked = ({ checksum_algorithm }: ManifestEntry): boolean =>
  checksum_algorithm === GIT_TRACKED;

/** The first entry whose bytes git holds, or the first whose bytes git-annex names. */
function firstEntry(
  entries: readonly ManifestEntry[],
  tracking: Tracking,
  minSize = 0,
): ManifestEntry {
  const entry = entries.find(
    (one) => isTracked(one) === (tracking === "git-tracked") && one.size >= minSize,
  );
  const withBytes = minSize > 0 ? " with bytes in it" : "";
  return entry ?? skip(`the manifest has no ${tracking} file${withBytes}`);
}

/** The address of a file's bytes, which a manifest may give on any origin. */
function bytesAddress(run: Run, { bytes_url }: ManifestEntry, what: string): URL {
  return httpAddress(bytes_url, run.origin) ?? fail(`${what} is no HTTP address`);
}

/** The Content-Length of a HEAD, held to the entry's size. */
function expectLength(answer: Answer, size: number, what: string): void {
  const length = answer.headers.get("Content-Length");
  if (length === null) fail(`no Content-Length header at ${what}`);
  if (length !== String(size)) fail(`Content-Length is not size at ${what}`);
}

const FIRST: Readonly<Record<Tracking, string>> = {
  "git-tracked": "the bytes_url of the first git-tracked file",
  annexed: "the bytes_url of the first annexed file",
};

function manifestHead(tracking: Tracking): Check {
  return async (run, descriptor) => {
    const entry = firstEntry(knownEntries(run, descriptor), tracking);
    const what = FIRST[tracking];
    const url = bytesAddress(run, entry, what);
    const followed = await askForBytes(run, what, url, { method: "HEAD", headers: AS_IS });
    const { answer } = followed;
    if (answer.status !== 200) return fail(`${inTurn(followed)} at ${what}, not 200`);
    expectLength(answer, entry.size, what);
    return inTurn(followed);
  };
}

async function manifestTrackedRead(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const entry = firstEntry(knownEntries(run, descriptor), "git-tracked");
  const what = FIRST["git-tracked"];
  // Counted, not believed: the answer to a HEAD comes out of the manifest on both sides.
  const read = (status: number) => (status === 200 ? { max: entry.size, keep: false } : undefined);
  const url = bytesAddress(run, entry, what);
  const followed = await askForBytes(run, what, url, { headers: AS_IS, read });
  const { answer } = followed;
  if (answer.status !== 200) return fail(`${inTurn(followed)} at ${what}, not 200`);
  if (answer.longerThan !== undefined) return fail(`more bytes than size at ${what}`);
  return answer.length === entry.size
    ? `${inTurn(followed)}, as many bytes as size`
    : fail(`fewer bytes than size at ${what}`);
}

/** The ref in a git-tracked file's address, when that is an address of the `files` route. */
function refInAddress(
  run: Run,
  descriptor: BackendDescriptor,
  datasetId: string,
  { path, bytes_url }: ManifestEntry,
): string | undefined {
  const { files } = descriptor.routes;
  if (files === undefined) return undefined;
  const marked = expandBackendRoute(files, { id: datasetId, ref: MARK, path });
  return valueInAddress(run, marked, bytes_url);
}

const listing = (entries: readonly ManifestEntry[]): string =>
  JSON.stringify(entries.map(({ path, size }) => [path, size]).sort());

async function manifestAtRef(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const entries = needs(run.entries, "manifest.entries");
  const { dataset: id } = run.target;
  const { current_ref } = descriptor.datasets;
  const ref =
    current_ref === undefined
      ? refInAddress(run, descriptor, id, firstEntry(entries, "git-tracked"))
      : resolveJsonPointer(run.item?.document, current_ref);
  if (typeof ref !== "string") return skip("no address names the ref of the current state");
  const what = "manifest at the current state's ref";
  const url = routeAddress(run, descriptor, "manifest", { id, ref });
  const named = entriesOf(await askAsReader(run, what, url, { read: readManifest }), what);
  if (listing(named) !== listing(entries)) return fail(`other files at ${what} than without a ref`);
  // A route that ignores its query would have passed so far.
  const absent = routeAddress(run, descriptor, "manifest", { id, ref: ABSENT_REF });
  const nowhere = "manifest at a ref that does not exist";
  expectStatus(await askAsReader(run, nowhere, absent), 404, nowhere);
  return "the same files at its ref, 404 at none";
}

// ---------------------------------------------------------------------------------------------------
// Two answers that must be one
// ---------------------------------------------------------------------------------------------------

/** An answer's headers by name, as a caller sees them. */
function headersOf({ headers }: Answer): Map<string, string> {
  const values = new Map<string, string>();
  headers.forEach((value, name) => {
    const key = name.toLowerCase();
    const before = values.get(key);
    values.set(key, before === undefined ? value : `${before}, ${value}`);
  });
  return values;
}

const isOneValue = (values: readonly unknown[]): boolean => new Set(values).size <= 1;

/**
 * The headers by which `here`, the answers to one request, can be told from `gone`, those to another.
 * What differs between identical requests tells nothing: a value that changes by itself is no sign, and
 * nor is a header that is there by chance. A value that changes does not excuse a header that only one
 * of the two ever has.
 */
function tellingHeaders(here: readonly Answer[], gone: readonly Answer[]): string[] {
  const [ofHere, ofGone] = [here.map(headersOf), gone.map(headersOf)];
  const names = new Set([...ofHere, ...ofGone].flatMap((headers) => [...headers.keys()]));
  return [...names].filter((name) => {
    const isThere = (headers: ReadonlyMap<string, string>) => headers.has(name);
    const [has, had] = [ofHere.map(isThere), ofGone.map(isThere)];
    const isSteady = isOneValue(has) && isOneValue(had);
    if (isSteady && has[0] !== had[0]) return true;
    const valuesIn = (all: readonly ReadonlyMap<string, string>[]) =>
      all.filter(isThere).map((headers) => headers.get(name));
    const [values, others] = [valuesIn(ofHere), valuesIn(ofGone)];
    if (values.length === 0 || others.length === 0) return false;
    return isOneValue(values) && isOneValue(others) && values[0] !== others[0];
  });
}

/** The status or the body by which the answers to two requests can be told apart, if they can. */
function tellingAnswer(here: readonly Answer[], gone: readonly Answer[]): string | undefined {
  const [first] = here;
  if (first === undefined) return undefined;
  const all = [...here, ...gone];
  const other = all.find(({ status }) => status !== first.status);
  if (other !== undefined) return `the status, ${first.status} and ${other.status}`;
  if (all.some(({ longerThan }) => longerThan !== undefined)) {
    return `a body longer than the ${ANSWER_MAX_BYTES} bytes the suite reads`;
  }
  return all.every(({ bytes }) => sameBytes(first.bytes, bytes)) ? undefined : "the body";
}

function headerWords(names: readonly string[]): string {
  const known = names.filter((name) => NAMED_HEADERS.includes(name));
  if (known.length > 0) return `the ${listOfNames(known)} header`;
  return "a header not named here";
}

/** Fails when an answer to somebody else holds the id of `restricted`, in any of its letters' cases. */
function expectSilence(run: Run, what: string, { bytes, headers }: Answer): void {
  const id = restrictedId(run).toLowerCase();
  let said = new TextDecoder().decode(bytes);
  headers.forEach((value) => {
    said += ` ${value}`;
  });
  if (said.toLowerCase().includes(id)) fail(`${what} names restricted`);
}

/** The same request, about a dataset that is here and about `unknown`. */
interface Pair {
  readonly here: URL;
  readonly unknown: URL;
}

/**
 * Asks both addresses in turn, twice, and fails unless a caller gets one answer. `judge` is given each
 * answer about the dataset that is here. In turn, so that a clock that ticks or a server that changes
 * between two requests shows itself within one of the two; and before a header is held against the
 * backend, both are asked twice more, the other way round.
 */
async function expectOneAnswer(
  run: Run,
  what: string,
  pair: Pair,
  options: Ask,
  judge: (answer: Answer) => void,
  isOutsider: boolean,
): Promise<void> {
  const here: Answer[] = [];
  const gone: Answer[] = [];
  const askHere = async () => {
    const answer = await ask(run, what, pair.here, options);
    judge(answer);
    here.push(answer);
  };
  const askGone = async () => {
    const answer = await ask(run, `${what} of unknown`, pair.unknown, options);
    if (isOutsider) expectSilence(run, `${what} of unknown`, answer);
    gone.push(answer);
  };
  const expectSameAnswer = () => {
    const by = tellingAnswer(here, gone);
    if (by !== undefined) fail(`${what} tells a dataset from unknown by ${by}`);
  };
  for (const next of [askHere, askGone, askHere, askGone]) await next();
  expectSameAnswer();
  if (tellingHeaders(here, gone).length === 0) return;
  for (const next of [askGone, askHere, askGone, askHere]) await next();
  expectSameAnswer();
  const telling = tellingHeaders(here, gone);
  if (telling.length > 0) fail(`${what} tells a dataset from unknown by ${headerWords(telling)}`);
}

// ---------------------------------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------------------------------

/** Where a repository lists its refs: with no `service`, as git's older protocol asks. */
function refsAddress(run: Run, descriptor: BackendDescriptor, id: string): URL {
  const repository = routeAddress(run, descriptor, "git", { id });
  return new URL(`${repository.pathname}/info/refs`, run.origin);
}

function advertisementAddress(
  run: Run,
  descriptor: BackendDescriptor,
  id: string,
  service: "git-upload-pack" | "git-receive-pack" = "git-upload-pack",
): URL {
  return new URL(`${refsAddress(run, descriptor, id).pathname}?service=${service}`, run.origin);
}

async function gitAdvertisement(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const credential = run.target.credential?.git;
  if (credential === undefined) return skip("needs a git credential");
  const url = advertisementAddress(run, descriptor, run.target.dataset);
  const answer = await ask(run, "git-upload-pack", url, { credential });
  expectStatus(answer, 200, "git-upload-pack");
  return answer.headers.get("Content-Type") === GIT_ADVERTISEMENT
    ? "200"
    : fail("the Content-Type header at git-upload-pack is not the advertisement's");
}

/** Whether a `WWW-Authenticate` value, a list of challenges, has one of the scheme git answers. */
const offersBasic = (challenges: string): boolean => /(?:^|,)\s*Basic(?:\s|,|$)/i.test(challenges);

async function gitSignIn(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const what = "git-upload-pack without a credential";
  // Not `dataset`: git may read what everyone may read without signing in.
  const pair = {
    here: advertisementAddress(run, descriptor, restrictedId(run)),
    unknown: advertisementAddress(run, descriptor, run.target.unknown),
  };
  const judge = (answer: Answer) => {
    expectStatus(answer, 401, what);
    const challenges = answer.headers.get("WWW-Authenticate");
    if (challenges === null) {
      fail(`no WWW-Authenticate header at ${what}, so git asks no credential helper`);
    }
    if (!offersBasic(challenges)) fail(`WWW-Authenticate at ${what} does not offer Basic`);
  };
  await expectOneAnswer(run, what, pair, { read: refusalBody }, judge, true);
  return "401 for both, offering Basic";
}

function gitPush(caller: "reader" | "anyone"): Check {
  return async (run, descriptor) => {
    const { dataset, unknown } = run.target;
    if (descriptor.capabilities.includes("upload")) return skip("upload is declared");
    const isReader = caller === "reader";
    const credential = isReader ? run.target.credential?.git : undefined;
    if (isReader && credential === undefined) return skip("needs a git credential");
    const what = `git-receive-pack with${isReader ? "" : "out"} a credential`;
    const pair = {
      here: advertisementAddress(run, descriptor, dataset, "git-receive-pack"),
      unknown: advertisementAddress(run, descriptor, unknown, "git-receive-pack"),
    };
    let status = 0;
    const judge = (answer: Answer) => {
      status = answer.status;
      // A caller with no credential may be asked for one first.
      if (isReader || status !== 401) expectStatus(answer, 403, what);
    };
    await expectOneAnswer(run, what, pair, { credential, read: refusalBody }, judge, !isReader);
    return `${status} for both`;
  };
}

// ---------------------------------------------------------------------------------------------------
// objects
// ---------------------------------------------------------------------------------------------------

/** The git-annex key of an annexed entry, which only its `bytes_url` holds. */
function annexKey(
  run: Run,
  descriptor: BackendDescriptor,
  datasetId: string,
  entry: ManifestEntry,
): string {
  const template = descriptor.routes.objects;
  const marked =
    template === undefined ? null : expandBackendRoute(template, { id: datasetId, key: MARK });
  return (
    valueInAddress(run, marked, entry.bytes_url) ??
    fail(`${FIRST.annexed} is not an address of the objects route`)
  );
}

async function objectRange(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const { dataset: id } = run.target;
  // An empty object has no first byte to ask for.
  const entry = firstEntry(knownEntries(run, descriptor), "annexed", 1);
  const { size } = entry;
  const url = routeAddress(run, descriptor, "objects", {
    id,
    key: annexKey(run, descriptor, id, entry),
  });
  // A 206 is read whole, since it is one byte; a 200 only when no header says how long it is.
  const read = (status: number, headers: Headers): Reading | undefined => {
    if (status === 206) return { max: 1, keep: false };
    return status === 200 && !headers.has("Content-Length")
      ? { max: size, keep: false }
      : undefined;
  };
  const headers = { ...AS_IS, Range: "bytes=0-0" };
  const followed = await askForBytes(run, "objects", url, { headers, read });
  const { answer } = followed;
  const statuses = inTurn(followed);
  if (answer.status === 206) {
    if (answer.headers.get("Content-Range") !== `bytes 0-0/${size}`) {
      return fail("the Content-Range header at objects is not that of byte 0 of size");
    }
    return answer.length === 1 ? statuses : fail(`206 at objects with ${bodySize(answer)}`);
  }
  if (answer.status !== 200) return fail(`${statuses} at objects, not 206 or 200`);
  const length = answer.headers.get("Content-Length") ?? String(answer.length);
  return length === String(size) ? statuses : fail("200 at objects, and its length is not size");
}

const bodySize = ({ length }: Answer): string => (length === 0 ? "no byte" : "more than one byte");

/** A key of the same kind that nothing has: the same size and extension under the digest zero. */
function absentKey(key: string): string {
  const absent = key.replace(/--[0-9a-f]{32,}/, (digest) => `--${"0".repeat(digest.length - 2)}`);
  return absent === key ? ABSENT_KEY : absent;
}

async function objectUnknown(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const { dataset: id } = run.target;
  const entry = firstEntry(knownEntries(run, descriptor), "annexed");
  const key = absentKey(annexKey(run, descriptor, id, entry));
  const url = routeAddress(run, descriptor, "objects", { id, key });
  const what = "objects of an unknown key";
  expectStatus(await askAsReader(run, what, url), 404, what);
  return "404";
}

// ---------------------------------------------------------------------------------------------------
// errors: "not here" and "not yours" are one answer
// ---------------------------------------------------------------------------------------------------

/** The dataset these cases ask about. */
const restrictedId = ({ target }: Run): string => target.restricted ?? target.dataset;

interface Accounts {
  readonly reader: ConformanceHeader;
  readonly stranger: ConformanceHeader;
}

/**
 * The two accounts an `errors` case needs: the one that may not read `restricted`, and the one that
 * may, without which a refusal could be everybody's and would show nothing.
 */
function accounts({ target }: Run, by: "api" | "git"): Accounts {
  const { credential, otherCredential } = target;
  const reader = by === "git" ? credential?.git : credential;
  const stranger = by === "git" ? otherCredential?.git : otherCredential;
  return reader !== undefined && stranger !== undefined
    ? { reader, stranger }
    : skip(`needs the ${by === "git" ? "git " : ""}credentials of a reader and of another account`);
}

/** Someone who may not read `restricted`, and the statuses that refuse them. */
interface Outsider {
  readonly who: string;
  readonly credential?: ConformanceHeader;
  readonly refusals: readonly number[];
}

/**
 * A credential that is refused is no refusal to read, so another account's 401 shows nothing; to a
 * caller with none, a 401 is the plainest there is.
 */
const outsiders = ({ stranger }: Accounts): readonly Outsider[] => [
  { who: "another account", credential: stranger, refusals: [403, 404] },
  { who: "no credential", refusals: [401, 403, 404] },
];

/** One way of asking an address. */
interface Way {
  readonly how: string;
  readonly method: "GET" | "HEAD";
  readonly headers?: Readonly<Record<string, string>>;
}

const GET: Way = { how: "GET", method: "GET" };
const HEAD: Way = { how: "HEAD", method: "HEAD" };
/** A server may keep the parts of a file apart from the whole, and guard only one of the two. */
const RANGE: Way = { how: "a range", method: "GET", headers: { Range: "bytes=0-0" } };

/** An address of something of `restricted`, and the same one of `unknown` when there is one. */
interface Door {
  readonly what: string;
  readonly here: URL;
  readonly unknown?: URL | undefined;
  /** Its bytes may be elsewhere: the reader is followed to them, as far as they are the reader's. */
  readonly isFile?: boolean;
  /** No route of the contract's: any error is a refusal, when it is one for both. */
  readonly isUnlisted?: boolean;
}

/** Skips a case whose reader is refused as a stranger is: it is not one that shows anything. */
function expectReader(status: number, what: string): void {
  if (status === 403 || status === 404) {
    skip(`${status} at ${what} to its reader too, so another's refusal shows nothing`);
  }
}

/**
 * Asks each door as everyone who may not read `restricted`: each must be refused, and by the answer that
 * `unknown` gets. THE READER GOES FIRST, in every way that the others then go, so that a cache on the way
 * that takes no notice of the credential has something to give away. Whether the reader is let in at the
 * first door decides whether a refusal shows anything at all.
 */
async function expectRefusals(
  run: Run,
  known: Accounts,
  ways: readonly Way[],
  first: Door,
  ...others: readonly Door[]
): Promise<string> {
  const doors = [first, ...others];
  const own: Uint8Array[] = [];
  const statuses: number[] = [];
  for (const { what, here, isFile = false } of doors) {
    for (const { method, headers } of ways) {
      const options = { method, headers: headers ?? {}, credential: known.reader, read: anyBody };
      const at = `${what} with the reader`;
      const followed = isFile ? await askForBytes(run, at, here, options) : undefined;
      const answer = followed?.answer ?? (await askAsReader(run, at, here, options));
      statuses.push(followed?.statuses[0] ?? answer.status);
      if (isSuccess(answer.status) && answer.bytes.byteLength > 0) own.push(answer.bytes);
    }
  }
  const said: string[] = [];
  for (const { who, credential, refusals } of outsiders(known)) {
    for (const { what, here, unknown, isUnlisted = false } of doors) {
      for (const { how, method, headers } of ways) {
        const at = `${how} ${what} with ${who}`;
        const options = { method, headers: headers ?? {}, credential, read: refusalBody };
        let refusal = 0;
        const judge = ({ status, bytes }: Answer) => {
          refusal = status;
          // A route may take no HEAD at all, whoever asks.
          const isRefusal =
            refusals.includes(status) ||
            (method === "HEAD" && status === 405) ||
            (isUnlisted && status >= 400);
          if (!isRefusal) fail(`${status} at ${at}, which is no refusal`);
          if (own.some((body) => sameBytes(body, bytes))) {
            fail(`${status} at ${at}, with what its reader gets as the body`);
          }
        };
        if (unknown === undefined) judge(await ask(run, at, here, options));
        else await expectOneAnswer(run, at, { here, unknown }, options, judge, true);
        if (here === first.here && how === "GET") said.push(`${refusal} to ${who}`);
      }
    }
  }
  const [status = 0] = statuses;
  expectReader(status, first.what);
  // A 413 is what the contract gives a reader whose manifest is too large for one answer.
  if (!isSuccess(status) && !isRedirect(status) && status !== 413) {
    return fail(`${status} at ${first.what} to the reader of restricted`);
  }
  return said.join(", ");
}

/** A door of a route, for `restricted` and for `unknown`. */
const doorOf = (run: Run, what: string, addressFor: (id: string) => URL): Door => ({
  what,
  here: addressFor(restrictedId(run)),
  unknown: addressFor(run.target.unknown),
});

/**
 * Whether a caller's list holds `restricted`, page by page; or the status that refused them the list.
 * An outsider's pages may not hold it anywhere, in an entry or beside them.
 */
async function listHolds(
  run: Run,
  descriptor: BackendDescriptor,
  { who, credential, refusals }: Outsider,
  isOutsider: boolean,
): Promise<boolean | number> {
  const what = `catalog_list with ${who}`;
  const asked = new Set<BackendPath>();
  let readBefore = 0;
  for (let path = catalogListPath(descriptor); path !== null; ) {
    if (asked.has(path)) return fail(`${what} leads back to a page it has shown`);
    if (asked.size === BACKEND_LIST_PAGES_MAX) {
      return fail(`${what} does not end in ${BACKEND_LIST_PAGES_MAX} pages`);
    }
    asked.add(path);
    const url = new URL(path, run.origin);
    const answer = await ask(run, what, url, { credential, read: anyBody });
    if (isOutsider) expectSilence(run, what, answer);
    if (refusals.includes(answer.status)) return answer.status;
    const page = pageOf(descriptor, answer, what, readBefore);
    if (page.entries.some(({ id }) => id === restrictedId(run))) return true;
    if (isOutsider && page.dropped > 0) {
      return fail(`datasets.ids does not match ${page.dropped} entries of ${what}`);
    }
    readBefore += page.read;
    path = page.next;
  }
  return false;
}

async function errorsList(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const known = accounts(run, "api");
  const reader = { who: "the reader", credential: known.reader, refusals: [] };
  const readerHolds = await listHolds(run, descriptor, reader, false);
  const said: string[] = [];
  for (const outsider of outsiders(known)) {
    const { who, credential } = outsider;
    // The shortest page there is too, which a server may make in another way than the longest.
    const shortest = addressOf(run, catalogListPath(descriptor, 1), "catalog_list");
    const what = `catalog_list with ${who}`;
    expectSilence(run, what, await ask(run, what, shortest, { credential, read: anyBody }));
    const holds = await listHolds(run, descriptor, outsider, true);
    if (holds === true) return fail(`${what} holds restricted`);
    said.push(`${holds === false ? "not in the list of" : `${holds} to`} ${who}`);
  }
  return readerHolds === true
    ? said.join(", ")
    : skip("the reader's own list does not hold restricted, so another's shows nothing");
}

async function errorsItem(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const known = accounts(run, "api");
  const door = doorOf(run, "catalog_item", (id) =>
    routeAddress(run, descriptor, "catalog_item", { id }),
  );
  return expectRefusals(run, known, [GET, HEAD], door);
}

/** The item of `restricted`, which only a backend whose item names the current ref is asked for. */
async function restrictedItem(run: Run, descriptor: BackendDescriptor): Promise<Run["item"]> {
  const { catalog_item } = descriptor.routes;
  const id = restrictedId(run);
  if (id === run.target.dataset) return run.item;
  if (descriptor.datasets.current_ref === undefined || catalog_item === undefined) return undefined;
  const what = "catalog_item of restricted";
  const url = routeAddress(run, descriptor, "catalog_item", { id });
  const answer = await askAsReader(run, what, url, { read: wholeDocument(ANSWER_MAX_BYTES) });
  expectReader(answer.status, what);
  return { document: documentOf(answer, what) };
}

/** The manifest's address at the current state of `restricted`, for it and for any other id. */
async function restrictedManifest(
  run: Run,
  descriptor: BackendDescriptor,
): Promise<(id: string) => URL> {
  const item = await restrictedItem(run, descriptor);
  if (restrictedId(run) !== run.target.dataset && item !== undefined) {
    const current = currentManifestPath(descriptor, restrictedId(run), item.document);
    // What is wrong with the pointer itself, manifest.entries has said of `dataset`.
    if (!current.ok) return skip("restricted has no current state, so no manifest to refuse");
  }
  return (id) => manifestAddress(run, descriptor, id, item);
}

/** The ref of the current state of `restricted`, or undefined when nothing the suite may read names it. */
async function restrictedRef(run: Run, descriptor: BackendDescriptor): Promise<string | undefined> {
  const { current_ref } = descriptor.datasets;
  if (current_ref !== undefined) {
    const item = await restrictedItem(run, descriptor);
    const ref = resolveJsonPointer(item?.document, current_ref);
    return typeof ref === "string" ? ref : undefined;
  }
  try {
    const tracked = (await restrictedEntries(run, descriptor)).find(isTracked);
    return tracked && refInAddress(run, descriptor, restrictedId(run), tracked);
  } catch (error) {
    // The manifest could not be read, which is what the case goes on to say of it.
    if (error instanceof CaseEnd && run.over !== true) return undefined;
    throw error;
  }
}

async function errorsManifest(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const known = accounts(run, "api");
  const current = doorOf(run, "manifest", await restrictedManifest(run, descriptor));
  if (!hasRefQuery(descriptor)) return expectRefusals(run, known, [GET, HEAD], current);
  // The route is two: with its query and without. The current state is asked for by one of them.
  const bare = doorOf(run, "manifest without a ref", (id) =>
    routeAddress(run, descriptor, "manifest", { id }),
  );
  const ref = await restrictedRef(run, descriptor);
  const atRef = doorOf(run, "manifest at its ref", (id) =>
    routeAddress(run, descriptor, "manifest", ref === undefined ? { id } : { id, ref }),
  );
  const others = [bare, atRef].filter(({ here }) => here.href !== current.here.href);
  const said = await expectRefusals(run, known, [GET, HEAD], current, ...others);
  return ref === undefined ? `${said}; its ref is not known` : said;
}

/** The manifest of `restricted` as its reader is given it: where its files are. */
function restrictedEntries(
  run: Run,
  descriptor: BackendDescriptor,
): Promise<readonly ManifestEntry[]> {
  run.restrictedEntries ??= (async () => {
    if (restrictedId(run) === run.target.dataset) return knownEntries(run, descriptor);
    // Fails for a backend that declares no manifest, as it does for `dataset`.
    if (!descriptor.capabilities.includes("manifest")) return knownEntries(run, descriptor);
    const address = await restrictedManifest(run, descriptor);
    const what = "manifest of restricted";
    const answer = await askAsReader(run, what, address(restrictedId(run)), { read: readManifest });
    expectReader(answer.status, what);
    return entriesOf(answer, what);
  })();
  return run.restrictedEntries;
}

const EVERY_WAY = [GET, HEAD, RANGE];

/**
 * The address a manifest gives for a file of `restricted`, asked as someone who may not have it. It needs
 * no route: a backend that serves a file and does not say so in its descriptor is asked all the same.
 */
function errorsBytes(tracking: Tracking): Check {
  return async (run, descriptor) => {
    const known = accounts(run, "api");
    const entry = firstEntry(await restrictedEntries(run, descriptor), tracking);
    const what = FIRST[tracking];
    const here = bytesAddress(run, entry, what);
    if (here.origin !== run.origin) {
      return skip(`${what} is on another origin, which is not judged`);
    }
    // An address that names its dataset has one that names another; one that does not is judged alone.
    const other = here.href.replaceAll(restrictedId(run), run.target.unknown);
    const unknown = other === here.href ? undefined : new URL(other);
    return expectRefusals(run, known, EVERY_WAY, { what, here, unknown, isFile: true });
  };
}

async function errorsObject(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const known = accounts(run, "api");
  const entry = firstEntry(await restrictedEntries(run, descriptor), "annexed");
  const key = annexKey(run, descriptor, restrictedId(run), entry);
  const door = doorOf(run, "objects", (id) =>
    routeAddress(run, descriptor, "objects", { id, key }),
  );
  return expectRefusals(run, known, EVERY_WAY, { ...door, isFile: true });
}

async function errorsFile(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const known = accounts(run, "api");
  const entry = firstEntry(await restrictedEntries(run, descriptor), "git-tracked");
  const { path } = entry;
  // A backend may take only a full commit id here, which no other answer has to name.
  const ref =
    refInAddress(run, descriptor, restrictedId(run), entry) ??
    fail(`${FIRST["git-tracked"]} is not an address of the files route`);
  const door = doorOf(run, "files", (id) =>
    routeAddress(run, descriptor, "files", { id, ref, path }),
  );
  return expectRefusals(run, known, EVERY_WAY, { ...door, isFile: true });
}

async function errorsGit(run: Run, descriptor: BackendDescriptor): Promise<string> {
  const known = accounts(run, "git");
  const smart = doorOf(run, "git-upload-pack", (id) => advertisementAddress(run, descriptor, id));
  // Whether a backend speaks the older protocol is its own affair; whom it tells the refs is not.
  const older = doorOf(run, "info/refs with no service", (id) => refsAddress(run, descriptor, id));
  return expectRefusals(run, known, [GET], smart, { ...older, isUnlisted: true });
}

// ---------------------------------------------------------------------------------------------------
// The suite
// ---------------------------------------------------------------------------------------------------

/** Answers what a pass says; anything else ends the case ({@link fail}, {@link skip}). */
type Check = (run: Run, descriptor: BackendDescriptor) => Promise<string>;

type Case = { readonly id: string } & (
  | { readonly capability: "descriptor"; readonly check: (run: Run) => Promise<string> }
  | {
      readonly capability: BackendCapability;
      /** What the case asks is optional: a backend whose descriptor does not give it has no such case. */
      readonly when?: (descriptor: BackendDescriptor) => boolean;
      readonly check: Check;
    }
);

/** The contract lets a template hold a `?` in one place alone, the manifest route's optional ref. */
const hasRefQuery = ({ routes }: BackendDescriptor): boolean =>
  routes.manifest?.includes("?") === true;

const hasFiles = ({ routes }: BackendDescriptor): boolean => routes.files !== undefined;

/** Every case, in the order they run: a later one uses what an earlier one read. */
const CASES: readonly Case[] = [
  { id: "descriptor.answers", capability: "descriptor", check: descriptorAnswers },
  { id: "descriptor.parses", capability: "descriptor", check: descriptorParses },
  { id: "descriptor.version", capability: "descriptor", check: descriptorVersion },
  { id: "descriptor.words", capability: "descriptor", check: descriptorWords },
  { id: "descriptor.capabilities", capability: "descriptor", check: descriptorCapabilities },
  { id: "descriptor.paths", capability: "descriptor", check: descriptorPaths },
  { id: "descriptor.headers", capability: "descriptor", check: descriptorHeaders },
  { id: "descriptor.head", capability: "descriptor", check: descriptorHead },
  { id: "descriptor.open", capability: "descriptor", check: descriptorIsOpen },
  { id: "descriptor.openapi", capability: "descriptor", check: descriptorOpenApi },
  { id: "catalog.ids", capability: "catalog", check: catalogIds },
  { id: "catalog.list", capability: "catalog", check: catalogList },
  { id: "catalog.paging", capability: "catalog", check: catalogPaging },
  { id: "catalog.item", capability: "catalog", check: catalogItem },
  { id: "catalog.unknown", capability: "catalog", check: catalogUnknown },
  { id: "manifest.entries", capability: "manifest", check: manifestEntries },
  { id: "manifest.ref", capability: "manifest", when: hasRefQuery, check: manifestAtRef },
  { id: "manifest.git-tracked", capability: "manifest", check: manifestHead("git-tracked") },
  { id: "manifest.git-tracked-read", capability: "manifest", check: manifestTrackedRead },
  { id: "manifest.annexed", capability: "manifest", check: manifestHead("annexed") },
  { id: "git.advertisement", capability: "git", check: gitAdvertisement },
  { id: "git.sign-in", capability: "git", check: gitSignIn },
  { id: "git.no-push", capability: "git", check: gitPush("reader") },
  { id: "git.no-push-anonymous", capability: "git", check: gitPush("anyone") },
  { id: "objects.range", capability: "objects", check: objectRange },
  { id: "objects.unknown", capability: "objects", check: objectUnknown },
  { id: "errors.list", capability: "catalog", check: errorsList },
  { id: "errors.item", capability: "catalog", check: errorsItem },
  { id: "errors.manifest", capability: "manifest", check: errorsManifest },
  { id: "errors.git-tracked", capability: "manifest", check: errorsBytes("git-tracked") },
  { id: "errors.annexed", capability: "manifest", check: errorsBytes("annexed") },
  { id: "errors.object", capability: "objects", check: errorsObject },
  { id: "errors.file", capability: "manifest", when: hasFiles, check: errorsFile },
  { id: "errors.git", capability: "git", check: errorsGit },
];

/** Runs one case, or answers null when the descriptor does not declare what it asks about. */
async function runCase(
  one: Case,
  run: Run,
): Promise<Pick<CaseResult, "outcome" | "detail"> | null> {
  try {
    const { descriptor } = run;
    if (one.capability !== "descriptor") {
      if (!descriptor?.capabilities.includes(one.capability)) return null;
      if (one.when?.(descriptor) === false) return null;
    }
    if (run.over === true) return skip("not asked: the run's deadline had passed");
    if (one.capability === "descriptor") return { outcome: "pass", detail: await one.check(run) };
    return {
      outcome: "pass",
      detail: await one.check(run, needs(descriptor, "descriptor.parses")),
    };
  } catch (error) {
    // Anything else is a fault of the suite or of the caller's `fetch`, and no verdict on the backend.
    if (!(error instanceof CaseEnd)) throw error;
    return { outcome: error.outcome, detail: error.message };
  }
}

function deadline(name: string, given: number | undefined, otherwise: number): number {
  const ms = given ?? otherwise;
  if (ms > 0 && ms <= TIMEOUT_MAX_MS) return ms;
  throw new TypeError(`${name} must be more than 0 and at most ${TIMEOUT_MAX_MS} milliseconds`);
}

/**
 * Asks a backend every case of the suite, in order, and answers one result for each: the descriptor's
 * always, and a capability's only when the descriptor declares it. It rejects only for a `target` that
 * makes no sense, or a fault of its own; whatever the backend does, or fails to do in time, is a result.
 */
export async function runBackendConformance(target: ConformanceTarget): Promise<CaseResult[]> {
  const { origin } = new URL(target.base);
  if (origin !== target.base.replace(/\/$/, "")) {
    throw new TypeError("base must be a bare origin, as https://api.example.org");
  }
  const requestTimeoutMs = deadline(
    "requestTimeoutMs",
    target.requestTimeoutMs,
    REQUEST_TIMEOUT_MS,
  );
  const runTimeoutMs = deadline("runTimeoutMs", target.runTimeoutMs, RUN_TIMEOUT_MS);
  const endsAt = performance.now() + runTimeoutMs;
  const run: Run = { target, origin, requestTimeoutMs, runTimeoutMs, endsAt };
  const results: CaseResult[] = [];
  for (const one of CASES) {
    const result = await runCase(one, run);
    if (result !== null) results.push({ id: one.id, capability: one.capability, ...result });
  }
  return results;
}
