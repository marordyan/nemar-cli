/**
 * The CLI host's {@link ProjectionStore} (ADR 0185 decision 2): derived
 * projections (recordings, event rows, overview PNGs) in the engine's disk cache,
 * so a second `list_recordings` in a later session costs one catalog read and one
 * file read.
 *
 * Keys are namespaced `mcp-projection/v<PROJECTION_SCHEMA_VERSION>/...` from the
 * shared {@link CacheKey}, so they cannot meet `nemar zarr read`'s entries in the
 * same directory and a shape change never reads an old entry. Writes are
 * synchronous: nothing is pending when a call returns, and a process that exits
 * right after loses nothing. Entries are also kept in memory for the life of the
 * process, so a disk cache that is off (a zero limit) or refused (the directory is not
 * the cache's own) still saves a repeated call; the former is said on stderr here, the
 * latter by the disk cache, each once.
 */

import type { ProjectionStore } from "../../../shared/mcp/deps.js";
import {
  PROJECTION_SCHEMA_VERSION,
  type RawJsonReadResult,
} from "../../../shared/mcp/projection-cache.js";
import type { CacheKey, JsonCache } from "../../../shared/zarr/interfaces.js";
import type { DiskCache } from "../zarr-engine/disk-cache.js";
import { TieredJsonCache, diskJsonKey } from "../zarr-engine/disk-cache.js";
import { MemoryJsonCache } from "../zarr-engine/http.js";

const NAMESPACE = `mcp-projection/v${PROJECTION_SCHEMA_VERSION}`;
const MAX_MEMORY_ENTRIES = 256;

function keyPath(key: CacheKey): string {
  const identity = `${key.sourceCommit}.${key.convertedAt ?? "unconverted"}`;
  return `${key.datasetId}/${identity}/${key.projection}`;
}

/** Bytes kept in this process next to the entry cap. */
const MAX_MEMORY_BYTES = 64 * 1024 * 1024;

/** Entries kept in this process: oldest dropped first past the entry cap or the byte budget. */
class MemoryBytes {
  private readonly entries = new Map<string, Uint8Array>();
  private bytes = 0;
  get(key: string): Uint8Array | undefined {
    return this.entries.get(key);
  }
  put(key: string, bytes: Uint8Array): void {
    this.drop(key);
    if (bytes.length > MAX_MEMORY_BYTES) return;
    this.entries.set(key, bytes);
    this.bytes += bytes.length;
    while (this.entries.size > MAX_MEMORY_ENTRIES || this.bytes > MAX_MEMORY_BYTES) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.drop(oldest.value);
    }
  }
  private drop(key: string): void {
    const old = this.entries.get(key);
    if (old === undefined) return;
    this.entries.delete(key);
    this.bytes -= old.length;
  }
}

export interface DiskProjectionStore extends ProjectionStore {
  /** Drop these footer / array-metadata entries from memory and disk. */
  forgetJson(keys: readonly CacheKey[]): void;
}

export interface MemoryProjectionStore extends ProjectionStore {
  /** Drop these footer / array-metadata entries. */
  forgetJson(keys: readonly CacheKey[]): void;
}

/** A store that never touches disk, for what is read from a downloaded copy. */
export function memoryProjectionStore(): MemoryProjectionStore {
  const memory = new MemoryBytes();
  const core = new MemoryJsonCache("public");
  return {
    ...projectionsOver(
      (name) => memory.get(name),
      (name, bytes) => memory.put(name, bytes),
    ),
    jsonCache: () => core,
    forgetJson(keys) {
      for (const key of keys) core.delete(key);
    },
  };
}

/** The projection reads and writes over a byte store. */
function projectionsOver(
  get: (name: string) => Uint8Array | undefined,
  put: (name: string, bytes: Uint8Array) => void,
): Omit<ProjectionStore, "jsonCache"> {
  const jsonName = (key: CacheKey) => `${NAMESPACE}/json/${keyPath(key)}`;
  const binName = (key: CacheKey) => `${NAMESPACE}/bin/${keyPath(key)}`;
  return {
    async readJson(key): Promise<RawJsonReadResult> {
      const bytes = get(jsonName(key));
      if (!bytes) return { status: "miss" };
      try {
        return { status: "hit", value: JSON.parse(new TextDecoder().decode(bytes)) };
      } catch {
        return { status: "miss" };
      }
    },
    writeJson(key, value) {
      let text: string | undefined;
      try {
        text = JSON.stringify(value);
      } catch {
        return;
      }
      if (text !== undefined) put(jsonName(key), new TextEncoder().encode(text));
    },
    async readBinary(key) {
      const bytes = get(binName(key));
      if (!bytes) return { status: "miss" };
      // The content type, a newline, then the bytes.
      const newline = bytes.indexOf(10);
      if (newline < 0) return { status: "miss" };
      const contentType = new TextDecoder().decode(bytes.subarray(0, newline));
      return {
        status: "hit",
        bytes: bytes.subarray(newline + 1),
        contentType: contentType === "" ? null : contentType,
      };
    },
    writeBinary(key, bytes, contentType) {
      const head = new TextEncoder().encode(`${contentType}\n`);
      const out = new Uint8Array(head.length + bytes.length);
      out.set(head, 0);
      out.set(bytes, head.length);
      put(binName(key), out);
    },
  };
}

export function diskProjectionStore(
  disk: DiskCache,
  log: (line: string) => void = (line) => console.error(line),
): DiskProjectionStore {
  const memory = new MemoryBytes();
  // A refused directory is reported by the disk cache itself, once; a zero limit is said here.
  // Either way the memory copy below keeps this process from re-deriving what it just derived.
  if (!disk.enabled) {
    log(
      "[nemar mcp] the disk cache is turned off; recordings and events are cached in memory for this session only",
    );
  }
  const get = (name: string): Uint8Array | undefined => {
    const held = memory.get(name);
    if (held) return held;
    const stored = disk.get(name);
    if (stored) memory.put(name, stored);
    return stored;
  };
  const put = (name: string, bytes: Uint8Array): void => {
    memory.put(name, bytes);
    disk.put(name, bytes);
  };
  const coreMemory = new MemoryJsonCache("public");
  const coreCache: JsonCache = new TieredJsonCache(coreMemory, disk, NAMESPACE);

  return {
    ...projectionsOver(get, put),
    jsonCache: () => coreCache,
    forgetJson(keys) {
      for (const key of keys) {
        coreMemory.delete(key);
        disk.delete(diskJsonKey(NAMESPACE, key));
      }
    },
  };
}
