/**
 * How big a run is, before it starts (ADR 0185 decision 4), as two figures kept apart:
 *  - **fetch bytes**: what this run will download (the 50 GB confirmation reads this);
 *  - **disk bytes**: what it will add to the disk (the free-space check reads this): fetch bytes,
 *    plus reused files that must be COPIED because hard links do not work, plus working space
 *    (at most `jobs` times the largest object, in `.nemar/tmp/`).
 *
 * The cheap figure is a bound. `maxStoredBytesForArray` (shared/contract) gives a strict upper
 * bound per chunk from the codec chain, so {@link boundBytes} needs no request beyond the
 * documents the plan fetched anyway and one HEAD for `events.parquet`. Only when the bound
 * cannot settle the prompt or the space check, {@link estimateSize} measures a sample: at most
 * {@link HEAD_BUDGET} HEAD requests whatever the store count, stratified by kind of object
 * (level 0 and each view level compress differently, and level 0 is most of the bytes) and
 * spread across each recording's timeline and across stores, so flat stretches and artefacts are
 * represented. The estimate per stratum is the measured size over the bound of the sampled
 * chunks, scaled to the stratum's bound; it is never above the bound.
 *
 * The hard-link probe is a hint for planning only: a link can still fail after it passed
 * (link-count limits, quotas, a store directory on another filesystem), which PR 3.3 handles
 * link by link.
 */

import { randomUUID } from "node:crypto";
import { linkSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { TMP_DIR, prepareDestination } from "./fs-safe.js";
import type { PlannedObject } from "./types.js";

/** HEAD requests an estimate may make in total, whatever the number of stores. */
export const HEAD_BUDGET = 256;
/** The fewest samples of a stratum that has objects. */
export const MIN_SAMPLES_PER_STRATUM = 8;
/** Fetch bytes above which a run needs confirmation. */
export const CONFIRM_FETCH_BYTES = 50 * 1000 ** 3;

export interface StratumReport {
  stratum: string;
  objects: number;
  boundBytes: number | null;
  sampled: number;
  estimateBytes: number | null;
}

export interface SizeReport {
  /** Strict upper bound of what this run fetches, or null when some array has no bound. */
  fetchBytesMax: number | null;
  /** The sampled estimate of the same, or null when no sampling was needed (or possible). */
  fetchBytesEstimate: number | null;
  diskBytesMax: number | null;
  diskBytesEstimate: number | null;
  /** Bytes of reused files that must be copied because hard links are unavailable. */
  copiedBytes: number;
  availableBytes: number | null;
  sampled: boolean;
  headRequests: number;
  /** Arrays with no bound (unrecognised codecs), for the report line. */
  unboundedArrays: string[];
  strata: StratumReport[];
}

/** Free bytes for an unprivileged user on the filesystem holding `path`, or null. */
export function freeBytesOf(path: string): number | null {
  try {
    const s = statfsSync(path);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

export interface SizeInputs {
  /** Chunk objects this run has to fetch (those not already on disk with a trusted record). */
  todo: PlannedObject[];
  /** Exact bytes of `index.json`, every `zarr.json` and `events.parquet`. */
  metadataBytes: number;
  jobs: number;
  availableBytes: number | null;
  /** Reused files of a previous version: how many bytes, and whether links work. */
  reused?: { bytes: number; linksWork: boolean };
}

/** Sum of the chunk bounds, or null when any one is unknown. */
export function boundBytes(todo: PlannedObject[]): number | null {
  let total = 0;
  for (const o of todo) {
    if (o.bound === null) return null;
    total += o.bound;
  }
  return total;
}

function copiedBytes(inputs: SizeInputs): number {
  return inputs.reused && !inputs.reused.linksWork ? inputs.reused.bytes : 0;
}

function workingSpace(inputs: SizeInputs, largest: number): number {
  return inputs.jobs * largest;
}

/** The bound figures of a run, with no request. */
export function sizeBound(inputs: SizeInputs): SizeReport {
  const chunks = boundBytes(inputs.todo);
  const largest = Math.max(0, ...inputs.todo.map((o) => o.bound ?? 0));
  const fetchMax = chunks === null ? null : inputs.metadataBytes + chunks;
  const copied = copiedBytes(inputs);
  return {
    fetchBytesMax: fetchMax,
    fetchBytesEstimate: null,
    diskBytesMax: fetchMax === null ? null : fetchMax + copied + workingSpace(inputs, largest),
    diskBytesEstimate: null,
    copiedBytes: copied,
    availableBytes: inputs.availableBytes,
    sampled: false,
    headRequests: 0,
    unboundedArrays: [],
    strata: [],
  };
}

/** Whether the bound alone settles the prompt and the space check (no sampling needed). */
export function boundSettles(report: SizeReport): boolean {
  if (report.fetchBytesMax === null || report.diskBytesMax === null) return false;
  if (report.fetchBytesMax >= CONFIRM_FETCH_BYTES) return false;
  return report.availableBytes === null || report.diskBytesMax <= report.availableBytes;
}

/** Spread `budget` samples over strata: at least `MIN_SAMPLES_PER_STRATUM` each (never more than
 *  the stratum has), the rest in proportion to `weight`. The total never exceeds `budget`. */
export function allocateSamples(
  strata: Array<{ count: number; weight: number }>,
  budget: number = HEAD_BUDGET,
): number[] {
  const floor = Math.min(MIN_SAMPLES_PER_STRATUM, Math.floor(budget / Math.max(1, strata.length)));
  const take = strata.map((s) => Math.min(s.count, floor));
  let left = budget - take.reduce((a, b) => a + b, 0);
  for (;;) {
    const open = strata.map((s, i) => ({ i, room: s.count - (take[i] as number), w: s.weight }));
    const eligible = open.filter((o) => o.room > 0);
    const weight = eligible.reduce((a, o) => a + o.w, 0);
    if (left <= 0 || eligible.length === 0) break;
    let given = 0;
    for (const o of eligible) {
      const share =
        weight > 0 ? Math.floor((left * o.w) / weight) : Math.floor(left / eligible.length);
      const add = Math.min(o.room, share);
      take[o.i] = (take[o.i] as number) + add;
      given += add;
    }
    if (given === 0) {
      // Rounding left a remainder: hand it out one at a time, heaviest first.
      for (const o of eligible.sort((a, b) => b.w - a.w)) {
        if (given >= left) break;
        take[o.i] = (take[o.i] as number) + 1;
        given++;
      }
    }
    left -= given;
  }
  return take;
}

/** `k` objects spread evenly over `objects` ordered by timeline position, then by store. */
export function pickSpread<T extends { position: number }>(objects: T[], k: number): T[] {
  if (k >= objects.length) return [...objects];
  // Objects at the same timeline position come from different stores (or arrays); a fixed
  // pseudo-random order among them makes the evenly spaced picks cover different stores at
  // different positions, instead of the same few at every position.
  const scatter = (i: number): number => Math.imul(i + 1, 2654435761) >>> 0;
  const ordered = objects
    .map((o, i) => ({ o, i }))
    .sort((a, b) => a.o.position - b.o.position || scatter(a.i) - scatter(b.i))
    .map((x) => x.o);
  const picked: T[] = [];
  for (let i = 0; i < k; i++)
    picked.push(ordered[Math.floor(((i + 0.5) * ordered.length) / k)] as T);
  return picked;
}

export interface EstimateOptions {
  /** The stored size of one object, or null when it cannot be read (HEAD). */
  headSize: (object: PlannedObject) => Promise<number | null>;
  concurrency: number;
  budget?: number;
}

/** Run `fn` over `items`, `concurrency` at a time. */
async function pool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
      while (next < items.length) await fn(items[next++] as T);
    }),
  );
}

/**
 * The estimate of a run's fetch bytes, added to a bound report. Samples are HEADed
 * `concurrency` at a time, at most `budget` (256) in all.
 */
export async function estimateSize(
  inputs: SizeInputs,
  bound: SizeReport,
  options: EstimateOptions,
): Promise<SizeReport> {
  const groups = new Map<string, PlannedObject[]>();
  for (const o of inputs.todo) {
    const list = groups.get(o.stratum);
    if (list) list.push(o);
    else groups.set(o.stratum, [o]);
  }
  const strata = [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const weights = strata.map(([, objs]) => {
    const total = boundBytes(objs);
    return total === null ? objs.length : total;
  });
  const takes = allocateSamples(
    strata.map(([, objs], i) => ({ count: objs.length, weight: weights[i] as number })),
    options.budget ?? HEAD_BUDGET,
  );

  let heads = 0;
  const reports: StratumReport[] = [];
  let estimated = inputs.metadataBytes;
  let known = true;
  for (const [i, [stratum, objs]] of strata.entries()) {
    const picks = pickSpread(objs, takes[i] as number);
    const sizes: Array<{ object: PlannedObject; size: number }> = [];
    heads += picks.length;
    await pool(picks, options.concurrency, async (object) => {
      const size = await options.headSize(object);
      if (size !== null) sizes.push({ object, size });
    });
    const stratumBound = boundBytes(objs);
    let estimate: number | null;
    if (sizes.length === 0) {
      estimate = stratumBound;
    } else if (stratumBound === null) {
      // No bound: the mean sampled size, scaled by the number of objects.
      estimate = (sizes.reduce((a, s) => a + s.size, 0) / sizes.length) * objs.length;
    } else {
      const sampledBound = sizes.reduce((a, s) => a + (s.object.bound as number), 0);
      const measured = sizes.reduce((a, s) => a + s.size, 0);
      estimate =
        sampledBound > 0
          ? Math.min(stratumBound, (measured / sampledBound) * stratumBound)
          : stratumBound;
    }
    if (estimate === null) known = false;
    else estimated += estimate;
    reports.push({
      stratum,
      objects: objs.length,
      boundBytes: stratumBound,
      sampled: sizes.length,
      estimateBytes: estimate === null ? null : Math.round(estimate),
    });
  }
  const largest = Math.max(0, ...inputs.todo.map((o) => o.bound ?? 0));
  const fetchEstimate = known ? Math.round(estimated) : null;
  return {
    ...bound,
    fetchBytesEstimate: fetchEstimate,
    diskBytesEstimate:
      fetchEstimate === null
        ? null
        : fetchEstimate + copiedBytes(inputs) + workingSpace(inputs, largest),
    sampled: true,
    headRequests: heads,
    strata: reports,
  };
}

/** Plain-words byte count: `120 GB`, `1.2 GB`, `340 MB`. Decimal units, like a disk label. */
export function formatBytes(bytes: number): string {
  const units = ["B", "kB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  const digits = value >= 100 || unit === 0 ? 0 : value >= 10 ? 1 : 2;
  const text = value.toFixed(digits);
  return `${text.includes(".") ? text.replace(/\.?0+$/, "") : text} ${units[unit]}`;
}

/** The report's plain lines (the same numbers are in `--json`): the estimate is left out when no
 *  sampling was needed, the maximum says why when it cannot be computed. */
export function formatSizeReport(report: SizeReport): string[] {
  const lines: string[] = [];
  if (report.fetchBytesEstimate !== null) {
    lines.push(`Estimated download: ${formatBytes(report.fetchBytesEstimate)}`);
  }
  lines.push(
    report.fetchBytesMax === null
      ? `Maximum based on codec bounds: unknown (unrecognised codec in ${report.unboundedArrays[0] ?? "an array"})`
      : `Maximum based on codec bounds: ${formatBytes(report.fetchBytesMax)}`,
  );
  lines.push(
    `Available disk space: ${report.availableBytes === null ? "unknown" : formatBytes(report.availableBytes)}`,
  );
  if (report.copiedBytes > 0) {
    lines.push(`Copied from the previous version: ${formatBytes(report.copiedBytes)}`);
  }
  return lines;
}

/** Create a hard link: the seam the tests and PR 3.3 replace to simulate a link that fails. */
export type LinkFunction = (existing: string, created: string) => void;

/**
 * Do hard links work between two version folders? A scratch file under `fromVersion`'s
 * `.nemar/tmp/` is linked into `toVersion`'s `.nemar/tmp/`, and both are removed. A hint for
 * planning, not a guarantee (see the module doc).
 */
export function probeHardLinks(
  fromVersion: string,
  toVersion: string,
  link: LinkFunction = linkSync,
): { works: true } | { works: false; error: string } {
  const source = prepareDestination(fromVersion, `${TMP_DIR}/probe-${randomUUID()}`, "linux");
  const target = prepareDestination(toVersion, `${TMP_DIR}/probe-${randomUUID()}`, "linux");
  try {
    writeFileSync(source, "link probe");
    link(source, target);
    return { works: true };
  } catch (err) {
    return { works: false, error: (err as { code?: string }).code ?? "unknown error" };
  } finally {
    rmSync(source, { force: true });
    rmSync(target, { force: true });
  }
}
