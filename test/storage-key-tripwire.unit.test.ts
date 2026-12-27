/**
 * No dataset storage key is built by hand (ADR 0194, #3319).
 *
 * Where a dataset's data lives is `datasets.storage_location`, and `shared/storage-location.ts` is the
 * one module that turns it into a key. A key built anywhere else as `<id>/objects/...` names the
 * public root whatever the row says, so for an unpublished dataset it reads nothing, or writes private
 * data where the bucket policy does not hold it. This test reads the syntax tree of every TypeScript
 * file under `backend/src`, `src`, `shared` and `scripts`. It flattens each expression that builds text
 * (a template, `+`, `.concat()`, `[...].join()`, `join(a, b)`), and fails on:
 *
 * - a storage family right after a value, whichever side the slash is on (`${id}/objects/${key}`,
 *   `${root}objects/`, `join(id, "objects", key)`);
 * - the bare segment as a literal of its own (`"/objects/"`), and a key with the dataset spelled out
 *   (`"nm000132/zarr/index.json"`);
 * - the same in SQL (`dataset_id || '/zarr/'`);
 * - the `prepublish/` segment spelled out.
 *
 * When it fails on yours: take the root from the dataset's row (`storageRootOf` in
 * `backend/src/services/storage-root.ts`), or `publicStorageRoot(id)` for code that is about the public
 * root by definition, and use the module's builder for the family. {@link ALLOWED} is for an expression
 * that is not a dataset storage key at all.
 *
 * What it does NOT catch, and nothing else does either:
 *
 * - a family that is not in the same expression as the value before it: one held in a variable
 *   (`` `${id}/${family}/` ``), passed to a helper (`under(id, "objects")`), or added by a later
 *   statement (`key += "objects/"`). A bare `"objects"` or `"version"` is an ordinary word, so
 *   refusing it everywhere would be mostly false alarms;
 * - text built by `replace`, or by `join` with a separator that is not a literal;
 * - other languages: workflow files, shell and SQL migrations.
 *
 * The branded `StorageRoot` type narrows this only where a function asks for a root. A function that
 * takes a finished key takes any string.
 *
 * CI TIER: unit-pure. Reads the checkout's own source files.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";

const REPO = resolve(import.meta.dir, "..");
const TREES = ["backend/src", "src", "shared", "scripts"];
const MODULE = "shared/storage-location.ts";

const FAMILY = "(?:objects|version|archives|zarr|qa|nemar-derivatives)";
/** Stands for a value in the flattened text of an expression. */
const VALUE = "\u0000";

const HAND_BUILT: readonly RegExp[] = [
  new RegExp(`${VALUE}/?${FAMILY}(?:/|$)`),
  new RegExp(`^/${FAMILY}/?$`),
  new RegExp(`(?:^|[/'"])[a-z]{2}[0-9]{6}/${FAMILY}(?:/|$)`),
  new RegExp(`\\|\\|\\s*'/${FAMILY}(?:/|')`),
  new RegExp(`(?:^|[/'"${VALUE}])prepublish/`),
];

const DATA_PLANE = "a zarr.nemar.org URL, which names a dataset and not where it is stored";
const LOCAL_LAYOUT = "a path in the user's data root, not a storage key";
const LINK_HELP =
  "help or error text naming the link forms the user may pass, not a key the code builds";
const CAPTURE_SCRIPT =
  "a hand-run script that captures test fixtures from the public `<id>/` prefix (where ADR 0194 keeps published datasets), never used by the CLI";

/** The expressions that match and are no dataset storage key, each spelled exactly. */
const ALLOWED: ReadonlyArray<{ file: string; expression: string; why: string }> = [
  {
    file: "backend/src/services/s3.ts",
    expression: "`staging/pr-${prNumber}/${datasetId}/objects`",
    why: "a pull request's staging area, a sibling of the dataset roots",
  },
  {
    file: "backend/src/mcp/index-reader.ts",
    expression: "`${zarrBase}/${datasetId}/zarr/index.json`",
    why: DATA_PLANE,
  },
  {
    file: "backend/src/mcp/index-reader.ts",
    expression:
      "`dataset \"${datasetId}\"'s index.json is ${declaredBytes} bytes, over this server's ${MAX_INDEX_BYTES}-byte inline-parse limit. It is public at ${zarrBase}/${datasetId}/zarr/index.json -- read it directly.`",
    why: DATA_PLANE,
  },
  {
    file: "backend/src/mcp/index-reader.ts",
    expression:
      "`dataset \"${datasetId}\"'s index.json is ${raw.length} bytes, over this server's ${MAX_INDEX_BYTES}-byte inline-parse limit. It is public at ${zarrBase}/${datasetId}/zarr/index.json -- read it directly.`",
    why: DATA_PLANE,
  },
  {
    file: "backend/src/routes/datasets/catalog.ts",
    expression: "`${base}/${datasetId}/zarr/index.json`",
    why: DATA_PLANE,
  },
  {
    file: "backend/src/routes/zarr-data.ts",
    expression: "`/${datasetId}/zarr/`",
    why: "cut out of the data plane's request path",
  },
  {
    file: "backend/src/services/cloudflare.ts",
    expression: "`${base}/${datasetId}/zarr/${name}`",
    why: DATA_PLANE,
  },
  {
    file: "backend/src/services/cloudflare.ts",
    expression: "`${base}/${datasetId}/zarr/${clean}/zarr.json`",
    why: DATA_PLANE,
  },
  {
    file: "backend/src/services/serving-index-staging.ts",
    expression: '`${seam.replace(/\\/+$/, "")}/${encodeURIComponent(datasetId)}/zarr/index.json`',
    why: DATA_PLANE,
  },
  {
    file: "backend/src/services/zarr-catalog.ts",
    expression: "`${base}${row.dataset_id}/zarr/index.json`",
    why: DATA_PLANE,
  },
  {
    file: "backend/src/services/zarr-source-check.ts",
    expression: '`${base.replace(/\\/+$/, "")}/${encodeURIComponent(datasetId)}/zarr/index.json`',
    why: DATA_PLANE,
  },
  {
    file: "src/lib/zarr-engine/source.ts",
    expression: "`${bases.zarrBase}/${datasetId}/zarr/index.json`",
    why: DATA_PLANE,
  },
  {
    file: "src/lib/zarr-copy/layout.ts",
    expression: 'join(datasetDir, "zarr")',
    why: LOCAL_LAYOUT,
  },
  {
    file: "src/lib/zarr-copy/layout.ts",
    expression: 'join(datasetDir, "zarr", version)',
    why: LOCAL_LAYOUT,
  },
  {
    file: "src/lib/zarr-download/run.ts",
    expression: '`${zarrBase.replace(/\\/+$/, "")}/${datasetId}/zarr/index.json`',
    why: DATA_PLANE,
  },
  {
    file: "src/lib/zarr-download/command.ts",
    expression:
      "`Warning: -o puts the copy in ${path}, laid out as a dataset folder (${path}/zarr/<version>/). \\`nemar zarr read\\`, \\`nemar mcp serve\\` and read_window only use copies inside the data root, so they will not see it unless the data root is set to ${parent}, provided the folder is named after the dataset id (${datasetId}).`",
    why: LOCAL_LAYOUT,
  },
  {
    file: "src/lib/mcp/index-source.ts",
    expression: "`${base}/${datasetId}/zarr/index.json`",
    why: DATA_PLANE,
  },
  {
    file: "src/commands/zarr.ts",
    expression:
      "` Downloads the Zarr serving copy of a public dataset into your data root, as <data root>/<id>/zarr/<version>/ (see \\`nemar zarr data-root\\`). Every file arrives through a temporary file, is checked, set read-only and renamed into place, so a file at its final path is whole. Run the same command again to resume. Only one download of a dataset runs per data root. What to download: nemar zarr download nm000104 the whole dataset nemar zarr download nm000104 --subjects sub-01,02 the same filters as \\`nemar dataset download\\` nemar zarr download nm000104 sub-01/eeg a dataset id followed by BIDS paths nemar zarr download s3://nemar/nm000104/zarr/sub-01 or links to the copy (s3://nemar/..., the nemar.s3 and s3.amazonaws.com spellings, or https://zarr.nemar.org/...): a store, a subject or session folder, or a chunk in a store each select the stores they fall in --level0-only leaves out the downsampled views; --no-data fetches metadata only (index.json, the zarr.json files, events.parquet). Where it goes: <data root>/<id>/zarr/<version>/. With -o, X is the dataset folder itself (X/zarr/<version>/), so it cannot be given with --data-root, and \\`nemar zarr read\\` and \\`nemar mcp serve\\` see the copy only if X is named after the dataset and its parent is the data root. -o asks first (--yes without a terminal). A --data-root or environment value applies to this run. Only a --data-root value can be saved, never the variable's: saving it is offered in a terminal, without --yes, when no root is saved yet. A download never narrows the kept selection: what was asked for before stays, and a new run adds to it. --require-complete exits 1 when selected recordings are missing. Versions: the copy is re-converted in place, so a download is of one version and S3 never holds two. Running the same command again resumes the version in progress, and a different selection is added to the recorded one (a level choice only widens: full beats level 0 only). When the dataset has a newer version, a plain re-run or --resume stops and says so; --update downloads the new version into its own folder, hard-linking the recordings whose conversion did not change (checked first; copied where links fail) and fetching the rest, and keeps the old version (marked superseded when it was incomplete). With no filters, --update repeats the selection recorded for the version it moves from. --resume continues the recorded selection only. Old versions are kept unless --update --prune deletes those the new version covers, after showing the space freed and asking (--yes without a terminal). Only one downloader runs per dataset at a time; prune waits behind no one. A downloaded copy is an immutable input: its files are read-only, and tools that process it write their output elsewhere. Verification: --verify-local re-hashes every file on disk against its record (finds damage that kept the size and time); --verify-remote compares every file's ETag with the server's (finds a copy that is intact but out of date). Either one fetches again what fails, then finishes as a normal run. A damaged file that other versions share by hard link is repaired in this version only, and the others are named in a warning. Size and space: the size is bounded from the metadata first. A run that fits and is under 50 GB starts at once. Otherwise the size is estimated and shown; above 50 GB you are asked (with no terminal, --yes is required). A run whose estimate plus 10% does not fit the free space is refused, and --yes does not override that. Chunks the converter never wrote (the server answers 403 for them) are accepted only by narrow compatibility heuristics and read as zeros; the summary counts them. Producer digests, when a store carries them, take precedence. Issue #3020 is the definitive fix of this ambiguity. Exit codes: 0 for complete, partial (unless --require-complete) and declined; 1 for a failed run, a refusal, or partial with --require-complete. Reading a copy while it downloads: a missing chunk reads as zeros. Use the manifest (.nemar/manifest.json): process level 0 of a store only once it is marked level0_complete, and its views only once it is complete.`",
    why: LINK_HELP,
  },
  {
    file: "shared/contract/zarr-links.ts",
    expression:
      '`"${shown(url)}" does not point into <dataset id>/zarr/ (like s3://${ZARR_BUCKET}/nm000104/zarr/sub-01).`',
    why: LINK_HELP,
  },
  {
    file: "scripts/zarr/capture_download_fixture.ts",
    expression: "`https://nemar.s3.us-east-2.amazonaws.com/${datasetId}/zarr/`",
    why: CAPTURE_SCRIPT,
  },
];

function isAllowed(found: { file: string; expression: string }): boolean {
  return ALLOWED.some((a) => a.file === found.file && a.expression === found.expression);
}

interface Flat {
  text: string;
  values: ts.Node[];
}

/**
 * A string-building expression as one text with {@link VALUE} for each part that is not a literal,
 * and those parts; null for any other expression.
 */
function flatten(node: ts.Expression): Flat | null {
  if (ts.isStringLiteralLike(node)) return { text: node.text, values: [] };
  if (ts.isParenthesizedExpression(node)) return flatten(node.expression);
  if (ts.isTemplateExpression(node)) {
    const parts = [node.head.text];
    const values: ts.Node[] = [];
    for (const span of node.templateSpans) {
      const inner = flattenOrValue(span.expression);
      parts.push(inner.text, span.literal.text);
      values.push(...inner.values);
    }
    return { text: parts.join(""), values };
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return joined([node.left, node.right], "");
  }
  if (!ts.isCallExpression(node)) return null;
  const callee = node.expression;
  const args = [...node.arguments];
  if (ts.isPropertyAccessExpression(callee)) {
    const on = callee.expression;
    if (callee.name.text === "concat") return joined([on, ...args], "");
    if (callee.name.text === "join" && ts.isArrayLiteralExpression(on)) {
      const separator = args[0] === undefined ? "," : args[0];
      if (typeof separator !== "string" && !ts.isStringLiteralLike(separator)) return null;
      return joined([...on.elements], typeof separator === "string" ? separator : separator.text);
    }
  }
  // `join(a, b)`, `path.join(a, b)`, `posix.join(a, b)`.
  const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
  if (ts.isIdentifier(name) && name.text === "join" && args.length > 1) return joined(args, "/");
  return null;
}

function flattenOrValue(node: ts.Expression): Flat {
  return flatten(node) ?? { text: VALUE, values: [node] };
}

/** The parts in a row, or null when none of them is text (a sum of numbers, an array concat). */
function joined(nodes: ts.Expression[], separator: string): Flat | null {
  const parts = nodes.map(flattenOrValue);
  if (parts.every((p) => p.text === VALUE)) return null;
  return { text: parts.map((p) => p.text).join(separator), values: parts.flatMap((p) => p.values) };
}

/** Every hand-built key in one source text, as the source of the expression that builds it. */
function handBuiltKeys(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const flat = flatten(node as ts.Expression);
    if (flat === null) {
      ts.forEachChild(node, visit);
      return;
    }
    if (HAND_BUILT.some((re) => re.test(flat.text))) {
      found.push(node.getText(source).replace(/\s+/g, " "));
    }
    // The whole expression is judged once; only its values can hold another one.
    for (const value of flat.values) visit(value);
  };
  visit(source);
  return found;
}

function scanRepository(): Array<{ file: string; expression: string }> {
  const out: Array<{ file: string; expression: string }> = [];
  for (const tree of TREES) {
    for (const path of new Bun.Glob("**/*.{ts,tsx}").scanSync(join(REPO, tree))) {
      const file = `${tree}/${path}`;
      if (file === MODULE || path.includes("node_modules/") || path.endsWith(".d.ts")) continue;
      const text = readFileSync(join(REPO, file), "utf8");
      for (const expression of handBuiltKeys(file, text)) out.push({ file, expression });
    }
  }
  return out;
}

describe("the scan", () => {
  test.each([
    "const k = `${datasetId}/objects/${key}`;",
    "const k = `s3://${bucket}/${row.dataset_id}/version/v${v}.json`;",
    "const k = `${datasetId}/objects`;",
    "const k = `${id}/archives/`;",
    "const k = `${id}/nemar-derivatives/${folder}/`;",
    'const k = id + "/zarr/index.json";',
    'const k = id + "/qa/" + path;',
    'const k = [id, "objects", key].join("/");',
    "const sql = \"SELECT dataset_id || '/objects/' || key FROM t\";",
    "const k = `prepublish/${id}/`;",
    'const k = "prepublish/" + id;',
    // The slash is the value's: `root` ends with one.
    "const k = `${root}objects/${key}`;",
    "const k = `${root}version`;",
    'const k = root + "zarr/index.json";',
    'const family = "/objects/";',
    'const parts = key.split("/zarr/");',
    'const k = join(id, "objects", key);',
    'const k = path.posix.join(id, "version", file);',
    'const k = [root + "archives", file].join("/");',
    'const k = id.concat("/objects/", key);',
    'const k = root.concat("qa/");',
    'const k = id + "/" + "objects" + "/" + key;',
    'const k = "nm000132/objects/" + key;',
    'const k = "s3://nemar/nm000132/zarr/index.json";',
    "const k = `${`${id}/objects`}/${key}`;",
    "const k = f(`${id}/objects/${key}`);",
  ])("catches %s", (text) => {
    expect(handBuiltKeys("planted.ts", text)).toHaveLength(1);
  });

  test.each([
    "const k = objectKey(root, key);",
    "// `${datasetId}/objects/${key}` in a comment",
    "const re = /^\\/annex\\/objects\\//;",
    "const p = `/${datasetId}/${version}/manifest.json`;",
    "const p = `${dir}/versions/${v}`;",
    'const word = location === "prepublish";',
    "const n = count + offset;",
    "const said = `${count} objects`;",
    'const dir = join(gitDir, "annex", "objects");',
    "const all = rows.concat(more);",
    'const said = ["objects", "version"].join(", ");',
    'const path = "../zarr/index.js";',
  ])("leaves %s alone", (text) => {
    expect(handBuiltKeys("planted.ts", text)).toEqual([]);
  });

  // Known limits, stated in the header. A form that starts to be caught moves to the list above.
  test.each([
    "const k = `${id}/${family}/${key}`;",
    'const k = under(id, "objects");',
    'k += "objects/";',
  ])("does not see %s", (text) => {
    expect(handBuiltKeys("planted.ts", text)).toEqual([]);
  });
});

describe("backend/src, src, shared and scripts", () => {
  const found = scanRepository();

  test("build no dataset storage key outside shared/storage-location.ts", () => {
    expect(found.filter((f) => !isAllowed(f))).toEqual([]);
  });

  test("every allowance is still needed", () => {
    expect(
      ALLOWED.filter((a) => !found.some((f) => f.file === a.file && f.expression === a.expression)),
    ).toEqual([]);
  });

  test("an allowance covers its one expression in its one file", () => {
    const { file, expression } = ALLOWED[1];
    expect(isAllowed({ file, expression })).toBe(true);
    expect(isAllowed({ file, expression: "`${id}/zarr/index.json`" })).toBe(false);
    expect(isAllowed({ file: "backend/src/services/manifest.ts", expression })).toBe(false);
  });
});
