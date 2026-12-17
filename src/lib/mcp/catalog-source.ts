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
import type { CatalogSource } from "../../../shared/mcp/deps.js";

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
