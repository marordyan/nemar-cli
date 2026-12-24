import {
  annexChunkObjectPrefix,
  annexKeyFieldSize,
  findCompleteChunkSet,
  parseChunkKey,
} from "../../../shared/annex-key.js";
import {
  type StorageRoot,
  objectsPrefix,
  storageRootDatasetId,
} from "../../../shared/storage-location.js";
import type { AnnexUnavailableCode } from "../middleware/server-errors.js";
import type { ManifestFile } from "./manifest.js";
import { type PresignedUrlOptions, fetchS3Object, listObjectSizesBounded } from "./s3.js";

export const MAX_SERVABLE_CHUNKS = 512;
export const CHUNK_GET_BUDGET_HEADER = "x-nemar-chunk-get-budget";
export const CHUNK_GETS_USED_HEADER = "x-nemar-chunk-gets-used";

export type AnnexDelivery =
  | { kind: "plain" }
  | { kind: "missing" }
  | {
      kind: "unavailable";
      status: 502 | 503;
      reason: string;
      code: AnnexUnavailableCode;
      /** Log-only facts about a refused plain HEAD (`headRefusalDetail`, #2656); never in a response. */
      detail?: string;
    }
  | {
      kind: "streamed";
      body: ReadableStream<Uint8Array>;
      status: 200 | 206 | 416;
      contentLength: number;
      chunkGetRequests: number;
      contentRange?: string;
    };

interface ByteRange {
  start: number;
  end: number;
}

interface ChunkSpan {
  key: string;
  range: string | null;
  expectedBytes: number;
  contentRange: string | null;
}

type ParsedRange =
  | { kind: "full" }
  | { kind: "range"; range: ByteRange }
  | { kind: "unsatisfiable" };

/**
 * Resolve an annex object only after the caller has passed dataset visibility,
 * published-version and manifest-path checks. A correctly sized plain object
 * keeps the existing redirect behavior. Only a definitive HEAD 404 permits a
 * bounded chunk listing; wrong-sized objects and uncertain S3 answers fail
 * closed instead of being hidden by a second representation.
 */
export async function resolveAnnexDelivery(args: {
  options: PresignedUrlOptions;
  root: StorageRoot;
  file: ManifestFile;
  rangeHeader: string | null;
  ifRange: string | null;
  etag: string;
  lastModified: string;
  /** Optional cap shared across several file requests made by one caller. */
  maxChunkGetRequests?: number;
}): Promise<AnnexDelivery> {
  const { options, root, file } = args;
  const datasetId = storageRootDatasetId(root);
  const objectPrefix = objectsPrefix(root);
  const plainKey = `${objectPrefix}${file.key}`;
  const keySize = annexKeyFieldSize(file.key);
  if (keySize === null || keySize !== file.size) {
    return {
      kind: "unavailable",
      status: 502,
      reason: "manifest size does not match annex key",
      code: "annex-mismatch",
    };
  }

  let plain: Response;
  try {
    plain = await fetchS3Object(options, plainKey, { method: "HEAD" });
  } catch (error) {
    return {
      kind: "unavailable",
      status: 503,
      reason: errorMessage(error),
      code: "annex-fetch-error",
    };
  }
  if (plain.status === 404) {
    await plain.body?.cancel().catch(() => {});
  } else if (plain.status !== 200) {
    await plain.body?.cancel().catch(() => {});
    return {
      kind: "unavailable",
      status: 503,
      reason: `plain object HEAD returned HTTP ${plain.status}`,
      code: plain.status === 403 ? "annex-head-403" : "annex-head-status",
      detail: await headRefusalDetail(options, plainKey, plain),
    };
  } else {
    const size = parseContentLength(plain.headers.get("Content-Length"));
    if (size !== file.size) {
      return {
        kind: "unavailable",
        status: 502,
        reason: `plain object size ${size ?? "unknown"} does not match manifest size ${file.size}`,
        code: "annex-mismatch",
      };
    }

    const honorsRange = shouldHonorRange(args.ifRange, args.etag, args.lastModified);
    const range = honorsRange
      ? parseByteRange(args.rangeHeader, file.size)
      : { kind: "full" as const };
    if (range.kind === "unsatisfiable") {
      return {
        kind: "streamed",
        body: emptyBody(),
        status: 416,
        contentLength: 0,
        chunkGetRequests: 0,
        contentRange: `bytes */${file.size}`,
      };
    }
    if (!args.rangeHeader || range.kind === "range") return { kind: "plain" };

    // S3 GET accepts Range but does not implement our If-Range and unsupported
    // multi-range policy. Ignore those Range forms here and return a complete
    // body through this route, so the redirected client cannot receive a
    // partial S3 response when the contract requires a full response.
    let full: Response;
    try {
      full = await fetchS3Object(options, plainKey, { method: "GET" });
    } catch (error) {
      return {
        kind: "unavailable",
        status: 503,
        reason: errorMessage(error),
        code: "annex-fetch-error",
      };
    }
    if (full.status !== 200) {
      await full.body?.cancel().catch(() => {});
      return {
        kind: "unavailable",
        status: full.status === 404 ? 502 : 503,
        reason: `plain object GET returned HTTP ${full.status}`,
        code: "annex-get-status",
      };
    }
    const getSize = parseContentLength(full.headers.get("Content-Length"));
    if (getSize !== null && getSize !== file.size) {
      await full.body?.cancel().catch(() => {});
      return {
        kind: "unavailable",
        status: 502,
        reason: `plain object GET size ${getSize} does not match manifest size ${file.size}`,
        code: "annex-mismatch",
      };
    }
    if (!full.body) {
      return {
        kind: "unavailable",
        status: 503,
        reason: "plain object GET returned no body",
        code: "annex-fetch-error",
      };
    }
    return {
      kind: "streamed",
      body: exactSizeBody(full.body, file.size, `dataset=${datasetId} key=${file.key}`),
      status: 200,
      contentLength: file.size,
      chunkGetRequests: 0,
    };
  }

  const relativePrefix = annexChunkObjectPrefix(file.key);
  if (!relativePrefix) {
    return {
      kind: "unavailable",
      status: 502,
      reason: "annex key has no usable chunk prefix",
      code: "annex-chunks",
    };
  }

  let listing: Awaited<ReturnType<typeof listObjectSizesBounded>>;
  try {
    listing = await listObjectSizesBounded(options, `${objectPrefix}${relativePrefix}`);
  } catch (error) {
    return {
      kind: "unavailable",
      status: 503,
      reason: errorMessage(error),
      code: "annex-fetch-error",
    };
  }
  if (!listing.complete) {
    return {
      kind: "unavailable",
      status: 503,
      reason: "chunk listing exceeded its bounded page or object limit",
      code: "annex-chunks",
    };
  }

  const relativeSizes = new Map<string, number>();
  for (const [key, size] of listing.sizes) {
    if (!key.startsWith(objectPrefix)) continue;
    const name = key.slice(objectPrefix.length);
    const parsed = parseChunkKey(name);
    if (parsed?.baseKey === file.key) relativeSizes.set(name, size);
  }
  if (relativeSizes.size === 0) return { kind: "missing" };

  const chunkSet = findCompleteChunkSet(file.key, relativeSizes, MAX_SERVABLE_CHUNKS);
  if (!chunkSet || chunkSet.totalSize !== file.size) {
    return {
      kind: "unavailable",
      status: 502,
      reason: "chunk set is incomplete or exceeds the serving limit",
      code: "annex-chunks",
    };
  }

  const range = shouldHonorRange(args.ifRange, args.etag, args.lastModified)
    ? parseByteRange(args.rangeHeader, file.size)
    : { kind: "full" as const };
  if (range.kind === "unsatisfiable") {
    return {
      kind: "streamed",
      body: emptyBody(),
      status: 416,
      contentLength: 0,
      chunkGetRequests: 0,
      contentRange: `bytes */${file.size}`,
    };
  }

  const selectedRange = range.kind === "range" ? range.range : null;
  const spans = chunkSet.chunks.flatMap((chunk): ChunkSpan[] => {
    const chunkEnd = chunk.offset + chunk.size - 1;
    if (selectedRange && (chunkEnd < selectedRange.start || chunk.offset > selectedRange.end)) {
      return [];
    }
    if (!selectedRange) {
      return [
        {
          key: `${objectPrefix}${chunk.name}`,
          range: null,
          expectedBytes: chunk.size,
          contentRange: null,
        },
      ];
    }
    const overlapStart = Math.max(chunk.offset, selectedRange.start);
    const overlapEnd = Math.min(chunkEnd, selectedRange.end);
    const localStart = overlapStart - chunk.offset;
    const localEnd = overlapEnd - chunk.offset;
    return [
      {
        key: `${objectPrefix}${chunk.name}`,
        range: `bytes=${localStart}-${localEnd}`,
        expectedBytes: overlapEnd - overlapStart + 1,
        contentRange: `bytes ${localStart}-${localEnd}/${chunk.size}`,
      },
    ];
  });

  const contentLength = selectedRange ? selectedRange.end - selectedRange.start + 1 : file.size;
  if (spans.length === 0) {
    return {
      kind: "streamed",
      body: emptyBody(),
      status: selectedRange ? 206 : 200,
      contentLength,
      chunkGetRequests: 0,
      ...(selectedRange
        ? { contentRange: `bytes ${selectedRange.start}-${selectedRange.end}/${file.size}` }
        : {}),
    };
  }

  const chunkGetLimit = Math.min(
    MAX_SERVABLE_CHUNKS,
    args.maxChunkGetRequests ?? MAX_SERVABLE_CHUNKS,
  );
  if (!Number.isSafeInteger(chunkGetLimit) || chunkGetLimit < 0 || spans.length > chunkGetLimit) {
    return {
      kind: "unavailable",
      status: 503,
      reason: "chunk stream exceeds the caller's remaining request budget",
      code: "annex-chunks",
    };
  }

  let first: Response;
  try {
    first = await fetchChunk(options, spans[0] as ChunkSpan);
  } catch (error) {
    return {
      kind: "unavailable",
      status: 503,
      reason: errorMessage(error),
      code: "annex-fetch-error",
    };
  }
  const firstSpan = spans[0] as ChunkSpan;
  const firstError = validateChunkResponse(first, firstSpan);
  if (firstError) {
    await first.body?.cancel().catch(() => {});
    return { kind: "unavailable", status: 503, reason: firstError, code: "annex-chunks" };
  }
  if (!first.body) {
    return {
      kind: "unavailable",
      status: 503,
      reason: "chunk GET returned no response body",
      code: "annex-chunks",
    };
  }

  const body = sequentialChunkBody({
    options,
    spans,
    first,
    datasetId,
    fileKey: file.key,
  });
  return {
    kind: "streamed",
    body,
    status: selectedRange ? 206 : 200,
    contentLength,
    chunkGetRequests: spans.length,
    ...(selectedRange
      ? { contentRange: `bytes ${selectedRange.start}-${selectedRange.end}/${file.size}` }
      : {}),
  };
}

/** Diagnostic GETs per isolate per clock minute for refused plain HEADs (#2656). */
export const HEAD_REFUSAL_DIAGNOSTICS_PER_MINUTE = 10;
/** The most of the diagnostic GET's body that is read, in bytes. */
export const HEAD_REFUSAL_BODY_MAX = 4096;
/** The longest value one field of the detail carries. */
export const HEAD_REFUSAL_FIELD_MAX = 64;

const headRefusalCap = { minute: -1, used: 0 };

/** Clears the diagnostic cap, so each test starts from an empty minute. */
export function __resetHeadRefusalDiagnosticCapForTests(): void {
  headRefusalCap.minute = -1;
  headRefusalCap.used = 0;
}

function takeHeadRefusalDiagnostic(): boolean {
  const minute = Math.floor(Date.now() / 60_000);
  if (minute !== headRefusalCap.minute) {
    headRefusalCap.minute = minute;
    headRefusalCap.used = 0;
  }
  if (headRefusalCap.used >= HEAD_REFUSAL_DIAGNOSTICS_PER_MINUTE) return false;
  headRefusalCap.used++;
  return true;
}

/** How long the diagnostic GET and its body read may take together, in milliseconds. */
export const HEAD_REFUSAL_DEADLINE_MS = 2000;

const EXPIRED: unique symbol = Symbol("head refusal diagnostic expired");
type Expired = typeof EXPIRED;

/**
 * The log detail for a refused plain HEAD (`describeHeadRefusal`), or `head=<status>
 * diagnostic=error` when building it throws, so a fault in the diagnostic can never turn the 503
 * into a 500. Never throws.
 */
export async function headRefusalDetail(
  options: PresignedUrlOptions,
  key: string,
  head: Response,
): Promise<string> {
  try {
    return await describeHeadRefusal(options, key, head);
  } catch {
    return `head=${head.status} diagnostic=error`;
  }
}

/**
 * DIAGNOSTIC ONLY, for #2656; remove it once that cause is fixed. S3 intermittently refuses the
 * Worker's signed plain-object HEAD (403) while an anonymous HEAD of the same object answers 200,
 * and a HEAD answer has no body, so S3's reason is not visible. This makes one more request, a GET
 * of the same key signed and sent the same way (`fetchS3Object`) for one byte
 * (`Range: bytes=0-0`), whose refusal carries S3's error XML, and returns one line of
 * space-separated fields for the log:
 *
 *   head=<status> head-cache=<the HEAD's cf-cache-status> head-req=<the HEAD's x-amz-request-id>
 *   get=<the GET's status; `timeout` when it had not answered by the deadline; `failed` when it
 *     threw, followed by get-error=<the error's name>>
 *   get-cache=<the GET's cf-cache-status> get-req=<the GET's x-amz-request-id>
 *   code=<the error XML's Code> req=<the error XML's RequestId>
 *   body=<`timeout` or `error`; present only then, never when the body ended or the 4 KiB
 *     bound stopped the read>
 *
 * Every value passes `diagnosticValue`; anything absent is `none`. Both requests are sent past the
 * zone cache (`fetchSignedNoStore`, #2678), and `head-cache` and `get-cache` show whether either still
 * met it. When neither did, a `get=206` beside the refused HEAD means S3 serves the signed GET and
 * refuses the signed HEAD of the same key, which points at a difference between the two signed
 * requests rather than at the zone cache the hypothesis posted on #2656 blamed.
 *
 * At most `HEAD_REFUSAL_DIAGNOSTICS_PER_MINUTE` GETs per isolate per clock minute; past that, the
 * HEAD's fields end with `diagnostic=skipped` and no request is made. At most
 * `HEAD_REFUSAL_BODY_MAX` bytes of the GET's body are read, and only `Code` and `RequestId` are taken
 * from it (S3's `SignatureDoesNotMatch` body also echoes the access key id and the string it signed).
 * The GET and the read share one deadline, `HEAD_REFUSAL_DEADLINE_MS`: at it the body is cancelled,
 * and a GET still unanswered is abandoned (`fetchS3Object` takes no abort signal; the runtime cancels
 * it when the response ends, and `Promise.race` has already handled a late rejection). The caller
 * answers the same 503 whatever this returns.
 */
async function describeHeadRefusal(
  options: PresignedUrlOptions,
  key: string,
  head: Response,
): Promise<string> {
  const fields = [
    `head=${head.status}`,
    `head-cache=${diagnosticValue(head.headers.get("cf-cache-status"))}`,
    `head-req=${diagnosticValue(head.headers.get("x-amz-request-id"))}`,
  ];
  if (!takeHeadRefusalDiagnostic()) return [...fields, "diagnostic=skipped"].join(" ");
  let timer: ReturnType<typeof setTimeout> | null = null;
  const expired = new Promise<Expired>((resolve) => {
    timer = setTimeout(() => resolve(EXPIRED), HEAD_REFUSAL_DEADLINE_MS);
  });
  try {
    return [...fields, ...(await diagnosticGet(options, key, expired))].join(" ");
  } finally {
    clearTimeout(timer);
  }
}

/** The diagnostic GET's fields, from `get=` on, settled by `expired` at the latest. */
async function diagnosticGet(
  options: PresignedUrlOptions,
  key: string,
  expired: Promise<Expired>,
): Promise<string[]> {
  const request = fetchS3Object(options, key, { method: "GET", range: "bytes=0-0" });
  let get: Response | Expired;
  try {
    get = await Promise.race([request, expired]);
  } catch (error) {
    return ["get=failed", `get-error=${errorName(error)}`];
  }
  if (get === EXPIRED) return ["get=timeout"];
  const read = await readTextPrefix(get.body, HEAD_REFUSAL_BODY_MAX, expired);
  const { code, requestId } = s3ErrorFields(read.text);
  return [
    `get=${get.status}`,
    `get-cache=${diagnosticValue(get.headers.get("cf-cache-status"))}`,
    `get-req=${diagnosticValue(get.headers.get("x-amz-request-id"))}`,
    `code=${code}`,
    `req=${requestId}`,
    ...(read.end === "timeout" || read.end === "error" ? [`body=${read.end}`] : []),
  ];
}

/** A thrown value's name through `diagnosticValue`; `unknown` when even reading it throws. */
function errorName(error: unknown): string {
  try {
    return diagnosticValue(error instanceof Error ? error.name : typeof error);
  } catch {
    return "unknown";
  }
}

/** A detail value: only `[A-Za-z0-9._-]` kept, cut to `HEAD_REFUSAL_FIELD_MAX`, `none` when empty. */
export function diagnosticValue(raw: string | null | undefined): string {
  const value = (raw ?? "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, HEAD_REFUSAL_FIELD_MAX);
  return value === "" ? "none" : value;
}

/** `Code` and `RequestId` of an S3 error XML body, each through `diagnosticValue`; `none` otherwise. */
export function s3ErrorFields(text: string): { code: string; requestId: string } {
  if (!/<Error>/.test(text)) return { code: "none", requestId: "none" };
  return {
    code: diagnosticValue(/<Code>([^<]{1,256})<\/Code>/.exec(text)?.[1]),
    requestId: diagnosticValue(/<RequestId>([^<]{1,256})<\/RequestId>/.exec(text)?.[1]),
  };
}

// The Worker declaration adds `readMany`, which Node's reader lacks, and their `read()` results differ.
// This type keeps only the operations both declare.
type ByteStreamReader = Pick<ReadableStreamDefaultReader<Uint8Array>, "cancel" | "releaseLock"> & {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
};

/**
 * The first `max` bytes of `body` as text, then the body cancelled. `end` says how reading stopped:
 * the body ended (`done`), the bound was reached (`bound`), `expired` came first (`timeout`), or the
 * body failed (`error`). On `timeout` and `error` the text is what the reader had been given, so a
 * body cut short after its `<Code>` was delivered still names the code; bytes the runtime never
 * delivers are not seen (Bun's fetch drops those that arrive together with the reset).
 */
async function readTextPrefix(
  body: ReadableStream<Uint8Array> | null,
  max: number,
  expired: Promise<Expired>,
): Promise<{ text: string; end: "done" | "bound" | "timeout" | "error" }> {
  if (!body) return { text: "", end: "done" };
  const bytes = new Uint8Array(max);
  let length = 0;
  let end: "done" | "bound" | "timeout" | "error" = "bound";
  let reader: ByteStreamReader | undefined;
  try {
    reader = body.getReader();
    while (length < max) {
      const next = await Promise.race([reader.read(), expired]);
      if (next === EXPIRED) {
        end = "timeout";
        break;
      }
      if (next.done) {
        end = "done";
        break;
      }
      if (!next.value) continue;
      const take = next.value.subarray(0, max - length);
      bytes.set(take, length);
      length += take.byteLength;
    }
  } catch {
    end = "error";
  }
  // Not awaited: a cancel that hangs must not hold the line past the deadline.
  void reader?.cancel().catch(() => {});
  return { text: new TextDecoder().decode(bytes.subarray(0, length)), end };
}

function parseContentLength(raw: string | null): number | null {
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const size = Number(raw);
  return Number.isSafeInteger(size) ? size : null;
}

function shouldHonorRange(ifRange: string | null, etag: string, lastModified: string): boolean {
  if (!ifRange) return true;
  if (ifRange === etag) return true;
  const conditionDate = Date.parse(ifRange);
  const modifiedDate = Date.parse(lastModified);
  return (
    Number.isFinite(conditionDate) && Number.isFinite(modifiedDate) && modifiedDate <= conditionDate
  );
}

function parseByteRange(raw: string | null, size: number): ParsedRange {
  if (!raw) return { kind: "full" };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(raw.trim());
  if (!match || (match[1] === "" && match[2] === "")) return { kind: "full" };
  const [, startRaw, endRaw] = match;
  const total = BigInt(size);
  if (!startRaw) {
    const suffix = BigInt(endRaw as string);
    if (suffix === 0n || size === 0) return { kind: "unsatisfiable" };
    const start = suffix >= total ? 0 : Number(total - suffix);
    return { kind: "range", range: { start, end: size - 1 } };
  }
  const start = BigInt(startRaw);
  if (start >= total || size === 0) return { kind: "unsatisfiable" };
  const requestedEnd = endRaw ? BigInt(endRaw) : total - 1n;
  if (requestedEnd < start) return { kind: "unsatisfiable" };
  return {
    kind: "range",
    range: { start: Number(start), end: Number(requestedEnd >= total ? total - 1n : requestedEnd) },
  };
}

async function fetchChunk(options: PresignedUrlOptions, span: ChunkSpan): Promise<Response> {
  return fetchS3Object(options, span.key, {
    method: "GET",
    ...(span.range ? { range: span.range } : {}),
  });
}

function validateChunkResponse(response: Response, span: ChunkSpan): string | null {
  const expectedStatus = span.range ? 206 : 200;
  if (response.status !== expectedStatus) {
    return `chunk GET returned HTTP ${response.status}, expected ${expectedStatus}`;
  }
  const contentLength = response.headers.get("Content-Length");
  if (contentLength !== null && parseContentLength(contentLength) !== span.expectedBytes) {
    return "chunk GET Content-Length does not match the requested bytes";
  }
  if (span.contentRange && response.headers.get("Content-Range") !== span.contentRange) {
    return "chunk GET Content-Range does not match the requested slice";
  }
  return null;
}

function sequentialChunkBody(args: {
  options: PresignedUrlOptions;
  spans: ChunkSpan[];
  first: Response;
  datasetId: string;
  fileKey: string;
}): ReadableStream<Uint8Array> {
  const { options, spans, first, datasetId, fileKey } = args;
  let index = 0;
  let response: Response | null = first;
  let reader: ByteStreamReader | null = first.body?.getReader() ?? null;
  let seen = 0;
  const describe = () => `dataset=${datasetId} key=${fileKey} chunk=${index + 1}/${spans.length}`;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          if (!reader) {
            if (index >= spans.length) {
              controller.close();
              return;
            }
            const span = spans[index] as ChunkSpan;
            response = await fetchChunk(options, span);
            const invalid = validateChunkResponse(response, span);
            if (invalid) {
              await response.body?.cancel().catch(() => {});
              throw new Error(invalid);
            }
            if (!response.body) throw new Error("chunk GET returned no response body");
            reader = response.body.getReader();
          }

          const { done, value } = await reader.read();
          const span = spans[index] as ChunkSpan;
          if (!done) {
            if (!value) continue;
            seen += value.byteLength;
            if (seen > span.expectedBytes)
              throw new Error("chunk response exceeded expected bytes");
            controller.enqueue(value);
            return;
          }

          if (seen !== span.expectedBytes)
            throw new Error("chunk response ended before expected bytes");
          reader.releaseLock();
          reader = null;
          response = null;
          seen = 0;
          index++;
          if (index >= spans.length) {
            controller.close();
            return;
          }
        }
      } catch (error) {
        console.error(`[data] chunk stream failed ${describe()}: ${errorMessage(error)}`);
        await reader?.cancel(error).catch(() => {});
        reader?.releaseLock();
        reader = null;
        await response?.body?.cancel(error).catch(() => {});
        response = null;
        controller.error(new Error("Chunked object transfer failed"));
      }
    },
    async cancel(reason) {
      await reader?.cancel(reason).catch(() => {});
      await response?.body?.cancel(reason).catch(() => {});
    },
  });
}

function emptyBody(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
}

function exactSizeBody(
  body: ReadableStream<Uint8Array>,
  expectedBytes: number,
  context: string,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let seen = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (seen !== expectedBytes) throw new Error("plain object ended before expected bytes");
          reader.releaseLock();
          controller.close();
          return;
        }
        if (!value) return;
        seen += value.byteLength;
        if (seen > expectedBytes) throw new Error("plain object exceeded expected bytes");
        controller.enqueue(value);
      } catch (error) {
        console.error(`[data] plain stream failed ${context}: ${errorMessage(error)}`);
        await reader.cancel(error).catch(() => {});
        reader.releaseLock();
        controller.error(new Error("Plain object transfer failed"));
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
    },
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
