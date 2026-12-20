/**
 * `.nemar/manifest.json`: what was asked for (`selection`), a summary per store, and a `status`
 * measured against the selection.
 *
 * The manifest is the completion signal while a download runs. In Zarr v3 a missing chunk or
 * shard reads as `fill_value`, not as an error, so reading a store mid-download silently
 * returns zeros and atomic renames alone do not make processing safe:
 *  - `level0_complete` is set once every selected level-0 object of a store is in place and its
 *    records are written;
 *  - `state: "complete"` once every selected object of the store is.
 * A flag never claims more than is on disk: it is written only after the renames and the
 * records. **Invalidation comes before repair**: the moment any check finds an object of a flagged
 * store missing, wrong or newer than its index, {@link ManifestWriter.invalidate} clears the
 * flags and WAITS for the manifest to be written; only then does the downloader fetch the
 * replacement. A bad level-0 object (or a `zarr.json` on the path to level 0) clears both flags,
 * a bad view object only `complete`.
 *
 * Writes are immediate and atomic. While one is running, changes made meanwhile are written
 * together by the next one, so a run over thousands of stores does not rewrite a large manifest
 * for every flag, and a caller that awaits {@link ManifestWriter.commit} still knows its change
 * is on disk when it resumes.
 */

import {
  type DownloadManifest,
  MANIFEST_FORMAT,
  MANIFEST_FORMAT_VERSION,
  MANIFEST_PATH,
  type ManifestStatus,
} from "../../../shared/contract/zarr-download.js";
import { writeJsonAtomic } from "./fs-safe.js";
import type { DamageScope } from "./types.js";

export type StoreSummary = DownloadManifest["stores"][number];
export type ManifestSelection = DownloadManifest["selection"];

export interface ManifestInit {
  datasetId: string;
  versionId: string;
  updated_utc: string;
  source_commit: string;
  selection: ManifestSelection;
  /** The manifest of an earlier run of this version: its summaries and any field a newer
   *  writer added (such as `superseded_by`) carry over. */
  previous: DownloadManifest | null;
}

const KNOWN = new Set([
  "format",
  "format_version",
  "dataset_id",
  "version_id",
  "updated_utc",
  "source_commit",
  "status",
  "selection",
  "stores",
]);

export class ManifestWriter {
  private readonly summaries = new Map<string, StoreSummary>();
  private readonly extras: Record<string, unknown> = {};
  private missingRecordings = 0;
  private requested = 0;
  private written = 0;
  private inflight: Promise<void> | null = null;

  constructor(
    private readonly versionDir: string,
    private readonly init: ManifestInit,
    private readonly platform: NodeJS.Platform,
  ) {
    for (const s of init.previous?.stores ?? []) this.summaries.set(s.zarr, { ...s });
    for (const [k, v] of Object.entries(init.previous ?? {})) {
      if (!KNOWN.has(k)) this.extras[k] = v;
    }
  }

  get(zarr: string): StoreSummary | undefined {
    return this.summaries.get(zarr);
  }

  /** True while the manifest claims anything about the store's completeness. */
  isFlagged(zarr: string): boolean {
    const s = this.summaries.get(zarr);
    return s?.state === "complete" || s?.level0_complete === true;
  }

  /** Create or change a store's summary in memory; {@link commit} writes it. */
  update(zarr: string, patch: Partial<Omit<StoreSummary, "zarr">>): void {
    const current = this.summaries.get(zarr) ?? {
      zarr,
      object_count: 0,
      bytes: 0,
      state: "pending" as const,
    };
    const next: StoreSummary = { ...current, ...patch, zarr };
    for (const [k, v] of Object.entries(next)) if (v === undefined) delete next[k];
    this.summaries.set(zarr, next);
  }

  /** Recordings the index lists under `failures` or `pending` that the selection covers. */
  setMissingRecordings(count: number): void {
    this.missingRecordings = count;
  }

  /** The kept level got deeper than this folder's recorded one: no store is `complete` any
   *  more (`level0_complete` stays). The caller commits before any work. */
  demoteComplete(): void {
    for (const [z, s] of this.summaries) {
      if (s.state === "complete") this.summaries.set(z, { ...s, state: "in_progress" });
    }
  }

  /** The status, measured against the selection (see the module doc of the contract). */
  status(): ManifestStatus {
    const selected = this.init.selection.stores.map((z) => this.summaries.get(z));
    if (selected.some((s) => s?.state === "inconsistent")) return "inconsistent";
    if (selected.some((s) => s?.state !== "complete")) return "in_progress";
    return this.missingRecordings > 0 ? "partial" : "complete";
  }

  document(): DownloadManifest {
    const { init } = this;
    // Summaries of stores outside this selection are kept as they were.
    const ordered = [
      ...init.selection.stores.flatMap((z) => this.summaries.get(z) ?? []),
      ...[...this.summaries.values()].filter((s) => !init.selection.stores.includes(s.zarr)),
    ];
    return {
      ...this.extras,
      format: MANIFEST_FORMAT,
      format_version: MANIFEST_FORMAT_VERSION,
      dataset_id: init.datasetId,
      version_id: init.versionId,
      updated_utc: init.updated_utc,
      source_commit: init.source_commit,
      status: this.status(),
      selection: init.selection,
      stores: ordered,
    } as DownloadManifest;
  }

  /**
   * Write the manifest, with every change made before this call, and resolve when it is on
   * disk. Changes made while a write runs go out together in the next one.
   */
  async commit(): Promise<void> {
    const target = ++this.requested;
    while (this.written < target) {
      if (this.inflight) {
        await this.inflight.catch(() => undefined);
        continue;
      }
      const upTo = this.requested;
      const write = writeJsonAtomic(this.versionDir, MANIFEST_PATH, this.document(), this.platform);
      this.inflight = write.then(() => {
        this.written = upTo;
      });
      try {
        await this.inflight;
      } finally {
        this.inflight = null;
      }
    }
  }

  /**
   * A check found something wrong with `zarr`: clear what the manifest claims about it and wait
   * until that is written. A no-op, and no write, for a store the manifest does not flag.
   */
  async invalidate(zarr: string, scope: DamageScope): Promise<void> {
    if (!this.isFlagged(zarr)) return;
    this.update(
      zarr,
      scope === "level0"
        ? { state: "in_progress", level0_complete: false }
        : { state: "in_progress" },
    );
    await this.commit();
  }
}
