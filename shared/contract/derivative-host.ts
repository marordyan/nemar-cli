/**
 * The public derivative host's paths, words, bounds and answer shapes.
 * See ADR "The public derivative host is the Zarr host's twin, and lists only stored derivatives".
 * `derivatives.nemar.org` in production and `derivatives-test.nemar.org` on staging serve as the
 * Zarr host's twin for the direct derivative store of ADR 0175. Declared once for the backend
 * (`backend/src/routes/derivatives-host.ts`), the website and the command-line interface.
 *
 *   GET /
 *       The datasets with at least one listed derivative (an index, always answered by the Worker).
 *   GET /<dataset id>/
 *       The dataset's listed derivatives, one folder each, with the members of `DerivativeHostFolder`.
 *   GET /<dataset id>/<folder>/
 *       One folder: its members and the files its public `derivative.json` lists.
 *   GET /<dataset id>/<folder>/<path>
 *       One file. A plain read is redirected to the public S3 object; a `HEAD`, and a read from an
 *       allowlisted browser origin, is answered by the Worker behind the dataset gate. A `.bzx` read from such
 *       an origin is answered only for exactly one byte range of at most `BZX_PROXY_MAX_RANGE_BYTES`
 *       (ADR 0176 decision 9); any other read of a `.bzx` is redirected.
 *   GET /k/<derivative key>/ and /k/<derivative key>/<path>
 *       A redirect to the folder (and the file) of a listed derivative, by its key.
 *
 * On staging's workers.dev host the same paths are under `DERIVATIVE_HOST_PROXY_MOUNT`.
 * An index answers JSON, or plain HTML with no script when the request's `Accept` prefers `text/html`.
 *
 * A derivative is LISTED when its dataset passes the dataset gate (active, public, not concealed, first
 * published, not withdrawn, not tombstoned) and its license tier is neither `noderiv` nor `unknown`, and the
 * row is `stored` with no `location` (stored direct, ADR 0175) and not past its date (`expires_at`; a takedown
 * dates the row at once). Anything else answers as absent (`not_found`), so an answer never says whether a
 * dataset or a derivative exists. A change reaches the host's cached rows within `DERIVATIVE_FOLDER_MAX_AGE`
 * (300 seconds), or at once where the dataset's cache tag is purged.
 *
 * Pure: its dependencies are the import-free derivative and public-view contracts.
 */

import { type DerivativeRelease, readDerivativeRelease } from "./derivative-public-view.js";
import type { RetentionClass } from "./derivatives.js";

/** Production's `DERIVATIVES_HOSTNAME` (ADR "The public derivative host is the Zarr host's twin, and lists only stored derivatives"). */
export const DERIVATIVE_HOST = "derivatives.nemar.org";

/** The staging host, served by the dev Worker. */
export const DERIVATIVE_TEST_HOST = "derivatives-test.nemar.org";

/** The path mount of the same handlers on the API and workers.dev hosts (the Zarr host's `/zarrproxy`). */
export const DERIVATIVE_HOST_PROXY_MOUNT = "/derivativesproxy";

/** The segment of the by-key redirect: `/k/<key>/`. A dataset id is two letters and six digits, never `k`. */
export const DERIVATIVE_HOST_KEY_SEGMENT = "k";

/** A derivative key: 64 lowercase hexadecimal digits (ADR 0123). */
export const DERIVATIVE_HOST_KEY_RE = /^[0-9a-f]{64}$/;

/** The format of the `/` answer. */
export const DERIVATIVE_HOST_DATASETS_FORMAT = "nemar.derivative-host-datasets.v1";

/** The format of the `/<dataset id>/` answer. */
export const DERIVATIVE_HOST_DATASET_FORMAT = "nemar.derivative-host-dataset.v1";

/** The format of the `/<dataset id>/<folder>/` answer. */
export const DERIVATIVE_HOST_FOLDER_FORMAT = "nemar.derivative-host-folder.v1";

/**
 * The label a `canary` derivative carries in every listing: it is public, checked automatically and spot-checked,
 * and no person has looked at every recording of it (ADR 0174, amendment of 2026-12-26).
 */
export const BETA_CANARY_LABEL = "Beta";

/** Whether a derivative of this class has been reviewed: every class but `canary` (ADR 0174). */
export function isReviewedRetention(retention: RetentionClass): boolean {
  return retention !== "canary";
}

/** The largest byte range of a `.bzx` the Worker answers for a browser (ADR 0176 decision 9). */
export const BZX_PROXY_MAX_RANGE_BYTES = 8 * 1024 * 1024;

/**
 * The most bytes of any other file, whole or one range, the Worker answers for a browser; a larger read is
 * redirected to S3 instead. The Zarr host's largest edge-cached object.
 */
export const DERIVATIVE_PROXY_MAX_BYTES = 32 * 1024 * 1024;

/** `Cache-Control` of a redirect to S3: the target of a path never changes. */
export const DERIVATIVE_REDIRECT_CACHE_CONTROL = "public, max-age=3600";

/** `Cache-Control` of a `/k/<key>/` redirect: the row it names can be taken down, so it is not kept long. */
export const DERIVATIVE_KEY_REDIRECT_CACHE_CONTROL = "public, max-age=60";

/** `Cache-Control` of a proxied file: a folder is written once and never reused (ADR 0175 decision 2). */
export const DERIVATIVE_FILE_CACHE_CONTROL = "public, max-age=86400, stale-while-revalidate=86400";

/** Seconds a folder's answer (and the dataset's rows behind it) lives in the Worker's cache and a browser. */
export const DERIVATIVE_FOLDER_MAX_AGE = 300;

/** Seconds the `/` listing lives. */
export const DERIVATIVE_ROOT_MAX_AGE = 60;

/** Seconds the dataset gate's public answer lives in the Worker's cache (its refusal is never kept). */
export const DERIVATIVE_GATE_MAX_AGE = 60;

/** `Cache-Control` of every `not_found`: a dataset can become public, so an absence is not kept long. */
export const DERIVATIVE_NOT_FOUND_CACHE_CONTROL = "public, max-age=60";

/**
 * The `Content-Security-Policy` of every answer the Worker writes: nothing loads, nothing runs. An index's
 * HTML has no script and no style sheet, and a proxied file is never a page.
 */
export const DERIVATIVE_HOST_CSP = "default-src 'none'; sandbox";

/** The host's words, each with its HTTP status. Every refusal is `{ "error": <word> }`. */
export const DERIVATIVE_HOST_WORDS = Object.freeze({
  /** Not a path this host answers, or not a listed derivative, dataset or file; the same for all. */
  not_found: 404,
  /** Any method but GET, HEAD and OPTIONS. */
  method_not_allowed: 405,
  /** A range the file cannot satisfy. */
  range_not_satisfiable: 416,
  /** The store answered an error. */
  store_error: 502,
  /** The store cannot be reached now; try again. */
  unavailable: 503,
} as const);

export type DerivativeHostWord = keyof typeof DERIVATIVE_HOST_WORDS;

/**
 * The content type of a file, by its extension, from this fixed list; any other file is
 * `application/octet-stream`. A `.bzx` is `application/zip` (ADR 0176 decision 6).
 */
export const DERIVATIVE_CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  ".bzx": "application/zip",
  ".json": "application/json",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".parquet": "application/vnd.apache.parquet",
  ".npy": "application/octet-stream",
  ".gz": "application/gzip",
});

/** The content type `DERIVATIVE_CONTENT_TYPES` gives a path. */
export function derivativeContentType(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "application/octet-stream";
  const extension = name.slice(dot).toLowerCase();
  return Object.hasOwn(DERIVATIVE_CONTENT_TYPES, extension)
    ? (DERIVATIVE_CONTENT_TYPES[extension] as string)
    : "application/octet-stream";
}

/** Whether a path is a derivative signal (ADR 0176): answered by the Worker only for one bounded range. */
export function isSignalPath(path: string): boolean {
  return path.toLowerCase().endsWith(".bzx");
}

const encodePath = (path: string): string => path.split("/").map(encodeURIComponent).join("/");

/** `/<dataset id>/`. */
export function derivativeHostDatasetPath(datasetId: string): string {
  return `/${encodeURIComponent(datasetId)}/`;
}

/** `/<dataset id>/<folder>/`. */
export function derivativeHostFolderPath(datasetId: string, folder: string): string {
  return `/${encodeURIComponent(datasetId)}/${encodeURIComponent(folder)}/`;
}

/** `/<dataset id>/<folder>/<path>`, each segment of the path encoded once. */
export function derivativeHostFilePath(datasetId: string, folder: string, path: string): string {
  return `${derivativeHostFolderPath(datasetId, folder)}${encodePath(path)}`;
}

/** `/k/<key>/`, or `/k/<key>/<path>`. */
export function derivativeHostKeyPath(key: string, path = ""): string {
  return `/${DERIVATIVE_HOST_KEY_SEGMENT}/${key}/${path === "" ? "" : encodePath(path)}`;
}

/** One dataset of the `/` answer. */
export interface DerivativeHostDataset {
  dataset_id: string;
  /** How many listed derivatives it has. */
  folders: number;
  /** Its listing, relative to the host. */
  href: string;
}

export interface DerivativeHostDatasetsAnswer {
  format: typeof DERIVATIVE_HOST_DATASETS_FORMAT;
  datasets: DerivativeHostDataset[];
}

export interface DerivativeHostProvenance {
  recipe: string;
  recipe_version: string;
  engine: string;
  image_digest: string;
  release: DerivativeRelease | null;
}

/** Checks the provenance shape of a folder answer. */
export function readDerivativeHostProvenance(value: unknown): DerivativeHostProvenance | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { recipe, recipe_version, engine, image_digest, release } =
    value as Partial<DerivativeHostProvenance>;
  if (
    typeof recipe !== "string" ||
    typeof recipe_version !== "string" ||
    typeof engine !== "string" ||
    typeof image_digest !== "string" ||
    !/^sha256:[0-9a-f]{64}$/.test(image_digest)
  ) {
    return null;
  }
  const parsedRelease = release === null ? null : readDerivativeRelease(release);
  if (release !== null && parsedRelease === null) return null;
  return { recipe, recipe_version, engine, image_digest, release: parsedRelease };
}

export function derivativeMadeBy(
  generated: DerivativeHostProvenance,
  text: (value: string) => string,
): string {
  const { recipe, recipe_version, engine, image_digest, release } = generated;
  const label = release === null ? "" : ` in ${text(release.provider)} ${text(release.release)}`;
  return `${text(recipe)} ${text(recipe_version)} (${text(engine)})${label}, image ${text(image_digest.slice(7, 19))}`;
}

/** One listed derivative and the facts its public description states. */
export interface DerivativeHostFolder {
  folder: string;
  recipe: string;
  recipe_version: string;
  /** The dataset version, as the row stores it (`v1.0.3`). */
  version: string;
  /** `zarr` or `bids`. */
  input: string;
  /** `serving` or `archive`. */
  profile: string;
  /** The derivative key (ADR 0123). */
  key: string;
  retention: RetentionClass;
  /** False for a `canary`, which is public and labeled beta. */
  reviewed: boolean;
  stored_at: string;
  superseded_at: string | null;
  /** Null for a whole derivative; the count of stores it lacks for a partial one. */
  unread_stores: number | null;
  object_count: number;
  bytes: number;
  /** The source dataset's license as the public `derivative.json` states it; null when it states none. */
  license: string | null;
  /** The attribution sentence of the public `derivative.json`; null when it states none. */
  attribution: string | null;
  /** As stated in public `derivative.json`. Older hosts may omit this field. */
  generated_by?: DerivativeHostProvenance | null;
  /** The folder's listing, relative to the host. */
  href: string;
}

export interface DerivativeHostDatasetAnswer {
  format: typeof DERIVATIVE_HOST_DATASET_FORMAT;
  dataset_id: string;
  folders: DerivativeHostFolder[];
}

/** A file of a folder, as its public `derivative.json` lists it. */
export interface DerivativeHostFile {
  path: string;
  size: number;
  sha256: string;
  /** The file, relative to the host. */
  href: string;
}

export interface DerivativeHostFolderAnswer {
  format: typeof DERIVATIVE_HOST_FOLDER_FORMAT;
  dataset_id: string;
  folder: DerivativeHostFolder;
  /** The folder's public `derivative.json`, relative to the host. */
  description: string;
  files: DerivativeHostFile[];
}
