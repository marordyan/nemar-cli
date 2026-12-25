/**
 * The FIF header scrub (`shared/scrub/fif-patch.ts`, ADR 0159): a FIF recording's names, a `his_id`
 * read as a name and a birthday finer than the year are replaced in place, size for size, on R1's
 * real fixtures and on edited copies (`test/fixtures/fif/README.md`, which also says how the split
 * fixtures and the oracle files under `scrub/` were made).
 *
 * What MNE-Python reads from a patched file is the committed output of `scripts/dev/fif-oracle.py
 * --data-checksum` over the bytes this patcher writes (`scrub/<file>.patched.json`), beside the same
 * over the original (`scrub/<file>.original.json`): the test first shows that the patcher still
 * writes exactly those bytes (`file_sha256`), then compares the two readings.
 *
 * CI TIER: unit-pure. Offline.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { type ReaderIncompleteReason, bufferSource } from "../shared/identifier-readers";
import { FIF_BOUNDS, FIF_READER, fifCoverage, julianToIso, readFif } from "../shared/readers/fif";
import {
  type PatchRange,
  applyPatchRanges,
  complementEqual,
  firstOfYearJulian,
  planFifPatch,
  proveFifPatch,
  replacementString,
} from "../shared/scrub/fif-patch";

const DIR = join(import.meta.dir, "fixtures", "fif");
const load = (name: string) => new Uint8Array(readFileSync(join(DIR, name)));
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

const EDITED = "sub-A0523_edited_meg.fif";
const ANONYMIZED = "sub-A0523_edited-anonymized_meg.fif";
const RAW = "sub-01_task-audiovisual_run-01_meg.fif";
const SPLIT_REAL = "sub-A0523_ses-02_task-lexicaldecision_split-02_meg.fif";
const ICA = "sub-003_ses-01_task-AversiveLearningReplay_proc-ICA.fif.gz";
const EDITED_GZ = "sub-003_edited-gzip-header_proc-ICA.fif.gz";
const SPLIT1 = "sub-A0523_task-edited_split-01_meg.fif";
const SPLIT2 = "sub-A0523_task-edited_split-02_meg.fif";

/** The path each file is scrubbed at: its BIDS subject label is what a name becomes. */
const at = (name: string) => {
  const label = /^sub-([A-Za-z0-9]+)/.exec(name)?.[1] as string;
  return `sub-${label}/meg/${name}`;
};

interface OracleReading {
  file_sha256: string;
  data_tags_sha256?: string;
  data_sha256?: string;
  description: string | null;
  experimenter: string | null;
  meas_date: [number, number] | null;
  subject_info: Record<string, string | number> | null;
  [field: string]: unknown;
}
const reading = (name: string, which: "original" | "patched"): OracleReading =>
  JSON.parse(readFileSync(join(DIR, "scrub", `${name}.${which}.json`), "utf8")) as OracleReading;
const dateReading = (which: "original" | "january"): OracleReading =>
  JSON.parse(readFileSync(join(DIR, "dates", `${RAW}.${which}.json`), "utf8")) as OracleReading;

/** Every tag header of a plain FIF file, by position, following `next` as the reader does. */
function tagHeaders(bytes: Uint8Array): Map<number, string> {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Map<number, string>();
  let pos = 0;
  while (pos + 16 <= bytes.length && !out.has(pos)) {
    const size = v.getInt32(pos + 8);
    const next = v.getInt32(pos + 12);
    out.set(pos, Buffer.from(bytes.subarray(pos, pos + 16)).toString("hex"));
    if (size < 0) break;
    if (next === 0) pos = pos + 16 + size;
    else if (next > 0) pos = next;
    else break;
  }
  return out;
}

const spans = (ranges: readonly PatchRange[]) =>
  ranges.map((r) => ({ offset: r.offset, length: r.bytes.length }));

/** Patch a file as the scrub does and check every property the card names. */
async function patchAndProve(name: string, bytes = load(name)) {
  const path = at(name);
  const plan = await planFifPatch(bufferSource(bytes), path);
  expect(plan.incomplete).toBeUndefined();
  expect(plan.refused).toBeUndefined();
  const patched = applyPatchRanges(bytes, plan.ranges);
  // Size, every tag header (kind, type, size and next) and every byte outside the ranges.
  expect(patched.length).toBe(bytes.length);
  expect([...tagHeaders(patched)]).toEqual([...tagHeaders(bytes)]);
  expect(complementEqual(bytes, patched, spans(plan.ranges))).toBe(true);
  // Each range is exactly a tag's data: the tag header before it says that size.
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const r of plan.ranges) expect(v.getInt32(r.offset - 16 + 8)).toBe(r.bytes.length);
  // The reader finds no identifier afterwards, and the proof agrees.
  const after = await FIF_READER.scan(bufferSource(patched), path, FIF_READER.limits);
  expect(after.coverage).toBe("complete");
  expect(after.findings.filter((f) => f.severity === "identifier")).toEqual([]);
  expect(
    await proveFifPatch(bufferSource(bytes), bufferSource(patched), path, plan.ranges),
  ).toEqual({ ok: true });
  return { plan, patched };
}

describe("FIF patch on the real fixtures and edited copies", () => {
  test("the edited copy: three names and the birthday replaced, his_id as a code left", async () => {
    const { plan, patched } = await patchAndProve(EDITED);
    expect(plan.fields).toEqual(["birthday", "first_name", "last_name", "middle_name"]);
    expect(sha256(patched)).toBe(reading(EDITED, "patched").file_sha256);
  });

  test("a his_id that reads as a name is replaced too", async () => {
    // The edited copy's `his_id` (`Marlow87`, a code) rewritten in place to letters only.
    const bytes = load(EDITED);
    const from = Buffer.from(bytes).indexOf(Buffer.from("Marlow87", "latin1"));
    expect(from).toBeGreaterThan(0);
    bytes.set(Buffer.from("Marlowee", "latin1"), from);
    const { plan, patched } = await patchAndProve(EDITED, bytes);
    expect(plan.fields).toContain("his_id");
    expect(Buffer.from(patched.subarray(from, from + 8)).toString("latin1")).toBe("A0523\0\0\0");
  });

  test("both parts of a split recording are patched on their own, the same way", async () => {
    for (const name of [SPLIT1, SPLIT2]) {
      const { plan, patched } = await patchAndProve(name);
      expect(plan.fields).toEqual(["birthday", "first_name", "his_id", "last_name", "middle_name"]);
      expect(sha256(patched)).toBe(reading(name, "patched").file_sha256);
    }
  });

  test("files with nothing to replace are left whole: MNE-anonymized, no subject block, a code", async () => {
    for (const name of [ANONYMIZED, RAW, SPLIT_REAL, ICA, EDITED_GZ]) {
      const plan = await planFifPatch(bufferSource(load(name)), at(name));
      expect(plan.incomplete, name).toBeUndefined();
      expect(plan.refused, name).toBeUndefined();
      expect(plan.ranges, name).toEqual([]);
    }
    // The anonymized copy carries a full (shifted) birthday, which its marks exempt.
    const anon = await FIF_READER.scan(bufferSource(load(ANONYMIZED)), at(ANONYMIZED), {
      ...FIF_READER.limits,
    });
    expect(anon.findings.filter((f) => f.severity === "identifier")).toEqual([]);
  });

  test("a .fif.gz that needs a scrub is refused with a named reason, never skipped", async () => {
    const gz = gzipSync(load(EDITED));
    const plan = await planFifPatch(bufferSource(gz), at(EDITED));
    expect(plan.refused).toBe("fif-gzip");
    expect(plan.tags.length).toBeGreaterThan(0);
    expect(plan.ranges).toEqual([]);
  });
});

describe("what MNE-Python reads from the patched files (oracle, committed)", () => {
  for (const name of [EDITED, SPLIT1, SPLIT2]) {
    test(`${name}: data unchanged, only the replaced subject fields differ`, () => {
      const was = reading(name, "original");
      const now = reading(name, "patched");
      expect(now.file_sha256).not.toBe(was.file_sha256);
      expect(now.data_tags_sha256).toBe(was.data_tags_sha256 as string);
      expect(now.data_sha256).toBe(was.data_sha256 as string);
      // Every other field MNE-Python reads is what it was.
      for (const field of Object.keys(was)) {
        if (field === "file_sha256" || field === "subject_info") continue;
        expect(now[field], field).toEqual(was[field]);
      }
      const before = was.subject_info as Record<string, string | number>;
      const after = now.subject_info as Record<string, string | number>;
      for (const kept of ["id", "sex", "hand", "weight", "height"]) {
        expect(after[kept], kept).toEqual(before[kept]);
      }
      // The year of the birthday is kept, its month and day are gone.
      expect(String(after.birthday)).toBe(`${String(before.birthday).slice(0, 4)}-01-01`);
      expect(after.birthday_julian).toBe(firstOfYearJulian(before.birthday_julian as number));
      // Each name holds the subject label, cut or NUL-padded to the tag's own length.
      for (const field of ["first_name", "middle_name", "last_name"]) {
        const value = String(after[field]);
        expect(value.length, field).toBe(String(before[field]).length);
        expect("A0523".startsWith(value.replace(/\0+$/, "")), field).toBe(true);
      }
    });
  }
});

describe("applying a patch", () => {
  test("returns a copy and leaves the original, a Buffer included, as it was", () => {
    const original = Buffer.from("0123456789", "latin1");
    const out = applyPatchRanges(original, [{ offset: 2, bytes: Uint8Array.from([0, 0]) }]);
    expect(Buffer.from(out).toString("latin1")).toBe("01\u0000\u0000456789");
    expect(original.toString("latin1")).toBe("0123456789");
  });
});

describe("the replacement bytes", () => {
  test("1 January of the same year, in the reader's calendar", () => {
    for (const iso of ["1987-06-14", "2000-12-31", "1900-03-01", "2024-02-29"]) {
      const julian = Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000) + 2440588;
      expect(julianToIso(firstOfYearJulian(julian))).toBe(`${iso.slice(0, 4)}-01-01`);
    }
  });

  test("the label cut or padded with NUL bytes; NUL bytes alone when it would still read as a name", () => {
    const text = (b: Uint8Array) => Buffer.from(b).toString("latin1");
    expect(text(replacementString("last_name", 8, "sub-A0523/meg/x.fif"))).toBe("A0523\0\0\0");
    expect(text(replacementString("last_name", 3, "sub-A0523/meg/x.fif"))).toBe("A05");
    // `em` (an all-letter label cut short) reads as a name: NUL bytes instead.
    expect(text(replacementString("last_name", 2, "sub-emptyroom/meg/x.fif"))).toBe("\0\0");
    expect(text(replacementString("his_id", 9, "sub-emptyroom/meg/x.fif"))).toBe("emptyroom");
    // No label in the path, or one outside ISO 8859-1.
    expect(text(replacementString("first_name", 4, "derivatives/x.fif"))).toBe("\0\0\0\0");
    expect(text(replacementString("first_name", 4, "sub-王二/x.fif"))).toBe("\0\0\0\0");
  });
});

/** A FIF file built tag by tag (`test/readers-fif.test.ts` builds its own the same way). */
function tag(kind: number, type: number, data: Uint8Array) {
  const out = new Uint8Array(16 + data.length);
  const v = new DataView(out.buffer);
  v.setInt32(0, kind);
  v.setUint32(4, type);
  v.setInt32(8, data.length);
  v.setInt32(12, 0);
  out.set(data, 16);
  return out;
}
const int32 = (...values: number[]) => {
  const out = new Uint8Array(4 * values.length);
  values.forEach((x, i) => new DataView(out.buffer).setInt32(4 * i, x));
  return out;
};
const latin1 = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const fifFile = (...subject: Uint8Array[]) =>
  new Uint8Array(
    Buffer.concat([
      tag(100, 31, int32(1, 0, 0, 0, 0)),
      tag(104, 3, int32(100)),
      tag(104, 3, int32(101)),
      tag(104, 3, int32(106)),
      ...subject,
      tag(105, 3, int32(106)),
      tag(105, 3, int32(101)),
      tag(105, 3, int32(100)),
    ]),
  );

const asSeconds = (iso: string) => Date.parse(iso) / 1000;
const firstStamp = asSeconds("2023-06-07T12:34:56Z");
const firstJanuary = asSeconds("2023-01-01T12:34:56Z");
const secondStamp = asSeconds("1968-02-29T23:59:59Z");
const secondJanuary = asSeconds("1968-01-01T23:59:59Z");
const datePath = "sub-07/meg/sub-07_task-rest_meg.fif";

/** Recording stamps in both integer layouts, plus IDs spread across the tag list. */
function datedFif(
  first: number,
  second: number,
  buffers: readonly Uint8Array[] = [],
  tail: readonly Uint8Array[] = [],
  annotationOrigin = first,
) {
  const id = (kind: number, secs: number, usecs: number) =>
    tag(kind, 31, int32(1, 11, 22, secs, usecs));
  const annotationStamp = Buffer.alloc(16);
  annotationStamp.writeDoubleBE(annotationOrigin, 0);
  annotationStamp.writeDoubleBE(123456, 8);
  return Buffer.concat([
    id(100, first, 123456),
    tag(104, 3, int32(100)),
    id(103, second, 9),
    tag(104, 3, int32(101)),
    id(110, first, 123456),
    tag(204, 3, int32(second)),
    tag(204, 3, int32(first, 123456)),
    tag(105, 3, int32(101)),
    tag(104, 3, int32(3810)),
    tag(204, 5, annotationStamp),
    tag(105, 3, int32(3810)),
    tag(104, 3, int32(102)),
    ...buffers,
    tag(105, 3, int32(102)),
    id(103, first, 987654),
    id(109, second, 444),
    id(116, second, 444),
    id(110, 0, 2 ** 31 - 1),
    ...tail,
    tag(105, 3, int32(100)),
  ]);
}

describe("FIF acquisition dates on new recordings", () => {
  test("MNE reads the January measurement and the original samples", async () => {
    const original = load(RAW);
    const plan = await planFifPatch(bufferSource(original), at(RAW), undefined, "dates");
    expect(plan.incomplete).toBeUndefined();
    expect(plan.dates?.refused).toBeUndefined();
    const patched = applyPatchRanges(original, plan.dates?.ranges ?? []);
    const was = dateReading("original");
    const now = dateReading("january");
    expect(sha256(original)).toBe(was.file_sha256);
    expect(sha256(patched)).toBe(now.file_sha256);
    expect(now.meas_date).toEqual([asSeconds("1921-01-01T19:01:10Z"), 720100]);
    expect(now.data_tags_sha256).toBe(was.data_tags_sha256 as string);
    expect(now.data_sha256).toBe(was.data_sha256 as string);
  });

  test("every timestamp keeps its year and clock, and every other byte stays identical", async () => {
    const original = datedFif(firstStamp, secondStamp);
    const plan = await planFifPatch(bufferSource(original), datePath, undefined, "dates");
    expect(plan.dates?.refused).toBeUndefined();
    const ranges = plan.dates?.ranges ?? [];
    expect(ranges).toHaveLength(9);
    const patched = applyPatchRanges(original, ranges);
    expect(Buffer.from(patched)).toEqual(datedFif(firstJanuary, secondJanuary));
    expect(complementEqual(original, patched, spans(ranges))).toBe(true);
    const result = await readFif(bufferSource(patched), FIF_READER.limits, FIF_BOUNDS, true);
    expect(result.incomplete).toBeUndefined();
    expect(result.header.measDate).toEqual([firstJanuary, 123456]);
    expect(result.header.fileId).toMatchObject({ secs: firstJanuary, usecs: 123456 });
    expect(result.header.measId).toMatchObject({ secs: firstJanuary, usecs: 123456 });
    expect(result.dates.map(({ seconds, microseconds }) => [seconds, microseconds])).toEqual([
      [firstJanuary, 123456],
      [secondJanuary, 9],
      [firstJanuary, 123456],
      [secondJanuary, 0],
      [firstJanuary, 123456],
      [firstJanuary, 123456],
      [firstJanuary, 987654],
      [secondJanuary, 444],
      [secondJanuary, 444],
      [0, 2 ** 31 - 1],
    ]);
    expect(
      (await planFifPatch(bufferSource(patched), datePath, undefined, "dates")).dates?.ranges,
    ).toEqual([]);
    expect((await planFifPatch(bufferSource(original), datePath)).ranges).toEqual([]);
  });

  test("a December UTC stamp keeps its year and clock even when Tokyo is already in January", async () => {
    const previous = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    try {
      const december = asSeconds("2023-12-31T23:59:59Z");
      const january = asSeconds("2024-01-01T00:00:00Z");
      const original = datedFif(december, january, [], [tag(204, 3, int32(0, 0))]);
      const plan = await planFifPatch(bufferSource(original), datePath, undefined, "dates");
      expect(plan.dates?.refused).toBeUndefined();
      expect(plan.dates?.ranges).toHaveLength(5);
      const patched = applyPatchRanges(original, plan.dates?.ranges ?? []);
      expect(Buffer.from(patched)).toEqual(
        datedFif(asSeconds("2023-01-01T23:59:59Z"), january, [], [tag(204, 3, int32(0, 0))]),
      );
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "TZ");
      else process.env.TZ = previous;
    }
  });

  test("annotation and measurement origins that would shift by different amounts refuse the file", async () => {
    const differentMonth = asSeconds("2023-07-07T12:34:56Z");
    const original = datedFif(firstStamp, secondStamp, [], [], differentMonth);
    const plan = await planFifPatch(bufferSource(original), datePath, undefined, "dates");
    expect(plan.incomplete).toBeUndefined();
    expect(plan.dates).toEqual({ refused: true, ranges: [] });
  });

  test("unsupported stamps and compressed FIFs refuse every acquisition date", async () => {
    const unsupported = datedFif(firstStamp, secondStamp, [], [tag(204, 3, int32(1, 2, 3))]);
    // INT32_MAX is the MNE no-date sentinel only when the seconds are zero.
    const badId = tag(103, 31, int32(1, 11, 22, firstStamp, 2 ** 31 - 1));
    const invalidMicros = datedFif(firstStamp, secondStamp, [], [badId]);
    const gzip = gzipSync(datedFif(firstStamp, secondStamp));
    for (const bytes of [unsupported, invalidMicros, gzip]) {
      const plan = await planFifPatch(bufferSource(bytes), datePath, undefined, "dates");
      expect(plan.dates).toEqual({ refused: true, ranges: [] });
    }
  });

  test("acquisition dates in a plain FIF named .fif.gz are refused", async () => {
    const original = datedFif(firstStamp, secondStamp);
    const plan = await planFifPatch(bufferSource(original), `${datePath}.gz`, undefined, "dates");
    expect(plan.incomplete).toBeUndefined();
    expect(plan.dates).toEqual({ refused: true, ranges: [] });
  });

  test("a date patch that breaks the proposed FIF read is refused", async () => {
    const withBlockStart = (seconds: number) =>
      new Uint8Array(
        Buffer.concat([
          tag(100, 31, int32(1, 0, 0, 0, 0)),
          tag(999, 0, new Uint8Array(40)),
          // At byte 92 an ID tag's next pointer doubles as the block-start kind at byte 104.
          // The ID's seconds at byte 120 are also the block kind, past all walked tag headers.
          int32(103, 31, 20),
          tag(104, 3, int32(seconds)),
          tag(105, 3, int32(firstStamp)),
        ]),
      );
    const original = withBlockStart(firstStamp);
    const before = await readFif(bufferSource(original), FIF_READER.limits, FIF_BOUNDS, true);
    expect(before.incomplete).toBeUndefined();
    expect(before.dates[1]).toMatchObject({ offset: 120, seconds: firstStamp });
    const proposed = await readFif(
      bufferSource(withBlockStart(firstJanuary)),
      FIF_READER.limits,
      FIF_BOUNDS,
      true,
    );
    expect(proposed.incomplete).toBe("corrupt");
    expect(proposed.dates).toHaveLength(before.dates.length);
    const plan = await planFifPatch(bufferSource(original), datePath, undefined, "dates");
    expect(plan.incomplete).toBeUndefined();
    expect(plan.dates).toEqual({ refused: true, ranges: [] });
  });

  test("240 raw buffers: planning and reader proof need at most four reads, under 300 KiB", async () => {
    const buffer = tag(300, 4, new Uint8Array(32 * 1000 * 4));
    const buffers = Array.from({ length: 240 }, () => buffer);
    const original = datedFif(firstStamp, secondStamp, buffers);
    const file = bufferSource(original);
    let reads = 0;
    let fetched = 0;
    const source = {
      size: file.size,
      read: async (offset: number, length: number) => {
        const bytes = await file.read(offset, length);
        reads++;
        fetched += bytes.length;
        return bytes;
      },
    };
    const plan = await planFifPatch(source, datePath, undefined, "dates");
    expect(plan.dates?.ranges).toHaveLength(9);
    const patched = applyPatchRanges(original, plan.dates?.ranges ?? []);
    expect(Buffer.from(patched).equals(datedFif(firstJanuary, secondJanuary, buffers))).toBe(true);
    expect(reads).toBeLessThanOrEqual(4);
    expect(fetched).toBeLessThan(300 * 1024);
    if (process.env.NEMAR_TEST_PRINT_FIF_TALLY === "1") {
      console.log(`FIF date plan and proof: ${reads} reads, ${fetched} bytes`);
    }
  });
});

/** A tag header at an absolute position, with its own `next`. */
const header = (kind: number, type: number, size: number, next: number) => {
  const out = new Uint8Array(16);
  const v = new DataView(out.buffer);
  v.setInt32(0, kind);
  v.setUint32(4, type);
  v.setInt32(8, size);
  v.setInt32(12, next);
  return out;
};

/**
 * Two hostile subject blocks, each a last name whose `next` points into its own data, where a
 * second tag's header sits. The subject tags start at byte 96 of {@link fifFile}'s layout.
 * `overlap`: the second tag is a first name whose data lies inside the first's (not a second last name, which the reader would read as a duplicated person tag).
 * `coversHeader`: the second is a sex tag, so the first name's data covers its header.
 */
const HOSTILE = (() => {
  const P = 96;
  const join = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
  const overlap = join(
    header(403, 10, 32, P + 16),
    header(401, 10, 8, P + 48),
    latin1("Marlowxx"),
    latin1("zzzzzzzz"),
  );
  const coversHeader = join(
    header(403, 10, 32, P + 16),
    header(405, 3, 4, P + 48),
    int32(2),
    latin1("Marlowzzzzzz"),
  );
  return { overlap: fifFile(overlap), coversHeader: fifFile(coversHeader) };
})();

// Build fields on both sides of the text rules' bound, well within the tag walk's byte limit.
const overlongNumericLastName = fifFile(tag(403, 10, latin1("1".repeat(4097))));
const textBoundCases: {
  name: string;
  bytes: Uint8Array;
  incomplete?: ReaderIncompleteReason;
  tagCount: number;
}[] = [
  {
    name: "overlong numeric last name",
    bytes: overlongNumericLastName,
    incomplete: "person-field-unread",
    tagCount: 0,
  },
  {
    name: "overlong last name with an identifier",
    bytes: fifFile(tag(403, 10, latin1(`Marlow${" ".repeat(4091)}`))),
    incomplete: "person-field-unread",
    tagCount: 1,
  },
  {
    name: "overlong subject comment",
    bytes: fifFile(tag(409, 10, latin1("a".repeat(4097)))),
    incomplete: "person-field-unread",
    tagCount: 0,
  },
  {
    name: "numeric last name at the text bound",
    bytes: fifFile(tag(403, 10, latin1("1".repeat(4096)))),
    tagCount: 0,
  },
];
const builtPath = "sub-07/meg/sub-07_meg.fif";

describe("built files", () => {
  test("FIF coverage reports a text cut without modifying the read", async () => {
    const read = await readFif(bufferSource(overlongNumericLastName), FIF_READER.limits);
    const cutSize = read.cut.size;
    const { incomplete } = fifCoverage(read, builtPath);
    expect(read.cut.size).toBe(cutSize);
    expect(incomplete).toBe("person-field-unread");
  });

  test.each(textBoundCases)("reports text coverage for $name", async (fixture) => {
    const { bytes, incomplete, tagCount } = fixture;
    const plan = await planFifPatch(bufferSource(bytes), builtPath);
    expect(plan.incomplete).toBe(incomplete);
    expect(plan.tags).toHaveLength(tagCount);

    const screen = await FIF_READER.scan(bufferSource(bytes), builtPath, FIF_READER.limits);
    expect(screen).toMatchObject(
      incomplete ? { coverage: "partial", incomplete } : { coverage: "complete" },
    );
  });

  test("a duplicated name tag is a person field the reader cannot vouch for: never patched", async () => {
    // The header keeps the last copy (a placeholder) while the first still holds the name; the
    // reader (card S3) calls the read `person-field-unread`, and every caller refuses an
    // incomplete plan, so nothing is written. Each copy is still located and judged on its own.
    const bytes = fifFile(tag(403, 10, latin1("Marlow")), tag(403, 10, latin1("xxx")));
    const plan = await planFifPatch(bufferSource(bytes), "sub-07/meg/sub-07_meg.fif");
    expect(plan.incomplete).toBe("person-field-unread");
    expect(plan.tags).toHaveLength(1);
  });

  test("a birthday tag that is not a Julian day is refused, never guessed", async () => {
    const bytes = fifFile(tag(404, 4, int32(2446961)));
    const plan = await planFifPatch(bufferSource(bytes), "sub-07/meg/x.fif");
    expect(plan.refused).toBe("fif-birthday-not-julian");
    expect(plan.ranges).toEqual([]);
  });

  test("a FIF named .fif.gz is refused by its name, even without the gzip magic", async () => {
    const bytes = fifFile(tag(403, 10, latin1("Marlow")));
    expect((await planFifPatch(bufferSource(bytes), "sub-07/meg/x.fif")).refused).toBeUndefined();
    const named = await planFifPatch(bufferSource(bytes), "sub-07/meg/x.FIF.GZ");
    expect(named.refused).toBe("fif-gzip");
    expect(named.ranges).toEqual([]);
  });

  test("overlapping identifier tags (a hostile next chain) are refused", async () => {
    const plan = await planFifPatch(bufferSource(HOSTILE.overlap), "sub-07/meg/x.fif");
    expect(plan.incomplete).toBeUndefined();
    expect(plan.tags.length).toBe(2);
    expect(plan.refused).toBe("fif-tag-overlap");
    expect(plan.ranges).toEqual([]);
  });

  test("a range that would overwrite another tag's header is refused", async () => {
    const plan = await planFifPatch(bufferSource(HOSTILE.coversHeader), "sub-07/meg/x.fif");
    expect(plan.tags.length).toBe(1);
    expect(plan.refused).toBe("fif-range-covers-tag-header");
    expect(plan.ranges).toEqual([]);
  });
});

describe("scrub and screen FIF coverage parity", () => {
  const files: { name: string; path: string; bytes?: Uint8Array }[] = readdirSync(DIR, {
    withFileTypes: true,
  })
    .filter((file) => file.isFile() && /\.fif(?:\.gz)?$/.test(file.name))
    .map(({ name }) => ({ name, path: at(name) }));
  const built = textBoundCases.map(({ name, bytes }) => ({ name, path: builtPath, bytes }));

  test.each([...files, ...built])(
    "reports the same incomplete reason for $name",
    async (fixture) => {
      const { name, path } = fixture;
      const bytes = fixture.bytes ?? load(name);
      const plan = await planFifPatch(bufferSource(bytes), path);
      const screen = await FIF_READER.scan(bufferSource(bytes), path, FIF_READER.limits);
      expect(plan.incomplete).toBe(screen.coverage === "partial" ? screen.incomplete : undefined);
    },
  );
});

describe("the proofs catch a patch that is wrong", () => {
  test("a patch one byte wider than its tag fails the complement test and the proof", async () => {
    const bytes = load(EDITED);
    const path = at(EDITED);
    const plan = await planFifPatch(bufferSource(bytes), path);
    const first = plan.ranges[0] as PatchRange;
    // The same replacement and one more byte: it runs into the next tag's header.
    const wide = { offset: first.offset, bytes: new Uint8Array([...first.bytes, 0xff]) };
    const ranges = [wide, ...plan.ranges.slice(1)];
    const patched = applyPatchRanges(bytes, ranges);
    expect(complementEqual(bytes, patched, spans(plan.ranges))).toBe(false);
    const proof = await proveFifPatch(bufferSource(bytes), bufferSource(patched), path, ranges);
    expect(proof.ok).toBe(false);
  });

  test("ranges that are not the identifier tags, or bytes that are not the patch, fail the proof", async () => {
    const bytes = load(EDITED);
    const path = at(EDITED);
    const plan = await planFifPatch(bufferSource(bytes), path);
    const fewer = plan.ranges.slice(1);
    const half = applyPatchRanges(bytes, fewer);
    const proof = await proveFifPatch(bufferSource(bytes), bufferSource(half), path, fewer);
    expect(proof).toEqual({ ok: false, reasons: ["after-identifier", "ranges-not-the-tags"] });
    const patched = applyPatchRanges(bytes, plan.ranges);
    const claimed = plan.ranges.map((r) => ({ offset: r.offset, bytes: r.bytes.map(() => 0x41) }));
    const differs = await proveFifPatch(bufferSource(bytes), bufferSource(patched), path, claimed);
    expect(differs).toEqual({ ok: false, reasons: ["range-bytes-differ"] });
  });
});

describe("the read's time bound", () => {
  test("an expired date proof leaves dates while retaining a verified identifier plan", async () => {
    const bytes = load(EDITED);
    const path = at(EDITED);
    const baseline = await planFifPatch(bufferSource(bytes), path, undefined, "scrub-and-dates");
    expect(baseline.dates?.ranges.length).toBeGreaterThan(0);
    expect(baseline.ranges.length).toBeGreaterThan(0);
    const plan = await planFifPatch(bufferSource(bytes), path, undefined, "scrub-and-dates", 0);
    expect(plan.incomplete).toBeUndefined();
    expect(plan.ranges).toEqual(baseline.ranges);
    expect(plan.dates).toEqual({ refused: true, ranges: [] });
  });

  test("a read that does not finish in time is incomplete (time), with nothing found", async () => {
    const bytes = load(EDITED);
    // The first page comes back; every later read hangs, as a stalled host does.
    let reads = 0;
    const hanging = {
      size: bytes.length,
      read: (offset: number, length: number) =>
        reads++ === 0
          ? Promise.resolve(bytes.slice(offset, offset + length))
          : new Promise<Uint8Array>(() => undefined),
    };
    const plan = await planFifPatch(hanging, at(EDITED), 50);
    expect(plan).toEqual({ incomplete: "time", tags: [], ranges: [], fields: [] });
    // The same file with no hang reads to the end.
    expect((await planFifPatch(bufferSource(bytes), at(EDITED), 50)).incomplete).toBeUndefined();
  });
});
