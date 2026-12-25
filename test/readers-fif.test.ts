/**
 * The FIF reader (`shared/readers/fif.ts`, card R1 of the OpenNeuro 24-hour plan).
 *
 * The files read here are real public FIF files from OpenNeuro, cut by FIF's own rules, or copies
 * with made-up values (`test/fixtures/fif/README.md`): a raw Neuromag recording with HPI epochs
 * inside its measurement info, a part of a split recording, a gzip-compressed ICA solution, and
 * edited copies. Every file's fields are compared with what MNE-Python reads from it, the way
 * biosigio reads FIF (`<file>.oracle.json`, from `scripts/dev/fif-oracle.py`). Rules over a single
 * field are also checked on headers built here, each with a twin that differs in one thing.
 *
 * CI TIER: unit-pure. Offline.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import {
  LimitExceeded,
  READERS,
  type RangeSource,
  ReadFailure,
  type ReaderLimits,
  type ReaderResult,
  bufferSource,
  cachedSource,
  formatCoverage,
  readerFor,
} from "../shared/identifier-readers";
import { readRecordings } from "../shared/identifier-report-builder";
import { DATE_KINDS, DIRECT_KINDS, type Finding, shapeOf } from "../shared/identifier-scan";
import { KIND_COPY, READER_LABEL } from "../shared/identifier-screen-copy";
import {
  FIF_BOUNDS,
  FIF_MAX_TAGS,
  FIF_READER,
  type FifHeader,
  type FifSubject,
  MNE_ANONYMIZED_DESCRIPTION,
  fifString,
  hasMneAnonymizeMarks,
  julianToIso,
  readFif,
  readFifName,
  ruleText,
  scanFifHeader,
  stampToIso,
} from "../shared/readers/fif";
import {
  applyPatchRanges,
  complementEqual,
  planFifPatch,
  proveFifPatch,
} from "../shared/scrub/fif-patch";
import { renderLocalScreen, screenLocalDataset } from "../src/lib/dataset-screen";
import { Repo, cleanScratch } from "./helpers/dataset-screen-fixture";

afterAll(cleanScratch);

const DIR = join(import.meta.dir, "fixtures", "fif");
const load = (name: string) => new Uint8Array(readFileSync(join(DIR, name)));

interface Oracle {
  description: string | null;
  experimenter: string | null;
  file_id: { machid: number[]; secs: number; usecs: number; version: number } | null;
  meas_id: { machid: number[]; secs: number; usecs: number; version: number } | null;
  meas_date: [number, number] | null;
  proj_id: number | null;
  proj_name: string | null;
  subject_info: Record<string, string | number> | null;
  data_tags?: Array<[number, number]>;
  gzip?: { fname: string | null; fcomment: string | null };
}
const oracle = (name: string): Oracle =>
  JSON.parse(readFileSync(join(DIR, `${name}.oracle.json`), "utf8")) as Oracle;

/** The fixtures, each with the path it is screened at (its BIDS subject label matters). */
const RAW = "sub-01_task-audiovisual_run-01_meg.fif";
const SPLIT = "sub-A0523_ses-02_task-lexicaldecision_split-02_meg.fif";
const ICA = "sub-003_ses-01_task-AversiveLearningReplay_proc-ICA.fif.gz";
const EDITED = "sub-A0523_edited_meg.fif";
const ANONYMIZED = "sub-A0523_edited-anonymized_meg.fif";
const EDITED_GZ = "sub-003_edited-gzip-header_proc-ICA.fif.gz";
const PATHS: Record<string, string> = {
  [RAW]: `sub-01/meg/${RAW}`,
  [SPLIT]: `sub-A0523/ses-02/meg/${SPLIT}`,
  [ICA]: `derivatives/preprocessing/sub-003/ICA/${ICA}`,
  [EDITED]: `sub-A0523/ses-02/meg/${EDITED}`,
  [ANONYMIZED]: `sub-A0523/ses-02/meg/${ANONYMIZED}`,
  [EDITED_GZ]: `derivatives/preprocessing/sub-003/ICA/${EDITED_GZ}`,
};
const ALL = Object.keys(PATHS);

/** Scan a fixture through the registry's page cache and limits, as the screen does. */
async function scan(name: string, limits: ReaderLimits = FIF_READER.limits) {
  const cached = cachedSource(bufferSource(load(name)), limits);
  const result = await FIF_READER.scan(cached, PATHS[name] as string, limits);
  return { result, cached };
}

const kinds = (findings: Finding[]) =>
  findings.map((f) => `${f.kind}/${f.severity}/${f.field}`).sort();

/** A source that records every range the reader asks of it. */
function logged(bytes: Uint8Array): { src: RangeSource; reads: Array<[number, number]> } {
  const inner = bufferSource(bytes);
  const reads: Array<[number, number]> = [];
  return {
    reads,
    src: {
      size: inner.size,
      read: (offset, length) => {
        reads.push([offset, length]);
        return inner.read(offset, length);
      },
    },
  };
}

/**
 * A FIF file built tag by tag, for the walk's error paths and for text no public fixture holds.
 * Each tag is a 16-byte big-endian header (kind, type, size, next) and its data; a file starts
 * with a file id and a directory pointer of -1 (no directory), as MNE-Python writes one.
 */
const T = { INT: 3, FLOAT: 4, JULIAN: 6, STRING: 10, ID: 31 } as const;
function tag(
  kind: number,
  type: number,
  data: Uint8Array,
  options: { size?: number; next?: number } = {},
) {
  const out = new Uint8Array(16 + data.length);
  const v = new DataView(out.buffer);
  v.setInt32(0, kind);
  v.setUint32(4, type);
  v.setInt32(8, options.size ?? data.length);
  v.setInt32(12, options.next ?? 0);
  out.set(data, 16);
  return out;
}
const int32 = (...values: number[]) => {
  const out = new Uint8Array(4 * values.length);
  values.forEach((x, i) => new DataView(out.buffer).setInt32(4 * i, x));
  return out;
};
/** ISO 8859-1 bytes: the caller writes any other character as MNE-Python does, `&#NNNN;`. */
const latin1 = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const start = (block: number) => tag(104, T.INT, int32(block));
const end = (block: number) => tag(105, T.INT, int32(block));
const name = (kind: number, text: string) => tag(kind, T.STRING, latin1(text));
const FILE_HEAD = [tag(100, T.ID, int32(1, 0, 0, 0, 0)), tag(101, T.INT, int32(-1))];
function fifFile(...tags: Uint8Array[]): Uint8Array {
  const all = [...FILE_HEAD, ...tags];
  const out = new Uint8Array(all.reduce((n, t) => n + t.length, 0));
  let at = 0;
  for (const t of all) {
    out.set(t, at);
    at += t.length;
  }
  return out;
}
/** A legacy directory lists tag headers with absolute offsets in place of their next pointers. */
function withDirectory(tags: Uint8Array[], omitted: Uint8Array[] = []): Uint8Array {
  const entries: number[] = [];
  let offset = 0;
  for (const bytes of [...FILE_HEAD, ...tags]) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (!omitted.includes(bytes)) {
      entries.push(v.getInt32(0), v.getUint32(4), v.getInt32(8), offset);
    }
    offset += bytes.length;
  }
  const directory = tag(102, 32, int32(...entries, -1, -1, -1, -1), { next: -1 });
  const bytes = fifFile(...tags, directory);
  new DataView(bytes.buffer).setInt32(52, offset);
  return bytes;
}
/** A measurement block holding one measurement info with these tags. */
const meas = (...inside: Uint8Array[]) => [start(100), start(101), ...inside, end(101), end(100)];
/** A subject block with these tags. */
const subjectBlock = (...inside: Uint8Array[]) => [start(106), ...inside, end(106)];
const scanBuilt = (bytes: Uint8Array, path = "sub-07/meg/sub-07_task-rest_meg.fif") =>
  FIF_READER.scan(bufferSource(bytes), path, FIF_READER.limits);

/** 32 float channels at 1 kHz, with one second per buffer as in the MNE 1.13.2 raw file. */
function rawRecording(bufferCount: number, changedBuffer = -1, tail: Uint8Array[] = []) {
  const buffer = tag(300, T.FLOAT, new Uint8Array(32 * 1000 * 4));
  const shorter = tag(300, T.FLOAT, new Uint8Array(32 * 999 * 4));
  const buffers = Array.from({ length: bufferCount }, (_, i) =>
    i === changedBuffer ? shorter : buffer,
  );
  return fifFile(
    start(100),
    start(101),
    end(101),
    start(102),
    ...buffers,
    end(102),
    ...tail,
    end(100),
  );
}

describe("registration", () => {
  test(".fif and .fif.gz are FIF's, and count as read, not unscreened", () => {
    expect(readerFor("sub-01/meg/a_meg.FIF")?.id).toBe("fif");
    expect(readerFor("sub-01/meg/a_meg.FIF")?.version).toBe("3");
    expect(readerFor("derivatives/a_ica.fif.gz")?.id).toBe("fif");
    expect(READERS).toContain(FIF_READER);
    const coverage = formatCoverage(["sub-01/meg/a_meg.fif", "sub-01/meg/b_split-01_meg.fif.gz"]);
    expect(coverage.byReader.fif).toBe(2);
    expect(coverage.unscreened).toEqual({});
    expect(READER_LABEL.fif).toBe("FIF");
  });

  test("every new kind has its copy; names and birthdays are direct; dates are a date kind", () => {
    for (const k of [
      "fif-subject-name",
      "fif-subject-id",
      "fif-birthday",
      "fif-meas-date",
      "fif-annotation-name",
      "fif-freetext",
    ] as const) {
      expect(KIND_COPY[k].anchor).toBe(`kind-${k}`);
    }
    expect(DIRECT_KINDS.has("fif-subject-name")).toBe(true);
    expect(DIRECT_KINDS.has("fif-birthday")).toBe(true);
    expect(DIRECT_KINDS.has("fif-subject-id")).toBe(true);
    expect(DATE_KINDS.has("fif-meas-date")).toBe(true);
    expect(DIRECT_KINDS.has("fif-meas-date")).toBe(false);
  });
});

describe("the oracle: every fixture's fields are what MNE-Python reads", () => {
  /** The reader's subject block in the oracle's words. */
  function subjectAsOracle(s: FifSubject | undefined): Record<string, string | number> | null {
    if (s === undefined) return null;
    const out: Record<string, string | number> = {};
    const put = (key: string, v: string | number | null | undefined) => {
      if (v !== undefined && v !== null) out[key] = v;
    };
    put("id", s.id);
    put("his_id", s.hisId);
    put("last_name", s.lastName);
    put("first_name", s.firstName);
    put("middle_name", s.middleName);
    put("sex", s.sex);
    put("hand", s.hand);
    put("weight", s.weight);
    put("height", s.height);
    if (s.birthday !== undefined && s.birthday !== null) {
      put("birthday", julianToIso(s.birthday));
      put("birthday_julian", s.birthday);
    }
    return out;
  }

  for (const name of ALL) {
    test(name, async () => {
      const read = await readFif(bufferSource(load(name)), FIF_READER.limits);
      const o = oracle(name);
      const h = read.header;
      expect(read.incomplete).toBeUndefined();
      expect(h.fileId).toEqual(o.file_id as FifHeader["fileId"]);
      expect(h.measId).toEqual(o.meas_id as FifHeader["measId"]);
      expect(h.measDate).toEqual(o.meas_date);
      expect(h.description).toEqual(o.description);
      expect(h.experimenter).toEqual(o.experimenter);
      expect(h.projId).toEqual(o.proj_id);
      expect(h.projName).toEqual(o.proj_name);
      // MNE-Python reads one subject block, inside the measurement info.
      expect(h.subjects.length).toBeLessThanOrEqual(1);
      expect(subjectAsOracle(h.subjects[0])).toEqual(o.subject_info);
      if (o.gzip) expect(h.gzip).toEqual({ name: o.gzip.fname, comment: o.gzip.fcomment });
      else expect(h.gzip).toBeNull();
    });
  }

  test("the comment MNE-Python does not read is the one inserted", async () => {
    const read = await readFif(bufferSource(load(EDITED)), FIF_READER.limits);
    expect(read.header.subjects[0]?.comment).toBe("Call Q. Marlow at tel +1 555 010 7788");
  });
});

describe("real files", () => {
  test("the real files are complete and hold only acquisition dates", async () => {
    for (const name of [RAW, SPLIT, ICA]) {
      const { result, cached } = await scan(name);
      expect(result.coverage, name).toBe("complete");
      expect(cached.limited, name).toBe(false);
      expect(
        result.findings.every((f) => DATE_KINDS.has(f.kind)),
        name,
      ).toBe(true);
    }
    // The MNE sample data's measurement date and measurement id both fall in 1921, day-precise.
    expect(kinds((await scan(RAW)).result.findings)).toEqual([
      "fif-meas-date/review/fif.meas_date",
      "fif-meas-date/review/fif.meas_id",
    ]);
  });

  test("a split part is read on its own; the missing part is not a finding or a gap", async () => {
    const path = PATHS[SPLIT] as string;
    const outcome = await readRecordings({
      entries: [{ path, size: load(SPLIT).length }],
      paths: [path],
      open: () => bufferSource(load(SPLIT)),
      concurrency: 1,
      now: () => 0,
      datasetTimeMs: 60_000,
      failureClass: () => "x",
    });
    expect(outcome.tallies.fif).toEqual({ files: 1, read: 1, partial: 0, failed: 0 });
    expect(outcome.companionMissing).toBe(0);
    expect(outcome.findings.every((f) => DATE_KINDS.has(f.kind))).toBe(true);
  });

  test("made-up identity fires each rule once per field", async () => {
    const { result } = await scan(EDITED);
    expect(result.coverage).toBe("complete");
    expect(kinds(result.findings)).toEqual([
      "fif-birthday/identifier/fif.subject.birthday",
      "fif-freetext/review/fif.description",
      "fif-freetext/review/fif.subject.comment",
      "fif-meas-date/review/fif.meas_date",
      "fif-subject-id/review/fif.subject.his_id",
      "fif-subject-name/identifier/fif.subject.first_name",
      "fif-subject-name/identifier/fif.subject.last_name",
      "fif-subject-name/identifier/fif.subject.middle_name",
    ]);
  });

  test("MNE-Python's anonymizer: names, his_id, the 2000-01-01 date and its shifted birthday are quiet", async () => {
    // The owner's ruling of 2026-12-03: `anonymize` shifts the birthday with the measurement date
    // rather than removing it, and a birthday in a file with its marks does not fire.
    const { result } = await scan(ANONYMIZED);
    expect(result.coverage).toBe("complete");
    expect(result.findings).toEqual([]);
    const read = await readFif(bufferSource(load(ANONYMIZED)), FIF_READER.limits);
    expect(read.header.subjects[0]?.birthday).toBe(2438403); // still there: 1964-01-08
  });

  test("the gzip header's FNAME and FCOMMENT get the free-text rules", async () => {
    const { result } = await scan(EDITED_GZ);
    expect(kinds(result.findings).filter((k) => !k.startsWith("fif-meas-date"))).toEqual([
      "fif-freetext/review/gzip.fcomment",
      "fif-freetext/review/gzip.fname",
    ]);
    // The real file's FNAME is its own file name: no finding.
    expect((await scan(ICA)).result.findings.some((f) => f.field.startsWith("gzip."))).toBe(false);
  });

  test("findings carry shapes and fixed field words, never a value", async () => {
    for (const name of [EDITED, EDITED_GZ]) {
      const text = JSON.stringify((await scan(name)).result);
      for (const value of ["Quillfeather", "Marlow", "qmarlow", "1987", "555"]) {
        expect(text, name).not.toContain(value);
      }
    }
  });

  test("the screen's entry point reads FIF: the edited copy holds direct identifiers", async () => {
    const description = JSON.stringify({ Name: "Fixture", BIDSVersion: "1.9.0" });
    const repo = new Repo("fif-edited");
    repo.file("dataset_description.json", description);
    repo.file(`sub-A0523/ses-02/meg/${EDITED}`, load(EDITED)).commit("data");
    const { report } = await screenLocalDataset(repo.dir, { committed: true });
    expect(report.scan?.status).toBe("direct-identifiers");
    expect(report.scan?.findings_by_kind?.["fif-subject-name"]).toBe(3);
    expect(report.scan?.read_by_format?.fif).toEqual({ files: 1, read: 1, partial: 0, failed: 0 });

    const real = new Repo("fif-real");
    real.file("dataset_description.json", description);
    real.file(PATHS[SPLIT] as string, load(SPLIT)).commit("data");
    const clean = await screenLocalDataset(real.dir, { committed: true });
    expect(clean.report.scan?.status).toBe("dates-only");
    expect(clean.report.scan?.incomplete).toBe(false);
  });
});

describe("constant names across subjects", () => {
  const pathFor = (subject: string, run = 1) =>
    `sub-${subject}/meg/sub-${subject}_task-rest_run-${run}_meg.fif`;

  const recording = (value: string, field = 403) =>
    fifFile(...meas(...subjectBlock(name(field, value))));

  test.each([4, 5])("reports the last name across %i distinct subjects", async (subjects) => {
    const repo = new Repo("fif-constant-name");
    for (let i = 1; i <= subjects; i++) {
      repo.file(pathFor(String(i)), recording(i % 2 === 0 ? " MARLOW " : "Marlow"));
    }
    repo.file(pathFor("1", 2), recording("Marlow")).commit("recordings");

    const local = await screenLocalDataset(repo.dir, { committed: true });
    expect(local.report.scan?.status).toBe(subjects === 5 ? "review" : "direct-identifiers");
    expect(local.report.scan?.findings_by_kind).toEqual(
      subjects === 5 ? { "constant-name": 1 } : { "fif-subject-name": 5 },
    );
    if (subjects === 5) {
      const displayed = renderLocalScreen(local).body.join("\n");
      expect(displayed).toContain(KIND_COPY["constant-name"].statement);
      expect(displayed).not.toContain("Marlow");
      expect(JSON.stringify(local.report)).not.toContain(pathFor("1"));
    }
  });

  test("a byte-limited FIF does not join four completely read names", async () => {
    const repo = new Repo("fif-partial-name");
    for (let i = 1; i <= 4; i++) repo.file(pathFor(String(i)), recording("Marlow"));
    // The name fits on the first page, but the tag following this signal buffer does not.
    const limited = fifFile(
      ...meas(...subjectBlock(name(403, "Marlow")), tag(300, T.FLOAT, new Uint8Array(64 * 1024))),
    );
    repo.file(pathFor("5"), limited).commit("recordings");
    const local = await screenLocalDataset(repo.dir, {
      committed: true,
      readers: [{ ...FIF_READER, limits: { ...FIF_READER.limits, maxBytes: 64 * 1024 } }],
    });
    const scan = local.report.scan;
    expect(scan?.read_by_format?.fif).toEqual({ files: 5, read: 4, partial: 1, failed: 0 });
    expect(scan?.incomplete_reasons).toContain("limit");
    expect(scan?.status).toBe("direct-identifiers");
    expect(scan?.findings_by_kind).toEqual({ "fif-subject-name": 5 });
  });

  test("the same name-valued his_id for five subjects stays blocking", async () => {
    const repo = new Repo("fif-repeated-his-id");
    for (let i = 1; i <= 5; i++) repo.file(pathFor(String(i)), recording("Marlow", 410));
    repo.commit("recordings");
    const local = await screenLocalDataset(repo.dir, { committed: true });
    expect(local.report.scan?.status).toBe("direct-identifiers");
    expect(local.report.scan?.findings_by_kind).toEqual({ "fif-subject-id": 5 });
  });

  test("keeps field and value distinct and lists one example per subject", async () => {
    const entries = Array.from({ length: 5 }, (_, i) => ({
      path: pathFor(String(i + 1)),
      bytes: recording("Marlow"),
    }));
    entries.push(
      { path: pathFor("1", 2), bytes: recording("Marlow") },
      { path: pathFor("6"), bytes: recording("Marlow", 401) },
      { path: pathFor("7"), bytes: recording("Kendal") },
      { path: "meg/task-rest_meg.fif", bytes: recording("Marlow") },
      {
        path: pathFor("8"),
        bytes: fifFile(
          ...meas(...subjectBlock(name(403, "Marlow")), ...subjectBlock(name(403, "Kendal"))),
        ),
      },
    );
    const outcome = await readRecordings({
      entries: entries.map((entry) => ({ ...entry, size: entry.bytes.length })),
      open: (entry) => bufferSource(entry.bytes),
      concurrency: 2,
      now: () => 0,
      datasetTimeMs: 60_000,
      failureClass: () => "unexpected",
    });
    const aggregate = outcome.findings.filter((finding) => finding.kind === "constant-name");
    expect(aggregate).toEqual([
      {
        kind: "constant-name",
        severity: "review",
        field: "fif.subject.last_name",
        shape: shapeOf("Marlow"),
        constantName: { subjectCount: 5, examplePaths: ["1", "2", "3"].map((id) => pathFor(id)) },
      },
    ]);
    expect(outcome.findings.filter((finding) => finding.kind === "fif-subject-name")).toHaveLength(
      4,
    );
  });
});

describe("short FIF reads retain their key in the recording tally", () => {
  const path = "sub-01/meg/sub-01_task-rest_meg.fif";
  const key = "WORM--recording.fif";
  const readable = fifFile(...meas());
  const corrupt = new Uint8Array([1, 2, 3, 4, 5]);

  test.each([
    ["dataset clock", "time"],
    ["thrown limit", "limit"],
    ["file clock", "time"],
    ["missing companion", "companion-missing"],
    ["limited source", "limit"],
    ["incomplete result", "corrupt"],
    ["thrown read", null],
    ["invalid result", null],
  ] as const)("%s records one short entry", async (branch, reason) => {
    const bytes = branch === "incomplete result" ? corrupt : readable;
    const source = bufferSource(bytes);
    let ticks = 0;
    const outcome = await readRecordings({
      entries: [{ path, size: bytes.length, key: branch === "thrown read" ? null : key }],
      keyOf: (entry) => entry.key,
      open: () => ({
        ...source,
        async read(offset, length) {
          if (branch === "file clock") await Bun.sleep(20);
          if (branch === "thrown read") throw new ReadFailure("http-403", { status: 403 });
          return source.read(offset, length);
        },
      }),
      readers: [
        {
          ...FIF_READER,
          limits: {
            ...FIF_READER.limits,
            maxBytes: branch === "thrown limit" ? 16 : 256,
            timeMs: branch === "file clock" ? 1 : FIF_READER.limits.timeMs,
          },
          async scan(src, path, limits) {
            // The real FIF reader reports its own limit and has no companion or invalid result.
            // Exercise the builder's generic reader contract for those edges using the same bytes.
            if (branch === "thrown limit") await src.read(0, 17);
            if (branch === "limited source") {
              try {
                await src.read(0, limits.maxBytes + 1);
              } catch (error) {
                if (!(error instanceof LimitExceeded)) throw error;
              }
            }
            const result = await FIF_READER.scan(src, path, limits);
            if (branch === "missing companion") return { ...result, needs: ["companion"] };
            if (branch === "invalid result") return {} as ReaderResult;
            return result;
          },
        },
      ],
      concurrency: 1,
      now: () => ticks++,
      datasetTimeMs: branch === "dataset clock" ? 1 : 60_000,
      failureClass: () => "http-403",
    });
    expect(outcome.tallies.fif).toEqual({
      files: 1,
      read: 0,
      partial: reason ? 1 : 0,
      failed: reason ? 0 : 1,
    });
    if (reason) expect(outcome.reasons.has(reason)).toBe(true);
    else
      expect(outcome.failures[branch === "invalid result" ? "fif/internal" : "fif/http-403"]).toBe(
        1,
      );
    expect(outcome.fifShort).toEqual({
      keys: branch === "thrown read" ? new Set() : new Set([key]),
      unkeyed: branch === "thrown read" ? 1 : 0,
      entries: 1,
    });
  });

  test("an absent superseded FIF leaves the tally and the key set", async () => {
    const outcome = await readRecordings({
      entries: [],
      superseded: [{ path, size: 42, key }],
      keyOf: (entry) => entry.key,
      open: () => {
        throw new ReadFailure("http-404", { status: 404 });
      },
      isAbsent: (error) => error instanceof ReadFailure && error.status === 404,
      concurrency: 1,
      now: () => 0,
      datasetTimeMs: 60_000,
      failureClass: () => "unexpected",
    });
    expect(outcome.tallies.fif).toEqual({ files: 0, read: 0, partial: 0, failed: 0 });
    expect(outcome.fifShort).toEqual({ keys: new Set(), unkeyed: 0, entries: 0 });
  });

  test("two short entries with the same key each count toward the tally", async () => {
    const outcome = await readRecordings({
      entries: [path, "sub-02/meg/sub-02_task-rest_meg.fif"].map((path) => ({
        path,
        size: corrupt.length,
        key,
      })),
      keyOf: (entry) => entry.key,
      open: () => bufferSource(corrupt),
      concurrency: 2,
      now: () => 0,
      datasetTimeMs: 60_000,
      failureClass: () => "unexpected",
    });
    expect(outcome.tallies.fif.partial).toBe(2);
    expect(outcome.fifShort).toEqual({ keys: new Set([key]), unkeyed: 0, entries: 2 });
  });
});

describe("bounds", () => {
  test("the reader walks past the measurement info without reading inside any data tag", async () => {
    // The reader's own requests, not the page cache's: a 64 KiB page around a tag header holds
    // the end of the HPI epoch before it, and that is the cache's read, not the reader's.
    const { src, reads } = logged(load(RAW));
    const result = await FIF_READER.scan(src, PATHS[RAW] as string, FIF_READER.limits);
    expect(result.coverage).toBe("complete");
    const dataTags = oracle(RAW).data_tags ?? [];
    // Four HPI epochs inside the measurement info and the data buffer the cut kept.
    expect(dataTags.length).toBe(5);
    for (const [pos, size] of dataTags) {
      const payload = [pos + 16, pos + 16 + size];
      for (const [offset, length] of reads) {
        const overlaps =
          offset < (payload[1] as number) && offset + length > (payload[0] as number);
        expect(overlaps, `read ${offset}+${length} inside the data tag at ${pos}`).toBe(false);
      }
    }
    // The raw data buffer comes after the measurement info. Its header is still walked.
    const buffer = dataTags[dataTags.length - 1] as [number, number];
    expect(reads).toContainEqual([buffer[0], 16]);
  });

  test("a positive next is followed: the walk jumps over what the tag list skips", async () => {
    // Neuromag acquisition files point from the measurement info's start to its body at the end
    // of the file (ds002885 in the false-positive run). Here 32 bytes that are no tag are put
    // after the directory pointer tag (bytes 36 to 55), whose `next` is set to jump over them; the
    // edited copy has no tag directory and no other positive `next`, so nothing else moves.
    const bytes = load(EDITED);
    const jumped = new Uint8Array(bytes.length + 32);
    jumped.set(bytes.subarray(0, 56), 0);
    jumped.fill(0xff, 56, 88);
    jumped.set(bytes.subarray(56), 88);
    new DataView(jumped.buffer).setInt32(36 + 12, 88);
    const read = await readFif(bufferSource(jumped), FIF_READER.limits);
    expect(read.incomplete).toBeUndefined();
    expect(read.jumped).toBe(true);
    const result = await FIF_READER.scan(
      bufferSource(jumped),
      PATHS[EDITED] as string,
      FIF_READER.limits,
    );
    expect(kinds(result.findings)).toEqual(kinds((await scan(EDITED)).result.findings));
  });

  test("a lowered inflation cap makes a .fif.gz partial (person-field-unread), never clean", async () => {
    const { result } = await scan(ICA, { ...FIF_READER.limits, maxInflatedBytes: 8 * 1024 });
    expect(result.coverage).toBe("partial");
    expect(result.incomplete).toBe("person-field-unread");
  });

  test("a byte budget spent keeps what was found, as partial (person-field-unread)", async () => {
    const { result, cached } = await scan(EDITED, { ...FIF_READER.limits, maxBytes: 100_000 });
    expect(cached.limited).toBe(true);
    expect(result).toMatchObject({ coverage: "partial", incomplete: "person-field-unread" });
  });

  test("the tag and depth bounds end the walk before the measurement info closed: person-field-unread", async () => {
    const bytes = load(EDITED);
    const at = (bounds: Partial<typeof FIF_BOUNDS>) =>
      readFif(bufferSource(bytes), FIF_READER.limits, { ...FIF_BOUNDS, ...bounds });
    expect((await at({})).incomplete).toBeUndefined();
    for (const stopped of [await at({ maxTags: 50 }), await at({ maxDepth: 2 })]) {
      expect(stopped.measInfoClosed).toBe(false);
      expect(stopped.incomplete).toBe("person-field-unread");
    }
    const cut = await at({ maxStringBytes: 8 });
    // A name cut short is a person field unread, which no acknowledgment credits (ADR 0157).
    expect(cut.incomplete).toBe("person-field-unread");
    expect([...cut.cut]).toContain("fif.subject.first_name");
  });

  test("a file cut inside its measurement info, or not FIF at all, is corrupt", async () => {
    const bytes = load(SPLIT);
    const short = await scan(SPLIT, FIF_READER.limits);
    expect(short.result.coverage).toBe("complete");
    const cutShort = await FIF_READER.scan(
      bufferSource(bytes.subarray(0, 50_000)),
      PATHS[SPLIT] as string,
      FIF_READER.limits,
    );
    expect(cutShort).toMatchObject({ coverage: "partial", incomplete: "corrupt" });
    const text = new TextEncoder().encode("version https://git-lfs.github.com/spec/v1\n");
    const notFif = await FIF_READER.scan(bufferSource(text), "a_meg.fif", FIF_READER.limits);
    expect(notFif).toMatchObject({ coverage: "partial", incomplete: "corrupt" });
  });

  test("a gzip stream that does not inflate is corrupt", async () => {
    const bytes = load(ICA).slice();
    bytes.fill(0xff, 100, 4000);
    const result = await FIF_READER.scan(bufferSource(bytes), "a_ica.fif.gz", FIF_READER.limits);
    expect(result).toMatchObject({ coverage: "partial", incomplete: "corrupt" });
  });
});

describe("FIF tags after the measurement info", () => {
  test("a uniform raw run over 200 buffers needs at most four source reads", async () => {
    const limits = FIF_READER.limits;
    const cached = cachedSource(bufferSource(rawRecording(240)), limits);
    const result = await FIF_READER.scan(cached, "a_raw.fif", limits);
    expect(result).toEqual({ findings: [], coverage: "complete" });
    expect(cached.tally.reads).toBeLessThanOrEqual(4);
    expect(cached.tally.bytes).toBeLessThan(300 * 1024);
  });

  test("a uniform run over the tag cap reads complete and its scrub proof passes", async () => {
    const count = FIF_MAX_TAGS + 1;
    const buffer = tag(300, T.FLOAT, new Uint8Array(40));
    const buffers = Array.from({ length: count }, () => buffer);
    const bytes = fifFile(
      start(100),
      start(101),
      ...subjectBlock(name(403, "Marlow")),
      end(101),
      start(102),
      ...buffers,
      end(102),
      end(100),
    );
    const path = "sub-07/meg/sub-07_raw.fif";
    const source = bufferSource(bytes);
    const limits = FIF_READER.limits;
    const cached = cachedSource(source, limits);
    const result = await FIF_READER.scan(cached, path, limits);
    const plan = await planFifPatch(source, path);
    const patched = applyPatchRanges(bytes, plan.ranges);
    const proof = await proveFifPatch(source, bufferSource(patched), path, plan.ranges);
    expect({ coverage: result.coverage, planIncomplete: plan.incomplete, proof }).toEqual({
      coverage: "complete",
      planIncomplete: undefined,
      proof: { ok: true },
    });
    expect(cached.tally.reads).toBeLessThanOrEqual(4);
    expect(kinds(result.findings)).toEqual(["fif-subject-name/identifier/fif.subject.last_name"]);
    expect(plan.refused).toBeUndefined();
    expect(plan.ranges).toHaveLength(1);
    expect(
      complementEqual(
        bytes,
        patched,
        plan.ranges.map((r) => ({ offset: r.offset, length: r.bytes.length })),
      ),
    ).toBe(true);
  });

  test("a size change mid-run backs off and resumes at the shorter buffer", async () => {
    const limits = { ...FIF_READER.limits, maxReads: 24 };
    const cached = cachedSource(bufferSource(rawRecording(320, 160)), limits);
    const result = await FIF_READER.scan(cached, "a_raw.fif", limits);
    expect(result).toEqual({ findings: [], coverage: "complete" });
    expect(cached.tally.reads).toBeLessThanOrEqual(limits.maxReads);
    expect(cached.tally.bytes).toBeLessThan(2 * 1024 * 1024);
  });

  test("a matching last buffer alone cannot verify an invalid tail", async () => {
    const limits = { ...FIF_READER.limits, maxReads: 4 };
    const bytes = rawRecording(240);
    // The final block end must close MEAS. Keeping the same length preserves the buffer grid.
    new DataView(bytes.buffer).setInt32(bytes.length - 4, 101);
    const result = await FIF_READER.scan(
      cachedSource(bufferSource(bytes), limits),
      "a_raw.fif",
      limits,
    );
    expect(result).toMatchObject({ coverage: "partial", incomplete: "person-field-unread" });
    expect(await scanBuilt(bytes)).toMatchObject({ coverage: "partial", incomplete: "corrupt" });
  });

  test("a tail that leaves the measurement block open requires back-off", async () => {
    const limits = { ...FIF_READER.limits, maxReads: 4 };
    // Drop only the last MEAS end. The preceding RAW_DATA end still matches the stack.
    const bytes = rawRecording(240).subarray(0, -end(100).length);
    const cached = cachedSource(bufferSource(bytes), limits);
    expect(await FIF_READER.scan(cached, "a_raw.fif", limits)).toMatchObject({
      coverage: "partial",
      incomplete: "person-field-unread",
    });
    expect(cached.limited).toBe(true);
    expect(await scanBuilt(bytes)).toMatchObject({ coverage: "partial", incomplete: "corrupt" });
  });

  test("the last predicted buffer's positive next is followed after back-off", async () => {
    const buffer = tag(300, T.FLOAT, new Uint8Array(1024));
    const subject = subjectBlock(name(403, "Marlow"));
    const nop = tag(108, 0, new Uint8Array(0), { next: -1 });
    const bytes = fifFile(...meas(), buffer, buffer, buffer, ...subject, nop);
    const target = bytes.length - nop.length;
    const last = target - subject.reduce((sum, t) => sum + t.length, buffer.length);
    new DataView(bytes.buffer).setInt32(last + 12, target);
    expect(await scanBuilt(bytes)).toEqual({ findings: [], coverage: "complete" });
  });

  test("a scrub refuses a range overlapping an inferred buffer header", async () => {
    const header = fifFile(...meas()).length;
    const data = new Uint8Array(64);
    const buffer = tag(300, T.FLOAT, data);
    const subjectStart = start(106);
    const subjectPos = header + 16;
    const nameOffset = subjectPos + subjectStart.length + 16;
    const subjectEndPos = header + 3 * buffer.length + 16;
    const back = tag(108, 0, new Uint8Array(0), { next: subjectPos });

    for (const overlap of [0, 1]) {
      // The last NOP jumps into the first buffer, where a name ends at or in the second
      // buffer's inferred header. Its own next jumps out again to close the subject.
      const size = header + buffer.length - nameOffset + overlap;
      data.set(subjectStart);
      data.set(
        tag(403, T.STRING, latin1("Marlow"), { size, next: subjectEndPos }),
        subjectStart.length,
      );
      const bytes = fifFile(...meas(), tag(300, T.FLOAT, data), buffer, buffer, back, end(106));
      const plan = await planFifPatch(bufferSource(bytes), "sub-07/meg/sub-07_raw.fif");
      expect(plan.incomplete).toBeUndefined();
      expect(plan.tags).toHaveLength(1);
      expect(plan.refused).toBe(overlap ? "fif-range-covers-tag-header" : undefined);
      expect(plan.ranges).toHaveLength(overlap ? 0 : 1);
    }
  });

  test("a subject after the raw run is screened inside the read budget", async () => {
    const limits = { ...FIF_READER.limits, maxReads: 4 };
    const bytes = rawRecording(240, -1, subjectBlock(name(403, "Marlow")));
    const result = await FIF_READER.scan(
      cachedSource(bufferSource(bytes), limits),
      "a_raw.fif",
      limits,
    );
    expect(kinds(result.findings)).toEqual(["fif-subject-name/identifier/fif.subject.last_name"]);
    expect(result.coverage).toBe("complete");
  });

  test("a trailing subject is screened", async () => {
    const result = await scanBuilt(fifFile(...meas(), ...subjectBlock(name(403, "Marlow"))));
    expect(kinds(result.findings)).toEqual(["fif-subject-name/identifier/fif.subject.last_name"]);
    expect(result.coverage).toBe("complete");
  });

  test("a trailing annotation description with a name is screened", async () => {
    // MNE writes a list of descriptions in a comment tag (206) inside the annotations block.
    const bytes = fifFile(
      start(100),
      start(101),
      end(101),
      start(3810),
      name(
        206,
        "BAD boundary:Participant{COLON} Quillfeather Marlow:Stimulus/S 1:/home/marlow/raw",
      ),
      end(3810),
      end(100),
    );
    for (const [file, path] of [
      [bytes, "a_meg.fif"],
      [gzipSync(bytes), "a_meg.fif.gz"],
    ] as const) {
      const result = await scanBuilt(file, path);
      expect(kinds(result.findings)).toEqual([
        "fif-annotation-name/review/fif.annotation.description",
        "fif-freetext/review/fif.annotation.description",
      ]);
      expect(JSON.stringify(result)).not.toContain("Marlow");
      expect(result.coverage).toBe("complete");
    }
  });

  test("annotation labels are screened one at a time", async () => {
    const result = await scanBuilt(
      fifFile(
        ...meas(),
        start(3810),
        name(206, "Quillfeather:Marlow:BAD boundary:Stimulus/S 1"),
        end(3810),
      ),
    );
    expect(result).toEqual({ findings: [], coverage: "complete" });
  });

  test("a trailing subject is reached through the tag directory even when the tag chain ends", async () => {
    const bytes = withDirectory([
      ...meas(),
      tag(108, 0, new Uint8Array(0), { next: -1 }),
      ...subjectBlock(name(403, "Marlow")),
    ]);
    for (const file of [bytes, gzipSync(bytes)]) {
      const result = await scanBuilt(file);
      expect(kinds(result.findings)).toEqual(["fif-subject-name/identifier/fif.subject.last_name"]);
      expect(result.coverage).toBe("complete");
    }
  });

  test("a directory entry with a mismatched header makes coverage partial", async () => {
    const bytes = withDirectory([...meas(), ...subjectBlock(name(403, "Marlow"))]);
    const v = new DataView(bytes.buffer);
    // Change the type on disk, keeping the directory's claim that it is a string.
    const directory = v.getInt32(52) + 16;
    const lastNameEntry = directory + 7 * 16;
    expect(v.getInt32(lastNameEntry)).toBe(403);
    const lastNameTag = v.getInt32(lastNameEntry + 12);
    v.setInt32(lastNameTag + 4, T.INT);
    expect(await scanBuilt(bytes)).toMatchObject({ coverage: "partial", incomplete: "corrupt" });
  });

  test("a directory pointer past EOF falls back without reading that offset", async () => {
    const bytes = fifFile(...meas(), ...subjectBlock(name(403, "Marlow")));
    const pastEnd = bytes.length + 4096;
    new DataView(bytes.buffer).setInt32(52, pastEnd);
    const { src, reads } = logged(bytes);
    const result = await FIF_READER.scan(src, "a_raw.fif", FIF_READER.limits);
    expect(kinds(result.findings)).toEqual(["fif-subject-name/identifier/fif.subject.last_name"]);
    expect(result.coverage).toBe("complete");
    expect(reads.some(([offset]) => offset === pastEnd)).toBe(false);
  });

  test("an oversized directory is rejected before fetching its entries", async () => {
    const dirSize = (FIF_MAX_TAGS + 2) * 16;
    const bytes = fifFile(...meas(), tag(102, 32, new Uint8Array(dirSize), { next: -1 }));
    const directory = bytes.length - dirSize - 16;
    new DataView(bytes.buffer).setInt32(52, directory);
    const { src, reads } = logged(bytes);
    const result = await FIF_READER.scan(src, "a_raw.fif", FIF_READER.limits);
    expect(result).toEqual({ findings: [], coverage: "complete" });
    expect(reads.some(([offset]) => offset === directory + 16)).toBe(false);
  });

  test("a negative directory entry falls back for plain FIF and is corrupt in gzip", async () => {
    const bytes = withDirectory([
      ...meas(),
      ...subjectBlock(name(403, "Marlow")),
      tag(108, 0, new Uint8Array(0)),
    ]);
    // Make an entry for an uninteresting NOP invalid. No metadata payload read would check it.
    const v = new DataView(bytes.buffer);
    const entry = v.getInt32(52) + 16 + 9 * 16;
    expect(v.getInt32(entry)).toBe(108);
    v.setInt32(entry + 12, -1);
    const result = await scanBuilt(bytes);
    expect(kinds(result.findings)).toEqual(["fif-subject-name/identifier/fif.subject.last_name"]);
    expect(result.coverage).toBe("complete");
    expect(await scanBuilt(gzipSync(bytes), "a_raw.fif.gz")).toMatchObject({
      coverage: "partial",
      incomplete: "corrupt",
    });
  });

  test("a directory with a gap follows the chain or reports the missing coverage", async () => {
    const subject = subjectBlock(name(403, "Marlow"));
    const intactChain = withDirectory([...meas(), ...subject], subject);
    const found = await scanBuilt(intactChain);
    expect(kinds(found.findings)).toEqual(["fif-subject-name/identifier/fif.subject.last_name"]);
    expect(found.coverage).toBe("complete");
    const brokenChain = withDirectory(
      [...meas(), tag(108, 0, new Uint8Array(0), { next: -1 }), ...subject],
      subject,
    );
    expect(await scanBuilt(brokenChain)).toEqual({
      findings: [],
      coverage: "partial",
      incomplete: "person-field-unread",
    });
    expect(await scanBuilt(gzipSync(brokenChain), "a_raw.fif.gz")).toMatchObject({
      coverage: "partial",
      incomplete: "corrupt",
    });
  });

  test("a directory ending before EOF cannot establish coverage", async () => {
    const throughDirectory = withDirectory(meas());
    const bytes = fifFile(throughDirectory.subarray(56), ...subjectBlock(name(403, "Marlow")));
    new DataView(bytes.buffer).setInt32(52, new DataView(throughDirectory.buffer).getInt32(52));
    expect(await scanBuilt(bytes)).toMatchObject({
      coverage: "partial",
      incomplete: "person-field-unread",
    });
  });

  test("a gzip directory must cover the inflated file through EOF", async () => {
    const complete = withDirectory(meas());
    const extra = new Uint8Array(Buffer.concat([complete, ...subjectBlock(name(403, "Marlow"))]));
    // The directory pass and one replay for its metadata fit exactly in this budget.
    const limits = { ...FIF_READER.limits, maxInflatedBytes: 2 * complete.length };
    expect(await FIF_READER.scan(bufferSource(gzipSync(complete)), "a_raw.fif.gz", limits)).toEqual(
      { findings: [], coverage: "complete" },
    );
    expect(await scanBuilt(gzipSync(extra), "a_raw.fif.gz")).toMatchObject({
      coverage: "partial",
      incomplete: "corrupt",
    });
  });

  test("a gzipped directory can list blocks out of byte order within the inflation cap", async () => {
    const bytes = withDirectory([
      ...meas(),
      ...subjectBlock(name(403, "Marlow")),
      ...subjectBlock(name(401, "Quill")),
      tag(108, 0, new Uint8Array(0), { next: -1 }),
    ]);
    const entries = new DataView(bytes.buffer).getInt32(52) + 16;
    // Keep the file id, the directory pointer and the four measurement tags at the front.
    const first = entries + 6 * 16;
    const second = first + 3 * 16;
    const endOfSubjects = second + 3 * 16;
    const firstBlock = bytes.slice(first, second);
    bytes.copyWithin(first, second, endOfSubjects);
    bytes.set(firstBlock, second);
    expect((await scanBuilt(bytes)).coverage).toBe("complete");
    const gz = gzipSync(bytes);
    const result = await scanBuilt(gz, "a_meg.fif.gz");
    expect(result.coverage).toBe("complete");
    expect(kinds(result.findings)).toEqual([
      "fif-subject-name/identifier/fif.subject.first_name",
      "fif-subject-name/identifier/fif.subject.last_name",
    ]);
    const limits = { ...FIF_READER.limits, maxInflatedBytes: bytes.length };
    expect(await FIF_READER.scan(bufferSource(gz), "a_meg.fif.gz", limits)).toMatchObject({
      coverage: "partial",
      incomplete: "person-field-unread",
    });
  });

  test("alternating low and high gzip directory offsets share one inflation cap", async () => {
    const lows = ["Marlow", "Quill", "Kendall", "Darcy"].flatMap((value) =>
      subjectBlock(name(403, value)),
    );
    const highs = ["Jane", "Helen", "Anne", "Rose"].flatMap((value) =>
      subjectBlock(name(401, value)),
    );
    const bytes = withDirectory([
      ...meas(),
      ...lows,
      tag(300, T.FLOAT, new Uint8Array(256 * 1024)),
      ...highs,
    ]);
    const entryBytes = 16;
    const lo = new DataView(bytes.buffer).getInt32(52) + 7 * entryBytes;
    const hi = lo + (lows.length + 1) * entryBytes;
    const blockBytes = 3 * entryBytes;
    const entries = bytes.slice();
    for (let i = 0; i < 8; i++) {
      const start = (i % 2 === 0 ? lo : hi) + Math.floor(i / 2) * blockBytes;
      const dest = i < 4 ? lo + i * blockBytes : hi + (i - 4) * blockBytes;
      bytes.set(entries.subarray(start, start + blockBytes), dest);
    }
    const gz = gzipSync(bytes);
    const limits = { ...FIF_READER.limits, maxInflatedBytes: bytes.length * 3 };
    const bounded = await FIF_READER.scan(bufferSource(gz), "a_raw.fif.gz", limits);
    expect(bounded).toMatchObject({ coverage: "partial", incomplete: "person-field-unread" });
    expect(bounded.findings.length).toBeGreaterThan(0);
    const whole = await scanBuilt(gz, "a_raw.fif.gz");
    expect(whole.coverage).toBe("complete");
    expect(whole.findings.reduce((total, finding) => total + (finding.count ?? 1), 0)).toBe(8);
  });

  test("the byte budget can leave tags unread after the measurement info closes", async () => {
    const bytes = fifFile(
      ...meas(...subjectBlock(name(403, "Marlow"))),
      tag(300, T.FLOAT, new Uint8Array(128 * 1024)),
      ...subjectBlock(name(401, "Quill")),
    );
    const limits = { ...FIF_READER.limits, maxBytes: 64 * 1024 };
    const cached = cachedSource(bufferSource(bytes), limits);
    const result = await FIF_READER.scan(cached, "a_meg.fif", limits);
    expect(result).toMatchObject({ coverage: "partial", incomplete: "person-field-unread" });
    expect(cached.limited).toBe(true);
    expect(kinds(result.findings)).toEqual(["fif-subject-name/identifier/fif.subject.last_name"]);
    expect((await scanBuilt(bytes)).findings).toHaveLength(2);
  });

  test("an oversized annotation description is a person field unread", async () => {
    const labels = "BAD blink:".repeat(105_000);
    const bytes = fifFile(...meas(), start(3810), name(206, labels), end(3810));
    expect(await scanBuilt(bytes)).toMatchObject({
      coverage: "partial",
      incomplete: "person-field-unread",
    });
  });

  test("10,000 annotation events read complete and the last label is screened", async () => {
    const labels = `${"BAD_blink:".repeat(9_999)}Quillfeather Marlow`;
    const bytes = fifFile(...meas(), start(3810), name(206, labels), end(3810));
    const limits = FIF_READER.limits;
    const result = await FIF_READER.scan(
      cachedSource(bufferSource(bytes), limits),
      "a_raw.fif",
      limits,
    );
    expect(result.coverage).toBe("complete");
    expect(kinds(result.findings)).toEqual([
      "fif-annotation-name/review/fif.annotation.description",
    ]);
  });

  test("annotation extras and channel lists screen decoded paths and contacts", async () => {
    const bytes = fifFile(
      ...meas(),
      start(3810),
      name(106, '[{"details":"/home/marlow/raw","other":"jane\\u0040example.test"}]'),
      name(3801, '[["EEG 001", "jane\\u0040example.test", "Quillfeather Marlow"]]'),
      name(3507, "EEG 002:C{COLON}\\Users\\marlow\\raw"),
      end(3810),
      name(106, '[{"out_of_block":"unrelated@example.test"}]'),
    );
    const result = await scanBuilt(bytes);
    expect(result.coverage).toBe("complete");
    expect(result.findings).toEqual([
      expect.objectContaining({ kind: "fif-freetext", field: "fif.annotation.extras", count: 2 }),
      expect.objectContaining({ kind: "fif-freetext", field: "fif.annotation.ch_names", count: 2 }),
    ]);
    expect(JSON.stringify(result)).not.toContain("example.test");
  });

  test("an unreadable annotation JSON tag is a person field unread", async () => {
    const bytes = fifFile(...meas(), start(3810), name(106, "["), end(3810));
    expect(await scanBuilt(bytes)).toMatchObject({
      coverage: "partial",
      incomplete: "person-field-unread",
    });
  });
});

describe("the walk's error paths, on built files", () => {
  // FILE_HEAD is 56 bytes; then the measurement block starts at 56 and its info block at 76.
  const LOOP_AT = 96;

  test("a well-formed built file reads complete, with the subject's name", async () => {
    const result = await scanBuilt(fifFile(...meas(...subjectBlock(name(403, "Marlow")))));
    expect(result.coverage).toBe("complete");
    expect(kinds(result.findings)).toEqual(["fif-subject-name/identifier/fif.subject.last_name"]);
  });

  test("a next that loops back on itself ends the walk at the tag bound (person-field-unread)", async () => {
    const bytes = fifFile(start(100), start(101), tag(108, T.INT, int32(0), { next: LOOP_AT }));
    const result = await scanBuilt(bytes);
    expect(result).toMatchObject({ coverage: "partial", incomplete: "person-field-unread" });
  });

  test("a subject block past the tag bound is unread: person-field-unread, not limit", async () => {
    // The measurement date first, then padding tags, then the subject's name: a bound of 20 tags
    // stops the walk before the subject block, and the date is still found.
    const padding = Array.from({ length: 30 }, () => tag(108, T.INT, int32(0)));
    const bytes = fifFile(
      ...meas(
        tag(204, T.INT, int32(1570003200, 0)),
        ...padding,
        ...subjectBlock(name(403, "Marlow")),
      ),
    );
    const read = await readFif(bufferSource(bytes), FIF_READER.limits, {
      ...FIF_BOUNDS,
      maxTags: 20,
    });
    expect(read.measInfoClosed).toBe(false);
    expect(read.header.measDate).toEqual([1570003200, 0]);
    expect(read.header.subjects).toEqual([]);
    expect(read.incomplete).toBe("person-field-unread");
    // Twin: under the default bound the same file reads whole, the name found.
    const whole = await scanBuilt(bytes);
    expect(whole.coverage).toBe("complete");
    expect(kinds(whole.findings)).toContain("fif-subject-name/identifier/fif.subject.last_name");
  });

  test("the experimenter, an operator's name: not a string, or past the string bound, is person-field-unread", async () => {
    const unread = { coverage: "partial", incomplete: "person-field-unread" };
    expect(await scanBuilt(fifFile(...meas(tag(212, T.INT, int32(5)))))).toMatchObject(unread);
    expect(await scanBuilt(fifFile(...meas(name(212, "Q".repeat(70_000)))))).toMatchObject(unread);
    // Twin: an experimenter read whole is complete; no rule scans it.
    const whole = await scanBuilt(fifFile(...meas(name(212, "Quintavius Hollberry"))));
    expect(whole).toEqual({ findings: [], coverage: "complete" });
  });

  test("a person tag given twice in its block is person-field-unread: the earlier value is never read", async () => {
    const unread = { coverage: "partial", incomplete: "person-field-unread" };
    // MNE-Python keeps the last of each tag, so the first name below would never be screened.
    const twice = subjectBlock(name(403, "Marlow"), name(403, "Smith"));
    expect(await scanBuilt(fifFile(...meas(...twice)))).toMatchObject(unread);
    const hisTwice = subjectBlock(name(410, "07"), name(410, "Quintavius"));
    expect(await scanBuilt(fifFile(...meas(...hisTwice)))).toMatchObject(unread);
    const described = meas(name(206, "a recording"), name(206, "of someone"));
    expect(await scanBuilt(fifFile(...described))).toMatchObject(unread);
    const operators = meas(name(212, "an operator"), name(212, "another"));
    expect(await scanBuilt(fifFile(...operators))).toMatchObject(unread);
    // Twin: the same name in two subject blocks is two subjects, each read whole.
    const two = [...subjectBlock(name(403, "Marlow")), ...subjectBlock(name(403, "Smith"))];
    const read = await scanBuilt(fifFile(...meas(...two)));
    expect(read.coverage).toBe("complete");
  });

  test("a name past the text rules' 4,096 characters, within the string bound, is person-field-unread", async () => {
    const long = `Marlow ${"x".repeat(5000)}`;
    const result = await scanBuilt(fifFile(...meas(...subjectBlock(name(403, long)))));
    expect(result).toMatchObject({ coverage: "partial", incomplete: "person-field-unread" });
    const description = await scanBuilt(fifFile(...meas(name(206, "y".repeat(5000)))));
    expect(description).toMatchObject({ coverage: "partial", incomplete: "person-field-unread" });
  });

  test("a jump backward in a .fif.gz stream is corrupt", async () => {
    // The tags after the jump close both blocks: read from where the stream stands instead of
    // where the jump points, the file would look whole.
    const bytes = fifFile(
      start(100),
      start(101),
      tag(108, T.INT, new Uint8Array(0), { next: 56 }),
      end(101),
      end(100),
    );
    const result = await FIF_READER.scan(
      bufferSource(gzipSync(bytes)),
      "a_meg.fif.gz",
      FIF_READER.limits,
    );
    expect(result).toMatchObject({ coverage: "partial", incomplete: "corrupt" });
  });

  test("a block that closes with none open is corrupt", async () => {
    expect(await scanBuilt(fifFile(end(100)))).toMatchObject({
      coverage: "partial",
      incomplete: "corrupt",
    });
  });

  test("a negative size is corrupt", async () => {
    // Size -16 would point the next tag back at this one: a loop, were the size followed.
    const bytes = fifFile(...meas(tag(108, T.INT, new Uint8Array(0), { size: -16 })));
    expect(await scanBuilt(bytes)).toMatchObject({ coverage: "partial", incomplete: "corrupt" });
  });

  test("a name tag that is not a string is a person field unread", async () => {
    const bytes = fifFile(...meas(...subjectBlock(tag(401, T.INT, int32(5)))));
    expect(await scanBuilt(bytes)).toMatchObject({
      coverage: "partial",
      incomplete: "person-field-unread",
    });
  });

  test("a name tag over 64 KiB is a person field unread, never limit", async () => {
    const bytes = fifFile(...meas(...subjectBlock(name(403, "M".repeat(70_000)))));
    expect(await scanBuilt(bytes)).toMatchObject({
      coverage: "partial",
      incomplete: "person-field-unread",
    });
  });

  test("integer tags of the wrong size are corrupt, and a hostile one is never read", async () => {
    const corrupt = { coverage: "partial", incomplete: "corrupt" };
    // A block start holding two integers, and one claiming a gigabyte.
    expect(await scanBuilt(fifFile(tag(104, T.INT, int32(100, 0))))).toMatchObject(corrupt);
    const { src, reads } = logged(fifFile(tag(104, T.INT, int32(100), { size: 2 ** 30 })));
    expect(await FIF_READER.scan(src, "a_meg.fif", FIF_READER.limits)).toMatchObject(corrupt);
    // Tag headers (16 bytes) and the file id (20) only: the claimed gigabyte is never asked for.
    expect(Math.max(...reads.map(([, length]) => length))).toBeLessThanOrEqual(20);
    expect(await scanBuilt(fifFile(...meas(tag(500, T.INT, int32(7, 7)))))).toMatchObject(corrupt);
    expect(await scanBuilt(fifFile(...meas(tag(204, T.INT, int32(1, 2, 3)))))).toMatchObject(
      corrupt,
    );
    // The measurement date in seconds alone (old C conversions) is read.
    const june = Date.UTC(2023, 5, 7) / 1000;
    const old = await readFif(
      bufferSource(fifFile(...meas(tag(204, T.INT, int32(june))))),
      FIF_READER.limits,
    );
    expect(old.incomplete).toBeUndefined();
    expect(old.header.measDate).toEqual([june, 0]);
  });

  test("dataBeforeMeasInfo: a data tag outside and before the measurement info, and only that", async () => {
    const data = tag(300, T.FLOAT, new Uint8Array(8));
    const read = async (...tags: Uint8Array[]) =>
      (await readFif(bufferSource(fifFile(...tags)), FIF_READER.limits)).dataBeforeMeasInfo;
    // A raw data buffer before the measurement info: the walk passes signal to reach it.
    expect(await read(start(100), data, start(101), end(101), end(100))).toBe(true);
    // An HPI epoch inside the measurement info is not it.
    expect(await read(start(100), start(101), start(108), data, end(108), end(101), end(100))).toBe(
      false,
    );
    // Data after the measurement info is reached, without setting the before-info flag.
    expect(await read(start(100), start(101), end(101), start(102), data, end(102), end(100))).toBe(
      false,
    );
  });

  test("measurement info is marked closed inside a measurement block, and the walk continues", async () => {
    const bytes = fifFile(
      start(101),
      end(101),
      ...meas(...subjectBlock(name(403, "Marlow"))),
      ...subjectBlock(name(401, "Quill")),
    );
    const read = await readFif(bufferSource(bytes), FIF_READER.limits);
    expect(read.measInfoClosed).toBe(true);
    expect(read.header.subjects.map((s) => s.lastName ?? s.firstName)).toEqual(["Marlow", "Quill"]);
  });

  /** A gzip member (RFC 1952) with an extra field and a file name, around `fif`. */
  function gzipWith(fname: string, fif: Uint8Array): Uint8Array {
    const head = [0x1f, 0x8b, 8, 4 | 8, 0, 0, 0, 0, 0, 3];
    const extra = [6, 0, 0x41, 0x42, 2, 0, 1, 2];
    const body = deflateRawSync(fif);
    const trailer = new Uint8Array(8);
    new DataView(trailer.buffer).setUint32(0, crc32(fif), true);
    new DataView(trailer.buffer).setUint32(4, fif.length, true);
    return Uint8Array.from([...head, ...extra, ...latin1(fname), 0, ...body, ...trailer]);
  }

  test("a gzip header with an extra field is read past it, to the file name", async () => {
    const fif = fifFile(...meas(...subjectBlock(name(403, "Marlow"))));
    const gz = gzipWith("/home/qmarlow/a.fif", fif);
    const read = await readFif(bufferSource(gz), FIF_READER.limits);
    expect(read.incomplete).toBeUndefined();
    expect(read.header.gzip).toEqual({ name: "/home/qmarlow/a.fif", comment: null });
    expect(kinds((await scanBuilt(gz)).findings)).toEqual([
      "fif-freetext/review/gzip.fname",
      "fif-subject-name/identifier/fif.subject.last_name",
    ]);
  });

  test("a gzip file name over 64 KiB is cut: partial (person-field-unread), the walk still read", async () => {
    const fif = fifFile(...meas(...subjectBlock(name(403, "Marlow"))));
    const gz = gzipWith(`/home/qmarlow/${"a".repeat(70_000)}`, fif);
    const read = await readFif(bufferSource(gz), FIF_READER.limits);
    expect(read.incomplete).toBe("person-field-unread");
    expect([...read.cut]).toEqual(["gzip.fname"]);
    expect(read.header.gzip?.name?.length).toBe(64 * 1024);
    const result = await scanBuilt(gz);
    expect(result).toMatchObject({ coverage: "partial", incomplete: "person-field-unread" });
    expect(kinds(result.findings)).toContain("fif-subject-name/identifier/fif.subject.last_name");
  });
});

describe("names in scripts outside ISO 8859-1, as MNE-Python writes them", () => {
  // MNE-Python writes `王` as `&#29579;` and decodes it back only beside a six-digit reference,
  // so the walk's header keeps the reference (the oracle's value); the rules read the character.
  const SURNAMES: Array<[string, string, string]> = [
    ["a one-character Han surname", "&#29579;", "王"],
    ["a Cyrillic surname", "&#1052;&#1072;&#1088;&#1083;&#1086;&#1091;", "Марлоу"],
  ];
  for (const [what, written, decoded] of SURNAMES) {
    test(`${what} fires fif-subject-name`, async () => {
      const bytes = fifFile(...meas(...subjectBlock(name(403, written))));
      const read = await readFif(bufferSource(bytes), FIF_READER.limits);
      expect(read.header.subjects[0]?.lastName).toBe(written);
      expect(ruleText(written)).toBe(decoded);
      const result = await scanBuilt(bytes);
      expect(kinds(result.findings)).toEqual(["fif-subject-name/identifier/fif.subject.last_name"]);
    });
  }

  test("a hex reference and the named ones decode; an unknown named one stays", () => {
    expect(ruleText("&#x41C;&#x430;")).toBe("Ма");
    expect(ruleText("a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;&nbsp;f")).toBe(
      "a & b <c> \"d\" 'e'\u00a0f",
    );
    expect(ruleText("&eacute;")).toBe("&eacute;");
  });

  test("one Latin or Cyrillic character is an initial and does not fire; one Han or Hangul does", () => {
    expect(readFifName("Q", "a_meg.fif")).toBe("none");
    expect(readFifName("М", "a_meg.fif")).toBe("none");
    expect(readFifName("王", "a_meg.fif")).toBe("name");
    expect(readFifName("김", "a_meg.fif")).toBe("name");
  });

  test("a contact written with references in the comment fires the free-text rule", () => {
    const comment = "mail qmarlow&#64;example.org";
    expect(
      kinds(
        scanFifHeader(
          {
            gzip: null,
            fileId: null,
            measId: null,
            measDate: null,
            description: null,
            experimenter: null,
            projId: null,
            projName: null,
            subjects: [{ comment }],
          },
          "a_meg.fif",
          new Set(),
        ),
      ),
    ).toEqual(["fif-freetext/review/fif.subject.comment"]);
  });
});

describe("rules, field by field", () => {
  const PATH = "sub-07/meg/sub-07_task-rest_meg.fif";
  const header = (over: Partial<FifHeader> = {}): FifHeader => ({
    gzip: null,
    fileId: null,
    measId: null,
    measDate: null,
    description: null,
    experimenter: null,
    projId: null,
    projName: null,
    subjects: [],
    ...over,
  });
  const run = (h: FifHeader, path = PATH) => kinds(scanFifHeader(h, path, new Set()));

  test("a name is a name; placeholders, labels, codes and the experimenter are not", () => {
    for (const name of ["Marlow", "Li", "quillfeather", "Ann-Marie"]) {
      expect(readFifName(name, PATH), name).toBe("name");
    }
    for (const value of [
      "",
      "n/a",
      "mne_anonymize",
      "Firstname",
      "subj",
      "XXX",
      "07",
      "sub-07",
      "S07",
      "Color01_sess01",
      // The shared redaction markers (S1).
      "removed",
      "Redacted",
      "deleted",
      "x",
      "Q",
      "--",
      "1234",
    ]) {
      expect(readFifName(value, PATH), value).toBe("none");
    }
    // The label with `sub-`, where no digit makes it a code: `sub-emptyroom`.
    expect(readFifName("sub-emptyroom", "sub-emptyroom/meg/a_meg.fif")).toBe("none");
    expect(readFifName("sub-emptyroom", PATH)).toBe("name");
    // A part of the subject label (`Mb` in `sub-Mb160304`) tells nothing the path does not.
    expect(readFifName("Mb", "sub-Mb160304/meg/a_meg.fif")).toBe("none");
    expect(readFifName("Mb", PATH)).toBe("name");
    // Only a whole run of the label: a name inside a longer word of the label is still a name.
    expect(readFifName("Marlow", "sub-Marlowe01/meg/a_meg.fif")).toBe("name");
    expect(readFifName("Marlowe", "sub-Marlowe01/meg/a_meg.fif")).toBe("none");
    // The experimenter's own name typed into the subject's names names no participant.
    expect(readFifName("Marlow", PATH, "marlow")).toBe("experimenter");
    expect(readFifName("Marlow", PATH, "Quill")).toBe("name");
  });

  test("a subject name equal to the experimenter fires at review severity, not identifier", () => {
    const named = (experimenter: string | null) =>
      run(header({ experimenter, subjects: [{ firstName: "Quill", lastName: "Marlow" }] }));
    expect(named("Marlow")).toEqual([
      "fif-subject-name/identifier/fif.subject.first_name",
      "fif-subject-name/review/fif.subject.last_name",
    ]);
    expect(named(null)).toEqual([
      "fif-subject-name/identifier/fif.subject.first_name",
      "fif-subject-name/identifier/fif.subject.last_name",
    ]);
    // The placeholder MNE-Python writes in both stays quiet.
    expect(
      run(header({ experimenter: "mne_anonymize", subjects: [{ lastName: "mne_anonymize" }] })),
    ).toEqual([]);
  });

  test("his_id: the label (any punctuation) and short codes are quiet; a name is identifier, other text review", () => {
    const his = (hisId: string, path = PATH) => run(header({ subjects: [{ hisId }] }), path);
    expect(his("sub-07")).toEqual([]);
    expect(his("0")).toEqual([]);
    expect(his("S07")).toEqual([]);
    expect(his("empty-room", "sub-emptyroom/meg/a_meg.fif")).toEqual([]);
    // A word of letters the name test flags is a name: identifier, as SNIRF's SubjectID is.
    expect(his("Marlow")).toEqual(["fif-subject-id/identifier/fif.subject.his_id"]);
    // Letters fused with digits, or two capitals (initials), are for a person to decide.
    expect(his("Marlow87")).toEqual(["fif-subject-id/review/fif.subject.his_id"]);
  });

  test("a birthday fires unless it is 1 January, before 1850 or out of range; one that is no Julian day fires", () => {
    const julian1987 = 2446961; // 1987-06-14
    const julianNewYear = 2446797; // 1987-01-01
    const julian1849 = 2396758; // 1849-12-31
    const julian1850 = 2396760; // 1850-01-02
    expect(julianToIso(julian1987)).toBe("1987-06-14");
    expect(julianToIso(julianNewYear)).toBe("1987-01-01");
    expect(julianToIso(julian1849)).toBe("1849-12-31");
    expect(julianToIso(julian1850)).toBe("1850-01-02");
    const bday = (birthday: number | null) => run(header({ subjects: [{ birthday }] }));
    const fires = ["fif-birthday/identifier/fif.subject.birthday"];
    expect(bday(julian1987)).toEqual(fires);
    expect(bday(julianNewYear)).toEqual([]);
    expect(bday(julian1850)).toEqual(fires);
    expect(bday(julian1849)).toEqual([]);
    expect(bday(0)).toEqual([]);
    expect(bday(2 ** 31 - 1)).toEqual([]);
    expect(bday(-(2 ** 31))).toEqual([]);
    expect(bday(null)).toEqual(fires);
    expect(run(header({ subjects: [{}] }))).toEqual([]);
  });

  test("MNE-Python's anonymize marks silence the birthday only both together; one alone does not", () => {
    const birthday = 2446961; // 1987-06-14
    const fires = ["fif-birthday/identifier/fif.subject.birthday"];
    const marks = { experimenter: "mne_anonymize", description: MNE_ANONYMIZED_DESCRIPTION };
    expect(run(header({ subjects: [{ birthday }] }))).toEqual(fires);
    expect(run(header({ ...marks, subjects: [{ birthday }] }))).toEqual([]);
    // Each mark alone, and a name alone, is not the anonymizer's work.
    expect(run(header({ experimenter: "mne_anonymize", subjects: [{ birthday }] }))).toEqual(fires);
    expect(
      run(header({ description: MNE_ANONYMIZED_DESCRIPTION, subjects: [{ birthday }] })),
    ).toEqual(fires);
    for (const key of ["firstName", "middleName", "lastName"] as const) {
      expect(run(header({ subjects: [{ birthday, [key]: "mne_anonymize" }] })), key).toEqual(fires);
    }
    // Twins: another experimenter beside the description, his_id 0, a project name.
    expect(
      run(
        header({
          experimenter: "mne_anonymized",
          description: MNE_ANONYMIZED_DESCRIPTION,
          subjects: [{ birthday }],
        }),
      ),
    ).toEqual(fires);
    expect(run(header({ subjects: [{ birthday, hisId: "0" }] }))).toEqual(fires);
    expect(run(header({ projName: "mne_anonymize", subjects: [{ birthday }] }))).toEqual(fires);
    expect(hasMneAnonymizeMarks(header({ experimenter: "mne_anonymize" }))).toBe(false);
    expect(hasMneAnonymizeMarks(header(marks))).toBe(true);
  });

  test("the marks count only from the measurement info inside the measurement block", async () => {
    const marks = [name(212, "mne_anonymize"), name(206, MNE_ANONYMIZED_DESCRIPTION)];
    const bday = subjectBlock(tag(404, T.JULIAN, int32(2446961)));
    const inside = await scanBuilt(fifFile(...meas(...marks, ...bday)));
    expect(inside.findings.filter((f) => f.kind === "fif-birthday")).toEqual([]);
    // The same marks in a measurement info outside any measurement block are not read.
    const outside = await scanBuilt(fifFile(start(101), ...marks, end(101), ...meas(...bday)));
    expect(kinds(outside.findings)).toContain("fif-birthday/identifier/fif.subject.birthday");
  });

  test("a birthday after the measurement date, or after today without one, is no birthday", () => {
    const june2023 = Date.UTC(2023, 5, 7) / 1000;
    const julian2024 = 2460312; // 2024-01-02
    const julian2100 = 2488071; // 2100-01-02
    expect(julianToIso(julian2024)).toBe("2024-01-02");
    expect(julianToIso(julian2100)).toBe("2100-01-02");
    const fires = ["fif-birthday/identifier/fif.subject.birthday"];
    const bday = (birthday: number, measDate: [number, number] | null) =>
      run(header({ measDate, subjects: [{ birthday }] })).filter((k) =>
        k.startsWith("fif-birthday"),
      );
    expect(bday(julian2024, [june2023, 0])).toEqual([]);
    expect(bday(julian2024, null)).toEqual(fires);
    expect(bday(julian2100, null)).toEqual([]);
    expect(bday(2446961, [june2023, 0])).toEqual(fires);
  });

  test("a reference to NUL, a surrogate or past U+10FFFF decodes to U+FFFD, as html.unescape", () => {
    expect(ruleText("a&#0;b")).toBe("a\ufffdb");
    expect(ruleText("&#xD800;&#57343;")).toBe("\ufffd\ufffd");
    expect(ruleText("&#x110000;&#99999999;")).toBe("\ufffd\ufffd");
    expect(ruleText("&#x10FFFF;")).toBe("\u{10ffff}");
    expect(fifString(new TextEncoder().encode("&#000000;&#xD800;"))).toBe("\ufffd\ufffd");
  });

  test("measurement dates: day-precise fires as a date kind; 1 January and no-date do not", () => {
    const june = Date.UTC(2023, 5, 7) / 1000;
    const newYear = Date.UTC(2000, 0, 1) / 1000;
    expect(stampToIso(june, 0)).toBe("2023-06-07");
    expect(stampToIso(0, 2 ** 31 - 1)).toBeNull();
    const id = (secs: number) => ({
      version: 1,
      machid: [0, 0] as [number, number],
      secs,
      usecs: 0,
    });
    expect(run(header({ measDate: [june, 0] }))).toEqual(["fif-meas-date/review/fif.meas_date"]);
    expect(run(header({ fileId: id(june) }))).toEqual(["fif-meas-date/review/fif.file_id"]);
    expect(run(header({ measId: id(june) }))).toEqual(["fif-meas-date/review/fif.meas_id"]);
    expect(run(header({ measDate: [newYear, 0], fileId: id(0), measId: id(newYear) }))).toEqual([]);
  });

  test("free text: paths and contacts fire; plain text, the experimenter and the project do not", () => {
    expect(run(header({ description: "Anonymized using a time shift to preserve age" }))).toEqual(
      [],
    );
    expect(run(header({ description: "data in /home/qmarlow/meg" }))).toEqual([
      "fif-freetext/review/fif.description",
    ]);
    expect(run(header({ subjects: [{ comment: "mail qmarlow@example.org" }] }))).toEqual([
      "fif-freetext/review/fif.subject.comment",
    ]);
    expect(
      run(header({ experimenter: "Quillfeather Marlow", projName: "Marlow lab", projId: 7 })),
    ).toEqual([]);
    expect(run(header({ gzip: { name: "/Users/qmarlow/a.fif", comment: null } }))).toEqual([
      "fif-freetext/review/gzip.fname",
    ]);
    expect(run(header({ gzip: { name: "a_meg.fif", comment: "tel +1 555 010 7788" } }))).toEqual([
      "fif-freetext/review/gzip.fcomment",
    ]);
  });

  test("strings decode as ISO 8859-1, with MNE-Python's character references", () => {
    expect(fifString(new Uint8Array([0x4d, 0xfc, 0x6c]))).toBe("Mül");
    const ref = new TextEncoder().encode("&#001052;&#1072;");
    expect(fifString(ref)).toBe("Ма");
    // Without a six-digit reference MNE-Python leaves the text as it is.
    expect(fifString(new TextEncoder().encode("&#1052;"))).toBe("&#1052;");
  });
});
