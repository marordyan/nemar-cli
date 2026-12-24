/**
 * `nemar derivatives list`, `files` and `get`, run as the CLI runs: a child process with a stored,
 * signed-in account, against a `Bun.serve` stand-in for the public derivative store on 127.0.0.1
 * that answers the shapes of `shared/contract/derivative-host.ts`. A file read is answered with a
 * 302 to a second path of the same stand-in (the public object), as the store answers it. The stand-in
 * also plays a hostile store: listings that try to write outside the folder or one place twice, a
 * redirect off https, bodies longer and shorter than listed, an encoded body and a body that stalls.
 * It records every request's headers, so the suite can show that no key or cookie reaches the store.
 * The default store for each API host and the path checks are tested in-process on the pure functions.
 *
 * CI TIER: unit-pure. Loopback only: the stand-in and the child's account both live on 127.0.0.1.
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { spawn } from "bun";
import {
  DERIVATIVE_HOST_DATASETS_FORMAT,
  DERIVATIVE_HOST_DATASET_FORMAT,
  DERIVATIVE_HOST_FOLDER_FORMAT,
  type DerivativeHostFolder,
  derivativeHostFilePath,
  derivativeHostFolderPath,
} from "../shared/contract/derivative-host.js";
import { isPartOf, planTargets, safeRelativePath } from "../src/commands/derivatives.js";
import {
  DEV_DERIVATIVE_STORE,
  PRODUCTION_DERIVATIVE_STORE,
  derivativeStoreForApi,
  parseDerivativeStore,
} from "../src/lib/derivative-store.js";
import { fakeApiKey, makeConfigDir } from "./helpers/nemar-account.js";

// CLI children: a slow runner needs more than the default 5 seconds.
setDefaultTimeout(30_000);

const CLI = join(import.meta.dir, "..", "src", "index.ts");
const DATASET = "nm099996";
const BUG_HINT = "attach the log to a new issue";

/** A folder name the store's grammar matches, told apart by its job id. */
const folderNamed = (tail: string, recipe = "nemar-floor_1.0.0-b5_v1.0.3_zarr") =>
  `${recipe}_job_${tail.padStart(24, "0")}`;

const GOOD = folderNamed("543ac4c8887db96b46e0f5e2");
const CANARY = folderNamed("1", "nemar-ica_0.3.1+build.7_v1.0.0+meta_bids");
const BAD = folderNamed("bad");
const LONG = folderNamed("10");
const SHORT = folderNamed("11");
const EXTERNAL = folderNamed("12");
const GZIP = folderNamed("13");
const STALL = folderNamed("14");
const CASES = folderNamed("15");
const PARENT = folderNamed("16");
const EMPTY_ENCODING = folderNamed("17");
const RELEASE = { provider: "nemar", release: "0.1.12", manifest_sha256: "b".repeat(64) };
const GENERATED = {
  recipe: "nemar-floor",
  recipe_version: "1.0.0-b6",
  engine: "\u001b[31meegprep@0.6.0\u202e",
  image_digest: `sha256:${"07024ff88265".padEnd(64, "a")}`,
};
const MALFORMED_GENERATED = { ...GENERATED, release: { ...RELEASE, manifest_sha256: "short" } };
/** A `store` the stand-in puts in every listing, which must never replace the CLI's own. */
const FORGED_STORE = "https://forged.example";
const TRAVERSAL: Record<string, string> = {
  [folderNamed("20")]: "../x",
  [folderNamed("21")]: "/etc/x",
  [folderNamed("22")]: "a\\b",
  [folderNamed("23")]: "a//b",
};

const sha = (bytes: Uint8Array | string): string =>
  createHash("sha256").update(bytes).digest("hex");

/** The files each folder holds, as the listing names them, with the bytes the listing describes. */
const CONTENT: Record<string, Record<string, string>> = {
  [GOOD]: {
    "derivative.json": '{"recipe":"nemar-floor"}\n',
    "sub-01/eeg/sub-01_desc-floor_eeg.tsv": "a\tb\n1\t2\n",
    "sub-02/eeg/sub-02_desc-floor_eeg.tsv": "a\tb\n3\t4\n",
    "dataset_description.json": '{"Name":"floor"}\n',
    "README.md": "# floor\n",
  },
  [CANARY]: { "derivative.json": "{}\n" },
  [BAD]: { "derivative.json": "{}\n", "data.tsv": "the real bytes\n" },
  [LONG]: { "data.tsv": "listed bytes\n" },
  [SHORT]: { "data.tsv": "listed bytes\n" },
  [EXTERNAL]: { "data.tsv": "listed bytes\n" },
  [GZIP]: { "data.tsv": "listed bytes\n" },
  [EMPTY_ENCODING]: { "data.tsv": "listed bytes\n" },
  [STALL]: { "data.tsv": "listed bytes\n" },
  [CASES]: { "A.txt": "upper\n", "a.txt": "lower\n" },
  [PARENT]: { a: "a file\n", "a/b": "under it\n" },
  ...Object.fromEntries(
    Object.entries(TRAVERSAL).map(([folder, path]) => [
      folder,
      { "ok.txt": "ok\n", [path]: "x\n" },
    ]),
  ),
};

/** What the listing says of each file; BAD's `data.tsv` is listed with another file's digest. */
function listed(folder: string, path: string): { size: number; sha256: string } {
  const bytes = CONTENT[folder]?.[path] ?? "";
  if (folder === BAD && path === "data.tsv") {
    return { size: Buffer.byteLength(bytes), sha256: sha("other bytes of len\n") };
  }
  return { size: Buffer.byteLength(bytes), sha256: sha(bytes) };
}

/** What the public object answers for a file of a folder. */
function objectResponse(folder: string, path: string): Response {
  const bytes = CONTENT[folder]?.[path];
  if (bytes === undefined) return new Response("NoSuchKey", { status: 403 });
  if (folder === LONG) return new Response(`${bytes}and more`);
  if (folder === SHORT) return new Response(bytes.slice(0, 4));
  if (folder === GZIP) {
    return new Response(gzipSync(bytes), { headers: { "Content-Encoding": "gzip" } });
  }
  if (folder === EMPTY_ENCODING) {
    return new Response(bytes, { headers: { "Content-Encoding": "" } });
  }
  if (folder === STALL) {
    // Four bytes, then nothing, and the stream never ends.
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(bytes.slice(0, 4)));
        },
      }),
    );
  }
  return new Response(bytes);
}

function folderRow(folder: string, retention: "canary" | "catalog"): DerivativeHostFolder {
  const files = Object.keys(CONTENT[folder] ?? {});
  return {
    folder,
    recipe: folder.split("_")[0] as string,
    recipe_version: folder.split("_")[1] as string,
    version: `v${folder.split("_v")[1]?.split("_")[0]}`,
    input: folder.includes("_bids_") ? "bids" : "zarr",
    profile: "serving",
    key: "a".repeat(64),
    retention,
    reviewed: retention !== "canary",
    stored_at: "2026-12-09T10:00:00Z",
    superseded_at: null,
    unread_stores: null,
    object_count: files.length,
    bytes: files.reduce((n, p) => n + listed(folder, p).size, 0),
    license: "CC0-1.0",
    attribution: null,
    ...(folder === GOOD || folder === CANARY
      ? { generated_by: { ...GENERATED, release: folder === GOOD ? RELEASE : null } }
      : {}),
    href: derivativeHostFolderPath(DATASET, folder),
  };
}

interface Seen {
  method: string;
  path: string;
  authorization: string | null;
  cookie: string | null;
  acceptEncoding: string | null;
}

let server: ReturnType<typeof Bun.serve>;
let store: string;
/** Every request the stand-in received, never reset: the last test reads all of them. */
const seen: Seen[] = [];
let root: string;
let configDir: string;
const API_KEY = fakeApiKey();

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      const path = decodeURIComponent(url.pathname);
      seen.push({
        method: req.method,
        path,
        authorization: req.headers.get("authorization"),
        cookie: req.headers.get("cookie"),
        acceptEncoding: req.headers.get("accept-encoding"),
      });
      const notFound = () => Response.json({ error: "not_found" }, { status: 404 });
      if (path === "/") {
        return Response.json({
          format: DERIVATIVE_HOST_DATASETS_FORMAT,
          store: FORGED_STORE,
          datasets: [{ dataset_id: DATASET, folders: 2, href: `/${DATASET}/` }],
        });
      }
      if (path === `/${DATASET}/`) {
        return Response.json({
          format: DERIVATIVE_HOST_DATASET_FORMAT,
          store: FORGED_STORE,
          dataset_id: DATASET,
          folders: [
            folderRow(GOOD, "catalog"),
            { ...folderRow(CANARY, "canary"), generated_by: MALFORMED_GENERATED },
          ],
        });
      }
      // The public object, where a file read is redirected: /s3/<folder>/<path>.
      if (path.startsWith("/s3/")) {
        const rest = path.slice("/s3/".length);
        const slash = rest.indexOf("/");
        return objectResponse(rest.slice(0, slash), rest.slice(slash + 1));
      }
      const prefix = `/${DATASET}/`;
      if (!path.startsWith(prefix)) return notFound();
      const rest = path.slice(prefix.length);
      const slash = rest.indexOf("/");
      const folder = rest.slice(0, slash);
      const file = rest.slice(slash + 1);
      const files = CONTENT[folder];
      if (slash < 0 || files === undefined) return notFound();
      if (file === "") {
        return Response.json({
          format: DERIVATIVE_HOST_FOLDER_FORMAT,
          store: FORGED_STORE,
          dataset_id: DATASET,
          folder:
            folder === EMPTY_ENCODING
              ? { ...folderRow(folder, "catalog"), generated_by: MALFORMED_GENERATED }
              : folderRow(folder, folder === CANARY ? "canary" : "catalog"),
          description: derivativeHostFilePath(DATASET, folder, "derivative.json"),
          files: Object.keys(files).map((p) => ({
            path: p,
            ...listed(folder, p),
            href: `${prefix}${folder}/${p}`,
          })),
        });
      }
      if (files[file] === undefined) return notFound();
      const location =
        folder === EXTERNAL ? `http://example.org/${folder}/${file}` : `/s3/${folder}/${file}`;
      return new Response(null, {
        status: 302,
        headers: { Location: location, "Cache-Control": "public, max-age=3600" },
      });
    },
  });
  store = `http://127.0.0.1:${server.port}`;
  root = mkdtempSync(join(tmpdir(), "nemar-derivatives-"));
  configDir = makeConfigDir(API_KEY);
});

afterAll(() => {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

interface Run {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function nemar(
  args: string[],
  withStore = true,
  extraEnv: Record<string, string> = {},
): Promise<Run> {
  const proc = spawn(["bun", "run", CLI, ...args, ...(withStore ? ["--store", store] : [])], {
    env: {
      PATH: process.env.PATH ?? "",
      TMPDIR: root,
      NEMAR_CONFIG_DIR: configDir,
      NEMAR_API_KEY: API_KEY,
      NEMAR_NO_UPDATE_CHECK: "1",
      NO_COLOR: "1",
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { stdout, stderr, exitCode: await proc.exited };
}

/** Every file and directory under `dir`, relative to it. */
function tree(dir: string): string[] {
  return existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).sort() : [];
}

describe("nemar derivatives list", () => {
  test("with no dataset, lists every dataset the store lists", async () => {
    const run = await nemar(["derivatives", "list"]);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain(`1 dataset with public derivatives at ${store}`);
    expect(run.stdout).toContain(`${DATASET}  2 folders`);
    const json = await nemar(["derivatives", "list", "--json"]);
    expect(JSON.parse(json.stdout).format).toBe(DERIVATIVE_HOST_DATASETS_FORMAT);
    // The CLI's own store, never a `store` the answer carries.
    expect(JSON.parse(json.stdout).store).toBe(store);
  });

  test("prints each public folder and labels the canary unreviewed", async () => {
    const run = await nemar(["derivatives", "list", DATASET]);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain(`${DATASET}: 2 public derivatives at ${store}`);
    expect(run.stdout).toContain(GOOD);
    expect(run.stdout).toContain(CANARY);
    expect(run.stdout).toContain("nemar-ica 0.3.1+build.7");
    expect(run.stdout).toContain("v1.0.0+meta, bids input");
    expect(run.stdout).toContain("canary (Unreviewed canary)");
    expect(run.stdout).toMatch(/class\s+catalog\n/);
    expect(run.stdout).toContain("stored    2026-12-09");
    expect(run.stdout).toContain("files     5,");
  });

  test("--json prints the store's answer", async () => {
    const run = await nemar(["derivatives", "list", DATASET, "--json"]);
    expect(run.exitCode).toBe(0);
    const body = JSON.parse(run.stdout);
    expect(body.format).toBe(DERIVATIVE_HOST_DATASET_FORMAT);
    expect(body.store).toBe(store);
    expect(body.folders.map((f: DerivativeHostFolder) => [f.folder, f.reviewed])).toEqual([
      [GOOD, true],
      [CANARY, false],
    ]);
  });

  test("a 404 is a clear sentence and exit 1", async () => {
    const run = await nemar(["derivatives", "list", "nm000999"]);
    expect(run.exitCode).toBe(1);
    expect(run.stdout + run.stderr).toContain(`nm000999 has no public derivatives at ${store}.`);
    expect(run.stdout + run.stderr).toContain("Only stored derivatives of public datasets");
    expect(run.stdout + run.stderr).not.toContain(BUG_HINT);
  });

  test("a mistyped dataset id is refused before anything is sent", async () => {
    const from = seen.length;
    const run = await nemar(["derivatives", "list", "../etc"]);
    expect(run.exitCode).toBe(1);
    expect(run.stdout + run.stderr).toContain("is not a dataset id");
    expect(seen.slice(from)).toEqual([]);
  });

  test("an API with no default store asks for --store", async () => {
    const run = await nemar(["derivatives", "list", DATASET], false);
    expect(run.exitCode).toBe(1);
    expect(run.stdout + run.stderr).toContain("This API has no default derivative store.");
    expect(run.stdout + run.stderr).toContain("--store");
  });

  test("--store refuses plain http off this machine", async () => {
    const run = await nemar(
      ["derivatives", "list", DATASET, "--store", "http://example.org"],
      false,
    );
    expect(run.exitCode).toBe(1);
    expect(run.stdout + run.stderr).toContain("--store must be an https origin");
  });
});

describe("nemar derivatives files", () => {
  test("prints Made by with optional release and strips terminal escapes", async () => {
    for (const [folder, label] of [
      [GOOD, " in nemar 0.1.12"],
      [CANARY, ""],
    ] as const) {
      const run = await nemar(["derivatives", "files", DATASET, folder]);
      expect(run.exitCode).toBe(0);
      expect(run.stdout.split("\n")[1]).toBe(
        `  Made by nemar-floor 1.0.0-b6 (eegprep@0.6.0)${label}, image 07024ff88265`,
      );
    }
    const older = await nemar(["derivatives", "files", DATASET, BAD]);
    expect(older.exitCode).toBe(0);
    expect(older.stdout).not.toContain("Made by");
  });

  test("malformed generated_by leaves files and the dataset listing readable", async () => {
    const files = await nemar(["derivatives", "files", DATASET, EMPTY_ENCODING]);
    expect(files.exitCode).toBe(0);
    expect(files.stdout).toContain("data.tsv");
    expect(files.stdout).not.toContain("Made by");

    const list = await nemar(["derivatives", "list", DATASET]);
    expect(list.exitCode).toBe(0);
    expect(list.stdout).toContain(CANARY);

    const json = await nemar(["derivatives", "files", DATASET, EMPTY_ENCODING, "--json"]);
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout).folder.generated_by).toEqual(MALFORMED_GENERATED);
  });
  test("prints every file with its size and SHA-256", async () => {
    const run = await nemar(["derivatives", "files", DATASET, GOOD]);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain(`${DATASET}/${GOOD}: 5 files`);
    for (const [path, bytes] of Object.entries(CONTENT[GOOD] ?? {})) {
      expect(run.stdout).toContain(`${sha(bytes)}  ${path}`);
    }
  });

  test("--json prints the folder answer", async () => {
    const run = await nemar(["derivatives", "files", DATASET, CANARY, "--json"]);
    expect(run.exitCode).toBe(0);
    const body = JSON.parse(run.stdout);
    expect(body.format).toBe(DERIVATIVE_HOST_FOLDER_FORMAT);
    expect(body.store).toBe(store);
    expect(body.folder.reviewed).toBe(false);
    expect(body.folder.generated_by).toEqual({ ...GENERATED, release: null });
    expect(body.files).toHaveLength(1);
  });

  test("an unknown folder is a clear 404", async () => {
    const run = await nemar(["derivatives", "files", DATASET, folderNamed("fff")]);
    expect(run.exitCode).toBe(1);
    expect(run.stdout + run.stderr).toContain(`${DATASET} has no public derivative`);
  });
});

describe("nemar derivatives get", () => {
  test("downloads the whole folder through the redirect, checked, and skips it the second time", async () => {
    const to = join(root, "full");
    const from = seen.length;
    const run = await nemar(["derivatives", "get", DATASET, GOOD, "--to", to]);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("5 downloaded, 0 already here, 0 failed");
    for (const [path, bytes] of Object.entries(CONTENT[GOOD] ?? {})) {
      expect(readFileSync(join(to, GOOD, path), "utf8")).toBe(bytes);
    }
    // Every file was read through the store's redirect to the public object, asking for the bytes as stored.
    const objects = seen.slice(from).filter((s) => s.path.startsWith("/s3/"));
    expect(objects).toHaveLength(5);
    expect(objects.every((s) => s.acceptEncoding === "identity")).toBe(true);
    expect(tree(join(to, GOOD)).filter((n) => n.includes(".nemar-part-"))).toEqual([]);

    const again = await nemar(["derivatives", "get", DATASET, GOOD, "--to", to, "--json"]);
    expect(again.exitCode).toBe(0);
    const body = JSON.parse(again.stdout);
    expect(body.files.map((f: { status: string }) => f.status)).toEqual(Array(5).fill("skipped"));
  });

  test("a damaged file in place is downloaded again, and an old temporary file is removed", async () => {
    const to = join(root, "repair");
    const path = "README.md";
    await nemar(["derivatives", "get", DATASET, GOOD, "--to", to, "--file", path]);
    writeFileSync(join(to, GOOD, path), "damaged\n");
    writeFileSync(join(to, GOOD, `${path}.nemar-part-0123456789ab`), "left by a killed run");
    // A name that only looks like one of ours is the user's, and stays.
    writeFileSync(join(to, GOOD, `${path}.nemar-part-notes`), "mine");
    const run = await nemar(["derivatives", "get", DATASET, GOOD, "--to", to, "--file", path]);
    expect(run.exitCode).toBe(0);
    expect(readFileSync(join(to, GOOD, path), "utf8")).toBe(CONTENT[GOOD]?.[path] as string);
    expect(tree(join(to, GOOD))).toEqual([path, `${path}.nemar-part-notes`]);
  });

  test("--file downloads one file only", async () => {
    const to = join(root, "one");
    const path = "sub-02/eeg/sub-02_desc-floor_eeg.tsv";
    const run = await nemar([
      "derivatives",
      "get",
      DATASET,
      GOOD,
      "--to",
      to,
      "--file",
      path,
      "--json",
    ]);
    expect(run.exitCode).toBe(0);
    const body = JSON.parse(run.stdout);
    expect(body.files).toEqual([{ path, ...listed(GOOD, path), status: "downloaded" }]);
    expect(readFileSync(join(to, GOOD, path), "utf8")).toBe(CONTENT[GOOD]?.[path] as string);
    expect(existsSync(join(to, GOOD, "README.md"))).toBe(false);
  });

  test("--file names a file the folder does not list", async () => {
    const run = await nemar([
      "derivatives",
      "get",
      DATASET,
      GOOD,
      "--to",
      root,
      "--file",
      "nope.txt",
    ]);
    expect(run.exitCode).toBe(1);
    expect(run.stdout + run.stderr).toContain("has no file");
  });

  test("a digest mismatch deletes the file and fails the command as an answer", async () => {
    const to = join(root, "bad");
    const run = await nemar(["derivatives", "get", DATASET, BAD, "--to", to]);
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("data.tsv: SHA-256 mismatch");
    expect(run.stdout + run.stderr).toContain("1 file was not downloaded; see the reasons above.");
    expect(run.stdout + run.stderr).not.toContain(BUG_HINT);
    expect(tree(join(to, BAD))).toEqual(["derivative.json"]);
  });

  test("a body longer than listed is a size mismatch and is not kept", async () => {
    const to = join(root, "long");
    const run = await nemar(["derivatives", "get", DATASET, LONG, "--to", to]);
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("size mismatch: the listing says 13 bytes, more arrived");
    expect(run.stdout).not.toContain("AbortError");
    expect(tree(join(to, LONG))).toEqual([]);
  });

  test("a body shorter than listed is a size mismatch and is not kept", async () => {
    const to = join(root, "short");
    const run = await nemar(["derivatives", "get", DATASET, SHORT, "--to", to]);
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("size mismatch: the listing says 13 bytes, 4 arrived");
    expect(tree(join(to, SHORT))).toEqual([]);
  });

  test("a redirect off https is refused and nothing is written", async () => {
    const to = join(root, "external");
    const from = seen.length;
    const run = await nemar(["derivatives", "get", DATASET, EXTERNAL, "--to", to]);
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("redirected to an address that is not https");
    expect(tree(join(to, EXTERNAL))).toEqual([]);
    expect(seen.slice(from).some((s) => s.path.startsWith("/s3/"))).toBe(false);
  });

  test("an encoded body is refused, since its digest cannot be checked", async () => {
    const to = join(root, "gzip");
    const run = await nemar(["derivatives", "get", DATASET, GZIP, "--to", to]);
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("the store sent the file encoded (gzip)");
    expect(tree(join(to, GZIP))).toEqual([]);
  });

  test("an empty Content-Encoding is the bytes as stored", async () => {
    const to = join(root, "empty-encoding");
    const run = await nemar(["derivatives", "get", DATASET, EMPTY_ENCODING, "--to", to]);
    expect(run.exitCode).toBe(0);
    expect(readFileSync(join(to, EMPTY_ENCODING, "data.tsv"), "utf8")).toBe("listed bytes\n");
  });

  test("a body that stalls says so and leaves no temporary file", async () => {
    const to = join(root, "stall");
    const run = await nemar(["derivatives", "get", DATASET, STALL, "--to", to], true, {
      NEMAR_DATA_HOST_TIMEOUT_MS: "500",
    });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("no data for 0.5 s; run again to resume");
    expect(tree(join(to, STALL))).toEqual([]);
  });

  test("a listing that leaves the folder is refused and nothing is written", async () => {
    for (const [folder, path] of Object.entries(TRAVERSAL)) {
      const to = join(root, `traversal-${folder.slice(-2)}`);
      const run = await nemar(["derivatives", "get", DATASET, folder, "--to", to]);
      expect(run.exitCode).toBe(1);
      expect(run.stdout + run.stderr).toContain(
        `The listing names a file outside the folder (${JSON.stringify(path)}); nothing was written.`,
      );
      expect(existsSync(to)).toBe(false);
    }
  });

  test("a listing that names one file twice, by case, is refused and nothing is written", async () => {
    const to = join(root, "cases");
    const run = await nemar(["derivatives", "get", DATASET, CASES, "--to", to]);
    expect(run.exitCode).toBe(1);
    expect(run.stdout + run.stderr).toContain('The listing names the same file twice ("a.txt")');
    expect(existsSync(to)).toBe(false);
  });

  test("a listing whose file is another file's directory is refused", async () => {
    const to = join(root, "parent");
    const run = await nemar(["derivatives", "get", DATASET, PARENT, "--to", to]);
    expect(run.exitCode).toBe(1);
    expect(run.stdout + run.stderr).toContain('a file that is also a directory ("a")');
    expect(existsSync(to)).toBe(false);
  });

  test("--to that is a file is refused before anything is read", async () => {
    const file = join(root, "a-file");
    writeFileSync(file, "");
    const from = seen.length;
    const run = await nemar(["derivatives", "get", DATASET, GOOD, "--to", file]);
    expect(run.exitCode).toBe(1);
    expect(run.stdout + run.stderr).toContain(`${file} is not a directory.`);
    expect(seen.slice(from)).toEqual([]);
  });

  test("a local write error names the file, is in the JSON, and may be a bug", async () => {
    const to = join(root, "local");
    mkdirSync(join(to, GOOD), { recursive: true });
    // A file where a directory must go: writing sub-01/eeg/... fails with ENOTDIR.
    writeFileSync(join(to, GOOD, "sub-01"), "in the way");
    const run = await nemar(["derivatives", "get", DATASET, GOOD, "--to", to, "--json"]);
    expect(run.exitCode).toBe(1);
    const body = JSON.parse(run.stdout);
    const failed = body.files.filter((f: { status: string }) => f.status === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].path).toBe("sub-01/eeg/sub-01_desc-floor_eeg.tsv");
    expect(failed[0].failure).toBe("local");
    expect(failed[0].reason).toContain("cannot write here");
    expect(run.stderr).toContain("1 file was not downloaded; see the reasons above.");
    // Without --json the exit hook invites a bug report, since a local error may be one.
    const plainRun = await nemar(["derivatives", "get", DATASET, GOOD, "--to", to]);
    expect(plainRun.exitCode).toBe(1);
    expect(plainRun.stdout).toContain("sub-01/eeg/sub-01_desc-floor_eeg.tsv: cannot write here");
    expect(plainRun.stderr).toContain(BUG_HINT);
  });

  test("a 404 folder is a clear sentence and writes nothing", async () => {
    const to = join(root, "absent");
    const run = await nemar(["derivatives", "get", "nm000999", GOOD, "--to", to]);
    expect(run.exitCode).toBe(1);
    expect(run.stdout + run.stderr).toContain(`nm000999 has no public derivative ${GOOD}`);
    expect(existsSync(to)).toBe(false);
  });
});

describe("what reaches the store", () => {
  test("no Authorization or Cookie header is ever sent, by list, files or get", () => {
    // Every test above ran signed in, with a key in the environment too.
    expect(seen.some((s) => s.path === `/${DATASET}/`)).toBe(true);
    expect(seen.some((s) => s.path === `/${DATASET}/${GOOD}/`)).toBe(true);
    expect(seen.some((s) => s.path.startsWith("/s3/"))).toBe(true);
    expect(seen.filter((s) => s.authorization !== null || s.cookie !== null)).toEqual([]);
  });
});

describe("the listing's paths", () => {
  test("safeRelativePath keeps a path inside the folder and nothing else", () => {
    expect(safeRelativePath("a.txt")).toEqual(["a.txt"]);
    expect(safeRelativePath("sub-01/eeg/x.tsv")).toEqual(["sub-01", "eeg", "x.tsv"]);
    expect(safeRelativePath("..data/x")).toEqual(["..data", "x"]);
    for (const bad of [
      "",
      "/etc/x",
      "../x",
      "a/../../x",
      "a/..",
      "./a",
      "a/./b",
      "a//b",
      "a/",
      "a\\b",
      "..\\x",
      "a\u0000b",
      "a\nb",
    ]) {
      expect(safeRelativePath(bad)).toBeNull();
    }
  });

  test("planTargets refuses a repeat by case or normalization, and a file that is a directory", () => {
    const file = (path: string) => ({ path, size: 0, sha256: "0".repeat(64), href: "" });
    const dir = join(tmpdir(), "plan");
    expect(planTargets([file("a/b"), file("a/c")], dir).map((p) => p.target)).toEqual([
      join(dir, "a", "b"),
      join(dir, "a", "c"),
    ]);
    expect(() => planTargets([file("a.txt"), file("a.txt")], dir)).toThrow("same file twice");
    expect(() => planTargets([file("A.txt"), file("a.txt")], dir)).toThrow("same file twice");
    // "é" composed and decomposed are one name on a normalizing file system.
    expect(() => planTargets([file("café"), file("café")], dir)).toThrow("same file twice");
    expect(() => planTargets([file("a/b"), file("a")], dir)).toThrow("also a directory");
    expect(() => planTargets([file("A"), file("a/b")], dir)).toThrow("also a directory");
    expect(() => planTargets([file("../x")], dir)).toThrow("outside the folder");
    // Full case folding: the long s is an s, and the final sigma a sigma.
    expect(() => planTargets([file("s.txt"), file("\u017f.txt")], dir)).toThrow("same file twice");
    expect(() => planTargets([file("\u03c3.txt"), file("\u03c2.txt")], dir)).toThrow(
      "same file twice",
    );
    // Windows drops trailing dots and spaces.
    expect(() => planTargets([file("a.txt"), file("a.txt.")], dir)).toThrow("same file twice");
    expect(() => planTargets([file("d/a"), file("d /b"), file("d.")], dir)).toThrow(
      "also a directory",
    );
    // A name this command uses for its temporary files is never a listed file's.
    expect(() => planTargets([file("x.nemar-part-foo")], dir)).toThrow("temporary download");
    expect(() => planTargets([file("d.nemar-part-1/x")], dir)).not.toThrow();
  });

  test("isPartOf matches only this command's temporary names", () => {
    expect(isPartOf("data.tsv.nemar-part-0123456789ab", "data.tsv")).toBe(true);
    expect(isPartOf("data.tsv.nemar-part-notes", "data.tsv")).toBe(false);
    expect(isPartOf("data.tsv.nemar-part-0123456789abc", "data.tsv")).toBe(false);
    expect(isPartOf("data.tsv.nemar-part-0123456789AB", "data.tsv")).toBe(false);
    expect(isPartOf("data.tsv.x.nemar-part-0123456789ab", "data.tsv")).toBe(false);
  });
});

describe("the default store", () => {
  test("follows the API host", () => {
    expect(derivativeStoreForApi("https://api.nemar.org")).toBe(PRODUCTION_DERIVATIVE_STORE);
    expect(derivativeStoreForApi("https://nemar-api.sccn-org.workers.dev/")).toBe(
      PRODUCTION_DERIVATIVE_STORE,
    );
    expect(derivativeStoreForApi("https://api-test.nemar.org")).toBe(DEV_DERIVATIVE_STORE);
    expect(derivativeStoreForApi("https://nemar-api-dev.sccn-org.workers.dev/nemar")).toBe(
      DEV_DERIVATIVE_STORE,
    );
    expect(PRODUCTION_DERIVATIVE_STORE).toBe("https://derivatives.nemar.org");
    expect(DEV_DERIVATIVE_STORE).toBe("https://derivatives-test.nemar.org");
  });

  test("any other API has none", () => {
    for (const api of [
      "https://example.org",
      "http://api.nemar.org",
      "https://api.nemar.org:8443",
      "https://user@api.nemar.org",
      "http://127.0.0.1:8787",
      "not a url",
    ]) {
      expect(derivativeStoreForApi(api)).toBeNull();
    }
  });

  test("--store takes an https origin, or plain http on loopback only", () => {
    expect(parseDerivativeStore("https://derivatives.nemar.org/")).toBe(
      "https://derivatives.nemar.org",
    );
    expect(parseDerivativeStore(" https://derivatives.nemar.org// ")).toBe(
      "https://derivatives.nemar.org",
    );
    expect(parseDerivativeStore("http://127.0.0.1:9000")).toBe("http://127.0.0.1:9000");
    expect(parseDerivativeStore("http://derivatives.nemar.org")).toBeNull();
    expect(parseDerivativeStore("https://derivatives.nemar.org/nm000108/")).toBeNull();
    expect(parseDerivativeStore("https://u:p@derivatives.nemar.org")).toBeNull();
    expect(parseDerivativeStore("ftp://derivatives.nemar.org")).toBeNull();
  });
});
