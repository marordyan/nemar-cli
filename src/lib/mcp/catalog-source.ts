/**
 * The CLI host's {@link CatalogSource} (ADR 0198 decision 2): one anonymous
 * `GET <api>/datasets/:id`, no API key and no cookie, projected to the eight
 * fields the recording tools read.
 *
 * The detail route answers any dataset a caller may see, and for an anonymous
 * caller that is every public row, whatever its `status` or sandbox flag, so
 * the Worker's public-row predicate is re-applied here on what came back:
 * active, public, and not sandbox unless exemplar. Anything else is `null`, the
 * same answer the Worker gives, so the tools say "dataset not found".
 *
 * Redirects are followed by hand, as the index source does, so only a failure before any
 * answer counts as offline ({@link NetworkUnreachableError}).
 */

import { z } from "zod";
import { type CatalogSource, NetworkUnreachableError } from "../../../shared/mcp/deps.js";
import { publicUrlOr } from "../public-url.js";
import { API_URL_SETTING, createPublicFetcher } from "../zarr-engine/http.js";

/**
 * The fields the tools and the public-row filter read, as `catalogItemSchema` declares them
 * (`shared/contract/dataset.ts`) except that an unset column may be null. The full schema is a
 * contract check the route itself only logs (`deferContractCheck`), and it rejects a row whose
 * optional text columns are null (`modalities`, `authors`, `file_size`), which a freshly created
 * dataset has; a tool that needs eight fields must not refuse a dataset over the other forty.
 */
const nullableText = z.string().nullable().optional();
const flag = z.number().int().nullable().optional();
const catalogRowSchema = z.object({
  dataset_id: z.string(),
  status: z.string(),
  visibility: z.string(),
  is_sandbox: flag,
  is_exemplar: flag,
  concept_doi: nullableText,
  license: nullableText,
  zarr_status: z.enum(["pending", "ready", "failed"]).nullable().optional(),
  zarr_store_count: z.number().int().nullable().optional(),
  zarr_source_commit: nullableText,
  zarr_converted_at: nullableText,
  zarr_verify_status: z.enum(["verified", "failed", "unverifiable"]).nullable().optional(),
});
const detailEnvelopeSchema = z.object({ dataset: catalogRowSchema });

/** Give up on a catalog request after this long. */
const CATALOG_TIMEOUT_MS = 30_000;

export interface PublicCatalogOptions {
  /** The API base, no trailing slash needed (`getApiUrl()` in the CLI). */
  apiUrl: string;
  /** The transport; global `fetch` unless a test needs another one. */
  fetch?: typeof fetch;
}

export function publicCatalogSource(options: PublicCatalogOptions): CatalogSource {
  const base = options.apiUrl.replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  return {
    async loadPublicDatasetRow(datasetId) {
      let response: Response;
      let answered = false;
      let unreachable = false;
      const publicFetch = createPublicFetcher(
        async (url, init) => {
          try {
            const hop = await doFetch(url, {
              ...init,
              signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
            });
            answered = true;
            return hop;
          } catch (err) {
            if (!answered) unreachable = true;
            throw err;
          }
        },
        [{ base, label: API_URL_SETTING }],
      );
      try {
        response = await publicFetch(`${base}/datasets/${encodeURIComponent(datasetId)}`, {
          headers: { Accept: "application/json" },
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        if (unreachable) {
          throw new NetworkUnreachableError(
            `could not reach the NEMAR catalog at ${publicUrlOr(base, base, API_URL_SETTING)} for ${datasetId} (${detail}); check the network and try again`,
          );
        }
        throw new Error(
          `the NEMAR catalog could not be read for ${datasetId} (${detail}); try again later`,
        );
      }
      // 404: unknown or not visible to an anonymous caller. 400: not a dataset id.
      if (response.status === 404 || response.status === 400) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(
          `the NEMAR catalog answered HTTP ${response.status} for ${datasetId}; try again later`,
        );
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch (err) {
        throw new Error(
          `the NEMAR catalog's answer for ${datasetId} was not valid JSON (${err instanceof Error ? err.message : String(err)}); try again later`,
        );
      }
      const parsed = detailEnvelopeSchema.safeParse(body);
      if (!parsed.success) {
        throw new Error(
          `the NEMAR catalog's answer for ${datasetId} was not a dataset: ${parsed.error.issues[0]?.message ?? "unknown"}`,
        );
      }
      const d = parsed.data.dataset;
      if (d.status !== "active" || d.visibility !== "public") return null;
      // The Worker's SQL, as written: is_sandbox = 0 OR is_sandbox IS NULL OR is_exemplar = 1.
      const publicRow = d.is_sandbox == null || d.is_sandbox === 0 || d.is_exemplar === 1;
      if (!publicRow) return null;
      return {
        dataset_id: d.dataset_id,
        concept_doi: d.concept_doi ?? null,
        license: d.license ?? null,
        zarr_status: d.zarr_status ?? null,
        zarr_store_count: d.zarr_store_count ?? null,
        zarr_source_commit: d.zarr_source_commit ?? null,
        zarr_converted_at: d.zarr_converted_at ?? null,
        zarr_verify_status: d.zarr_verify_status ?? null,
      };
    },
  };
}
