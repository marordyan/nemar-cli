/**
 * ADR "The public derivative host is the Zarr host's twin, and lists only stored derivatives".
 * The public derivative host serves the direct derivative store alongside `routes/zarr-data.ts`.
 * `shared/contract/derivative-host.ts` declares its paths, words, bounds and answer shapes.
 *
 * DARK BY DEFAULT. Every request answers 404 unless `DERIVATIVES_HOSTNAME` is set.
 * Production sets it to `derivatives.nemar.org` and staging sets it to `derivatives-test.nemar.org`.
 *
 * ONE ENTRY. The host fork in `index.ts` rewrites a request's path to `/derivativesproxy<path>` before it
 * dispatches here, and the API and workers.dev hosts reach the same sub-app at that mount, so this sub-app
 * and the rate limiter see one path shape whichever host was asked (the limiter's `DERIVATIVES_PATH_RE`).
 * Links in an index are written for the host that was asked: bare on the host itself, under the mount
 * elsewhere.
 *
 * FILES, AS THE ZARR HOST. A plain `GET` of `/{dataset}/{folder}/{path}` (a valid dataset id, a folder the
 * contract's `DERIVATIVE_FOLDER_RE` matches, a safe path that is not a private runner file) with no
 * allowlisted browser `Origin` answers 302 to the public S3 object, before any D1 read and before any cache.
 * The bucket policy is the enforcement on that branch (ADR 0145 and ADR 0175 decisions 7 and 8): a private
 * dataset's prefix and a `noderiv` or `unknown` dataset's derivative folder are carved out, so S3 refuses the
 * redirected read and nothing leaks that the proxied 404 would not. A `.bzx` read from an allowlisted origin is
 * redirected too unless it asks for exactly one byte range of at most 8 MiB (ADR 0176 decision 9).
 * Every `HEAD`, and every other read from an allowlisted origin, is answered here, in this order: the dataset
 * gate; the dataset's listed rows (the folder must be one); the folder's public `derivative.json` (the file
 * must be one it lists, or the description itself); the Workers Cache API; then one read through the location
 * module (`derivativeFileRef`, then `readStoreObject` with the range, or `headStoreObject`). The Worker reads
 * the public bucket with its own signed requests, which the bucket policy does not bind, so on this branch
 * the gate and the row are the enforcement, and both are checked on every request before any cached byte.
 *
 * THE INDEX is always answered here, never redirected: `/` the datasets with a listed derivative, `/{dataset}/`
 * its folders, `/{dataset}/{folder}/` the files its public description lists, and `/k/{key}/...` a redirect to
 * the folder. A derivative is listed only when its dataset passes `QUALITY_DATASET_GATE_SQL` with a license tier
 * other than `noderiv` and `unknown`, and its row is `stored` with a null `location` and not past its date (a
 * takedown dates the row; the daily pass ends it later); anything else answers as absent. No listing reads S3's
 * or R2's listing API: rows come from D1, files from the public description.
 *
 * NO D1 READ ON EVERY REQUEST (#2975). The gate's public answer is kept 60 seconds; the dataset's rows, each
 * folder's description, each folder's license and attribution (for the listings), each file's size (for a ranged
 * read) and a key's dataset 300 seconds; the `/` listing 60 seconds. Every entry but the `/` listing carries the
 * tag `nemar-dq-{dataset}`, which an unpublish, a withdrawal, a concealment or a deletion purges (`purgeQualityCache`). No
 * refusal is kept, and no epoch is part of any key. A store that cannot be reached (a network failure included)
 * answers `unavailable`, 503.
 *
 * CORS, the rate limit and the cache lifetimes are the Zarr host's: its origin list and headers
 * (`corsHeaders`), its per-address data-plane bucket on every proxied request, observe-only on a redirect.
 * Every answer written here (redirects, preflights and the limiter's 429 included) carries
 * `Content-Security-Policy: default-src 'none'; sandbox` and `X-Content-Type-Options: nosniff`; a file's content
 * type comes from the contract's fixed list; every name in an HTML index is escaped.
 */

import type { Context } from "hono";
import { Hono } from "hono";
import {
  BETA_CANARY_LABEL,
  BZX_PROXY_MAX_RANGE_BYTES,
  DERIVATIVE_FILE_CACHE_CONTROL,
  DERIVATIVE_FOLDER_MAX_AGE,
  DERIVATIVE_GATE_MAX_AGE,
  DERIVATIVE_HOST_CSP,
  DERIVATIVE_HOST_DATASETS_FORMAT,
  DERIVATIVE_HOST_DATASET_FORMAT,
  DERIVATIVE_HOST_FOLDER_FORMAT,
  DERIVATIVE_HOST_KEY_RE,
  DERIVATIVE_HOST_KEY_SEGMENT,
  DERIVATIVE_HOST_PROXY_MOUNT,
  DERIVATIVE_HOST_WORDS,
  DERIVATIVE_KEY_REDIRECT_CACHE_CONTROL,
  DERIVATIVE_NOT_FOUND_CACHE_CONTROL,
  DERIVATIVE_PROXY_MAX_BYTES,
  DERIVATIVE_REDIRECT_CACHE_CONTROL,
  DERIVATIVE_ROOT_MAX_AGE,
  type DerivativeHostDatasetAnswer,
  type DerivativeHostDatasetsAnswer,
  type DerivativeHostFile,
  type DerivativeHostFolder,
  type DerivativeHostFolderAnswer,
  type DerivativeHostProvenance,
  type DerivativeHostWord,
  derivativeContentType,
  derivativeHostDatasetPath,
  derivativeHostFilePath,
  derivativeHostFolderPath,
  derivativeMadeBy,
  isReviewedRetention,
  isSignalPath,
  readDerivativeHostProvenance,
} from "../../../shared/contract/derivative-host.js";
import { isPrivate } from "../../../shared/contract/derivative-public-view.js";
import {
  DERIVATIVE_FOLDER_RE,
  DERIVATIVE_PUBLIC_PREFIX,
  type RetentionClass,
  derivativeFolder,
} from "../../../shared/contract/derivatives.js";
import { qualityCacheTag } from "../../../shared/contract/quality-route.js";
import { derivativesPrefix, publicStorageRoot } from "../../../shared/storage-location.js";
import { rateLimiter } from "../middleware/rateLimit.js";
import { exceptionReason, withErrorReason } from "../middleware/server-errors.js";
import { DERIVATIVE_DESCRIPTION_FILE } from "../services/compute-derivatives.js";
import {
  type LocatedDerivative,
  type StoreRange,
  StoreReadError,
  derivativeFileRef,
  headStoreObject,
  readStoreObject,
} from "../services/compute-product-location.js";
import { normalizeBidsPath } from "../services/data-router.js";
import { isValidDatasetId } from "../services/datasetId.js";
import { resolveDatasetLandingBase } from "../services/environment.js";
import { QUALITY_DATASET_GATE_SQL } from "../services/quality-documents.js";
import type { Bindings } from "../types/bindings.js";
import {
  type CacheLike,
  allowedOrigin,
  corsHeaders,
  parseCacheableRange,
  s3PublicUrl,
} from "./zarr-data.js";

// --- The path ---------------------------------------------------------------------------------------------

/** What a path names, every part checked; null for any path this host does not answer. */
export type DerivativeHostRequest =
  | { kind: "root" }
  | { kind: "dataset"; dataset: string }
  | { kind: "folder"; dataset: string; folder: string }
  | { kind: "file"; dataset: string; folder: string; path: string }
  | { kind: "key"; key: string; path: string };

/** A file path inside a folder: every segment safe, the last one a name, never a private runner file. */
function filePathOf(segments: readonly string[]): string | null {
  if (segments.length === 0 || segments.some((s) => s.includes("/"))) return null;
  const joined = segments.join("/");
  const path = normalizeBidsPath(joined);
  // `normalizeBidsPath` strips a trailing slash; a path that changed under it is not a file's.
  if (path === null || path === "" || path !== joined) return null;
  return isPrivate(path) ? null : path;
}

/**
 * The request a raw URL path names, after the mount: each segment decoded once (a malformed escape, or one
 * that decodes to a `/`, is not a path here). Null for anything else, before anything is read.
 */
export function parseDerivativeHostPath(pathname: string): DerivativeHostRequest | null {
  if (
    pathname !== DERIVATIVE_HOST_PROXY_MOUNT &&
    !pathname.startsWith(`${DERIVATIVE_HOST_PROXY_MOUNT}/`)
  ) {
    return null;
  }
  const rest = pathname.slice(DERIVATIVE_HOST_PROXY_MOUNT.length);
  if (rest === "" || rest === "/") return { kind: "root" };
  let segments: string[];
  try {
    segments = rest.slice(1).split("/").map(decodeURIComponent);
  } catch {
    return null;
  }
  // A trailing slash names a listing; it is the same listing without it.
  const listing = segments.at(-1) === "" ? segments.slice(0, -1) : segments;
  const [first, second, ...tail] = segments;
  if (first === DERIVATIVE_HOST_KEY_SEGMENT) {
    if (second === undefined || !DERIVATIVE_HOST_KEY_RE.test(second)) return null;
    if (tail.length === 0 || (tail.length === 1 && tail[0] === ""))
      return { kind: "key", key: second, path: "" };
    const path = filePathOf(tail);
    return path === null ? null : { kind: "key", key: second, path };
  }
  if (first === undefined || !isValidDatasetId(first)) return null;
  if (listing.length === 1) return { kind: "dataset", dataset: first };
  if (second === undefined || !DERIVATIVE_FOLDER_RE.test(second)) return null;
  if (listing.length === 2) return { kind: "folder", dataset: first, folder: second };
  const path = filePathOf(tail);
  return path === null ? null : { kind: "file", dataset: first, folder: second, path };
}

/**
 * The length one single byte range asks for (`bytes=A-B` or `bytes=-N`), or null when it is not one range, or
 * its length is not known from the header alone (`bytes=A-`), or it is inverted.
 */
export function boundedRangeLength(rangeHeader: string | null): number | null {
  if (rangeHeader === null) return null;
  const normalized = parseCacheableRange(rangeHeader);
  if (normalized === null) return null;
  const bounded = /^bytes=(\d+)-(\d+)$/.exec(normalized);
  if (bounded) {
    const start = Number(bounded[1]);
    const end = Number(bounded[2]);
    return end >= start ? end - start + 1 : null;
  }
  const suffix = /^bytes=-(\d+)$/.exec(normalized);
  return suffix ? Number(suffix[1]) : null;
}

/**
 * True when a request takes the redirect branch: a `GET` (never a `HEAD`: some HTTP clients do not follow a
 * redirect on `HEAD`) of a file path, and either no allowlisted browser `Origin`, or a `.bzx` that does not ask
 * for exactly one range of at most `BZX_PROXY_MAX_RANGE_BYTES`. The one rule both the sub-app's answer and the
 * rate limiter's observe-only exemption read, so they never disagree.
 */
export function isDerivativeRedirect(
  method: string,
  pathname: string,
  origin: string | null,
  rangeHeader: string | null,
): boolean {
  if (method !== "GET") return false;
  const asked = parseDerivativeHostPath(pathname);
  if (asked === null || asked.kind !== "file") return false;
  if (!allowedOrigin(origin)) return true;
  if (!isSignalPath(asked.path)) return false;
  const length = boundedRangeLength(rangeHeader);
  return length === null || length === 0 || length > BZX_PROXY_MAX_RANGE_BYTES;
}

/** The public bucket's key of a file, by the store's grammar (ADR 0175 decision 2), for the redirect only. */
function publicKeyOf(dataset: string, folder: string, path: string): string {
  return `${derivativesPrefix(publicStorageRoot(dataset))}${folder}/${path}`;
}

// --- The answers ------------------------------------------------------------------------------------------

const HARDENING: Readonly<Record<string, string>> = Object.freeze({
  "Content-Security-Policy": DERIVATIVE_HOST_CSP,
  "X-Content-Type-Options": "nosniff",
});

function refuse(
  word: DerivativeHostWord,
  origin: string | null,
  extra: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ error: word }), {
    status: DERIVATIVE_HOST_WORDS[word],
    headers: {
      ...corsHeaders(origin),
      ...HARDENING,
      "Content-Type": "application/json",
      "Cache-Control": word === "not_found" ? DERIVATIVE_NOT_FOUND_CACHE_CONTROL : "no-store",
      ...extra,
    },
  });
}

/** The answer to a store read that did not give the object: absent, unreachable, or an error. */
class StoreUnavailable extends Error {
  constructor() {
    super("the store cannot be reached");
    this.name = "StoreUnavailable";
  }
}

/**
 * A store call whose thrown error is not the store's own answer (`StoreReadError`, a 502) is a store that cannot be
 * reached: a network failure on the way to the bucket throws a `TypeError` out of the signed fetch, and that is
 * `unavailable` (503), never a generic 500.
 */
async function reachStore<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof StoreReadError) throw err;
    console.warn(
      `[derivatives-host] store_unreachable error=${err instanceof Error ? err.name : typeof err}`,
    );
    throw new StoreUnavailable();
  }
}

/** Whether the request's `Accept` prefers `text/html` to JSON (a tie, or no `Accept`, is JSON). */
export function prefersHtml(accept: string | null): boolean {
  if (!accept) return false;
  let html = 0;
  let json = 0;
  let any = 0;
  for (const part of accept.split(",")) {
    const [type, ...params] = part.trim().toLowerCase().split(";");
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const q = qParam === undefined ? 1 : Number(qParam.slice(2));
    if (!Number.isFinite(q)) continue;
    if (type === "text/html") html = Math.max(html, q);
    else if (type === "application/json") json = Math.max(json, q);
    else if (type === "*/*") any = Math.max(any, q);
  }
  return html > Math.max(json, any);
}

/** Every character that HTML gives a meaning, escaped. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * One HTML index. Every page says how far its results are checked and where to report one that looks wrong
 * (`support`, the website's support page; ADR 0178 decision 5, amended 2026-12-26).
 */
function page(title: string, body: string, support: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title></head>
<body>
<h1>${escapeHtml(title)}</h1>
<p>Results are checked automatically and spot-checked, but not every recording has been looked at by a person, so if you see something wrong, please ${link(support, "send a support ticket")}.</p>
${body}
</body>
</html>
`;
}

const link = (href: string, text: string): string =>
  `<a href="${escapeHtml(href)}">${escapeHtml(text)}</a>`;

const cell = (text: string): string => `<td>${escapeHtml(text)}</td>`;

function table(headings: readonly string[], rows: readonly string[]): string {
  if (rows.length === 0) return "<p>Nothing is listed.</p>";
  return `<table>
<thead><tr>${headings.map((h) => `<th scope="col">${escapeHtml(h)}</th>`).join("")}</tr></thead>
<tbody>
${rows.join("\n")}
</tbody>
</table>`;
}

function folderRowHtml(f: DerivativeHostFolder): string {
  const label = f.reviewed ? "" : ` (${BETA_CANARY_LABEL})`;
  return `<tr><td>${link(f.href, f.folder)}${escapeHtml(label)}</td>${cell(f.recipe)}${cell(f.recipe_version)}${cell(
    f.version,
  )}${cell(f.input)}${cell(f.retention)}${cell(f.stored_at)}${cell(String(f.object_count))}${cell(
    String(f.bytes),
  )}${cell(f.license ?? "not stated")}</tr>`;
}

const FOLDER_HEADINGS = [
  "Folder",
  "Recipe",
  "Recipe version",
  "Dataset version",
  "Input",
  "Retention",
  "Stored",
  "Files",
  "Bytes",
  "License",
] as const;

function datasetsHtml(answer: DerivativeHostDatasetsAnswer, support: string): string {
  return page(
    "NEMAR derivatives",
    table(
      ["Dataset", "Derivatives"],
      answer.datasets.map(
        (d) => `<tr><td>${link(d.href, d.dataset_id)}</td>${cell(String(d.folders))}</tr>`,
      ),
    ),
    support,
  );
}

function datasetHtml(answer: DerivativeHostDatasetAnswer, support: string): string {
  return page(
    `Derivatives of ${answer.dataset_id}`,
    table(FOLDER_HEADINGS, answer.folders.map(folderRowHtml)),
    support,
  );
}

function folderHtml(answer: DerivativeHostFolderAnswer, support: string): string {
  const f = answer.folder;
  const facts = [
    f.reviewed ? null : `<p><strong>${escapeHtml(BETA_CANARY_LABEL)}</strong></p>`,
    "<dl>",
    `<dt>Key</dt><dd>${escapeHtml(f.key)}</dd>`,
    `<dt>Recipe</dt><dd>${escapeHtml(`${f.recipe} ${f.recipe_version}`)}</dd>`,
    `<dt>Dataset version</dt><dd>${escapeHtml(f.version)}</dd>`,
    `<dt>Retention</dt><dd>${escapeHtml(f.retention)}</dd>`,
    `<dt>License</dt><dd>${escapeHtml(f.license ?? "not stated")}</dd>`,
    `<dt>Attribution</dt><dd>${escapeHtml(f.attribution ?? "not stated")}</dd>`,
    f.generated_by
      ? `<dt>Made by</dt><dd>${derivativeMadeBy(f.generated_by, escapeHtml)}</dd>`
      : null,
    `<dt>Description</dt><dd>${link(answer.description, DERIVATIVE_DESCRIPTION_FILE)}</dd>`,
    "</dl>",
  ]
    .filter((line) => line !== null)
    .join("\n");
  return page(
    f.folder,
    `${facts}\n${table(
      ["File", "Bytes", "SHA-256"],
      answer.files.map(
        (file) =>
          `<tr><td>${link(file.href, file.path)}</td>${cell(String(file.size))}${cell(file.sha256)}</tr>`,
      ),
    )}`,
    support,
  );
}

// --- The Worker's cache -----------------------------------------------------------------------------------

/** The dependency seam: the Workers Cache API, or null where there is none (a preview, `bun test`). */
export interface DerivativesHostDeps {
  cache: () => CacheLike | null;
}

const defaultDeps: DerivativesHostDeps = {
  cache: () => (globalThis as { caches?: { default?: CacheLike } }).caches?.default ?? null,
};

/** Where the sub-app keeps its own entries, under the request's origin (the Zarr host's practice). */
const ENTRY_PREFIX = "/__derivatives-host/v1";

const entryUrl = (origin: string, ...parts: string[]): string =>
  `${origin}${ENTRY_PREFIX}/${parts.map(encodeURIComponent).join("/")}`;

/**
 * A JSON value kept in the Worker's cache for `maxAge` seconds under `url`, tagged `tag` when given (or the tag
 * `tag(value)` names): the kept one, or `produce()`'s, kept when `keep` says so. A cache that fails is logged and
 * read through.
 */
async function cachedJson<T>(
  cache: CacheLike | null,
  url: string,
  maxAge: number,
  tag: string | null | ((value: T) => string | null),
  produce: () => Promise<T>,
  keep: (value: T) => boolean,
): Promise<T> {
  if (cache !== null) {
    try {
      const hit = await cache.match(new Request(url));
      if (hit) return (await hit.json()) as T;
    } catch (err) {
      console.warn(
        `[derivatives-host] cache_read_failed error=${err instanceof Error ? err.name : typeof err}`,
      );
    }
  }
  const value = await produce();
  if (cache !== null && keep(value)) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Cache-Control": `public, max-age=${maxAge}`,
    };
    const tagged = typeof tag === "function" ? tag(value) : tag;
    if (tagged !== null) headers["Cache-Tag"] = tagged;
    try {
      await cache.put(new Request(url), new Response(JSON.stringify(value), { headers }));
    } catch (err) {
      console.warn(
        `[derivatives-host] cache_put_failed error=${err instanceof Error ? err.name : typeof err}`,
      );
    }
  }
  return value;
}

/** The license tiers whose derivatives are never public (ADR 0175 decision 8). */
const PRIVATE_DERIVATIVE_TIERS_SQL = "d.license_tier NOT IN ('noderiv', 'unknown')";

/** Whether a dataset passes the gate: `?1` the dataset. */
export const DERIVATIVE_HOST_GATE_SQL = `SELECT 1 AS listed FROM datasets d
 WHERE d.dataset_id = ?1 AND ${QUALITY_DATASET_GATE_SQL}
   AND ${PRIVATE_DERIVATIVE_TIERS_SQL}`;

/**
 * A row that is listed once its dataset passes the gate: stored, stored direct, and not past its date. A takedown
 * (`TAKEDOWN_SQL`) only dates the row and the daily pass expires it later, so a dated row stops being listed and
 * served when the dataset's cached rows expire (within 300 seconds, or at once on a tag purge), not at that pass.
 */
const LISTED_ROW_SQL =
  "cd.state = 'stored' AND cd.location IS NULL AND (cd.expires_at IS NULL OR cd.expires_at > datetime('now'))";

/** The listed rows of a dataset (`?1`), newest first. The gate is checked apart. */
export const DERIVATIVE_HOST_ROWS_SQL = `SELECT cd.key, cd.dataset_id, cd.version, cd.recipe, cd.recipe_version,
       cd.input, cd.profile, cd.job_id, cd.location, cd.retention, cd.stored_at, cd.superseded_at,
       cd.unread_stores, cd.object_count, cd.bytes
  FROM compute_derivatives cd
 WHERE cd.dataset_id = ?1 AND ${LISTED_ROW_SQL}
 ORDER BY cd.stored_at DESC, cd.key`;

/** Every dataset that passes the gate with a listed row, and how many. */
export const DERIVATIVE_HOST_DATASETS_SQL = `SELECT cd.dataset_id AS dataset_id, COUNT(*) AS folders
  FROM compute_derivatives cd JOIN datasets d ON d.dataset_id = cd.dataset_id
 WHERE ${LISTED_ROW_SQL} AND ${QUALITY_DATASET_GATE_SQL}
   AND ${PRIVATE_DERIVATIVE_TIERS_SQL}
 GROUP BY cd.dataset_id
 ORDER BY cd.dataset_id`;

/** The dataset of a listed row by its key (`?1`). The gate is checked apart. */
export const DERIVATIVE_HOST_KEY_SQL = `SELECT cd.dataset_id FROM compute_derivatives cd
 WHERE cd.key = ?1 AND ${LISTED_ROW_SQL}`;

interface RowRead extends LocatedDerivative {
  key: string;
  profile: string;
  retention: RetentionClass;
  stored_at: string;
  superseded_at: string | null;
  unread_stores: number | null;
  object_count: number;
  bytes: number;
}

/** A listed row and its folder. */
interface ListedRow {
  folder: string;
  row: RowRead;
}

/** The public description's facts this host serves. */
interface DescriptionFacts extends Pick<FolderSummary, "license" | "attribution" | "generated_by"> {
  files: { path: string; size: number; sha256: string }[];
  /** The description's own size, for a read of `derivative.json` itself. */
  size: number;
}

/** Facts from a listed folder's description, and whether it could be read. */
interface FolderSummary {
  license: string | null;
  attribution: string | null;
  generated_by: DerivativeHostProvenance | null;
  readable: boolean;
}

/** A listed folder whose public description is absent or unreadable: answered `store_error`. */
class DescriptionUnreadable extends Error {
  constructor() {
    super("the folder's description cannot be read");
    this.name = "DescriptionUnreadable";
  }
}

/** How many descriptions a listing reads at once. */
const LISTING_READS_AT_ONCE = 4;

/** `work` over `items`, at most `limit` at a time, the answers in the items' order. */
async function bounded<T, U>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<U>,
): Promise<U[]> {
  const out: U[] = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

/** The most of a public `derivative.json` read (it lists at most a job's 25,000 outputs). */
const DESCRIPTION_MAX_BYTES = 16 * 1024 * 1024;

const SHA256_RE = /^[0-9a-f]{64}$/;

/** The facts of a public description's bytes, or null when they are not one. */
function descriptionFacts(bytes: Uint8Array): DescriptionFacts | null {
  let doc: unknown;
  try {
    doc = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  const d =
    typeof doc === "object" && doc !== null && !Array.isArray(doc)
      ? (doc as Record<string, unknown>)
      : null;
  if (d === null || !Array.isArray(d.files)) return null;
  const files: DescriptionFacts["files"] = [];
  for (const entry of d.files) {
    const f =
      typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : null;
    if (
      f === null ||
      typeof f.path !== "string" ||
      typeof f.size !== "number" ||
      !Number.isSafeInteger(f.size) ||
      f.size < 0 ||
      typeof f.sha256 !== "string" ||
      !SHA256_RE.test(f.sha256)
    ) {
      return null;
    }
    // A runner file is never public; the public description lists none, and this host never serves one.
    if (filePathOf(f.path.split("/")) === null) continue;
    files.push({ path: f.path, size: f.size, sha256: f.sha256 });
  }
  const source = Array.isArray(d.SourceDatasets)
    ? (d.SourceDatasets[0] as Record<string, unknown> | undefined)
    : undefined;
  const generated = d.GeneratedBy as Record<string, unknown> | null;
  return {
    license: typeof source?.license === "string" ? source.license : null,
    attribution: typeof d.Attribution === "string" ? d.Attribution : null,
    generated_by:
      typeof generated?.job_id === "string" && generated.release !== null
        ? readDerivativeHostProvenance({ release: null, ...generated })
        : null,
    files,
    size: bytes.byteLength,
  };
}

// --- The sub-app ------------------------------------------------------------------------------------------

type HostContext = Context<{ Bindings: Bindings }>;

/** Everything one request reads, each through the Worker's cache. */
class Reader {
  constructor(
    private readonly c: HostContext,
    private readonly cache: CacheLike | null,
    private readonly origin: string,
  ) {}

  private get env(): Bindings {
    return this.c.env;
  }

  /** Whether the dataset passes the gate; only a public answer is kept, 60 seconds. */
  gate(dataset: string): Promise<boolean> {
    return cachedJson(
      this.cache,
      entryUrl(this.origin, "gate", dataset),
      DERIVATIVE_GATE_MAX_AGE,
      qualityCacheTag(dataset),
      async () =>
        (await this.env.DB.prepare(DERIVATIVE_HOST_GATE_SQL).bind(dataset).first()) !== null,
      (listed) => listed,
    );
  }

  /** The dataset's listed rows and their folders, kept 300 seconds. The caller checks the gate first. */
  async rows(dataset: string): Promise<ListedRow[]> {
    return cachedJson(
      this.cache,
      entryUrl(this.origin, "rows", dataset),
      DERIVATIVE_FOLDER_MAX_AGE,
      qualityCacheTag(dataset),
      async () => {
        const { results } = await this.env.DB.prepare(DERIVATIVE_HOST_ROWS_SQL)
          .bind(dataset)
          .all<RowRead>();
        const listed: ListedRow[] = [];
        for (const row of results ?? []) {
          try {
            listed.push({ folder: derivativeFolder(row), row });
          } catch {
            // A stored direct row whose columns build no folder has no files to list; it is a store fault.
            console.warn(
              `[derivatives-host] row_without_folder dataset=${dataset} key=${row.key.slice(0, 12)}`,
            );
          }
        }
        return listed;
      },
      () => true,
    );
  }

  /** A listed folder of a dataset that passes the gate, or null. */
  async listed(dataset: string, folder: string): Promise<ListedRow | null> {
    if (!(await this.gate(dataset))) return null;
    return (await this.rows(dataset)).find((r) => r.folder === folder) ?? null;
  }

  /**
   * A listed folder's public description, kept 300 seconds; null when it is absent or unreadable (logged). A
   * store that cannot be reached throws `StoreUnavailable`; one that answers an error, `StoreReadError`.
   */
  async description(listed: ListedRow): Promise<DescriptionFacts | null> {
    const { row, folder } = listed;
    return cachedJson<DescriptionFacts | null>(
      this.cache,
      entryUrl(this.origin, "description", row.dataset_id, folder),
      DERIVATIVE_FOLDER_MAX_AGE,
      qualityCacheTag(row.dataset_id),
      async () => {
        const ref = derivativeFileRef(row, DERIVATIVE_DESCRIPTION_FILE, isPrivate);
        const read = await reachStore(() => readStoreObject(this.env, ref, DESCRIPTION_MAX_BYTES));
        if (read.kind === "later") throw new StoreUnavailable();
        const facts = read.kind === "ok" ? descriptionFacts(read.bytes) : null;
        if (facts === null) {
          console.warn(
            `[derivatives-host] description_unreadable dataset=${row.dataset_id} key=${row.key.slice(0, 12)} read=${read.kind}`,
          );
        }
        return facts;
      },
      (facts) => facts !== null,
    );
  }

  /**
   * The size of one file a listed folder's description lists (or of the description itself), kept 300 seconds as a
   * compact entry of its own, so a ranged read does not parse the whole description; null when it lists none.
   */
  fileSize(listed: ListedRow, path: string): Promise<number | null> {
    const { row, folder } = listed;
    return cachedJson<number | null>(
      this.cache,
      entryUrl(this.origin, "file-size", row.dataset_id, folder, ...path.split("/")),
      DERIVATIVE_FOLDER_MAX_AGE,
      qualityCacheTag(row.dataset_id),
      async () => {
        const facts = await this.description(listed);
        if (facts === null) throw new DescriptionUnreadable();
        if (path === DERIVATIVE_DESCRIPTION_FILE) return facts.size;
        return facts.files.find((f) => f.path === path)?.size ?? null;
      },
      (size) => size !== null,
    );
  }

  /** A listed folder's license and attribution, kept 300 seconds as a small entry for the listings. */
  summary(listed: ListedRow): Promise<FolderSummary> {
    const { row, folder } = listed;
    return cachedJson<FolderSummary>(
      this.cache,
      entryUrl(this.origin, "summary", row.dataset_id, folder),
      DERIVATIVE_FOLDER_MAX_AGE,
      qualityCacheTag(row.dataset_id),
      async () => {
        const facts = await this.description(listed);
        return {
          license: facts?.license ?? null,
          attribution: facts?.attribution ?? null,
          generated_by: facts?.generated_by ?? null,
          readable: facts !== null,
        };
      },
      (summary) => summary.readable,
    );
  }

  /** Every dataset with a listed row, kept 60 seconds, untagged. */
  datasets(): Promise<{ dataset_id: string; folders: number }[]> {
    return cachedJson(
      this.cache,
      entryUrl(this.origin, "datasets"),
      DERIVATIVE_ROOT_MAX_AGE,
      null,
      async () =>
        (
          await this.env.DB.prepare(DERIVATIVE_HOST_DATASETS_SQL).all<{
            dataset_id: string;
            folders: number;
          }>()
        ).results ?? [],
      () => true,
    );
  }

  /** The dataset of a listed row by its key, kept 300 seconds (tagged with that dataset) when there is one. */
  keyDataset(key: string): Promise<string | null> {
    return cachedJson<string | null>(
      this.cache,
      entryUrl(this.origin, "key", key),
      DERIVATIVE_FOLDER_MAX_AGE,
      (dataset) => (dataset === null ? null : qualityCacheTag(dataset)),
      async () =>
        (
          await this.env.DB.prepare(DERIVATIVE_HOST_KEY_SQL)
            .bind(key)
            .first<{ dataset_id: string }>()
        )?.dataset_id ?? null,
      (dataset) => dataset !== null,
    );
  }
}

/** The path prefix links are written under: none on the host itself, the mount elsewhere. */
function linkBase(c: HostContext): string {
  const host = (c.env.DERIVATIVES_HOSTNAME ?? "").trim().toLowerCase();
  return new URL(c.req.url).hostname.toLowerCase() === host ? "" : DERIVATIVE_HOST_PROXY_MOUNT;
}

function folderOf(
  base: string,
  listed: ListedRow,
  facts: Pick<FolderSummary, "license" | "attribution" | "generated_by"> | null,
): DerivativeHostFolder {
  const { row, folder } = listed;
  return {
    folder,
    recipe: row.recipe,
    recipe_version: row.recipe_version,
    version: row.version,
    input: row.input,
    profile: row.profile,
    key: row.key,
    retention: row.retention,
    reviewed: isReviewedRetention(row.retention),
    stored_at: row.stored_at,
    superseded_at: row.superseded_at,
    unread_stores: row.unread_stores,
    object_count: row.object_count,
    bytes: row.bytes,
    license: facts?.license ?? null,
    attribution: facts?.attribution ?? null,
    generated_by: facts?.generated_by ?? null,
    href: `${base}${derivativeHostFolderPath(row.dataset_id, folder)}`,
  };
}

/** An index answer: JSON, or the HTML of it when the request prefers HTML; HEAD has no body. */
function indexAnswer(
  c: HostContext,
  json: unknown,
  html: (support: string) => string,
  maxAge: number,
  tag: string | null,
): Response {
  const origin = c.req.header("origin") ?? null;
  const asHtml = prefersHtml(c.req.header("accept") ?? null);
  const headers: Record<string, string> = {
    ...corsHeaders(origin),
    ...HARDENING,
    Vary: "Origin, Accept",
    "Content-Type": asHtml ? "text/html; charset=utf-8" : "application/json",
    "Cache-Control": `public, max-age=${maxAge}`,
  };
  if (tag !== null) headers["Cache-Tag"] = tag;
  const body = asHtml ? html(`${resolveDatasetLandingBase(c.env)}/support`) : JSON.stringify(json);
  return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
}

/** The header carrying a cached range's real `Content-Range` (the Cache API refuses to store a 206). */
const CACHED_RANGE_HEADER = "x-nemar-content-range";

/** The byte range a `Range` header asks of an object of `size` bytes: a range, `none`, or `unsatisfiable`. */
function rangeOf(header: string | null, size: number): StoreRange | "none" | "unsatisfiable" {
  if (header === null) return "none";
  const normalized = parseCacheableRange(header);
  // A header that is not exactly one bytes range is ignored, as RFC 9110 allows: the whole object is sent.
  if (normalized === null) return "none";
  const bounded = /^bytes=(\d+)-(\d*)$/.exec(normalized);
  if (bounded) {
    const start = Number(bounded[1]);
    const end = bounded[2] === "" ? size - 1 : Math.min(Number(bounded[2]), size - 1);
    if (start >= size || end < start) return "unsatisfiable";
    return { offset: start, length: end - start + 1 };
  }
  const suffix = Number((/^bytes=-(\d+)$/.exec(normalized) as RegExpExecArray)[1]);
  if (suffix === 0 || size === 0) return "unsatisfiable";
  const length = Math.min(suffix, size);
  return { offset: size - length, length };
}

function redirectTo(location: string, cacheControl: string): Response {
  return new Response(null, {
    status: 302,
    headers: { ...HARDENING, Location: location, "Cache-Control": cacheControl, Vary: "Origin" },
  });
}

async function serveFile(
  c: HostContext,
  reader: Reader,
  cache: CacheLike | null,
  asked: { dataset: string; folder: string; path: string },
): Promise<Response> {
  const origin = c.req.header("origin") ?? null;
  const isHead = c.req.method === "HEAD";
  const { dataset, folder, path } = asked;
  const redirect = () =>
    redirectTo(
      s3PublicUrl(c.env, publicKeyOf(dataset, folder, path)),
      DERIVATIVE_REDIRECT_CACHE_CONTROL,
    );

  // The redirect branch: before D1, before any cache (see the module header).
  if (
    isDerivativeRedirect(
      c.req.method,
      new URL(c.req.url).pathname,
      origin,
      c.req.header("range") ?? null,
    )
  ) {
    return redirect();
  }

  // The gate, then the row, then the file in the description, each kept in the Worker's cache.
  const listed = await reader.listed(dataset, folder);
  if (listed === null) return refuse("not_found", origin);
  const size = await reader.fileSize(listed, path);
  if (size === null) return refuse("not_found", origin);
  const ref = derivativeFileRef(listed.row, path, isPrivate);

  const headers = new Headers({ ...corsHeaders(origin), ...HARDENING });
  headers.set("Content-Type", derivativeContentType(path));
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", DERIVATIVE_FILE_CACHE_CONTROL);
  headers.set("Cache-Tag", qualityCacheTag(dataset));

  if (isHead) {
    const head = await reachStore(() => headStoreObject(c.env, ref));
    if (head.kind === "later") return refuse("unavailable", origin);
    if (head.kind === "absent") return refuse("not_found", origin);
    headers.set("Content-Length", String(head.size));
    headers.set("ETag", `"${head.etag}"`);
    return new Response(null, { status: 200, headers });
  }

  const range = rangeOf(c.req.header("range") ?? null, size);
  if (range === "unsatisfiable") {
    return refuse("range_not_satisfiable", origin, { "Content-Range": `bytes */${size}` });
  }
  const length = range === "none" ? size : range.length;
  const bound = isSignalPath(path) ? BZX_PROXY_MAX_RANGE_BYTES : DERIVATIVE_PROXY_MAX_BYTES;
  // Larger than the Worker answers for a browser: S3 answers it instead, as it does every plain read.
  if (length > bound) return redirect();

  const key = entryUrl(new URL(c.req.url).origin, "file", dataset, folder, ...path.split("/"));
  const cacheKey = range === "none" ? key : `${key}?r=${range.offset}-${range.length}`;
  if (cache !== null) {
    const hit = await cache.match(new Request(cacheKey));
    if (hit) {
      const stored = new Headers(hit.headers);
      for (const [name, value] of headers) stored.set(name, value);
      stored.delete("Access-Control-Allow-Origin");
      for (const [name, value] of Object.entries(corsHeaders(origin))) stored.set(name, value);
      const contentRange = stored.get(CACHED_RANGE_HEADER);
      stored.delete(CACHED_RANGE_HEADER);
      if (contentRange !== null) stored.set("Content-Range", contentRange);
      return new Response(hit.body, { status: contentRange === null ? 200 : 206, headers: stored });
    }
  }

  const read = await reachStore(() =>
    readStoreObject(c.env, ref, bound, range === "none" ? undefined : range),
  );
  if (read.kind === "later") return refuse("unavailable", origin);
  if (read.kind === "absent") return refuse("not_found", origin);
  if (read.kind === "too_large") return redirect();
  headers.set("Content-Length", String(read.bytes.byteLength));
  headers.set("ETag", `"${read.etag}"`);
  let contentRange: string | null = null;
  if (range !== "none") {
    contentRange = `bytes ${range.offset}-${range.offset + read.bytes.byteLength - 1}/${read.size}`;
    headers.set("Content-Range", contentRange);
  }
  if (cache !== null) {
    const entryHeaders = new Headers(headers);
    entryHeaders.delete("Content-Range");
    if (contentRange !== null) entryHeaders.set(CACHED_RANGE_HEADER, contentRange);
    const write = cache
      .put(new Request(cacheKey), new Response(read.bytes, { status: 200, headers: entryHeaders }))
      .catch((err: unknown) => {
        console.warn(
          `[derivatives-host] cache_put_failed error=${err instanceof Error ? err.name : typeof err}`,
        );
      });
    defer(c, write);
  }
  return new Response(read.bytes, { status: contentRange === null ? 200 : 206, headers });
}

/**
 * Hand a cache write to `waitUntil` where there is an execution context. Without one (a test's
 * `app.request`) the write is already running and settles on its own; its failure is logged by the caller.
 */
function defer(c: HostContext, work: Promise<unknown>): void {
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    // No execution context: nothing outlives the request to wait for.
  }
}

async function serve(c: HostContext, deps: DerivativesHostDeps): Promise<Response> {
  const origin = c.req.header("origin") ?? null;
  const asked = parseDerivativeHostPath(new URL(c.req.url).pathname);
  if (asked === null) return refuse("not_found", origin);
  const cache = deps.cache();
  const reader = new Reader(c, cache, new URL(c.req.url).origin);
  const base = linkBase(c);

  if (asked.kind === "file") return serveFile(c, reader, cache, asked);

  if (asked.kind === "root") {
    const datasets = await reader.datasets();
    const answer: DerivativeHostDatasetsAnswer = {
      format: DERIVATIVE_HOST_DATASETS_FORMAT,
      datasets: datasets.map((d) => ({
        dataset_id: d.dataset_id,
        folders: d.folders,
        href: `${base}${derivativeHostDatasetPath(d.dataset_id)}`,
      })),
    };
    return indexAnswer(
      c,
      answer,
      (support) => datasetsHtml(answer, support),
      DERIVATIVE_ROOT_MAX_AGE,
      null,
    );
  }

  if (asked.kind === "key") {
    const dataset = await reader.keyDataset(asked.key);
    if (dataset === null || !(await reader.gate(dataset))) return refuse("not_found", origin);
    const listed = (await reader.rows(dataset)).find((r) => r.row.key === asked.key);
    if (listed === undefined) return refuse("not_found", origin);
    const target =
      asked.path === ""
        ? derivativeHostFolderPath(dataset, listed.folder)
        : derivativeHostFilePath(dataset, listed.folder, asked.path);
    return redirectTo(`${base}${target}`, DERIVATIVE_KEY_REDIRECT_CACHE_CONTROL);
  }

  if (asked.kind === "dataset") {
    if (!(await reader.gate(asked.dataset))) return refuse("not_found", origin);
    const rows = await reader.rows(asked.dataset);
    if (rows.length === 0) return refuse("not_found", origin);
    const folders = await bounded(rows, LISTING_READS_AT_ONCE, async (listed) =>
      folderOf(base, listed, await reader.summary(listed)),
    );
    const answer: DerivativeHostDatasetAnswer = {
      format: DERIVATIVE_HOST_DATASET_FORMAT,
      dataset_id: asked.dataset,
      folders,
    };
    return indexAnswer(
      c,
      answer,
      (support) => datasetHtml(answer, support),
      DERIVATIVE_FOLDER_MAX_AGE,
      qualityCacheTag(asked.dataset),
    );
  }

  const listed = await reader.listed(asked.dataset, asked.folder);
  if (listed === null) return refuse("not_found", origin);
  const facts = await reader.description(listed);
  if (facts === null) return refuse("store_error", origin);
  const files: DerivativeHostFile[] = facts.files.map((f) => ({
    ...f,
    href: `${base}${derivativeHostFilePath(asked.dataset, asked.folder, f.path)}`,
  }));
  const answer: DerivativeHostFolderAnswer = {
    format: DERIVATIVE_HOST_FOLDER_FORMAT,
    dataset_id: asked.dataset,
    folder: folderOf(base, listed, facts),
    description: `${base}${derivativeHostFilePath(asked.dataset, asked.folder, DERIVATIVE_DESCRIPTION_FILE)}`,
    files,
  };
  return indexAnswer(
    c,
    answer,
    (support) => folderHtml(answer, support),
    DERIVATIVE_FOLDER_MAX_AGE,
    qualityCacheTag(asked.dataset),
  );
}

/** Whether the host is lit. Production and staging both set `DERIVATIVES_HOSTNAME` to their own host. */
export function derivativesHostLit(env: Pick<Bindings, "DERIVATIVES_HOSTNAME">): boolean {
  return typeof env.DERIVATIVES_HOSTNAME === "string" && env.DERIVATIVES_HOSTNAME.trim() !== "";
}

/** Build the derivative host's sub-app. Every path it answers is under `DERIVATIVE_HOST_PROXY_MOUNT`. */
export function createDerivativesHostRoutes(
  deps: DerivativesHostDeps = defaultDeps,
): Hono<{ Bindings: Bindings }> {
  const app = new Hono<{ Bindings: Bindings }>();

  app.onError((err, c) => {
    const origin = c.req.header("origin") ?? null;
    if (err instanceof StoreUnavailable) return refuse("unavailable", origin);
    if (err instanceof DescriptionUnreadable) return refuse("store_error", origin);
    if (err instanceof StoreReadError) {
      console.error(`[derivatives-host] store_error status=${err.status}`);
      return refuse("store_error", origin);
    }
    console.error("[derivatives-host] unhandled", { path: c.req.path }, err);
    // The entry point's `recordServerErrors` records `exception:<name>` and removes the header (#2634).
    return withErrorReason(
      new Response(null, { status: 500, headers: { ...corsHeaders(origin), ...HARDENING } }),
      exceptionReason(err),
    );
  });

  // Dark: nothing is answered, not even a preflight, until the hostname is set.
  app.use("*", async (c, next) => {
    if (!derivativesHostLit(c.env)) {
      return new Response(JSON.stringify({ error: "not_found" }), {
        status: 404,
        headers: { ...HARDENING, "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    await next();
  });

  // The Zarr host's per-address data-plane bucket (`DERIVATIVES_PATH_RE` selects it), observe-only on a
  // redirect, which costs nothing through this Worker; a preflight is never counted.
  app.use("*", async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    const origin = c.req.header("origin") ?? null;
    const observeOnly = isDerivativeRedirect(
      c.req.method,
      new URL(c.req.url).pathname,
      origin,
      c.req.header("range") ?? null,
    );
    // SAFETY: as in zarr-data.ts, the limiter reads only `env`, `req` and its own 429; the sub-app's context
    // has all three, and no Variable of the API stack is read.
    const res = await rateLimiter(
      c as unknown as Parameters<typeof rateLimiter>[0],
      next,
      observeOnly ? { observeOnly: true } : undefined,
    );
    if (res && res.status === 429) {
      for (const [name, value] of Object.entries({ ...corsHeaders(origin), ...HARDENING })) {
        res.headers.set(name, value);
      }
    }
    return res;
  });

  app.all("*", (c) => {
    const origin = c.req.header("origin") ?? null;
    const method = c.req.method;
    if (method === "OPTIONS") return c.body(null, 204, { ...corsHeaders(origin), ...HARDENING });
    if (method !== "GET" && method !== "HEAD") {
      return refuse("method_not_allowed", origin, { Allow: "GET, HEAD, OPTIONS" });
    }
    return serve(c, deps);
  });

  return app;
}

export const derivativesHostRoutes = createDerivativesHostRoutes();
