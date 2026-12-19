/**
 * A real HTTP stand-in for the NEMAR serving bucket on 127.0.0.1 (`node:http`, not
 * `Bun.serve`: Bun drops the `Content-Length` of a body it has to stream in pieces and sends it
 * chunked, which S3 never does, and the downloader enforces `Content-Length`), for the Zarr
 * downloader's tests (epic #20, phase 3). It behaves the way the bucket does where the
 * downloader depends on it:
 *
 *  - every object has a plain-MD5 `ETag` (quoted) and a `Last-Modified`; a test can give an
 *    object a multipart-style ETag (`"<hex>-3"`);
 *  - an ABSENT key answers 403, not 404 (anonymous `ListBucket` is denied, so S3 does not say
 *    whether a key exists);
 *  - `If-None-Match` is honoured (304), a single `Range` is answered 206 (the engine reads shards
 *    that way), HEAD answers the headers, and a response body is
 *    streamed in small pieces so a test can stop a transfer part-way;
 *  - fault hooks, each applied to the next `times` requests for a key (all of them by default):
 *    `truncate` (the connection ends before the declared `Content-Length`), `short` (an honest
 *    `Content-Length` of fewer bytes, with the ETag of the whole object), `corrupt` (one byte
 *    flipped, ETag of the original), `status` (answer with this status, e.g. 503), and `hold`
 *    (stop after N bytes and wait for the test to release the gate).
 *
 * `clock` supplies the `Last-Modified` of an object registered without one.
 */

import { createHash } from "node:crypto";
import { once } from "node:events";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** A point a held response waits at until the test lets it go. */
export class Gate {
  private readonly opened: Promise<void>;
  private open!: () => void;
  /** Resolves when a request has stopped at the gate. */
  readonly reached: Promise<void>;
  private markReached!: () => void;

  constructor() {
    this.opened = new Promise((r) => {
      this.open = r;
    });
    this.reached = new Promise((r) => {
      this.markReached = r;
    });
  }

  /** Let every request held at this gate go on. */
  release(): void {
    this.open();
  }

  /** Called by the server: a request stopped here; resolves when the gate is released. */
  async hold(): Promise<void> {
    this.markReached();
    await this.opened;
  }
}

export type Fault =
  | { kind: "truncate"; afterBytes: number; times?: number }
  | { kind: "short"; keepBytes: number; times?: number }
  | { kind: "corrupt"; times?: number }
  | { kind: "status"; status: number; times?: number }
  /** The connection is dropped at once, for a present or an absent key. */
  | { kind: "reset"; times?: number }
  | { kind: "hold"; afterBytes: number; gate: Gate; times?: number };

export interface ObjectMeta {
  etag?: string;
  /** Epoch milliseconds. */
  lastModified?: number;
}

export interface RequestEntry {
  method: string;
  key: string;
  ifNoneMatch: string;
  status: number;
}

export interface S3Standin {
  url: string;
  files: Map<string, Uint8Array>;
  meta: Map<string, ObjectMeta>;
  faults: Map<string, Fault[]>;
  requestLog: RequestEntry[];
  /** Milliseconds since the epoch; the `Last-Modified` of an object put without one. */
  clock: { now: () => number };
  /** Body bytes written to clients so far. */
  bytesSent: number;
  /** Bytes per piece of a streamed body, and the wait between pieces. */
  pace: { chunkBytes: number; delayMs: number };
  put(key: string, bytes: Uint8Array, meta?: ObjectMeta): void;
  remove(key: string): void;
  fault(key: string, fault: Fault): void;
  clearFaults(): void;
  /** Requests so far for keys starting with `prefix`, optionally of one method. */
  requests(prefix: string, method?: string): RequestEntry[];
  stop(): void;
}

const md5 = (bytes: Uint8Array): string => createHash("md5").update(bytes).digest("hex");

export async function startS3Standin(options: { port?: number } = {}): Promise<S3Standin> {
  const files = new Map<string, Uint8Array>();
  const meta = new Map<string, ObjectMeta>();
  const faults = new Map<string, Fault[]>();
  const requestLog: RequestEntry[] = [];
  const stand: S3Standin = {
    url: "",
    files,
    meta,
    faults,
    requestLog,
    clock: { now: () => Math.floor(Date.now() / 1000) * 1000 },
    bytesSent: 0,
    pace: { chunkBytes: 64 * 1024, delayMs: 0 },
    put(key, bytes, m = {}) {
      files.set(key, bytes);
      meta.set(key, { ...m, lastModified: m.lastModified ?? stand.clock.now() });
    },
    remove(key) {
      files.delete(key);
      meta.delete(key);
    },
    fault(key, fault) {
      faults.set(key, [...(faults.get(key) ?? []), fault]);
    },
    clearFaults: () => faults.clear(),
    requests(prefix, method) {
      return requestLog.filter(
        (r) => r.key.startsWith(prefix) && (method === undefined || r.method === method),
      );
    },
    stop: () => {},
  };

  /** The fault to apply to this request, consuming one use of it. */
  function takeFault(key: string): Fault | undefined {
    const list = faults.get(key);
    const fault = list?.[0];
    if (!list || !fault) return undefined;
    if (fault.times !== undefined) {
      fault.times -= 1;
      if (fault.times <= 0) list.shift();
    }
    return fault;
  }

  /** Write `bytes` as the body, in pieces, applying the stream faults. */
  async function send(res: ServerResponse, bytes: Uint8Array, fault: Fault | undefined) {
    let at = 0;
    let released = false;
    while (at < bytes.length) {
      if (stand.pace.delayMs > 0) await Bun.sleep(stand.pace.delayMs);
      if (fault?.kind === "truncate" && at >= fault.afterBytes) {
        // The declared length is longer: end the connection without finishing the body.
        res.destroy();
        return;
      }
      if (fault?.kind === "hold" && !released && at >= fault.afterBytes) {
        await fault.gate.hold();
        released = true;
      }
      let limit = bytes.length;
      if (fault?.kind === "truncate" || (fault?.kind === "hold" && !released)) {
        limit = Math.min(limit, fault.afterBytes);
      }
      const next = Math.min(limit, at + stand.pace.chunkBytes);
      if (next <= at) continue;
      const ok = res.write(bytes.subarray(at, next));
      stand.bytesSent += next - at;
      at = next;
      if (!ok) await new Promise((r) => res.once("drain", r));
    }
    if (fault?.kind === "hold" && !released) await fault.gate.hold();
    res.end();
  }

  async function answer(req: IncomingMessage, res: ServerResponse, key: string): Promise<void> {
    if (faults.get(key)?.[0]?.kind === "reset") {
      takeFault(key);
      res.destroy();
      return;
    }
    const original = files.get(key);
    // A status fault also answers for a key that is absent (a throttled or failing server
    // says nothing about whether the key exists).
    if (!original && req.method === "GET" && faults.get(key)?.[0]?.kind === "status") {
      const fault = takeFault(key) as { status: number };
      res.writeHead(fault.status).end();
      return;
    }
    if (!original) {
      res.writeHead(403).end();
      return;
    }
    const o = meta.get(key) ?? {};
    const etag = o.etag ?? `"${md5(original)}"`;
    const modified = new Date(o.lastModified ?? stand.clock.now()).toUTCString();
    const baseHeaders = { ETag: etag, "Last-Modified": modified };
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, baseHeaders).end();
      return;
    }
    const fault = req.method === "GET" ? takeFault(key) : undefined;
    if (fault?.kind === "status") {
      res.writeHead(fault.status).end();
      return;
    }
    let bytes = original;
    if (fault?.kind === "corrupt") {
      bytes = original.slice();
      bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    }
    if (fault?.kind === "short") bytes = original.slice(0, fault.keepBytes);
    // A single `Range` (`bytes=a-b`, `bytes=a-`, `bytes=-n`) is answered 206, as S3 does.
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
    if (range && !fault && (range[1] !== "" || range[2] !== "")) {
      const size = bytes.length;
      const start = range[1] === "" ? Math.max(0, size - Number(range[2])) : Number(range[1]);
      const end =
        range[1] === "" || range[2] === "" ? size - 1 : Math.min(Number(range[2]), size - 1);
      if (start >= size || start > end) {
        res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
        return;
      }
      const part = bytes.subarray(start, end + 1);
      res.writeHead(206, {
        ...baseHeaders,
        "Content-Length": String(part.length),
        "Content-Range": `bytes ${start}-${end}/${size}`,
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      await send(res, part, undefined);
      return;
    }
    res.writeHead(200, { ...baseHeaders, "Content-Length": String(bytes.length) });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    await send(res, bytes, fault);
  }

  const server = createServer((req, res) => {
    const key = decodeURIComponent(new URL(req.url ?? "/", "http://stand-in").pathname.slice(1));
    const entry: RequestEntry = {
      method: req.method ?? "GET",
      key,
      ifNoneMatch: String(req.headers["if-none-match"] ?? ""),
      status: 0,
    };
    requestLog.push(entry);
    res.on("finish", () => {
      entry.status = res.statusCode;
    });
    // A connection destroyed by a fault still has the status it was answered with.
    res.writeHead = ((orig) =>
      function (this: ServerResponse, status: number, ...rest: unknown[]) {
        entry.status = status;
        return (orig as (...a: unknown[]) => ServerResponse).call(this, status, ...rest);
      })(res.writeHead) as typeof res.writeHead;
    answer(req, res, key).catch(() => res.destroy());
  });
  server.listen(options.port ?? 0, "127.0.0.1");
  await once(server, "listening");
  stand.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  stand.stop = () => {
    server.closeAllConnections();
    server.close();
  };
  return stand;
}
