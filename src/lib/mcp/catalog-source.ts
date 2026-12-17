/**
 * The CLI host's {@link CatalogSource} (ADR 0185 decision 2): one anonymous
 * `GET <api>/datasets/:id`, no API key and no cookie, projected to the eight
 * fields the recording tools read.
 *
 * The detail route answers any dataset a caller may see, and for an anonymous
 * caller that is every public row, whatever its `status` or sandbox flag, so
 * the Worker's public-row predicate is re-applied here on what came back:
 * active, public, and not sandbox unless exemplar. Anything else is `null`, the
 * same answer the Worker gives, so the tools say "dataset not found".
 */

import { z } from "zod";
import { catalogItemSchema } from "../../../shared/contract/dataset.js";
import type { CatalogSource } from "../../../shared/mcp/deps.js";

const detailEnvelopeSchema = z.object({ dataset: catalogItemSchema });

/** Give up on a catalog request after this long. */
const CATALOG_TIMEOUT_MS = 30_000;

export interface PublicCatalogOptions {
  /** The API base, no trailing slash needed (`getApiUrl()` in the CLI). */
  apiUrl: string;
  /** The transport; global `fetch` unless a test needs another one. */
  fetch?: typeof fetch;
  /** Told about every row served, so a host can key its caches on the conversion. */
  onRow?: (row: {
    datasetId: string;
    sourceCommit: string | null;
    convertedAt: string | null;
  }) => void;
}

export function publicCatalogSource(options: PublicCatalogOptions): CatalogSource {
  const base = options.apiUrl.replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  return {
    async loadPublicDatasetRow(datasetId) {
      const response = await doFetch(`${base}/datasets/${encodeURIComponent(datasetId)}`, {
        headers: { Accept: "application/json" },
        credentials: "omit",
        signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
      });
      // 404: unknown or not visible to an anonymous caller. 400: not a dataset id.
      if (response.status === 404 || response.status === 400) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`the NEMAR catalog answered HTTP ${response.status} for ${datasetId}`);
      }
      const parsed = detailEnvelopeSchema.safeParse(await response.json());
      if (!parsed.success) {
        throw new Error(
          `the NEMAR catalog's answer for ${datasetId} was not a dataset: ${parsed.error.issues[0]?.message ?? "unknown"}`,
        );
      }
      const d = parsed.data.dataset;
      if (d.status !== "active" || d.visibility !== "public") return null;
      if (d.is_sandbox === 1 && d.is_exemplar !== 1) return null;
      options.onRow?.({
        datasetId: d.dataset_id,
        sourceCommit: d.zarr_source_commit ?? null,
        convertedAt: d.zarr_converted_at ?? null,
      });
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
