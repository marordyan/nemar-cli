/**
 * NEMAR MCP server wire contract (issue #1293, phase 1 of epic #1065).
 *
 * ADR 0049 (PR #1292; its number is final once it lands on dev; it carries
 * forward the still-valid parts of ADR 0025) fixes the server's shape: a
 * stateless, recipe-first broker on Cloudflare Workers.
 * The Worker never decodes signal data beyond a capped taste; bulk bytes go
 * direct to S3. This file is the zod vocabulary for that shape -- the
 * provenance envelope every RECORDING-level tool response carries (see the
 * section 6.1 comment below for the phase 2 scoping correction), the read
 * recipe `read_window` hands out by default, and one input/output schema
 * pair per tool.
 *
 * `.passthrough()` throughout, matching `shared/contract/dataset.ts`'s
 * lower-bound convention: these schemas assert required fields and their
 * types, so an additive field on either side of the wire never breaks an
 * older consumer.
 *
 * Zero deps beyond zod and this package's own `zarr-index.ts` (extraction-
 * ready for `@nemar/contract`, matching the rest of this directory).
 */

import { z } from "zod";
import { FACETS } from "../facets";
import {
  DATASET_ID_RE,
  SOURCE_COMMIT_RE,
  type ZarrArrayMetadata,
  type ZarrGroup,
  type ZarrIndex,
  type ZarrStore,
  assertSssIffDerived,
  zarrSssSchema,
  zarrUnitsReportSchema,
} from "./zarr-index.js";

// ---------------------------------------------------------------------------
// catalog.json (top-level Zarr discovery front door, #1062)
// ---------------------------------------------------------------------------

/** One row of `GET https://zarr.nemar.org/catalog.json`. Only the fields the
 *  MCP tools read are named; the real document carries more (see
 *  `zarr-catalog.ts`'s producer query) and `.passthrough()` keeps the rest
 *  reachable without widening this schema for every additive column. */
export const zarrCatalogEntrySchema = z
  .object({
    dataset_id: z.string().regex(DATASET_ID_RE),
    name: z.string(),
    doi: z.string().nullable().optional(),
    license: z.string().nullable().optional(),
    modalities: z.array(z.string()).optional(),
    tasks: z.array(z.string()).optional(),
    subject_count: z.number().int().nonnegative().nullable().optional(),
    has_hed: z
      .union([z.literal(0), z.literal(1)])
      .nullable()
      .optional(),
    hed_version: z.string().nullable().optional(),
    store_count: z.number().int().nonnegative().nullable().optional(),
    recording_count: z.number().int().nonnegative().nullable().optional(),
    recordings_unavailable: z.number().int().nonnegative().nullable().optional(),
    total_recording_duration: z.number().nullable().optional(),
    zarr_converted_at: z.string().nullable().optional(),
    zarr_source_commit: z.string().nullable().optional(),
    zarr_errors: z.number().int().nonnegative().nullable().optional(),
    zarr_verify_status: z.enum(["verified", "failed", "unverifiable"]).nullable().optional(),
    zarr_verified_at: z.string().nullable().optional(),
    index_url: z.string().nullable().optional(),
  })
  .passthrough();
export type ZarrCatalogEntry = z.infer<typeof zarrCatalogEntrySchema>;

export const zarrCatalogSchema = z
  .object({
    format: z.literal("nemar-zarr-catalog"),
    format_version: z.number().int(),
    generated_utc: z.string(),
    contract_base: z.string(),
    count: z.number().int().nonnegative(),
    datasets: z.array(zarrCatalogEntrySchema),
  })
  .passthrough();
export type ZarrCatalog = z.infer<typeof zarrCatalogSchema>;

/** The catalog and every D1-backed row carry `has_hed` as `0 | 1 | null`
 *  (`shared/contract/dataset.ts`'s `zeroOneNullable` convention); the MCP
 *  tools answer a boolean. This is the ONE place that conversion lives, so a
 *  phase 2 call site never re-derives `=== 1` by hand. */
export function flagToBoolean(value: 0 | 1 | null | undefined): boolean | null {
  if (value === undefined || value === null) return null;
  return value === 1;
}

// ---------------------------------------------------------------------------
// Citation composition (issue #1064 / #1294) -- a line-for-line TypeScript
// port of `dataset_citation` in `scripts/zarr/generate_zarr.py` (lines 4456
// to 4485), so `describe_dataset` and the Zarr index's own `citation` field
// agree on the exact same string for the same row.
// ---------------------------------------------------------------------------

/** Matches `_CITATION_PUBLISHER` in `scripts/zarr/generate_zarr.py`, and
 *  `publisher` in `backend/src/services/datacite.ts`, shortened to the form
 *  a reference list actually carries. */
const CITATION_PUBLISHER = "NEMAR";

/** The subset of a `datasets` row (or the public `GET /datasets/:id`
 *  response's `dataset` object) {@link composeCitation} reads. Every field
 *  is optional/nullable: a row missing everything but `name` still composes
 *  a (short) citation, and a row missing `name` entirely composes none. */
export interface ComposeCitationInput {
  name?: string | null;
  authors?: string | null;
  concept_doi?: string | null;
  doi?: string | null;
  /** Already the canonical `vX.Y.Z` tag (`toVersionTag`/`withCanonicalLatestVersion`
   *  in `shared/contract/version.ts`) -- this function does not normalize it. */
  latest_version?: string | null;
  created_at?: string | null;
}

/**
 * A ready-to-paste citation string for a dataset, or `null` when the row
 * does not carry enough to make one honestly (no `name`).
 *
 * Port of `dataset_citation(row)` in `scripts/zarr/generate_zarr.py`: every
 * part comes from the public row, and a missing part omits its segment
 * instead of printing an empty one. `doi` prefers `concept_doi`, falling
 * back to `doi` -- each candidate is trimmed BEFORE the fallback check, so a
 * whitespace-only `concept_doi` (e.g. `"  "`, truthy in the Python `or` this
 * ports but not what a human would call "present") correctly falls through
 * to `doi` rather than winning empty; a leading `doi:` prefix (if either
 * ever carries one) is stripped before building the `https://doi.org/...`
 * segment. `created_at`'s year is its first four characters, included only
 * when they are EXACTLY four digits -- stricter than the Python original
 * (`year.isdigit()`, which also accepts a short prefix like `"20"` from a
 * malformed `created_at`); tightening the TypeScript port is deliberate,
 * not a drift from the source of truth, and is a converter-side follow-up
 * to align `dataset_citation` itself, not scope for this file.
 */
export function composeCitation(row: ComposeCitationInput | null | undefined): string | null {
  if (!row || typeof row !== "object") return null;
  const name = (row.name ?? "").trim();
  if (!name) return null;
  const authors = (row.authors ?? "").trim();
  const doi = (row.concept_doi ?? "").trim() || (row.doi ?? "").trim();
  const version = (row.latest_version ?? "").trim();
  const year = (row.created_at ?? "").slice(0, 4);
  const parts: string[] = [];
  if (authors) parts.push(authors);
  if (/^\d{4}$/.test(year)) parts.push(`(${year})`);
  parts.push(`${name}${version ? ` (${version})` : ""}.`);
  parts.push(`${CITATION_PUBLISHER}.`);
  if (doi) parts.push(`https://doi.org/${doi.startsWith("doi:") ? doi.slice(4) : doi}`);
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// Provenance envelope (design doc section 6.1) -- rides RECORDING-level tool
// responses (`list_recordings`, `get_events`, `render_overview`,
// `read_window`; phases 3 and 4), not optional and not only when asked,
// there. Dataset-level tools (`search_datasets`, `describe_dataset`) never
// construct one: they carry `doi`, `license`,
// `citation`, `zarr_status`, `zarr_source_commit` and `zarr_verify_status`
// directly on their own output schema instead -- an index-document read (what
// this envelope is built from) is exactly the cost `describe_dataset` avoids
// (see its schema's doc and `.context/mcp-server-design.md` section 5). Phase 1's
// design doc said "every tool's output includes a provenance envelope"; this is
// the phase 2 correction to that sentence.
// ---------------------------------------------------------------------------

/** The closed set the standing fidelity sweep stamps into `sweep_stamps`
 *  (`services/sweep-stamps.ts`'s `ZARR_VERIFY_STATUS_PATH`). Exported so a
 *  registration mirror (`backend/src/mcp/schemas.ts`) builds its own enum
 *  from this array rather than hand-duplicating the three literals. */
export const ZARR_VERIFY_STATUS_VALUES = ["verified", "failed", "unverifiable"] as const;

/** `has_zarr` (the catalog filter) means converted; this rides separately and
 *  is never a filter default -- a fresh conversion answers `null` here until
 *  the daily fidelity sweep reaches it (ADR 0005: verification is reported,
 *  never a precondition for serving). */
export const zarrVerifyStatusSchema = z.enum(ZARR_VERIFY_STATUS_VALUES).nullable();

/** Where a response's data came from. Set only by a host with a downloaded copy
 *  (`nemar mcp serve`, and the engine's `window` reply to `nemar zarr read`); the hosted server
 *  never sends it. */
export const provenanceSourceSchema = z
  .object({
    kind: z.enum(["local", "remote"]),
    /** The downloaded version that was read (`kind: "local"`). */
    version_id: z.string().optional(),
    data_root: z.string().optional(),
    data_root_source: z.enum(["flag", "env", "config"]).optional(),
    /** True when a check could not be made because the network could not be reached. */
    offline: z.boolean().optional(),
  })
  .passthrough();
export type ProvenanceSource = z.infer<typeof provenanceSourceSchema>;

export const provenanceEnvelopeSchema = z
  .object({
    dataset_id: z.string().regex(DATASET_ID_RE),
    doi: z.string().nullable(),
    license: z.string().nullable(),
    citation: z.string().nullable(),
    source_commit: z.string().regex(SOURCE_COMMIT_RE),
    /** The index.json HTTP response's ETag, when the caller fetched it
     *  through the edge cache and kept the header -- null when unknown, never
     *  fabricated. */
    index_etag: z.string().nullable(),
    engine_version: z.string(),
    source_tree: z.literal("raw"),
    derived: z.boolean(),
    /** Present exactly when `derived` is true (ADR 0028 MEG). */
    sss: zarrSssSchema.optional(),
    /** Every served level-0 array is int16-quantized and rate-capped relative
     *  to the source recording -- there is no lossless path today, so this is
     *  a constant fact about the serving copy, not a per-store measurement
     *  (the honesty layer E4 in the draft ecosystem plan asked for). */
    lossy: z.boolean(),
    /** The LEVEL-0 array's dtype, as read from that array's own metadata
     *  document (`zarr.json`). Null whenever the answering tool did not read
     *  that document, which is the only thing that makes this field knowable.
     *
     *  So in practice only `read_window` ever populates it. `render_overview`
     *  reads the `view/*` pyramid and never `zarr.json`, so it sends null even
     *  though the view arrays it decodes happen to be int16 -- reporting that
     *  would be answering a different question (the view array's dtype) under
     *  the same field name. `list_recordings` and `get_events` read no array at
     *  all.
     *
     *  It deliberately does NOT mean "was read on THIS call": `read_window`
     *  reports the value on a projection-cache hit too, because the dtype is a
     *  fact about the array, and the cache entry came from a real read of that
     *  document. Use `chunks_read`/`bytes_read` to tell a hit from a miss. */
    dtype: z.string().nullable(),
    /** The SERVING rate after the NEMAR modality cap (group.rate). */
    effective_rate_hz: z.number().nullable(),
    /** The recording's own rate before the cap (group.source_rate_hz). */
    source_rate_hz: z.number().nullable(),
    units_report: zarrUnitsReportSchema.nullable().optional(),
    zarr_verify_status: zarrVerifyStatusSchema,
    /** A short caveat the caller should surface verbatim (e.g. "this dataset
     *  has 3 recordings pending conversion"). Null when there is none. */
    note: z.string().nullable().optional(),
    source: provenanceSourceSchema.optional(),
  })
  .passthrough()
  .superRefine(assertSssIffDerived);
export type ProvenanceEnvelope = z.infer<typeof provenanceEnvelopeSchema>;

/** The catalog row is D1-backed and the system of record for `doi` and
 *  `license`: when a row is supplied and carries the key, its value wins EVEN
 *  WHEN NULL. A DOI invalidated in D1 after the last conversion hoisted it
 *  into index.json must not come back from the stale index. The index copy is
 *  consulted only when no catalog row was supplied at all, or the row omits
 *  the key. */
function fromCatalogOrIndex(
  catalogEntry: Pick<ZarrCatalogEntry, "doi" | "license"> | undefined,
  index: Pick<ZarrIndex, "doi" | "license">,
  key: "doi" | "license",
): string | null {
  if (catalogEntry !== undefined && catalogEntry[key] !== undefined) {
    return catalogEntry[key] ?? null;
  }
  return index[key] ?? null;
}

/** Assemble the envelope from an index document, the store it names, and
 *  (optionally) the store's channel group and the dataset's catalog.json
 *  entry. `doi`/`license` come from the catalog row when one is supplied
 *  (see `fromCatalogOrIndex`: its null is authoritative) and from the index's
 *  hoisted copy only when no row is; every other field has exactly one
 *  source. Throws when `derived` and `sss` disagree (ADR 0028). */
export function computeProvenanceEnvelope(input: {
  index: Pick<
    ZarrIndex,
    "dataset_id" | "source_commit" | "engine_version" | "doi" | "license" | "citation"
  >;
  store: Pick<ZarrStore, "source_tree" | "derived" | "sss" | "units_report">;
  group?: Pick<ZarrGroup, "rate" | "source_rate_hz">;
  catalogEntry?: Pick<ZarrCatalogEntry, "doi" | "license" | "zarr_verify_status">;
  indexEtag?: string | null;
  dtype?: string | null;
  note?: string | null;
}): ProvenanceEnvelope {
  const { index, store, group, catalogEntry, indexEtag, dtype, note } = input;
  return provenanceEnvelopeSchema.parse({
    dataset_id: index.dataset_id,
    doi: fromCatalogOrIndex(catalogEntry, index, "doi"),
    license: fromCatalogOrIndex(catalogEntry, index, "license"),
    citation: index.citation ?? null,
    source_commit: index.source_commit,
    index_etag: indexEtag ?? null,
    engine_version: index.engine_version,
    source_tree: store.source_tree,
    derived: store.derived,
    sss: store.sss,
    lossy: true,
    dtype: dtype ?? null,
    effective_rate_hz: group?.rate ?? null,
    source_rate_hz: group?.source_rate_hz ?? null,
    units_report: store.units_report ?? null,
    zarr_verify_status: catalogEntry?.zarr_verify_status ?? null,
    note: note ?? null,
  });
}

// ---------------------------------------------------------------------------
// Read recipe -- the default `read_window` contract (ADR 0049)
// ---------------------------------------------------------------------------

/** A half-open `[start, end)` index range; a backwards range is a bug in the
 *  caller, never something to hand a client as a "recipe". */
const rangeSchema = z
  .object({
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
  })
  .passthrough()
  .refine((v) => v.end >= v.start, { message: "end must be >= start", path: ["end"] });

export const readRecipeHowToSchema = z
  .object({
    /** Python, `zarr` + anonymous S3. **Desktop and high-performance computing
     *  only, never a browser** (E2 in the draft ecosystem plan; eegprep/MNE
     *  consume the array this produces). `zarr.open` is the synchronous API,
     *  which starts an IO thread, and Pyodide's main thread cannot start one:
     *  the failure is `RuntimeError: can't start new thread`, naming neither
     *  zarr nor the browser (OpenScience-Collective/osa#375). Use
     *  `python_browser` there. */
    python_zarr: z.string(),
    /** TypeScript and JavaScript, `zarrita`. Runs in a browser and in Node,
     *  and is this server's own spike decode path. This is the JavaScript
     *  lane rather than *the* browser lane: compute in a browser is Python
     *  (ADR 0049), and `python_browser` is that lane. */
    zarrita: z.string(),
    /** Python in a browser, through `eegprep-lean`'s asynchronous API
     *  (sccn/eegprep, ADR 0069). Asynchronous throughout, because that is the
     *  only thing that works on an event loop that is already running, and it
     *  reads over HTTPS with range requests rather than `s3://`, so it needs
     *  neither s3fs nor aiohttp. At level 0 it leads with `read_window`, which
     *  returns physical units with channel labels, naming the index by this
     *  recipe's `contract_base`; the raw `open_array` read of `array_path`
     *  follows it, and is the only read at a view level (ADR 0071).
     *
     *  Deliberately carries no install line. `eegprep-lean` is not on the
     *  Python Package Index, and the runtime that executes this is where the
     *  version is pinned and installed (the OSA browser execution lockfile);
     *  a snippet that installed it would either fail or silently disagree
     *  with the runtime about which version is running. */
    python_browser: z.string(),
  })
  .passthrough();
export type ReadRecipeHowTo = z.infer<typeof readRecipeHowToSchema>;

export const readRecipeSchema = z
  .object({
    contract_base: z.string(),
    data_base: z.string(),
    s3_uri: z.string(),
    s3_region: z.string(),
    s3_anonymous: z.boolean(),
    /** The store's `zarr` path, relative to contract_base / data_base. */
    zarr: z.string(),
    group: z.string(),
    /** `"0"` for the level-0 signal array, or a positive integer view level. */
    level: z.union([z.literal("0"), z.number().int().positive()]),
    /** Absolute URL: `contract_base` + the path `layout.level0`/`layout.view`
     *  computes, so a caller never has to fill the template itself. */
    array_path: z.string(),
    /** From the array-metadata fetch; null until a caller has made it. */
    dtype: z.string().nullable(),
    codecs: z.array(z.unknown()).optional(),
    chunk_samples: z.number().int().positive().nullable(),
    shard_samples: z.number().int().positive().nullable(),
    n_channels: z.number().int().nonnegative().nullable(),
    sample_slice: rangeSchema.optional(),
    channel_slice: rangeSchema.optional(),
    /** Where to find the physical-units conversion -- `layout.scale_offset`
     *  verbatim, not the scale/offset values themselves (those live in the
     *  level-0 array's own attrs, one more fetch away). */
    scale_offset: z.string(),
    how_to: readRecipeHowToSchema,
    /** Present when the recipe reads a downloaded copy on this machine (`nemar mcp serve`);
     *  `how_to.python_zarr` then reads that path. */
    local: z
      .object({
        /** The store's folder on disk. */
        path: z.string(),
        version_id: z.string(),
        data_root: z.string(),
        data_root_source: z.enum(["flag", "env", "config"]),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
export type ReadRecipe = z.infer<typeof readRecipeSchema>;

const LAYOUT_PLACEHOLDER_RE = /<zarr>|<group>|<L>/g;

/** Fill a `layout` template in ONE pass, so a value substituted for one
 *  placeholder is never re-scanned for another (sequential `replace` calls
 *  would let a `<group>` inside a store path eat the template's own slot).
 *  Throws when the template lacks a placeholder the caller supplied a value
 *  for: a recipe whose URL still carries `<L>` looks valid and fails only at
 *  the fetch, so the failure has to happen here. */
function fillTemplate(
  template: string,
  vars: { zarr: string; group: string; level?: string },
): string {
  const values: Record<string, string> = {
    "<zarr>": vars.zarr,
    "<group>": vars.group,
    "<L>": vars.level ?? "",
  };
  const seen = new Set<string>();
  const filled = template.replace(LAYOUT_PLACEHOLDER_RE, (placeholder) => {
    seen.add(placeholder);
    return values[placeholder];
  });
  const required = ["<zarr>", "<group>", ...(vars.level !== undefined ? ["<L>"] : [])];
  const missing = required.filter((ph) => !seen.has(ph));
  if (missing.length > 0) {
    throw new Error(`layout template "${template}" lacks ${missing.join(", ")}`);
  }
  return filled;
}

function buildHowTo(opts: {
  s3Uri: string;
  contractBase: string;
  relativePath: string;
  datasetId: string;
  storePath: string;
  groupName: string;
  isLevel0: boolean;
  /** The array's folder on disk, when a downloaded copy covers it. */
  localArrayPath?: string;
}): ReadRecipeHowTo {
  // Every value below comes from an index document and is written into code a client
  // may run, so each is a quoted literal from JSON.stringify: its escapes are valid in
  // Python and in JavaScript, and a quote or backslash in a recording's path cannot end
  // the string early.
  const q = (value: string) => JSON.stringify(value);
  const s3Path = q(`${opts.s3Uri}${opts.relativePath}`);
  const httpPath = q(`${opts.contractBase}${opts.relativePath}`);
  const rawRead = [
    `arr = await eegprep_lean.open_array(${httpPath})`,
    "digital = await arr.getitem((slice(None), slice(start_sample, end_sample)))",
    "# physical = digital * scale + offset -- see the recipe's scale_offset field",
  ];
  // Level 0 leads with read_window, which returns physical units with channel labels:
  // the stored counts plot like EEG while being wrong, and nothing raises. The index is
  // named by this recipe's own contract_base, so a dev or staging server's recipe reads
  // that environment. A view level is a downsampled copy that read_window does not read,
  // so there the raw read is the read.
  const pythonBrowser = opts.isLevel0
    ? [
        "import eegprep_lean  # from the runtime's lockfile, not micropip",
        "",
        "# index_url needs eegprep-lean 0.1.0.dev2 or later",
        `index = await eegprep_lean.read_index(${q(opts.datasetId)}, index_url=${q(`${opts.contractBase}index.json`)})`,
        `store = index.store(${q(opts.storePath)})`,
        "window = await eegprep_lean.read_window(",
        `    index, store, group=store.group(${q(opts.groupName)}),`,
        "    start_sample=start_sample, n_samples=end_sample - start_sample,",
        ")",
        "# window.data is in physical units (window.unit), one row per channel in window.labels",
        "# async throughout: the loop is already running, so there is no synchronous form",
        "",
        "# the stored digital counts instead, when those are what you need:",
        ...rawRead,
      ]
    : [
        "import eegprep_lean  # from the runtime's lockfile, not micropip",
        "",
        "# a view level: a downsampled copy, which read_window (level 0 only) does not read",
        ...rawRead,
        "# async throughout: the loop is already running, so there is no synchronous form",
      ];
  const pythonZarr =
    opts.localArrayPath === undefined
      ? [
          `arr = zarr.open(${s3Path}, mode="r", storage_options={"anon": True})`,
          "window = arr[:, start_sample:end_sample]",
          "# desktop and HPC only: zarr.open starts an IO thread, which a browser cannot",
        ]
      : [
          `arr = zarr.open(${q(opts.localArrayPath)}, mode="r")`,
          "window = arr[:, start_sample:end_sample]",
          "# reads the downloaded copy on this machine; no network",
        ];
  return {
    python_zarr: [
      "import zarr",
      "",
      ...pythonZarr,
      "# physical = digital * scale + offset -- see the recipe's scale_offset field",
    ].join("\n"),
    python_browser: pythonBrowser.join("\n"),
    zarrita: [
      'import * as zarr from "zarrita";',
      "",
      `const store = new zarr.FetchStore(${httpPath});`,
      'const arr = await zarr.open.v3(store, { kind: "array" });',
      "const window = await zarr.get(arr, [null, zarr.slice(startSample, endSample)]);",
      "// physical = digital * scale + offset -- see the recipe's scale_offset field",
    ].join("\n"),
  };
}

/**
 * Compute a read recipe from an index document plus the store/group it names
 * -- no probing, per `layout`'s own doc comment. Throws if `groupName` is not
 * one of the store's groups.
 *
 * `arrayMetadata` is the ONE extra fetch (`GET <array_path>/zarr.json`, the
 * array's own Zarr v3 metadata, `zarrArrayMetadataSchema`) a caller makes to
 * fill in `dtype`/`codecs`. Zarr spells it `data_type`; this is the one place
 * it becomes the recipe's `dtype`. Omit it and `dtype` is null and `codecs`
 * absent, which is a valid recipe -- a client that already knows the codec
 * shape (every store uses the same blosc/zstd configuration today) does not
 * have to make that fetch at all.
 */
export function buildReadRecipe(input: {
  index: Pick<
    ZarrIndex,
    | "dataset_id"
    | "contract_base"
    | "data_base"
    | "s3_uri"
    | "s3_region"
    | "s3_anonymous"
    | "layout"
  >;
  store: Pick<ZarrStore, "path" | "zarr" | "groups">;
  groupName: string;
  level?: "0" | number;
  sampleSlice?: { start: number; end: number };
  channelSlice?: { start: number; end: number };
  arrayMetadata?: Pick<ZarrArrayMetadata, "data_type" | "codecs">;
  /** A downloaded version that covers what the recipe reads. */
  local?: {
    versionDir: string;
    /** The store's folder on disk. */
    storePath: string;
    versionId: string;
    dataRoot: string;
    dataRootSource: "flag" | "env" | "config";
  };
}): ReadRecipe {
  const { index, store, groupName, level = "0", sampleSlice, channelSlice, arrayMetadata } = input;
  const local = input.local;
  const group = store.groups?.find((g) => g.name === groupName);
  if (!group) {
    throw new Error(`recording ${store.zarr} has no group named "${groupName}"`);
  }
  const isLevel0 = level === "0" || level === 0;
  const relativePath = isLevel0
    ? fillTemplate(index.layout.level0, { zarr: store.zarr, group: groupName })
    : fillTemplate(index.layout.view, { zarr: store.zarr, group: groupName, level: String(level) });
  const arrayPath = `${index.contract_base}${relativePath}`;

  return readRecipeSchema.parse({
    contract_base: index.contract_base,
    data_base: index.data_base,
    s3_uri: index.s3_uri,
    s3_region: index.s3_region,
    s3_anonymous: index.s3_anonymous,
    zarr: store.zarr,
    group: groupName,
    level: isLevel0 ? "0" : level,
    array_path: arrayPath,
    dtype: arrayMetadata?.data_type ?? null,
    codecs: arrayMetadata?.codecs,
    chunk_samples: group.chunk_samples ?? null,
    shard_samples: group.shard_samples ?? null,
    n_channels: group.n_channels ?? null,
    sample_slice: sampleSlice,
    channel_slice: channelSlice,
    scale_offset: index.layout.scale_offset,
    how_to: buildHowTo({
      s3Uri: index.s3_uri,
      contractBase: index.contract_base,
      relativePath,
      datasetId: index.dataset_id,
      storePath: store.path,
      groupName,
      isLevel0,
      localArrayPath: local && `${local.versionDir}/${relativePath}`,
    }),
    local: local && {
      path: local.storePath,
      version_id: local.versionId,
      data_root: local.dataRoot,
      data_root_source: local.dataRootSource,
    },
  });
}

// ---------------------------------------------------------------------------
// Tool schemas -- one input/output pair per tool, ordered by cost (issue #1065)
// ---------------------------------------------------------------------------

export const MCP_TOOL_NAMES = [
  "search_datasets",
  "describe_dataset",
  "list_recordings",
  "get_events",
  "render_overview",
  "read_window",
] as const;
export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

export const SEARCH_DATASETS_DEFAULT_LIMIT = 20;
export const SEARCH_DATASETS_MAX_LIMIT = 100;

/** Wraps the public catalog: `GET /datasets/search` (`executeDatasetSearch`,
 *  FTS plus Vectorize) when `query` is present, since that route 400s without
 *  `q`, and the plain `GET /datasets` list otherwise. `modality`, `task`,
 *  `has_hed` and `has_zarr` are real server-side filters on both; there is no
 *  participant-count filter server-side today, so none is offered here (a
 *  caller reads `subject_count` off each hit). `has_zarr` filters on the
 *  catalog's converted flag, never `zarr_verify_status` -- see
 *  `zarrVerifyStatusSchema`'s doc. */
/**
 * Every declared facet, as an optional string parameter keyed by its wire
 * `queryParam`.
 *
 * DERIVED, never hand-listed. ADR 0032 makes `shared/facets.ts` the single
 * source of truth for which columns are filterable, and this schema is the one
 * consumer that used to opt out of that: its parameters were written by hand,
 * which is how the NEMAR assistant's prompt ended up instructing the model to
 * call `modality_filter`, a name no schema ever declared. The server accepts
 * unknown arguments and drops them, so that returned unfiltered results wearing
 * the appearance of filtered ones. Generating the parameters from `FACETS`
 * removes that class of bug rather than the one instance, and a new facet
 * reaches MCP callers the day it is declared.
 *
 * Values are strings because that is what `parseFacetFilters` consumes: a range
 * facet takes `10..20`, `64..`, or `..128`; an enum or version facet takes its
 * declared token. The parser validates and throws on anything else, and the
 * tool turns that into an error naming the offending value.
 */
const facetInputShape: Record<string, z.ZodOptional<z.ZodString>> = Object.fromEntries(
  FACETS.map((facet) => [facet.queryParam, z.string().optional()]),
);

/**
 * The catalog filters ADR 0032 deliberately keeps OUT of the facet table:
 * irregular semantics (FTS routing, LIKE-joined lists, derived predicates)
 * with no declared table to generate from, so they are written out here.
 *
 * Declared as a named shape rather than inline in the object below so that
 * {@link SEARCH_DATASETS_NARROWING_FILTERS} can be `Object.keys` of the real
 * schema instead of a second copy of these names.
 *
 * That derived list is what the cap counts against; it is NOT yet what the
 * rest of the surface reads. Three places still spell these names by hand and
 * each needs its own edit when one is added: the sentence in the tool
 * description (`server.ts`, which interpolates only the facet labels), the
 * registration mirror (`backend/src/mcp/schemas.ts`, which carries `.describe()` text
 * the contract does not), and `mcp-search-datasets.unit.test.ts`'s hand-written
 * list. The last of those fails on a mismatch, which is the reminder to do the
 * other two.
 *
 * (`query`, `limit` and `include_unknown` are deliberately NOT here: the first
 * two are not filters at all, and `include_unknown` WIDENS every active facet
 * rather than narrowing, so counting it against a narrowing cap would be
 * wrong.)
 */
const narrowingFilterShape = {
  modality: z.string().optional(),
  task: z.string().optional(),
  has_hed: z.boolean().optional(),
  has_zarr: z.boolean().optional(),
  /** Author name, matched the same way the CLI's `--author` matches. */
  author: z.string().optional(),
  /** Only datasets carrying a DOI, i.e. the citable ones. */
  has_doi: z.boolean().optional(),
  /** A strict narrowing of `has_zarr`: the copy also PASSED the standing
   *  fidelity sweep. A fresh conversion is `has_zarr` without this. */
  has_zarr_verified: z.boolean().optional(),
  /** Only datasets verified data-complete. */
  data_complete: z.boolean().optional(),
  /** Published within this many days. */
  recent: z.number().int().positive().optional(),
  /** License tiers, comma-separated, from the declared vocabulary. */
  license: z.string().optional(),
} as const;

/** The bespoke narrowing filters, derived from the shape that declares them. */
export const SEARCH_DATASETS_NARROWING_FILTERS: readonly string[] =
  Object.keys(narrowingFilterShape);

/**
 * Every parameter of `search_datasets` that NARROWS the result set: the
 * bespoke filters above plus every declared facet, in that order.
 *
 * The one list behind the per-call cap, the generated sentence in the tool
 * description, and the test that checks the count -- none of them re-spells
 * these names.
 */
export const SEARCH_DATASETS_FILTER_PARAMS: readonly string[] = [
  ...SEARCH_DATASETS_NARROWING_FILTERS,
  ...FACETS.map((facet) => facet.queryParam),
];

/**
 * The most narrowing filters one `search_datasets` call may combine.
 *
 * NOT the D1 bound-parameter ceiling, which is already enforced centrally and
 * independently: `assertBoundParamBudget` throws inside
 * `buildDatasetFilterClauses` above `MAX_BOUND_PARAMS` (100), added after
 * #1193 shipped a faceted search that 500'd only on D1. That guard stays the
 * backstop and this cap does not replace it. All thirty filters at their
 * widest put 52 bound parameters on every statement either branch of the tool
 * builds -- around half the ceiling -- and a call setting all thirty was run
 * against the real staging database on both branches without error.
 * `filter-count-matches-clauses.unit.test.ts` pins that measurement, so a
 * facet that moves it shows up in a diff rather than only when the ceiling is
 * reached.
 *
 * What the cap adds is WHERE the refusal happens. Reaching the backstop
 * surfaces as a thrown exception mid-query, which tells a caller nothing it
 * can act on; refusing at the door names the filters it counted and what to
 * drop. Twenty is the declared facet count, so every facet can still be
 * combined in one call; a test pins the cap at no less than `FACETS.length`,
 * so growing the vocabulary forces this number to be revisited rather than
 * quietly making that sentence false.
 *
 * Deliberately NOT applied to `GET /datasets` or the CLI. A person combining
 * every flag they have is doing something reasonable, and they already get a
 * legible failure from `assertBoundParamBudget` if they ever reach it. This is
 * an affordance for a caller that cannot read a stack trace and has to decide
 * what to try next, which is the MCP surface and only it.
 */
export const SEARCH_DATASETS_MAX_FILTERS = 20;

export const searchDatasetsInputSchema = z
  .object({
    query: z.string().optional(),
    ...narrowingFilterShape,
    /** Widen every ACTIVE facet to also admit rows whose column is NULL.
     *  Several facet columns are only partly populated, so a filter's recall
     *  is low by construction rather than by bug (ADR 0032); this is how a
     *  caller sees what a filter is excluding. */
    include_unknown: z.boolean().optional(),
    ...facetInputShape,
    limit: z
      .number()
      .int()
      .positive()
      .max(SEARCH_DATASETS_MAX_LIMIT)
      .default(SEARCH_DATASETS_DEFAULT_LIMIT),
  })
  .passthrough();
export type SearchDatasetsInput = z.infer<typeof searchDatasetsInputSchema>;

export const searchDatasetsHitSchema = z
  .object({
    dataset_id: z.string().regex(DATASET_ID_RE),
    name: z.string(),
    doi: z.string().nullable().optional(),
    license: z.string().nullable().optional(),
    modalities: z.array(z.string()).optional(),
    tasks: z.array(z.string()).optional(),
    subject_count: z.number().int().nullable().optional(),
    /** Boolean here; the catalog row's `0 | 1 | null` goes through
     *  `flagToBoolean`, never an inline `=== 1`. */
    has_hed: z.boolean().nullable().optional(),
    has_zarr: z.boolean(),
  })
  .passthrough();
export type SearchDatasetsHit = z.infer<typeof searchDatasetsHitSchema>;

export const searchDatasetsOutputSchema = z
  .object({
    results: z.array(searchDatasetsHitSchema),
    count: z.number().int().nonnegative(),
    limit: z.number().int(),
    /** A caveat the caller should surface verbatim -- e.g. the search index
     *  degraded to a fallback, or a hit's license/Zarr status could not be
     *  resolved. Null/absent when there is none. */
    note: z.string().nullable().optional(),
    /** True when more rows matched than this response's candidate window
     *  could return (mirrors `executeDatasetSearch`'s own `truncated` on the
     *  `query` path); absent when the tool cannot know (the no-`query`
     *  catalog-list path always answers its own exact `count`, so this is
     *  never set there). */
    truncated: z.boolean().optional(),
  })
  .passthrough();
export type SearchDatasetsOutput = z.infer<typeof searchDatasetsOutputSchema>;

/** Served from the D1 row plus catalog.json (compute-minimization rule,
 *  never from index.json, whose recorded sizes are `INDEX_SIZE_SURVEY` in
 *  backend/src/mcp/index-reader.ts). No signal bytes. */
export const describeDatasetInputSchema = z
  .object({ dataset_id: z.string().regex(DATASET_ID_RE) })
  .passthrough();
export type DescribeDatasetInput = z.infer<typeof describeDatasetInputSchema>;

/** The closed set of tools `describe_dataset`'s `cost_hint.next_cheapest_tool`
 *  may name. Exported for the same hand-duplication reason as
 *  {@link ZARR_VERIFY_STATUS_VALUES}. */
export const NEXT_CHEAPEST_TOOL_VALUES = [
  "list_recordings",
  "get_events",
  "render_overview",
  "read_window",
] as const;

export const describeDatasetCostHintSchema = z
  .object({
    next_cheapest_tool: z.enum(NEXT_CHEAPEST_TOOL_VALUES),
    reason: z.string(),
  })
  .passthrough();

/** The closed set `datasets.zarr_status` holds. Exported for the same
 *  hand-duplication reason as {@link ZARR_VERIFY_STATUS_VALUES}. */
export const ZARR_STATUS_VALUES = ["pending", "ready", "failed"] as const;

export const describeDatasetOutputSchema = z
  .object({
    dataset_id: z.string().regex(DATASET_ID_RE),
    name: z.string(),
    doi: z.string().nullable(),
    license: z.string().nullable(),
    citation: z.string().nullable(),
    modalities: z.array(z.string()).optional(),
    tasks: z.array(z.string()).optional(),
    subject_count: z.number().int().nullable().optional(),
    has_hed: z.boolean().nullable().optional(),
    hed_version: z.string().nullable().optional(),
    recording_count: z.number().int().nullable().optional(),
    total_recording_duration_s: z.number().nullable().optional(),
    zarr_status: z.enum(ZARR_STATUS_VALUES).nullable().optional(),
    zarr_verify_status: zarrVerifyStatusSchema.optional(),
    /** Additive, phase 2 (#1294): the commit the catalog's `zarr_status`/
     *  `zarr_verify_status` verdict was reached against -- present exactly
     *  when the dataset has ever converted (null before a first conversion,
     *  same nullability as `zarr_status` itself). */
    zarr_source_commit: z.string().nullable().optional(),
    /** Additive, phase 2 (#1294): store count backing `zarr_status`, the
     *  same `>0` fact `has_zarr` on `search_datasets` tests for -- surfaced
     *  here too so a caller does not have to re-derive "converted with data"
     *  from `zarr_status` alone. */
    zarr_store_count: z.number().int().nullable().optional(),
    cost_hint: describeDatasetCostHintSchema,
  })
  .passthrough();
export type DescribeDatasetOutput = z.infer<typeof describeDatasetOutputSchema>;

export const LIST_RECORDINGS_DEFAULT_LIMIT = 50;
export const LIST_RECORDINGS_MAX_LIMIT = 500;

/** Parses `index.json` once per (dataset id, source_commit) and caches the
 *  compact projection at the edge -- repeat calls are a cache match plus a
 *  slice (compute-minimization rule). `include_derived` defaults false: a
 *  caller has to opt in to seeing an ADR 0028 SSS-filtered store. */
export const listRecordingsInputSchema = z
  .object({
    dataset_id: z.string().regex(DATASET_ID_RE),
    modality: z.string().optional(),
    min_duration_s: z.number().nonnegative().optional(),
    include_derived: z.boolean().default(false),
    limit: z
      .number()
      .int()
      .positive()
      .max(LIST_RECORDINGS_MAX_LIMIT)
      .default(LIST_RECORDINGS_DEFAULT_LIMIT),
    offset: z.number().int().nonnegative().default(0),
  })
  .passthrough();
export type ListRecordingsInput = z.infer<typeof listRecordingsInputSchema>;

export const recordingGroupSummarySchema = z
  .object({
    name: z.string(),
    modality: z.string().nullable().optional(),
    rate: z.number().nullable().optional(),
    n_channels: z.number().int().nullable().optional(),
    duration_s: z.number().nullable().optional(),
    /** Additive, phase 3 (#1295): how many `view/*` pyramid levels this
     *  group publishes -- null/absent for a v1 group (no pyramid at all) or
     *  a v3 group converted before biosigio 1.2.6 (`n_view_levels: 0`). */
    n_view_levels: z.number().int().nonnegative().nullable().optional(),
    /** Additive, phase 3: the level-0 sample count -- `render_overview`'s
     *  `pickViewLevel` needs the exact figure the pyramid was built from
     *  (`duration_s x rate` can differ by rounding), cached here so a
     *  `list_recordings`/`render_overview` cache hit never has to re-read
     *  `index.json` just to recover it. */
    n_samples: z.number().int().nonnegative().nullable().optional(),
    /** Additive, phase 3: columns per `view/*` chunk (the producer's
     *  `view_chunk_columns`, defaulting to 1024 when absent) -- the chunk
     *  plan `render_overview` computes from it. */
    view_chunk_columns: z.number().int().positive().nullable().optional(),
  })
  .passthrough();
export type RecordingGroupSummary = z.infer<typeof recordingGroupSummarySchema>;

export const recordingSummarySchema = z
  .object({
    path: z.string(),
    zarr: z.string(),
    source_tree: z.literal("raw"),
    derived: z.boolean(),
    groups: z.array(recordingGroupSummarySchema).optional(),
    /** Additive, phase 3 (#1295): the store's own `n_events` (index v3 only;
     *  absent for v1 and for a v3 store the converter never parsed events
     *  for). */
    n_events: z.number().int().nonnegative().optional(),
    /** ADR 0028 Signal-Space Separation record; present exactly when
     *  `derived` is true. Carried here (not just on the provenance
     *  envelope) so `list_recordings`/`get_events`/`render_overview` can
     *  build a store's envelope straight from this cached projection entry
     *  without a second `index.json` read. */
    sss: zarrSssSchema.optional(),
    units_report: zarrUnitsReportSchema.optional(),
  })
  .passthrough()
  .superRefine(assertSssIffDerived);
export type RecordingSummary = z.infer<typeof recordingSummarySchema>;

export const listRecordingsOutputSchema = z
  .object({
    dataset_id: z.string().regex(DATASET_ID_RE),
    /** Additive widening, phase 3 (#1295): null when the index document
     *  carries no usable 40-hex commit (a v1 index with an empty
     *  `source_commit`, e.g. on008083 before #1197). No consumer of the
     *  phase 2 non-nullable shape exists yet, so this widening is safe. */
    source_commit: z.string().regex(SOURCE_COMMIT_RE).nullable(),
    recordings: z.array(recordingSummarySchema),
    total_count: z.number().int().nonnegative(),
    /** How many derived (ADR 0028) stores this call excluded, so the
     *  omission is visible rather than silent (issue #1065's day-one value). */
    excluded_derived_count: z.number().int().nonnegative(),
    limit: z.number().int(),
    offset: z.number().int(),
    /** Additive, phase 3 (#1295): the source index document's own
     *  `format_version` (1, 2, or 3), so a caller can tell a legacy listing
     *  apart from a v3 one without re-deriving it from which fields are
     *  present. */
    index_format_version: z.number().int(),
    /** Additive, phase 3: the v3 index's own coverage counters, verbatim.
     *  Null for a v1/v2 index, which publishes none of them. */
    discovered_count: z.number().int().nonnegative().nullable(),
    failure_count: z.number().int().nonnegative().nullable(),
    pending_count: z.number().int().nonnegative().nullable(),
    /** Additive, phase 3: how many v1 stores under `derivatives/`,
     *  `sourcedata/`, or `code/` this call excluded outright (ADR 0027 is
     *  v3-only, so a legacy index can still carry one) -- always 0 for a v3
     *  index, whose producer already drops these before publishing. */
    excluded_legacy_non_raw_count: z.number().int().nonnegative(),
    /** A short caveat the caller should surface verbatim, e.g. the legacy
     *  index note or an unusable-commit note. Null when none. */
    note: z.string().nullable().optional(),
    /** A dataset-level envelope built from the first listed recording, so a
     *  caller gets one provenance fact set without a second tool call.
     *  Omitted when the page is empty or the index carries no usable commit
     *  -- the per-recording envelope on `get_events`/`render_overview` is
     *  the authoritative one for a specific store. */
    envelope: provenanceEnvelopeSchema.optional(),
  })
  .passthrough();
export type ListRecordingsOutput = z.infer<typeof listRecordingsOutputSchema>;

/** Reads `events.parquet` directly (converter-computed `sample_index`, never
 *  flagged an estimate); falls back to `events.tsv` from `data.nemar.org`
 *  only for a dataset whose index names no `events_parquet`, and flags that
 *  result `estimated: true` -- the fallback's sample index is wrong by a
 *  sub-sample amount wherever source and target rates are not integer
 *  multiples. */
export const GET_EVENTS_DEFAULT_LIMIT = 1000;
export const GET_EVENTS_MAX_LIMIT = 5000;

/** Bounds on `get_events`' `where` and `columns` (#1500). */
export const GET_EVENTS_MAX_WHERE_COLUMNS = 8;
export const GET_EVENTS_MAX_WHERE_VALUES = 100;
export const GET_EVENTS_MAX_COLUMNS = 32;
/** `columns_summary` lists a column's values only when it has at most this many
 *  distinct values, each at most `GET_EVENTS_SUMMARY_MAX_VALUE_CHARS` long: the
 *  summary is on every answer, so a column of per-event strings (`sample`, a HED
 *  annotation) is counted, never spelled out. */
export const GET_EVENTS_SUMMARY_MAX_VALUES = 50;
export const GET_EVENTS_SUMMARY_MAX_VALUE_CHARS = 100;

const eventColumnNameSchema = z.string().min(1).max(64);

export const getEventsInputSchema = z
  .object({
    dataset_id: z.string().regex(DATASET_ID_RE),
    /** A store's `path` or `zarr` -- either identifies the recording. */
    recording: z.string(),
    group: z.string().optional(),
    /** Additive, phase 3 (#1295): pages a large dataset's event rows the
     *  same way `list_recordings` pages recordings. */
    limit: z.number().int().positive().max(GET_EVENTS_MAX_LIMIT).default(GET_EVENTS_DEFAULT_LIMIT),
    offset: z.number().int().nonnegative().default(0),
    /** Additive (#1500): keep a row only when, for every column named, its value
     *  compared as a string is one of those listed. A column the recording's
     *  events do not have is refused, never answered with an empty list. */
    where: z
      .record(
        eventColumnNameSchema,
        z
          .array(z.union([z.string(), z.number()]))
          .min(1)
          .max(GET_EVENTS_MAX_WHERE_VALUES),
      )
      .refine(
        (w) => {
          const n = Object.keys(w).length;
          return n >= 1 && n <= GET_EVENTS_MAX_WHERE_COLUMNS;
        },
        { message: `where names 1 to ${GET_EVENTS_MAX_WHERE_COLUMNS} columns` },
      )
      .optional(),
    /** Additive (#1500): return only these columns. `onset_s` and `sample_index`
     *  always come back; an event without its time is not usable. */
    columns: z.array(eventColumnNameSchema).min(1).max(GET_EVENTS_MAX_COLUMNS).optional(),
  })
  .passthrough();
export type GetEventsInput = z.infer<typeof getEventsInputSchema>;

export const eventRowSchema = z
  .object({
    store_path: z.string(),
    group_name: z.string(),
    onset_s: z.number(),
    duration_s: z.number().nullable().optional(),
    sample_index: z.number().int().nonnegative(),
    trial_type: z.string().nullable().optional(),
    value: z.union([z.string(), z.number()]).nullable().optional(),
    hed: z.string().nullable().optional(),
  })
  .passthrough();
export type EventRow = z.infer<typeof eventRowSchema>;

/** A row as `get_events` answers it: every column, or with `columns` only
 *  `onset_s`, `sample_index` and the columns named (#1500). The cache and the
 *  parquet read still validate each row against the full `eventRowSchema`. */
export const eventRowOutputSchema = eventRowSchema
  .partial()
  .required({ onset_s: true, sample_index: true });
export type EventRowOutput = z.infer<typeof eventRowOutputSchema>;

/** One column of a recording's events, as `columns_summary` describes it. */
export const eventColumnSummarySchema = z
  .object({
    name: z.string(),
    distinct_count: z.number().int().nonnegative(),
    null_count: z.number().int().nonnegative(),
    /** Each distinct value (as a string) and how many rows hold it, most common
     *  first. Null when the column has more than `GET_EVENTS_SUMMARY_MAX_VALUES`
     *  distinct values or one longer than `GET_EVENTS_SUMMARY_MAX_VALUE_CHARS`. */
    values: z
      .array(z.object({ value: z.string(), count: z.number().int().positive() }).passthrough())
      .nullable(),
  })
  .passthrough();
export type EventColumnSummary = z.infer<typeof eventColumnSummarySchema>;

export const getEventsOutputSchema = z
  .object({
    dataset_id: z.string().regex(DATASET_ID_RE),
    recording: z.string(),
    events: z.array(eventRowOutputSchema),
    source: z.enum(["events_parquet", "events_tsv_fallback"]),
    estimated: z.boolean(),
    /** Additive, phase 3: pagination facts mirroring `list_recordings`'.
     *  `total_count` is the recording's full row count before paging. */
    total_count: z.number().int().nonnegative(),
    limit: z.number().int(),
    offset: z.number().int(),
    /** True when `offset + events.length < total_count`. */
    truncated: z.boolean(),
    /** A short caveat, e.g. "no events file found next to this recording"
     *  (the fallback's clean-404 case). Null when there is none. */
    note: z.string().nullable().optional(),
    /** Additive (#1500): every column of the recording's events for the group
     *  answered, except `onset_s` and `sample_index` (a new value on every row) and
     *  `store_path` and `group_name` (named by the request), computed BEFORE
     *  `where`, so it says what a filter can ask for. `total_count` counts after
     *  `where`. */
    columns_summary: z.array(eventColumnSummarySchema).optional(),
    envelope: provenanceEnvelopeSchema.optional(),
  })
  .passthrough();
export type GetEventsOutput = z.infer<typeof getEventsOutputSchema>;

export const RENDER_OVERVIEW_DEFAULT_WIDTH_PX = 800;
export const RENDER_OVERVIEW_MAX_WIDTH_PX = 4000;

/** Reads the `view/*` min-max pyramid, never level 0, and picks the smallest
 *  view level satisfying `width_px` -- cheap by construction (kilobytes). */
export const renderOverviewInputSchema = z
  .object({
    dataset_id: z.string().regex(DATASET_ID_RE),
    recording: z.string(),
    group: z.string().optional(),
    width_px: z
      .number()
      .int()
      .positive()
      .max(RENDER_OVERVIEW_MAX_WIDTH_PX)
      .default(RENDER_OVERVIEW_DEFAULT_WIDTH_PX),
  })
  .passthrough();
export type RenderOverviewInput = z.infer<typeof renderOverviewInputSchema>;

/** Metadata alongside the MCP `image` content block the tool actually
 *  returns -- the PNG bytes ride in the response's `content` array (base64,
 *  per the SDK's `{ type: "image", data, mimeType }` shape), not here. */
export const renderOverviewOutputSchema = z
  .object({
    dataset_id: z.string().regex(DATASET_ID_RE),
    recording: z.string(),
    group: z.string(),
    level: z.number().int().positive(),
    width_px: z.number().int().positive(),
    height_px: z.number().int().positive(),
    mime_type: z.literal("image/png"),
    /** Additive, phase 3 (#1295): how many pyramid columns were decoded to
     *  build this image, before downsampling to `width_px` buckets. */
    columns_read: z.number().int().nonnegative(),
    /** Additive, phase 3: how many `view/<L>/c/0/0/<k>` chunk objects were
     *  fetched -- 1 on a cache hit is impossible (a hit skips fetch
     *  entirely), so this is 0 on a cache hit and >=1 on a miss. */
    chunks_read: z.number().int().nonnegative(),
    /** Additive, phase 3: total upstream bytes fetched for those chunks
     *  (0 on a cache hit). Mirrors the metrics outcome's `upstreamBytes`. */
    bytes_read: z.number().int().nonnegative(),
    envelope: provenanceEnvelopeSchema.optional(),
  })
  .passthrough();
export type RenderOverviewOutput = z.infer<typeof renderOverviewOutputSchema>;

/** Hard cap on the opt-in taste: at most this many channel-seconds
 *  (`duration_s x channels.length`) may be decoded inline. Chosen from the
 *  issue's own "something like 60 s times 64 channels" note -- the point at
 *  which a 176 s outer shard read starts costing real Worker memory (ADR
 *  0049 / the isolate ceiling discussion). A taste therefore REQUIRES
 *  `channels`: the schema cannot know a recording's channel count, and a
 *  MEG store in the live catalog has 320, so "omitted means all" would let a
 *  request five times over the cap through. Past the cap, `read_window`
 *  never truncates silently: the input is rejected with a message that names
 *  the cap and points the caller at the recipe (omit `taste`). */
export const READ_WINDOW_TASTE_MAX_DURATION_S = 60;
export const READ_WINDOW_TASTE_MAX_CHANNELS = 64;
export const READ_WINDOW_TASTE_MAX_CHANNEL_SECONDS =
  READ_WINDOW_TASTE_MAX_DURATION_S * READ_WINDOW_TASTE_MAX_CHANNELS;

/**
 * Phase 4 (issue #1296) correction to the phase 1 cap above: measured
 * against the real sharded geometry, `duration_s x channels.length` bounds
 * neither bytes moved nor response size. `duration_s` alone determines chunk
 * fanout (an inner chunk always spans every channel, so a taste of one
 * channel still decodes all of them), and the RESPONSE is what
 * `channels.length x n_samples` actually bounds -- so both
 * {@link READ_WINDOW_TASTE_MAX_DURATION_S} and
 * {@link READ_WINDOW_TASTE_MAX_CHANNELS} become HARD per-field caps (below,
 * inside the taste branch of `readWindowInputSchema`'s `superRefine`),
 * alongside this new product cap. `READ_WINDOW_TASTE_MAX_CHANNEL_SAMPLES`
 * cannot be schema-enforced -- the schema does not know a group's sample
 * rate, so it cannot turn `duration_s` into a sample count -- and is instead
 * checked by `read-window.ts` AFTER the index read, once the group's rate is
 * known. 65,536 values round-tripped at six significant digits is under
 * about 900 KB; at 250 Hz it buys 64 channels x 4 s or 8 channels x 32 s, at
 * 1000 Hz (the modality-rate ceiling) 2 channels x 32 s. A taste is a
 * sanity check on the numbers, not an analysis window, and the tool error
 * this cap produces says so. */
export const READ_WINDOW_TASTE_MAX_CHANNEL_SAMPLES = 65_536;

/**
 * Field-level sanity ceilings for the RECIPE path (`taste: false`, the
 * default), which never decodes anything -- these exist only to reject a
 * garbage request early, not to bound cost. They are deliberately far above
 * {@link READ_WINDOW_TASTE_MAX_DURATION_S} / {@link READ_WINDOW_TASTE_MAX_CHANNELS}:
 * pinning `duration_s`'s or `channels`' own `.max()` to the taste cap would
 * make the combined channel-seconds check below unreachable (any input that
 * satisfies both individual maxes already satisfies their product), which is
 * exactly the bug the mutation check for this file caught -- disabling the
 * `superRefine` body left every existing test green, because the two field
 * maxes were already doing 100% of the rejecting.
 */
export const RECIPE_SANITY_MAX_DURATION_S = 24 * 60 * 60;
export const RECIPE_SANITY_MAX_CHANNELS = 4096;

/** `read_window` returns a recipe by default (`taste: false`, the documented
 *  default). Setting `taste: true` asks for inline decoded values instead,
 *  and is rejected once `duration_s x channels.length` exceeds
 *  {@link READ_WINDOW_TASTE_MAX_CHANNEL_SECONDS} -- the recipe path has no
 *  such limit, because it never touches the Worker's memory budget; only the
 *  generous sanity ceilings above apply to it. */
export const readWindowInputSchema = z
  .object({
    dataset_id: z.string().regex(DATASET_ID_RE),
    recording: z.string(),
    group: z.string().optional(),
    start_s: z.number().nonnegative().default(0),
    duration_s: z.number().positive().max(RECIPE_SANITY_MAX_DURATION_S).default(10),
    channels: z.array(z.number().int().nonnegative()).max(RECIPE_SANITY_MAX_CHANNELS).optional(),
    taste: z.boolean().default(false),
  })
  .passthrough()
  .superRefine((val, ctx) => {
    if (!val.taste) return;
    // An EMPTY array is not `undefined` -- it used to slip past this guard
    // (and both hard caps below: `0 > 64` is false, `duration_s * 0` is
    // always under the product cap), reaching the tool with nothing to
    // decode. `buildReadRecipe`'s `channelSlice` then computed
    // `Math.min(...[])` / `Math.max(...[])` (`Infinity`/`-Infinity`) and
    // threw a raw ZodError past `withToolMetrics`, AFTER a real upstream
    // Range read had already been issued -- found by review, reproduced
    // against this repo's own test harness.
    if (!val.channels || val.channels.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "taste requires channels: name the channel indices you want " +
          "(list_recordings reports each group's n_channels), or omit taste for a recipe",
        path: ["channels"],
      });
      return;
    }
    // Phase 4 (issue #1296): two HARD per-field caps, in addition to the
    // channel-seconds product check below -- neither the raw shard-read cost
    // (bounded by duration_s alone) nor the response size (bounded by
    // channels.length x n_samples) is a product of the two fields, so a cap
    // on their product alone under-constrains either one taken to its
    // extreme (see READ_WINDOW_TASTE_MAX_CHANNEL_SAMPLES's doc). These stay
    // INSIDE the taste branch, never promoted to the fields' own `.max()`
    // (which would also constrain the recipe path) -- the exact distinction
    // the mutation-check note above already explains for the product check.
    if (val.duration_s > READ_WINDOW_TASTE_MAX_DURATION_S) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `taste duration_s (${val.duration_s}) exceeds the ${READ_WINDOW_TASTE_MAX_DURATION_S} s cap; omit taste for a recipe instead`,
        path: ["duration_s"],
      });
    }
    if (val.channels.length > READ_WINDOW_TASTE_MAX_CHANNELS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `taste channels (${val.channels.length}) exceeds the ${READ_WINDOW_TASTE_MAX_CHANNELS}-channel cap; omit taste for a recipe instead`,
        path: ["channels"],
      });
    }
    const channelSeconds = val.duration_s * val.channels.length;
    if (channelSeconds > READ_WINDOW_TASTE_MAX_CHANNEL_SECONDS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          `taste exceeds the cap of ${READ_WINDOW_TASTE_MAX_CHANNEL_SECONDS} channel-seconds ` +
          `(duration_s x channels = ${channelSeconds}); omit taste for a recipe instead`,
        path: ["duration_s"],
      });
    }
  });
export type ReadWindowInput = z.infer<typeof readWindowInputSchema>;

export const readWindowRecipeResultSchema = z
  .object({
    mode: z.literal("recipe"),
    recipe: readRecipeSchema,
    envelope: provenanceEnvelopeSchema,
  })
  .passthrough();

export const readWindowTasteResultSchema = z
  .object({
    mode: z.literal("taste"),
    start_s: z.number(),
    duration_s: z.number(),
    channels: z.array(z.number().int()),
    sample_rate_hz: z.number(),
    /** `[channel][sample]`, already scaled to physical units, rounded to six
     *  significant digits (`note` says so). */
    values: z.array(z.array(z.number())),
    /** The exact read this taste performed -- the array-metadata fetch this
     *  taste already made means `dtype`/`codecs` come for free,
     *  so a taste response carries a fully-populated recipe, not just
     *  decoded numbers. */
    recipe: readRecipeSchema,
    /** How many inner chunks were actually fetched and decoded (an absent,
     *  fill-valued chunk contributes 0 -- nothing was read for it). */
    chunks_read: z.number().int().nonnegative(),
    /** TOTAL upstream bytes fetched for this call: the array-metadata GET
     *  (a plain full GET, not a Range read -- 0 when it was a cache hit)
     *  plus every shard-footer Range read plus every inner-chunk Range
     *  read (each individually 0 on a cache hit). Not exclusively
     *  Range-read bytes -- the array-metadata fetch is the one full GET
     *  folded into this same total. */
    bytes_read: z.number().int().nonnegative(),
    /** Every GLOBAL sample span (in both sample and second form, clipped to
     *  this window) that had no stored inner chunk and was fill-substituted
     *  with the channel's own baseline `offset[channel]` (digital 0) rather
     *  than read from a real recorded chunk (ADR 0005: partial data is
     *  reported, never silently substituted -- a fill value is otherwise
     *  indistinguishable from real near-flat signal). Always an array, even
     *  when empty -- a caller must not have to distinguish "no gaps" from
     *  "this build does not report gaps". */
    filled_ranges: z.array(
      z
        .object({
          start_sample: z.number().int().nonnegative(),
          end_sample: z.number().int().nonnegative(),
          start_s: z.number(),
          end_s: z.number(),
        })
        .passthrough(),
    ),
    note: z.string().nullable().optional(),
    envelope: provenanceEnvelopeSchema,
  })
  .passthrough();

export const readWindowOutputSchema = z.discriminatedUnion("mode", [
  readWindowRecipeResultSchema,
  readWindowTasteResultSchema,
]);
export type ReadWindowOutput = z.infer<typeof readWindowOutputSchema>;
