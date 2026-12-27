/**
 * The streamed runner-fact reader (`src/lib/runner-fact-scan.ts`) against the contract's `runnerFactProblems`, which
 * defines the verdict: they must agree on every file, whatever the pieces it arrives in, down to the count of facts
 * and the reason a file is unreadable.
 *
 * Real code, no mocks: the contract's check is the expected value of every comparison.
 *
 * A LONGER RUN. The generated documents are seeded, and a difference prints the seed and the document's number:
 * `RUNNER_FACT_SEED=7 RUNNER_FACT_DOCUMENTS=100000 RUNNER_FACT_LARGE_DOCUMENTS=5000 bun test
 * backend/test/runner-fact-scan.test.ts`.
 *
 * CI TIER: unit-pure. Offline: it reads the fixtures from disk.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  RUNNER_FACT_COLUMNS,
  RUNNER_FACT_KEYS,
  RUNNER_FACT_PARENTED,
} from "../../shared/contract/derivative-public-view.js";
import {
  RUNNER_FACT_OVER_LIMIT,
  RUNNER_FACT_WHOLE_MAX_BYTES,
  RunnerFactScan,
  type RunnerFactVerdict,
  runnerFactCheck,
  wholeRunnerFactVerdict,
} from "../src/lib/runner-fact-scan";
import {
  generatedFile,
  generatedLargeFile,
  pieces,
  seededRandom,
} from "./helpers/runner-fact-documents";

const ROOT = join(import.meta.dir, "..", "..");
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const bytesOf = (...parts: (string | number[])[]): Uint8Array =>
  Uint8Array.from(parts.flatMap((p) => (typeof p === "string" ? [...encode(p)] : p)));

/** The streamed verdict of a file, pushed in pieces of `length` bytes. */
function streamed(path: string, bytes: Uint8Array, length: number): RunnerFactVerdict {
  const scan = new RunnerFactScan(path);
  for (let at = 0; at < bytes.length; at += length) scan.push(bytes.slice(at, at + length));
  return scan.finish();
}

/** Expect the contract's verdict to be `verdict`, and the streamed one to equal it however the file is cut. */
function expectBoth(path: string, bytes: Uint8Array, verdict: RunnerFactVerdict): void {
  expect(wholeRunnerFactVerdict(path, bytes)).toEqual(verdict);
  for (const length of [1, 2, 3, 7, bytes.length + 1]) {
    expect([length, streamed(path, bytes, length)]).toEqual([length, verdict]);
  }
}

const CLEAN: RunnerFactVerdict = { kind: "clean" };
const fact = (count: number): RunnerFactVerdict => ({ kind: "fact", count });
const unreadable = (reason: string): RunnerFactVerdict => ({ kind: "unreadable", reason });

describe("the same verdict as the contract", () => {
  test("on every JSON file and table under the fixtures", () => {
    const seen = { clean: 0, fact: 0, unreadable: 0 };
    for (const folder of ["test/fixtures", "backend/test"]) {
      for (const entry of readdirSync(join(ROOT, folder), {
        recursive: true,
        withFileTypes: true,
      })) {
        if (!entry.isFile() || !/\.(json|tsv)$/.test(entry.name)) continue;
        const path = join(entry.parentPath, entry.name);
        const bytes = new Uint8Array(readFileSync(path));
        const whole = wholeRunnerFactVerdict(path, bytes);
        seen[whole.kind]++;
        for (const length of [61, 4096]) {
          expect([path, streamed(path, bytes, length)]).toEqual([path, whole]);
        }
      }
    }
    // The products of the runner-fact contract are among them: some hold facts, most do not.
    expect(seen.fact).toBeGreaterThanOrEqual(5);
    expect(seen.clean).toBeGreaterThanOrEqual(100);
  });

  test("on seeded generated documents, in random pieces", () => {
    const seed = Number(process.env.RUNNER_FACT_SEED ?? 20261226);
    const documents = Number(process.env.RUNNER_FACT_DOCUMENTS ?? 20_000);
    const random = seededRandom(seed);
    const seen: Record<string, number> = {};
    for (let n = 0; n < documents; n++) {
      const { path, bytes } = generatedFile(random);
      const whole = wholeRunnerFactVerdict(path, bytes);
      const scan = new RunnerFactScan(path);
      for (const piece of pieces(random, bytes)) scan.push(piece);
      const verdict = scan.finish();
      if (!Bun.deepEquals(verdict, whole)) {
        const file = Buffer.from(bytes).toString("base64");
        throw new Error(
          `seed ${seed}, document ${n} (${path}, base64 ${file}): the contract answers ${JSON.stringify(whole)}, the stream ${JSON.stringify(verdict)}`,
        );
      }
      const kind = whole.kind === "unreadable" ? whole.reason : whole.kind;
      seen[kind] = (seen[kind] ?? 0) + 1;
    }
    console.log(`[runner-fact-scan] seed=${seed} documents=${documents} ${JSON.stringify(seen)}`);
    // The comparison means something only when every kind of verdict is common among the documents.
    for (const [kind, share] of [
      ["clean", 0.15],
      ["fact", 0.05],
      ["not JSON", 0.15],
      ["not UTF-8", 0.03],
      ["duplicate key", 0.01],
      ["quoted header", 0.001],
    ] as const) {
      expect([kind, (seen[kind] ?? 0) >= share * documents]).toEqual([kind, true]);
    }
  }, 600_000);

  test("on seeded documents of 32 to 600 KiB, about the size where the stream takes over", () => {
    const seed = Number(process.env.RUNNER_FACT_SEED ?? 20261226);
    const documents = Number(process.env.RUNNER_FACT_LARGE_DOCUMENTS ?? 60);
    const random = seededRandom(seed);
    const seen: Record<string, number> = {};
    for (let n = 0; n < documents; n++) {
      const size = 1024 * (32 + Math.floor(random() * (random() < 0.5 ? 64 : 568)));
      const { path, bytes } = generatedLargeFile(random, size);
      const whole = wholeRunnerFactVerdict(path, bytes);
      // as a caller reads it, and as a stream whatever its size
      for (const check of [runnerFactCheck(path, bytes.length), new RunnerFactScan(path)]) {
        for (const piece of pieces(random, bytes, 65536)) check.push(piece);
        const verdict = check.finish();
        if (!Bun.deepEquals(verdict, whole)) {
          throw new Error(
            `seed ${seed}, large document ${n} (${bytes.length} bytes): the contract answers ${JSON.stringify(whole)}, the check ${JSON.stringify(verdict)}`,
          );
        }
      }
      const kind = whole.kind === "unreadable" ? whole.reason : whole.kind;
      seen[kind] = (seen[kind] ?? 0) + 1;
    }
    console.log(`[runner-fact-scan] seed=${seed} large=${documents} ${JSON.stringify(seen)}`);
    for (const kind of ["clean", "fact", "not JSON"]) expect(seen[kind] ?? 0).toBeGreaterThan(0);
  }, 600_000);

  test("on every pair of bytes, and every edge of the longer sequences, as UTF-8", () => {
    const edges = [
      ...[0x00, 0x22, 0x5c, 0x7f, 0x80, 0x8f, 0x90, 0x9f, 0xa0, 0xbf, 0xc0, 0xc1, 0xc2, 0xdf],
      ...[0xe0, 0xe1, 0xec, 0xed, 0xee, 0xef, 0xf0, 0xf1, 0xf3, 0xf4, 0xf5, 0xff],
    ];
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const differences: number[][] = [];
    const compare = (...sequence: number[]) => {
      const bytes = Uint8Array.from(sequence);
      let valid = true;
      try {
        decoder.decode(bytes);
      } catch {
        valid = false;
      }
      // In a table's second line only the encoding matters.
      const scan = new RunnerFactScan("x.tsv");
      scan.push(encode("path\n"));
      scan.push(bytes);
      if ((scan.finish().kind === "clean") !== valid) differences.push(sequence);
    };
    for (let a = 0; a < 256; a++) for (let b = 0; b < 256; b++) compare(a, b);
    for (const a of edges) {
      for (const b of edges) {
        for (const c of edges) {
          compare(a, b, c);
          if (a >= 0xf0) for (const d of edges) compare(a, b, c, d);
        }
      }
    }
    expect(differences).toEqual([]);
  });
});

describe("a JSON file", () => {
  test("every listed name is a fact, at any depth, however it is escaped (MUTATION: compare the escaped text)", () => {
    for (const name of RUNNER_FACT_KEYS) {
      expectBoth("x.json", encode(`{"a":[{"${name}":null}]}`), fact(1));
      const hex = name.charCodeAt(0).toString(16).padStart(4, "0");
      expectBoth("x.json", encode(`[{"\\u${hex}${name.slice(1)}":1},{"a":1}]`), fact(1));
    }
  });

  test("a parented name is a fact only directly under its parent (MUTATION: keep the parent through an array)", () => {
    expect(RUNNER_FACT_PARENTED).toEqual([{ parent: "parallel", member: "width" }]);
    expectBoth("x.json", encode('{"parallel":{"k":{},"width":2}}'), fact(1));
    expectBoth("x.json", encode('{"par\\u0061llel":{"w\\u0069dth":2}}'), fact(1));
    expectBoth("x.json", encode('{"parallel":[{"width":2}],"width":1}'), CLEAN);
    expectBoth("x.json", encode('{"parallel":{"a":{"width":2}}}'), CLEAN);
    expectBoth("x.json", encode('{"parallel":1,"b":{"width":2}}'), CLEAN);
    expectBoth("x.json", encode('[{"parallel":{}},{"width":2}]'), CLEAN);
  });

  test("a fact's name in a string, or one like it, is no fact (MUTATION: a decoder that drops a byte order mark)", () => {
    expectBoth("x.json", encode('{"a":"threads","b":"\\"threads\\":1","Threads":1}'), CLEAN);
    expectBoth("x.json", encode('{"\uFEFFthreads":1,"threads ":1}'), CLEAN);
    expectBoth("x.json", encode('{"\uFEFFa":1,"a":1}'), CLEAN);
  });

  test("a repeated name is unreadable even after a fact, and only in one object (MUTATION: count the fact instead)", () => {
    const repeated = unreadable("duplicate key");
    expectBoth("x.json", encode('{"a":{"threads":1},"a":1}'), repeated);
    expectBoth("x.json", encode('{"a":1,"\\u0061":2}'), repeated);
    expectBoth("x.json", encode('{"\u{1d11e}":1,"\\ud834\\udd1e":2}'), repeated);
    expectBoth("x.json", encode('{"__proto__":1,"__proto__":2}'), repeated);
    expectBoth("x.json", encode('{"a":{"a":"a"},"b":[{"a":1},{"a":1}]}'), CLEAN);
  });

  test("a document that is not strict JSON is unreadable, and that is said before a repeated name", () => {
    for (const text of [
      ...["", " ", "{", '{"a":1', '{"a"', '{"a":', '{"a":1,}', "[1,]", "[1 2]", "[1", "{} {}"],
      ...["{}}", "[]]", "[}", "{]", '[{"a":1]]', "nul", "nullx", "01", "-", "1.", "1e", "1e+"],
      ...['"a', '"\\x"', '"\\u00g0"', '"\\u00', "'a'", "[1],", "{a:1}", '{"a" 1}', "1 1", "+1"],
      ...['"a\tb"', "\uFEFF{}", "\u00a01", '{"a":1,"a":2', "[1.2.3]", "[1e5e5]", "[-a]", "[0-1]"],
    ]) {
      expectBoth("x.json", encode(text), unreadable("not JSON"));
    }
  });

  test("a document of one value is read to its end", () => {
    for (const text of ["0", "-0", "10", "1.5", "1e5", "1E-05 ", " true", '"a"', "null\n", "[]"]) {
      expectBoth("x.json", encode(text), CLEAN);
    }
  });

  test("bytes that are not UTF-8 are unreadable, whatever else is wrong (MUTATION: stop at the first fault)", () => {
    const refused = unreadable("not UTF-8");
    expectBoth("x.json", bytesOf('{"a":"', [0xff], '"}'), refused);
    expectBoth("x.json", bytesOf('{"a":1,"a":2,}', [0xff]), refused);
    expectBoth("x.json", bytesOf('{"threads":"', [0xed, 0xa0, 0x80], '"}'), refused);
    expectBoth("x.json", bytesOf("{}", [0xe2, 0x82]), refused);
  });
});

describe("a table", () => {
  test("only its header is read, and a quoted column is unreadable (MUTATION: read the second line)", () => {
    const quoted = unreadable("quoted header");
    expect(RUNNER_FACT_COLUMNS).toEqual([]);
    expectBoth("x.tsv", encode('\uFEFFpath\tthreads\r\n"a"\t1\n'), CLEAN);
    expectBoth("x.tsv", encode('path\t"device"\na\tcpu\n'), quoted);
    expectBoth("x.tsv", encode('\uFEFF"path"'), quoted);
    expectBoth("x.tsv", encode('\uFEFF\uFEFF"path"\n'), CLEAN);
    expectBoth("x.tsv", encode(""), CLEAN);
  });

  test("a later line that is not UTF-8 makes it unreadable (MUTATION: stop at the header's end)", () => {
    expectBoth("x.tsv", bytesOf("path\na\n", [0xc3], "\n"), unreadable("not UTF-8"));
  });
});

test("any other file answers clean, as the contract does", () => {
  expectBoth("x.bin", bytesOf('{"threads":1}', [0xff]), CLEAN);
});

describe("what it holds", () => {
  const scanned = (path: string, text: string, heldMax: number) => {
    const scan = new RunnerFactScan(path, heldMax);
    for (const piece of pieces(seededRandom(1), encode(text))) scan.push(piece);
    return scan.finish();
  };
  const over = unreadable(RUNNER_FACT_OVER_LIMIT);

  test("names over the limit make a file unreadable, never clean (MUTATION: drop the limit)", () => {
    const names = Array.from({ length: 100 }, (_, i) => `"name${i}":1`).join();
    expect(scanned("x.json", `{${names}}`, 4096)).toEqual(over);
    expect(scanned("x.json", `{"${"n".repeat(5000)}":1}`, 4096)).toEqual(over);
    // a name held and the bytes of one still being read count together, though the second is short once decoded
    const long = `{"${"a".repeat(1500)}":1,"${"\\u0062".repeat(150)}":1}`;
    expect(scanned("x.json", long, 4096)).toEqual(over);
    // twenty short names fit; the twenty open objects that hold them do not
    expect(scanned("x.json", '{"a":'.repeat(20) + 1 + "}".repeat(20), 4096)).toEqual(over);
    expect(scanned("x.tsv", `${"column\t".repeat(1000)}\n`, 4096)).toEqual(over);
  });

  test("the last name and the last object count too (MUTATION: compare the limit at the next name only)", () => {
    // one name costs 64 and two a character, one object 256
    expect(scanned("x.json", `{"${"n".repeat(1888)}":1}`, 4096)).toEqual(CLEAN);
    expect(scanned("x.json", `{"${"n".repeat(1889)}":1}`, 4096)).toEqual(over);
    expect(scanned("x.json", `{"${"n".repeat(1760)}":{}}`, 4096)).toEqual(CLEAN);
    expect(scanned("x.json", `{"${"n".repeat(1761)}":{}}`, 4096)).toEqual(over);
  });

  test("a file keyed by the recordings of the largest job fits four times over, not five (MUTATION: another limit)", () => {
    // 3,570 recordings is the most one job's outputs allow; the longest path sized is 97 characters
    const keyed = (recordings: number) => {
      const members = Array.from(
        { length: recordings },
        (_, i) => `"${`sub-${i}/`.padEnd(97, "x")}":{"file":"a","located":1}`,
      );
      const scan = new RunnerFactScan("x.json");
      scan.push(encode(`{"reader_locations":{${members.join()}}}`));
      return scan.finish();
    };
    expect(keyed(4 * 3570)).toEqual(CLEAN);
    expect(keyed(5 * 3570)).toEqual(over);
  });

  test("a name of many escapes is kept in one copy, not one an escape (MUTATION: keep each escape by itself)", () => {
    const escapes = 10_000;
    const document = encode(`{"${"\\u0071".repeat(escapes)}":1,"threads":2}`);
    // where every typed array has them from, so that putting them back leaves nothing behind
    const TypedArray = Object.getPrototypeOf(Uint8Array) as typeof Uint8Array;
    const { set, subarray, slice } = TypedArray.prototype;
    const { of } = TypedArray;
    let work = 0;
    const counted = <F extends (...args: never[]) => unknown>(run: F): F =>
      function (this: unknown, ...args: never[]) {
        work++;
        return run.apply(this, args);
      } as unknown as F;
    const scan = new RunnerFactScan("x.json");
    try {
      Object.assign(TypedArray.prototype, {
        set: counted(set),
        subarray: counted(subarray),
        slice: counted(slice),
      });
      TypedArray.of = counted(of);
      scan.push(document);
    } finally {
      Object.assign(TypedArray.prototype, { set, subarray, slice });
      TypedArray.of = of;
    }
    expect(scan.finish()).toEqual(fact(1));
    // a few for each name, and one for each time the buffer doubles
    expect(work).toBeGreaterThan(0);
    expect(work).toBeLessThan(100);
  });

  test("a closed object's names, values and arrays cost nothing (MUTATION: keep a closed object's cost)", () => {
    const many = Array.from({ length: 1000 }, (_, i) => `{"name${i}":"${"v".repeat(50)}"}`);
    expect(scanned("x.json", `[${many.join()}]`, 4096)).toEqual(CLEAN);
    expect(scanned("x.json", `${"[".repeat(9000)}${"]".repeat(9000)}`, 4096)).toEqual(CLEAN);
    expect(scanned("x.tsv", `path\n${"value\t".repeat(9000)}`, 4096)).toEqual(CLEAN);
  });
});

describe("runnerFactCheck", () => {
  test("gives a small file to the contract and reads a larger one as it streams (MUTATION: move the bound)", () => {
    const fits = runnerFactCheck("x.json", RUNNER_FACT_WHOLE_MAX_BYTES);
    const larger = runnerFactCheck("x.json", RUNNER_FACT_WHOLE_MAX_BYTES + 1);
    expect(fits).not.toBeInstanceOf(RunnerFactScan);
    expect(larger).toBeInstanceOf(RunnerFactScan);
    for (const check of [fits, larger]) {
      for (const piece of pieces(seededRandom(2), encode('{"a":[{"threads":1}]}'))) {
        check.push(piece);
      }
      expect(check.finish()).toEqual(fact(1));
    }
  });

  test("a small file that grows past the bound is unreadable (MUTATION: check the part that fits)", () => {
    const check = runnerFactCheck("x.json", 2);
    check.push(encode("{}"));
    check.push(new Uint8Array(RUNNER_FACT_WHOLE_MAX_BYTES).fill(0x20));
    expect(check.finish()).toEqual(unreadable(RUNNER_FACT_OVER_LIMIT));
  });

  test("a check answers once and takes nothing after (MUTATION: drop the guard)", () => {
    for (const size of [2, RUNNER_FACT_WHOLE_MAX_BYTES + 1]) {
      const check = runnerFactCheck("x.json", size);
      check.push(encode("{}"));
      expect(check.finish()).toEqual(CLEAN);
      expect(() => check.push(encode(" "))).toThrow("finished");
      expect(() => check.finish()).toThrow("finished");
    }
  });
});
