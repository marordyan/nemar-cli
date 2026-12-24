/**
 * The importer's identifier scrub on FIF recordings (ADR 0159, extending ADR 0089), driven through
 * `prepareImportedTreeForCopy`, the call `prepareImport` makes for its step 5b.
 *
 * As in `test/import-scrub.test.ts`, nothing stands in for business logic: the trees are real
 * git-annex repositories built the way an OpenNeuro clone arrives (annexed content dropped, each key
 * carrying upstream's public S3 URL), the upstream bucket is a local HTTP server serving the bytes
 * by path with ranged reads, `nemar-s3` is a real `type=directory` special remote, and the screen
 * that judges the result is the local dataset screen (`screenLocalDataset`).
 *
 * The FIF files are R1's split fixture and its MNE-anonymized copy (`test/fixtures/fif/README.md`);
 * every value in them is made up, and none may reach what the scrub writes or returns.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { isDeterministicScrubRefusal } from "../backend/src/services/import-failure-cause";
import { isDead, locationLogs } from "../scripts/scrub/git/git-lib";
import { readLedger } from "../scripts/scrub/ledger";
import { bufferSource } from "../shared/identifier-readers";
import { PROVENANCE_PATH, uncheckedFifNote } from "../shared/privacy-correction-text";
import { FIF_READER, readFif } from "../shared/readers/fif";
import { applyPatchRanges, planFifPatch } from "../shared/scrub/fif-patch";
import { screenLocalDataset } from "../src/lib/dataset-screen";
import { runCommand } from "../src/lib/git-annex/run-command";
import { getAnnexWhereisAll, listAnnexedKeys } from "../src/lib/git-annex/transfer";
import { annexCopyUpload } from "../src/lib/import-normalize";
import { buildManifestItems } from "../src/lib/import-openneuro";
import {
  ImportScrubRefused,
  type UpstreamReader,
  httpUpstreamReader,
  prepareImportedTreeForCopy,
  scrubImportedTree,
} from "../src/lib/import-scrub";
import { Repo, cleanScratch } from "./helpers/dataset-screen-fixture";

afterAll(cleanScratch);

const NEMAR_ID = "on999998";
const BUCKET_PATH = "openneuro.org/ds999998";
const FIXTURES = join(import.meta.dir, "fixtures", "fif");
const load = (name: string) => new Uint8Array(readFileSync(join(FIXTURES, name)));
/** The made-up values in the fixtures; none may appear in what the scrub writes or returns. */
const SECRETS = ["Quillfeather", "Marlowee", "Marlow"];

const ANNEXED = "sub-A0523/meg/sub-A0523_task-edited_split-01_meg.fif";
const HELD = "sub-A0523/meg/sub-A0523_task-held_meg.fif";
const CLEAN = "sub-A0523/meg/sub-A0523_task-anon_meg.fif";

const ATTRIBUTES = `* annex.backend=SHA256E
**/.git* annex.largefiles=nothing
*.json text eol=lf annex.largefiles=nothing
*.tsv text eol=lf annex.largefiles=nothing
*.fif annex.largefiles=largerthan=2kb
*.fif.gz annex.largefiles=largerthan=2kb
${HELD} annex.largefiles=nothing
`;

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const text = (s: string) => new TextEncoder().encode(s);

// ---------------------------------------------------------------------------------------
// The upstream bucket: fixture bytes by path, with ranged reads.
// ---------------------------------------------------------------------------------------

const served = new Map<string, Uint8Array>();
/** Paths whose ranged reads the server answers with the whole object (200), as some hosts do. */
const ignoresRange = new Set<string>();
/** Paths the server holds every ranged read of for this long before it answers (a hung host). */
const stalls = new Map<string, number>();
/** Paths whose FIRST request only is held this long: one read of a key times out, the next not. */
const stallsOnce = new Map<string, number>();
let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
const shortRanges = new Set<string>();

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname.slice(1));
      const bytes = served.get(path);
      if (!bytes) return new Response("NoSuchKey", { status: 404 });
      if (ignoresRange.has(path)) return new Response(bytes, { status: 200 });
      const once = stallsOnce.get(path);
      stallsOnce.delete(path);
      const stall = stalls.get(path) ?? once;
      if (stall !== undefined) await new Promise((r) => setTimeout(r, stall));
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get("range") ?? "");
      if (m) {
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), bytes.length - 1);
        return new Response(bytes.slice(start, shortRanges.has(path) ? end : end + 1), {
          status: 206,
          headers: { "Content-Range": `bytes ${start}-${end}/${bytes.length}` },
        });
      }
      return new Response(bytes, { status: 200 });
    },
  });
  baseUrl = `http://localhost:${server.port}`;
});

afterAll(() => server.stop(true));

const scratch: string[] = [];
afterEach(() => {
  served.clear();
  ignoresRange.clear();
  stalls.clear();
  stallsOnce.clear();
  shortRanges.clear();
  while (scratch.length > 0) {
    const dir = scratch.pop();
    if (!dir || !existsSync(dir)) continue;
    const writable = (d: string) => {
      for (const name of readdirSync(d)) {
        const full = join(d, name);
        try {
          const st = statSync(full);
          chmodSync(full, st.isDirectory() ? 0o755 : 0o644);
          if (st.isDirectory()) writable(full);
        } catch {}
      }
    };
    writable(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

async function run(args: string[], cwd: string): Promise<string> {
  const { stdout, stderr, exitCode } = await runCommand(args, { cwd });
  if (exitCode !== 0) throw new Error(`${args.join(" ")} failed: ${stderr.trim() || exitCode}`);
  return stdout;
}

async function identity(dir: string, description: string): Promise<void> {
  await run(["git", "config", "user.email", "test@nemar.test"], dir);
  await run(["git", "config", "user.name", "NEMAR Test"], dir);
  await run(["git", "annex", "init", "--quiet", description], dir);
}

/** Upstream as a fresh OpenNeuro clone sees it: annexed content dropped, each key at its S3 URL. */
async function buildUpstream(files: Array<{ path: string; bytes: Uint8Array }>): Promise<string> {
  const dir = scratchDir("nemar-fif-upstream-");
  await run(["git", "init", "-q", "--initial-branch", "main", "."], dir);
  await identity(dir, "upstream");
  writeFileSync(join(dir, ".gitattributes"), ATTRIBUTES);
  for (const f of files) {
    mkdirSync(dirname(join(dir, f.path)), { recursive: true });
    writeFileSync(join(dir, f.path), f.bytes);
    served.set(`${BUCKET_PATH}/${f.path}`, f.bytes);
  }
  await run(["git", "annex", "add", "--quiet", "."], dir);
  await run(["git", "commit", "-qm", "upstream snapshot"], dir);
  for (const [path, key] of await listAnnexedKeys(dir)) {
    await run(
      ["git", "annex", "registerurl", key, `https://s3.amazonaws.com/${BUCKET_PATH}/${path}`],
      dir,
    );
  }
  await run(["git", "annex", "drop", "--force", "--quiet", "."], dir);
  return dir;
}

async function cloneForImport(upstream: string): Promise<{ clone: string; store: string }> {
  const parent = scratchDir("nemar-fif-clone-");
  const clone = join(parent, NEMAR_ID);
  await run(["git", "clone", "-q", upstream, clone], parent);
  await identity(clone, "import clone");
  const store = scratchDir("nemar-fif-remote-");
  await run(
    [
      "git",
      "annex",
      "initremote",
      "nemar-s3",
      "type=directory",
      `directory=${store}`,
      "encryption=none",
    ],
    clone,
  );
  return { clone, store };
}

async function prepare(
  clone: string,
  fifReadTimeMs?: number,
  reimport = false,
  unannexedData: Array<{ path: string; size: number }> = [],
  options: { retryingFirstImport?: true; reader?: UpstreamReader } = {},
) {
  const { urlMap } = await getAnnexWhereisAll(clone);
  return prepareImportedTreeForCopy({
    datasetPath: clone,
    nemarId: NEMAR_ID,
    bucket: "nemar",
    remoteName: "nemar-s3",
    keyUrlMap: urlMap,
    upstreamItems: buildManifestItems(urlMap, NEMAR_ID).items,
    unannexedData,
    reimport,
    retryingFirstImport: options.retryingFirstImport,
    skipData: false,
    reader: options.reader ?? httpUpstreamReader({ baseUrl, retryDelayMs: 1 }),
    upload: annexCopyUpload({ credentials: "inherit" }),
    now: new Date("2026-12-03T12:00:00.000Z"),
    actor: "fixture-actor",
    ...(fifReadTimeMs === undefined ? {} : { fifReadTimeMs }),
  });
}

/** The bytes the directory remote holds for a key. */
function storedBytes(store: string, key: string): Uint8Array {
  const find = (dir: string): string | null => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        const hit = find(full);
        if (hit) return hit;
      } else if (name === key) {
        return full;
      }
    }
    return null;
  };
  const file = find(store);
  if (!file) throw new Error("key not at the remote");
  return new Uint8Array(readFileSync(file));
}

/** The first import combines the identifier scrub with its own date rule. */
async function scrubbed(bytes: Uint8Array, path: string): Promise<Uint8Array> {
  const plan = await planFifPatch(bufferSource(bytes), path, undefined, "scrub-and-dates");
  return applyPatchRanges(bytes, [...plan.ranges, ...(plan.dates?.ranges ?? [])]);
}

const keyOf = (bytes: Uint8Array) => `SHA256E-s${bytes.length}--${sha256(bytes)}.fif`;

describe("a first import of FIF recordings with identifiers", () => {
  test("patches a FIF with a name before the copy, replaces its key, and the screen is clean", async () => {
    const split = load("sub-A0523_task-edited_split-01_meg.fif");
    const held = load("sub-A0523_edited_meg.fif");
    const anon = load("sub-A0523_edited-anonymized_meg.fif");
    const upstream = await buildUpstream([
      {
        path: "dataset_description.json",
        bytes: text('{"Name": "fif", "BIDSVersion": "1.9.0"}\n'),
      },
      { path: ANNEXED, bytes: split },
      { path: HELD, bytes: held },
      { path: CLEAN, bytes: anon },
    ]);
    const { clone, store } = await cloneForImport(upstream);
    const oldKey = (await listAnnexedKeys(clone)).get(ANNEXED) as string;
    expect(oldKey).toBe(keyOf(split));
    expect((await listAnnexedKeys(clone)).has(HELD)).toBe(false);

    const result = await prepare(clone);
    const { counts } = result.scrub;
    expect(counts).toMatchObject({
      recordings: 3,
      fif_recordings: 3,
      headers_read: 3,
      headers_scrubbed: 2,
      git_held_recordings_scrubbed: 1,
      upstream_keys_replaced: 1,
      headers_dates_normalized: 2,
      git_held_recordings_dates_normalized: 1,
    });

    // The annexed recording's new key covers both changes.
    const want = await scrubbed(split, ANNEXED);
    const newKey = (await listAnnexedKeys(clone)).get(ANNEXED) as string;
    expect(newKey).toBe(keyOf(want));
    expect(sha256(storedBytes(store, newKey))).toBe(sha256(want));
    expect(result.scrub.replacedKeys.has(oldKey)).toBe(true);
    // The copy never sees the original: its key is not in the manifest, and it is dead.
    expect(result.manifest.items.some((it) => it.key === oldKey)).toBe(false);
    const [log] = await locationLogs(clone, [oldKey]);
    expect(isDead(log ?? "")).toBe(true);
    // The clean (MNE-anonymized) recording keeps its upstream key and is copied as before.
    const cleanKey = (await listAnnexedKeys(clone)).get(CLEAN) as string;
    expect(cleanKey).toBe(keyOf(anon));
    expect(result.manifest.items.some((it) => it.key === cleanKey)).toBe(true);
    // The git-held recording was patched where it lies; its original is in upstream's history,
    // so the publication is held for a person (ADR 0089's forward-fix hold).
    expect(result.privacy.historyHoldsOriginals).toBe(true);

    // The screen over what NEMAR now holds finds no direct identifier.
    const after = new Repo("fif-after");
    after.file("dataset_description.json", '{"Name": "fif", "BIDSVersion": "1.9.0"}\n');
    after.file(ANNEXED, storedBytes(store, newKey));
    after.file(HELD, new Uint8Array(readFileSync(join(clone, HELD))));
    after.file(CLEAN, anon).commit("scrubbed");
    const { report } = await screenLocalDataset(after.dir, { committed: true });
    expect(report.scan?.status).not.toBe("direct-identifiers");
    expect(report.scan?.read_by_format?.fif).toEqual({ files: 3, read: 3, partial: 0, failed: 0 });
    for (const kind of ["fif-subject-name", "fif-birthday"] as const) {
      expect(report.scan?.findings_by_kind?.[kind] ?? 0, kind).toBe(0);
    }
    // The held copy's `his_id` (`Marlow87`) is a code, a review finding the scrub leaves.
    expect(report.scan?.findings_by_kind?.["fif-subject-id"]).toBe(1);
    expect(report.scan?.findings_by_kind?.["fif-meas-date"] ?? 0).toBe(0);
    // And the same screen over upstream's bytes does find them: the test has teeth.
    const before = new Repo("fif-before");
    before.file("dataset_description.json", '{"Name": "fif", "BIDSVersion": "1.9.0"}\n');
    before.file(ANNEXED, split).commit("upstream");
    expect((await screenLocalDataset(before.dir, { committed: true })).report.scan?.status).toBe(
      "direct-identifiers",
    );

    // Nothing the scrub wrote or returned names anybody.
    const ledger = readLedger(join(clone, ".nemar/corrections.jsonl"));
    expect(ledger.at(-1)?.action).toBe("import-scrubbed");
    const written = `${JSON.stringify(result.scrub.counts)}\n${await run(["git", "log", "-1", "--format=%B"], clone)}\n${readFileSync(join(clone, ".nemar/corrections.jsonl"), "utf8")}`;
    for (const secret of SECRETS) expect(written).not.toContain(secret);
  }, 180_000);

  test("a .fif.gz holding identifiers refuses the import before anything moves", async () => {
    const gz = new Uint8Array(gzipSync(load("sub-A0523_task-edited_split-01_meg.fif")));
    const upstream = await buildUpstream([
      {
        path: "dataset_description.json",
        bytes: text('{"Name": "fif", "BIDSVersion": "1.9.0"}\n'),
      },
      { path: "sub-A0523/meg/sub-A0523_proc-x_meg.fif.gz", bytes: gz },
    ]);
    const { clone, store } = await cloneForImport(upstream);
    let err: unknown;
    try {
      await prepare(clone);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ImportScrubRefused);
    expect((err as ImportScrubRefused).code).toBe("scrub-unverified");
    expect((err as Error).message).toContain("fif-gzip x1");
    for (const secret of SECRETS) expect((err as Error).message).not.toContain(secret);
    // Nothing was uploaded and nothing was committed.
    expect(readdirSync(store).filter((n) => !n.startsWith("."))).toEqual([]);
    expect(existsSync(join(clone, ".nemar/corrections.jsonl"))).toBe(false);
  }, 120_000);
});

// ---------------------------------------------------------------------------------------
// Every FIF refusal of the import, on built files
// ---------------------------------------------------------------------------------------

const int32 = (...values: number[]) => {
  const out = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => out.writeInt32BE(v, 4 * i));
  return out;
};
const tagOf = (kind: number, type: number, data: Uint8Array, next = 0) =>
  new Uint8Array(Buffer.concat([int32(kind, type, data.length, next), data]));
const join2 = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const blk = (kind: number, b: number) => tagOf(kind, 3, new Uint8Array(int32(b)));
/**
 * A FIF file over upstream's 2 kB annex bar (a 3,000-byte tag after the file id, which the walk
 * skips by its size), with `inner` inside the measurement, measurement info and subject blocks;
 * `close` false leaves the subject block open, a file cut short.
 */
function builtFif(inner: Uint8Array[], close = true): Uint8Array {
  return join2(
    tagOf(100, 31, new Uint8Array(int32(1, 0, 0, 0, 0))),
    tagOf(999, 0, new Uint8Array(3000)),
    blk(104, 100),
    blk(104, 101),
    blk(104, 106),
    ...inner,
    ...(close ? [blk(105, 106), blk(105, 101), blk(105, 100)] : []),
  );
}
const latin = (t: string) => new Uint8Array(Buffer.from(t, "latin1"));
const DESCRIPTION = {
  path: "dataset_description.json",
  bytes: text('{"Name": "fif", "BIDSVersion": "1.9.0"}\n'),
};

test("date-only FIFs change on first import and the re-pull delta, but not re-import", async () => {
  const path = "sub-01/meg/sub-01_task-date_meg.fif";
  const unsupported = "sub-01/meg/sub-01_task-date_meg.fif.gz";
  const seconds = Date.parse("2024-03-02T10:11:12Z") / 1000;
  const bytes = builtFif([tagOf(204, 3, int32(seconds, 345678))]);
  const gzip = gzipSync(bytes);
  const upstream = await buildUpstream([
    DESCRIPTION,
    { path, bytes },
    { path: unsupported, bytes: gzip },
  ]);
  const { clone, store } = await cloneForImport(upstream);
  const oldKeys = await listAnnexedKeys(clone);
  const result = await prepare(clone);
  expect(result.scrub.counts).toMatchObject({
    headers_scrubbed: 0,
    headers_dates_normalized: 1,
    headers_dates_left: 1,
    headers_dates_unproven: 1,
    upstream_keys_replaced: 1,
  });
  expect(result.privacy.historyHoldsOriginals).toBe(false);
  const keys = await listAnnexedKeys(clone);
  expect(keys.get(unsupported)).toBe(oldKeys.get(unsupported));
  const newKey = keys.get(path);
  if (!newKey) throw new Error("expected a replacement key");
  expect(newKey).not.toBe(oldKeys.get(path));
  const { dates } = await readFif(
    bufferSource(storedBytes(store, newKey)),
    FIF_READER.limits,
    undefined,
    true,
  );
  expect(dates[1]).toMatchObject({
    seconds: Date.parse("2024-01-01T10:11:12Z") / 1000,
    microseconds: 345678,
  });

  const { clone: existing } = await cloneForImport(upstream);
  const reimported = await prepare(existing, undefined, true);
  expect(reimported.scrub.counts.headers_dates_normalized).toBe(0);
  expect(await listAnnexedKeys(existing)).toEqual(oldKeys);

  const { urlMap } = await getAnnexWhereisAll(existing);
  const repull = await scrubImportedTree({
    datasetPath: existing,
    nemarId: NEMAR_ID,
    bucket: "nemar",
    remoteName: "nemar-s3",
    keyUrlMap: urlMap,
    unannexedData: [],
    reimport: false,
    skipData: false,
    reader: httpUpstreamReader({ baseUrl, retryDelayMs: 1 }),
    upload: annexCopyUpload({ credentials: "inherit" }),
    ledgerAction: "repull-scrubbed",
    scope: new Set([path, unsupported]),
  });
  expect(repull.counts.headers_dates_normalized).toBe(1);
  expect(await listAnnexedKeys(existing)).toEqual(keys);
}, 120_000);

test.skipIf(process.getuid?.() === 0)(
  "a git-held date-only FIF that cannot be patched on disk is counted and kept",
  async () => {
    const seconds = Date.parse("2024-03-02T10:11:12Z") / 1000;
    const original = builtFif([tagOf(204, 3, int32(seconds, 345678))]);
    const upstream = await buildUpstream([DESCRIPTION, { path: HELD, bytes: original }]);
    const { clone } = await cloneForImport(upstream);
    const path = join(clone, HELD);
    const parent = dirname(path);
    expect((await listAnnexedKeys(clone)).has(HELD)).toBe(false);
    // The original reads normally, but creating its private patch copy must fail.
    chmodSync(parent, 0o555);
    try {
      const result = await prepare(clone);
      expect(result.scrub.counts).toMatchObject({
        headers_dates_failed: 1,
        headers_dates_left: 1,
        headers_dates_normalized: 0,
      });
      expect(readFileSync(path)).toEqual(Buffer.from(original));
    } finally {
      chmodSync(parent, 0o755);
    }
  },
  120_000,
);

/** Import `files` and return the refusal, which must have moved nothing. */
async function refusal(
  files: Array<{ path: string; bytes: Uint8Array }>,
  rangeIgnored: string[] = [],
  options: { stalled?: string[]; stalledOnce?: string[]; fifReadTimeMs?: number } = {},
): Promise<ImportScrubRefused> {
  const upstream = await buildUpstream([DESCRIPTION, ...files]);
  for (const p of rangeIgnored) ignoresRange.add(`${BUCKET_PATH}/${p}`);
  for (const p of options.stalled ?? []) stalls.set(`${BUCKET_PATH}/${p}`, 3_000);
  for (const p of options.stalledOnce ?? []) stallsOnce.set(`${BUCKET_PATH}/${p}`, 3_000);
  const { clone, store } = await cloneForImport(upstream);
  let err: unknown;
  try {
    await prepare(clone, options.fifReadTimeMs);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ImportScrubRefused);
  for (const secret of SECRETS) expect((err as Error).message).not.toContain(secret);
  expect(readdirSync(store).filter((n) => !n.startsWith("."))).toEqual([]);
  expect(existsSync(join(clone, ".nemar/corrections.jsonl"))).toBe(false);
  return err as ImportScrubRefused;
}

describe("the import attests only eligible unchecked FIFs", () => {
  async function cloneWithReadme(name: string, original: Uint8Array | string): Promise<string> {
    const upstream = await buildUpstream([
      DESCRIPTION,
      { path: ANNEXED, bytes: builtFif([], false) },
    ]);
    const { clone } = await cloneForImport(upstream);
    writeFileSync(join(clone, name), original);
    await run(["git", "-c", "annex.largefiles=nothing", "add", "--", name], clone);
    await run(["git", "commit", "-qm", "Upstream README"], clone);
    return clone;
  }

  test("the unchecked FIF note is ASCII", () => {
    const words = new Map([["fif-corrupt", 1]]);
    for (const note of [
      uncheckedFifNote(words),
      uncheckedFifNote(new Map([...words, ["fif-person-field-unread", 2]])),
    ]) {
      expect(Buffer.byteLength(note, "utf8")).toBe(note.length);
    }
  });

  test("unchecked paths retain their bytes and keys, with a public count and a private list", async () => {
    const corrupt = builtFif([], false);
    const heldCorrupt = join2(corrupt, new Uint8Array([1]));
    const many = Array.from({ length: 20_001 }, () => tagOf(998, 3, new Uint8Array(0)));
    const paths = [
      "sub-01/meg/sub-01_task-a_meg.fif",
      "sub-01/meg/sub-01_task-b_meg.fif",
      "sub-02/meg/sub-02_task-missed_meg.fif",
    ];
    const upstream = await buildUpstream([
      DESCRIPTION,
      { path: PROVENANCE_PATH, bytes: text('{"files":[]}\n') },
      { path: paths[0], bytes: corrupt },
      { path: paths[1], bytes: corrupt },
      { path: paths[2], bytes: builtFif(many) },
      { path: HELD, bytes: heldCorrupt },
    ]);
    const { clone, store } = await cloneForImport(upstream);
    const keys = await listAnnexedKeys(clone);
    expect(keys.size).toBe(3);
    const result = await prepare(clone, undefined, false, [
      { path: HELD, size: heldCorrupt.length },
    ]);
    const heldKey = (await listAnnexedKeys(clone)).get(HELD);
    if (!heldKey) throw new Error("prepare left the unread FIF in Git");
    expect(result.scrub.unchecked).toEqual([
      { path: paths[0], key: keys.get(paths[0]) ?? null, word: "fif-corrupt" },
      { path: paths[1], key: keys.get(paths[1]) ?? null, word: "fif-corrupt" },
      { path: paths[2], key: keys.get(paths[2]) ?? null, word: "fif-person-field-unread" },
      { path: HELD, key: heldKey, word: "fif-corrupt" },
    ]);
    expect(result.scrub.counts.fif_unchecked).toBe(4);
    expect(result.manifest.items.map(({ key }) => key).sort()).toEqual(
      [...new Set([...keys.values(), heldKey])].sort(),
    );
    expect(await listAnnexedKeys(clone)).toEqual(new Map([...keys, [HELD, heldKey]]));
    expect(readFileSync(join(clone, HELD))).toEqual(Buffer.from(heldCorrupt));
    expect(storedBytes(store, heldKey)).toEqual(heldCorrupt);
    const ledger = readLedger(join(clone, ".nemar/corrections.jsonl"));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      action: "import-scrubbed",
      verification: "none",
      counts: {
        fif_unchecked: 4,
        fif_unchecked_fif_corrupt: 3,
        fif_unchecked_fif_person_field_unread: 1,
      },
    });
    const note =
      "4 FIF recordings are published as OpenNeuro holds them: NEMAR could not read them to check or scrub identifiers (`fif-corrupt` x 3, `fif-person-field-unread` x 1).";
    const commit = (
      await run(["git", "log", "-1", "--format=%H", "--", ".nemar/corrections.jsonl"], clone)
    ).trim();
    const written = await run(
      ["git", "diff-tree", "--no-commit-id", "--name-only", "-r", commit],
      clone,
    );
    expect(written).toContain("README.md");
    expect(readFileSync(join(clone, "README.md"), "utf8")).toContain(note);
    expect(JSON.parse(readFileSync(join(clone, PROVENANCE_PATH), "utf8")).import_unchecked).toBe(
      note,
    );
    for (const path of written.trim().split("\n")) {
      const content = readFileSync(join(clone, path), "utf8");
      for (const privateValue of [...paths, HELD, ...keys.values(), heldKey])
        expect(content).not.toContain(privateValue);
    }

    const { clone: repull } = await cloneForImport(upstream);
    const { urlMap } = await getAnnexWhereisAll(repull);
    await expect(
      scrubImportedTree({
        datasetPath: repull,
        nemarId: NEMAR_ID,
        bucket: "nemar",
        remoteName: "nemar-s3",
        keyUrlMap: new Map(),
        unannexedData: [],
        reimport: false,
        skipData: false,
        reader: httpUpstreamReader({ baseUrl, retryDelayMs: 1 }),
        scope: new Set(paths),
        sourceOf: (key) => ({
          kind: "url",
          url: `${baseUrl}/${new URL(urlMap.get(key) as string).pathname.slice(1)}`,
        }),
        ledgerAction: "repull-scrubbed",
      }),
    ).rejects.toThrow(/scrub-unverified.*fif-corrupt x1/);
  }, 120_000);

  test("attests a FIF with an overlong numeric last name and keeps the upstream key", async () => {
    const bytes = builtFif([tagOf(403, 10, latin("1".repeat(4097)))]);
    const upstream = await buildUpstream([DESCRIPTION, { path: ANNEXED, bytes }]);
    const { clone } = await cloneForImport(upstream);
    const key = (await listAnnexedKeys(clone)).get(ANNEXED);
    if (!key) throw new Error("the text-bound fixture has no upstream annex key");

    const result = await prepare(clone);
    expect(result.scrub.unchecked).toEqual([
      { path: ANNEXED, key, word: "fif-person-field-unread" },
    ]);
    expect(result.manifest.items.map((item) => item.key)).toEqual([key]);
  }, 120_000);

  test("refuses a FIF with an identifier in an overlong last name", async () => {
    const bytes = builtFif([tagOf(403, 10, latin(`Marlow${" ".repeat(4091)}`))]);
    const err = await refusal([{ path: ANNEXED, bytes }]);
    expect(err.code).toBe("scrub-unverified");
    expect(err.message).toContain("fif-person-field-unread x1");
  }, 120_000);

  test("a released re-import refuses an unread FIF and an unreleased retry attests it", async () => {
    const upstream = await buildUpstream([
      DESCRIPTION,
      { path: ANNEXED, bytes: builtFif([], false) },
    ]);
    const { clone: released } = await cloneForImport(upstream);
    await expect(prepare(released, undefined, true)).rejects.toThrow(
      /scrub-unverified.*fif-corrupt x1/,
    );
    expect(existsSync(join(released, ".nemar/corrections.jsonl"))).toBe(false);

    const { clone: retry } = await cloneForImport(upstream);
    const key = (await listAnnexedKeys(retry)).get(ANNEXED);
    if (!key) throw new Error("the retry fixture has no upstream annex key");
    const prepared = await prepare(retry, undefined, true, [], { retryingFirstImport: true });
    expect(prepared.scrub.unchecked).toEqual([{ path: ANNEXED, key, word: "fif-corrupt" }]);
    expect(prepared.manifest.items.map((item) => item.key)).toEqual([key]);
  }, 120_000);

  test.each(["readme", "Readme.md"])(
    "attests in the upstream %s that publication will keep",
    async (name) => {
      const original = "Acquisition notes written by the upstream authors.\n";
      const clone = await cloneWithReadme(name, original);

      const prepared = await prepare(clone);
      expect(prepared.scrub.attestationReadmeToRename).toBe(name);
      const readme = await run(["git", "show", `HEAD:${name}`], clone);
      expect(readme).toStartWith(original);
      expect(readme).toContain("1 FIF recording is published as OpenNeuro holds it");
      expect(readdirSync(clone).filter((file) => /^readme/i.test(file))).toEqual([name]);
    },
    120_000,
  );

  test.each([
    { name: "README.pdf", original: Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n") },
    { name: "readme.txt", original: Buffer.from("Acquisition\x00notes") },
  ])(
    "writes the attestation in a stub and leaves $name intact",
    async ({ name, original }) => {
      const clone = await cloneWithReadme(name, original);
      const prepared = await prepare(clone);
      expect(prepared.scrub.attestationReadmeToRename).toBeUndefined();
      expect(readFileSync(join(clone, name))).toEqual(original);
      const stub = await run(["git", "show", "HEAD:README.md"], clone);
      expect(stub).toContain("1 FIF recording is published as OpenNeuro holds it");
    },
    120_000,
  );

  test("appends the attestation to a Latin-1 readme.txt without changing the original bytes", async () => {
    const original = Buffer.from("Acquisition notes: séance MEG", "latin1");
    const clone = await cloneWithReadme("readme.txt", original);
    const prepared = await prepare(clone);
    expect(prepared.scrub.attestationReadmeToRename).toBe("readme.txt");
    const readme = readFileSync(join(clone, "readme.txt"));
    expect(readme.subarray(0, original.length)).toEqual(original);
    expect(readme.subarray(original.length).toString("ascii")).toBe(
      `\n\n${uncheckedFifNote(new Map([["fif-corrupt", 1]]))}\n`,
    );
  }, 120_000);

  test.each([
    { order: "LE", original: Buffer.from([0xff, 0xfe, 0x61, 0x01]) },
    { order: "BE", original: Buffer.from([0xfe, 0xff, 0x01, 0x61]) },
  ])(
    "refuses an exact UTF-16 $order README",
    async ({ original }) => {
      const clone = await cloneWithReadme("README", original);
      await expect(prepare(clone)).rejects.toThrow(
        /scrub-unverified \(the attestation README could not be annotated\)/,
      );
      expect(readFileSync(join(clone, "README"))).toEqual(original);
      expect(existsSync(join(clone, "README.md"))).toBe(false);
    },
    120_000,
  );

  test("a thrown FIF reader failure refuses instead of attesting an unchecked file", async () => {
    const upstream = await buildUpstream([
      DESCRIPTION,
      { path: ANNEXED, bytes: builtFif([], false) },
    ]);
    const { clone, store } = await cloneForImport(upstream);
    shortRanges.add(`${BUCKET_PATH}/${ANNEXED}`);
    const http = httpUpstreamReader({ baseUrl, retryDelayMs: 1 });
    const reader: UpstreamReader = {
      ...http,
      async range(...args) {
        const result = await http.range(...args);
        if (!result.ok && result.failure === "short-read")
          throw new Error("fixture range ended early");
        return result;
      },
    };
    await expect(prepare(clone, undefined, false, [], { reader })).rejects.toThrow(
      /scrub-unverified.*fif-read-failed x1/,
    );
    expect(existsSync(join(clone, ".nemar/corrections.jsonl"))).toBe(false);
    expect(readdirSync(store).filter((n) => !n.startsWith("."))).toEqual([]);
  }, 120_000);

  test("a read that found a name before stopping short still refuses and parks", async () => {
    const name = tagOf(403, 10, latin("Marlow"));
    const err = await refusal([
      { path: "sub-01/meg/sub-01_task-a_meg.fif", bytes: builtFif([name], false) },
      { path: "sub-02/meg/sub-02_task-a_meg.fif", bytes: builtFif([], false) },
    ]);
    expect(err.code).toBe("scrub-unverified");
    expect(err.message).toContain("1 FIF recording(s)");
    expect(err.message).toContain("fif-corrupt x1");
    // A retry repeats it: the import parks rather than re-dispatching.
    expect(isDeterministicScrubRefusal(err.message)).toBe(true);
  }, 120_000);

  test("one corrupt key that has an identifier under only one subject label still disagrees", async () => {
    const bytes = builtFif([tagOf(403, 10, latin("Marlow"))], false);
    const err = await refusal([
      { path: "sub-01/meg/sub-01_task-a_meg.fif", bytes },
      { path: "sub-Marlow/meg/sub-Marlow_task-b_meg.fif", bytes },
    ]);
    expect(err.code).toBe("scrub-unverified");
    expect(err.message).toContain("fif-labels-disagree x1");
  }, 120_000);

  test("a birthday that is no Julian day refuses, by its word", async () => {
    const err = await refusal([
      {
        path: "sub-01/meg/sub-01_task-a_meg.fif",
        bytes: builtFif([tagOf(404, 4, new Uint8Array(int32(2446961)))]),
      },
    ]);
    expect(err.code).toBe("scrub-unverified");
    expect(err.message).toContain("fif-birthday-not-julian x1");
  }, 120_000);

  test("one FIF content at two subjects' paths would get two new keys: refused", async () => {
    const split = load("sub-A0523_task-edited_split-01_meg.fif");
    const err = await refusal([
      { path: "sub-A0523/meg/sub-A0523_task-x_meg.fif", bytes: split },
      { path: "sub-B07/meg/sub-B07_task-x_meg.fif", bytes: split },
    ]);
    expect(err.code).toBe("scrub-unverified");
    expect(err.message).toContain("fif-labels-disagree x1");
  }, 120_000);

  test("a host that answers a ranged read past byte 0 with the whole object is a failed read, not a re-download", async () => {
    const path = "sub-A0523/meg/sub-A0523_task-x_meg.fif";
    // A measurement info after 70 kB of skipped data: the reader's second read starts past byte 0.
    const bytes = join2(
      tagOf(100, 31, new Uint8Array(int32(1, 0, 0, 0, 0))),
      tagOf(999, 0, new Uint8Array(70_000)),
      blk(104, 100),
      blk(104, 101),
      blk(104, 106),
      tagOf(403, 10, latin("Marlow")),
      blk(105, 106),
      blk(105, 101),
      blk(105, 100),
    );
    const err = await refusal([{ path, bytes }], [path]);
    expect(err.code).toBe("header-unreadable");
    expect(err.message).toContain("range-ignored x1");
  }, 120_000);
});

describe("the FIF read's time bound", () => {
  test("a host that hangs past the bound refuses as a read failure, which a retry can clear", async () => {
    const path = "sub-A0523/meg/sub-A0523_task-x_meg.fif";
    const err = await refusal(
      [{ path, bytes: load("sub-A0523_task-edited_split-01_meg.fif") }],
      [],
      { stalled: [path], fifReadTimeMs: 300 },
    );
    expect(err.code).toBe("header-unreadable");
    expect(err.message).toContain("fif-time x1");
    expect(isDeterministicScrubRefusal(err.message)).toBe(false);
  }, 120_000);
});

describe("one key at several paths is judged once", () => {
  test("its refusal counts once, not once per path", async () => {
    const corrupt = builtFif([tagOf(403, 10, latin("Marlow"))], false);
    const err = await refusal([
      { path: "sub-01/meg/sub-01_task-a_meg.fif", bytes: corrupt },
      { path: "sub-01/meg/sub-01_task-b_meg.fif", bytes: corrupt },
    ]);
    expect(err.code).toBe("scrub-unverified");
    expect(err.message).toContain("1 FIF recording(s)");
    expect(err.message).toContain("fif-corrupt x1");
  }, 120_000);

  test("a path whose read ran out of time is not compared with the others: the run retries", async () => {
    const split = load("sub-A0523_task-edited_split-01_meg.fif");
    // One key, so one upstream URL serves both paths: its first request hangs, so the first read
    // of the key runs out of time and the second, under the other subject's label, finishes.
    // Paths no other test uses: a read abandoned at its time bound in an earlier test still runs.
    const paths = [
      "sub-A0523/meg/sub-A0523_task-once_meg.fif",
      "sub-B07/meg/sub-B07_task-once_meg.fif",
    ];
    const err = await refusal(
      paths.map((path) => ({ path, bytes: split })),
      [],
      { stalledOnce: paths, fifReadTimeMs: 300 },
    );
    expect(err.code).toBe("header-unreadable");
    expect(err.message).toContain("fif-time x1");
    expect(err.message).not.toContain("fif-labels-disagree");
    expect(isDeterministicScrubRefusal(err.message)).toBe(false);
  }, 120_000);
});
