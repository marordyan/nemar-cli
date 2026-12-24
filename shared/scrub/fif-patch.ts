/**
 * The FIF header scrub (ADR 0159, extending ADR 0085 and ADR 0089): a FIF recording's identifying
 * subject values are replaced IN PLACE, size for size, so every tag keeps its size and its `next`
 * pointer, the tag directory stays valid, and every byte outside the replaced tag data is the
 * original byte.
 *
 * What is replaced is what the FIF reader (`shared/readers/fif.ts`) calls an identifier, found by
 * the reader's own rule functions ({@link locateFifIdentifiers}), each occurrence of a tag on its
 * own:
 *
 * - a first, middle or last name that reads as a name, and a `his_id` that reads as a name: the
 *   tag's data is overwritten with the file's BIDS subject label, cut to the tag's size or padded
 *   with NUL bytes to it; when the label so cut would itself read as a name (an all-letter label
 *   cut to two letters), or the path has no label, or the label is not ISO 8859-1, the data is NUL
 *   bytes only, which no rule reads as anything;
 * - a birthday finer than the year (`FIFF_SUBJ_BIRTH_DAY`, a Julian day as a 32-bit big-endian
 *   integer): set to 1 January of its own year, as ADR 0091 sets a date, so the year, and with it
 *   the age in years, is kept.
 *
 * Sex, hand, weight, height, the numeric id and the comment are never touched by the scrub.
 * Acquisition dates have a separate rule for new recordings. A file with
 * MNE-Python's anonymize marks fires no birthday, so its shifted birthday is left; a file whose
 * subject block fires nothing is left whole.
 *
 * What cannot be done in place is refused with a fixed word, never skipped: a `.fif.gz` (a
 * compressed stream has no byte that is the tag; told by its gzip magic or by its name), a birthday
 * tag that is not a Julian day, tags whose data overlap, and a range that would overwrite any tag
 * header the walk read or inferred (both only from a hostile `next` chain).
 * A read the reader could not finish, or one with a text field the rules read only in part (past the
 * text rules' 4,096 characters), is reported as `incomplete`, exactly as the screen reports it
 * (`fifCoverage`). The caller never vouches it clean.
 *
 * The original tag values stay in memory for planning and proof. The patchers do not log them.
 */

import { type RangeSource, type ReaderIncompleteReason, cachedSource } from "../identifier-readers";
import {
  FIF_BOUNDS,
  FIF_READER_LIMITS,
  type FifDateTag,
  type FifIdentifierTag,
  type FifRead,
  type FifScrubbedField,
  TAG_HEADER_BYTES,
  fifCoverage,
  fifMeasurementDay,
  fifString,
  locateFifIdentifiers,
  readFif,
  readFifHisId,
  readFifName,
  ruleText,
  scanFifHeader,
  stampToIso,
} from "../readers/fif";
import { bidsSubjectLabel } from "../readers/snirf";

/** One run of replacement bytes at a byte position of the file. */
export interface PatchRange {
  offset: number;
  bytes: Uint8Array;
}

export interface CheckedPatchRange extends PatchRange {
  /** Original bytes at the same offset, checked before writing the replacement. */
  original: Uint8Array;
}

interface FifDatePlan {
  ranges: CheckedPatchRange[];
  /** A date or its patch could not be verified. All acquisition dates are left. */
  refused?: true;
}

/** Why a FIF file's identifiers cannot be replaced in place. */
export type FifPatchRefusal =
  | "fif-gzip"
  | "fif-birthday-not-julian"
  | "fif-tag-overlap"
  | "fif-range-covers-tag-header";

/** A `.fif.gz` by its name, in any letter case. */
const GZIP_NAME = /\.fif\.gz$/i;

/** What the scrub would do to one FIF file. */
export interface FifPatchPlan {
  /** The reader stopped short: a file never vouched clean, whatever was found. */
  incomplete?: ReaderIncompleteReason;
  /** The identifier tags found, each with the byte range of its data. */
  tags: FifIdentifierTag[];
  /** One replacement per tag, sorted by offset; empty when nothing fires or the patch is refused. */
  ranges: PatchRange[];
  /** The fields replaced, sorted and unique. */
  fields: FifScrubbedField[];
  /** Set when the tags found cannot be replaced in place. */
  refused?: FifPatchRefusal;
  dates?: FifDatePlan;
  /** A day-level acquisition date was observed, even if the date plan was refused. */
  hasDayPreciseDate?: true;
  /** The original measurement day for birthday screening of a proposed date patch. */
  originalMeasurementDay?: string;
}

/** Julian day number of 1970-01-01 (MNE `_julian_to_date`), as the reader uses it. */
const JULIAN_1970 = 2440588;
const DAY_MS = 86_400_000;

/** The Julian day of 1 January of the year a Julian day falls in (UTC, as the reader reads it). */
export function firstOfYearJulian(julian: number): number {
  const year = new Date((julian - JULIAN_1970) * DAY_MS).getUTCFullYear();
  return Math.round(Date.UTC(year, 0, 1) / DAY_MS) + JULIAN_1970;
}

/** ISO 8859-1 bytes of `text`, or null when a character is outside it. */
function latin1Bytes(text: string): Uint8Array | null {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c > 0xff) return null;
    out[i] = c;
  }
  return out;
}

/** Whether replacement string bytes read as nothing for the field's rule. */
function readsAsNothing(field: FifScrubbedField, bytes: Uint8Array, path: string): boolean {
  const text = ruleText(fifString(bytes));
  return field === "his_id"
    ? readFifHisId(text, path) === "none"
    : readFifName(text, path) === "none";
}

/**
 * The bytes a string tag of `size` bytes gets: the BIDS subject label cut or NUL-padded to the
 * size, or NUL bytes when that would still read as something or there is no usable label.
 */
export function replacementString(field: FifScrubbedField, size: number, path: string): Uint8Array {
  const out = new Uint8Array(size);
  const label = bidsSubjectLabel(path);
  const bytes = label === null ? null : latin1Bytes(label);
  if (bytes === null) return out;
  out.set(bytes.subarray(0, size));
  return readsAsNothing(field, out, path) ? out : new Uint8Array(size);
}

/** A birthday tag's replacement: 1 January of its year, a 32-bit big-endian Julian day. */
function replacementBirthday(julian: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setInt32(0, firstOfYearJulian(julian));
  return out;
}

/** The replacement bytes of the identifier tags of one read; refuses what cannot be in place. */
export function patchOfRead(read: FifRead, path: string): FifPatchPlan {
  const tags = locateFifIdentifiers(read, path);
  const fields = [...new Set(tags.map((t) => t.field))].sort();
  const { incomplete } = fifCoverage(read, path);
  const base = {
    ...(incomplete ? { incomplete } : {}),
    tags,
    fields,
  };
  if (tags.length === 0) return { ...base, ranges: [] };
  if (read.header.gzip !== null || GZIP_NAME.test(path)) {
    return { ...base, ranges: [], refused: "fif-gzip" };
  }
  const ranges: PatchRange[] = [];
  for (const t of tags) {
    if (t.field === "birthday") {
      if (typeof t.value !== "number" || t.size !== 4) {
        return { ...base, ranges: [], refused: "fif-birthday-not-julian" };
      }
      ranges.push({ offset: t.offset, bytes: replacementBirthday(t.value) });
    } else {
      ranges.push({ offset: t.offset, bytes: replacementString(t.field, t.size, path) });
    }
  }
  const checked = checkedRanges(read, ranges);
  return { ...base, ...checked };
}

function checkedRanges<T extends PatchRange>(
  read: FifRead,
  ranges: T[],
): { ranges: T[]; refused?: FifPatchRefusal } {
  ranges.sort((a, b) => a.offset - b.offset);
  const unique: T[] = [];
  for (const r of ranges) {
    const last = unique[unique.length - 1];
    // The same tag reached twice (a `next` chain that loops back) is one range; any other overlap
    // means two tags share bytes, which no writer produces, and is refused.
    if (last && last.offset === r.offset && last.bytes.length === r.bytes.length) continue;
    if (last && r.offset < last.offset + last.bytes.length) {
      return { ranges: [], refused: "fif-tag-overlap" };
    }
    unique.push(r);
  }
  // A replacement that covers a walked or inferred header could change the file's structure.
  const overwritesHeader = unique.some((r) => {
    const covers = (h: number) => h < r.offset + r.bytes.length && h + TAG_HEADER_BYTES > r.offset;
    return (
      read.tagPositions.some(covers) ||
      read.inferredTagRuns.some(({ start, stride, count }) => {
        // Find the first header whose end is past the start of the replacement.
        const index = Math.max(0, Math.floor((r.offset - TAG_HEADER_BYTES - start) / stride) + 1);
        return index < count && covers(start + index * stride);
      })
    );
  });
  if (overwritesHeader) {
    return { ranges: [], refused: "fif-range-covers-tag-header" };
  }
  return { ranges: unique };
}

/** Target seconds, with the UTC clock and any fractional seconds preserved. */
function januarySeconds(tag: FifDateTag): number | null {
  const { seconds, microseconds, secondsBytes } = tag;
  if (tag.bytes === null || !Number.isFinite(seconds)) return null;
  const whole = Math.floor(seconds);
  const iso = stampToIso(whole, microseconds);
  if (iso === null && seconds === 0 && Number.isInteger(microseconds)) return seconds;
  if (
    iso === null ||
    !Number.isInteger(microseconds) ||
    microseconds < 0 ||
    microseconds >= 1_000_000 ||
    (tag.bytes.length > secondsBytes && !Number.isInteger(seconds))
  )
    return null;
  if (iso.endsWith("-01-01")) return seconds;
  const date = new Date(whole * 1000);
  const first = date.setUTCMonth(0, 1) / 1000;
  const fraction = seconds - whole;
  const target = first + fraction;
  if (target - first !== fraction || (secondsBytes === 4 && (target | 0) !== target)) {
    return null;
  }
  return target;
}

/**
 * "A new recording's acquisition dates are set to 1 January of their year, on upload and on
 * import, and nothing already published is changed." Patch only the seconds word of each stamp.
 * Read the proposed file through the same cache as the original, so verification does not fetch
 * the signal or refetch its distant headers. Apply callers check and write only these ranges.
 */
async function datePlanOfRead(
  read: FifRead,
  path: string,
  source: RangeSource,
  scrub: readonly PatchRange[],
): Promise<FifDatePlan> {
  const refused: FifDatePlan = { refused: true, ranges: [] };
  // The tag walk locates the dates independently of how much text the screen's rules read.
  if (read.incomplete) return refused;
  const ranges: CheckedPatchRange[] = [];
  const measured = read.header.measDate?.[0] ?? read.header.measId?.secs;
  let measurementShift = 0;
  const annotationShifts: number[] = [];
  for (const tag of read.dates) {
    const target = januarySeconds(tag);
    if (target === null || tag.bytes === null) return refused;
    if (tag.annotationOrigin) annotationShifts.push(target - tag.seconds);
    else if (tag.seconds === measured) measurementShift = target - tag.seconds;
    if (target === tag.seconds) continue;
    const bytes = new Uint8Array(tag.secondsBytes);
    const view = new DataView(bytes.buffer);
    if (tag.secondsBytes === 4) view.setInt32(0, target);
    else view.setFloat64(0, target);
    ranges.push({ offset: tag.offset, original: tag.bytes.subarray(0, tag.secondsBytes), bytes });
  }
  if (ranges.length === 0) return { ranges };
  // Changing the annotation anchor by a different number of days changes its offset in the raw.
  if (measured !== undefined && annotationShifts.some((shift) => shift !== measurementShift)) {
    return refused;
  }
  if (read.header.gzip !== null || GZIP_NAME.test(path)) return refused;
  const combined = [...scrub, ...ranges];
  if (checkedRanges(read, combined).ranges.length !== combined.length) return refused;
  const proposed: RangeSource = {
    size: source.size,
    read: async (offset, length) =>
      overlayPatchRanges(await source.read(offset, length), offset, ranges),
  };
  const after = await readFif(
    cachedSource(proposed, FIF_READER_LIMITS),
    FIF_READER_LIMITS,
    FIF_BOUNDS,
    true,
  );
  // A malformed next chain may alias another tag's payload without covering its header.
  if (after.incomplete || after.dates.length !== read.dates.length) return refused;
  if (
    read.dates.some((before, i) => {
      const now = after.dates[i];
      return (
        now === undefined ||
        now.offset !== before.offset ||
        now.kind !== before.kind ||
        now.type !== before.type ||
        now.bytes?.length !== before.bytes?.length ||
        now.seconds !== januarySeconds(before) ||
        now.microseconds !== before.microseconds
      );
    })
  )
    return refused;
  return { ranges };
}

/**
 * Read a FIF file through the screen's page cache and limits, and plan its patch. `path` is the
 * file's path in the dataset: its BIDS subject label is both what the rules compare with and what
 * a name is replaced by.
 *
 * The read has the screen's time bound (`FIF_READER_LIMITS.timeMs`, as the screen's `runReader`
 * applies it): past it the plan is `incomplete` with reason `time`, nothing found, and the read
 * still running is abandoned and never committed. Date planning and proof get their own bound
 * and time out as a date refusal, leaving the original header judgment intact.
 */
export async function planFifPatch(
  src: RangeSource,
  path: string,
  timeMs: number = FIF_READER_LIMITS.timeMs,
  mode: "scrub" | "dates" | "scrub-and-dates" = "scrub",
  dateProofTimeMs: number = timeMs,
): Promise<FifPatchPlan> {
  const cached = cachedSource(src, FIF_READER_LIMITS);
  const read = await withinFifTime(
    () => readFif(cached, FIF_READER_LIMITS, FIF_BOUNDS, mode !== "scrub"),
    timeMs,
  );
  if (read === "time") return { incomplete: "time", tags: [], ranges: [], fields: [] };
  // The dates-only plan depends on the tag walk, which locates dates independently of text rules.
  const plan: FifPatchPlan =
    mode === "dates"
      ? {
          ...(read.incomplete ? { incomplete: read.incomplete } : {}),
          tags: [],
          fields: [],
          ranges: [],
        }
      : patchOfRead(read, path);
  if (mode === "scrub") return plan;
  const result = await withinFifTime(
    () => datePlanOfRead(read, path, cached, plan.ranges),
    dateProofTimeMs,
  );
  const dates: FifDatePlan = result === "time" ? { refused: true, ranges: [] } : result;
  const hasDayPreciseDate = read.dates.some((tag) => {
    const day = tag.bytes && stampToIso(Math.floor(tag.seconds), tag.microseconds);
    return day !== null && !day.endsWith("-01-01");
  });
  const originalMeasurementDay = fifMeasurementDay(read.header);
  return {
    ...plan,
    dates,
    ...(hasDayPreciseDate ? { hasDayPreciseDate: true } : {}),
    ...(originalMeasurementDay && !originalMeasurementDay.endsWith("-01-01")
      ? { originalMeasurementDay }
      : {}),
  };
}

/** A timed-out read can finish privately. Its result is discarded. */
async function withinFifTime<T>(work: () => Promise<T>, timeMs: number): Promise<T | "time"> {
  const deadline = performance.now() + timeMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"time">((resolve) => {
    timer = setTimeout(() => resolve("time"), timeMs);
  });
  try {
    const result = await Promise.race([work(), expired]);
    // A cached walk can run entirely in microtasks before its timer can fire.
    return performance.now() >= deadline ? "time" : result;
  } finally {
    clearTimeout(timer);
  }
}

/** Overlay the parts of the patch that intersect this read, in the caller's own buffer. */
export function overlayPatchRanges(
  bytes: Uint8Array,
  offset: number,
  ranges: readonly PatchRange[],
): Uint8Array {
  for (const range of ranges) {
    const start = Math.max(offset, range.offset);
    const end = Math.min(offset + bytes.length, range.offset + range.bytes.length);
    if (start < end)
      bytes.set(range.bytes.subarray(start - range.offset, end - range.offset), start - offset);
  }
  return bytes;
}

/** A copy of `bytes` with every range written over it. Throws when a range leaves the bytes. */
export function applyPatchRanges(bytes: Uint8Array, ranges: readonly PatchRange[]): Uint8Array {
  // A copy, never a view: `Buffer#slice` shares memory, and the caller keeps the original.
  const out = new Uint8Array(bytes);
  for (const r of ranges) {
    if (r.offset < 0 || r.offset + r.bytes.length > out.length) {
      throw new RangeError("patch range outside the file");
    }
    out.set(r.bytes, r.offset);
  }
  return out;
}

/** Whether every byte of `a` and `b` outside the ranges is the same, and their sizes are. */
export function complementEqual(
  a: Uint8Array,
  b: Uint8Array,
  ranges: ReadonlyArray<{ offset: number; length: number }>,
): boolean {
  if (a.length !== b.length) return false;
  const sorted = [...ranges].sort((x, y) => x.offset - y.offset);
  let at = 0;
  const same = (from: number, to: number) =>
    Buffer.compare(a.subarray(from, to), b.subarray(from, to)) === 0;
  for (const r of sorted) {
    if (r.offset > at && !same(at, r.offset)) return false;
    at = Math.max(at, r.offset + r.length);
  }
  return at >= a.length || same(at, a.length);
}

/** Why a patched FIF file failed its proof: fixed words, never a value. */
export type FifPatchProofFailure =
  | "after-incomplete"
  | "after-identifier"
  | "ranges-not-the-tags"
  | "tag-layout-changed"
  | "range-bytes-differ";

/**
 * The proof of a FIF patch, on the two files read through the reader: the original's identifier
 * tags are exactly the patched ranges (offset and size, nothing more, nothing less), the patched
 * file reads to the end of its measurement info, holds every subject tag at the same place with the
 * same type and size, holds the replacement bytes in each range, and its rules find no identifier
 * at all. The complement (every other byte) is the caller's to compare ({@link complementEqual} in
 * memory, sampled windows on S3), because only the caller holds both files whole.
 */
export async function proveFifPatch(
  before: RangeSource,
  after: RangeSource,
  path: string,
  ranges: readonly PatchRange[],
  locateDates = false,
): Promise<{ ok: true } | { ok: false; reasons: FifPatchProofFailure[] }> {
  const reasons = new Set<FifPatchProofFailure>();
  const read = (source: RangeSource) =>
    readFif(cachedSource(source, FIF_READER_LIMITS), FIF_READER_LIMITS, FIF_BOUNDS, locateDates);
  const was = await read(before);
  const now = await read(after);
  const planned = patchOfRead(was, path);
  const key = (r: { offset: number; length: number }) => `${r.offset}:${r.length}`;
  const want = planned.ranges.map((r) => key({ offset: r.offset, length: r.bytes.length }));
  const got = ranges.map((r) => key({ offset: r.offset, length: r.bytes.length }));
  if (planned.refused || want.join(",") !== [...got].sort(byOffset).join(",")) {
    reasons.add("ranges-not-the-tags");
  }
  // The proof checks walk coverage. A patched name holds the subject label or NUL bytes,
  // never long text.
  if (now.incomplete) reasons.add("after-incomplete");
  const layout = (r: FifRead) =>
    r.located.map((t) => `${t.subject}:${t.kind}:${t.type}:${t.offset}:${t.size}`).join(",");
  if (layout(was) !== layout(now)) reasons.add("tag-layout-changed");
  for (const r of ranges) {
    const bytes = await after.read(r.offset, r.bytes.length);
    if (Buffer.compare(Buffer.from(bytes), Buffer.from(r.bytes)) !== 0) {
      reasons.add("range-bytes-differ");
    }
  }
  const measurementDay = fifMeasurementDay(was.header);
  const originalMeasurementDay =
    measurementDay && !measurementDay.endsWith("-01-01") ? measurementDay : undefined;
  const findings = scanFifHeader(now.header, path, new Set(), originalMeasurementDay);
  if (
    locateFifIdentifiers(now, path, originalMeasurementDay).length > 0 ||
    findings.some((f) => f.severity === "identifier")
  ) {
    reasons.add("after-identifier");
  }
  return reasons.size === 0 ? { ok: true } : { ok: false, reasons: [...reasons].sort() };
}

function byOffset(a: string, b: string): number {
  return Number(a.split(":")[0]) - Number(b.split(":")[0]);
}
