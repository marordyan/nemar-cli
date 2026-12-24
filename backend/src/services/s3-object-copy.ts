/**
 * Server-side copies of one object inside the bucket, with what S3 says about the copy: what a promotion
 * (`promotion.ts`, ADR 0194) is made of. Every request is Amazon's own copy, no byte passes the Worker.
 *
 * What it relies on, from Amazon's documentation as read on 2026-12-21 (API reference for CopyObject,
 * UploadPartCopy, CreateMultipartUpload, CompleteMultipartUpload and HeadObject; "Checking object
 * integrity for data uploads"):
 *
 *  - a CopyObject that names `x-amz-checksum-algorithm` gives the copy that checksum, and it is "a direct
 *    checksum of the full object" however the source was uploaded;
 *  - the ETag of an object made by PutObject or CopyObject is the MD5 of its bytes under SSE-S3, and never
 *    for one made by a multipart upload;
 *  - CRC64NVME is a full-object checksum always, also of a multipart upload whose parts were copied, and
 *    S3 attaches it to an object uploaded with no checksum at all;
 *  - a copy may answer 200 and carry an error in the body, and may be cancelled when the caller goes away;
 *  - `x-amz-tagging-directive` defaults to COPY, which reads the source's tags. The Worker may not read
 *    tags, so every copy says REPLACE and names none. `x-amz-object-annotation-directive` is the same for
 *    annotations, and every copy says EXCLUDE;
 *  - `If-None-Match: *` and `If-Match` on CopyObject and CompleteMultipartUpload are about the object at the
 *    destination, and `If-Match` on DeleteObject about the one deleted: 412 when it is not so, 409
 *    ConditionalRequestConflict when another request was faster. They need no permission the Worker lacks;
 *  - HEAD returns the Object Lock mode and date to a caller with `s3:GetObjectRetention`, which this has.
 *
 * `.context/sts-policy-canary-runbook.md` has the owner's test of the same on Amazon.
 */

import { unescapeXml } from "../lib/escape.js";
import {
  type PresignedUrlOptions,
  UnaddressableKeyError,
  bucketOrigin,
  createS3Client,
  encodeKeyPath,
  fetchSignedNoStore,
} from "./s3.js";

/** S3 copies at most this much in one request (5 GiB). */
export const SINGLE_COPY_MAX_BYTES = 5 * 1024 ** 3;

/**
 * Parts of one copy at most. S3 takes 10,000; a tenth of that keeps the record of the parts done, one D1
 * row, well under what a restore of the backup can execute, and at 5 GiB a part still covers 5 TiB.
 */
const MAX_PARTS = 1000;

/** A copy moves up to 5 GiB inside S3 before it answers; anything else answers at once. */
const COPY_TIMEOUT_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 60_000;

/** Tries of a request S3 answered with a server error, or not at all, and the first pause between them. */
const MAX_TRIES = 3;
const RETRY_PAUSE_MS = 250;

/** Where the requests go, and who counts them. */
export interface S3Io {
  options: PresignedUrlOptions;
  /** Called before each request leaves, retries included. */
  onRequest: () => void;
  /**
   * Asked before each try of a request that changes the bucket. When it throws, that request is not made and the
   * error is the caller's: a call that lost its hold on a dataset must not go on writing (`migration-record.ts`).
   */
  beforeWrite?: () => Promise<void>;
  /** How a request that S3 answers with a server error is asked again; {@link MAX_TRIES} quick ones without it. */
  patience?: Patience;
}

/**
 * S3 says 503 SlowDown when a prefix gets more writes than it has grown to take, which many calls at once can do:
 * they have to wait, each for another time, or they come back together. A request without an answer is not asked
 * more often than without it, and a copy without one only once: it is waited for ten minutes, a call of the queue
 * lives for fifteen, and whoever has patience comes back to that copy in another call.
 */
export interface Patience {
  tries: number;
  pauseMs: (attempt: number) => number;
  onRetry: () => void;
}

/**
 * S3 refused a request or answered it with an error. `source` when the object to copy is gone or is not the
 * one that was listed; `upload` when S3 no longer knows the multipart upload; `failed` for anything else.
 * The message names S3's code and never a key: it is printed where anyone may read it.
 */
export class S3CopyError extends Error {
  constructor(
    readonly kind: "source" | "upload" | "failed",
    message: string,
  ) {
    super(message);
    this.name = "S3CopyError";
  }
}

interface SendInit {
  method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE";
  key?: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: string;
  copy?: boolean;
}

async function send(
  io: S3Io,
  what: string,
  init: SendInit,
): Promise<{ response: Response; text: string }> {
  const query = init.query ? `?${new URLSearchParams(init.query).toString()}` : "";
  const path = `/${init.key === undefined ? "" : encodeKeyPath(init.key)}`;
  const url = `${bucketOrigin(io.options)}${path}${query}`;
  // Asked again of the whole address, as the signer and `fetch` will read it.
  if (
    new URL(url).pathname !==
    `${new URL(bucketOrigin(io.options)).pathname.replace(/\/$/, "")}${path}`
  ) {
    throw new UnaddressableKeyError();
  }
  const aws = createS3Client(io.options);
  for (let attempt = 1; ; attempt++) {
    if (init.method !== "GET" && init.method !== "HEAD") await io.beforeWrite?.();
    let problem: string;
    let tries = MAX_TRIES;
    try {
      const signed = await aws.sign(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
      });
      const signal = AbortSignal.timeout(init.copy ? COPY_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
      io.onRequest();
      const response =
        init.method === "GET" || init.method === "HEAD"
          ? await fetchSignedNoStore(signed, signal)
          : await fetch(signed, { signal });
      const text = await response.text();
      if (response.status < 500) return { response, text };
      problem = `HTTP ${response.status}${codeOf(text)}`;
      tries = io.patience?.tries ?? MAX_TRIES;
    } catch (err) {
      problem = `no answer (${err instanceof Error ? err.name : "error"})`;
      if (init.copy && io.patience) tries = 1;
    }
    if (attempt >= tries) throw new S3CopyError("failed", `${what}: ${problem}`);
    await pauseBeforeRetry(io, attempt);
  }
}

/** Wait before asking S3 again, after the `attempt`th try. */
export async function pauseBeforeRetry(io: S3Io, attempt: number): Promise<void> {
  io.patience?.onRetry();
  const ms = io.patience?.pauseMs(attempt) ?? RETRY_PAUSE_MS * 2 ** (attempt - 1);
  await new Promise((resolve) => setTimeout(resolve, ms));
}

const tag = (xml: string, name: string): string | null => {
  const found = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];
  return found === undefined ? null : unescapeXml(found);
};

/** S3's error code, for a message; its text is left out, because S3 names the key in it. */
const codeOf = (xml: string): string => {
  const code = xml.includes("<Error>") ? tag(xml, "Code") : null;
  return code && /^[A-Za-z]+$/.test(code) ? ` ${code}` : "";
};

/** The result element of an answer, or the {@link S3CopyError} it amounts to, a 200 with an error included. */
function resultOf(what: string, element: string, response: Response, text: string): string {
  if (response.ok && text.includes(`<${element}`) && !text.includes("<Error>")) return text;
  const code = codeOf(text).trim();
  const message = `${what}: HTTP ${response.status}${code ? ` ${code}` : ""}`;
  if (code === "NoSuchUpload") throw new S3CopyError("upload", message);
  if (response.status === 412 || code === "NoSuchKey" || code === "ConditionalRequestConflict") {
    throw new S3CopyError("source", message);
  }
  throw new S3CopyError("failed", message);
}

/** The version an answer is about, or null on a bucket without versions. */
const versionOf = (response: Response): string | null => {
  const id = response.headers.get("x-amz-version-id");
  return id === "null" ? null : id;
};

export interface ListedObject {
  key: string;
  size: number;
  etag: string;
  /** Milliseconds; S3 states whole seconds. */
  lastModified: number;
}

/**
 * One page of the objects under `prefix` whose keys sort after `after`, in key order. An answer that is not
 * a listing, or an entry without a key, size, ETag or date, throws: a read error is never an empty listing.
 */
export async function listObjectsAfter(
  io: S3Io,
  prefix: string,
  after: string | null,
  maxKeys = 1000,
): Promise<{ objects: ListedObject[]; more: boolean }> {
  const { response, text } = await send(io, "listing objects", {
    method: "GET",
    query: {
      "list-type": "2",
      "encoding-type": "url",
      "max-keys": String(maxKeys),
      prefix,
      ...(after === null ? {} : { "start-after": after }),
    },
  });
  if (!response.ok || !text.includes("<ListBucketResult")) {
    throw new S3CopyError("failed", `listing objects: HTTP ${response.status}${codeOf(text)}`);
  }
  const objects = [...text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map((match) => {
    const entry = match[1] as string;
    const key = tag(entry, "Key");
    const size = Number(tag(entry, "Size") ?? Number.NaN);
    const etag = tag(entry, "ETag");
    const lastModified = Date.parse(tag(entry, "LastModified") ?? "");
    if (
      key === null ||
      etag === null ||
      !Number.isSafeInteger(size) ||
      Number.isNaN(lastModified)
    ) {
      throw new S3CopyError("failed", "listing objects: an entry could not be read");
    }
    // S3 writes a space as `+` in a url-encoded listing.
    return { key: decodeURIComponent(key.replace(/\+/g, " ")), size, etag, lastModified };
  });
  const more = /<IsTruncated>\s*true\s*<\/IsTruncated>/.test(text);
  if (more && objects.length === 0) {
    throw new S3CopyError(
      "failed",
      "listing objects: a page with nothing on it says there is more",
    );
  }
  return { objects, more };
}

/** Pages of {@link listTopFolders}, 1,000 folders each: more than there can be datasets. */
const TOP_FOLDER_PAGES = 1000;

/**
 * Every folder at the top of the bucket that holds a current object, with its `/`. S3 folds the keys of a folder
 * into one entry, so this costs a request for each 1,000 folders, whatever is in them. An answer that is not a
 * complete listing, and a list that does not come to its end, throws: it is never taken for "nothing there".
 */
export async function listTopFolders(io: S3Io): Promise<Set<string>> {
  const what = "listing the bucket's folders";
  const folders = new Set<string>();
  let token: string | null = null;
  for (let page = 0; page < TOP_FOLDER_PAGES; page++) {
    const { response, text } = await send(io, what, {
      method: "GET",
      query: {
        "list-type": "2",
        "encoding-type": "url",
        "max-keys": "1000",
        prefix: "",
        delimiter: "/",
        ...(token === null ? {} : { "continuation-token": token }),
      },
    });
    const truncated = /<IsTruncated>\s*(true|false)\s*<\/IsTruncated>/.exec(text)?.[1];
    if (!response.ok || truncated === undefined || !text.includes("</ListBucketResult>")) {
      throw new S3CopyError("failed", `${what}: HTTP ${response.status}${codeOf(text)}`);
    }
    for (const [, entry] of text.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g)) {
      const folder = tag(entry as string, "Prefix");
      if (folder === null) throw new S3CopyError("failed", `${what}: an entry could not be read`);
      folders.add(decodeURIComponent(folder.replace(/\+/g, " ")));
    }
    if (truncated === "false") return folders;
    const next = tag(text, "NextContinuationToken");
    if (next === null || next === token) {
      throw new S3CopyError("failed", `${what}: there is more, and the answer does not say where`);
    }
    token = next;
  }
  throw new S3CopyError("failed", `${what}: it did not end`);
}

/** What a HEAD in checksum mode says of an object. */
export interface ObjectFacts {
  size: number;
  etag: string;
  lastModified: number;
  versionId: string | null;
  /** Checksums of the whole object, base64 as S3 states them; a composite one is not among them. */
  sha256: string | null;
  crc64nvme: string | null;
  lockMode: string | null;
  lockUntil: string | null;
  /** What a multipart copy has to carry over by hand. */
  describing: Record<string, string>;
}

const DESCRIBING_HEADERS = [
  "content-type",
  "cache-control",
  "content-disposition",
  "content-encoding",
  "content-language",
  "expires",
];

/** The object at `key`, or null when S3 says there is none. */
export async function headObject(io: S3Io, key: string): Promise<ObjectFacts | null> {
  const { response } = await send(io, "reading an object's facts", {
    method: "HEAD",
    key,
    headers: { "x-amz-checksum-mode": "ENABLED" },
  });
  if (response.status === 404) return null;
  const h = response.headers;
  const size = Number(h.get("content-length") ?? Number.NaN);
  const etag = h.get("etag");
  const lastModified = Date.parse(h.get("last-modified") ?? "");
  if (!response.ok || etag === null || !Number.isSafeInteger(size) || Number.isNaN(lastModified)) {
    throw new S3CopyError("failed", `reading an object's facts: HTTP ${response.status}`);
  }
  const composite = h.get("x-amz-checksum-type") === "COMPOSITE";
  const whole = (value: string | null) => (composite || value?.includes("-") ? null : value);
  const describing: Record<string, string> = {};
  for (const [name, value] of h) {
    if (DESCRIBING_HEADERS.includes(name) || name.startsWith("x-amz-meta-")) {
      describing[name] = value;
    }
  }
  return {
    size,
    etag,
    lastModified,
    versionId: versionOf(response),
    sha256: whole(h.get("x-amz-checksum-sha256")),
    crc64nvme: whole(h.get("x-amz-checksum-crc64nvme")),
    lockMode: h.get("x-amz-object-lock-mode"),
    lockUntil: h.get("x-amz-object-lock-retain-until-date"),
    describing,
  };
}

/** The body of a small object, or null when S3 says there is none. */
export async function readSmallObject(io: S3Io, key: string): Promise<string | null> {
  const { response, text } = await send(io, "reading an object", { method: "GET", key });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new S3CopyError("failed", `reading an object: HTTP ${response.status}${codeOf(text)}`);
  }
  return text;
}

const copySource = (io: S3Io, source: Pick<ListedObject, "key" | "etag">) => ({
  "x-amz-copy-source": `${io.options.bucket}/${encodeKeyPath(source.key)}`,
  "x-amz-copy-source-if-match": source.etag,
});

/**
 * What has to be at the destination for a write to go through, or it fails as a `source` that changed: the
 * object with this ETag, or no object (null). Undefined asks for nothing.
 */
export type Replaces = string | null | undefined;

const replacing = (what: Replaces): Record<string, string> =>
  what === undefined ? {} : what === null ? { "if-none-match": "*" } : { "if-match": what };

/**
 * Copy an object of at most {@link SINGLE_COPY_MAX_BYTES} in one request, if it is still the one listed.
 * Returns the version it made, null on a bucket without versions.
 */
export async function copyObject(
  io: S3Io,
  source: Pick<ListedObject, "key" | "etag">,
  destination: string,
  algorithm: "SHA256" | "CRC64NVME",
  replaces?: Replaces,
): Promise<string | null> {
  const what = "copying an object";
  const { response, text } = await send(io, what, {
    method: "PUT",
    key: destination,
    copy: true,
    headers: {
      ...copySource(io, source),
      ...replacing(replaces),
      "x-amz-checksum-algorithm": algorithm,
      "x-amz-metadata-directive": "COPY",
      "x-amz-tagging-directive": "REPLACE",
      "x-amz-object-annotation-directive": "EXCLUDE",
    },
  });
  resultOf(what, "CopyObjectResult", response, text);
  return versionOf(response);
}

/** The size of each part but the last: `preferred`, or more when that would need too many parts. */
export function partSizeFor(size: number, preferred: number): number {
  return Math.max(preferred, Math.ceil(size / MAX_PARTS));
}

/** Begin a multipart copy whose object will carry a full-object CRC64NVME and the source's headers. */
export async function createMultipartCopy(
  io: S3Io,
  destination: string,
  describing: Record<string, string>,
): Promise<string> {
  const what = "beginning a multipart copy";
  const { response, text } = await send(io, what, {
    method: "POST",
    key: destination,
    query: { uploads: "" },
    headers: {
      ...describing,
      "x-amz-checksum-algorithm": "CRC64NVME",
      "x-amz-checksum-type": "FULL_OBJECT",
    },
  });
  const id = tag(resultOf(what, "InitiateMultipartUploadResult", response, text), "UploadId");
  if (!id) throw new S3CopyError("failed", `${what}: no upload id`);
  return id;
}

/** A part S3 has: what the completion has to name. */
export interface CopiedPart {
  etag: string;
  crc64nvme: string | null;
}

/** Copy bytes `first` to `last` (inclusive) of the source, if it is still the one listed, as one part. */
export async function copyPart(
  io: S3Io,
  source: Pick<ListedObject, "key" | "etag">,
  destination: string,
  uploadId: string,
  part: { number: number; first: number; last: number },
): Promise<CopiedPart> {
  const what = "copying a part";
  const { response, text } = await send(io, what, {
    method: "PUT",
    key: destination,
    copy: true,
    query: { partNumber: String(part.number), uploadId },
    headers: {
      ...copySource(io, source),
      "x-amz-copy-source-range": `bytes=${part.first}-${part.last}`,
    },
  });
  const result = resultOf(what, "CopyPartResult", response, text);
  const etag = tag(result, "ETag");
  if (!etag) throw new S3CopyError("failed", `${what}: no ETag`);
  return { etag, crc64nvme: tag(result, "ChecksumCRC64NVME") };
}

/**
 * Assemble the parts, numbered from 1. S3 refuses it when the object would not be `size` bytes. Returns the
 * version it made, as {@link copyObject} does.
 */
export async function completeMultipartCopy(
  io: S3Io,
  destination: string,
  uploadId: string,
  parts: readonly CopiedPart[],
  size: number,
  replaces?: Replaces,
): Promise<string | null> {
  const what = "completing a multipart copy";
  const listed = parts
    .map(
      ({ etag, crc64nvme }, i) =>
        `<Part>${crc64nvme === null ? "" : `<ChecksumCRC64NVME>${crc64nvme}</ChecksumCRC64NVME>`}<ETag>${etag}</ETag><PartNumber>${i + 1}</PartNumber></Part>`,
    )
    .join("");
  const { response, text } = await send(io, what, {
    method: "POST",
    key: destination,
    copy: true,
    query: { uploadId },
    headers: {
      "Content-Type": "application/xml",
      ...replacing(replaces),
      "x-amz-checksum-type": "FULL_OBJECT",
      "x-amz-mp-object-size": String(size),
    },
    body: `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${listed}</CompleteMultipartUpload>`,
  });
  resultOf(what, "CompleteMultipartUploadResult", response, text);
  return versionOf(response);
}

/**
 * Take the object with this ETag out of sight, and leave alone what somebody else has put in its place. On
 * this versioned bucket that adds a delete marker and removes no version. False when no object with this
 * ETag was there.
 */
export async function hideObject(io: S3Io, key: string, etag: string): Promise<boolean> {
  const { response, text } = await send(io, "deleting a copy", {
    method: "DELETE",
    key,
    headers: { "if-match": etag },
  });
  if (!response.ok && response.status !== 404 && response.status !== 412) {
    throw new S3CopyError("failed", `deleting a copy: HTTP ${response.status}${codeOf(text)}`);
  }
  return response.ok;
}
