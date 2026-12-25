/**
 * The FIF reader (`.fif`, `.fif.gz`): Neuromag, Elekta, MEGIN and MNE-Python recordings and their
 * derivatives.
 *
 * FIF is a list of tags. Each tag is a 16-byte header (kind, type, size and next, 32-bit
 * big-endian) and `size` bytes of data; blocks open and close with `FIFF_BLOCK_START` and
 * `FIFF_BLOCK_END` tags whose data is the block's kind. The reader uses the tag directory when
 * present and otherwise follows `next` to the end (`next` 0 means the next tag follows). The
 * directory must account for every byte before the reader uses it. The reader skips signal
 * payloads by their size or the directory's offsets.
 *
 * For plain files without a usable directory, the reader verifies the last header and tail of a
 * predicted uniform data-buffer run, or probes for the last matching header when the prediction
 * fails. It does not read interior headers of these runs individually. The screen targets
 * accidental identifiers. A crafted file could hide a same-size tag inside a run. See
 * "Publication requests are screened for identifiers in CI, and the admin mail waits for the
 * verdict" for the best-effort screen.
 * MNE-Python's `mne/_fiff/constants.py` and `tag.py` describe the tag numbers and layout.
 *
 * A `.fif.gz` file is inflated as a stream (`DecompressionStream`, gzip), only as far as the walk
 * needs, and the bytes it skips are inflated and dropped. With a directory, the current pass
 * continues to EOF to measure the inflated length for the directory check.
 * The gzip header's `FNAME` and `FCOMMENT` fields are read too.
 * A file split by its writer (`_split-01_meg.fif`, with `FIFF_REF_FILE_NAME`)
 * carries its own measurement info in each part, so each part is read on its own and a missing
 * part is not a finding.
 *
 * The rules, by field:
 *
 * - Subject block (`FIFFB_SUBJECT`): a first, middle or last name that is not a placeholder
 *   ({@link readFifName}) is `fif-subject-name` (identifier; review when it is the file's own
 *   experimenter). `his_id` that is neither a placeholder, the BIDS subject label nor a short
 *   code (`readSubjectId`, SNIRF's `SubjectID` rule) is `fif-subject-id`: identifier when it
 *   reads as a name, review otherwise. A birthday that is present is `fif-birthday` (identifier)
 *   unless it is year-only (1 January), before 1850, or in a file that carries MNE-Python's
 *   anonymize marks ({@link hasMneAnonymizeMarks}; the owner's ruling of 2026-12-03: `anonymize`
 *   shifts the birthday with the measurement date rather than removing it). The comment gets the
 *   free-text rules. Sex, hand, weight, height and the numeric id are not scanned.
 * - Measurement info: `meas_date`, and the timestamps of the file id and the measurement id, at
 *   day precision (not 1 January) are `fif-meas-date`, a date kind (the same class as
 *   `edf-startdate`). The description gets the free-text rules. The experimenter, project name
 *   and project id name no participant and are not scanned (as EEGLAB's `filepath`); the
 *   experimenter, an operator's name, must still be read whole (see the coverage below).
 * - The gzip header's `FNAME` and `FCOMMENT`: the free-text rules.
 * - MNE annotation descriptions: the free-text rules and the person-name rule for event labels
 *   (`fif-annotation-name`, review). Annotation extras and channel names get the free-text rules.
 * - Digitized head points are coordinates, not identity, and are not read.
 *
 * The free-text rules are the text-header readers': a path into someone's home directory or
 * contact details (an email address or a phone number) is `fif-freetext` (review). A finding
 * carries a fixed field word and a shape, never a value.
 *
 * Bounds: 20,000 walked tags (a uniform raw-buffer run counts once), blocks nested 32 deep,
 * the registry's byte budget (8 MiB fetched) and its inflation cap (256 MiB per file).
 * Past any of them the read is `partial` with what it found.
 * Any unread tag may carry a person field, so a bound gives `person-field-unread`.
 * A file that does not start with a FIF file id, a tag that runs past
 * the end of the file or has a negative size, a block that closes with none open, an integer tag
 * of the wrong size (`FIFF_BLOCK_START` and the project id 4 bytes, the measurement date 4 or 8),
 * a jump backward in a `.fif.gz` stream, or a gzip stream that does not inflate is `partial`
 * (`corrupt`). A name, id, comment, description or experimenter tag that is not a string, a
 * string of one of these (or of the gzip header's name or comment) cut at the string bound or
 * past the text rules' 4,096 characters, or one of these tags given twice in its block (MNE-Python
 * keeps the last, so the earlier is never screened), is `partial` (`person-field-unread`),
 * whatever else stopped the walk. "The server acknowledges a mirror's unread formats and names
 * every held cause" excludes these reads from acknowledgment.
 */

import type {
  FormatReader,
  RangeSource,
  ReaderIncompleteReason,
  ReaderLimits,
  ReaderResult,
} from "../identifier-readers";
import {
  type Finding,
  type FindingKind,
  nameFinding,
  scanTextForLocalPaths,
  shapeOf,
} from "../identifier-scan";
import { personNameIn } from "./eeglab";
import { EMPTY_VALUES } from "./hdf5-generic";
import { foldFindings } from "./mat-generic";
import { REDACTION_MARKERS } from "./person-fields";
import { type SubjectIdReading, bidsSubjectLabel, readSubjectId } from "./snirf";
import { capText, contactIn } from "./text-header";

// ---------------------------------------------------------------------------------------
// The format's numbers (MNE-Python `mne/_fiff/constants.py`)
// ---------------------------------------------------------------------------------------

/** Tag kinds the reader acts on. */
export const FIFF = {
  FILE_ID: 100,
  DIR_POINTER: 101,
  DIRECTORY: 102,
  BLOCK_ID: 103,
  BLOCK_START: 104,
  BLOCK_END: 105,
  FREE_LIST: 106,
  PARENT_FILE_ID: 109,
  PARENT_BLOCK_ID: 110,
  REF_FILE_ID: 116,
  MEAS_DATE: 204,
  DESCRIPTION: 206,
  EXPERIMENTER: 212,
  DATA_BUFFER: 300,
  PROJ_ID: 500,
  PROJ_NAME: 501,
  SUBJ_ID: 400,
  SUBJ_FIRST_NAME: 401,
  SUBJ_MIDDLE_NAME: 402,
  SUBJ_LAST_NAME: 403,
  SUBJ_BIRTH_DAY: 404,
  SUBJ_SEX: 405,
  SUBJ_HAND: 406,
  SUBJ_WEIGHT: 407,
  SUBJ_HEIGHT: 408,
  SUBJ_COMMENT: 409,
  SUBJ_HIS_ID: 410,
  MNE_CH_NAME_LIST: 3507,
  MNE_EPOCHS_DROP_LOG: 3801,
} as const;

/** Block kinds the reader acts on. */
export const FIFFB = { MEAS: 100, MEAS_INFO: 101, SUBJECT: 106, MNE_ANNOTATIONS: 3810 } as const;

/** Data types the reader decodes. */
const FIFFT = {
  INT: 3,
  FLOAT: 4,
  DOUBLE: 5,
  JULIAN: 6,
  STRING: 10,
  ID_STRUCT: 31,
  DIR_ENTRY: 32,
} as const;

/**
 * The tag kinds that hold recorded data: raw data buffers, skips and epochs. Never read; one seen
 * before the measurement info closes is counted ({@link FifRead.dataBeforeMeasInfo}).
 */
export const FIFF_DATA_KINDS: ReadonlySet<number> = new Set([300, 301, 302, 303]);

/** A tag header: kind, type, size and next, each a 32-bit big-endian integer. */
export const TAG_HEADER_BYTES = 16;

/** The size of an id struct: version, machine id (two integers), seconds and microseconds. */
const ID_STRUCT_BYTES = 20;

/** MNE's "no date" stamp: zero seconds and the largest 32-bit microsecond count. */
const DATE_NONE_USECS = 2 ** 31 - 1;

/** Julian day number of 1970-01-01 (MNE `_julian_to_date`). */
const JULIAN_1970 = 2440588;

// ---------------------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------------------

/** The most tags one file's walk reads. */
export const FIF_MAX_TAGS = 20_000;
/** The deepest nesting of blocks the walk follows (card R1). */
export const FIF_MAX_DEPTH = 32;
/**
 * The longest string tag whose data is read. A longer one in a field the rules read is skipped
 * unread and the read is `partial` (`person-field-unread`); the rules then read at most
 * `FREE_TEXT_MAX_CHARS` of any value (`capText`), and a longer one is `person-field-unread` too.
 */
export const FIF_STRING_MAX_BYTES = 64 * 1024;
/** MNE stores all annotation descriptions in one tag. Each label still has the text rule bound. */
export const FIF_ANNOTATION_DESCRIPTION_MAX_BYTES = 1024 * 1024;
/** Tail probe window, aligned with the registry's 64 KiB cache pages. */
const TAIL_PAGE_BYTES = 64 * 1024;
/**
 * The longest gzip `FNAME` or `FCOMMENT` read; past it the read is `partial`
 * (`person-field-unread`).
 */
export const GZIP_TEXT_MAX_BYTES = 64 * 1024;

/** The walk's own bounds; the registry's limits bound the bytes fetched and inflated. */
export interface FifBounds {
  maxTags: number;
  maxDepth: number;
  maxStringBytes: number;
}

export const FIF_BOUNDS: Readonly<FifBounds> = {
  maxTags: FIF_MAX_TAGS,
  maxDepth: FIF_MAX_DEPTH,
  maxStringBytes: FIF_STRING_MAX_BYTES,
};

/** The FIF reader's limits: 8 MiB fetched, 256 MiB inflated. */
export const FIF_READER_LIMITS: ReaderLimits = {
  maxBytes: 8 * 1024 * 1024,
  maxReads: 2000,
  maxInflatedBytes: 256 * 1024 * 1024,
  timeMs: 60_000,
};

// ---------------------------------------------------------------------------------------
// What the walk returns
// ---------------------------------------------------------------------------------------

/** An id struct (`FIFFT_ID_STRUCT`). */
export interface FifId {
  version: number;
  machid: [number, number];
  secs: number;
  usecs: number;
}

/** One subject block's fields, as the file holds them (the birthday as a Julian day number). */
export interface FifSubject {
  id?: number;
  hisId?: string;
  lastName?: string;
  firstName?: string;
  middleName?: string;
  /** Julian day number, or null when the tag holds something that is not one. */
  birthday?: number | null;
  sex?: number;
  hand?: number;
  weight?: number;
  height?: number;
  comment?: string;
}

/** The identity and measurement fields of a FIF file. Held in memory only; never reported. */
export interface FifHeader {
  /** The gzip header's text fields, for a `.fif.gz`; null for a plain file. */
  gzip: { name: string | null; comment: string | null } | null;
  fileId: FifId | null;
  /**
   * The measurement id, chosen as MNE-Python chooses it: the measurement info block's parent id,
   * else its own id, else the measurement block's id, else that block's parent id, else the file
   * id.
   */
  measId: FifId | null;
  /** `FIFF_MEAS_DATE` of the measurement info block: seconds and microseconds. */
  measDate: [number, number] | null;
  description: string | null;
  experimenter: string | null;
  projId: number | null;
  projName: string | null;
  /** Every subject block, in file order (MNE-Python reads one, inside the measurement info). */
  subjects: FifSubject[];
  /** The encoded description list from each MNE annotation comment tag. */
  annotations?: string[];
  /** Text lists associated with annotations. */
  annotationExtras?: Array<{ field: string; value: string; json: boolean }>;
}

export interface FifRead {
  header: FifHeader;
  /** Every acquisition timestamp, including IDs outside measurement info, when requested. */
  dates: FifDateTag[];
  incomplete?: ReaderIncompleteReason;
  /** Tags walked, counting each uniform raw-buffer run once. */
  tags: number;
  /** Whether the measurement info block closed. */
  measInfoClosed: boolean;
  /** Whether a data tag came before the measurement info closed. */
  dataBeforeMeasInfo: boolean;
  /**
   * Whether the walk followed a tag's positive `next` before the measurement info closed: a writer
   * that put the measurement info after the data and pointed to it (Neuromag acquisition files).
   */
  jumped: boolean;
  /**
   * Person fields read only in part: text longer than the walk or the rules read, a tag set twice
   * (the later value replaces the earlier), each `person-field-unread`.
   */
  cut: Set<string>;
  /**
   * Every subject-block tag the identifier rules read (the names, `his_id` and the birthday), each
   * occurrence with the byte range of its data, in walk order. A duplicated tag is here twice,
   * though the header keeps the last (as MNE-Python does), so a scrub sees every copy
   * ({@link locateFifIdentifiers}). Offsets are positions in the FIF bytes: in the file itself for
   * a plain file, in the inflated stream for a `.fif.gz`.
   */
  located: FifLocatedTag[];
  /**
   * Walked tag header positions, including the file id.
   * A scrub refuses a range that would overwrite a walked or inferred header.
   */
  tagPositions: number[];
  /** Inferred buffer headers, stored without expanding every position. */
  inferredTagRuns: Array<{ start: number; stride: number; count: number }>;
}

export interface FifDateTag {
  kind: number;
  type: number;
  /** Position of the timestamp, after the tag header and any ID prefix. */
  offset: number;
  /** The full timestamp, or null when its encoding is unsupported. */
  bytes: Uint8Array | null;
  seconds: number;
  microseconds: number;
  secondsBytes: 4 | 8;
  annotationOrigin: boolean;
}

/** One subject-block tag the identifier rules read, where its data lies, and what it holds. */
export interface FifLocatedTag {
  /** The index of its subject block in {@link FifHeader.subjects}. */
  subject: number;
  /** `FIFF_SUBJ_*` tag kind. */
  kind: number;
  /** The tag's data type. */
  type: number;
  /** Byte position of the tag's data (after its 16-byte header). */
  offset: number;
  /** The tag's data size in bytes. */
  size: number;
  /** A string tag's text, or a birthday's Julian day number (null when the tag is not one). */
  value: string | number | null;
}

/**
 * Why the walk stopped short. `corrupt` and `person-field-unread` reach the result as they are;
 * `limit` becomes `person-field-unread` (see `readFif`'s `finish`).
 */
class FifProblem extends Error {
  constructor(readonly reason: "limit" | "corrupt" | "person-field-unread") {
    super(reason);
    this.name = "FifProblem";
  }
}

/** The registry's refusal past a reader's limits, told by name (a runtime import would cycle). */
const isLimitError = (e: unknown) => e instanceof Error && e.name === "LimitExceeded";

// ---------------------------------------------------------------------------------------
// Byte streams: the file's bytes directly, or inflated from gzip
// ---------------------------------------------------------------------------------------

/** A view of the FIF bytes, by position. */
interface FifBytes {
  /** File size if known without inflating. */
  readonly size?: number;
  /** Up to `n` bytes at `pos`; fewer only at the end of the stream. */
  read(pos: number, n: number): Promise<Uint8Array>;
}

/** The file's own bytes. A jump anywhere is a read anywhere. */
function directBytes(src: RangeSource): FifBytes {
  return { size: src.size, read: (pos, n) => src.read(pos, n) };
}

/** Compressed bytes are fetched 4 KiB first, doubling up to 64 KiB (as the MAT walker does). */
const COMPRESSED_FIRST = 4 * 1024;
const COMPRESSED_CHUNK = 64 * 1024;
/** A skip inflates and drops at most this much at once. */
const SKIP_SLICE = 1024 * 1024;

/**
 * A gzip file inflated as the walk pulls on it. Compressed bytes are fetched only as the
 * inflater asks for them, and inflated bytes count against `maxInflated` as they are produced
 * (past it, `limit`). Positions only move forward: a read behind the stream is `corrupt`.
 */
class InflatedBytes implements FifBytes {
  private pos = 0;
  private reader: {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(): Promise<void>;
  };
  private buffered: Uint8Array[] = [];
  private bufferedBytes = 0;
  private done = false;
  private inflated = 0;
  private sourceError: { error: unknown } | undefined;

  constructor(
    private readonly src: RangeSource,
    private readonly maxInflated: number,
  ) {
    this.reader = this.open();
  }

  private open(): InflatedBytes["reader"] {
    const { src } = this;
    let at = 0;
    let chunk = COMPRESSED_FIRST;
    const failed = (error: unknown) => {
      this.sourceError ??= { error };
    };
    const compressed = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const want = chunk;
        chunk = Math.min(COMPRESSED_CHUNK, chunk * 2);
        let got: Uint8Array;
        try {
          got = await src.read(at, want);
        } catch (e) {
          failed(e);
          throw e;
        }
        at += got.length;
        if (got.length > 0) controller.enqueue(got);
        if (got.length < want) controller.close();
      },
    });
    return compressed
      .pipeThrough(
        new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>,
      )
      .getReader();
  }

  /** Replay for a backward directory seek. All passes share the inflation cap. */
  async seekDirectoryEntry(pos: number): Promise<void> {
    if (pos >= this.pos) return;
    await this.close();
    this.pos = 0;
    this.buffered = [];
    this.bufferedBytes = 0;
    this.done = false;
    this.sourceError = undefined;
    this.reader = this.open();
  }

  /** Buffer `n` bytes, or as many as the stream has. */
  private async fill(n: number): Promise<void> {
    while (this.bufferedBytes < n && !this.done) {
      let chunk: { done: boolean; value?: Uint8Array };
      try {
        chunk = await this.reader.read();
      } catch {
        // A source failure surfaces through the stream; anything else is a corrupt stream.
        if (this.sourceError !== undefined) throw this.sourceError.error;
        throw new FifProblem("corrupt");
      }
      if (chunk.done || chunk.value === undefined) {
        this.done = true;
        break;
      }
      this.inflated += chunk.value.length;
      if (this.inflated > this.maxInflated) throw new FifProblem("limit");
      this.buffered.push(chunk.value);
      this.bufferedBytes += chunk.value.length;
    }
  }

  /** Drop or take `n` buffered bytes (at most what is buffered). */
  private consume(n: number, keep: boolean): Uint8Array {
    const count = Math.min(n, this.bufferedBytes);
    const out = new Uint8Array(keep ? count : 0);
    let filled = 0;
    while (filled < count) {
      const head = this.buffered[0] as Uint8Array;
      const piece = Math.min(head.length, count - filled);
      if (keep) out.set(head.subarray(0, piece), filled);
      filled += piece;
      if (piece === head.length) this.buffered.shift();
      else this.buffered[0] = head.subarray(piece);
    }
    this.bufferedBytes -= count;
    this.pos += count;
    return out;
  }

  async read(pos: number, n: number): Promise<Uint8Array> {
    if (pos < this.pos) throw new FifProblem("corrupt");
    // Skip to `pos` in slices, so a long skip never buffers more than one slice.
    while (this.pos < pos) {
      const step = Math.min(pos - this.pos, SKIP_SLICE);
      await this.fill(step);
      if (this.bufferedBytes === 0) throw new FifProblem("corrupt");
      this.consume(step, false);
    }
    await this.fill(n);
    return this.consume(n, true);
  }

  /** Drain the current pass to EOF within the inflation cap and return its uncompressed size. */
  async finishSize(): Promise<number> {
    while (!this.done) {
      this.consume(this.bufferedBytes, false);
      await this.fill(1);
    }
    return this.pos;
  }

  async close(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      // The stream already failed; nothing is left to release.
    }
  }
}

/** The gzip magic number and compression method (deflate). */
const isGzip = (head: Uint8Array) => head[0] === 0x1f && head[1] === 0x8b && head[2] === 8;

/** gzip header flags (RFC 1952). */
const FEXTRA = 4;
const FNAME = 8;
const FCOMMENT = 16;

/** Text one character per byte (ISO 8859-1), as the gzip header and FIF strings are written. */
function latin1(bytes: Uint8Array): string {
  let out = "";
  for (let at = 0; at < bytes.length; at += 8192) {
    out += String.fromCharCode(...bytes.subarray(at, at + 8192));
  }
  return out;
}

/**
 * The `FNAME` and `FCOMMENT` fields of a gzip header (RFC 1952), each read up to
 * {@link GZIP_TEXT_MAX_BYTES}; `cut` names a field that ran longer.
 */
async function readGzipText(
  src: RangeSource,
): Promise<{ name: string | null; comment: string | null; cut: string[] }> {
  const head = await src.read(0, 10);
  if (head.length < 10) throw new FifProblem("corrupt");
  const flags = head[3] as number;
  let at = 10;
  if (flags & FEXTRA) {
    const xlen = await src.read(at, 2);
    if (xlen.length < 2) throw new FifProblem("corrupt");
    at += 2 + ((xlen[0] as number) | ((xlen[1] as number) << 8));
  }
  const cut: string[] = [];
  /** A zero-terminated field at `at`; moves `at` past it. */
  const zeroTerminated = async (field: string): Promise<string> => {
    const bytes = await src.read(at, GZIP_TEXT_MAX_BYTES + 1);
    const end = bytes.indexOf(0);
    if (end < 0) {
      if (bytes.length <= GZIP_TEXT_MAX_BYTES) throw new FifProblem("corrupt");
      cut.push(field);
      // The field runs past what is read: the inflater finds its end; the text is cut.
      at = Number.POSITIVE_INFINITY;
      return latin1(bytes.subarray(0, GZIP_TEXT_MAX_BYTES));
    }
    at += end + 1;
    return latin1(bytes.subarray(0, end));
  };
  const name = flags & FNAME ? await zeroTerminated("gzip.fname") : null;
  const comment =
    flags & FCOMMENT && Number.isFinite(at) ? await zeroTerminated("gzip.fcomment") : null;
  return { name, comment, cut };
}

// ---------------------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------------------

interface TagHeader {
  kind: number;
  type: number;
  size: number;
  next: number;
}

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

function decodeTag(v: DataView, offset = 0): TagHeader {
  return {
    kind: v.getInt32(offset),
    type: v.getUint32(offset + 4),
    size: v.getInt32(offset + 8),
    next: v.getInt32(offset + 12),
  };
}

async function tagAt(bytes: FifBytes, pos: number): Promise<TagHeader | null> {
  const b = await bytes.read(pos, TAG_HEADER_BYTES);
  if (b.length === 0) return null;
  if (b.length < TAG_HEADER_BYTES) throw new FifProblem("corrupt");
  return decodeTag(view(b));
}

async function dataAt(bytes: FifBytes, pos: number, size: number): Promise<Uint8Array> {
  const b = await bytes.read(pos + TAG_HEADER_BYTES, size);
  if (b.length < size) throw new FifProblem("corrupt");
  return b;
}

/** A directory entry stores the tag's absolute offset where a tag header stores `next`. */
function* directoryTags(directory: DataView) {
  for (let offset = 0; offset < directory.byteLength; offset += TAG_HEADER_BYTES) {
    const { next: pos, ...entry } = decodeTag(directory, offset);
    if (entry.kind === -1 && offset + TAG_HEADER_BYTES === directory.byteLength) return;
    if (entry.kind < 0 || pos < 0) throw new FifProblem("corrupt");
    yield { pos, tag: { ...entry, next: 0 }, listed: true };
  }
}

async function readDirectory(bytes: FifBytes, pos: number, maxTags: number) {
  const size = bytes.size;
  if (size !== undefined && pos + TAG_HEADER_BYTES > size) throw new FifProblem("corrupt");
  const tag = await tagAt(bytes, pos);
  if (
    tag?.kind !== FIFF.DIRECTORY ||
    tag.type !== FIFFT.DIR_ENTRY ||
    tag.size <= 0 ||
    tag.size % TAG_HEADER_BYTES !== 0
  ) {
    throw new FifProblem("corrupt");
  }
  // A directory can include a sentinel beyond the last real tag.
  if (tag.size / TAG_HEADER_BYTES > maxTags + 1) throw new FifProblem("limit");
  if (size !== undefined && pos + TAG_HEADER_BYTES + tag.size > size) {
    throw new FifProblem("corrupt");
  }
  const entries = [...directoryTags(view(await dataAt(bytes, pos, tag.size)))];
  const ordered = [...entries, { pos, tag }].sort((a, b) => a.pos - b.pos);
  let end = 0;
  for (const entry of ordered) {
    if (entry.pos !== end || entry.tag.size < 0) throw new FifProblem("corrupt");
    end = entry.pos + TAG_HEADER_BYTES + entry.tag.size;
  }
  const fileSize = bytes instanceof InflatedBytes ? await bytes.finishSize() : size;
  if (end !== fileSize) throw new FifProblem("corrupt");
  return entries.filter(({ pos, tag }) => pos !== 0 || tag.kind !== FIFF.FILE_ID);
}

/** Check the speculative tail's links and block boundaries before skipping to it. */
function tailCloses(tail: Uint8Array, start: number, stack: readonly number[], maxDepth: number) {
  const blocks = [...stack];
  const v = view(tail);
  for (let offset = 0; offset < tail.length; ) {
    if (offset + TAG_HEADER_BYTES > tail.length) return false;
    const tag = decodeTag(v, offset);
    const payload = offset + TAG_HEADER_BYTES;
    const end = payload + tag.size;
    if (tag.kind < 0 || tag.size < 0 || end > tail.length) return false;
    const terminal = end === tail.length;
    if (tag.next !== 0 && tag.next !== (terminal ? -1 : start + end)) return false;
    if (tag.kind === FIFF.BLOCK_START || tag.kind === FIFF.BLOCK_END) {
      if (tag.size !== 4 || tag.type !== FIFFT.INT) return false;
      const block = v.getInt32(payload);
      if (tag.kind === FIFF.BLOCK_START) {
        blocks.push(block);
        if (blocks.length > maxDepth) return false;
      } else if (blocks.pop() !== block) {
        return false;
      }
    }
    offset = end;
  }
  return blocks.length === 0;
}

/** Return the last matching buffer to walk before resuming at a real header. */
async function lastUniformBuffer(
  bytes: FifBytes,
  size: number,
  pos: number,
  tag: TagHeader,
  stack: readonly number[],
  maxDepth: number,
): Promise<number> {
  const stride = TAG_HEADER_BYTES + tag.size;
  const count = Math.floor((size - pos) / stride);
  if (count < 2) return pos;
  const matches = async (offset: number) => {
    const head = await bytes.read(offset, TAG_HEADER_BYTES);
    if (head.length !== TAG_HEADER_BYTES) return false;
    const candidate = decodeTag(view(head));
    return (
      candidate.kind === FIFF.DATA_BUFFER && candidate.size === tag.size && candidate.next === 0
    );
  };

  const end = pos + count * stride;
  const last = end - stride;
  // The fast check needs at most two pages: the last header and one page containing the tail.
  const headerEndPage = Math.floor((last + TAG_HEADER_BYTES - 1) / TAIL_PAGE_BYTES);
  const tailPage = Math.floor(end / TAIL_PAGE_BYTES);
  const canVerifyTail =
    end === size ||
    (tailPage === Math.floor((size - 1) / TAIL_PAGE_BYTES) &&
      (headerEndPage === tailPage || Math.floor(last / TAIL_PAGE_BYTES) === headerEndPage));
  if (canVerifyTail && (await matches(last))) {
    const tail = await bytes.read(end, size - end);
    if (tail.length === size - end && tailCloses(tail, end, stack, maxDepth)) return last;
  }

  // A size change shifts later headers off the predicted grid. Search below the unverified end,
  // then take the next header normally so another run can start at its actual offset.
  let low = 0;
  let high = count - 1;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (await matches(pos + middle * stride)) low = middle;
    else high = middle;
  }
  return pos + low * stride;
}

interface WalkState {
  tags: number;
  measInfoClosed: boolean;
  dataBeforeMeasInfo: boolean;
  jumped: boolean;
  directoryRejected: boolean;
  inferredTagRuns: FifRead["inferredTagRuns"];
}

/** Use directory entries in block order; otherwise follow the tag headers and their links. */
async function* fileTags(
  bytes: FifBytes,
  startPos: number | null,
  startTag: TagHeader | null,
  stack: readonly number[],
  bounds: Readonly<FifBounds>,
  state: WalkState,
) {
  let pos = startPos;
  let tag = startTag;
  if (tag?.kind === FIFF.DIR_POINTER && pos !== null) {
    if (tag.type !== FIFFT.INT || tag.size !== 4) throw new FifProblem("corrupt");
    const directoryPos = view(await dataAt(bytes, pos, 4)).getInt32(0);
    if (directoryPos > 0) {
      try {
        yield* await readDirectory(bytes, directoryPos, bounds.maxTags);
        return;
      } catch (e) {
        if (bytes.size === undefined || !(e instanceof FifProblem)) throw e;
        state.directoryRejected = true;
        if (pos !== TAG_HEADER_BYTES + ID_STRUCT_BYTES) throw new FifProblem("corrupt");
      }
    }
  }

  while (pos !== null && tag !== null) {
    yield { pos, tag, listed: false };
    const size: number | undefined = bytes.size;
    if (size !== undefined && tag.kind === FIFF.DATA_BUFFER && tag.next === 0 && tag.size > 0) {
      const last = await lastUniformBuffer(bytes, size, pos, tag, stack, bounds.maxDepth);
      if (last > pos) {
        const stride = TAG_HEADER_BYTES + tag.size;
        state.inferredTagRuns.push({ start: pos + stride, stride, count: (last - pos) / stride });
        pos = last;
      }
    }
    const end: number = pos + TAG_HEADER_BYTES + tag.size;
    const next: number | null = nextPosition(pos, tag);
    if (state.directoryRejected && (next ?? size) !== end) throw new FifProblem("corrupt");
    if (next === null) {
      if (bytes instanceof InflatedBytes) await bytes.read(end, 0);
      return;
    }
    if (next === size && tag.next === 0) return;
    const following = await tagAt(bytes, next);
    if (following === null && (tag.next > 0 || state.directoryRejected)) {
      throw new FifProblem("corrupt");
    }
    tag = following;
    pos = next;
  }
}

function idOf(bytes: Uint8Array): FifId {
  const v = view(bytes);
  return {
    version: v.getInt32(0),
    machid: [v.getInt32(4), v.getInt32(8)],
    secs: v.getInt32(12),
    usecs: v.getInt32(16),
  };
}

/** A FIF string: ISO 8859-1, with MNE-Python's character references decoded as it decodes them. */
export function fifString(bytes: Uint8Array): string {
  const text = latin1(bytes);
  // MNE-Python writes characters outside ISO 8859-1 as `&#NNNN;` and decodes them back when the
  // text holds a six-digit one (`_read_string`); the screen reads what MNE-Python reads.
  if (!/&#[0-9a-fA-F]{6};/.test(text)) return text;
  return text
    .replace(/&#[xX]([0-9a-fA-F]+);/g, (m, hex: string) => fromCode(Number.parseInt(hex, 16), m))
    .replace(/&#(\d+);/g, (m, dec: string) => fromCode(Number.parseInt(dec, 10), m));
}

/** The named character references {@link ruleText} decodes: XML's five and the no-break space. */
const NAMED_REFERENCES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

/**
 * The text the rules read: every numeric character reference decoded (`&#1052;`, `&#x41C;`),
 * whatever its digit count, and the named ones of {@link NAMED_REFERENCES}. MNE-Python writes a
 * character outside ISO 8859-1 as a numeric reference (`xmlcharrefreplace`) and decodes it back
 * only when the text holds a six-digit one ({@link fifString}), so a name in Cyrillic or Han script
 * reaches MNE-Python's reader, and the walk's header, as references; the rules decode them all, or
 * such a name has no letter to fire on. Python's `html.unescape` also knows HTML's other named
 * references (`&eacute;`, ...); MNE-Python never writes one, and they stay as they are here.
 */
export function ruleText(text: string): string {
  if (!text.includes("&")) return text;
  return text
    .replace(/&#[xX]([0-9a-fA-F]+);/g, (m, hex: string) => fromCode(Number.parseInt(hex, 16), m))
    .replace(/&#(\d+);/g, (m, dec: string) => fromCode(Number.parseInt(dec, 10), m))
    .replace(/&([a-zA-Z]+);/g, (m, name: string) => NAMED_REFERENCES[name] ?? m);
}

/**
 * A character reference's character. As Python's `html.unescape`: NUL, a surrogate
 * (U+D800 to U+DFFF) or a code point past U+10FFFF is the replacement character U+FFFD.
 */
function fromCode(code: number, _original: string): string {
  if (!Number.isInteger(code) || code === 0 || code > 0x10ffff) return "\ufffd";
  if (code >= 0xd800 && code <= 0xdfff) return "\ufffd";
  return String.fromCodePoint(code);
}

/** The empty header a walk starts from. */
const emptyHeader = (gzip: FifHeader["gzip"]): FifHeader => ({
  gzip,
  fileId: null,
  measId: null,
  measDate: null,
  description: null,
  experimenter: null,
  projId: null,
  projName: null,
  subjects: [],
});

/** The string fields of a subject block, by tag kind. */
const SUBJECT_STRINGS: Readonly<Record<number, keyof FifSubject>> = {
  [FIFF.SUBJ_HIS_ID]: "hisId",
  [FIFF.SUBJ_LAST_NAME]: "lastName",
  [FIFF.SUBJ_FIRST_NAME]: "firstName",
  [FIFF.SUBJ_MIDDLE_NAME]: "middleName",
  [FIFF.SUBJ_COMMENT]: "comment",
};

/** The field word of each subject string the rules read; the others are read for the oracle. */
const SUBJECT_FIELD: Readonly<Partial<Record<keyof FifSubject, string>>> = {
  hisId: "fif.subject.his_id",
  lastName: "fif.subject.last_name",
  firstName: "fif.subject.first_name",
  middleName: "fif.subject.middle_name",
  comment: "fif.subject.comment",
};

const ANNOTATION_DESCRIPTION = "fif.annotation.description";
const ANNOTATION_EXTRAS: Readonly<Record<number, { field: string; json: boolean }>> = {
  [FIFF.FREE_LIST]: { field: "fif.annotation.extras", json: true },
  // MNE writes the per-annotation channel tuples as JSON under its epochs drop-log tag.
  [FIFF.MNE_EPOCHS_DROP_LOG]: { field: "fif.annotation.ch_names", json: true },
  [FIFF.MNE_CH_NAME_LIST]: { field: "fif.annotation.ch_names", json: false },
};

/**
 * Walk the full tag list. A bound ends the walk as `person-field-unread` with what it found.
 * A malformed file ends it as `corrupt`; other source failures are rethrown.
 */
export async function readFif(
  src: RangeSource & { readonly limited?: boolean },
  limits: ReaderLimits,
  bounds: Readonly<FifBounds> = FIF_BOUNDS,
  locateDates = false,
): Promise<FifRead> {
  const cut = new Set<string>();
  const located: FifLocatedTag[] = [];
  const tagPositions: number[] = [];
  const dates: FifDateTag[] = [];
  const state: WalkState = {
    tags: 0,
    measInfoClosed: false,
    dataBeforeMeasInfo: false,
    jumped: false,
    directoryRejected: false,
    inferredTagRuns: [],
  };
  let header = emptyHeader(null);
  let inflated: InflatedBytes | null = null;
  const finish = (incomplete?: ReaderIncompleteReason): FifRead => {
    const { directoryRejected, ...coverage } = state;
    // A bound or a failed walk after rejecting the directory can leave person fields unread.
    const unread =
      cut.size > 0 || incomplete === "limit" || (directoryRejected && incomplete !== undefined);
    const reason = unread ? "person-field-unread" : incomplete;
    const base = { header, cut, located, tagPositions, dates, ...coverage };
    return reason === undefined ? base : { ...base, incomplete: reason };
  };
  try {
    const head = await src.read(0, TAG_HEADER_BYTES);
    let bytes: FifBytes;
    if (isGzip(head)) {
      const text = await readGzipText(src);
      for (const field of text.cut) cut.add(field);
      header = emptyHeader({ name: text.name, comment: text.comment });
      inflated = new InflatedBytes(src, limits.maxInflatedBytes);
      bytes = inflated;
    } else {
      bytes = directBytes(src);
    }
    await walkTags(
      bytes,
      header,
      cut,
      state,
      bounds,
      located,
      tagPositions,
      locateDates ? dates : null,
    );
    return finish();
  } catch (e) {
    if (e instanceof FifProblem) return finish(e.reason);
    if (isLimitError(e) && src.limited === true) return finish("limit");
    throw e;
  } finally {
    await inflated?.close();
  }
}

/** The tag walk itself, filling `header`; throws {@link FifProblem} when it stops short. */
async function walkTags(
  bytes: FifBytes,
  header: FifHeader,
  cut: Set<string>,
  state: WalkState,
  bounds: Readonly<FifBounds>,
  located: FifLocatedTag[],
  tagPositions: number[],
  dates: FifDateTag[] | null,
): Promise<void> {
  // A FIF file starts with its file id (MNE-Python `_fiff_open`).
  const first = await tagAt(bytes, 0);
  if (
    first === null ||
    first.kind !== FIFF.FILE_ID ||
    first.type !== FIFFT.ID_STRUCT ||
    first.size !== ID_STRUCT_BYTES
  ) {
    throw new FifProblem("corrupt");
  }
  const fileId = await dataAt(bytes, 0, ID_STRUCT_BYTES);
  header.fileId = idOf(fileId);
  if (dates) dates.push(dateTag(0, first, undefined, fileId));
  state.tags = 1;
  tagPositions.push(0);

  const stack: number[] = [];
  const ids = {
    meas: { id: null as FifId | null, parent: null as FifId | null },
    measInfo: { id: null as FifId | null, parent: null as FifId | null },
  };
  let subject: FifSubject | null = null;
  const secondPos = nextPosition(0, first);
  const second = secondPos === null ? null : await tagAt(bytes, secondPos);
  if (second === null && first.next > 0) throw new FifProblem("corrupt");

  for await (const { pos, tag, listed } of fileTags(
    bytes,
    secondPos,
    second,
    stack,
    bounds,
    state,
  )) {
    tagPositions.push(pos);
    if (++state.tags > bounds.maxTags) throw new FifProblem("limit");
    if (
      tag.size < 0 ||
      pos + TAG_HEADER_BYTES + tag.size > (bytes.size ?? Number.POSITIVE_INFINITY)
    ) {
      throw new FifProblem("corrupt");
    }
    const top = stack[stack.length - 1];
    let payload: Uint8Array | undefined;
    const raw = async () => {
      if (payload !== undefined) return payload;
      // Check the on-disk header before reading a payload the directory says is metadata.
      if (listed) {
        if (bytes instanceof InflatedBytes) await bytes.seekDirectoryEntry(pos);
        const actual = await tagAt(bytes, pos);
        if (actual?.kind !== tag.kind || actual.type !== tag.type || actual.size !== tag.size) {
          throw new FifProblem("corrupt");
        }
      }
      payload = await dataAt(bytes, pos, tag.size);
      return payload;
    };
    const ints = async () => {
      if (tag.size % 4 !== 0) throw new FifProblem("corrupt");
      const v = view(await raw());
      return Array.from({ length: tag.size / 4 }, (_, i) => v.getInt32(4 * i));
    };
    /** A string tag's text, or undefined (and `cut` noted) when it is longer than is read. */
    const text = async (
      field: string | null,
      maxBytes = bounds.maxStringBytes,
    ): Promise<string | undefined> => {
      if (tag.type !== FIFFT.STRING) {
        if (field !== null) throw new FifProblem("person-field-unread");
        return undefined;
      }
      if (tag.size > maxBytes) {
        if (field !== null) cut.add(field);
        return undefined;
      }
      return fifString(await raw());
    };

    if (dates && isDateTag(tag.kind)) {
      const length = dateLength(tag, top);
      dates.push(dateTag(pos, tag, top, length > 0 ? await raw() : null));
      // An unsupported date layout is a date-normalization refusal. The rest of the file still
      // needs the identifier walk so a date by itself cannot gate a first import.
      if (tag.kind === FIFF.MEAS_DATE && length === 0) continue;
    }
    switch (tag.kind) {
      case FIFF.BLOCK_START: {
        // A block's kind is one integer; any other size is a damaged or hostile tag, never read.
        if (tag.size !== 4 || tag.type !== FIFFT.INT) throw new FifProblem("corrupt");
        const [kind] = await ints();
        if (kind === undefined) throw new FifProblem("corrupt");
        stack.push(kind);
        if (stack.length > bounds.maxDepth) throw new FifProblem("limit");
        if (kind === FIFFB.SUBJECT) {
          subject = {};
          header.subjects.push(subject);
        }
        break;
      }
      case FIFF.BLOCK_END: {
        const closed = stack.pop();
        if (closed === undefined || tag.size !== 4 || tag.type !== FIFFT.INT) {
          throw new FifProblem("corrupt");
        }
        const [kind] = await ints();
        if (kind !== closed) throw new FifProblem("corrupt");
        if (closed === FIFFB.SUBJECT) subject = null;
        if (
          !state.measInfoClosed &&
          closed === FIFFB.MEAS_INFO &&
          stack[stack.length - 1] === FIFFB.MEAS
        ) {
          state.measInfoClosed = true;
          header.measId = chooseMeasId(ids, header.fileId);
        }
        break;
      }
      case FIFF.BLOCK_ID:
      case FIFF.PARENT_BLOCK_ID: {
        const owner =
          top === FIFFB.MEAS ? ids.meas : top === FIFFB.MEAS_INFO ? ids.measInfo : undefined;
        if (owner && tag.type === FIFFT.ID_STRUCT && tag.size === ID_STRUCT_BYTES) {
          const id = idOf(await raw());
          if (tag.kind === FIFF.BLOCK_ID) owner.id = id;
          else owner.parent = id;
        }
        break;
      }
      default:
        // The measurement info's own tags are read from the one inside the measurement block,
        // as MNE-Python reads them: a copy elsewhere neither sets them nor carries the marks.
        if (top === FIFFB.MEAS_INFO) {
          if (!state.measInfoClosed && stack[stack.length - 2] === FIFFB.MEAS) {
            await measInfoTag(tag, header, cut, ints, text);
          }
        } else if (top === FIFFB.SUBJECT && subject !== null) {
          const at = { subject: header.subjects.length - 1, offset: pos + TAG_HEADER_BYTES };
          await subjectTag(tag, subject, cut, ints, text, raw, (v) =>
            located.push({ ...at, kind: tag.kind, type: tag.type, size: tag.size, value: v }),
          );
        } else if (
          top === FIFFB.MNE_ANNOTATIONS &&
          (tag.kind === FIFF.DESCRIPTION || ANNOTATION_EXTRAS[tag.kind] !== undefined)
        ) {
          await annotationTag(tag, header, text);
        } else if (
          !state.measInfoClosed &&
          FIFF_DATA_KINDS.has(tag.kind) &&
          !stack.includes(FIFFB.MEAS_INFO)
        ) {
          // Recorded data outside the measurement info (not an HPI epoch inside it) before the
          // measurement info has closed: the walk reads past signal to reach it.
          state.dataBeforeMeasInfo = true;
        }
    }
    if (!state.measInfoClosed && tag.next > 0) state.jumped = true;
  }
  // The tags ended. Inside an open block, the file was cut short.
  if (stack.length > 0) throw new FifProblem("corrupt");
  if (!state.measInfoClosed) header.measId = chooseMeasId(ids, header.fileId);
}

function isDateTag(kind: number): boolean {
  return (
    kind === FIFF.MEAS_DATE ||
    kind === FIFF.FILE_ID ||
    kind === FIFF.BLOCK_ID ||
    kind === FIFF.PARENT_FILE_ID ||
    kind === FIFF.PARENT_BLOCK_ID ||
    kind === FIFF.REF_FILE_ID
  );
}

/** Check lengths before reading date payloads, which may carry an unsupported encoding. */
function dateLength(tag: TagHeader, block: number | undefined): number {
  if (tag.kind !== FIFF.MEAS_DATE) {
    return tag.type === FIFFT.ID_STRUCT && tag.size === ID_STRUCT_BYTES ? tag.size : 0;
  }
  if (tag.type === FIFFT.INT && (tag.size === 4 || tag.size === 8)) return tag.size;
  if (
    block === FIFFB.MNE_ANNOTATIONS &&
    tag.type === FIFFT.DOUBLE &&
    (tag.size === 8 || tag.size === 16)
  )
    return tag.size;
  return 0;
}

function dateTag(
  pos: number,
  tag: TagHeader,
  block: number | undefined,
  raw: Uint8Array | null,
): FifDateTag {
  const prefix = tag.kind === FIFF.MEAS_DATE ? 0 : ID_STRUCT_BYTES - 8;
  const bytes = raw?.subarray(prefix) ?? null;
  const stamp = bytes && view(bytes);
  const double = tag.type === FIFFT.DOUBLE;
  return {
    kind: tag.kind,
    type: tag.type,
    offset: pos + TAG_HEADER_BYTES + prefix,
    bytes,
    seconds: stamp === null ? 0 : double ? stamp.getFloat64(0) : stamp.getInt32(0),
    microseconds:
      stamp === null
        ? 0
        : double
          ? stamp.byteLength === 16
            ? stamp.getFloat64(8)
            : 0
          : stamp.byteLength === 8
            ? stamp.getInt32(4)
            : 0,
    secondsBytes: double ? 8 : 4,
    annotationOrigin: tag.kind === FIFF.MEAS_DATE && block === FIFFB.MNE_ANNOTATIONS,
  };
}

/** The next tag's position: `next` 0 follows on, a positive `next` jumps, -1 ends the list. */
function nextPosition(pos: number, tag: TagHeader): number | null {
  if (tag.next === 0) return pos + TAG_HEADER_BYTES + tag.size;
  if (tag.next > 0) return tag.next;
  return null;
}

async function annotationTag(
  tag: TagHeader,
  header: FifHeader,
  text: (field: string, maxBytes?: number) => Promise<string | undefined>,
): Promise<void> {
  if (tag.kind === FIFF.DESCRIPTION) {
    const value = await text(ANNOTATION_DESCRIPTION, FIF_ANNOTATION_DESCRIPTION_MAX_BYTES);
    if (value !== undefined) {
      header.annotations ??= [];
      header.annotations.push(value);
    }
    return;
  }
  const extra = ANNOTATION_EXTRAS[tag.kind];
  if (extra !== undefined) {
    const value = await text(extra.field);
    if (value !== undefined) {
      header.annotationExtras ??= [];
      header.annotationExtras.push({ ...extra, value });
    }
  }
}

/** MNE-Python's choice of the measurement id (`read_meas_info`). */
function chooseMeasId(
  ids: {
    meas: { id: FifId | null; parent: FifId | null };
    measInfo: { id: FifId | null; parent: FifId | null };
  },
  fileId: FifId | null,
): FifId | null {
  return ids.measInfo.parent ?? ids.measInfo.id ?? ids.meas.id ?? ids.meas.parent ?? fileId;
}

/** A tag directly inside the measurement info block. MNE-Python keeps the last of each. */
async function measInfoTag(
  tag: TagHeader,
  header: FifHeader,
  cut: Set<string>,
  ints: () => Promise<number[]>,
  text: (field: string | null) => Promise<string | undefined>,
): Promise<void> {
  switch (tag.kind) {
    case FIFF.MEAS_DATE: {
      // Seconds and microseconds, or seconds alone (old C conversions): 8 or 4 bytes.
      if (tag.size !== 4 && tag.size !== 8) throw new FifProblem("corrupt");
      const v = await ints();
      if (v.length >= 1) header.measDate = [v[0] as number, v.length >= 2 ? (v[1] as number) : 0];
      return;
    }
    case FIFF.DESCRIPTION: {
      // A second description replaces the first, which no rule then reads.
      if (header.description !== null) cut.add("fif.description");
      const t = await text("fif.description");
      if (t !== undefined) header.description = t;
      return;
    }
    case FIFF.EXPERIMENTER: {
      // No rule scans it, but it is an operator's name: a person field, read whole or reported.
      if (header.experimenter !== null) cut.add("fif.experimenter");
      const t = await text("fif.experimenter");
      if (t !== undefined) header.experimenter = t;
      return;
    }
    case FIFF.PROJ_NAME: {
      const t = await text(null);
      if (t !== undefined) header.projName = t;
      return;
    }
    case FIFF.PROJ_ID: {
      if (tag.size !== 4) throw new FifProblem("corrupt");
      const v = await ints();
      if (v.length >= 1) header.projId = v[0] as number;
      return;
    }
  }
}

/** A tag directly inside a subject block. */
async function subjectTag(
  tag: TagHeader,
  subject: FifSubject,
  cut: Set<string>,
  ints: () => Promise<number[]>,
  text: (field: string | null) => Promise<string | undefined>,
  raw: () => Promise<Uint8Array>,
  locate: (value: string | number | null) => void,
): Promise<void> {
  const key = SUBJECT_STRINGS[tag.kind];
  if (key !== undefined) {
    const field = SUBJECT_FIELD[key] ?? null;
    // A string given twice in one block: the later replaces the earlier, which no rule reads.
    if (field !== null && subject[key] !== undefined) cut.add(field);
    const t = await text(field);
    if (t !== undefined) {
      (subject as Record<string, unknown>)[key] = t;
      if (key !== "comment") locate(t);
    }
    return;
  }
  switch (tag.kind) {
    case FIFF.SUBJ_BIRTH_DAY: {
      // A Julian day number (`FIFFT_JULIAN`, or a plain integer). Anything else is still a
      // birthday the file holds, which the rule cannot place in a year: null.
      const julian =
        (tag.type === FIFFT.JULIAN || tag.type === FIFFT.INT) && tag.size === 4
          ? view(await raw()).getInt32(0)
          : null;
      subject.birthday = julian;
      locate(julian);
      return;
    }
    case FIFF.SUBJ_ID:
    case FIFF.SUBJ_SEX:
    case FIFF.SUBJ_HAND: {
      if (tag.size !== 4) return;
      const [v] = await ints();
      const field = tag.kind === FIFF.SUBJ_ID ? "id" : tag.kind === FIFF.SUBJ_SEX ? "sex" : "hand";
      subject[field] = v as number;
      return;
    }
    case FIFF.SUBJ_WEIGHT:
    case FIFF.SUBJ_HEIGHT: {
      if (tag.type !== FIFFT.FLOAT || tag.size !== 4) return;
      const v = view(await raw()).getFloat32(0);
      subject[tag.kind === FIFF.SUBJ_WEIGHT ? "weight" : "height"] = v;
      return;
    }
  }
}

// ---------------------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------------------

/** What MNE-Python's `anonymize` writes into the name, experimenter and project fields. */
export const MNE_ANONYMIZED = "mne_anonymize";

/** The description MNE-Python's `anonymize` writes. */
export const MNE_ANONYMIZED_DESCRIPTION =
  "Anonymized using a time shift to preserve age at acquisition";

/**
 * Whether a file carries MNE-Python's anonymize marks (owner's ruling of 2026-12-03: a birthday in
 * such a file does not fire). Since MNE-Python commit e07cc5059 (2019-10-06), the change that
 * began shifting the birthday rather than deleting the subject block, `anonymize_info`
 * (`mne/_fiff/meas_info.py`, 1.13.2) always writes BOTH marks: the experimenter `mne_anonymize`
 * and the description {@link MNE_ANONYMIZED_DESCRIPTION}. A file carries the marks only when its
 * measurement info, the one inside the measurement block (where the walk reads both), holds both.
 * One alone is not the anonymizer's work, and neither are the other values it writes (names
 * `mne_anonymize`, `his_id` `0`, a project name, zeroed machine ids, shifted dates), which a
 * person or another writer can leave too.
 */
export function hasMneAnonymizeMarks(
  header: Pick<FifHeader, "experimenter" | "description">,
): boolean {
  return (
    header.experimenter === MNE_ANONYMIZED && header.description === MNE_ANONYMIZED_DESCRIPTION
  );
}

/**
 * Words that stand in a FIF name field for "no name": the field's own name typed in
 * (`Firstname`), a role (`subj`), or a redaction (`xxx`); each seen in public OpenNeuro FIF files
 * (card R1's false-positive run), or MNE-Python's own placeholder. Compared whole, ignoring case.
 */
export const FIF_NAME_PLACEHOLDERS: ReadonlySet<string> = new Set([
  // The shared redaction markers (`removed`, `redacted`, ...), never a name in any reader.
  ...REDACTION_MARKERS,
  MNE_ANONYMIZED,
  "anonymous",
  "anon",
  "firstname",
  "lastname",
  "middlename",
  "first",
  "last",
  "name",
  "noname",
  "subj",
  "subject",
  "participant",
  "patient",
  "test",
  "xx",
  "xxx",
]);

/**
 * A code: one token of letters, digits, `_` and `-` that holds a digit (`S01`, `Color01_sess01`).
 * A person's name holds no digit, so in a field meant for a name such a token is a code; a name
 * fused to digits (`john3`) is a known miss, as it is for the scanner's word test.
 */
const CODE_WITH_DIGIT = /^(?=.*\p{N})[\p{L}\p{N}_-]+$/u;

/** One character of a script whose single characters are words: Han, Hangul, kana. */
const IDEOGRAPHIC = /^[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]$/u;

/** Letters and digits only, lowercase: `empty-room` and `emptyroom` compare equal. */
const bare = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Whether a value is the BIDS subject label of the path, with or without `sub-` or punctuation. */
function isOwnLabel(value: string, path: string): boolean {
  const label = bidsSubjectLabel(path);
  if (label === null) return false;
  const v = bare(value);
  return v === bare(label) || v === `sub${bare(label)}`;
}

/**
 * Whether a value is one of the letter or digit runs of the path's BIDS subject label (`Mb` and
 * `160304` in `sub-Mb160304`): it tells nothing the file's own path does not, and a label that
 * holds a name is the path rule's (`path-subject-label`). Any other part of the label is not
 * (`Marlow` in `sub-Marlowe01`).
 */
function isInLabel(value: string, path: string): boolean {
  const label = bidsSubjectLabel(path);
  if (label === null) return false;
  const v = bare(value);
  const runs: string[] = label.toLowerCase().match(/\p{L}+|\p{N}+/gu) ?? [];
  return v !== "" && runs.includes(v);
}

/** How a subject's name field reads: a name, the experimenter's own name, or no name. */
export type FifNameReading = "name" | "experimenter" | "none";

/**
 * How a subject's first, middle or last name reads (on text with references decoded,
 * {@link ruleText}). `none` for a placeholder (an empty value, `n/a` and the like, or one of
 * {@link FIF_NAME_PLACEHOLDERS}), the BIDS subject label of the file's path or one of its letter or
 * digit runs, text with no letter, one character of an alphabet (an initial; one Han, Hangul or
 * kana character can be a whole surname and is read), or a code that holds a digit
 * ({@link CODE_WITH_DIGIT}). `experimenter` when it is the file's own experimenter field: an
 * operator who typed their own name into the subject's names, a person but most likely not the
 * participant (the owner's decision of 2026-12-03 is that an experimenter names no participant),
 * so a person decides (review). `name` otherwise: a name field holding a word of two letters or
 * more is a name, however short (`Li`).
 */
export function readFifName(
  value: string,
  path: string,
  experimenter?: string | null,
): FifNameReading {
  const v = value.trim();
  const lower = v.toLowerCase();
  if (EMPTY_VALUES.has(lower) || FIF_NAME_PLACEHOLDERS.has(lower)) return "none";
  if (isOwnLabel(v, path) || isInLabel(v, path)) return "none";
  if (!/\p{L}/u.test(v)) return "none";
  if ([...v].length < 2 && !IDEOGRAPHIC.test(v)) return "none";
  if (CODE_WITH_DIGIT.test(v)) return "none";
  if (experimenter && lower === experimenter.trim().toLowerCase()) return "experimenter";
  return "name";
}

/**
 * How `his_id` reads: SNIRF's `SubjectID` rule (`readSubjectId`), after the subject label compared
 * without punctuation (`empty-room` beside `sub-emptyroom`). `name` (a word of letters the name
 * test flags) is an identifier, as SNIRF's `snirf-subject-name` is; `freetext` is for review.
 */
export function readFifHisId(value: string, path: string): SubjectIdReading {
  if (isOwnLabel(value.trim(), path)) return "none";
  return readSubjectId(value, path);
}

/** A UTC calendar date from seconds since 1970, as `YYYY-MM-DD`, or null when out of range. */
function isoDay(ms: number): string | null {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

/** A birthday's Julian day number as a calendar date (MNE `_julian_to_date`), or null. */
export function julianToIso(julian: number): string | null {
  return isoDay((julian - JULIAN_1970) * 86_400_000);
}

/** The earliest birthday the rule reads as one: an earlier date is a filler, not a birth. */
export const EARLIEST_BIRTHDAY = "1850-01-01";

/**
 * How a birthday tag reads: `none` when it is no birthday (a Julian day before
 * {@link EARLIEST_BIRTHDAY}, after `latest` (the measurement date, else today), or outside the
 * calendar's range), `year` on 1 January (year-only),
 * `day` for a finer date, and `day` too for a tag that is not a Julian day (`null`): a birthday
 * the rule cannot place in a year is reported as one that is finer.
 */
export function readBirthday(
  julian: number | null,
  latest: string = new Date().toISOString().slice(0, 10),
): "none" | "year" | "day" {
  if (julian === null) return "day";
  const iso = julianToIso(julian);
  if (iso === null || iso.startsWith("-") || iso < EARLIEST_BIRTHDAY) return "none";
  // Born after the recording (or after today, when the file has no measurement date): a filler.
  if (iso > latest) return "none";
  return iso.endsWith("-01-01") ? "year" : "day";
}

/**
 * A timestamp (seconds, microseconds) as the date it falls on (UTC), or null when it is MNE's
 * "no date" stamp.
 */
export function stampToIso(secs: number, usecs: number): string | null {
  if (secs === 0 && usecs === DATE_NONE_USECS) return null;
  return isoDay(secs * 1000);
}

/** A date finer than the year: not null and not 1 January (the year-only form). */
const dayPrecise = (iso: string | null): iso is string => iso !== null && !iso.endsWith("-01-01");

/** The free-text rules on one value, with the event-label name rule for descriptions. */
function freeText(value: string, field: string, cut: Set<string>, checkName = false): Finding[] {
  const capped = capText(value);
  if (capped.cut) cut.add(field);
  const text = capped.text;
  const name = checkName ? personNameIn(text) : null;
  const findings: Finding[] = [];
  if (name !== null) {
    findings.push({ kind: "fif-annotation-name", severity: "review", field, shape: shapeOf(name) });
  }
  if (scanTextForLocalPaths(text).length > 0 || contactIn(text) !== null) {
    findings.push({ kind: "fif-freetext", severity: "review", field, shape: shapeOf(text) });
  }
  return findings;
}

/** MNE's sanitized lists separate values with colons and escape literal colons as {COLON}. */
const annotationLabels = (value: string) =>
  value.split(":").map((label) => label.replaceAll("{COLON}", ":"));

function* annotationJson(value: string, field: string, cut: Set<string>): Generator<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    cut.add(field);
    return;
  }
  const pending: unknown[] = [parsed];
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item === "string") yield item;
    else if (Array.isArray(item)) {
      for (const entry of item) pending.push(entry);
    } else if (item !== null && typeof item === "object") {
      for (const [key, entry] of Object.entries(item)) {
        yield key;
        pending.push(entry);
      }
    }
  }
}

/**
 * The FIF rules over a walked header, for the file at `path`. Fields named in `cut` were read
 * only in part; a value past the text rules' bound also makes the read `person-field-unread`.
 */
export function scanFifHeader(
  header: FifHeader,
  path: string,
  cut: Set<string>,
  originalMeasurementDay?: string,
): Finding[] {
  const out: Finding[] = [];
  const add = (kind: FindingKind, severity: "identifier" | "review", field: string, text: string) =>
    out.push({ kind, severity, field, shape: shapeOf(text) });

  if (header.gzip?.name) out.push(...freeText(header.gzip.name, "gzip.fname", cut));
  if (header.gzip?.comment) out.push(...freeText(header.gzip.comment, "gzip.fcomment", cut));

  const anonymized = hasMneAnonymizeMarks(header);
  const latest = latestBirthday(header, originalMeasurementDay);
  const experimenter = header.experimenter && ruleText(header.experimenter);
  for (const s of header.subjects) {
    for (const key of ["firstName", "middleName", "lastName"] as const) {
      const field = SUBJECT_FIELD[key] as string;
      const value = s[key];
      if (value === undefined) continue;
      const read = nameRule(value, path, experimenter);
      if (read.cut) cut.add(field);
      if (read.severity !== null) {
        if (read.cut) add("fif-subject-name", read.severity, field, read.text);
        else out.push(nameFinding("fif-subject-name", read.severity, field, read.text));
      }
    }
    if (s.hisId !== undefined) {
      const read = hisIdRule(s.hisId, path);
      const field = SUBJECT_FIELD.hisId as string;
      if (read.cut) cut.add(field);
      if (read.severity !== null) {
        add("fif-subject-id", read.severity, field, read.text.trim());
      }
    }
    // A birthday in a file MNE-Python anonymized was shifted with the measurement date: the
    // owner's ruling of 2026-12-03 is that it does not fire ({@link hasMneAnonymizeMarks}).
    if (s.birthday !== undefined && birthdayFires(s.birthday, anonymized, latest)) {
      const iso = s.birthday === null ? null : julianToIso(s.birthday);
      add("fif-birthday", "identifier", "fif.subject.birthday", iso ?? "?");
    }
    if (s.comment !== undefined) {
      out.push(...freeText(ruleText(s.comment), SUBJECT_FIELD.comment as string, cut));
    }
  }

  if (header.description !== null) {
    out.push(...freeText(ruleText(header.description), "fif.description", cut));
  }
  for (const list of header.annotations ?? []) {
    for (const description of annotationLabels(list)) {
      out.push(...freeText(ruleText(description), ANNOTATION_DESCRIPTION, cut, true));
    }
  }
  for (const { field, value, json } of header.annotationExtras ?? []) {
    const labels = json ? annotationJson(value, field, cut) : annotationLabels(value);
    for (const label of labels) {
      out.push(...freeText(ruleText(label), field, cut));
    }
  }
  const dated: Array<[string, string | null]> = [
    ["fif.meas_date", fifMeasurementDay(header)],
    ["fif.file_id", header.fileId && stampToIso(header.fileId.secs, header.fileId.usecs)],
    ["fif.meas_id", header.measId && stampToIso(header.measId.secs, header.measId.usecs)],
  ];
  for (const [field, iso] of dated) {
    if (dayPrecise(iso)) add("fif-meas-date", "review", field, iso);
  }
  return foldFindings(out);
}

/** What a name or `his_id` rule says of one value: the severity it fires at, if any. */
interface FieldRule {
  /** The text the rule read: references decoded, cut to the text rules' bound. */
  text: string;
  cut: boolean;
  severity: "identifier" | "review" | null;
}

/** The name rule on one first, middle or last name ({@link readFifName}). */
function nameRule(value: string, path: string, experimenter: string | null): FieldRule {
  const capped = capText(ruleText(value));
  const reading = readFifName(capped.text, path, experimenter);
  const severity = reading === "none" ? null : reading === "name" ? "identifier" : "review";
  return { ...capped, severity };
}

/** The `his_id` rule on one value ({@link readFifHisId}). */
function hisIdRule(value: string, path: string): FieldRule {
  const capped = capText(ruleText(value));
  const reading = readFifHisId(capped.text, path);
  const severity = reading === "none" ? null : reading === "name" ? "identifier" : "review";
  return { ...capped, severity };
}

export function fifMeasurementDay(header: FifHeader): string | null {
  return header.measDate && stampToIso(...header.measDate);
}

/** Use the original day when known. A year-only date bounds birthdays by the end of that year. */
function latestBirthday(header: FifHeader, originalMeasurementDay?: string): string {
  if (originalMeasurementDay !== undefined) return originalMeasurementDay;
  const measured = fifMeasurementDay(header);
  if (measured?.endsWith("-01-01")) return `${measured.slice(0, -6)}-12-31`;
  return measured ?? new Date().toISOString().slice(0, 10);
}

/** Whether a birthday fires `fif-birthday`: finer than the year, in a file MNE did not anonymize. */
function birthdayFires(julian: number | null, anonymized: boolean, latest: string): boolean {
  return !anonymized && readBirthday(julian, latest) === "day";
}

/** The subject fields a scrub replaces, by tag kind. */
export const FIF_SCRUBBED_FIELDS = {
  [FIFF.SUBJ_FIRST_NAME]: "first_name",
  [FIFF.SUBJ_MIDDLE_NAME]: "middle_name",
  [FIFF.SUBJ_LAST_NAME]: "last_name",
  [FIFF.SUBJ_HIS_ID]: "his_id",
  [FIFF.SUBJ_BIRTH_DAY]: "birthday",
} as const;

export type FifScrubbedField = (typeof FIF_SCRUBBED_FIELDS)[keyof typeof FIF_SCRUBBED_FIELDS];

/** A located tag whose value fires an identifier finding, and so must be replaced. */
export interface FifIdentifierTag extends FifLocatedTag {
  field: FifScrubbedField;
}

/**
 * Every located subject tag ({@link FifRead.located}) whose value the rules call an IDENTIFIER, by
 * the same rule functions {@link scanFifHeader} applies to the header: a first, middle or last name
 * that reads as a name, a `his_id` that reads as a name, and a birthday finer than the year in a
 * file without MNE-Python's anonymize marks. Each occurrence is judged on its own value, so a
 * duplicated tag whose earlier copy holds a name is found although the header keeps the last.
 * Review-severity values (an experimenter's own name, a free-text `his_id`) are not identifiers
 * and are not returned.
 */
export function locateFifIdentifiers(
  read: FifRead,
  path: string,
  originalMeasurementDay?: string,
): FifIdentifierTag[] {
  const { header } = read;
  const anonymized = hasMneAnonymizeMarks(header);
  const latest = latestBirthday(header, originalMeasurementDay);
  const experimenter = header.experimenter && ruleText(header.experimenter);
  const out: FifIdentifierTag[] = [];
  for (const t of read.located) {
    const field = FIF_SCRUBBED_FIELDS[t.kind as keyof typeof FIF_SCRUBBED_FIELDS];
    if (field === undefined) continue;
    let fires: boolean;
    if (field === "birthday") {
      fires = typeof t.value !== "string" && birthdayFires(t.value, anonymized, latest);
    } else if (typeof t.value !== "string") {
      fires = false;
    } else if (field === "his_id") {
      fires = hisIdRule(t.value, path).severity === "identifier";
    } else {
      fires = nameRule(t.value, path, experimenter).severity === "identifier";
    }
    if (fires) out.push({ ...t, field });
  }
  return out;
}

/**
 * The one place the FIF reader decides whether a read was whole: the screen (`scanFif`) and the
 * scrub (`patchOfRead`) both ask it, so they never disagree on a cut field.
 */
export function fifCoverage(
  read: FifRead,
  path: string,
  originalMeasurementDay?: string,
): { findings: Finding[]; incomplete?: ReaderIncompleteReason } {
  const cut = new Set(read.cut);
  const findings = scanFifHeader(read.header, path, cut, originalMeasurementDay);
  const incomplete = cut.size > 0 ? "person-field-unread" : read.incomplete;
  return { findings, incomplete };
}

export async function scanFif(
  src: RangeSource,
  path: string,
  limits: ReaderLimits,
  originalMeasurementDay?: string,
): Promise<ReaderResult> {
  const read = await readFif(src, limits);
  const { findings, incomplete } = fifCoverage(read, path, originalMeasurementDay);
  return incomplete === undefined
    ? { findings, coverage: "complete" }
    : { findings, coverage: "partial", incomplete };
}

export const FIF_READER: FormatReader = {
  id: "fif",
  extensions: [".fif", ".fif.gz"],
  limits: FIF_READER_LIMITS,
  version: "3",
  scan: scanFif,
};
