import type { Hono } from "hono";
import { StorageLocationError, parseStorageLocation } from "../../../../shared/storage-location.js";
import { timingSafeEqual } from "../../lib/constant-time.js";
import { isValidDatasetId } from "../../services/datasetId.js";
import { type StorageLocationRow, storageRootOf } from "../../services/storage-root.js";
import type { Bindings } from "../../types/bindings.js";

/**
 * Where a dataset is stored, for the jobs that run outside the Worker (ADR 0194, #3320).
 *
 * A job asks when it runs, before it touches storage, and stops when this does not answer: a
 * location sent in a dispatch payload could be stale by then, and a guessed one is the wrong root.
 * `location` is in the answer because the root alone cannot say that the files are being moved
 * (`promoting`, `migrating`, `returning`), when a job must not write to it. The jobs of `nemarDatasets/.github`
 * refuse a write for the first, and every use for a location they do not know.
 */
export function registerStorageLocationRoutes(webhooks: Hono<{ Bindings: Bindings }>): void {
  webhooks.get("/storage-location/:dataset_id", async (c) => {
    c.header("Cache-Control", "no-store");

    const token = c.req.header("X-Webhook-Token");
    const expectedToken = c.env.NEMAR_WEBHOOK_TOKEN ?? c.env.GITHUB_WEBHOOK_SECRET;
    if (!expectedToken) {
      console.error(
        "[storage-location] no webhook secret configured (NEMAR_WEBHOOK_TOKEN/GITHUB_WEBHOOK_SECRET both unset or empty)",
      );
      return c.json({ error: "Invalid webhook token" }, 401);
    }
    if (!token || !timingSafeEqual(token, expectedToken)) {
      return c.json({ error: "Invalid webhook token" }, 401);
    }

    const datasetId = c.req.param("dataset_id");
    if (!isValidDatasetId(datasetId)) {
      return c.json({ error: "A valid dataset_id is required" }, 400);
    }

    let row: StorageLocationRow | null;
    try {
      row = await c.env.DB.prepare(
        "SELECT dataset_id, storage_location FROM datasets WHERE dataset_id = ?",
      )
        .bind(datasetId)
        .first<StorageLocationRow>();
    } catch (error) {
      console.error(`[storage-location] D1 query failed for ${datasetId}:`, error);
      return c.json({ error: "Database unavailable" }, 503);
    }
    if (!row) return c.json({ error: "Dataset not found" }, 404);

    try {
      return c.json({
        dataset_id: row.dataset_id,
        location: parseStorageLocation(row.storage_location),
        root: storageRootOf(row),
      });
    } catch (error) {
      if (!(error instanceof StorageLocationError)) throw error;
      console.error(`[storage-location] ${datasetId}: ${error.message}`);
      return c.json({ error: "The dataset's storage location is not one this server knows" }, 500);
    }
  });
}
