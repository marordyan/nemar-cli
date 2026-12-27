/**
 * Seeded product files for the comparison of the streamed runner-fact reader with the contract's check
 * (`runner-fact-scan.test.ts`): JSON documents and tables, written byte by byte as no serializer would write them
 * (escaped names, repeated names, white space anywhere), about half of them then damaged, and cut into random pieces.
 * The same seed gives the same files, so a difference is reproduced from the seed it prints.
 */

import { RUNNER_FACT_KEYS } from "../../../shared/contract/derivative-public-view.js";

/** A seeded source of numbers in [0, 1) (mulberry32). */
export type Random = () => number;

export function seededRandom(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const below = (random: Random, n: number): number => Math.floor(random() * n);
const pick = <T>(random: Random, from: readonly T[]): T => from[below(random, from.length)] as T;

const BOM = "\uFEFF";

/** Names that are no fact, some of them one step from one. */
const PLAIN_NAMES = [
  ...[
    "a",
    "b",
    "c",
    "name",
    "k",
    "",
    "__proto__",
    "constructor",
    "toString",
    "0",
    "1",
    "a/b",
    "c~d",
  ],
  ...["Threads", "threads ", "thread", "threadsx", "parallel_widths", `${BOM}threads`, "threads\0"],
  ...["é", "e\u0301", "𝄞", "\ud834", "\udd1e", "\u2028", 'q"q', "back\\slash", "tab\t", "\u007f"],
];

/** Strings that hold a fact's name where it is no member, or that a reader may misread. */
const STRINGS = [
  ...["", "s", "threads", '"threads":1', "{", "}", "[", "]", ",", ":", "\\", '\\"', "\u2028", BOM],
  ...["é", "𝄞", "\ud834", "\n\t\r\b\f", "/", "x".repeat(40)],
];

const NUMBERS = [
  ...["0", "-0", "1", "10", "-12", "0.5", "-0.05", "1.50", "1e5", "1E5", "1e+5", "1e-05", "0e0"],
  ...["12.5e10", "1e999", "123456789012345678901234567890"],
];

const BAD_NUMBERS = ["01", "-", "-01", "1.", ".5", "+1", "1e", "1e+", "1.e5", "0x1", "1_0", "--1"];
const BAD_VALUES = ["NaN", "Infinity", "undefined", "True", "nul", "truee", "'s'", "a", "{a:1}"];
const BAD_STRINGS = ['"\\x"', '"\\u12G4"', '"\\u12"', '"\\', '"a\nb"', '"\u0001"', '"open'];

const SPACES = ["", "", "", "", " ", "\n", "\t", "\r\n", "  "];
const BAD_SPACES = ["\u00a0", "\u000b", "\f", BOM, "/**/", "//\n", "\u2028", "\0"];

/** Byte sequences that are not UTF-8, and the edges of those that are. */
const BYTES: readonly (readonly number[])[] = [
  ...[[0xff], [0x80], [0xc3], [0xc0, 0x80], [0xc1, 0xbf], [0xe0, 0x80, 0x80], [0xe0, 0x9f, 0xbf]],
  ...[
    [0xed, 0xa0, 0x80],
    [0xed, 0xbf, 0xbf],
    [0xe2, 0x82],
    [0xf0, 0x80, 0x80, 0x80],
  ],
  ...[
    [0xf0, 0x8f, 0xbf, 0xbf],
    [0xf4, 0x90, 0x80, 0x80],
    [0xf5, 0x80, 0x80, 0x80],
    [0xf0, 0x9d],
  ],
  ...[
    [0xc2, 0x80],
    [0xdf, 0xbf],
    [0xe0, 0xa0, 0x80],
    [0xed, 0x9f, 0xbf],
    [0xee, 0x80, 0x80],
  ],
  ...[
    [0xf0, 0x90, 0x80, 0x80],
    [0xf4, 0x8f, 0xbf, 0xbf],
    [0xef, 0xbf, 0xbf],
  ],
];

const TOKENS = [
  ...['"', ",", ":", "{", "}", "[", "]", "\\", "0", "-", ".", "e", "t", "null", "\\u0074", "\n"],
  ...['"a":1,', '"threads":1,', '{"threads":1}', '"parallel":{"width":1},', "\u0001", "1", " "],
];

/** A string's JSON text: each character as itself, escaped, or by its `\u` form; one in five wholly in `\u` forms. */
function quoted(random: Random, value: string): string {
  const escapes = pick(random, [0, 0, 0, 0.3, 1]);
  const loose = escapes > 0;
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    const character = value[i] as string;
    const pair = /^[\ud800-\udbff][\udc00-\udfff]/.test(value.slice(i, i + 2));
    if (pair && random() >= escapes) {
      out += value.slice(i, i + 2);
      i++;
    } else if ((unit >= 0xd800 && unit <= 0xdfff) || random() < escapes) {
      const hex = unit.toString(16).padStart(4, "0");
      out += `\\u${random() < 0.5 ? hex : hex.toUpperCase()}`;
    } else if (character === "/" && loose) out += "\\/";
    else out += JSON.stringify(character).slice(1, -1);
  }
  return `${out}"`;
}

/**
 * Writes one JSON document; `facts` lets it name runner facts, `faults` is the chance of a malformed part, and
 * `repeats` that of a repeated name being written.
 */
class JsonWriter {
  constructor(
    private readonly random: Random,
    private readonly facts: boolean,
    private readonly faults: number,
    private readonly repeats = 0.15,
  ) {}

  document(): string {
    return `${this.space()}${this.value(0, false)}${this.space()}`;
  }

  private space(): string {
    return pick(this.random, this.random() < this.faults / 4 ? BAD_SPACES : SPACES);
  }

  private name(): string {
    const at = this.random();
    if (at < 0.12) return "parallel";
    // A width is a fact only under `parallel`, so a document without facts may name it elsewhere only.
    if (at < 0.24 && this.facts) return "width";
    if (at < 0.32 && this.facts) return pick(this.random, RUNNER_FACT_KEYS);
    if (at < 0.5) return `n${below(this.random, 1000)}`;
    return pick(this.random, PLAIN_NAMES);
  }

  private scalar(): string {
    const { random } = this;
    if (random() < this.faults) {
      return pick(random, pick(random, [BAD_NUMBERS, BAD_VALUES, BAD_STRINGS]));
    }
    const at = random();
    if (at < 0.4) return pick(random, NUMBERS);
    if (at < 0.6) return pick(random, ["true", "false", "null"]);
    return quoted(random, pick(random, STRINGS));
  }

  private value(depth: number, nested: boolean): string {
    const { random } = this;
    const at = random();
    if (depth > 6 || (at < 0.35 && (depth > 0 || random() < 0.2))) return this.scalar();
    if (at < 0.4 && !nested) {
      const levels = below(random, 60);
      return `${"[".repeat(levels)}${this.value(depth + 1, true)}${"]".repeat(levels)}`;
    }
    const parts: string[] = [];
    const length = below(random, depth < 2 ? 8 : 5);
    const array = at < 0.6;
    const names = new Set<string>();
    for (let i = 0; i < length; i++) {
      const value = `${this.space()}${this.value(depth + 1, nested)}${this.space()}`;
      if (array) {
        parts.push(value);
        continue;
      }
      const name = this.name();
      // Most repeats are left out, or no larger document would be without one.
      if (names.has(name) && random() >= this.repeats) continue;
      names.add(name);
      parts.push(`${this.space()}${quoted(random, name)}${this.space()}:${value}`);
    }
    const comma = random() < this.faults / 2 ? pick(random, [",,", "", ";", ":"]) : ",";
    const last = random() < this.faults / 2 ? "," : "";
    const inside = parts.length === 0 ? this.space() : parts.join(comma);
    return array ? `[${inside}${last}]` : `{${inside}${last}}`;
  }
}

function table(random: Random): string {
  const columns = ["path", "device", "threads", "", " a", '"', '"path"', 'a"b', "é", BOM, "\r"];
  const header = Array.from({ length: below(random, 6) }, () =>
    pick(random, random() < 0.9 ? columns.slice(0, 5) : columns),
  ).join("\t");
  const start = random() < 0.2 ? BOM.repeat(1 + below(random, 2)) : "";
  const end = pick(random, ["\n", "\n", "\r\n", "", "\r", "\n\n"]);
  return `${start}${header}${end}a\t"b"\tthreads\n`.slice(0, random() < 0.1 ? -4 : undefined);
}

/** Damage a file in one to three places: a part cut, repeated or put in, or its end lost. */
function damaged(random: Random, bytes: Uint8Array): Uint8Array {
  let out = Array.from(bytes);
  for (let times = 1 + below(random, 3); times > 0; times--) {
    const at = below(random, out.length + 1);
    const how = random();
    if (how < 0.25) out.splice(at, 1);
    else if (how < 0.5) out.splice(at, 0, ...new TextEncoder().encode(pick(random, TOKENS)));
    else if (how < 0.6) out.splice(at, 0, ...out.slice(at, at + 1 + below(random, 12)));
    else if (how < 0.75) out.splice(at, 0, ...pick(random, BYTES));
    else if (how < 0.85 && out.length > 0) out[below(random, out.length)] = below(random, 256);
    else out = out.slice(0, at);
  }
  return Uint8Array.from(out);
}

/** One generated product file. */
export function generatedFile(random: Random): { path: string; bytes: Uint8Array } {
  const json = random() < 0.95;
  const text = json
    ? new JsonWriter(random, random() < 0.7, random() < 0.2 ? 0.03 : 0).document()
    : table(random);
  const bytes = new TextEncoder().encode(text);
  return {
    path: json ? "x.json" : "x.tsv",
    bytes: random() < 0.4 ? damaged(random, bytes) : bytes,
  };
}

/**
 * One generated product file of about `size` bytes, as a real large one is: an array of many documents that are clean,
 * in half of the files with one more, somewhere, that may hold a fact, a repeated name or a fault; and one file in five
 * damaged.
 */
export function generatedLargeFile(
  random: Random,
  size: number,
): { path: string; bytes: Uint8Array } {
  const clean = new JsonWriter(random, false, 0, 0);
  const items: string[] = [];
  for (let length = 0; length < size; ) {
    const item = clean.document();
    items.push(item);
    length += item.length + 1;
  }
  if (random() < 0.5) {
    const odd = new JsonWriter(random, true, random() < 0.3 ? 0.05 : 0, random() < 0.3 ? 0.5 : 0);
    items[below(random, items.length)] = odd.document();
  }
  const bytes = new TextEncoder().encode(`[${items.join()}]`);
  return { path: "x.json", bytes: random() < 0.2 ? damaged(random, bytes) : bytes };
}

/** The file cut into pieces, mostly a few bytes long unless `longest` says, some of them empty. */
export function pieces(random: Random, bytes: Uint8Array, longest?: number): Uint8Array[] {
  const most = longest ?? pick(random, [1, 2, 9, 9, 64, 4096]);
  const out: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; ) {
    const length = random() < 0.05 ? 0 : 1 + below(random, most);
    out.push(bytes.slice(at, at + length));
    at += length;
  }
  return out;
}
