/**
 * A real local HTTP server standing in for the S3 bucket's manifest objects
 * (#1502), reached through `S3_ENDPOINT_URL` / `PresignedUrlOptions.endpointUrl`,
 * the origin override the git-broker and zarr suites already use.
 *
 * It implements the S3 behaviors the manifest source, the bucket-policy
 * reader and the public-object URL builder depend on, and nothing else:
 *
 *  - a content-derived `ETag` on every object (S3's is an MD5; this is a
 *    SHA-256, which is just as content-derived and needs no extra import),
 *    so rewriting an object changes its ETag exactly as it does on S3;
 *  - `If-None-Match` answered with a bodiless 304 when the ETag matches;
 *  - a "private" object refused with 403 unless the request is signed
 *    (carries an `Authorization` header), which is the shape that sends
 *    `fetchManifestObject` to its signed fallback;
 *  - a single `Range: bytes=a-b` / `bytes=a-` / `bytes=-N` request answered
 *    with a real `206` + `Content-Range` (#1522's public-URL compatibility
 *    test needs this; the manifest reads never send Range, so this is inert
 *    for every existing use of this stand-in);
 *  - `GET /?policy` answers whatever `setBucketPolicy` last set, mirroring
 *    `getBucketPolicy`'s target (`?policy` on the bucket root, not a keyed
 *    object) -- `null` (the default) answers 404, the same as an S3 bucket
 *    with no policy attached;
 *  - `PUT /?policy` replaces that document (204), or answers the status set
 *    by `setPolicyPutStatus` without storing anything, so a test can drive
 *    the carve-out write to success or to failure (#2497);
 *  - `setFixedStatus` makes one object path answer a fixed status to every
 *    request, or to one method's, signed or not (the plain annex HEAD that
 *    S3 refuses with 403, #2634 and #2656); given an S3 error code, the
 *    answer carries S3's error XML (`Code`, `RequestId`) on GET and an
 *    `x-amz-request-id` header, as S3's refusals do. With `{ after: n }` the
 *    first n matching requests are answered normally and only later ones get
 *    the fixed status (the data plane reads one manifest twice per
 *    `manifest.json`, a count and then the entries, #1507);
 *  - `PUT /<key>` stores the request's body as the object (signed requests only,
 *    as S3 refuses an anonymous write to this bucket), with the
 *    `Content-Type`, `Content-Encoding` and `x-amz-meta-*` headers it carried,
 *    which GET and HEAD then answer with, as S3 does for object metadata
 *    (#1506's stored file list is written and read back this way);
 *  - `stallBody(path, afterBytes)` makes a GET of that object send its first
 *    `afterBytes` bytes and then wait, until the returned release is called
 *    (a manifest that stops arriving mid-read, #1506);
 *  - `setMissingKeyStatus(403)` answers a key with no object 403
 *    AccessDenied, signed or not, instead of 404 NoSuchKey, as S3 does for a
 *    caller without `s3:ListBucket`. The production Worker holds that grant
 *    (read-only check, 2026-12-07), so this models a refusal path, not
 *    production's answer for a missing key (#2993); the default stays 404.
 *
 *  - `enforceBucketPolicy()` judges an UNSIGNED read as S3 does: 403 unless the
 *    public-read statement of the stored policy covers the key, whether or not the
 *    object exists (a stranger may not list, so a missing key is 403 too).
 *  - `PUT` with `If-None-Match: *` answers 412 when the key has an object.
 *
 * Every request is logged with the headers that matter, so a test asserts
 * on what was actually sent and answered rather than on what the code under
 * test says it did.
 */

function parseSingleRange(header: string, length: number): { start: number; end: number } | null {
  const single = /^bytes=(?:(\d+)-(\d+)|(\d+)-|-(\d+))$/.exec(header);
  if (!single) return null;
  let start: number;
  let end: number;
  if (single[4] !== undefined) {
    const n = Number(single[4]);
    start = Math.max(0, length - n);
    end = length - 1;
  } else if (single[3] !== undefined) {
    start = Number(single[3]);
    end = length - 1;
  } else {
    start = Number(single[1]);
    end = Number(single[2]);
  }
  if (start >= length || start > end) return null;
  return { start, end: Math.min(end, length - 1) };
}

export interface StandinObject {
  body: Uint8Array;
  etag: string;
  private: boolean;
  /** Serve the body as a stream that errors after this many bytes. */
  breakAfter?: number;
  /** `Content-Type`, `Content-Encoding` and `x-amz-meta-*`, as a `PUT` stored them. */
  headers?: Record<string, string>;
}

export interface StandinRequest {
  method: string;
  path: string;
  ifNoneMatch: string | null;
  signed: boolean;
  status: number;
  /** Body bytes this server sent for the request. */
  bytesSent: number;
}

/** The S3 error a fixed status names: S3's error `Code` and the request id it reports. */
export interface StandinS3Error {
  code: string;
  requestId: string;
}

export interface S3ManifestStandin {
  url: string;
  log: StandinRequest[];
  /** Store (or overwrite) an object at `path`, e.g. `/nm000132/version/v1.1.1.json`. */
  put(
    path: string,
    body: string | Uint8Array,
    opts?: { private?: boolean; breakAfter?: number },
  ): string;
  remove(path: string): void;
  objects: Map<string, StandinObject>;
  /** Set (or, with `null`, clear) the document `GET /?policy` answers.
   *  Cleared (the default) answers 404, mirroring a bucket with no policy
   *  attached. Takes the parsed object, not a JSON string, so a test builds
   *  it with `buildPublicAccessPolicy`/`addPrivateDataset` the same way
   *  production code does. */
  setBucketPolicy(policy: unknown | null): void;
  /** The parsed document `PUT /?policy` last stored (or `setBucketPolicy` set). */
  getBucketPolicy(): unknown | null;
  /** Make `PUT /?policy` answer this status and store nothing; `null` (the
   *  default) accepts the write. */
  setPolicyPutStatus(status: number | null): void;
  /** Make every request for the object at `path` (only `method`'s, when given), signed or not,
   *  answer `status` with an S3-style error body (no body for 204, 205 and 304), whether or not an
   *  object is stored there; `null` (the default) clears it. Other paths and methods are unaffected.
   *  With `error`, the body is S3's error XML naming `error.code` and `error.requestId`, and the
   *  answer carries `x-amz-request-id: <error.requestId>` (a HEAD answer has the header, no body). */
  setFixedStatus(
    path: string,
    status: number | null,
    method?: "GET" | "HEAD" | "PUT",
    error?: StandinS3Error,
    opts?: { after?: number },
  ): void;
  /** From now on an unsigned read is judged by the stored bucket policy (see the header). */
  enforceBucketPolicy(): void;
  /** What a key with no object answers: 404 NoSuchKey (the default) or 403 AccessDenied, as S3 does
   *  for a caller without `s3:ListBucket`. */
  setMissingKeyStatus(status: 403 | 404): void;
  /** From now on, a 200 GET of `path` sends `afterBytes` bytes and waits. `stopNew` answers later
   *  GETs at once and leaves the waiting ones waiting; `release` also sends every waiting body. */
  stallBody(path: string, afterBytes: number): { stopNew(): void; release(): void };
  stop(): void;
}

function etagFor(body: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(body);
  return `"${hasher.digest("hex")}"`;
}

/**
 * Whether the policy's public-read statement (`Allow *` with `NotResource`) lets a stranger read `key`.
 * `*` in an ARN matches any run of characters and `?` exactly one, as in S3.
 */
export function anonymousMayRead(policyText: string | null, key: string): boolean {
  if (policyText === null) return false;
  const policy = JSON.parse(policyText) as {
    Statement: Array<{ Effect: string; NotResource?: string | string[] }>;
  };
  return policy.Statement.some((s) => {
    if (s.Effect !== "Allow" || s.NotResource === undefined) return false;
    return ![s.NotResource].flat().some((arn) => {
      const pattern = arn.replace(/^arn:aws:s3:::[^/]+\//, "").replace(/[.+^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`^${pattern.replace(/\*/g, ".*").replace(/\?/g, ".")}$`).test(key);
    });
  });
}

export function startS3ManifestStandin(): S3ManifestStandin {
  const objects = new Map<string, StandinObject>();
  const log: StandinRequest[] = [];
  let bucketPolicy: string | null = null;
  let policyPutStatus: number | null = null;
  const fixedStatuses = new Map<
    string,
    { status: number; method?: string; error?: StandinS3Error; after: number; seen: number }
  >();
  let missingKeyStatus: 403 | 404 = 404;
  let policyEnforced = false;
  const stalls = new Map<string, { afterBytes: number; released: Promise<void> }>();

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = decodeURIComponent(url.pathname);
      const ifNoneMatch = req.headers.get("if-none-match");
      const signed = req.headers.has("authorization");
      const entry: StandinRequest = {
        method: req.method,
        path,
        ifNoneMatch,
        signed,
        status: 0,
        bytesSent: 0,
      };
      log.push(entry);

      // GET /?policy is not a keyed object: `getBucketPolicy` always reads
      // the bucket root's policy sub-resource, never a path under it.
      if (path === "/" && url.searchParams.has("policy") && req.method === "PUT") {
        if (policyPutStatus !== null) {
          entry.status = policyPutStatus;
          return new Response("<Error><Code>InternalError</Code></Error>", {
            status: policyPutStatus,
          });
        }
        bucketPolicy = await req.text();
        entry.status = 204;
        return new Response(null, { status: 204 });
      }
      if (path === "/" && url.searchParams.has("policy")) {
        if (bucketPolicy === null) {
          entry.status = 404;
          return new Response("<Error><Code>NoSuchBucketPolicy</Code></Error>", { status: 404 });
        }
        entry.status = 200;
        entry.bytesSent = bucketPolicy.length;
        return new Response(bucketPolicy, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      const fixed = fixedStatuses.get(path);
      const fixedApplies =
        fixed !== undefined &&
        (fixed.method === undefined || fixed.method === req.method) &&
        fixed.seen++ >= fixed.after;
      if (fixed !== undefined && fixedApplies) {
        entry.status = fixed.status;
        // A Response with one of these statuses may not carry a body.
        const bodiless = fixed.status === 204 || fixed.status === 205 || fixed.status === 304;
        if (fixed.error) {
          const { code, requestId } = fixed.error;
          return new Response(
            bodiless
              ? null
              : `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>Stand-in refusal</Message><RequestId>${requestId}</RequestId><HostId>standin</HostId></Error>`,
            {
              status: fixed.status,
              headers: { "Content-Type": "application/xml", "x-amz-request-id": requestId },
            },
          );
        }
        return new Response(bodiless ? null : "<Error><Code>FixedStatus</Code></Error>", {
          status: fixed.status,
        });
      }

      if (req.method === "PUT") {
        if (!signed) {
          entry.status = 403;
          return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
        }
        if (ifNoneMatch === "*" && objects.has(path)) {
          entry.status = 412;
          return new Response("<Error><Code>PreconditionFailed</Code></Error>", { status: 412 });
        }
        const body = new Uint8Array(await req.arrayBuffer());
        const headers: Record<string, string> = {};
        for (const [name, value] of req.headers) {
          if (
            name === "content-type" ||
            name === "content-encoding" ||
            name.startsWith("x-amz-meta-")
          ) {
            headers[name] = value;
          }
        }
        const etag = etagFor(body);
        objects.set(path, { body, etag, private: false, headers });
        entry.status = 200;
        return new Response(null, { status: 200, headers: { ETag: etag } });
      }

      if (policyEnforced && !signed && !anonymousMayRead(bucketPolicy, path.slice(1))) {
        entry.status = 403;
        return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
      }
      const obj = objects.get(path);
      if (!obj) {
        entry.status = missingKeyStatus;
        return missingKeyStatus === 403
          ? new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 })
          : new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      }
      if (obj.private && !signed) {
        entry.status = 403;
        return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
      }
      if (ifNoneMatch !== null && ifNoneMatch === obj.etag) {
        entry.status = 304;
        return new Response(null, { status: 304, headers: { ETag: obj.etag } });
      }
      const range = req.headers.get("range");
      if (range && obj.breakAfter === undefined) {
        const parsed = parseSingleRange(range, obj.body.length);
        if (!parsed) {
          entry.status = 416;
          return new Response(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${obj.body.length}` },
          });
        }
        const { start, end } = parsed;
        const slice = obj.body.slice(start, end + 1);
        entry.status = 206;
        entry.bytesSent = slice.length;
        if (req.method === "HEAD") {
          return new Response(null, {
            status: 206,
            headers: {
              ETag: obj.etag,
              "Content-Length": String(slice.length),
              "Content-Range": `bytes ${start}-${end}/${obj.body.length}`,
            },
          });
        }
        return new Response(slice, {
          status: 206,
          headers: {
            ETag: obj.etag,
            "Content-Length": String(slice.length),
            "Content-Range": `bytes ${start}-${end}/${obj.body.length}`,
            "Content-Type": "application/octet-stream",
          },
        });
      }
      entry.status = 200;
      const headers = {
        ETag: obj.etag,
        "Content-Length": String(obj.body.length),
        "Content-Type": "application/json",
        ...obj.headers,
      };
      if (req.method === "HEAD") return new Response(null, { status: 200, headers });
      const stall = req.method === "GET" ? stalls.get(path) : undefined;
      if (stall) {
        const { afterBytes, released } = stall;
        entry.bytesSent = obj.body.length;
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(obj.body.slice(0, afterBytes));
              await released;
              try {
                controller.enqueue(obj.body.slice(afterBytes));
                controller.close();
              } catch {
                // The reader went away while the body was stalled.
              }
            },
          }),
          { status: 200, headers },
        );
      }
      if (obj.breakAfter !== undefined) {
        const cut = obj.body.slice(0, obj.breakAfter);
        entry.bytesSent = cut.length;
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(cut);
              await Bun.sleep(5);
              controller.error(new Error("upstream reset"));
            },
          }),
          { status: 200, headers },
        );
      }
      entry.bytesSent = obj.body.length;
      return new Response(obj.body, {
        status: 200,
        headers: { ...headers, "Content-Length": String(obj.body.length) },
      });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    log,
    objects,
    setBucketPolicy(policy) {
      bucketPolicy = policy === null ? null : JSON.stringify(policy);
    },
    getBucketPolicy() {
      return bucketPolicy === null ? null : JSON.parse(bucketPolicy);
    },
    setPolicyPutStatus(status) {
      policyPutStatus = status;
    },
    setFixedStatus(path, status, method, error, opts) {
      if (status === null) fixedStatuses.delete(path);
      else fixedStatuses.set(path, { status, method, error, after: opts?.after ?? 0, seen: 0 });
    },
    enforceBucketPolicy() {
      policyEnforced = true;
    },
    setMissingKeyStatus(status) {
      missingKeyStatus = status;
    },
    stallBody(path, afterBytes) {
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      stalls.set(path, { afterBytes, released });
      const stopNew = () => {
        if (stalls.get(path)?.released === released) stalls.delete(path);
      };
      return {
        stopNew,
        release: () => {
          stopNew();
          release();
        },
      };
    },
    put(path, body, opts) {
      const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
      const etag = etagFor(bytes);
      objects.set(path, {
        body: bytes,
        etag,
        private: opts?.private ?? false,
        breakAfter: opts?.breakAfter,
      });
      return etag;
    },
    remove(path) {
      objects.delete(path);
    },
    stop() {
      server.stop(true);
    },
  };
}
