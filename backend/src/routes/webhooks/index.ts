/**
 * Webhook routes for GitHub Actions integration
 *
 * These endpoints are called by GitHub Actions workflows
 * and authenticated via a shared secret token.
 *
 * Split from the monolithic routes/webhooks.ts (#905, epic #902): the real
 * GitHub webhook (HMAC-verified) lives in ./github.ts; the GitHub-Actions
 * callback endpoints (bearer/callback-token authed) live in ../callbacks/.
 * One shared Hono instance keeps routing semantics identical to pre-split
 * (see ./shared.ts).
 */

import { Hono } from "hono";
import type { Bindings } from "../../types/bindings.js";
import { registerApprovalReleaseRoutes } from "../callbacks/approval-release.js";
import { registerArchiveReadyRoutes } from "../callbacks/archive-ready.js";
import { registerHeartbeatRoutes } from "../callbacks/heartbeat.js";
import { registerIdentifierScreenRepullCallbackRoutes } from "../callbacks/identifier-screen-repull.js";
import { registerIdentifierScreenRoutes } from "../callbacks/identifier-screen.js";
import { registerIdentifierSweepCallbackRoutes } from "../callbacks/identifier-sweep.js";
import { registerImportStateRoutes } from "../callbacks/import-state.js";
import { registerLlmEnrichRoutes } from "../callbacks/llm-enrich.js";
import { registerManifestCallbackRoutes } from "../callbacks/manifest.js";
import { registerPrReviewRoutes } from "../callbacks/pr-review.js";
import { registerPrescreenRoutes } from "../callbacks/prescreen.js";
import { registerPublicationReviewRoutes } from "../callbacks/publication-review.js";
import { registerRecordsReadyRoutes } from "../callbacks/records-ready.js";
import { registerReleaseOnMergeRoutes } from "../callbacks/release-on-merge.js";
import { registerRepullStateCallbackRoutes } from "../callbacks/repull-state.js";
import { registerStorageLocationRoutes } from "../callbacks/storage-location.js";
import { registerTapisCallbackRoutes } from "../callbacks/tapis.js";
import { registerVersionDoiRoutes } from "../callbacks/version-doi.js";
import { registerZarrReadyRoutes } from "../callbacks/zarr-ready.js";
import { registerGithubWebhookRoutes } from "./github.js";

const webhooks = new Hono<{ Bindings: Bindings }>();

// Monolith registration order preserved, except /manifest-failed now
// registers beside /manifest-ready. All webhook paths are distinct static
// paths, so registration order is not load-bearing (pinned by
// test/webhooks-route-inventory.unit.test.ts).
registerVersionDoiRoutes(webhooks);
registerReleaseOnMergeRoutes(webhooks);
registerStorageLocationRoutes(webhooks);
registerManifestCallbackRoutes(webhooks);
registerPrescreenRoutes(webhooks);
registerPrReviewRoutes(webhooks);
registerPublicationReviewRoutes(webhooks);
registerApprovalReleaseRoutes(webhooks);
registerIdentifierScreenRoutes(webhooks);
registerIdentifierSweepCallbackRoutes(webhooks);
registerIdentifierScreenRepullCallbackRoutes(webhooks);
registerRepullStateCallbackRoutes(webhooks);
registerImportStateRoutes(webhooks);
registerLlmEnrichRoutes(webhooks);
registerGithubWebhookRoutes(webhooks);
registerZarrReadyRoutes(webhooks);
registerArchiveReadyRoutes(webhooks);
registerRecordsReadyRoutes(webhooks);
registerTapisCallbackRoutes(webhooks);
registerHeartbeatRoutes(webhooks);

export default webhooks;
