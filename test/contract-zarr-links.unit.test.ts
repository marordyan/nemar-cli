/**
 * `parseZarrLink` and prefix selection (shared/contract/zarr-links.ts): every accepted spelling
 * of one object gives the same dataset and prefix, anything else is refused, and a prefix selects
 * on whole path segments.
 */

import { describe, expect, test } from "bun:test";
import {
  ZarrLinkError,
  bidsPathPrefix,
  looksLikeLink,
  parseZarrLink,
  parseZarrLinks,
  prefixSelects,
} from "../shared/contract/zarr-links";

const REST = "sub-01/eeg/sub-01_task-a_eeg.zarr";
const SPELLINGS = [
  `s3://nemar/nm000104/zarr/${REST}`,
  `https://nemar.s3.us-east-2.amazonaws.com/nm000104/zarr/${REST}`,
  `https://nemar.s3.amazonaws.com/nm000104/zarr/${REST}`,
  `https://s3.us-east-2.amazonaws.com/nemar/nm000104/zarr/${REST}`,
  `https://s3.amazonaws.com/nemar/nm000104/zarr/${REST}`,
  `https://zarr.nemar.org/nm000104/zarr/${REST}`,
];

const kindOf = (url: string): string | undefined => {
  try {
    parseZarrLink(url);
  } catch (err) {
    return err instanceof ZarrLinkError ? err.kind : "other";
  }
  return undefined;
};

describe("parseZarrLink", () => {
  test("every accepted spelling gives the same dataset and prefix", () => {
    for (const url of SPELLINGS) {
      expect(parseZarrLink(url), url).toEqual({ datasetId: "nm000104", prefix: REST });
    }
  });

  test("a trailing slash, the bare copy, and a chunk inside a store", () => {
    expect(parseZarrLink("https://zarr.nemar.org/nm000104/zarr/sub-01/").prefix).toBe("sub-01");
    expect(parseZarrLink("s3://nemar/nm000104/zarr/")).toEqual({
      datasetId: "nm000104",
      prefix: "",
    });
    expect(parseZarrLink(`s3://nemar/nm000104/zarr/${REST}/eeg_250hz/0/c/0/1`).prefix).toBe(
      `${REST}/eeg_250hz/0/c/0/1`,
    );
  });

  test("other hosts, other buckets, other schemes and credentials are refused", () => {
    expect(kindOf("https://example.com/nm000104/zarr/sub-01")).toBe("host");
    expect(kindOf("https://zarr.nemar.org.evil.example/nm000104/zarr/sub-01")).toBe("host");
    expect(kindOf("http://zarr.nemar.org/nm000104/zarr/sub-01")).toBe("host");
    expect(kindOf("https://127.0.0.1:9000/nm000104/zarr/sub-01")).toBe("host");
    expect(kindOf("s3://other/nm000104/zarr/sub-01")).toBe("host");
    expect(kindOf("https://s3.amazonaws.com/other/nm000104/zarr/sub-01")).toBe("host");
    expect(kindOf("https://user:pw@zarr.nemar.org/nm000104/zarr/sub-01")).toBe("malformed");
    expect(kindOf("not a link")).toBe("not-a-link");
  });

  test("a link that does not point into <id>/zarr/ or climbs out is refused", () => {
    expect(kindOf("https://zarr.nemar.org/nm000104/sub-01")).toBe("malformed");
    expect(kindOf("https://zarr.nemar.org/notanid/zarr/sub-01")).toBe("malformed");
    expect(kindOf("https://zarr.nemar.org/nm000104/zarr/../../x")).toBe("malformed");
    expect(kindOf("https://zarr.nemar.org/nm000104/zarr/%2e%2e/x")).toBe("malformed");
  });

  test("the derivatives host and prefix are reserved and refused until phase 3b", () => {
    expect(kindOf("https://derivatives.nemar.org/nm000104/x")).toBe("derivatives-not-built");
    expect(kindOf("s3://nemar/nm000104/nemar-derivatives/folder/")).toBe("derivatives-not-built");
    expect(kindOf("https://s3.amazonaws.com/nemar/nm000104/nemar-derivatives/f")).toBe(
      "derivatives-not-built",
    );
  });

  test("links naming two datasets are refused; several of one dataset are kept", () => {
    expect(() =>
      parseZarrLinks(["s3://nemar/nm000104/zarr/sub-01", "s3://nemar/nm000105/zarr/sub-01"]),
    ).toThrow(/two datasets/);
    expect(
      parseZarrLinks([
        "s3://nemar/nm000104/zarr/sub-01",
        "https://zarr.nemar.org/nm000104/zarr/sub-02",
      ]),
    ).toEqual({ datasetId: "nm000104", prefixes: ["sub-01", "sub-02"] });
  });

  test("looksLikeLink tells a link from an id or a BIDS path", () => {
    expect(looksLikeLink("s3://nemar/x")).toBe(true);
    expect(looksLikeLink("https://zarr.nemar.org/x")).toBe(true);
    expect(looksLikeLink("nm000104")).toBe(false);
    expect(looksLikeLink("sub-01/eeg/a.edf")).toBe(false);
  });
});

describe("prefixSelects", () => {
  const rec = {
    path: "sub-01/ses-1/eeg/sub-01_ses-1_task-a_eeg.edf",
    zarr: "sub-01/ses-1/eeg/sub-01_ses-1_task-a_eeg.zarr",
  };
  const other = {
    path: "sub-010/eeg/sub-010_task-a_eeg.edf",
    zarr: "sub-010/eeg/sub-010_task-a_eeg.zarr",
  };

  test("a subject, session, datatype folder, BIDS path, store and chunk all select the recording", () => {
    for (const p of [
      "",
      "sub-01",
      "sub-01/ses-1",
      "sub-01/ses-1/eeg",
      rec.path,
      rec.zarr,
      `${rec.zarr}/eeg_250hz/0/c/0/1`,
    ]) {
      expect(prefixSelects(p, rec), p).toBe(true);
    }
  });

  test("it matches whole segments only", () => {
    expect(prefixSelects("sub-01", other)).toBe(false);
    expect(prefixSelects("sub-01/ses", rec)).toBe(false);
    expect(prefixSelects("sub-02", rec)).toBe(false);
    expect(prefixSelects(`${rec.zarr}x`, rec)).toBe(false);
  });

  test("a recording with no store (failures) matches by its BIDS path", () => {
    expect(prefixSelects("sub-01", { path: rec.path })).toBe(true);
    expect(prefixSelects(rec.zarr, { path: rec.path })).toBe(false);
  });

  test("bidsPathPrefix trims slashes and refuses a path that climbs out", () => {
    expect(bidsPathPrefix("./sub-01/")).toBe("sub-01");
    expect(bidsPathPrefix("/sub-01/eeg")).toBe("sub-01/eeg");
    expect(() => bidsPathPrefix("../x")).toThrow(ZarrLinkError);
  });
});
