/**
 * The version folders of a dataset (`<datasetDir>/zarr/<version>/`) and what is decided across
 * them (ADR 0196 decision 6, plan 3.3): which one a run continues, what a recorded selection
 * is, which old versions `--prune` may delete and how much space that frees, and how a version
 * is retired. Everything here reads; only {@link retireVersion} and {@link cleanRetired} write,
 * and only under the dataset's download lock.
 */

import {
  type Stats,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
} from "node:fs";
import { join } from "node:path";
import {
  type DownloadManifest,
  MANIFEST_PATH,
  VERSION_ID_RE,
  ZarrManifestVersionError,
  parseDownloadManifest,
} from "../../../shared/contract/zarr-download.js";
import { parseZarrLinks } from "../../../shared/contract/zarr-links.js";
import { versionDirOf, zarrDirOf } from "../zarr-copy/layout.js";
import { removeTreeWithRetry } from "./fs-safe.js";
import type { RunSelection } from "./plan.js";

export const FILTER_KEYS = ["subjects", "sessions", "tasks", "runs", "datatypes"] as const;

/** The version ids under `<datasetDir>/zarr/`, oldest first (the id starts with its time). */
export function listLocalVersions(datasetDir: string): string[] {
  const zarrDir = zarrDirOf(datasetDir);
  if (!existsSync(zarrDir)) return [];
  return readdirSync(zarrDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && VERSION_ID_RE.test(e.name))
    .map((e) => e.name)
    .sort();
}

export type ManifestRead =
  | { kind: "ok"; manifest: DownloadManifest }
  | { kind: "missing" }
  | { kind: "unreadable" }
  | { kind: "newer"; message: string };

/** Read a version's manifest without writing anything. */
export function readManifest(versionDir: string): ManifestRead {
  const path = join(versionDir, MANIFEST_PATH);
  if (!existsSync(path)) return { kind: "missing" };
  try {
    return { kind: "ok", manifest: parseDownloadManifest(JSON.parse(readFileSync(path, "utf8"))) };
  } catch (err) {
    if (err instanceof ZarrManifestVersionError) return { kind: "newer", message: err.message };
    return { kind: "unreadable" };
  }
}

// ---------------------------------------------------------------------------
// Selections
// ---------------------------------------------------------------------------

/** What a selection says, in a form two selections can be compared in. */
export interface SelectionShape {
  filters: Record<string, string>;
  prefixes: string[];
  /** Store paths named directly (library callers; no command sets them today). */
  stores: string[];
  level0Only: boolean;
  metadataOnly: boolean;
}

function normalFilters(filters: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FILTER_KEYS) {
    const v = filters[name];
    if (typeof v === "string" && v.trim() !== "") out[name] = v.trim();
  }
  return out;
}

/** The prefixes a manifest recorded: its own list, or the ones its links stand for. */
function recordedPrefixes(selection: DownloadManifest["selection"]): string[] {
  const own = (selection as { prefixes?: unknown }).prefixes;
  if (Array.isArray(own)) return own.filter((p): p is string => typeof p === "string");
  if (selection.links && selection.links.length > 0) {
    try {
      return parseZarrLinks(selection.links).prefixes;
    } catch {
      return [];
    }
  }
  return [];
}

export function shapeOfRun(
  selection: RunSelection,
  level0Only: boolean,
  metadataOnly: boolean,
): SelectionShape {
  return {
    filters: normalFilters(selection.filters as Record<string, unknown>),
    prefixes: selection.prefixes ?? [],
    stores: selection.stores ?? [],
    level0Only,
    metadataOnly,
  };
}

/** True when the user named any recording, filter or level: a plain `--resume` names none. */
export function selectionGiven(shape: SelectionShape): boolean {
  return (
    Object.keys(shape.filters).length > 0 ||
    shape.prefixes.length > 0 ||
    shape.stores.length > 0 ||
    shape.level0Only ||
    shape.metadataOnly
  );
}

/** True when the user named recordings (filters, paths, links or stores); a level flag alone does not. */
export function namesRecordings(shape: SelectionShape): boolean {
  return (
    Object.keys(shape.filters).length > 0 || shape.prefixes.length > 0 || shape.stores.length > 0
  );
}

export function sameSelection(a: SelectionShape, b: SelectionShape): boolean {
  const sortedPrefixes = (p: string[]): string => JSON.stringify([...p].sort());
  return (
    JSON.stringify(Object.entries(a.filters).sort()) ===
      JSON.stringify(Object.entries(b.filters).sort()) &&
    sortedPrefixes(a.prefixes) === sortedPrefixes(b.prefixes) &&
    sortedPrefixes(a.stores) === sortedPrefixes(b.stores) &&
    a.level0Only === b.level0Only &&
    a.metadataOnly === b.metadataOnly
  );
}

/** The selections a manifest stands for: one, or the parts of a union (`selection.parts`, written
 *  when a plain re-run added to an earlier selection). Each is re-resolved by the caller. */
export function runSelectionOfManifest(manifest: DownloadManifest): {
  selections: RunSelection[];
  level0Only: boolean;
  metadataOnly: boolean;
} {
  const s = manifest.selection;
  const one = (
    filters: unknown,
    prefixes: unknown,
    links: unknown,
    stores?: unknown,
  ): RunSelection => {
    const f = normalFilters((filters ?? {}) as Record<string, unknown>);
    const p = Array.isArray(prefixes)
      ? prefixes.filter((x): x is string => typeof x === "string")
      : [];
    const l = Array.isArray(links) ? links.filter((x): x is string => typeof x === "string") : [];
    const st = Array.isArray(stores)
      ? stores.filter((x): x is string => typeof x === "string")
      : [];
    return {
      filters: f as RunSelection["filters"],
      ...(st.length > 0 ? { stores: st } : {}),
      ...(p.length > 0 ? { prefixes: p } : {}),
      ...(l.length > 0 ? { links: l } : {}),
    };
  };
  const parts = (s as { parts?: unknown }).parts;
  const selections =
    Array.isArray(parts) && parts.length > 0
      ? parts.map(
          (x: { filters?: unknown; prefixes?: unknown; links?: unknown; stores?: unknown }) =>
            one(x.filters, x.prefixes, x.links, x.stores),
        )
      : [one(s.filters, recordedPrefixes(s), s.links)];
  return { selections, level0Only: s.level0_only, metadataOnly: s.metadata_only === true };
}

/** The shapes of every part of a manifest's selection (for `--resume`'s comparison). */
export function shapesOfManifest(manifest: DownloadManifest): SelectionShape[] {
  const r = runSelectionOfManifest(manifest);
  return r.selections.map((sel) => shapeOfRun(sel, r.level0Only, r.metadataOnly));
}

export const isWhole = (sel: RunSelection): boolean =>
  Object.keys(normalFilters(sel.filters as Record<string, unknown>)).length === 0 &&
  (sel.prefixes ?? []).length === 0 &&
  (sel.stores ?? []).length === 0;

/**
 * What a plain re-run asks for: the union of the recorded selection and the one given. A part
 * that names nothing is the whole dataset, so the union is then everything.
 */
export function unionSelections(recorded: RunSelection[], given: RunSelection): RunSelection[] {
  if (isWhole(given)) return [given];
  const whole = recorded.find(isWhole);
  if (whole) return [whole];
  const keyOf = (sel: RunSelection): string =>
    JSON.stringify([
      Object.entries(normalFilters(sel.filters as Record<string, unknown>)).sort(),
      [...(sel.prefixes ?? [])].sort(),
      [...(sel.stores ?? [])].sort(),
    ]);
  const seen = new Set<string>([keyOf(given)]);
  // The given part is always the last one, and the very object the caller passed, so a part
  // that was typed on this command line is told apart from a recorded one.
  const kept = recorded.filter((sel) => {
    const key = keyOf(sel);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return [...kept, given];
}

/** A level choice widens and never narrows: full beats level-0-only, which beats no-data. */
export function widenLevel(
  a: { level0Only: boolean; metadataOnly: boolean },
  b: { level0Only: boolean; metadataOnly: boolean },
): { level0Only: boolean; metadataOnly: boolean } {
  const depth = (x: typeof a) => (x.metadataOnly ? 0 : x.level0Only ? 1 : 2);
  const d = Math.max(depth(a), depth(b));
  return { level0Only: d === 1, metadataOnly: d === 0 };
}

/** How much of a recording a version holds: nothing but metadata < level 0 < everything. */
const depthOf = (level0Only: boolean, metadataOnly: boolean): number =>
  metadataOnly ? 0 : level0Only ? 1 : 2;

// ---------------------------------------------------------------------------
// Prune
// ---------------------------------------------------------------------------

export interface PruneVerdict {
  version: string;
  dir: string;
  /** True when deleting it is allowed; otherwise `reason` says why it is kept. */
  deletable: boolean;
  reason?: string;
}

/**
 * May `old` be deleted, now that `fresh` (the new version, which the caller has checked is
 * `complete`) exists? Only when `fresh` covers it: every store of `old` that is still in the
 * new index is in the new selection, at the same depth or deeper. Stores no longer in the new
 * index do not block.
 */
export function pruneVerdict(
  old: { version: string; dir: string; read: ManifestRead },
  fresh: { manifest: DownloadManifest; indexStores: Set<string> },
  newVersion: string,
): PruneVerdict {
  const base = { version: old.version, dir: old.dir };
  if (old.read.kind === "newer") {
    return { ...base, deletable: false, reason: `its manifest ${old.read.message}` };
  }
  if (old.read.kind !== "ok") {
    return {
      ...base,
      deletable: false,
      reason: "its manifest is missing or unreadable, so what it holds cannot be compared",
    };
  }
  const m = old.read.manifest;
  const held = new Set([...m.selection.stores, ...m.stores.map((s) => s.zarr)]);
  const inNew = new Set(fresh.manifest.selection.stores);
  const missing = [...held].filter((z) => fresh.indexStores.has(z) && !inNew.has(z));
  if (missing.length > 0) {
    return {
      ...base,
      deletable: false,
      reason: `${missing.length} recordings in ${old.version} are not in the new version ${newVersion}; run \`--update\` without filters to bring them over, then \`--prune\``,
    };
  }
  const oldDepth = depthOf(m.selection.level0_only, m.selection.metadata_only === true);
  const newDepth = depthOf(
    fresh.manifest.selection.level0_only,
    fresh.manifest.selection.metadata_only === true,
  );
  if (newDepth < oldDepth) {
    return {
      ...base,
      deletable: false,
      reason: `${old.version} holds ${oldDepth === 2 ? "the downsampled views" : "level-0 data"} that the new version ${newVersion} does not (it was downloaded with ${newDepth === 0 ? "--no-data" : "--level0-only"}); run \`--update\` without that option, then \`--prune\``,
    };
  }
  return { ...base, deletable: true };
}

export interface FreedSpace {
  /** Bytes each version frees when all the given versions are deleted together. */
  perVersion: Map<string, number>;
  total: number;
}

function walkFiles(dir: string, visit: (path: string, st: Stats) => void): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(path, visit);
    else if (entry.isFile()) {
      try {
        visit(path, lstatSync(path));
      } catch {
        // Gone while we looked: nothing to count.
      }
    }
  }
}

/**
 * The space deleting `dirs` together frees. A file frees its bytes only when every one of its
 * hard links is inside the deleted folders: a file the new version (or any version that stays)
 * shares frees nothing, so it is not counted.
 */
export function freedSpace(dirs: Array<{ version: string; dir: string }>): FreedSpace {
  const perVersion = new Map<string, number>(dirs.map((d) => [d.version, 0]));
  const shared = new Map<string, { size: number; nlink: number; seen: number; version: string }>();
  for (const { version, dir } of dirs) {
    walkFiles(dir, (_path, st) => {
      if (st.nlink <= 1) {
        perVersion.set(version, (perVersion.get(version) ?? 0) + st.size);
        return;
      }
      const id = `${st.dev}:${st.ino}`;
      const entry = shared.get(id);
      if (entry) entry.seen++;
      else shared.set(id, { size: st.size, nlink: st.nlink, seen: 1, version });
    });
  }
  for (const entry of shared.values()) {
    if (entry.seen >= entry.nlink) {
      perVersion.set(entry.version, (perVersion.get(entry.version) ?? 0) + entry.size);
    }
  }
  let total = 0;
  for (const v of perVersion.values()) total += v;
  return { perVersion, total };
}

export const retiredDir = (datasetDir: string): string => join(datasetDir, ".nemar", "retired");

/** Where a version is moved to before it is deleted. */
export function retiredPath(datasetDir: string, version: string, now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:.]/g, "");
  return join(retiredDir(datasetDir), `${version}-${stamp}`);
}

/**
 * Move a version folder to `.nemar/retired/<version>-<timestamp>` in one rename, so it is never
 * half deleted, then delete it. Returns the retired path and whether the delete finished; when
 * it did not (files held open on Windows) the remains stay in `retired/` and the next writing
 * run retries them ({@link cleanRetired}).
 */
export async function retireVersion(
  datasetDir: string,
  version: string,
  platform: NodeJS.Platform,
): Promise<{ retired: string; deleted: boolean; error?: string }> {
  const from = versionDirOf(datasetDir, version);
  mkdirSync(retiredDir(datasetDir), { recursive: true });
  const first = retiredPath(datasetDir, version);
  let retired = first;
  for (let n = 1; existsSync(retired); n++) retired = `${first}-${n}`;
  renameSync(from, retired);
  try {
    await removeTreeWithRetry(retired, platform);
    return { retired, deleted: true };
  } catch (err) {
    return { retired, deleted: false, error: (err as { code?: string }).code ?? "error" };
  }
}

/** Retry the deletion of every folder an earlier prune left in `retired/`. Returns how many
 *  were removed and the paths still there. */
export async function cleanRetired(
  datasetDir: string,
  platform: NodeJS.Platform,
): Promise<{ removed: number; remaining: string[] }> {
  const dir = retiredDir(datasetDir);
  if (!existsSync(dir)) return { removed: 0, remaining: [] };
  let removed = 0;
  const remaining: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    try {
      await removeTreeWithRetry(path, platform);
      removed++;
    } catch {
      remaining.push(path);
    }
  }
  return { removed, remaining };
}
