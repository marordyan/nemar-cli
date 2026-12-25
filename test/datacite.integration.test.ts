/**
 * DataCite / llm-enrich integration tests that reach live external services.
 *
 * validateMeshTerms confirms a MeSH term against the live NLM MeSH API, so these
 * tests make real network calls and are non-deterministic (an NLM outage or slow
 * response fails them). They must NOT gate the required unit-pure tier or the
 * deploy gate; the `*.integration.test.ts` suffix keeps them in the
 * integration-dev tier, which is soft on dev and required on main (see the
 * test.yml / deploy-backend.yml classifiers, #963).
 *
 * NLM is not NEMAR's service, so its outage must not block a release: the two
 * tests that reach it run only when a probe gets an answer from NLM, and are
 * skipped, with a GitHub warning annotation, when the probe gets a network
 * error, no answer within 60 seconds (counted as an outage on purpose), a 429
 * or a 5xx. Any other answer (2xx, or a 4xx that means the API changed) runs
 * them. Without a database validateMeshTerms asks NLM directly; an NLM that
 * cannot answer hands the term to OLS4, which may confirm or correct but never
 * strips, so a strip here is NLM's own "no match", which the invalid-term test
 * also asserts directly. The live calls get a 30-second lookup timeout instead
 * of the 10-second default, so a slow NLM that still answers decides the verdict.
 */

import { describe, expect, test } from "bun:test";
import { validateMeshTerms } from "../backend/src/services/llm-enrich";
import type { NemarMetadataV2 } from "../shared/datacite-constants";
import { allowLiveHosts } from "./helpers/network-guard";

allowLiveHosts(["id.nlm.nih.gov", "www.ebi.ac.uk"], "Look up live MeSH terms and their fallback.");

// CI has seen one NLM answer take 25 seconds, so the default 30-second budget leaves no margin.
// Only the two tests that reach the live API get this budget; their assertions are unchanged.
// The invalid-term test spends at most 2 x 25 s on its direct NLM fetches and 2 x 30 s on the
// exact and contains lookups (an NLM timeout handing over to OLS4 stays inside the same sum),
// 110 s in all, under this limit.
const NLM_TIMEOUT_MS = 120_000;

const NLM_PROBE_URL =
  "https://id.nlm.nih.gov/mesh/lookup/descriptor?label=Electroencephalography&match=exact&limit=1";

/** Returns why NLM counts as down, or null when it answered. */
async function nlmOutageReason(): Promise<string | null> {
  try {
    const resp = await fetch(NLM_PROBE_URL, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(60_000),
    });
    await resp.body?.cancel();
    return resp.status >= 500 || resp.status === 429 ? `HTTP ${resp.status}` : null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

const NLM_OUTAGE = await nlmOutageReason();
if (NLM_OUTAGE !== null) {
  console.warn(
    `::warning::NLM MeSH API unreachable (${NLM_OUTAGE}); skipping the two live NLM tests in test/datacite.integration.test.ts`,
  );
}
const liveNlmTest = test.skipIf(NLM_OUTAGE !== null);

describe("validateMeshTerms", () => {
  test("returns unchanged metadata when no keywords", async () => {
    const metadata: NemarMetadataV2 = { version: "2.0" };
    const { metadata: result, log } = await validateMeshTerms(metadata);
    expect(result).toEqual(metadata);
    expect(log).toHaveLength(0);
  });

  test("strips non-MeSH schemes without calling API", async () => {
    const metadata: NemarMetadataV2 = {
      version: "2.0",
      keywords: [
        {
          term: "Brain",
          subject_scheme: "LCSH",
          scheme_uri: "http://id.loc.gov/authorities/subjects",
        },
        { term: "Neuroscience", subject_scheme: "FAST" },
        { term: "plain keyword" },
      ],
    };
    const { metadata: result, log } = await validateMeshTerms(metadata);
    // LCSH and FAST schemes should be stripped
    expect(log).toHaveLength(2);
    expect(log[0].action).toBe("scheme_removed");
    expect(log[1].action).toBe("scheme_removed");
    // Keywords should remain but without schemes
    expect(result.keywords).toHaveLength(3);
    expect(result.keywords?.[0].subject_scheme).toBeUndefined();
    expect(result.keywords?.[1].subject_scheme).toBeUndefined();
    // Plain keyword passes through untouched
    expect(result.keywords?.[2]).toEqual({ term: "plain keyword" });
  });

  liveNlmTest(
    "confirms valid MeSH term via NLM API",
    async () => {
      const metadata: NemarMetadataV2 = {
        version: "2.0",
        keywords: [{ term: "Electroencephalography", subject_scheme: "MeSH" }],
      };
      const { metadata: result, log } = await validateMeshTerms(metadata, { timeoutMs: 30_000 });
      expect(log).toHaveLength(1);
      expect(log[0].action).toBe("confirmed");
      expect(log[0].source).toBe("nlm");
      expect(log[0].mesh_uri).toContain("nlm.nih.gov/mesh");
      expect(result.keywords?.[0].value_uri).toContain("nlm.nih.gov/mesh");
      expect(result.keywords?.[0].subject_scheme).toBe("MeSH");
    },
    NLM_TIMEOUT_MS,
  );

  liveNlmTest(
    "strips scheme from invalid MeSH term",
    async () => {
      const metadata: NemarMetadataV2 = {
        version: "2.0",
        keywords: [{ term: "BrainWaveStuff123NotReal", subject_scheme: "MeSH" }],
      };
      // NLM itself must answer "no match", so the verdict below is not a swallowed failure.
      for (const match of ["exact", "contains"]) {
        const resp = await fetch(
          `https://id.nlm.nih.gov/mesh/lookup/descriptor?label=BrainWaveStuff123NotReal&match=${match}&limit=1`,
          { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(25_000) },
        );
        expect(resp.status).toBe(200);
        expect(await resp.json()).toEqual([]);
      }
      const { metadata: result, log } = await validateMeshTerms(metadata, { timeoutMs: 30_000 });
      expect(log).toHaveLength(1);
      expect(log[0].action).toBe("scheme_removed");
      expect(log[0].source).toBe("nlm");
      expect(result.keywords?.[0].subject_scheme).toBeUndefined();
      expect(result.keywords?.[0].term).toBe("BrainWaveStuff123NotReal");
    },
    NLM_TIMEOUT_MS,
  );
});
