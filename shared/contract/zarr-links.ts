/**
 * Links to a dataset's Zarr copy, and how a link or a BIDS path selects stores (ADR 0198
 * decision 4). A link only CHOOSES what to download: `parseZarrLink` accepts a fixed set of
 * hosts and never produces a URL to fetch, so the CLI cannot be pointed at an arbitrary host.
 *
 * The accepted spellings of one object (`<id>` a dataset id, `<rest>` a path inside its copy):
 *  - `s3://nemar/<id>/zarr/<rest>`
 *  - `https://nemar.s3.us-east-2.amazonaws.com/<id>/zarr/<rest>` and `nemar.s3.amazonaws.com`
 *  - `https://s3.us-east-2.amazonaws.com/nemar/<id>/zarr/<rest>` and `s3.amazonaws.com`
 *  - `https://zarr.nemar.org/<id>/zarr/<rest>`
 *
 * NEMAR's derivatives host and prefix are reserved here and refused until their download is built.
 */

import { DERIVATIVE_HOST } from "./derivative-host.js";
import { DATASET_ID_RE } from "./zarr-index.js";

export const ZARR_BUCKET = "nemar";
export const ZARR_PUBLIC_HOST = "zarr.nemar.org";
/** Hosts whose path starts at the dataset id (the bucket is in the host name). */
const VIRTUAL_HOSTED_HOSTS = new Set([
  `${ZARR_BUCKET}.s3.us-east-2.amazonaws.com`,
  `${ZARR_BUCKET}.s3.amazonaws.com`,
]);
/** Hosts whose path starts at the bucket name. */
const PATH_STYLE_HOSTS = new Set(["s3.us-east-2.amazonaws.com", "s3.amazonaws.com"]);
/** The reserved prefix of NEMAR's derivatives (ADR 0198 decision 9). */
export const DERIVATIVES_PREFIX = "nemar-derivatives";

export type ZarrLinkErrorKind =
  | "not-a-link"
  | "host"
  | "malformed"
  | "derivatives-not-built"
  | "two-datasets";

export class ZarrLinkError extends Error {
  constructor(
    message: string,
    readonly kind: ZarrLinkErrorKind,
  ) {
    super(message);
    this.name = "ZarrLinkError";
  }
}

export interface ParsedZarrLink {
  datasetId: string;
  /** The path below `<id>/zarr/`, without a trailing slash; empty for the whole copy. */
  prefix: string;
}

/** Whether a command-line argument is spelled like a link (so it is parsed, not taken as a
 *  dataset id or a BIDS path). */
export function looksLikeLink(arg: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(arg);
}

const shown = (url: string): string => (url.length > 120 ? `${url.slice(0, 117)}...` : url);

/** Segments safe to use as a path prefix: no empty, `.`, `..`, backslash or NUL. */
function safeSegments(path: string, link: string): string[] {
  const segments = path.split("/").filter((s) => s !== "");
  for (const s of segments) {
    if (s === "." || s === ".." || /[\\\0]/.test(s)) {
      throw new ZarrLinkError(`"${shown(link)}" has an unsafe path.`, "malformed");
    }
  }
  return segments;
}

/** Throws {@link ZarrLinkError} unless `url` is one of the accepted spellings. */
export function parseZarrLink(url: string): ParsedZarrLink {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ZarrLinkError(`"${shown(url)}" is not a link.`, "not-a-link");
  }
  const host = parsed.hostname.toLowerCase();
  const hostOk =
    (parsed.protocol === "s3:" && host === ZARR_BUCKET) ||
    (parsed.protocol === "https:" &&
      (VIRTUAL_HOSTED_HOSTS.has(host) ||
        PATH_STYLE_HOSTS.has(host) ||
        host === ZARR_PUBLIC_HOST ||
        host === DERIVATIVE_HOST));
  if (!hostOk) {
    throw new ZarrLinkError(
      `"${shown(url)}" is not a link to a NEMAR Zarr copy. Accepted: s3://${ZARR_BUCKET}/<id>/zarr/..., ${ZARR_BUCKET}.s3.us-east-2.amazonaws.com, s3.us-east-2.amazonaws.com/${ZARR_BUCKET}, and ${ZARR_PUBLIC_HOST}.`,
      "host",
    );
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "") {
    throw new ZarrLinkError(`"${shown(url)}" must not carry credentials or a port.`, "malformed");
  }
  let path: string;
  try {
    path = decodeURIComponent(parsed.pathname);
  } catch {
    throw new ZarrLinkError(`"${shown(url)}" has a malformed path.`, "malformed");
  }
  let segments = safeSegments(path, url);
  if (PATH_STYLE_HOSTS.has(host)) {
    if (segments[0] !== ZARR_BUCKET) {
      throw new ZarrLinkError(`"${shown(url)}" is not in the ${ZARR_BUCKET} bucket.`, "host");
    }
    segments = segments.slice(1);
  }
  if (host === DERIVATIVE_HOST || segments[1] === DERIVATIVES_PREFIX) {
    throw new ZarrLinkError(
      `"${shown(url)}" names NEMAR's derivatives, whose download is not built yet; link to the dataset's Zarr copy (<id>/zarr/...) instead.`,
      "derivatives-not-built",
    );
  }
  const [datasetId, zarr, ...rest] = segments;
  if (datasetId === undefined || !DATASET_ID_RE.test(datasetId) || zarr !== "zarr") {
    throw new ZarrLinkError(
      `"${shown(url)}" does not point into <dataset id>/zarr/ (like s3://${ZARR_BUCKET}/nm000104/zarr/sub-01).`,
      "malformed",
    );
  }
  return { datasetId, prefix: rest.join("/") };
}

/** Parse several links; they must all name one dataset. Returns that dataset and the prefixes. */
export function parseZarrLinks(urls: string[]): { datasetId: string; prefixes: string[] } {
  const parsed = urls.map(parseZarrLink);
  const first = parsed[0];
  if (!first) throw new ZarrLinkError("No link was given.", "not-a-link");
  const other = parsed.find((p) => p.datasetId !== first.datasetId);
  if (other) {
    throw new ZarrLinkError(
      `The links name two datasets (${first.datasetId} and ${other.datasetId}); download one dataset at a time.`,
      "two-datasets",
    );
  }
  return { datasetId: first.datasetId, prefixes: parsed.map((p) => p.prefix) };
}

/** A BIDS path typed after a dataset id, as a prefix: leading `./` and slashes, and trailing
 *  slashes, removed. Throws {@link ZarrLinkError} for an unsafe path. */
export function bidsPathPrefix(raw: string): string {
  const kept = raw
    .trim()
    .split("/")
    .filter((s) => s !== ".");
  return safeSegments(kept.join("/"), raw).join("/");
}

/**
 * Whether a prefix selects a recording: it equals, or is a folder above, the recording's BIDS
 * path or its store path; or it points inside the store (a chunk). The match is on whole path
 * segments, so `sub-01` never selects `sub-010`. The empty prefix selects everything.
 */
export function prefixSelects(prefix: string, item: { path: string; zarr?: string }): boolean {
  if (prefix === "") return true;
  const above = (whole: string): boolean => whole === prefix || whole.startsWith(`${prefix}/`);
  if (above(item.path)) return true;
  if (item.zarr === undefined) return false;
  return above(item.zarr) || prefix.startsWith(`${item.zarr}/`);
}
