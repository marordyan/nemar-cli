/**
 * Drift test between the wire contract (`shared/contract/mcp.ts`) and the
 * registration mirrors (`backend/src/mcp/schemas.ts`) -- epic #1065 phase 2,
 * issue #1294, `.context/mcp-server-design.md` section 12's "tool
 * registration under the two-copy zod split". Both are built on the one zod 4
 * since issue #1316; the mirrors were first written against a separate zod 4
 * copy while the contract was on zod 3.
 *
 * Rather than comparing the two copies' generated JSON Schema documents
 * (which drift on shape even when the ACCEPT/REJECT behavior agrees), this runs one shared table of valid and
 * invalid inputs through BOTH copies via `.safeParse` and asserts identical
 * accept/reject verdicts and, on a shared success, identical parsed values.
 * A field added to one mirror and not the other, or a cap/default/regex
 * that drifts, fails a case here.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  READ_WINDOW_TASTE_MAX_CHANNELS,
  READ_WINDOW_TASTE_MAX_CHANNEL_SAMPLES,
  READ_WINDOW_TASTE_MAX_CHANNEL_SECONDS,
  READ_WINDOW_TASTE_MAX_DURATION_S,
  buildReadRecipe,
  computeProvenanceEnvelope,
  describeDatasetInputSchema,
  describeDatasetOutputSchema,
  getEventsInputSchema,
  getEventsOutputSchema,
  listRecordingsInputSchema,
  listRecordingsOutputSchema,
  provenanceEnvelopeSchema,
  readRecipeHowToSchema,
  readWindowInputSchema,
  readWindowOutputSchema,
  renderOverviewInputSchema,
  renderOverviewOutputSchema,
  searchDatasetsInputSchema,
  searchDatasetsOutputSchema,
} from "../../shared/contract/mcp.js";
import { zarrIndexSchema } from "../../shared/contract/zarr-index.js";
import { FACETS } from "../../shared/facets.js";
import {
  getEventsInputSchema4,
  getEventsOutputSchema4,
  listRecordingsInputSchema4,
  listRecordingsOutputSchema4,
  provenanceEnvelopeSchema4,
  readRecipeHowToSchema4,
  readWindowInputSchema4,
  readWindowOutputSchema4,
  renderOverviewInputSchema4,
  renderOverviewOutputSchema4,
} from "../../shared/mcp/schemas.js";
import v3Fixture from "../../test/fixtures/zarr-index-v3.json";
import {
  describeDatasetInputSchema4,
  describeDatasetOutputSchema4,
  searchDatasetsInputSchema4,
  searchDatasetsOutputSchema4,
} from "../src/mcp/schemas.js";

/** A minimal `.safeParse` caller: the contract schema and its registration
 *  mirror both answer `{ success, data | error }`, so one helper drives both. */
interface SafeParseable {
  safeParse: (input: unknown) => { success: boolean; data?: unknown };
}

function assertParity(
  contract: SafeParseable,
  mirror: SafeParseable,
  input: unknown,
  label: string,
) {
  const rc = contract.safeParse(input);
  const rm = mirror.safeParse(input);
  expect(rc.success, `${label}: contract.success`).toBe(rm.success);
  if (rc.success && rm.success) {
    expect(rm.data, `${label}: parsed value`).toEqual(rc.data);
  }
  // Parity alone is not enough, and the gap was real. A case BOTH copies reject
  // satisfies the check above trivially, so a fixture that is simply invalid --
  // the read_window taste fixture was, for want of a required `filled_ranges` --
  // makes its own case vacuous AND every "field removed, still rejected" case
  // built from it vacuous too, since the base was already rejected. Four cases
  // in this file passed that way, one of them labeled "accepted" while both
  // copies rejected it.
  //
  // So the verdict is asserted, taken from the label by the file's own
  // convention: a case ending "-- rejected" must be rejected, anything else must
  // be accepted.
  // Matches "-- rejected" anywhere after the dashes, since several labels carry
  // a parenthetical reason after it ("-- rejected (must be positive)").
  const expectRejected = /--\s*rejected/.test(label);
  expect(
    rc.success,
    `${label}: expected the schema to ${expectRejected ? "REJECT" : "ACCEPT"}`,
  ).toBe(!expectRejected);
}

describe("searchDatasetsInputSchema parity", () => {
  const cases: Array<[string, unknown]> = [
    ["empty object -- defaults apply", {}],
    ["query only", { query: "motor imagery" }],
    [
      "every optional filter",
      { query: "eeg", modality: "eeg", task: "rest", has_hed: true, has_zarr: true },
    ],
    ["limit at the cap (100)", { limit: 100 }],
    ["limit one past the cap (101) -- rejected", { limit: 101 }],
    ["limit zero -- rejected (must be positive)", { limit: 0 }],
    ["limit negative -- rejected", { limit: -1 }],
    ["non-integer limit -- rejected", { limit: 1.5 }],
    ["unknown top-level key -- passthrough keeps it", { query: "eeg", future_field: "x" }],
    ["wrong type for has_hed -- rejected", { has_hed: "yes" }],
  ];
  for (const [label, input] of cases) {
    test(label, () =>
      assertParity(searchDatasetsInputSchema, searchDatasetsInputSchema4, input, label));
  }
});

// The table above predates #1429, which took search_datasets from six
// parameters to thirty-three, and its "every optional filter" case still named
// five. The zod 4 mirror is what `registerTool` advertises, so it is what the
// model is shown: a type that drifts there (say `recent` becoming a string)
// leaves every test green while the wire starts rejecting what the contract
// accepts. So every parameter gets a valid case and a wrong-type case, and the
// declared key sets are compared directly, because `.passthrough()` makes an
// absent key invisible to an accept/reject case (an undeclared `author` would
// still parse, as an unknown key).
describe("searchDatasetsInputSchema parity: every filter", () => {
  /** The bespoke filters, written out: they have no declared table to derive
   *  from, so this list is the reminder to extend the table below. */
  const BOOLEAN_PARAMS = [
    "has_hed",
    "has_zarr",
    "has_doi",
    "has_zarr_verified",
    "data_complete",
    "include_unknown",
  ];
  const STRING_PARAMS = [
    "query",
    "modality",
    "task",
    "author",
    "license",
    ...FACETS.map((f) => f.queryParam),
  ];
  const NUMBER_PARAMS = ["recent", "limit"];

  test("the two schemas declare the same keys, and exactly the written-out set", () => {
    const keys3 = Object.keys(searchDatasetsInputSchema.shape).sort();
    const keys4 = Object.keys(searchDatasetsInputSchema4.shape).sort();
    expect(keys4).toEqual(keys3);
    expect(keys3).toEqual([...BOOLEAN_PARAMS, ...STRING_PARAMS, ...NUMBER_PARAMS].sort());
  });

  const cases: Array<[string, unknown]> = [];
  for (const name of BOOLEAN_PARAMS) {
    cases.push([`${name}: true`, { [name]: true }]);
    cases.push([`${name}: false`, { [name]: false }]);
    cases.push([`${name}: "yes" -- rejected`, { [name]: "yes" }]);
    cases.push([`${name}: 1 -- rejected`, { [name]: 1 }]);
  }
  for (const name of STRING_PARAMS) {
    cases.push([`${name}: a string`, { [name]: "x" }]);
    cases.push([`${name}: a range string`, { [name]: "10..20" }]);
    cases.push([`${name}: a number -- rejected`, { [name]: 5 }]);
    cases.push([`${name}: true -- rejected`, { [name]: true }]);
  }
  cases.push(
    ["recent: 7", { recent: 7 }],
    ["recent: a numeric string -- rejected", { recent: "7" }],
    ["recent: 0 -- rejected (must be positive)", { recent: 0 }],
    ["recent: -1 -- rejected", { recent: -1 }],
    ["recent: 1.5 -- rejected", { recent: 1.5 }],
    ["limit: a numeric string -- rejected", { limit: "5" }],
    [
      "every filter at once, each with a valid value",
      {
        query: "eeg",
        modality: "eeg",
        task: "rest",
        author: "Lovelace",
        license: "public,attribution",
        recent: 30,
        has_hed: true,
        has_zarr: true,
        has_doi: true,
        has_zarr_verified: true,
        data_complete: true,
        include_unknown: true,
        ...Object.fromEntries(FACETS.map((f) => [f.queryParam, "1..5"])),
        limit: 50,
      },
    ],
  );
  for (const [label, input] of cases) {
    test(label, () =>
      assertParity(searchDatasetsInputSchema, searchDatasetsInputSchema4, input, label));
  }
});

describe("searchDatasetsOutputSchema parity", () => {
  const validHit = {
    dataset_id: "nm000329",
    name: "A Dataset",
    doi: "10.82901/nemar.nm000329",
    license: "CC-BY-NC-ND-4.0",
    modalities: ["eeg"],
    tasks: ["imagery"],
    subject_count: 16,
    has_hed: true,
    has_zarr: true,
  };
  const cases: Array<[string, unknown]> = [
    ["empty results page", { results: [], count: 0, limit: 20 }],
    ["one valid hit", { results: [validHit], count: 1, limit: 20 }],
    [
      "a hit with a malformed dataset_id -- rejected",
      { results: [{ ...validHit, dataset_id: "not-an-id" }], count: 1, limit: 20 },
    ],
    [
      "a hit missing the required has_zarr -- rejected",
      { results: [{ ...validHit, has_zarr: undefined }], count: 1, limit: 20 },
    ],
    ["negative count -- rejected", { results: [], count: -1, limit: 20 }],
    [
      "unknown top-level key -- passthrough keeps it",
      { results: [], count: 0, limit: 20, future_field: "x" },
    ],
    [
      "unknown key nested inside a results[] hit -- passthrough keeps it",
      { results: [{ ...validHit, future_field: "x" }], count: 1, limit: 20 },
    ],
    ["note populated", { results: [], count: 0, limit: 20, note: "the search index is degraded" }],
    ["note explicitly null", { results: [], count: 0, limit: 20, note: null }],
    ["truncated true", { results: [validHit], count: 500, limit: 20, truncated: true }],
  ];
  for (const [label, input] of cases) {
    test(label, () =>
      assertParity(searchDatasetsOutputSchema, searchDatasetsOutputSchema4, input, label));
  }
});

describe("describeDatasetInputSchema parity", () => {
  const cases: Array<[string, unknown]> = [
    ["a valid dataset id", { dataset_id: "nm000329" }],
    ["a malformed dataset id -- rejected", { dataset_id: "not-an-id" }],
    ["an id with too many digits -- rejected", { dataset_id: "nm0003291" }],
    ["an id with an uppercase prefix -- rejected", { dataset_id: "NM000329" }],
    ["missing dataset_id -- rejected", {}],
    [
      "unknown top-level key -- passthrough keeps it",
      { dataset_id: "nm000329", future_field: "x" },
    ],
  ];
  for (const [label, input] of cases) {
    test(label, () =>
      assertParity(describeDatasetInputSchema, describeDatasetInputSchema4, input, label));
  }
});

describe("describeDatasetOutputSchema parity", () => {
  const base = {
    dataset_id: "nm000329",
    name: "A Dataset",
    doi: "10.82901/nemar.nm000329",
    license: "CC-BY-NC-ND-4.0",
    citation: "Someone (2026) A Dataset (v1.0.0). NEMAR. https://doi.org/10.82901/nemar.nm000329",
    cost_hint: {
      next_cheapest_tool: "list_recordings",
      reason: "ready: one cached index parse lists recordings and groups.",
    },
  };
  const cases: Array<[string, unknown]> = [
    ["the minimal required shape (nullable fields as null)", base],
    [
      "every additive field populated",
      {
        ...base,
        modalities: ["eeg"],
        tasks: ["imagery"],
        subject_count: 16,
        has_hed: true,
        hed_version: "8.4.0",
        recording_count: 112,
        total_recording_duration_s: 349602,
        zarr_status: "ready",
        zarr_verify_status: "verified",
        zarr_source_commit: "7172d2d492dad63650f80cdb83352a0e9d4420f7",
        zarr_store_count: 112,
      },
    ],
    ["zarr_status pending", { ...base, zarr_status: "pending" }],
    ["zarr_status an unrecognized value -- rejected", { ...base, zarr_status: "converting" }],
    [
      "cost_hint.next_cheapest_tool an unrecognized tool -- rejected",
      { ...base, cost_hint: { ...base.cost_hint, next_cheapest_tool: "search_datasets" } },
    ],
    [
      "missing citation -- rejected (required, though nullable)",
      (() => {
        const { citation: _citation, ...rest } = base;
        return rest;
      })(),
    ],
    ["malformed dataset_id -- rejected", { ...base, dataset_id: "not-an-id" }],
    ["unknown top-level key -- passthrough keeps it", { ...base, future_field: "x" }],
    [
      "unknown key nested inside cost_hint -- passthrough keeps it",
      { ...base, cost_hint: { ...base.cost_hint, future_field: "x" } },
    ],
  ];
  for (const [label, input] of cases) {
    test(label, () =>
      assertParity(describeDatasetOutputSchema, describeDatasetOutputSchema4, input, label));
  }
});

// ---------------------------------------------------------------------------
// list_recordings (epic #1065 phase 3, issue #1295)
// ---------------------------------------------------------------------------

describe("listRecordingsInputSchema parity", () => {
  const cases: Array<[string, unknown]> = [
    ["dataset_id only -- defaults apply", { dataset_id: "nm000329" }],
    ["malformed dataset id -- rejected", { dataset_id: "not-an-id" }],
    [
      "every optional filter",
      { dataset_id: "nm000329", modality: "eeg", min_duration_s: 10, include_derived: true },
    ],
    ["limit at the cap (500)", { dataset_id: "nm000329", limit: 500 }],
    ["limit one past the cap (501) -- rejected", { dataset_id: "nm000329", limit: 501 }],
    ["negative offset -- rejected", { dataset_id: "nm000329", offset: -1 }],
    [
      "unknown top-level key -- passthrough keeps it",
      { dataset_id: "nm000329", future_field: "x" },
    ],
  ];
  for (const [label, input] of cases) {
    test(label, () =>
      assertParity(listRecordingsInputSchema, listRecordingsInputSchema4, input, label));
  }
});

describe("listRecordingsOutputSchema parity", () => {
  const base = {
    dataset_id: "nm000329",
    source_commit: "7172d2d492dad63650f80cdb83352a0e9d4420f7",
    recordings: [],
    total_count: 0,
    excluded_derived_count: 0,
    limit: 50,
    offset: 0,
    index_format_version: 3,
    discovered_count: 3,
    failure_count: 0,
    pending_count: 0,
    excluded_legacy_non_raw_count: 0,
  };
  const oneRecording = {
    path: "sub-1/eeg/sub-1_task-x_eeg.bdf",
    zarr: "sub-1/eeg/sub-1_task-x_eeg.zarr",
    source_tree: "raw",
    derived: false,
    groups: [{ name: "eeg_250hz", rate: 250, n_channels: 63, n_view_levels: 5 }],
  };
  const cases: Array<[string, unknown]> = [
    ["the minimal required shape", base],
    ["source_commit null -- no usable commit", { ...base, source_commit: null }],
    ["one recording with groups", { ...base, recordings: [oneRecording], total_count: 1 }],
    [
      "a malformed source_commit (not 40-hex) -- rejected",
      { ...base, source_commit: "not-a-commit" },
    ],
    ["note populated", { ...base, note: "legacy index v1: re-conversion pending" }],
    ["unknown top-level key -- passthrough keeps it", { ...base, future_field: "x" }],
    [
      "unknown key nested inside a recording -- passthrough keeps it",
      { ...base, recordings: [{ ...oneRecording, future_field: "x" }] },
    ],
  ];
  for (const [label, input] of cases) {
    test(label, () =>
      assertParity(listRecordingsOutputSchema, listRecordingsOutputSchema4, input, label));
  }
});

// ---------------------------------------------------------------------------
// get_events (epic #1065 phase 3, issue #1295)
// ---------------------------------------------------------------------------

const ONE = { dataset_id: "nm000329", recording: "x.zarr" };
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

describe("getEventsInputSchema parity", () => {
  const cases: Array<[string, unknown]> = [
    [
      "dataset_id + recording only -- defaults apply",
      { dataset_id: "nm000329", recording: "sub-1/eeg/sub-1_task-x_eeg.zarr" },
    ],
    ["with group filter", { dataset_id: "nm000329", recording: "x.zarr", group: "eeg_250hz" }],
    ["limit at the cap (5000)", { dataset_id: "nm000329", recording: "x.zarr", limit: 5000 }],
    [
      "limit one past the cap (5001) -- rejected",
      { dataset_id: "nm000329", recording: "x.zarr", limit: 5001 },
    ],
    ["negative offset -- rejected", { dataset_id: "nm000329", recording: "x.zarr", offset: -1 }],
    ["malformed dataset id -- rejected", { dataset_id: "not-an-id", recording: "x.zarr" }],
    [
      "unknown top-level key -- passthrough keeps it",
      { dataset_id: "nm000329", recording: "x.zarr", future_field: "x" },
    ],
    [
      "where with string and number values, and columns (#1500)",
      {
        dataset_id: "nm000329",
        recording: "x.zarr",
        where: { trial_type: ["left_hand"], value: [1, "2"] },
        columns: ["trial_type", "value"],
      },
    ],
    [
      "where at the column cap (8)",
      { ...ONE, where: Object.fromEntries(range(8).map((i) => [`c${i}`, ["x"]])) },
    ],
    [
      "where one past the column cap (9) -- rejected",
      { ...ONE, where: Object.fromEntries(range(9).map((i) => [`c${i}`, ["x"]])) },
    ],
    ["where naming no column -- rejected", { ...ONE, where: {} }],
    ["where with no values for a column -- rejected", { ...ONE, where: { trial_type: [] } }],
    ["where at the value cap (100)", { ...ONE, where: { value: range(100) } }],
    ["where one past the value cap (101) -- rejected", { ...ONE, where: { value: range(101) } }],
    ["where with a boolean value -- rejected", { ...ONE, where: { value: [true] } }],
    ["where with an empty column name -- rejected", { ...ONE, where: { "": ["x"] } }],
    [
      "where with a 65-character column name -- rejected",
      { ...ONE, where: { ["c".repeat(65)]: ["x"] } },
    ],
    ["columns at the cap (32)", { ...ONE, columns: range(32).map((i) => `c${i}`) }],
    [
      "columns one past the cap (33) -- rejected",
      { ...ONE, columns: range(33).map((i) => `c${i}`) },
    ],
    ["columns empty -- rejected", { ...ONE, columns: [] }],
    ["columns not a list -- rejected", { ...ONE, columns: "trial_type" }],
  ];
  for (const [label, input] of cases) {
    test(label, () => assertParity(getEventsInputSchema, getEventsInputSchema4, input, label));
  }
});

describe("getEventsOutputSchema parity", () => {
  const base = {
    dataset_id: "nm000329",
    recording: "sub-1/eeg/sub-1_task-x_eeg.zarr",
    events: [],
    source: "events_parquet",
    estimated: false,
    total_count: 0,
    limit: 1000,
    offset: 0,
    truncated: false,
  };
  const oneEvent = {
    store_path: "sub-1/eeg/sub-1_task-x_eeg.zarr",
    group_name: "eeg_250hz",
    onset_s: 1.5,
    sample_index: 375,
  };
  const cases: Array<[string, unknown]> = [
    ["the minimal required shape", base],
    ["one event row", { ...base, events: [oneEvent], total_count: 1 }],
    [
      "source_tsv_fallback with estimated true",
      { ...base, source: "events_tsv_fallback", estimated: true },
    ],
    ["an unrecognized source -- rejected", { ...base, source: "made_up" }],
    [
      "a negative sample_index -- rejected",
      { ...base, events: [{ ...oneEvent, sample_index: -1 }] },
    ],
    ["note populated", { ...base, note: "no events file was found" }],
    ["unknown top-level key -- passthrough keeps it", { ...base, future_field: "x" }],
    [
      "unknown key nested inside an event row -- passthrough keeps it (subject/session/etc.)",
      { ...base, events: [{ ...oneEvent, subject: "1", session: "0" }] },
    ],
    [
      "a projected row: the two times and a named column, no store_path or group_name (#1500)",
      {
        ...base,
        events: [{ onset_s: 1.5, sample_index: 375, event_type: "face" }],
        total_count: 1,
      },
    ],
    [
      "a row without onset_s -- rejected",
      { ...base, events: [{ sample_index: 375, trial_type: "stimulus" }] },
    ],
    [
      "a row without sample_index -- rejected",
      { ...base, events: [{ onset_s: 1.5, trial_type: "stimulus" }] },
    ],
    [
      "columns_summary with a listed and an unlisted column",
      {
        ...base,
        columns_summary: [
          {
            name: "trial_type",
            distinct_count: 2,
            null_count: 0,
            values: [
              { value: "left_hand", count: 36 },
              { value: "right_hand", count: 36 },
            ],
          },
          { name: "sample", distinct_count: 72, null_count: 0, values: null },
        ],
      },
    ],
    [
      "columns_summary with a zero count -- rejected",
      {
        ...base,
        columns_summary: [
          { name: "x", distinct_count: 1, null_count: 0, values: [{ value: "a", count: 0 }] },
        ],
      },
    ],
    [
      "columns_summary without values -- rejected (null says unlisted; absent says nothing)",
      { ...base, columns_summary: [{ name: "x", distinct_count: 1, null_count: 0 }] },
    ],
  ];
  for (const [label, input] of cases) {
    test(label, () => assertParity(getEventsOutputSchema, getEventsOutputSchema4, input, label));
  }
});

// ---------------------------------------------------------------------------
// render_overview (epic #1065 phase 3, issue #1295)
// ---------------------------------------------------------------------------

describe("renderOverviewInputSchema parity", () => {
  const cases: Array<[string, unknown]> = [
    [
      "dataset_id + recording only -- defaults apply",
      { dataset_id: "nm000329", recording: "x.zarr" },
    ],
    ["width_px at the cap (4000)", { dataset_id: "nm000329", recording: "x.zarr", width_px: 4000 }],
    [
      "width_px one past the cap (4001) -- rejected",
      { dataset_id: "nm000329", recording: "x.zarr", width_px: 4001 },
    ],
    [
      "width_px zero -- rejected (must be positive)",
      { dataset_id: "nm000329", recording: "x.zarr", width_px: 0 },
    ],
    ["malformed dataset id -- rejected", { dataset_id: "not-an-id", recording: "x.zarr" }],
    [
      "unknown top-level key -- passthrough keeps it",
      { dataset_id: "nm000329", recording: "x.zarr", future_field: "x" },
    ],
  ];
  for (const [label, input] of cases) {
    test(label, () =>
      assertParity(renderOverviewInputSchema, renderOverviewInputSchema4, input, label));
  }
});

describe("renderOverviewOutputSchema parity", () => {
  const base = {
    dataset_id: "nm000329",
    recording: "sub-1/eeg/sub-1_task-x_eeg.zarr",
    group: "eeg_250hz",
    level: 5,
    width_px: 100,
    height_px: 1197,
    mime_type: "image/png",
    columns_read: 135,
    chunks_read: 1,
    bytes_read: 33379,
  };
  const cases: Array<[string, unknown]> = [
    ["the minimal required shape", base],
    ["a cache hit (zero reads)", { ...base, columns_read: 0, chunks_read: 0, bytes_read: 0 }],
    ["an unrecognized mime_type -- rejected", { ...base, mime_type: "image/jpeg" }],
    ["a non-positive level -- rejected", { ...base, level: 0 }],
    ["unknown top-level key -- passthrough keeps it", { ...base, future_field: "x" }],
  ];
  for (const [label, input] of cases) {
    test(label, () =>
      assertParity(renderOverviewOutputSchema, renderOverviewOutputSchema4, input, label));
  }
});

// ---------------------------------------------------------------------------
// provenanceEnvelopeSchema (PR review item 24): the sss-iff-derived
// refinement (ADR 0028) is the exact invariant whose absence on
// recordingSummarySchema caused the item-1 bug (every derived store's
// envelope threw) -- covered here directly, plus embedded in each of the
// three recording-level tools' own output parity below.
// ---------------------------------------------------------------------------

describe("provenanceEnvelopeSchema parity", () => {
  const base = {
    dataset_id: "on003392",
    doi: "10.82901/nemar.on003392",
    license: "CC0",
    citation: "Someone (2026) A Dataset (v1.0.0). NEMAR. https://doi.org/10.82901/nemar.on003392",
    source_commit: "1035360c2cbb5a349cc43a46a58543c5f02a4e38",
    index_etag: null,
    engine_version: "3",
    source_tree: "raw",
    lossy: true,
    dtype: "int16",
    effective_rate_hz: 250,
    source_rate_hz: 2000,
    zarr_verify_status: null,
  };
  const sss = {
    applied: true,
    method: "maxwell_filter",
    calibration: "sub-01_acq-calibration_meg.dat",
    cross_talk: "sub-01_acq-crosstalk_meg.fif",
    mne_version: "1.12.1",
  };
  const cases: Array<[string, unknown]> = [
    ["derived: false, no sss -- accepted", { ...base, derived: false }],
    ["derived: true WITH sss -- accepted", { ...base, derived: true, sss }],
    ["derived: true WITHOUT sss -- rejected by both copies (ADR 0028)", { ...base, derived: true }],
    [
      "derived: false WITH sss -- rejected by both copies (ADR 0028)",
      { ...base, derived: false, sss },
    ],
    [
      "a malformed (non-40-hex) source_commit -- rejected",
      { ...base, derived: false, source_commit: "abc" },
    ],
  ];
  for (const [label, input] of cases) {
    test(label, () =>
      assertParity(provenanceEnvelopeSchema, provenanceEnvelopeSchema4, input, label));
  }
});

describe("units_report.unmatched_examples bound (both mirrors vs the converter)", () => {
  // generate_zarr.py's UNMATCHED_EXAMPLES_MAX is the producer's bound; both
  // zod copies restate it as `.max()`. Read from the converter's source so a
  // change there without the mirrors (or the reverse) fails here.
  const source = readFileSync(
    new URL("../../scripts/zarr/generate_zarr.py", import.meta.url),
    "utf8",
  );
  const match = /^UNMATCHED_EXAMPLES_MAX = (\d+)$/m.exec(source);
  if (!match) throw new Error("UNMATCHED_EXAMPLES_MAX not found in generate_zarr.py");
  const max = Number(match[1]);
  const envelope = (n: number) => ({
    dataset_id: "on003392",
    doi: null,
    license: null,
    citation: null,
    source_commit: "1035360c2cbb5a349cc43a46a58543c5f02a4e38",
    index_etag: null,
    engine_version: "3",
    source_tree: "raw",
    derived: false,
    lossy: true,
    dtype: "int16",
    effective_rate_hz: 250,
    source_rate_hz: 250,
    zarr_verify_status: null,
    units_report: {
      converted: 0,
      unmatched_channels: n,
      unmatched_examples: Array.from({ length: n }, (_, i) => `X${i}`),
    },
  });
  test("exactly the bound is accepted by both copies", () => {
    expect(provenanceEnvelopeSchema.safeParse(envelope(max)).success).toBe(true);
    assertParity(
      provenanceEnvelopeSchema,
      provenanceEnvelopeSchema4,
      envelope(max),
      "at the bound -- accepted",
    );
  });
  test("one past the bound is rejected by both copies", () => {
    expect(provenanceEnvelopeSchema.safeParse(envelope(max + 1)).success).toBe(false);
    assertParity(
      provenanceEnvelopeSchema,
      provenanceEnvelopeSchema4,
      envelope(max + 1),
      "one past the bound -- rejected",
    );
  });
});

describe("units_report.matched_case_only_examples bound (both mirrors vs the converter)", () => {
  // generate_zarr.py's CASE_MATCH_EXAMPLES_MAX bounds how many of biosigio's
  // case-only sidecar matches an index entry names; both zod copies restate
  // it as `.max()`.
  const source = readFileSync(
    new URL("../../scripts/zarr/generate_zarr.py", import.meta.url),
    "utf8",
  );
  const match = /^CASE_MATCH_EXAMPLES_MAX = (\d+)$/m.exec(source);
  if (!match) throw new Error("CASE_MATCH_EXAMPLES_MAX not found in generate_zarr.py");
  const max = Number(match[1]);
  const envelope = (n: number, count = n) => ({
    dataset_id: "on003392",
    doi: null,
    license: null,
    citation: null,
    source_commit: "1035360c2cbb5a349cc43a46a58543c5f02a4e38",
    index_etag: null,
    engine_version: "3",
    source_tree: "raw",
    derived: false,
    lossy: true,
    dtype: "int16",
    effective_rate_hz: 250,
    source_rate_hz: 250,
    zarr_verify_status: null,
    units_report: {
      converted: count,
      unmatched_channels: 0,
      matched_case_only: count,
      matched_case_only_examples: Array.from({ length: n }, (_, i) => `x${i} -> X${i}`),
    },
  });
  test("exactly the bound is accepted by both copies", () => {
    expect(provenanceEnvelopeSchema.safeParse(envelope(max)).success).toBe(true);
    assertParity(
      provenanceEnvelopeSchema,
      provenanceEnvelopeSchema4,
      envelope(max),
      "at the bound -- accepted",
    );
  });
  test("one past the bound is rejected by both copies", () => {
    expect(provenanceEnvelopeSchema.safeParse(envelope(max + 1)).success).toBe(false);
    assertParity(
      provenanceEnvelopeSchema,
      provenanceEnvelopeSchema4,
      envelope(max + 1),
      "one past the bound -- rejected",
    );
  });
  test("a zero count is rejected by both copies (absent when there are none)", () => {
    expect(provenanceEnvelopeSchema.safeParse(envelope(0, 0)).success).toBe(false);
    assertParity(
      provenanceEnvelopeSchema,
      provenanceEnvelopeSchema4,
      envelope(0, 0),
      "matched_case_only: 0 -- rejected",
    );
  });
});

describe("envelope embedded in the three recording-level tools' outputs (item 24)", () => {
  const derivedEnvelope = {
    dataset_id: "on003392",
    doi: "10.82901/nemar.on003392",
    license: "CC0",
    citation: null,
    source_commit: "1035360c2cbb5a349cc43a46a58543c5f02a4e38",
    index_etag: null,
    engine_version: "3",
    source_tree: "raw",
    derived: true,
    sss: {
      applied: true,
      method: "maxwell_filter",
      calibration: "sub-01_acq-calibration_meg.dat",
      cross_talk: "sub-01_acq-crosstalk_meg.fif",
      mne_version: "1.12.1",
    },
    lossy: true,
    dtype: "int16",
    effective_rate_hz: 250,
    source_rate_hz: 2000,
    zarr_verify_status: null,
  };

  test("listRecordingsOutputSchema accepts a derived-store envelope with sss", () => {
    assertParity(
      listRecordingsOutputSchema,
      listRecordingsOutputSchema4,
      {
        dataset_id: "on003392",
        source_commit: "1035360c2cbb5a349cc43a46a58543c5f02a4e38",
        recordings: [],
        total_count: 0,
        excluded_derived_count: 1,
        limit: 50,
        offset: 0,
        index_format_version: 3,
        discovered_count: 1,
        failure_count: 0,
        pending_count: 0,
        excluded_legacy_non_raw_count: 0,
        envelope: derivedEnvelope,
      },
      "listRecordingsOutputSchema with a derived envelope",
    );
  });

  test("getEventsOutputSchema accepts a derived-store envelope with sss", () => {
    assertParity(
      getEventsOutputSchema,
      getEventsOutputSchema4,
      {
        dataset_id: "on003392",
        recording: "sub-01/meg/sub-01_task-localizer_meg.zarr",
        events: [],
        source: "events_tsv_fallback",
        estimated: true,
        total_count: 0,
        limit: 1000,
        offset: 0,
        truncated: false,
        envelope: derivedEnvelope,
      },
      "getEventsOutputSchema with a derived envelope",
    );
  });

  test("renderOverviewOutputSchema accepts a derived-store envelope with sss", () => {
    assertParity(
      renderOverviewOutputSchema,
      renderOverviewOutputSchema4,
      {
        dataset_id: "on003392",
        recording: "sub-01/meg/sub-01_task-localizer_meg.zarr",
        group: "meg_250hz",
        level: 3,
        width_px: 50,
        height_px: 100,
        mime_type: "image/png",
        columns_read: 132,
        chunks_read: 1,
        bytes_read: 1079,
        envelope: derivedEnvelope,
      },
      "renderOverviewOutputSchema with a derived envelope",
    );
  });
});

// ---------------------------------------------------------------------------
// read_window (epic #1065 phase 4, issue #1296)
// ---------------------------------------------------------------------------

describe("readWindowInputSchema parity", () => {
  const base = { dataset_id: "nm000329", recording: "sub-1/eeg/sub-1_task-x_eeg.zarr" };
  const channels64 = Array.from({ length: READ_WINDOW_TASTE_MAX_CHANNELS }, (_, i) => i);

  const cases: Array<[string, unknown]> = [
    ["defaults (recipe mode, taste omitted)", base],
    ["taste without channels -- rejected", { ...base, taste: true, duration_s: 10 }],
    [
      "taste at the duration_s cap (60) -- accepted",
      { ...base, taste: true, duration_s: READ_WINDOW_TASTE_MAX_DURATION_S, channels: [0] },
    ],
    [
      "taste one past the duration_s cap (61) -- rejected",
      { ...base, taste: true, duration_s: READ_WINDOW_TASTE_MAX_DURATION_S + 1, channels: [0] },
    ],
    [
      "taste at the channels cap (64) -- accepted (duration_s 1 keeps the product cap satisfied)",
      { ...base, taste: true, duration_s: 1, channels: channels64 },
    ],
    [
      "taste one past the channels cap (65) -- rejected",
      { ...base, taste: true, duration_s: 1, channels: [...channels64, 64] },
    ],
    [
      // Both hard per-field caps (60 s, 64 channels) at once: the largest
      // channel-seconds product either cap alone allows is exactly
      // READ_WINDOW_TASTE_MAX_CHANNEL_SECONDS (60 x 64 = 3840) -- the product
      // check can therefore never fire on an input that already satisfies
      // both hard caps (there is no way to exceed 3840 without first
      // exceeding one of them). It stays in the schema per the lead's
      // decision (cheap, rate-free, and correct even though now provably
      // redundant given the two hard caps), so this case exercises the
      // boundary it WOULD have guarded, confirming it still accepts there.
      "taste exactly at the channel-seconds product cap (60 x 64) -- accepted",
      { ...base, taste: true, duration_s: READ_WINDOW_TASTE_MAX_DURATION_S, channels: channels64 },
    ],
    ["negative start_s -- rejected", { ...base, start_s: -1 }],
    ["unknown top-level key -- passthrough keeps it", { ...base, future_field: "x" }],
    ["malformed dataset id -- rejected", { ...base, dataset_id: "not-an-id" }],
  ];
  for (const [label, input] of cases) {
    test(label, () => assertParity(readWindowInputSchema, readWindowInputSchema4, input, label));
  }

  test(`READ_WINDOW_TASTE_MAX_CHANNEL_SAMPLES stays ${READ_WINDOW_TASTE_MAX_CHANNEL_SAMPLES} (runtime-only cap; no schema field to test parity on)`, () => {
    // Documents the constant's presence for a reader of this parity file --
    // the cap itself is enforced in read-window.ts after the index read, not
    // by either zod schema (see the contract's own doc comment).
    expect(READ_WINDOW_TASTE_MAX_CHANNEL_SAMPLES).toBe(65_536);
  });

  test("READ_WINDOW_TASTE_MAX_CHANNEL_SECONDS is duration x channels caps multiplied", () => {
    expect(READ_WINDOW_TASTE_MAX_CHANNEL_SECONDS).toBe(
      READ_WINDOW_TASTE_MAX_DURATION_S * READ_WINDOW_TASTE_MAX_CHANNELS,
    );
  });
});

describe("readWindowOutputSchema parity", () => {
  const index = zarrIndexSchema.parse(v3Fixture);
  const store = index.stores[0];
  const group = store.groups?.[0];
  const envelope = computeProvenanceEnvelope({ index, store, group });
  const recipe = buildReadRecipe({ index, store, groupName: "eeg_250hz" });

  const recipeResult = { mode: "recipe" as const, recipe, envelope };
  const tasteResult = {
    mode: "taste" as const,
    start_s: 1,
    duration_s: 2,
    channels: [0, 1],
    sample_rate_hz: 250,
    values: [
      [1, 2],
      [3, 4],
    ],
    recipe,
    chunks_read: 1,
    bytes_read: 512,
    // REQUIRED on both copies, and its absence is what made this whole block
    // vacuous. Non-empty on purpose, so the nested
    // {start_sample,end_sample,start_s,end_s} shape is actually compared.
    filled_ranges: [{ start_sample: 250, end_sample: 500, start_s: 1, end_s: 2 }],
    note: "values are rounded to six significant digits; see recipe for the exact byte-level read",
    envelope,
  };

  const cases: Array<[string, unknown]> = [
    ["a recipe result", recipeResult],
    ["a taste result", tasteResult],
    [
      "a taste result missing recipe -- rejected",
      (() => {
        const { recipe: _recipe, ...rest } = tasteResult;
        return rest;
      })(),
    ],
    [
      "a taste result missing chunks_read -- rejected",
      (() => {
        const { chunks_read: _chunksRead, ...rest } = tasteResult;
        return rest;
      })(),
    ],
    [
      "a taste result missing bytes_read -- rejected",
      (() => {
        const { bytes_read: _bytesRead, ...rest } = tasteResult;
        return rest;
      })(),
    ],
    ["a taste result with note: null", { ...tasteResult, note: null }],
    [
      "a taste result missing filled_ranges -- rejected",
      (() => {
        const { filled_ranges: _filled, ...rest } = tasteResult;
        return rest;
      })(),
    ],
    [
      "a taste result whose filled_ranges entry lacks end_s -- rejected",
      { ...tasteResult, filled_ranges: [{ start_sample: 0, end_sample: 1, start_s: 0 }] },
    ],
    ["a taste result with an EMPTY filled_ranges", { ...tasteResult, filled_ranges: [] }],
    ["an unrecognized mode -- rejected", { mode: "bytes", envelope }],
  ];
  for (const [label, input] of cases) {
    test(label, () => assertParity(readWindowOutputSchema, readWindowOutputSchema4, input, label));
  }
});

/**
 * `how_to` is `.passthrough()` on both copies, which is what makes adding a lane
 * backward compatible -- and also what makes a lane added to one copy and not the other
 * invisible to every accept/reject case above. A snippet the contract computes but the
 * mirror never advertises is a lane the model is not told about, which is the same as
 * not having it (#1457).
 */
describe("read recipe how_to lanes", () => {
  const declaredKeys = (shape: Record<string, unknown>) => Object.keys(shape).sort();

  test("both copies declare the same lanes", () => {
    expect(declaredKeys(readRecipeHowToSchema4.shape)).toEqual(
      declaredKeys(readRecipeHowToSchema.shape as Record<string, unknown>),
    );
  });

  test("the lanes are the three this contract promises", () => {
    // Written out rather than derived from either copy, so agreeing with itself is not
    // enough: a lane dropped from both would otherwise pass the test above.
    expect(declaredKeys(readRecipeHowToSchema4.shape)).toEqual([
      "python_browser",
      "python_zarr",
      "zarrita",
    ]);
  });

  test("every lane the mirror declares carries a description the model reads", () => {
    for (const [name, field] of Object.entries(readRecipeHowToSchema4.shape)) {
      const description = (field as { description?: string }).description;
      expect(description, `${name} has no .describe()`).toBeTruthy();
    }
  });

  test("each description says where that lane runs", () => {
    // Truthiness is not enough. These descriptions are the whole model-facing half of
    // this change, and one reverting to the old text -- "Ready-to-run Python: zarr +
    // anonymous S3, slice, done." -- would still be a non-empty string on the right key
    // while telling the model the browser lane is synchronous zarr over S3.
    const described = (name: string) =>
      (readRecipeHowToSchema4.shape[name] as { description?: string }).description ?? "";

    expect(described("python_zarr")).toContain("NOT usable in a browser");
    expect(described("zarrita")).toContain("TypeScript/JavaScript");
    expect(described("python_browser")).toContain("browser");
    expect(described("python_browser")).toContain("eegprep-lean");
    expect(described("python_browser")).toContain("Async");
    expect(described("python_browser")).not.toBe(described("python_zarr"));
  });
});
