/**
 * The per-store object records (`.nemar/stores/<zarr>.json`): what was verified, how, and the
 * size and mtime resume trusts. A record is written AFTER the rename of the object it describes,
 * so a file renamed but not yet recorded is simply re-hashed on resume (ADR 0196 decision 5), and
 * writing is debounced to at most once a second per store, and once more at the end of the
 * store, so a store of thousands of objects does not rewrite its file for each one.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MANIFEST_FORMAT_VERSION,
  STORE_RECORDS_FORMAT,
  type StoreObjectRecord,
  ZarrManifestVersionError,
  parseStoreRecords,
  storeRecordsPath,
} from "../../../shared/contract/zarr-download.js";
import { writeJsonAtomic } from "./fs-safe.js";

export const DEFAULT_RECORD_FLUSH_MS = 1000;

export class StoreRecordSet {
  private readonly map = new Map<string, StoreObjectRecord>();
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<void> = Promise.resolve();
  private closed = false;
  /** True when a records file was there and could not be used (the objects are re-hashed). */
  unreadable = false;

  constructor(
    private readonly versionDir: string,
    readonly zarr: string,
    private readonly platform: NodeJS.Platform,
    private readonly flushMs: number = DEFAULT_RECORD_FLUSH_MS,
  ) {}

  /** Read the store's records file. A file written by a newer nemar throws
   *  {@link ZarrManifestVersionError}; any other unreadable file leaves the set empty. */
  static load(
    versionDir: string,
    zarr: string,
    platform: NodeJS.Platform,
    flushMs?: number,
  ): StoreRecordSet {
    const set = new StoreRecordSet(versionDir, zarr, platform, flushMs);
    const path = join(versionDir, storeRecordsPath(zarr));
    if (!existsSync(path)) return set;
    try {
      const parsed = parseStoreRecords(JSON.parse(readFileSync(path, "utf8")));
      if (parsed.zarr !== zarr) throw new Error("records of another store");
      for (const record of parsed.objects) set.map.set(record.key, record);
    } catch (err) {
      if (err instanceof ZarrManifestVersionError) throw err;
      set.map.clear();
      set.unreadable = true;
    }
    return set;
  }

  get(key: string): StoreObjectRecord | undefined {
    return this.map.get(key);
  }

  get size(): number {
    return this.map.size;
  }

  /** Bytes of the objects that are recorded. */
  totalBytes(): number {
    let total = 0;
    for (const r of this.map.values()) total += r.size;
    return total;
  }

  /** Record an object and schedule a write. */
  set(record: StoreObjectRecord): void {
    this.map.set(record.key, record);
    this.dirty = true;
    if (this.timer === undefined && !this.closed) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.flush().catch(() => undefined);
      }, this.flushMs);
      // A pending write must not keep a finished process alive.
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  /** The run is over (its lock is about to go): schedule no more writes, drop the pending one
   *  (what is unwritten is re-hashed on resume) and wait for a write already running. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.chain.catch(() => undefined);
  }

  /** Forget a record (its file was found bad and removed). */
  delete(key: string): void {
    if (this.map.delete(key)) this.dirty = true;
  }

  /** Write now if anything changed, and wait for any write already running. */
  flush(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.chain = this.chain.then(async () => {
      if (!this.dirty) return;
      this.dirty = false;
      const objects = [...this.map.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
      try {
        await writeJsonAtomic(this.versionDir, storeRecordsPath(this.zarr), {
          format: STORE_RECORDS_FORMAT,
          format_version: MANIFEST_FORMAT_VERSION,
          zarr: this.zarr,
          objects,
        });
      } catch (err) {
        this.dirty = true;
        throw err;
      }
    });
    // A failed write is reported to the caller that waits; the chain itself carries on.
    const done = this.chain;
    this.chain = this.chain.catch(() => undefined);
    return done;
  }
}
