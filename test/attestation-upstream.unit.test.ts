import { describe, expect, test } from "bun:test";
import {
  ATTESTATION_UPSTREAM_MAX,
  attestationUpstreamDecision,
  upstreamSourceDerivedLine,
} from "../shared/attestation-upstream";
import { extractSources, refKey } from "../shared/license-lineage";

const VERSIONED = "10.5281/zenodo.11048929";
const DATAVERSE = "10.7910/DVN/SG9TMD";
const DRYAD = "10.5061/dryad.abc12";
const attestation = (upstream_source?: string, deposit_type = "redistribution") =>
  JSON.stringify({ deposit_type, upstream_source });
const describeSources = (...SourceDatasets: Record<string, unknown>[]) => ({ SourceDatasets });

function expectSet(
  previous: string | null,
  current: string,
  description: Record<string, unknown>,
  stored = previous ?? undefined,
): void {
  expect(attestationUpstreamDecision(attestation(stored), JSON.stringify(description))).toEqual({
    kind: "set",
    previous,
    current,
  });
  const readBack = (attestationUpstreamSource: string | null) =>
    extractSources({
      datasetDescription: description,
      relatedIdentifiers: null,
      attestationUpstreamSource,
      readme: null,
    }).refs.map(refKey);
  expect(readBack(current)).toEqual(readBack(null));
}

describe("attestation upstream decision", () => {
  test("replaces a concept DOI with the declared version DOI", () => {
    expectSet("10.5281/zenodo.11048928", VERSIONED, describeSources({ DOI: VERSIONED }));
  });

  test("replaces a DOI with a query suffix and keeps the declared case", () => {
    expectSet(
      `${DATAVERSE}&version=2.0`,
      DATAVERSE,
      describeSources({ DOI: DATAVERSE, Version: "2.0" }),
    );
  });

  test("replaces a broken supplement DOI with the declared record DOI", () => {
    expectSet(
      "https://doi.org/10.1371/journal.pone.0000001.s001",
      DRYAD,
      describeSources({ DOI: `doi:${DRYAD}` }),
    );
  });

  test.each([
    ["wrapped uppercase DOI", "https://doi.org/10.5281/ZENODO.11048929"],
    ["free text", "downloaded from the lab website"],
    ["one of two declared DOIs", DRYAD],
  ])("keeps consistent attestation text (%s)", (_shape, previous) => {
    expect(
      attestationUpstreamDecision(
        attestation(previous),
        JSON.stringify(describeSources({ DOI: VERSIONED }, { DOI: DRYAD })),
      ),
    ).toEqual({ kind: "keep", why: "consistent" });
  });

  test("derives a source when the upload omitted upstream_source", () => {
    expectSet(null, VERSIONED, describeSources({ DOI: VERSIONED }));
  });

  test("derives a source when the attestation contains only spaces", () => {
    expectSet(null, VERSIONED, describeSources({ DOI: VERSIONED }), "  ");
  });

  const description = JSON.stringify(describeSources({ DOI: VERSIONED }));
  test.each([
    ["no_attestation", null, description],
    ["attestation_unreadable", "[", description],
    ["attestation_unreadable", "[]", description],
    ["not_redistribution", attestation(DRYAD, "owner"), description],
    ["no_description", attestation(), null],
    ["description_unreadable", attestation(), "{"],
    ["description_unreadable", attestation(), "[]"],
  ])("keeps the attestation with reason %s", (why, column, text) => {
    expect(attestationUpstreamDecision(column, text)).toEqual({ kind: "keep", why });
  });

  test.each([
    ["absent SourceDatasets", {}],
    ["an object instead of an array", { SourceDatasets: {} }],
    ["an empty array", describeSources()],
    ["a name without an identifier", describeSources({ Name: "x" })],
    [
      "a Dataverse URL with an embedded DOI",
      describeSources({
        URL: "https://dataverse.harvard.edu/dataset.xhtml?persistentId=doi:10.7910/DVN/ABCDE",
      }),
    ],
    [
      "the dataset's own DOI",
      {
        ...describeSources({ DOI: "10.82901/nm000480" }),
        DatasetDOI: "https://doi.org/10.82901/NM000480",
      },
    ],
  ])("derives no source from %s", (_shape, doc) => {
    expect(attestationUpstreamDecision(attestation(), JSON.stringify(doc))).toEqual({
      kind: "keep",
      why: "no_source",
    });
  });

  test("uses the canonical DOI for an OpenNeuro URL with a separate Version", () => {
    expectSet(
      null,
      "10.18112/openneuro.ds000001.v1.0.0",
      describeSources({
        URL: "https://openneuro.org/datasets/ds000001",
        Version: "1.0.0",
      }),
    );
  });

  test("uses the canonical PhysioNet URL when the version is a separate hint", () => {
    expectSet(
      null,
      "https://physionet.org/content/my-data/1.0.0",
      describeSources({
        URL: "https://physionet.org/content/my-data",
        Version: "1.0.0",
      }),
    );
  });

  test("keeps a GitHub URL and skips blank DOI and repeated entries", () => {
    const url = "https://github.com/lab/data";
    expectSet(null, url, describeSources({ DOI: " ", URL: url }, { URL: url }));
  });

  test("packs only whole identifiers within the attestation limit", () => {
    const dois = Array.from(
      { length: 12 },
      (_, index) => `10.5061/${String(index).padStart(37, "0")}`,
    );
    expect(dois.every((doi) => doi.length === 45)).toBe(true);
    const current = dois.slice(0, 10).join("; ");
    expect(current.length).toBeLessThanOrEqual(ATTESTATION_UPSTREAM_MAX);
    expectSet(null, current, describeSources(...dois.map((DOI) => ({ DOI }))));
  });
});

test("the derivation line names both values and says when there was no previous value", () => {
  expect(upstreamSourceDerivedLine("a", "b")).toBe(
    "The upstream source in your deposit attestation now matches SourceDatasets in dataset_description.json: b (it was a).",
  );
  expect(upstreamSourceDerivedLine(null, "b")).toBe(
    "The upstream source in your deposit attestation now matches SourceDatasets in dataset_description.json: b (it was not set).",
  );
});
