/**
 * What a dataset's remote holds, as one listing: every object under the dataset's own prefix with
 * its size, or the statement that the listing could not be read in full (#1934).
 *
 * git-annex's presence check is one HEAD per key and accepts any 200, so an object shorter or
 * longer than its key declares passes `git annex copy` and a fast `git annex fsck` of the remote
 * alike.
 * The upload and the push therefore compare each annexed key with this listing through the one
 * size rule, `isKeyPresentAtDeclaredSize` (`shared/annex-key.ts`), before they say the data is at
 * the remote.
 *
 * A listing has two answers and no third. `listed` is the WHOLE prefix; `unavailable` carries the
 * reason in words. Nothing here throws, and a listing that was refused, cut short or malformed is
 * never returned as a shorter map: an infrastructure error read as "the object is not there" would
 * be a verdict nobody measured (S3 answers 403 for a prefix the caller may not list, which says
 * nothing about what is under it).
 *
 * No message built here holds a credential or a signed header: reasons name the HTTP status, S3's
 * error code and the page.
 */

import { AwsClient } from "aws4fetch";
import { annexKeyDeclaredSize, isKeyPresentAtDeclaredSize } from "../../../shared/annex-key.js";
import {
  type S3Credentials,
  bucketBaseUrl,
  loopbackTestEndpoint,
  signedGet,
  xmlText,
} from "../git-annex/s3-remote.js";
import { isExpiredCredentialError } from "./s3-copy-session.js";

export type RemoteInventory =
  | {
      status: "listed";
      /** Object name under the prefix (the bare annex key, or a chunk's name) -> bytes. */
      sizes: Map<string, number>;
      /** Pages read. */
      pages: number;
    }
  | {
      status: "unavailable";
      reason: string;
      /** The remote refused the credentials as expired: renewing them may give an answer. */
      expired?: boolean;
    };

/**
 * How an opened remote lists its content, with the credentials current at the time of asking (a
 * lease can be renewed between the copy and the listing). A remote that needs none ignores them.
 */
export type ListInventory = (
  credentials: S3Credentials | undefined,
  /** Told after each page that was read, with its number, so a long listing is not silent. */
  onPage?: (page: number) => void,
) => Promise<RemoteInventory>;

/** Keys asked for per page: S3's maximum. */
const PAGE_MAX_KEYS = 1000;
/** Pages after which the listing is given up: five million objects under one dataset. */
export const INVENTORY_MAX_PAGES = 5000;
/** A page of 1,000 keys of the longest names S3 allows, url-encoded, stays under this. */
const PAGE_MAX_BYTES = 8 * 1024 * 1024;
const PAGE_TIMEOUT_MS = 30_000;
/** Tries per page, the first included. */
const PAGE_TRIES = 3;
/** The wait before the second and the third try of a page. */
const RETRY_WAITS_MS = [500, 2000];

const unavailable = (reason: string, expired = false): RemoteInventory => ({
  status: "unavailable",
  reason,
  ...(expired ? { expired: true } : {}),
});

/** `a/b` and `a/b/` are the same prefix; the listing always sends the second. */
function withSlash(prefix: string): string {
  return `${prefix.replace(/\/+$/, "")}/`;
}

/**
 * A key as `encoding-type=url` returns it, back to its characters. S3 documents this encoding as
 * percent-encoding in which a space may be written `+` (the AWS SDKs decode `+` first); that `+`
 * rule is taken from the documentation and has NOT been measured against Amazon S3 here. A literal
 * `+` arrives as `%2B` either way. Null when the text is not valid percent-encoding.
 */
function decodeListedKey(encoded: string): string | null {
  try {
    return decodeURIComponent(encoded.replace(/\+/g, " "));
  } catch {
    return null;
  }
}

type Page = { entries: Array<[string, number]>; next: string | null } | { error: string };

/** One ListObjectsV2 answer: its objects and the token of the next page, or why it is unusable. */
function parsePage(body: string): Page {
  if (!body.includes("<ListBucketResult")) return { error: "the answer is not a bucket listing" };
  // Both are required, not optional: the closing tag is what says the body arrived whole, and
  // the count is what the entries read below are held against. S3 sends both on every page.
  if (!/<\/ListBucketResult>\s*$/.test(body)) {
    return { error: "the answer does not end as a bucket listing does" };
  }
  const truncated = /<IsTruncated>(true|false)<\/IsTruncated>/.exec(body)?.[1];
  if (truncated === undefined) return { error: "the answer does not say whether it is complete" };
  const encoded = /<EncodingType>url<\/EncodingType>/.test(body);
  const entries: Array<[string, number]> = [];
  for (const match of body.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const item = match[1] as string;
    const rawKey = /<Key>([\s\S]*?)<\/Key>/.exec(item)?.[1];
    const rawSize = /<Size>([^<]*)<\/Size>/.exec(item)?.[1];
    if (rawKey === undefined || rawSize === undefined) {
      return { error: "an entry has no key or no size" };
    }
    const key = encoded ? decodeListedKey(xmlText(rawKey)) : xmlText(rawKey);
    if (key === null) return { error: "an entry's key could not be decoded" };
    if (!/^\d+$/.test(rawSize)) return { error: "an entry's size is not a number" };
    const size = Number(rawSize);
    if (!Number.isSafeInteger(size)) return { error: "an entry's size is not a number" };
    entries.push([key, size]);
  }
  const keyCount = /<KeyCount>(\d+)<\/KeyCount>/.exec(body)?.[1];
  if (keyCount === undefined) return { error: "the answer does not say how many entries it holds" };
  if (Number(keyCount) !== entries.length) {
    return {
      error: `the answer says it holds ${keyCount} entries and ${entries.length} could be read`,
    };
  }
  if (truncated === "false") return { entries, next: null };
  const token = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(body)?.[1];
  if (token === undefined || token === "") {
    return { error: "the answer is cut short and names no next page" };
  }
  return { entries, next: xmlText(token) };
}

/**
 * Every object under `prefix` in `bucket`, by ListObjectsV2 (`prefix` always sent, `max-keys=1000`,
 * `encoding-type=url` because a key can hold characters XML cannot), following
 * `NextContinuationToken` to the end.
 *
 * `unavailable` when: there are no credentials; a
 * page has no usable answer; a page is not a listing, is cut short without a next token, repeats a
 * token, has no count or closing tag, disagrees with its own count, or names a key outside the
 * prefix or a key already listed;
 * or there are more than {@link INVENTORY_MAX_PAGES} pages.
 *
 * A page is tried up to three times, with a bounded wait, only when the failure can pass: no
 * answer, a network failure, HTTP 429 or 5xx. A redirect, 403 and every other 4xx say the same
 * thing however often they are asked, so they are answered at once; an expired credential is
 * answered at once with `expired`, for the caller to renew its lease and ask again.
 *
 * The credentials are the caller's argument and nothing else: never the environment's AWS keys, a
 * profile or instance metadata. The endpoint is Amazon's for the bucket and region, except for a
 * test's stand-in, named by `testEndpoint` or by `NEMAR_TEST_S3_ENDPOINT` read through
 * `loopbackTestEndpoint`, as `readBucketAnnexUuid` reads it: a value whose host is not loopback is
 * ignored, so the signed request goes to Amazon or to this machine. A redirect is never followed.
 */
export async function listS3Inventory(args: {
  bucket: string;
  region: string;
  /** The prefix to list, with or without its trailing slash. */
  prefix: string;
  credentials: S3Credentials | undefined;
  testEndpoint?: string;
  /** Per request; a test shortens it. */
  timeoutMs?: number;
  /** The waits between tries; a test shortens them. */
  retryWaitsMs?: readonly number[];
  maxPages?: number;
  /** The most bytes one page may hold; a test lowers it. */
  maxPageBytes?: number;
  onPage?: (page: number) => void;
}): Promise<RemoteInventory> {
  const prefix = withSlash(args.prefix);
  if (prefix === "/") return unavailable("the listing has no prefix to ask for");
  const credentials = args.credentials;
  if (!credentials?.accessKeyId || !credentials.secretAccessKey) {
    return unavailable("there are no upload credentials to list the remote with");
  }
  const testEndpoint = args.testEndpoint ?? loopbackTestEndpoint();
  const bucketUrl = bucketBaseUrl({ bucket: args.bucket, region: args.region, testEndpoint });
  const client = new AwsClient({
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    ...(credentials.sessionToken ? { sessionToken: credentials.sessionToken } : {}),
    region: args.region,
    service: "s3",
  });
  const timeoutMs = args.timeoutMs ?? PAGE_TIMEOUT_MS;
  const waits = args.retryWaitsMs ?? RETRY_WAITS_MS;
  const maxPages = args.maxPages ?? INVENTORY_MAX_PAGES;

  const sizes = new Map<string, number>();
  const seenTokens = new Set<string>();
  let token: string | null = null;
  for (let page = 1; ; page++) {
    if (page > maxPages) {
      return unavailable(`the listing has more than ${maxPages} pages`);
    }
    const query = new URLSearchParams({
      "list-type": "2",
      prefix,
      "max-keys": String(PAGE_MAX_KEYS),
      "encoding-type": "url",
    });
    if (token !== null) query.set("continuation-token", token);
    const url = `${bucketUrl}/?${query.toString()}`;

    let body: string | null = null;
    for (let attempt = 1; body === null; attempt++) {
      const got = await signedGet(client, url, args.maxPageBytes ?? PAGE_MAX_BYTES, timeoutMs);
      if (!("error" in got)) {
        if (got.status !== 200) return unavailable(`page ${page}: HTTP ${got.status}`);
        body = got.body;
        break;
      }
      if (isExpiredCredentialError(got.error)) {
        return unavailable(`page ${page}: ${got.error}`, true);
      }
      const passing = got.status === undefined || got.status === 429 || got.status >= 500;
      if (!passing) return unavailable(`page ${page}: ${got.error}`);
      if (attempt >= PAGE_TRIES) {
        return unavailable(`page ${page}: ${got.error}, after ${attempt} tries`);
      }
      const wait = waits[Math.min(attempt - 1, waits.length - 1)] ?? 0;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }

    const parsed = parsePage(body);
    if ("error" in parsed) return unavailable(`page ${page}: ${parsed.error}`);
    for (const [key, size] of parsed.entries) {
      if (!key.startsWith(prefix)) {
        return unavailable(`page ${page}: an entry is outside the prefix that was asked for`);
      }
      const name = key.slice(prefix.length);
      if (sizes.has(name)) return unavailable(`page ${page}: a key is listed twice`);
      sizes.set(name, size);
    }
    args.onPage?.(page);
    if (parsed.next === null) return { status: "listed", sizes, pages: page };
    if (seenTokens.has(parsed.next)) {
      return unavailable(`page ${page}: the next-page token repeats`);
    }
    seenTokens.add(parsed.next);
    token = parsed.next;
  }
}

/** The {@link ListInventory} of an S3 remote: the fixed destination, the credentials of each call. */
export function s3Inventory(target: {
  bucket: string;
  region: string;
  prefix: string;
  testEndpoint?: string;
}): ListInventory {
  return (credentials, onPage) => listS3Inventory({ ...target, credentials, onPage });
}

/** One annexed file whose object is at the remote at another size than its key declares. */
export interface WrongSizeFile {
  path: string;
  key: string;
  declared: number;
  found: number;
}

/** What comparing the annexed keys with a complete listing found. */
export interface SizeCheck {
  /** Files whose key declares a size and whose object (or complete chunk set) has it. */
  checked: number;
  /**
   * Files whose object is listed and whose key gives the size rule no size to compare (a key
   * with no size field, or one the rule does not read a size from): present, size not checked.
   */
  unsized: number;
  /** Files whose object is listed at another size, shorter or longer. */
  wrongSize: WrongSizeFile[];
  /** Files with no object (and no complete chunk set) in the listing, sized or not. */
  notAtRemote: Array<{ path: string; key: string }>;
}

/**
 * Every annexed file (`path -> key`) against a COMPLETE listing, by the one size rule. Absence and
 * a wrong size are separate verdicts; a listed key the size rule reads no size from cannot be
 * checked and counts as `unsized`. Objects in the listing that are no annexed key of this tree (the
 * `annex-uuid` marker, other versions' keys) are not looked at. Pure.
 */
export function checkSizes(
  keys: ReadonlyMap<string, string>,
  sizes: Map<string, number>,
): SizeCheck {
  const result: SizeCheck = { checked: 0, unsized: 0, wrongSize: [], notAtRemote: [] };
  for (const [path, key] of [...keys].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const declared = annexKeyDeclaredSize(key);
    if (isKeyPresentAtDeclaredSize(key, sizes)) {
      if (declared === null) result.unsized += 1;
      else result.checked += 1;
      continue;
    }
    const found = sizes.get(key);
    if (found === undefined || declared === null) result.notAtRemote.push({ path, key });
    else result.wrongSize.push({ path, key, declared, found });
  }
  return result;
}
