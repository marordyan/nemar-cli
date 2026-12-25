import type { Hono } from "hono";
import { timingSafeEqual } from "../../lib/constant-time.js";
import { isValidDatasetId } from "../../services/datasetId.js";
import { publicationEvidence, readPublicationFacts } from "../../services/publication-evidence.js";
import type { Bindings } from "../../types/bindings.js";

/** Shared by both dispatch paths under "Dataset automation runs from central shared workflows, not per-repo copies". */
export function registerReleaseOnMergeRoutes(webhooks: Hono<{ Bindings: Bindings }>): void {
  webhooks.get("/release-on-merge", async (c) => {
    const token = c.req.header("X-Webhook-Token");
    const expectedToken = c.env.NEMAR_WEBHOOK_TOKEN ?? c.env.GITHUB_WEBHOOK_SECRET;
    if (!expectedToken) {
      console.error(
        "[release-on-merge] no webhook secret configured (NEMAR_WEBHOOK_TOKEN/GITHUB_WEBHOOK_SECRET both unset or empty)",
      );
      return c.json({ error: "Invalid webhook token" }, 401);
    }
    if (!token || !timingSafeEqual(token, expectedToken)) {
      return c.json({ error: "Invalid webhook token" }, 401);
    }

    const datasetId = c.req.query("dataset_id");
    if (!datasetId || !isValidDatasetId(datasetId)) {
      return c.json({ error: "A valid dataset_id is required" }, 400);
    }

    try {
      const facts = await readPublicationFacts(c.env.DB, datasetId);
      // Repositories outside this catalog retain their existing merge behavior.
      const tagOnMerge = !facts || publicationEvidence(facts).length > 0;
      return c.json({ dataset_id: datasetId, tag_on_merge: tagOnMerge });
    } catch (error) {
      console.error(`[release-on-merge] D1 query failed for ${datasetId}:`, error);
      return c.json({ error: "Database unavailable" }, 503);
    }
  });
}
