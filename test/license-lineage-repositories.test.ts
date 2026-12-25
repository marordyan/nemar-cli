/**
 * License lineage, resolver version 7 (support ticket #280; ADR 0139 decision 7, amendment of
 * 2026-11-28): repository licenses for DataCite records with empty rights (Kaggle, Dataverse
 * installations, Research Data Australia), GitHub repositories, an OSF "Other" license read from
 * the project's license file, ODC-By and etalab-2.0 spellings, paper-typed records whose files are
 * data, and a ScienceDB DOI that the dataset also gives as its DatasetDOI.
 *
 * Real code paths only: the resolver runs its real fetches against the local stand-in serving the
 * responses recorded from the public registries on 2026-11-28 (test/fixtures/license-lineage,
 * files 69 to 92). Failures are HTTP conditions set on the stand-in, the HTTP-fixture pattern
 * `.rules/testing.md` allows for error paths.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  LEGAL_CODE_DIGESTS,
  type LineageInputs,
  type LineageOutcome,
  MAX_COLLECTION_MEMBERS,
  NO_RETRY,
  RESOLVER_VERSION,
  type ResolveOptions,
  type SourceRecord,
  githubRepoOfUrl,
  isAccessRightsUri,
  licenseStatedInFile,
  lineageLines,
  mapCache,
  refFromIdentifier,
  resolveLicenseLineage,
} from "../shared/license-lineage";
import { type StandIn, startStandIn } from "./fixtures/license-lineage/stand-in";

let standIn: StandIn;
beforeEach(() => {
  standIn = startStandIn();
});
afterEach(() => {
  standIn.stop();
});

const FIXTURES = join(import.meta.dir, "fixtures", "license-lineage");

function inputs(
  license: string,
  sources: unknown[],
  extra: { datasetDoi?: string; readme?: string } = {},
): LineageInputs {
  return {
    datasetDescription: JSON.stringify({
      Name: "fixture",
      License: license,
      SourceDatasets: sources,
      ...(extra.datasetDoi ? { DatasetDOI: extra.datasetDoi } : {}),
    }),
    nemarMetadata: null,
    attestationUpstreamSource: null,
    readme: extra.readme ?? null,
  };
}

function run(i: LineageInputs, over: ResolveOptions = {}) {
  return resolveLicenseLineage(i, { bases: standIn.bases, sleep: async () => {}, ...over });
}

const count = (part: string) => standIn.requests.filter((k) => k.includes(part)).length;

// ---------------------------------------------------------------------------
// The twelve datasets of the ticket, as their dataset_description.json declares them
// (License, SourceDatasets and DatasetDOI only), from the recorded responses.
// ---------------------------------------------------------------------------

const TICKET: Array<
  [string, string, unknown[], LineageOutcome, { datasetDoi?: string; readme?: string }?]
> = [
  [
    "nm000543 (Kaggle, CC BY 4.0)",
    "CC-BY-4.0",
    [
      {
        URL: "https://www.kaggle.com/datasets/jemmaknig/tkrm-fatigue-multimodal-cognitive-fatigue-dataset",
        DOI: "doi:10.34740/kaggle/ds/12882200",
      },
    ],
    "compatible_attribution",
  ],
  [
    "nm000704 (Recherche Data Gouv, etalab 2.0)",
    "etalab-2.0",
    [{ DOI: "doi:10.57745/hnzbv9", URL: "https://doi.org/10.57745/HNZBV9" }],
    "compatible_attribution",
  ],
  [
    "nm000749 (Recherche Data Gouv, etalab 2.0)",
    "etalab-2.0",
    [{ DOI: "doi:10.57745/xoaxc6", URL: "https://doi.org/10.57745/XOAXC6" }],
    "compatible_attribution",
  ],
  [
    "nm000819 (DANS Data Station, CC0)",
    "CC0-1.0",
    [{ DOI: "doi:10.17026/dans-zym-vewk", URL: "https://doi.org/10.17026/DANS-ZYM-VEWK" }],
    "compatible",
  ],
  [
    "nm000926 (Curtin via Research Data Australia, CC-BY)",
    "CC-BY-4.0",
    [
      {
        DOI: "doi:10.25917/tvw4-am97",
        URL: "https://researchdata.edu.au/bimodal-eegfnirs-dataset-auditory-paradigms/4067385",
      },
    ],
    "compatible_attribution",
  ],
  [
    "nm001048 (PsychArchives, ODC-By v1.0)",
    "ODC-By-1.0",
    [
      {
        URL: "https://www.psycharchives.org/jspui/handle/20.500.12034/8065",
        DOI: "doi:10.23668/psycharchives.12527",
      },
    ],
    "compatible_attribution",
  ],
  [
    "nm000568 (two Zenodo journal articles of .mat files, and a README dataset)",
    "CC-BY-4.0",
    [
      { DOI: "doi:10.5281/zenodo.6529724", URL: "https://zenodo.org/records/6529724" },
      { DOI: "doi:10.5281/zenodo.6532325", URL: "https://zenodo.org/records/6532325" },
    ],
    "compatible_attribution",
    { readme: "(see the authors' separate record doi:10.5281/zenodo.6451900)" },
  ],
  [
    "nm000661 (a figshare journal contribution holding one zip: an archive, unresolved)",
    "CC-BY-4.0",
    [
      {
        DOI: "doi:10.6084/m9.figshare.28309157",
        URL: "https://doi.org/10.6084/m9.figshare.28309157",
      },
    ],
    "unresolved",
  ],
  [
    "nm001045 (a GitHub repository with no license)",
    "Unlicense",
    [{ URL: "https://github.com/arasdar/BCI" }],
    "unresolved",
  ],
  [
    "nm001046 (a GitHub repository under MIT, a code license: unresolved)",
    "MIT",
    [{ URL: "https://github.com/neurotechcenter/CHO" }],
    "unresolved",
  ],
  [
    "nm000714 (an OSF project whose license is Other, with a CC BY-NC 4.0 license.txt)",
    "CC-BY-NC-4.0",
    [{ URL: "https://osf.io/pd9rv" }],
    "compatible_nc",
  ],
  [
    "nm000337 (ScienceDB, CC BY-NC 4.0, also given as DatasetDOI)",
    "CC-BY-NC-4.0",
    [
      {
        DOI: "10.57760/sciencedb.34326",
        URL: "https://www.scidb.cn/detail?dataSetId=d0f67f38c5bc4416bdcce619f33e57da",
      },
    ],
    "compatible_nc",
    { datasetDoi: "doi:10.57760/sciencedb.34326" },
  ],
];

describe("the ticket's twelve datasets", () => {
  // A rest parameter: a row without the optional fifth element must not read as a done callback.
  test.each(TICKET)("%s", async (...row) => {
    const [, license, sources, outcome, extra] = row;
    const r = await run(inputs(license, sources, extra));
    expect(r.outcome).toBe(outcome);
    expect(r.resolver_version).toBe("license-lineage/9");
    expect(standIn.misses).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// (1) Repository licenses when DataCite's rights are empty
// ---------------------------------------------------------------------------

describe("Kaggle", () => {
  const KAGGLE = [{ DOI: "doi:10.34740/kaggle/ds/12882200" }];

  test("the redirect names the dataset, and Kaggle's API its license", async () => {
    const r = await run(inputs("CC-BY-4.0", KAGGLE));
    expect(r.sources[0]).toMatchObject({
      id: "10.34740/kaggle/ds/12882200",
      resolver: "kaggle",
      status: "resolved",
      license: "cc-by",
      license_version: "4.0",
      title: "TKRM-Fatigue: Multimodal Cognitive Fatigue Dataset",
      publisher: "Kaggle",
      declared_licenses: [{ text: "Attribution 4.0 International (CC BY 4.0)", url: null }],
    });
    expect(count("kaggle /ds/12882200")).toBe(1);
    expect(lineageLines(r).join("\n")).toContain("via kaggle");
  });

  test("a license Kaggle leaves to the description is unresolved, never other", async () => {
    const view = JSON.parse(readFileSync(join(FIXTURES, "71-kaggle-view-12882200.json"), "utf-8"));
    view.licenseName = "Other (specified in description)";
    standIn.override("kaggle /api/v1/datasets/view", { status: 200, body: JSON.stringify(view) });
    const r = await run(inputs("CC-BY-4.0", KAGGLE));
    expect(r.outcome).toBe("unresolved");
    expect(r.sources[0]).toMatchObject({ resolver: "kaggle", license: null });
  });

  test.each([
    ["Database: Open Database, Contents: © Original Authors", "unresolved"],
    ["Database: Open Database, Contents: Original Authors", "unresolved"],
    ["Database: Open Database, Contents: Database Contents", "share_alike_mismatch"],
    ["Copyright (c) the authors", "unresolved"],
  ])("Kaggle's %p is %s", async (name, outcome) => {
    const view = JSON.parse(readFileSync(join(FIXTURES, "71-kaggle-view-12882200.json"), "utf-8"));
    view.licenseName = name;
    standIn.override("kaggle /api/v1/datasets/view", { status: 200, body: JSON.stringify(view) });
    const r = await run(inputs("CC-BY-4.0", KAGGLE));
    expect(r.outcome).toBe(outcome);
  });

  test("Kaggle stating no license stays as before: a dataset with none", async () => {
    const view = JSON.parse(readFileSync(join(FIXTURES, "71-kaggle-view-12882200.json"), "utf-8"));
    view.licenseName = "";
    view.licenseNameNullable = null;
    standIn.override("kaggle /api/v1/datasets/view", { status: 200, body: JSON.stringify(view) });
    const r = await run(inputs("CC-BY-4.0", KAGGLE));
    expect(r.outcome).toBe("needs_permission");
    expect(r.sources[0]).toMatchObject({ status: "resolved", license: "none" });
  });

  test("a failed read, a redirect elsewhere, or another dataset's answer is unresolved", async () => {
    standIn.override("kaggle /ds/12882200", { status: 503 });
    const failed = await run(inputs("CC-BY-4.0", KAGGLE), { retry: NO_RETRY });
    expect(failed.outcome).toBe("unresolved");
    expect(failed.sources[0].status).toBe("fetch_failed");
    standIn.stop();
    standIn = startStandIn();
    standIn.override("kaggle /ds/12882200", {
      status: 302,
      headers: { Location: "/account/login?returnUrl=%2Fds%2F12882200" },
    });
    const login = await run(inputs("CC-BY-4.0", KAGGLE));
    expect(login.outcome).toBe("unresolved");
    expect(login.sources[0].status).toBe("unparseable");
    standIn.stop();
    standIn = startStandIn();
    const view = JSON.parse(readFileSync(join(FIXTURES, "71-kaggle-view-12882200.json"), "utf-8"));
    view.id = 1;
    standIn.override("kaggle /api/v1/datasets/view", { status: 200, body: JSON.stringify(view) });
    const other = await run(inputs("CC-BY-4.0", KAGGLE));
    expect(other.outcome).toBe("unresolved");
  });
});

describe("Dataverse installations", () => {
  test("Recherche Data Gouv: the API, asked with the registered persistent id, gives etalab 2.0", async () => {
    const r = await run(inputs("CC-BY-4.0", [{ DOI: "doi:10.57745/hnzbv9" }]));
    // The source's attribution license allows a CC BY target.
    expect(r.outcome).toBe("compatible_attribution");
    expect(r.sources[0]).toMatchObject({
      id: "10.57745/hnzbv9",
      resolver: "dataverse",
      license: "permissive-attribution",
      license_version: "2.0",
      declared_licenses: [{ text: "etalab 2.0", url: "https://spdx.org/licenses/etalab-2.0.html" }],
    });
    expect(standIn.requests.some((k) => k.includes("persistentId=doi:10.57745/HNZBV9"))).toBe(true);
  });

  test("DANS Data Station Life Sciences gives CC0", async () => {
    const r = await run(inputs("CC0-1.0", [{ DOI: "10.17026/dans-zym-vewk" }]));
    expect(r.sources[0]).toMatchObject({
      resolver: "dataverse",
      license: "cc0",
      status: "resolved",
    });
  });

  const dansBody = (edit: (v: Record<string, unknown>) => void) => {
    const b = JSON.parse(readFileSync(join(FIXTURES, "77-dataverse-dans-zym-vewk.json"), "utf-8"));
    edit(b.data.latestVersion);
    return JSON.stringify(b);
  };

  test("custom terms with no license, or a restricted file, are unresolved; neither stays as before", async () => {
    const cases: Array<[(v: Record<string, unknown>) => void, LineageOutcome]> = [
      [
        (v) => {
          v.license = undefined;
          v.termsOfUse = "Use only for non-profit research, contact the depositor.";
        },
        "unresolved",
      ],
      [
        (v) => {
          (v.files as Array<Record<string, unknown>>)[0].restricted = true;
        },
        "unresolved",
      ],
      [
        (v) => {
          v.license = undefined;
        },
        // The repository states no license: the DataCite record with empty rights stands.
        "needs_permission",
      ],
    ];
    for (const [edit, outcome] of cases) {
      standIn.stop();
      standIn = startStandIn();
      standIn.override("dataverse /lifesciences.datastations.nl", {
        status: 200,
        body: dansBody(edit),
      });
      const r = await run(inputs("CC0-1.0", [{ DOI: "10.17026/dans-zym-vewk" }]));
      expect(r.outcome).toBe(outcome);
    }
  });

  test("a failed read is unresolved, never the empty-rights record", async () => {
    standIn.override("dataverse /entrepot.recherche.data.gouv.fr", { status: 503 });
    const r = await run(inputs("etalab-2.0", [{ DOI: "10.57745/xoaxc6" }]), { retry: NO_RETRY });
    expect(r.outcome).toBe("unresolved");
    expect(r.sources[0].status).toBe("fetch_failed");
  });

  test("a landing page on a host not on the list is never fetched", async () => {
    const dc = JSON.parse(readFileSync(join(FIXTURES, "72-datacite-rdg-hnzbv9.json"), "utf-8"));
    dc.data.attributes.url =
      "https://dataverse.example.org/citation?persistentId=doi:10.57745/HNZBV9";
    standIn.override("datacite /dois/10.57745/hnzbv9", { status: 200, body: JSON.stringify(dc) });
    const r = await run(inputs("etalab-2.0", [{ DOI: "10.57745/hnzbv9" }]));
    expect(count("dataverse")).toBe(0);
    // As before: a Dataset with no rights.
    expect(r.sources[0]).toMatchObject({ resolver: "datacite", license: "none" });
  });
});

describe("Research Data Australia (Curtin University)", () => {
  test("RDA's licence statement completes Curtin's empty DataCite rights", async () => {
    const r = await run(inputs("CC-BY-4.0", [{ DOI: "10.25917/tvw4-am97" }]));
    expect(r.sources[0]).toMatchObject({
      resolver: "rda",
      license: "cc-by",
      license_version: null,
      status: "resolved",
      publisher: "Curtin University",
      declared_licenses: [{ text: "CC-BY", url: null }],
    });
  });

  test("no licence statement stays as before; a failed read is unresolved", async () => {
    standIn.override("rda /api/registry/object/4067385/rights", {
      status: 200,
      body: JSON.stringify({
        status: "OK",
        data: [{ rights: [{ type: "accessRights", accessRights_type: "open" }] }],
      }),
    });
    const none = await run(inputs("CC-BY-4.0", [{ DOI: "10.25917/tvw4-am97" }]));
    expect(none.outcome).toBe("needs_permission");
    expect(none.sources[0]).toMatchObject({ resolver: "datacite", license: "none" });
    standIn.stop();
    standIn = startStandIn();
    standIn.override("rda /api/registry/object/4067385/rights", { status: 500 });
    const failed = await run(inputs("CC-BY-4.0", [{ DOI: "10.25917/tvw4-am97" }]), {
      retry: NO_RETRY,
    });
    expect(failed.outcome).toBe("unresolved");
  });
});

// ---------------------------------------------------------------------------
// (2) License recognition, and (6) the ScienceDB DOI
// ---------------------------------------------------------------------------

describe("ODC-By and ScienceDB", () => {
  test("PsychArchives's ODC-By v1.0, its URL and its access word read as ODC-By 1.0", async () => {
    const r = await run(inputs("ODC-By-1.0", [{ DOI: "doi:10.23668/psycharchives.12527" }]));
    expect(r.sources[0]).toMatchObject({ license: "odc-by", license_version: "1.0" });
  });

  test("a SourceDatasets DOI equal to the dataset's DatasetDOI is read (nm000337), and COAR's open access is not a license", async () => {
    const r = await run(
      inputs("CC-BY-NC-4.0", [{ DOI: "10.57760/sciencedb.34326" }], {
        datasetDoi: "doi:10.57760/sciencedb.34326",
      }),
    );
    expect(r.sources).toHaveLength(1);
    expect(r.sources[0]).toMatchObject({ license: "cc-by-nc", license_version: "4.0" });
    // A target that drops NonCommercial needs permission, as for any NC source.
    const by = await run(inputs("CC-BY-4.0", [{ DOI: "10.57760/sciencedb.34326" }]));
    expect(by.outcome).toBe("needs_permission");
    expect(
      isAccessRightsUri("https://vocabularies.coar-repositories.org/access_rights/c_abf2/"),
    ).toBe(true);
    expect(isAccessRightsUri("open access")).toBe(true);
    expect(isAccessRightsUri("https://creativecommons.org/licenses/by-nc/4.0/")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// (4) GitHub repositories
// ---------------------------------------------------------------------------

describe("GitHub repositories", () => {
  test("a repository URL is a source; GitHub's pages that are not repositories are not", () => {
    expect(refFromIdentifier("https://github.com/neurotechcenter/CHO", "source_datasets")).toEqual({
      kind: "github",
      owner: "neurotechcenter",
      repo: "CHO",
      origin: "source_datasets",
    });
    expect(githubRepoOfUrl("https://github.com/arasdar/BCI.git")).toEqual({
      owner: "arasdar",
      repo: "BCI",
    });
    expect(githubRepoOfUrl("https://github.com/arasdar/BCI/tree/main/data")).toEqual({
      owner: "arasdar",
      repo: "BCI",
    });
    expect(githubRepoOfUrl("https://github.com/orgs/neurotechcenter")).toBeNull();
    expect(githubRepoOfUrl("https://github.com/arasdar")).toBeNull();
    expect(githubRepoOfUrl("https://gist.github.com/arasdar/1")).toBeNull();
  });

  test("a code license (MIT) is not read as the data's: unresolved, the license still shown", async () => {
    const r = await run(inputs("MIT", [{ URL: "https://github.com/neurotechcenter/CHO" }]));
    expect(r.outcome).toBe("unresolved");
    expect(r.sources[0]).toMatchObject({
      id: "https://github.com/neurotechcenter/CHO",
      resolver: "github",
      license: null,
      status: "resolved",
      declared_licenses: [{ text: "MIT License", url: null }],
    });
    expect(lineageLines(r).join("\n")).toContain('declared license: "MIT License"');
  });

  test.each([
    ["CC-BY-4.0", "Creative Commons Attribution 4.0 International", "compatible_attribution"],
    ["CC0-1.0", "Creative Commons Zero v1.0 Universal", "compatible"],
    ["ODbL-1.0", "Open Data Commons Open Database License v1.0", "share_alike_mismatch"],
    ["etalab-2.0", "Etalab Open License 2.0", "compatible_attribution"],
    ["Apache-2.0", "Apache License 2.0", "unresolved"],
    ["BSD-3-Clause", "BSD 3-Clause", "unresolved"],
    ["GPL-3.0", "GNU General Public License v3.0", "unresolved"],
    ["Unlicense", "The Unlicense", "unresolved"],
  ])("GitHub's %s is %s", async (spdx, name, outcome) => {
    const cho = JSON.parse(
      readFileSync(join(FIXTURES, "85-github-neurotechcenter-cho.json"), "utf-8"),
    );
    cho.license = { key: spdx.toLowerCase(), name, spdx_id: spdx };
    standIn.override("github /repos/neurotechcenter/CHO", {
      status: 200,
      body: JSON.stringify(cho),
    });
    const r = await run(inputs("CC-BY-4.0", [{ URL: "https://github.com/neurotechcenter/CHO" }]));
    expect(r.outcome).toBe(outcome);
  });

  test("no detected license, or one GitHub cannot name, is unresolved; so is a failure", async () => {
    const none = await run(inputs("Unlicense", [{ URL: "https://github.com/arasdar/BCI" }]));
    expect(none.outcome).toBe("unresolved");
    expect(none.sources[0]).toMatchObject({
      resolver: "github",
      status: "resolved",
      license: null,
    });
    const cho = JSON.parse(
      readFileSync(join(FIXTURES, "85-github-neurotechcenter-cho.json"), "utf-8"),
    );
    cho.license = { key: "other", name: "Other", spdx_id: "NOASSERTION" };
    standIn.override("github /repos/neurotechcenter/CHO", {
      status: 200,
      body: JSON.stringify(cho),
    });
    const noassert = await run(inputs("MIT", [{ URL: "https://github.com/neurotechcenter/CHO" }]));
    expect(noassert.outcome).toBe("unresolved");
    standIn.stop();
    standIn = startStandIn();
    // GitHub's rate limit answers 403: a failed fetch, not retried, unresolved.
    standIn.override("github /repos/neurotechcenter/CHO", { status: 403 });
    const limited = await run(inputs("MIT", [{ URL: "https://github.com/neurotechcenter/CHO" }]));
    expect(limited.outcome).toBe("unresolved");
    expect(count("github /repos/neurotechcenter/CHO")).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// (5) An OSF project whose license is Other
// ---------------------------------------------------------------------------

describe("an OSF project whose license is Other", () => {
  const LICENSE_TXT = readFileSync(join(FIXTURES, "90-osffiles-license-pd9rv.txt"), "utf-8");

  test("its license.txt, the CC BY-NC 4.0 legal code, decides (nm000714)", async () => {
    const r = await run(inputs("CC-BY-NC-4.0", [{ URL: "https://osf.io/pd9rv" }]));
    expect(r.sources[0]).toMatchObject({
      resolver: "osf",
      license: "cc-by-nc",
      license_version: "4.0",
      doi_registered: false,
      parts: [{ license: "cc-by-nc", version: "4.0" }],
    });
    expect(r.sources[0].declared_licenses).toHaveLength(2);
    expect(r.sources[0].declared_licenses[0].text).toBe("Other");
    // A target that drops NonCommercial needs permission.
    expect((await run(inputs("CC-BY-4.0", [{ URL: "https://osf.io/pd9rv" }]))).outcome).toBe(
      "needs_permission",
    );
  });

  test("fixture 90 with clause 1 edited is unresolved; unchanged it is CC BY-NC 4.0", async () => {
    const edited = LICENSE_TXT.replace(
      "irrevocable license to\n          exercise the Licensed Rights",
      "irrevocable license, for teaching only, to\n          exercise the Licensed Rights",
    );
    expect(edited).not.toBe(LICENSE_TXT);
    standIn.override("osffiles /v1/resources/pd9rv", { status: 200, body: edited });
    const r = await run(inputs("CC-BY-NC-4.0", [{ URL: "https://osf.io/pd9rv" }]));
    expect(r.outcome).toBe("unresolved");
    expect(r.sources[0]).toMatchObject({ status: "resolved", license: null });
    standIn.stop();
    standIn = startStandIn();
    const same = await run(inputs("CC-BY-NC-4.0", [{ URL: "https://osf.io/pd9rv" }]));
    expect(same.sources[0]).toMatchObject({ license: "cc-by-nc", license_version: "4.0" });
  });

  test("a license file that states no exact license, or two, is unresolved", async () => {
    for (const body of [
      "These data may be used for research. Please cite our paper.",
      `${LICENSE_TXT}\nSubfolder raw/ is under https://creativecommons.org/licenses/by/4.0/`,
    ]) {
      standIn.stop();
      standIn = startStandIn();
      standIn.override("osffiles /v1/resources/pd9rv", { status: 200, body });
      const r = await run(inputs("CC-BY-NC-4.0", [{ URL: "https://osf.io/pd9rv" }]));
      expect(r.outcome).toBe("unresolved");
      expect(r.sources[0]).toMatchObject({ status: "resolved", license: null });
    }
  });

  test("no license file stays as before (Other needs permission); a failed read is unresolved", async () => {
    const list = JSON.parse(readFileSync(join(FIXTURES, "89-osf-files-pd9rv.json"), "utf-8"));
    list.data = list.data.filter(
      (f: { attributes: { name: string } }) => f.attributes.name !== "license.txt",
    );
    standIn.override("osf /v2/nodes/pd9rv/files", { status: 200, body: JSON.stringify(list) });
    const none = await run(inputs("CC-BY-NC-4.0", [{ URL: "https://osf.io/pd9rv" }]));
    expect(none.outcome).toBe("needs_permission");
    expect(none.sources[0]).toMatchObject({ license: "other" });
    expect(count("osffiles")).toBe(0);
    standIn.stop();
    standIn = startStandIn();
    standIn.override("osffiles /v1/resources/pd9rv", { status: 503 });
    const failed = await run(inputs("CC-BY-NC-4.0", [{ URL: "https://osf.io/pd9rv" }]), {
      retry: NO_RETRY,
    });
    expect(failed.outcome).toBe("unresolved");
    expect(failed.sources[0].status).toBe("fetch_failed");
  });

  test("a license file larger than the cap is not read, with or without a Content-Length", async () => {
    for (const streamed of [false, true]) {
      standIn.stop();
      standIn = startStandIn();
      standIn.override("osffiles /v1/resources/pd9rv", {
        status: 200,
        body: `${LICENSE_TXT}${" ".repeat(70 * 1024)}`,
        streamed,
      });
      const r = await run(inputs("CC-BY-NC-4.0", [{ URL: "https://osf.io/pd9rv" }]));
      expect(r.outcome).toBe("unresolved");
    }
    // A streamed file within the cap is read.
    standIn.stop();
    standIn = startStandIn();
    standIn.override("osffiles /v1/resources/pd9rv", {
      status: 200,
      body: LICENSE_TXT,
      streamed: true,
    });
    const ok = await run(inputs("CC-BY-NC-4.0", [{ URL: "https://osf.io/pd9rv" }]));
    expect(ok.outcome).toBe("compatible_nc");
  });

  test("licenseStatedInFile recognizes only exact names, URLs and ids, all agreeing", async () => {
    expect(await licenseStatedInFile(LICENSE_TXT)).toEqual({ license: "cc-by-nc", version: "4.0" });
    expect(await licenseStatedInFile("CC-BY-4.0")).toEqual({ license: "cc-by", version: "4.0" });
    expect(
      await licenseStatedInFile("See https://creativecommons.org/licenses/by-sa/4.0/"),
    ).toEqual({
      license: "cc-by-sa",
      version: "4.0",
    });
    expect(await licenseStatedInFile("CC0-1.0")).toEqual({ license: "cc0", version: "1.0" });
    // A legal code edited anywhere, a clause inside included, is not the official text.
    const edited = LICENSE_TXT.replace(
      "for NonCommercial purposes only; and",
      "for NonCommercial purposes only, except the stimuli, which may not be shared; and",
    );
    expect(edited).not.toBe(LICENSE_TXT);
    expect(await licenseStatedInFile(edited)).toBeNull();
    expect(
      await licenseStatedInFile(LICENSE_TXT.replace("Section 1 -- Definitions.", "")),
    ).toBeNull();
    // Whitespace aside, it is.
    expect(await licenseStatedInFile(`\n${LICENSE_TXT.replace(/\n/g, "\r\n  ")}\n`)).toEqual({
      license: "cc-by-nc",
      version: "4.0",
    });
    // A legal-code title without the legal code's end is not a whole legal code.
    expect(await licenseStatedInFile("CC0 1.0 Universal\n...")).toBeNull();
    // Any carve-out or restriction beyond the statement: a person reads it.
    expect(await licenseStatedInFile(`${LICENSE_TXT}\nNot for commercial use.`)).toBeNull();
    expect(await licenseStatedInFile("CC-BY-4.0, except the raw/ folder")).toBeNull();
    expect(await licenseStatedInFile("CC-BY-4.0. All rights reserved for the stimuli.")).toBeNull();
    expect(await licenseStatedInFile("CC-BY-4.0, no derivatives of the images")).toBeNull();
    expect(
      await licenseStatedInFile(`Preamble: data only for teaching.\n${LICENSE_TXT}`),
    ).toBeNull();
    // The license's own name is not a restriction.
    expect(
      await licenseStatedInFile(
        "This dataset is licensed under Creative Commons Attribution-NonCommercial 4.0 International (CC-BY-NC-4.0), https://creativecommons.org/licenses/by-nc/4.0/",
      ),
    ).toEqual({ license: "cc-by-nc", version: "4.0" });
    expect(await licenseStatedInFile("ODC-By-1.0")).toEqual({ license: "odc-by", version: "1.0" });
    // Free text, a name without its version, and two licenses are not recognized.
    expect(await licenseStatedInFile("Creative Commons Attribution, please cite us")).toBeNull();
    expect(await licenseStatedInFile("CC BY-NC")).toBeNull();
    expect(await licenseStatedInFile("CC-BY-4.0 for code, CC-BY-NC-4.0 for data")).toBeNull();
    expect(await licenseStatedInFile("MIT License")).toBeNull();
    expect(await licenseStatedInFile("")).toBeNull();
  });

  test("the legal-code digests are those of the official texts vendored in scripts/ci/license-texts", async () => {
    const dir = join(import.meta.dir, "..", "scripts", "ci", "license-texts");
    const files: Record<string, string> = {
      "cc-by 4.0": "cc-by-4.0.txt",
      "cc-by-nc 4.0": "cc-by-nc-4.0.txt",
      "cc-by-nc-nd 4.0": "cc-by-nc-nd-4.0.txt",
      "cc-by-nc-sa 4.0": "cc-by-nc-sa-4.0.txt",
      "cc-by-nd 4.0": "cc-by-nd-4.0.txt",
      "cc-by-sa 4.0": "cc-by-sa-4.0.txt",
      "cc0 1.0": "cc0-1.0.txt",
    };
    expect(Object.keys(LEGAL_CODE_DIGESTS).sort()).toEqual(Object.keys(files).sort());
    for (const [key, file] of Object.entries(files)) {
      const text = readFileSync(join(dir, file), "utf-8").replace(/\s+/g, " ").trim();
      const hex = new Bun.CryptoHasher("sha256").update(text).digest("hex");
      expect(hex).toBe(LEGAL_CODE_DIGESTS[key]);
      // Each official text, as a license file, reads as its own license.
      const [license, version] = key.split(" ");
      expect(await licenseStatedInFile(readFileSync(join(dir, file), "utf-8"))).toEqual({
        license,
        version,
      });
    }
  });
});

describe("OSF child component DOIs (#2920)", () => {
  const osfDoi = "10.17605/osf.io/aqrns";
  beforeEach(() => {
    standIn.override(`datacite /dois/${osfDoi}`, {
      status: 200,
      body: JSON.stringify({
        data: {
          attributes: {
            types: { resourceType: "ProjectComponent", resourceTypeGeneral: "Text" },
            titles: [{ title: "EEG Child Component" }],
            creators: [{ name: "Test Author" }],
            publisher: "OSF",
            rightsList: [],
          },
        },
      }),
    });
    standIn.override("osf /v2/nodes/aqrns/?embed=license", {
      status: 200,
      body: JSON.stringify({
        data: {
          id: "aqrns",
          type: "nodes",
          attributes: { title: "EEG Child Component" },
          relationships: {
            license: { data: { id: "563c1cf88c5e4a3877f9e96a", type: "licenses" } },
          },
          embeds: {
            license: {
              data: {
                id: "563c1cf88c5e4a3877f9e96a",
                type: "licenses",
                attributes: {
                  name: "CC-By Attribution 4.0 International",
                  url: "https://creativecommons.org/licenses/by/4.0/legalcode",
                },
              },
            },
          },
        },
      }),
    });
  });

  test("ProjectComponent OSF DOI routes to OSF node resolver instead of source_is_publication", async () => {
    standIn.override("osf /v2/nodes/aqrns/children", {
      status: 200,
      body: JSON.stringify({ data: [], links: { next: null } }),
    });
    const r = await run(inputs("CC-BY-4.0", [{ DOI: osfDoi }]));
    expect(r.sources[0]).toMatchObject({
      id: osfDoi,
      resolver: "osf",
      license: "cc-by",
      status: "resolved",
    });
    expect(r.outcome).toBe("compatible_attribution");
  });
  test("a component's stricter direct child wins with two license parts", async () => {
    // Give the direct child a stricter license (CC BY-NC 4.0) so it overrides the component's CC BY 4.0.
    const child = JSON.parse(readFileSync(join(FIXTURES, "55-osf-children-yb3pq.json"), "utf-8"))
      .data[0];
    child.relationships.children.links.related.meta.count = 0;
    child.embeds.license.data.attributes = {
      name: "CC BY-NC 4.0",
      url: "https://creativecommons.org/licenses/by-nc/4.0/",
    };
    standIn.override("osf /v2/nodes/aqrns/children", {
      status: 200,
      body: JSON.stringify({ data: [child], links: { next: null } }),
    });
    const r = await run(inputs("CC-BY-4.0", [{ DOI: osfDoi }]));
    expect(r.outcome).toBe("needs_permission");
    expect(r.sources[0]).toMatchObject({
      resolver: "osf",
      license: "cc-by-nc",
      parts: [
        { license: "cc-by", version: "4.0" },
        { license: "cc-by-nc", version: "4.0" },
      ],
    });
    expect(standIn.misses).toEqual([]);
  });

  test("a component's child with children stays unresolved without walking the tree", async () => {
    const child = JSON.parse(readFileSync(join(FIXTURES, "55-osf-children-yb3pq.json"), "utf-8"))
      .data[0];
    standIn.override("osf /v2/nodes/aqrns/children", {
      status: 200,
      body: JSON.stringify({ data: [child], links: { next: null } }),
    });
    const r = await run(inputs("CC-BY-4.0", [{ DOI: osfDoi }]));
    expect(r.outcome).toBe("unresolved");
    expect(r.sources[0]).toMatchObject({ resolver: "osf", license: null });
    expect(standIn.requests.filter((k) => k.includes("osf /v2/nodes/"))).toHaveLength(2);
    expect(count(`/v2/nodes/${child.id}`)).toBe(0);
    expect(standIn.misses).toEqual([]);
  });
});

describe("Figshare collections of up to 100 members and the DataCite rightsList fallback (ADR 0139 amendment 2026-12-14, #2880/#2949)", () => {
  const CC_BY_FIGSHARE = {
    name: "CC BY 4.0",
    url: "https://creativecommons.org/licenses/by/4.0/",
  };
  const CC_BY_RIGHTS = [
    {
      rightsIdentifier: "CC-BY-4.0",
      rightsIdentifierScheme: "SPDX",
      rightsUri: "https://creativecommons.org/licenses/by/4.0/legalcode",
    },
  ];

  function dataciteRights(rightsList: unknown[], resourceTypeGeneral = "Dataset"): string {
    return JSON.stringify({
      data: { attributes: { types: { resourceTypeGeneral }, rightsList } },
    });
  }

  function figshareArticleBody(
    id: number,
    opts: { doi?: string; license?: unknown; type?: string } = {},
  ) {
    return {
      id,
      defined_type_name: opts.type ?? "dataset",
      ...(opts.doi ? { doi: opts.doi } : {}),
      title: `Member ${id}`,
      authors: [{ full_name: "Test Author" }],
      license: opts.license ?? null,
    };
  }

  function overrideFigshareArticle(id: number, body: unknown) {
    standIn.override(`/v2/articles/${id}?`, { status: 200, body: JSON.stringify(body) });
  }

  /** Serve a figshare collection's DataCite record and its two member pages. */
  function setupCollectionPages(
    collectionId: number,
    memberIds: number[],
    page2: unknown[] = [],
  ): string {
    const doi = `10.6084/m9.figshare.c.${collectionId}`;
    standIn.override(`datacite /dois/${doi}?`, {
      status: 200,
      body: JSON.stringify({
        data: {
          attributes: {
            types: { resourceTypeGeneral: "Collection" },
            titles: [{ title: `Collection ${collectionId}` }],
            creators: [{ name: "Test Author" }],
            publisher: "figshare",
            rightsList: [],
          },
        },
      }),
    });
    standIn.override(`/v2/collections/${collectionId}/articles?page=1&`, {
      status: 200,
      body: JSON.stringify(memberIds.map((id) => ({ id }))),
    });
    standIn.override(`/v2/collections/${collectionId}/articles?page=2&`, {
      status: 200,
      body: JSON.stringify(page2),
    });
    return doi;
  }

  const figshareUrlInput = (id: number, license = "CC-BY-4.0") =>
    inputs(license, [{ URL: `https://figshare.com/articles/dataset/test/${id}` }]);

  test("MAX_COLLECTION_MEMBERS is 100", () => {
    expect(MAX_COLLECTION_MEMBERS).toBe(100);
  });

  test("a 100-member collection resolves from its members' figshare licenses", async () => {
    const ids = Array.from({ length: 100 }, (_, i) => 910000 + i);
    const doi = setupCollectionPages(880100, ids);
    for (const id of ids) {
      overrideFigshareArticle(id, figshareArticleBody(id, { license: CC_BY_FIGSHARE }));
    }
    const r = await run(inputs("CC-BY-4.0", [{ DOI: doi }]));
    expect(r.outcome).toBe("compatible_attribution");
    expect(r.sources[0]).toMatchObject({
      resolver: "figshare",
      license: "cc-by",
      status: "resolved",
    });
    // The second page is read (and empty); no member needs a DataCite read.
    expect(count("/v2/collections/880100/articles?page=2")).toBe(1);
    expect(count("datacite /dois/")).toBe(1);
    expect(standIn.misses).toEqual([]);
  });

  test("a collection of 101 members is unresolved (a non-empty second page)", async () => {
    const ids = Array.from({ length: 100 }, (_, i) => 911000 + i);
    const doi = setupCollectionPages(880101, ids, [{ id: 911999 }]);
    for (const id of ids) {
      overrideFigshareArticle(id, figshareArticleBody(id, { license: CC_BY_FIGSHARE }));
    }
    const r = await run(inputs("CC-BY-4.0", [{ DOI: doi }]));
    expect(r.outcome).toBe("unresolved");
    expect(r.sources[0]).toMatchObject({ resolver: "figshare", license: null });
    // A collection known to be too big is never read member by member.
    expect(count("/v2/articles/911000?")).toBe(0);
    expect(standIn.misses).toEqual([]);
  });

  test("a short first page with a non-empty second page is unresolved", async () => {
    const doi = setupCollectionPages(880102, [912000, 912001], [{ id: 912002 }]);
    overrideFigshareArticle(912000, figshareArticleBody(912000, { license: CC_BY_FIGSHARE }));
    overrideFigshareArticle(912001, figshareArticleBody(912001, { license: CC_BY_FIGSHARE }));
    const r = await run(inputs("CC-BY-4.0", [{ DOI: doi }]));
    expect(r.outcome).toBe("unresolved");
    expect(r.sources[0]).toMatchObject({ resolver: "figshare", license: null });
    expect(count("/v2/articles/912000?")).toBe(0);
    expect(standIn.misses).toEqual([]);
  });

  test("a failed member read leaves the collection unresolved, naming the first failure", async () => {
    const doi = setupCollectionPages(880103, [913000, 913001, 913002]);
    overrideFigshareArticle(913000, figshareArticleBody(913000, { license: CC_BY_FIGSHARE }));
    standIn.override("/v2/articles/913001?", { status: 503 });
    overrideFigshareArticle(913002, figshareArticleBody(913002, { license: CC_BY_FIGSHARE }));
    const r = await run(inputs("CC-BY-4.0", [{ DOI: doi }]), { retry: NO_RETRY });
    expect(r.outcome).toBe("unresolved");
    expect(r.sources[0]).toMatchObject({ resolver: null, status: "fetch_failed" });
    expect(r.sources[0].evidence_url).toContain("/v2/articles/913001");
    expect(standIn.misses).toEqual([]);
  });

  test("a figshare dataset with no figshare license resolves from the DataCite rightsList, with the DataCite evidence_url", async () => {
    const id = 920001;
    const doi = "10.25452/figshare.plus.920001.v1";
    overrideFigshareArticle(id, figshareArticleBody(id, { doi, license: null }));
    standIn.override(`datacite /dois/${doi}?`, { status: 200, body: dataciteRights(CC_BY_RIGHTS) });
    const r = await run(figshareUrlInput(id));
    expect(r.outcome).toBe("compatible_attribution");
    expect(r.sources[0]).toMatchObject({
      id: doi,
      resolver: "figshare",
      license: "cc-by",
      status: "resolved",
    });
    expect(r.sources[0].evidence_url).toContain("/datacite/dois/");
    expect(r.sources[0].evidence_url).toContain("920001");
    expect(standIn.misses).toEqual([]);
  });

  test("a DataCite rightsList of InC/1.0 alone leaves the figshare dataset unresolved", async () => {
    const id = 920002;
    const doi = "10.25452/figshare.plus.920002.v1";
    overrideFigshareArticle(id, figshareArticleBody(id, { doi, license: null }));
    standIn.override(`datacite /dois/${doi}?`, {
      status: 200,
      body: dataciteRights([
        { rightsUri: "http://rightsstatements.org/vocab/InC/1.0/", rights: "In Copyright" },
      ]),
    });
    const r = await run(figshareUrlInput(id));
    expect(r.outcome).toBe("unresolved");
    expect(r.sources[0]).toMatchObject({ resolver: "figshare", license: null });
    expect(standIn.misses).toEqual([]);
  });

  test("InC/1.0 beside CC0 leaves the figshare dataset unresolved", async () => {
    const id = 920003;
    const doi = "10.25452/figshare.plus.920003.v1";
    overrideFigshareArticle(id, figshareArticleBody(id, { doi, license: null }));
    standIn.override(`datacite /dois/${doi}?`, {
      status: 200,
      body: dataciteRights([
        {
          rightsIdentifier: "CC0-1.0",
          rightsUri: "https://creativecommons.org/publicdomain/zero/1.0/legalcode",
        },
        { rightsUri: "http://rightsstatements.org/vocab/InC/1.0/", rights: "In Copyright" },
      ]),
    });
    const r = await run(figshareUrlInput(id));
    expect(r.outcome).toBe("unresolved");
    expect(r.sources[0]).toMatchObject({ resolver: "figshare", license: null });
    expect(standIn.misses).toEqual([]);
  });

  test("an unrecognized DataCite rights text leaves the figshare dataset unresolved", async () => {
    const id = 920004;
    const doi = "10.25452/figshare.plus.920004.v1";
    overrideFigshareArticle(id, figshareArticleBody(id, { doi, license: null }));
    standIn.override(`datacite /dois/${doi}?`, {
      status: 200,
      body: dataciteRights([
        { rights: "Custom data use agreement", rightsUri: "https://example.org/terms" },
      ]),
    });
    const r = await run(figshareUrlInput(id));
    expect(r.outcome).toBe("unresolved");
    expect(r.sources[0]).toMatchObject({ resolver: "figshare", license: null });
    expect(standIn.misses).toEqual([]);
  });

  test("a DataCite 404 leaves the figshare dataset unresolved", async () => {
    const id = 920005;
    const doi = "10.25452/figshare.plus.920005.v1";
    overrideFigshareArticle(id, figshareArticleBody(id, { doi, license: null }));
    standIn.override(`datacite /dois/${doi}?`, { status: 404 });
    const r = await run(figshareUrlInput(id));
    expect(r.outcome).toBe("unresolved");
    expect(r.sources[0]).toMatchObject({ resolver: "figshare", license: null });
    expect(standIn.misses).toEqual([]);
  });

  test("a DataCite 503 leaves the figshare dataset unresolved and is not cached", async () => {
    const id = 920006;
    const doi = "10.25452/figshare.plus.920006.v1";
    overrideFigshareArticle(id, figshareArticleBody(id, { doi, license: null }));
    standIn.override(`datacite /dois/${doi}?`, { status: 503 });
    const cache = mapCache();
    const r1 = await run(figshareUrlInput(id), { cache, retry: NO_RETRY });
    expect(r1.outcome).toBe("unresolved");
    expect(count(`/dois/${doi}`)).toBe(1);
    const r2 = await run(figshareUrlInput(id), { cache, retry: NO_RETRY });
    expect(r2.outcome).toBe("unresolved");
    // The failed DataCite read was not cached, so the next run asks again.
    expect(count(`/dois/${doi}`)).toBe(2);
    expect(standIn.misses).toEqual([]);
  });

  test("a figshare dataset with a figshare license makes no DataCite request", async () => {
    const id = 920007;
    overrideFigshareArticle(
      id,
      figshareArticleBody(id, { doi: "10.25452/figshare.plus.920007.v1", license: CC_BY_FIGSHARE }),
    );
    const r = await run(figshareUrlInput(id));
    expect(r.outcome).toBe("compatible_attribution");
    expect(r.sources[0]).toMatchObject({
      resolver: "figshare",
      license: "cc-by",
      status: "resolved",
    });
    expect(count("datacite /dois/")).toBe(0);
    expect(standIn.misses).toEqual([]);
  });

  test("a 100-member collection whose members all lack a figshare license makes 203 first requests and resolves", async () => {
    const ids = Array.from({ length: 100 }, (_, i) => 930000 + i);
    const doi = setupCollectionPages(880104, ids);
    for (const id of ids) {
      const memberDoi = `10.25452/figshare.plus.${id}.v1`;
      overrideFigshareArticle(id, figshareArticleBody(id, { doi: memberDoi, license: null }));
      standIn.override(`datacite /dois/${memberDoi}?`, {
        status: 200,
        body: dataciteRights(CC_BY_RIGHTS),
      });
    }
    const r = await run(inputs("CC-BY-4.0", [{ DOI: doi }]));
    expect(r.outcome).toBe("compatible_attribution");
    expect(r.sources[0]).toMatchObject({
      resolver: "figshare",
      license: "cc-by",
      status: "resolved",
    });
    // 1 collection DataCite + 2 list pages + 100 member articles + 100 member DataCite reads.
    expect(standIn.requests.length).toBe(203);
    expect(standIn.misses).toEqual([]);
  });

  test("collection member without figshare license: DataCite InC/1.0 alone leaves collection unresolved", async () => {
    const memberId = 990101;
    const memberDoi = "10.6084/m9.figshare.990101.v1";
    const colDoi = setupCollectionPages(8887530, [memberId]);
    overrideFigshareArticle(
      memberId,
      figshareArticleBody(memberId, { doi: memberDoi, license: null }),
    );
    standIn.override(`datacite /dois/${memberDoi}?`, {
      status: 200,
      body: dataciteRights([
        {
          rights: "Copyright (C) 2026 The Authors.",
          rightsUri: "http://rightsstatements.org/vocab/InC/1.0/",
        },
      ]),
    });
    const r = await run(inputs("CC-BY-4.0", [{ DOI: colDoi }]));
    expect(r.outcome).toBe("unresolved");
    expect(r.sources[0]).toMatchObject({ resolver: "figshare", license: null, status: "resolved" });
  });

  test("collection member without figshare license: DataCite 503 fails the collection and is not cached", async () => {
    const memberId = 990102;
    const memberDoi = "10.6084/m9.figshare.990102.v1";
    const colDoi = setupCollectionPages(8887531, [memberId]);
    overrideFigshareArticle(
      memberId,
      figshareArticleBody(memberId, { doi: memberDoi, license: null }),
    );
    standIn.override(`datacite /dois/${memberDoi}?`, { status: 503, body: "unavailable" });
    const store = new Map<string, SourceRecord>();
    const cache = {
      get: async (k: string) => store.get(k),
      put: async (k: string, r: SourceRecord) => {
        store.set(k, r);
      },
    };
    const r1 = await run(inputs("CC-BY-4.0", [{ DOI: colDoi }]), { cache, retry: NO_RETRY });
    expect(r1.outcome).toBe("unresolved");
    expect(r1.sources[0]).toMatchObject({ resolver: null, status: "fetch_failed" });
    expect(r1.sources[0].evidence_url).toContain("990102");
    expect(count(`/dois/${memberDoi}`)).toBe(1);
    expect(await cache.get(`${RESOLVER_VERSION}:doi4:${colDoi.toLowerCase()}`)).toBeUndefined();
    expect(store.size).toBe(0);
    const r2 = await run(inputs("CC-BY-4.0", [{ DOI: colDoi }]), { cache, retry: NO_RETRY });
    expect(r2.outcome).toBe("unresolved");
    expect(r2.sources[0]).toMatchObject({ resolver: null, status: "fetch_failed" });
    expect(count(`/dois/${memberDoi}`)).toBe(2);
    expect(standIn.misses).toEqual([]);
  });

  test("collection member without figshare license: DataCite 404 leaves collection unresolved", async () => {
    const memberId = 990103;
    const memberDoi = "10.6084/m9.figshare.990103.v1";
    const colDoi = setupCollectionPages(8887532, [memberId]);
    overrideFigshareArticle(
      memberId,
      figshareArticleBody(memberId, { doi: memberDoi, license: null }),
    );
    standIn.override(`datacite /dois/${memberDoi}?`, { status: 404, body: "{}" });
    const r = await run(inputs("CC-BY-4.0", [{ DOI: colDoi }]));
    expect(r.outcome).toBe("unresolved");
    expect(r.sources[0]).toMatchObject({ resolver: "figshare", license: null, status: "resolved" });
  });

  test("collection member without figshare license: DataCite CC0 resolves the collection", async () => {
    const memberId = 990104;
    const memberDoi = "10.6084/m9.figshare.990104.v1";
    const colDoi = setupCollectionPages(8887533, [memberId]);
    overrideFigshareArticle(
      memberId,
      figshareArticleBody(memberId, { doi: memberDoi, license: null }),
    );
    standIn.override(`datacite /dois/${memberDoi}?`, {
      status: 200,
      body: dataciteRights([
        {
          rightsIdentifier: "CC0-1.0",
          rightsIdentifierScheme: "SPDX",
          rightsUri: "https://creativecommons.org/publicdomain/zero/1.0/",
        },
      ]),
    });
    const r = await run(inputs("CC-BY-4.0", [{ DOI: colDoi }]));
    expect(r.outcome).toBe("compatible");
    expect(r.sources[0]).toMatchObject({
      resolver: "figshare",
      license: "cc0",
      status: "resolved",
    });
  });
});
