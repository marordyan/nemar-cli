/**
 * The file-backed fetcher over ONE downloaded version folder (ADR 0196 decision 7): the read
 * core and hyparquet ask for the same URLs as they would ask S3, and are answered from disk.
 *
 *  - `<data_base><key>` is `<version>/<key>`; the exact `index.events_parquet` URL is
 *    `<version>/events.parquet`. Any other URL throws: a local request never reaches the network.
 *  - Keys are checked by `resolveForRead`. Refused: an unsafe key (`..`, an absolute path), a
 *    symbolic link at the final path, and any path that leaves the version folder. A link to a
 *    DIRECTORY that stays inside the folder is followed.
 *  - GET answers 200, or 206 with `Content-Range` for `bytes=a-b`, `bytes=a-` and `bytes=-N`;
 *    HEAD answers `Content-Length`. A missing file answers 403, as S3 does for an absent key.
 *  - Nothing is cached. Each file is opened once per request, so what one answer holds is one
 *    file, the old one or its replacement.
 */

import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import type { ZarrIndex } from "../../../shared/contract/zarr-index.js";
import type { ToolFetch } from "../../../shared/mcp/deps.js";
import { resolveForRead } from "../zarr-download/fs-safe.js";

export interface CopyFetcherOptions {
  versionDir: string;
  /** The index the reader builds its URLs from (`chooseCopy`'s). */
  index: Pick<ZarrIndex, "data_base" | "events_parquet">;
}

export function createCopyFetcher(options: CopyFetcherOptions): ToolFetch {
  const { versionDir } = options;
  const { data_base, events_parquet } = options.index;
  const base = data_base.endsWith("/") ? data_base : `${data_base}/`;

  const keyOf = (url: string): string => {
    if (url === events_parquet) return "events.parquet";
    if (url.startsWith(base)) return url.slice(base.length);
    throw new Error(`refused ${url}: it is not part of the downloaded copy in ${versionDir}`);
  };

  return async (input, init) => {
    const request = input instanceof Request ? input : null;
    // A string is taken as the reader built it (a key is a file name, never percent-decoded);
    // a URL or a Request has already been encoded.
    const url =
      typeof input === "string" ? input : decodeURIComponent(request?.url ?? String(input));
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      throw new Error(`the downloaded copy answers GET and HEAD only, not ${method} (${url})`);
    }
    const path = resolveForRead(versionDir, keyOf(url));
    if (path === null) return new Response(null, { status: 403 });
    let file: FileHandle;
    try {
      // NOFOLLOW (absent on Windows): a link put there since the check is not followed.
      file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") return new Response(null, { status: 403 });
      throw err;
    }
    try {
      const { size } = await file.stat();
      if (method === "HEAD") {
        return new Response(null, { headers: { "Content-Length": String(size) } });
      }
      const range = new Headers(init?.headers ?? request?.headers).get("range");
      const span = range === null ? null : parseRange(range, size);
      if (span === "unsatisfiable") {
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${size}` },
        });
      }
      const { start, end } = span ?? { start: 0, end: size - 1 };
      const body = await readSpan(file, start, end - start + 1);
      const headers: Record<string, string> = { "Content-Length": String(body.length) };
      if (span !== null) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
      return new Response(body, { status: span === null ? 200 : 206, headers });
    } finally {
      await file.close();
    }
  };
}

/** One byte range, inclusive; null for a header S3 ignores (it answers the whole object). */
function parseRange(
  header: string,
  size: number,
): { start: number; end: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  const [, first = "", last = ""] = match ?? [];
  if (first === "" && last === "") return null;
  const start = first === "" ? Math.max(0, size - Number(last)) : Number(first);
  const end = first === "" || last === "" ? size - 1 : Math.min(Number(last), size - 1);
  return start >= size || start > end ? "unsatisfiable" : { start, end };
}

/** `length` bytes at `position`; a file shorter than its size said is an error, not a short body. */
async function readSpan(file: FileHandle, position: number, length: number): Promise<Uint8Array> {
  const out = new Uint8Array(length);
  for (let at = 0; at < length; ) {
    const { bytesRead } = await file.read(out, at, length - at, position + at);
    if (bytesRead === 0) throw new Error("the file ended before its size");
    at += bytesRead;
  }
  return out;
}
