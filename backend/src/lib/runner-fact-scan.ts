/**
 * The runner-fact check of a public text file as it streams (ADR 0175 decision 4): the verdict of the contract's
 * `runnerFactProblems` (`shared/contract/derivative-public-view.ts`), without holding the file.
 * The contract parses the whole file, which costs about eight times its size in memory; one Worker isolate has
 * 128 MB, and a large dataset's `decisions.json` passes 13 MB.
 *
 * THE CONTRACT IS THE DEFINITION. This module holds no list and no rule of its own: the names come from the
 * contract's exports, a file of at most `RUNNER_FACT_WHOLE_MAX_BYTES` is given to `runnerFactProblems` itself, and
 * so is a table's header line whatever the table's size. What is written here is a strict JSON reader that must
 * agree with it on every input: `backend/test/runner-fact-scan.test.ts` compares the two on the fixtures and on
 * seeded generated documents.
 *
 * IT FAILS CLOSED. The only way to a verdict is `finish()`, once, after the last byte; whatever is not a whole,
 * strict JSON document (or a UTF-8 table) is `unreadable`, never `clean`. A caller must still compare the size and
 * the digest of the bytes it pushed: a document can be cut where the part left is a whole one.
 *
 * WHAT IT HOLDS. The member names of the objects that are open, because a repeated name is `unreadable`; never a
 * value, and nothing for an open array. Those names are bounded by `RUNNER_FACT_HELD_MAX_BYTES`: a file that needs
 * more is `unreadable` with the reason `over the limit`, the one answer the contract would not give (it would
 * answer after it had parsed the file, in more memory than an isolate has).
 */

import {
  RUNNER_FACT_KEYS,
  RUNNER_FACT_PARENTED,
  runnerFactProblems,
} from "../../../shared/contract/derivative-public-view.js";

/** What a file's check says: no runner fact, how many (`runnerFactProblems`' members or columns), or unreadable. */
export type RunnerFactVerdict =
  | { kind: "clean" }
  | { kind: "fact"; count: number }
  | { kind: "unreadable"; reason: string };

/** A file being checked: its bytes in order, in pieces of any size, then its verdict, once. */
export interface RunnerFactCheck {
  push(bytes: Uint8Array): void;
  finish(): RunnerFactVerdict;
}

/**
 * The largest file given whole to the contract's own check. A parsed document can take many times its bytes
 * (empty arrays do), and a caller may check a few small files at once, so it is kept near the size of a real
 * recording's record (36 KB).
 */
export const RUNNER_FACT_WHOLE_MAX_BYTES = 64 * 1024;

/**
 * The most memory, as `NAME_COST` and `OBJECT_COST` count it, that the names of the open objects may take in ONE
 * reader: a caller that runs several at once holds as many times this.
 * The files that need most are the ones keyed by recording (`desc-{label}_inputstores.json`). By the paths of the
 * datasets sized on 2026-12-15, the largest that one job can hold (3,522 recordings) needs 0.7 MiB, a sixth of this,
 * and one of 13,422 recordings would need 2.5 MiB. If a job may ever write more outputs, measure this again.
 */
export const RUNNER_FACT_HELD_MAX_BYTES = 4 * 1024 * 1024;

/** What one held name costs beside its bytes (a string and its place in a set), and one open object. */
const NAME_COST = 64;
const OBJECT_COST = 256;

/** The reason of a file whose open names pass the limit. */
export const RUNNER_FACT_OVER_LIMIT = "over the limit";

/** The verdict of the contract's own check of a whole file. */
export function wholeRunnerFactVerdict(path: string, bytes: Uint8Array): RunnerFactVerdict {
  const problems = runnerFactProblems(path, bytes);
  if (problems.length === 0) return { kind: "clean" };
  for (const problem of problems) {
    if (problem.kind === "unreadable") return { kind: "unreadable", reason: problem.reason };
  }
  return { kind: "fact", count: problems.length };
}

/** The check of the file at `path`, which should hold `size` bytes: whole when it is small, else as it streams. */
export function runnerFactCheck(path: string, size: number): RunnerFactCheck {
  return size <= RUNNER_FACT_WHOLE_MAX_BYTES ? new WholeCheck(path) : new RunnerFactScan(path);
}

/** A small file, collected and given to the contract's check. */
class WholeCheck implements RunnerFactCheck {
  private readonly bytes = new ByteBuffer(RUNNER_FACT_WHOLE_MAX_BYTES);
  private over = false;
  private finished = false;

  constructor(private readonly path: string) {}

  push(bytes: Uint8Array): void {
    if (this.finished) throw new Error("the check has finished");
    if (!this.over && !this.bytes.append(bytes, 0, bytes.length)) this.over = true;
  }

  finish(): RunnerFactVerdict {
    if (this.finished) throw new Error("the check has finished");
    this.finished = true;
    if (this.over) return { kind: "unreadable", reason: RUNNER_FACT_OVER_LIMIT };
    return wholeRunnerFactVerdict(this.path, this.bytes.view());
  }
}

/** Bytes collected in order, up to `max`. */
class ByteBuffer {
  private bytes = new Uint8Array(256);
  length = 0;

  constructor(private readonly max: number) {}

  /** Append `from[start, end)`; false, and nothing appended, when that would pass `max`. */
  append(from: Uint8Array, start: number, end: number): boolean {
    const length = this.length + (end - start);
    if (length > this.max) return false;
    if (length > this.bytes.length) {
      const larger = new Uint8Array(Math.min(this.max, Math.max(length, this.bytes.length * 2)));
      larger.set(this.view());
      this.bytes = larger;
    }
    this.bytes.set(from.subarray(start, end), this.length);
    this.length = length;
    return true;
  }

  view(): Uint8Array {
    return this.bytes.subarray(0, this.length);
  }

  clear(): void {
    this.length = 0;
  }
}

/**
 * A strict UTF-8 validator over a stream (RFC 3629: no overlong form, no surrogate, nothing past U+10FFFF), as a
 * fatal `TextDecoder` decides it.
 */
class Utf8Check {
  private bad = false;
  /** The continuation bytes the open character still needs, and the range its next byte must be in. */
  private need = 0;
  private low = 0x80;
  private high = 0xbf;

  push(bytes: Uint8Array): void {
    if (this.bad) return;
    for (let i = 0; i < bytes.length; i++) {
      const c = bytes[i] as number;
      if (this.need > 0) {
        if (c < this.low || c > this.high) {
          this.bad = true;
          return;
        }
        this.need--;
        this.low = 0x80;
        this.high = 0xbf;
      } else if (c >= 0x80) {
        if (c >= 0xc2 && c <= 0xdf) this.need = 1;
        else if (c >= 0xe0 && c <= 0xef) {
          this.need = 2;
          if (c === 0xe0) this.low = 0xa0;
          else if (c === 0xed) this.high = 0x9f;
        } else if (c >= 0xf0 && c <= 0xf4) {
          this.need = 3;
          if (c === 0xf0) this.low = 0x90;
          else if (c === 0xf4) this.high = 0x8f;
        } else {
          this.bad = true;
          return;
        }
      }
    }
  }

  /** Whether what was pushed so far can still be the start of UTF-8 text. */
  get possible(): boolean {
    return !this.bad;
  }

  /** Whether what was pushed is whole UTF-8 text. */
  get whole(): boolean {
    return !this.bad && this.need === 0;
  }
}

/** An object that is open, and the arrays open inside it (`arrays`, a count: an array holds nothing). */
interface OpenObject {
  readonly names: Set<string>;
  /** The member whose value is being read. */
  name: string;
  /** The member whose value this object is, or null for the root's and an array's object. */
  readonly parent: string | null;
  arrays: number;
  /** What its names cost of `RUNNER_FACT_HELD_MAX_BYTES`. */
  cost: number;
}

/** What the JSON reader expects next. */
type Expect =
  | "value"
  | "value or ]"
  | "name"
  | "name or }"
  | "colon"
  | "comma or end"
  | "end of file"
  // inside a string: its bytes, the byte after a backslash, the four digits of a \u
  | "text"
  | "escape"
  | "hex"
  // inside `true`, `false` or `null`
  | "word"
  // inside a number, named by what was read last (`zero`: a leading 0, `sign`: the exponent's)
  | "minus"
  | "zero"
  | "integer"
  | "point"
  | "fraction"
  | "e"
  | "sign"
  | "exponent";

const FACT_NAMES: ReadonlySet<string> = new Set(RUNNER_FACT_KEYS);
const WORDS: Readonly<Record<number, Uint8Array>> = Object.fromEntries(
  ["true", "false", "null"].map((word) => [word.charCodeAt(0), new TextEncoder().encode(word)]),
);
/** The bytes that may follow a backslash, beside `u`: `"`, `\`, `/`, `b`, `f`, `n`, `r`, `t`. */
const ESCAPES: ReadonlySet<number> = new Set(
  Array.from('"\\/bfnrt', (character) => character.charCodeAt(0)),
);

const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
const isHexDigit = (c: number): boolean =>
  isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);

/** The check of a file of any size, holding only the names of the objects that are open. Exported for its tests. */
export class RunnerFactScan implements RunnerFactCheck {
  private readonly format: "json" | "tsv" | "other";
  private readonly utf8 = new Utf8Check();
  private finished = false;
  /** The first reason that is not the encoding's: the contract names the encoding before any other. */
  private refused: "not JSON" | typeof RUNNER_FACT_OVER_LIMIT | null = null;
  private repeated = false;
  private count = 0;
  private held = 0;

  // The JSON reader's place. `arrays` counts the arrays open outside every object.
  private expect: Expect = "value";
  private readonly open: OpenObject[] = [];
  private arrays = 0;
  /** The string being read is a member's name; the name's bytes so far, and whether it holds an escape. */
  private inName = false;
  private readonly name: ByteBuffer;
  /** Where in the piece being read the part of the name not yet kept starts; -1 before the name's first byte. */
  private nameFrom = -1;
  private escaped = false;
  private hexLeft = 0;
  private word: Uint8Array = new Uint8Array(0);
  private wordAt = 0;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  /** A table's header line, and whether its end has come. */
  private readonly header: ByteBuffer;
  private headerEnded = false;

  constructor(
    private readonly path: string,
    private readonly heldMax: number = RUNNER_FACT_HELD_MAX_BYTES,
  ) {
    this.format = path.endsWith(".json") ? "json" : path.endsWith(".tsv") ? "tsv" : "other";
    this.name = new ByteBuffer(heldMax);
    this.header = new ByteBuffer(heldMax);
  }

  push(bytes: Uint8Array): void {
    if (this.finished) throw new Error("the check has finished");
    if (this.format === "other") return;
    // The encoding first, over the whole piece: the reader below may then take every name for UTF-8.
    this.utf8.push(bytes);
    if (!this.utf8.possible || this.refused !== null) return;
    if (this.format === "json") this.readJson(bytes);
    else if (!this.headerEnded) this.readHeader(bytes);
  }

  finish(): RunnerFactVerdict {
    if (this.finished) throw new Error("the check has finished");
    this.finished = true;
    if (this.format === "other") return { kind: "clean" };
    if (!this.utf8.whole) return { kind: "unreadable", reason: "not UTF-8" };
    if (this.refused !== null) return { kind: "unreadable", reason: this.refused };
    if (this.format === "tsv") return wholeRunnerFactVerdict(this.path, this.header.view());
    if (!this.documentEnded()) return { kind: "unreadable", reason: "not JSON" };
    if (this.repeated) return { kind: "unreadable", reason: "duplicate key" };
    return this.count === 0 ? { kind: "clean" } : { kind: "fact", count: this.count };
  }

  /** Keep a table's bytes up to its first line end: the contract reads its header only. */
  private readHeader(bytes: Uint8Array): void {
    const end = bytes.indexOf(0x0a);
    if (end >= 0) this.headerEnded = true;
    if (!this.header.append(bytes, 0, end >= 0 ? end : bytes.length)) {
      this.refused = RUNNER_FACT_OVER_LIMIT;
    }
  }

  /** Whether the document is whole: its one value ended, or it is a number that may end here. */
  private documentEnded(): boolean {
    if (this.open.length > 0 || this.arrays > 0) return false;
    return this.expect === "end of file" || this.numberMayEnd();
  }

  private numberMayEnd(): boolean {
    return (
      this.expect === "zero" ||
      this.expect === "integer" ||
      this.expect === "fraction" ||
      this.expect === "exponent"
    );
  }

  private readJson(bytes: Uint8Array): void {
    let i = 0;
    while (i < bytes.length) {
      if (this.expect === "text") {
        i = this.readText(bytes, i);
      } else {
        const c = bytes[i] as number;
        // A number ends at the first byte that is not its own, which is then read as what follows a value.
        if (this.numberMayEnd() && !this.inNumber(c)) this.valueEnded();
        if (!this.step(c)) this.refused ??= "not JSON";
        i++;
      }
      if (this.refused !== null) return;
    }
    if (this.inName) {
      if (this.nameFrom >= 0) this.keepName(bytes, this.nameFrom, bytes.length);
      this.nameFrom = 0;
    }
  }

  /** Read a string's bytes from `start` to its end, a backslash or the end of the piece; the next place to read. */
  private readText(bytes: Uint8Array, start: number): number {
    if (this.inName && this.nameFrom < 0) this.nameFrom = start;
    let i = start;
    let c = 0;
    for (; i < bytes.length; i++) {
      c = bytes[i] as number;
      if (c === 0x22 || c === 0x5c || c < 0x20) break;
    }
    if (i === bytes.length) return i;
    if (c === 0x5c) {
      this.expect = "escape";
      this.escaped = true;
    } else if (c === 0x22) {
      if (!this.inName) this.valueEnded();
      else if (this.keepName(bytes, this.nameFrom, i)) this.nameEnded();
    } else this.refused = "not JSON"; // a control character
    return i + 1;
  }

  /**
   * Keep a part of the name being read; false, and the file refused, when the held names pass the limit. Once for
   * each name and piece, whatever the name holds: a copy for each escape would cost many times the contract's CPU.
   */
  private keepName(bytes: Uint8Array, start: number, end: number): boolean {
    if (
      this.held + this.name.length + (end - start) > this.heldMax ||
      !this.name.append(bytes, start, end)
    ) {
      this.refused = RUNNER_FACT_OVER_LIMIT;
      return false;
    }
    return true;
  }

  /** Read one byte outside a string's plain text; false when no JSON document has it there. */
  private step(c: number): boolean {
    switch (this.expect) {
      case "escape":
        if (c === 0x75) {
          this.hexLeft = 4;
          this.expect = "hex";
          return true;
        }
        this.expect = "text";
        return ESCAPES.has(c);
      case "hex":
        if (--this.hexLeft === 0) this.expect = "text";
        return isHexDigit(c);
      case "word":
        if (c !== this.word[this.wordAt]) return false;
        if (++this.wordAt === this.word.length) this.valueEnded();
        return true;
      case "minus":
      case "zero":
      case "integer":
      case "point":
      case "fraction":
      case "e":
      case "sign":
      case "exponent":
        return this.stepNumber(c);
    }
    if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) return true;
    switch (this.expect) {
      case "value or ]":
        return c === 0x5d ? this.closeArray() : this.startValue(c);
      case "value":
        return this.startValue(c);
      case "name or }":
        return c === 0x7d ? this.closeObject() : this.startName(c);
      case "name":
        return this.startName(c);
      case "colon":
        this.expect = "value";
        return c === 0x3a;
      case "comma or end":
        if (c === 0x2c) {
          this.expect = this.inArray() ? "value" : "name";
          return true;
        }
        return c === 0x5d ? this.closeArray() : c === 0x7d && this.closeObject();
      default:
        return false; // after the document, only white space
    }
  }

  /** Whether `c` continues a number that could also end: a digit after a leading 0 does not. */
  private inNumber(c: number): boolean {
    if (isDigit(c)) return this.expect !== "zero";
    if (c === 0x65 || c === 0x45) return this.expect !== "exponent";
    return c === 0x2e && (this.expect === "zero" || this.expect === "integer");
  }

  private stepNumber(c: number): boolean {
    const digit = isDigit(c);
    switch (this.expect) {
      case "minus":
        this.expect = c === 0x30 ? "zero" : "integer";
        return digit;
      case "point":
        this.expect = "fraction";
        return digit;
      case "e":
        this.expect = digit ? "exponent" : "sign";
        return digit || c === 0x2b || c === 0x2d;
      case "sign":
        this.expect = "exponent";
        return digit;
      default:
        // `inNumber` let this byte through: a digit, a point or an `e`.
        if (c === 0x2e) this.expect = "point";
        else if (!digit) this.expect = "e";
        return true;
    }
  }

  private top(): OpenObject | undefined {
    return this.open[this.open.length - 1];
  }

  /** Whether the innermost open container is an array. */
  private inArray(): boolean {
    return (this.top()?.arrays ?? this.arrays) > 0;
  }

  private startValue(c: number): boolean {
    if (c === 0x22) {
      this.expect = "text";
    } else if (c === 0x7b) {
      this.openObject();
    } else if (c === 0x5b) {
      const top = this.top();
      if (top === undefined) this.arrays++;
      else top.arrays++;
      this.expect = "value or ]";
    } else if (c === 0x2d) {
      this.expect = "minus";
    } else if (isDigit(c)) {
      this.expect = c === 0x30 ? "zero" : "integer";
    } else {
      const word = WORDS[c];
      if (word === undefined) return false;
      this.word = word;
      this.wordAt = 1;
      this.expect = "word";
    }
    return true;
  }

  private openObject(): void {
    const top = this.top();
    // An object in an array is no member's value, as the contract has it.
    const parent = top === undefined || top.arrays > 0 ? null : top.name;
    this.open.push({ names: new Set(), name: "", parent, arrays: 0, cost: OBJECT_COST });
    this.expect = "name or }";
    this.hold(OBJECT_COST);
  }

  /** Count what a name or an open object costs, and refuse the file when all of them pass the limit. */
  private hold(cost: number): void {
    this.held += cost;
    if (this.held > this.heldMax) this.refused = RUNNER_FACT_OVER_LIMIT;
  }

  private closeObject(): boolean {
    const top = this.top();
    if (top === undefined || top.arrays > 0) return false;
    this.open.pop();
    this.held -= top.cost;
    this.valueEnded();
    return true;
  }

  private closeArray(): boolean {
    if (!this.inArray()) return false;
    const top = this.top();
    if (top === undefined) this.arrays--;
    else top.arrays--;
    this.valueEnded();
    return true;
  }

  private valueEnded(): void {
    const outside = this.open.length === 0 && this.arrays === 0;
    this.expect = outside ? "end of file" : "comma or end";
  }

  private startName(c: number): boolean {
    if (c !== 0x22) return false;
    this.inName = true;
    this.escaped = false;
    this.name.clear();
    this.nameFrom = -1;
    this.expect = "text";
    return true;
  }

  private nameEnded(): void {
    const text = this.decoder.decode(this.name.view());
    const name = this.escaped ? (JSON.parse(`"${text}"`) as string) : text;
    const object = this.top() as OpenObject;
    this.inName = false;
    this.expect = "colon";
    object.name = name;
    if (object.names.has(name)) {
      // The file is unreadable now; reading on tells a repeated name from a document that is not JSON at all.
      this.repeated = true;
      return;
    }
    object.names.add(name);
    const cost = NAME_COST + 2 * name.length;
    object.cost += cost;
    this.hold(cost);
    if (
      FACT_NAMES.has(name) ||
      RUNNER_FACT_PARENTED.some((p) => p.parent === object.parent && p.member === name)
    ) {
      this.count++;
    }
  }
}
