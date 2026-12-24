/**
 * The credited part of the public-upstream batch acknowledgment (ADR 0086, amendment 2026-11-28,
 * owner): recording dates and partial reads of recordings are acknowledged when the dataset credits
 * its upstream in SourceDatasets or its attestation, the lineage read that upstream from its own
 * record, and its license is open. The finding counts below are those of queued screens
 * (dataset ids named); the closed kind table and the credit rule are each mutation-checked.
 *
 * CI TIER: unit-pure. Offline: pure functions only.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FindingKind } from "../shared/identifier-scan";
import {
  FINDING_KINDS,
  type ScreenReport,
  parseScreenReport,
} from "../shared/identifier-screen-report";
import { INCOMPLETE_REASONS } from "../shared/identifier-screen-report";
import type { LineageResult, LineageSource } from "../shared/license-lineage";
import {
  combineAccess,
  dataciteAccessWords,
  figshareAccessWord,
  zenodoAccessWord,
} from "../shared/upstream-access";
import {
  ACK_CREDITED_INCOMPLETE,
  ACK_CREDITED_KINDS,
  ACK_DATE_READERS,
  ACK_ELIGIBLE_KINDS,
  CREDIT_ORIGINS,
  NOT_ELIGIBLE_REASONS,
  type ScreenFacts,
  buildAckReason,
  lineageEligibility,
  screenEligibility,
} from "../shared/upstream-ack";

const HEAD = "88fd47fcb49b3cff4a1cdde8ec472682f87c543b";

function report(o: {
  status?: string;
  kinds: Partial<Record<FindingKind, number>>;
  reasons?: string[];
  byFile?: Partial<Record<FindingKind, number>>;
  flagged?: number;
  /** Per-reader tallies (a version-2 report): files, and how many were read only in part. */
  short?: Record<string, { files: number; partial: number; failed?: number; read?: number }>;
  unscreened?: Record<string, number>;
}): ScreenReport {
  const reasons = o.reasons ?? [];
  const v2 = o.short !== undefined;
  const edf = o.short?.edf;
  return parseScreenReport({
    version: v2 ? 2 : 1,
    scanner: "identifier-scan@68bf651",
    head: HEAD,
    scan: {
      id: "nm000807",
      version: null,
      scanned_at: "2026-11-27T12:00:00.000Z",
      manifest_source: "clone",
      status: o.status ?? "review",
      incomplete: reasons.length > 0,
      incomplete_reasons: reasons,
      files: {
        total: 229,
        edf_bdf: edf?.files ?? 0,
        header_read: edf ? (edf.read ?? edf.files - edf.partial - (edf.failed ?? 0)) : 0,
        header_read_failed: edf?.failed ?? 0,
      },
      findings_by_kind: o.kinds,
      unscreened_formats: o.unscreened ?? { "zip:.set": 31 },
      ...(o.byFile
        ? { edf_bdf_files_by_kind: o.byFile, edf_bdf_files_flagged: o.flagged ?? 1 }
        : {}),
      ...(v2
        ? {
            read_by_format: Object.fromEntries(
              Object.entries(o.short ?? {}).map(([k, t]) => [
                k,
                {
                  files: t.files,
                  read: t.read ?? t.files - t.partial - (t.failed ?? 0),
                  partial: t.partial,
                  failed: t.failed ?? 0,
                },
              ]),
            ),
          }
        : {}),
    },
  });
}

function facts(r: ScreenReport): ScreenFacts {
  return {
    datasetId: "nm000807",
    exempt: false,
    requestStatus: "requested",
    acknowledged: false,
    screenState: r.scan?.status ?? null,
    report: r,
    exclusions: { measured: new Set(["nm000807"]), excluded: new Set<string>() },
  };
}

/** The upstream of nm000807 as the lineage reads it: Zenodo 1419151 through DataCite, CC BY 4.0. */
function zenodo(over: Partial<LineageSource> = {}): LineageSource {
  return {
    id: "10.5281/zenodo.1419151",
    resolver: "datacite",
    resource_type: "Dataset",
    title: null,
    creators: [],
    publisher: null,
    license: "cc-by",
    license_version: "4.0",
    raw: "Creative Commons Attribution 4.0",
    declared_licenses: [],
    evidence_url: "https://api.datacite.org/dois/10.5281/zenodo.1419151",
    status: "resolved",
    origin: "source_datasets",
    outcome: "compatible",
    ...over,
  } as LineageSource;
}

function lineage(outcome: LineageResult["outcome"], sources: LineageSource[]): LineageResult {
  return {
    outcome,
    inputs: { dataset_description: "read", nemar_metadata: "missing", readme: "read" },
    target_license: "cc-by",
    target_license_raw: "CC-BY-4.0",
    sources,
    resolver_version: "license-lineage/9",
    fetched_at: "2026-11-28T00:00:00.000Z",
  } as LineageResult;
}

describe("the closed table of recording dates", () => {
  test("is exactly the acquisition-date kinds the readers parse (FIF's, NIfTI's and MEF3's since ADR 0157)", () => {
    expect([...ACK_CREDITED_KINDS].sort()).toEqual([
      "acq-time-dated",
      "brainvision-segment-date",
      "edf-recording-startdate",
      "edf-startdate",
      "fif-meas-date",
      "mef3-start-date",
      "nifti-dicom-date",
      "nirx-header-date",
      "snirf-measurement-date",
    ]);
  });

  test("holds no free text, no path, no identifier and no unparsed date", () => {
    for (const k of FINDING_KINDS) {
      if (
        /freetext|name|technician|path|identifier|unparsed|nonascii|comment|marker|demographics|age|birth|code|recordnumber|label/.test(
          k,
        )
      ) {
        expect(ACK_CREDITED_KINDS.has(k)).toBe(false);
      }
    }
    expect(ACK_CREDITED_INCOMPLETE.has("json-oversize")).toBe(false);
    expect(ACK_CREDITED_INCOMPLETE.has("text-oversize")).toBe(false);
    expect(ACK_CREDITED_INCOMPLETE.has("history-unread")).toBe(false);
  });

  // Counts of queued screens: nm000657, nm000807, nm000478, nm000497, nm000660 (its date kind).
  const CASES: Array<[string, Partial<Record<FindingKind, number>>, string?]> = [
    ["nm000657", { "image-or-document-file": 6, "snirf-measurement-date": 129 }],
    ["nm000807", { "image-or-document-file": 3, "nirx-header-date": 31 }],
    ["nm000478", { "acq-time-dated": 4 }, "not-screened"],
    [
      "nm000497",
      { "edf-recording-startdate": 15, "edf-startdate": 15 },
      "clean-edf-only-others-unscreened",
    ],
    ["nm000660", { "image-or-document-file": 4, "brainvision-segment-date": 30 }],
  ];
  for (const [id, kinds, status] of CASES) {
    test(`${id}: each recording date is covered, and needs the credit`, () => {
      const e = screenEligibility(facts(report({ kinds, status })));
      expect(e.eligible).toBe(true);
      if (!e.eligible) return;
      expect(e.credited.kinds).toEqual(
        (Object.keys(kinds) as FindingKind[]).filter((k) => !ACK_ELIGIBLE_KINDS.has(k)).sort(),
      );
    });
  }

  test("a local user path, MATLAB free text or a NIRx subject field stays with a person", () => {
    for (const k of [
      "local-user-path",
      "mat-freetext",
      "nirx-subject-freetext",
      "edf-recording-freetext",
    ] as FindingKind[]) {
      // nm000529 (local-user-path), nm000769 (mat-freetext), nm000710 (nirx-subject-freetext).
      const r = report({ kinds: { "image-or-document-file": 4, "nirx-header-date": 96, [k]: 3 } });
      expect(screenEligibility(facts(r))).toEqual({ eligible: false, reason: "finding_kind" });
    }
  });

  test("a partial read of recordings is covered; an oversize sidecar or code file is not", () => {
    // A SNIRF recording past the reader's limit (a date reader).
    const limit = screenEligibility(
      facts(
        report({
          kinds: { "image-or-document-file": 3 },
          reasons: ["limit"],
          short: { snirf: { files: 51, partial: 1 } },
        }),
      ),
    );
    expect(limit).toEqual({ eligible: true, credited: { kinds: [], reasons: ["limit"] } });
    for (const reasons of [["json-oversize"], ["text-oversize"], ["limit", "json-unread"]]) {
      expect(
        screenEligibility(facts(report({ kinds: { "image-or-document-file": 3 }, reasons }))),
      ).toEqual({
        eligible: false,
        reason: "screen_incomplete",
      });
    }
  });

  test("a person field a date reader left unread is person_field_unread, beside any other reason", () => {
    // ADR 0157: never credited, and named apart from screen_incomplete, whose copy says to run
    // the screen again; a re-run reads the same bytes.
    for (const reasons of [
      ["person-field-unread"],
      ["limit", "person-field-unread"],
      ["json-unread", "person-field-unread"],
    ]) {
      const r = report({
        kinds: { "image-or-document-file": 3 },
        reasons,
        short: { snirf: { files: 51, partial: 1 } },
      });
      expect(screenEligibility(facts(r))).toEqual({
        eligible: false,
        reason: "person_field_unread",
      });
    }
  });

  test("an exhausted annotations budget is refused even beside a credited limit", () => {
    expect(NOT_ELIGIBLE_REASONS).toContain("annotations_budget");
    for (const reasons of [["annotations-budget"], ["limit", "annotations-budget"]]) {
      const r = report({
        kinds: { "edf-startdate": 1 },
        reasons,
        short: { edf: { files: 1, partial: 1 } },
      });
      expect(screenEligibility(facts(r))).toEqual({
        eligible: false,
        reason: "annotations_budget",
      });
    }
    const r = report({
      kinds: { "edf-startdate": 1 },
      reasons: ["annotations-budget", "person-field-unread"],
      short: { edf: { files: 1, partial: 1 } },
    });
    expect(screenEligibility(facts(r))).toEqual({
      eligible: false,
      reason: "person_field_unread",
    });
  });

  test("a flagged EDF/BDF file is covered only by its date kinds", () => {
    const dates = report({ kinds: { "edf-startdate": 6 }, byFile: { "edf-startdate": 6 } });
    expect(screenEligibility(facts(dates)).eligible).toBe(true);
    const code = report({ kinds: { "edf-startdate": 6 }, byFile: { "edf-patient-code": 1 } });
    expect(screenEligibility(facts(code))).toEqual({ eligible: false, reason: "finding_kind" });
  });
});

describe("the credit rule", () => {
  const need = { kinds: ["nirx-header-date"] as FindingKind[], reasons: [] };

  test("a source declared in SourceDatasets or the attestation is the credit", () => {
    for (const origin of CREDIT_ORIGINS) {
      const e = lineageEligibility(lineage("compatible", [zenodo({ origin })]), need);
      expect(e.eligible).toBe(true);
    }
  });

  test("a source found only in the README is not credited", () => {
    expect(lineageEligibility(lineage("compatible", [zenodo({ origin: "readme" })]), need)).toEqual(
      {
        eligible: false,
        reason: "lineage_not_credited",
      },
    );
    expect(
      lineageEligibility(lineage("compatible", [zenodo({ origin: "related_identifiers" })]), need),
    ).toEqual({ eligible: false, reason: "lineage_not_credited" });
    // The rule of 2026-11-25 (images, unread formats) still needs no credit.
    expect(lineageEligibility(lineage("compatible", [zenodo({ origin: "readme" })])).eligible).toBe(
      true,
    );
  });

  test("the credited source is the one named, even when a README source comes first", () => {
    const e = lineageEligibility(
      lineage("compatible", [zenodo({ id: "10.5281/zenodo.1", origin: "readme" }), zenodo()]),
      need,
    );
    expect(e.eligible && e.source.id).toBe("10.5281/zenodo.1419151");
  });

  test("an upstream whose license is not open is not eligible, credited or not", () => {
    const nd = zenodo({ license: "cc-by-nc-nd", outcome: "needs_permission" });
    expect(lineageEligibility(lineage("needs_permission", [nd]), need)).toEqual({
      eligible: false,
      reason: "lineage_outcome",
    });
  });

  test("the reason names the upstream, its license, the credit and the kinds", () => {
    const r = report({ kinds: { "image-or-document-file": 3, "nirx-header-date": 31 } });
    expect(buildAckReason(r, zenodo(), 0, need)).toBe(
      "public-upstream: declares upstream 10.5281/zenodo.1419151 (cc-by 4.0, open access), credited in SourceDatasets; not read by NEMAR: zip:.set; acknowledged: nirx-header-date, images/documents; policy https://docs.nemar.org/platform/identifier-screening/#public-upstream-acknowledgment",
    );
    expect(buildAckReason(r, zenodo({ origin: "attestation" }), 0, need)).toContain(
      "credited in the deposit attestation",
    );
  });
});

describe("open access, from the records themselves", () => {
  const LL = join(import.meta.dir, "fixtures/license-lineage");
  const rec = (f: string): unknown => JSON.parse(readFileSync(join(LL, f), "utf-8"));
  const attrs = (f: string): unknown =>
    (rec(f) as { data: { attributes: unknown } }).data.attributes;

  test("Zenodo 1419151: DataCite and Zenodo both say open", () => {
    expect(
      combineAccess([
        ...dataciteAccessWords(attrs("93-datacite-zenodo-1419151.json")),
        zenodoAccessWord(rec("94-zenodo-records-1419151.json")),
      ]),
    ).toBe("open");
  });

  test("figshare 29979727 v1: DataCite says nothing, figshare says open", () => {
    expect(dataciteAccessWords(attrs("95-datacite-figshare-29979727-v1.json"))).toEqual([]);
    const body = rec("96-figshare-article-29979727-v1.json") as Record<string, unknown>;
    expect(combineAccess([figshareAccessWord(body)])).toBe("open");
    expect(combineAccess([figshareAccessWord({ ...body, is_embargoed: true })])).toBe("embargoed");
    expect(combineAccess([figshareAccessWord({ ...body, is_confidential: true })])).toBe(
      "restricted",
    );
  });

  test("Zenodo 5149972 is restricted", () => {
    expect(
      combineAccess([
        ...dataciteAccessWords(attrs("97-datacite-zenodo-5149972-restricted.json")),
        zenodoAccessWord(rec("98-zenodo-records-5149972.json")),
      ]),
    ).toBe("restricted");
  });

  test("Zenodo 1344430: DataCite says embargoed though Zenodo now says open, so it is embargoed", () => {
    expect(zenodoAccessWord(rec("100-zenodo-records-1344430.json"))).toBe("open");
    expect(
      combineAccess([
        ...dataciteAccessWords(attrs("99-datacite-zenodo-1344430-embargoed.json")),
        zenodoAccessWord(rec("100-zenodo-records-1344430.json")),
      ]),
    ).toBe("embargoed");
  });

  test("Dryad bvq83bksg says nothing about access: unknown", () => {
    expect(combineAccess(dataciteAccessWords(attrs("101-datacite-dryad-bvq83bksg.json")))).toBe(
      "unknown",
    );
  });
});

describe("partial reads: date readers only (review round 1)", () => {
  test("the covered reasons and readers are exactly these", () => {
    expect([...ACK_CREDITED_INCOMPLETE].sort()).toEqual([
      "companion-missing",
      "content-absent",
      "external-link",
      "limit",
      "unsupported-datatype",
      "unsupported-filter",
      "unsupported-version",
    ]);
    expect([...ACK_DATE_READERS].sort()).toEqual([
      "brainvision",
      "edf",
      "fif",
      "mef3",
      "nifti",
      "nirx",
      "snirf",
    ]);
  });

  test("every other incomplete reason stays with a person", () => {
    const others = INCOMPLETE_REASONS.filter((r) => !ACK_CREDITED_INCOMPLETE.has(r));
    for (const must of [
      "scans-unread",
      "participants-unread",
      "submodule-unread",
      "deadline",
      "tree-truncated",
      "encrypted",
      "corrupt",
      "edf-headers-unread",
      "edf-headers-sampled",
      "edf-headers-oversize",
      "annotations-budget",
      // A time shortfall or an unread recording can hide a person field of any reader (ADR 0157,
      // lead ruling 2026-12-03).
      "time",
      "recordings-unread",
    ]) {
      expect(others).toContain(must);
    }
    const named: Record<string, string> = {
      "person-field-unread": "person_field_unread",
      "annotations-budget": "annotations_budget",
    };
    for (const reason of others) {
      const r = report({
        kinds: { "image-or-document-file": 3 },
        reasons: [reason],
        short: { snirf: { files: 5, partial: 1 } },
      });
      expect({ reason, e: screenEligibility(facts(r)) }).toEqual({
        reason,
        e: { eligible: false, reason: named[reason] ?? "screen_incomplete" },
      });
    }
  });

  test("a partial read by a reader that carries no date (ZIP, MATLAB, HDF5) is not covered", () => {
    for (const reader of ["zip", "mat", "hdf5", "eeglab", "homer-nirs"]) {
      // Both a date reader and the other fell short: one reader that is not a date reader refuses.
      const r = report({
        kinds: { "image-or-document-file": 3 },
        reasons: ["limit"],
        short: { snirf: { files: 5, partial: 1 }, [reader]: { files: 2, partial: 1 } },
      });
      expect(screenEligibility(facts(r))).toEqual({ eligible: false, reason: "screen_incomplete" });
    }
    // A failed read counts as a shortfall too, and its reason (`recordings-unread`) is never
    // covered (ADR 0157, lead ruling 2026-12-03): a ZIP or a SNIRF that failed refuses.
    const zipFailed = report({
      kinds: { "image-or-document-file": 3 },
      reasons: ["recordings-unread"],
      short: { snirf: { files: 5, partial: 1 }, zip: { files: 2, partial: 0, failed: 1 } },
    });
    expect(screenEligibility(facts(zipFailed))).toEqual({
      eligible: false,
      reason: "screen_incomplete",
    });
    const snirfFailed = report({
      kinds: { "image-or-document-file": 3 },
      reasons: ["recordings-unread"],
      short: { snirf: { files: 5, partial: 0, failed: 1 }, zip: { files: 2, partial: 0 } },
    });
    expect(screenEligibility(facts(snirfFailed))).toEqual({
      eligible: false,
      reason: "screen_incomplete",
    });
    // The same SNIRF read in part under a size limit is covered.
    const snirfLimit = report({
      kinds: { "image-or-document-file": 3 },
      reasons: ["limit"],
      short: { snirf: { files: 5, partial: 1 }, zip: { files: 2, partial: 0 } },
    });
    expect(screenEligibility(facts(snirfLimit))).toEqual({
      eligible: true,
      credited: { kinds: [], reasons: ["limit"] },
    });
    // A tally that leaves files unaccounted for (EDF headers sampled) places nothing.
    const unaccounted = report({
      kinds: { "image-or-document-file": 3 },
      reasons: ["limit"],
      short: { snirf: { files: 5, partial: 1, read: 2 } },
    });
    expect(screenEligibility(facts(unaccounted))).toEqual({
      eligible: false,
      reason: "screen_incomplete",
    });
    // A reason with no tally to place it (a version-1 report) is not covered either.
    const v1 = report({ kinds: { "image-or-document-file": 3 }, reasons: ["limit"] });
    expect(screenEligibility(facts(v1))).toEqual({ eligible: false, reason: "screen_incomplete" });
  });

  test("an unchecked screen whose only gaps are date-reader partials is covered; any other is not", () => {
    const dates = report({
      status: "unchecked",
      kinds: { "nirx-header-date": 12 },
      reasons: ["limit"],
      short: { nirx: { files: 12, partial: 2 } },
    });
    expect(screenEligibility(facts(dates))).toEqual({
      eligible: true,
      credited: { kinds: ["nirx-header-date"], reasons: ["limit"] },
    });
    const zip = report({
      status: "unchecked",
      kinds: { "nirx-header-date": 12 },
      reasons: ["limit"],
      short: { zip: { files: 1, partial: 1 } },
    });
    expect(screenEligibility(facts(zip))).toEqual({ eligible: false, reason: "screen_incomplete" });
  });

  test("a dates-only screen needs no acknowledgment, so a batch records none", () => {
    const r = report({
      status: "dates-only",
      kinds: { "snirf-measurement-date": 3 },
      short: { snirf: { files: 3, partial: 0 } },
      unscreened: {},
    });
    expect(screenEligibility(facts(r))).toEqual({ eligible: false, reason: "screen_state" });
  });

  test("a flagged EDF/BDF file with no header kind to place it is not covered", () => {
    const r = report({ kinds: { "edf-startdate": 6 }, byFile: {}, flagged: 2 });
    expect(screenEligibility(facts(r))).toEqual({ eligible: false, reason: "finding_kind" });
  });
});
