/**
 * How nemar-api describes itself: `GET` and `HEAD` `/.well-known/nemar-backend`, a descriptor of the
 * contract in `shared/contract/backend.ts` (ADR 0197). A client that reads several NEMAR backends
 * learns from it which dataset ids are this one's, what it serves and at which paths.
 *
 * The document is the same for every caller: it is built once, from constants, and the handler reads
 * nothing of the request but its path. It holds paths and no address, so it is true under every name
 * the API answers to (`api.nemar.org`, `api-test.nemar.org` and the `workers.dev` name a dev build of
 * the CLI uses), and the route does not ask for the issuer's host as `oidc-discovery.ts` does. Under
 * the legacy `/nemar` mount the paths would be wrong, so there it is the API's unrouted 404. The zarr,
 * MCP and derivative hosts never reach the API app, and the data host reaches it only under `/data`.
 *
 * It declares `catalog` and `manifest` and nothing else: this Worker serves no git and no object by
 * its key on this origin, and a capability is declared only when the conformance suite of the version
 * declared has cases for it.
 */

import { Hono } from "hono";
// The version the Worker reports everywhere (index.ts, "Single source of truth for the version").
import pkg from "../../../package.json" with { type: "json" };
import {
  BACKEND_API_VERSION_HEADER,
  BACKEND_CONTRACT_NAME,
  BACKEND_CONTRACT_VERSION,
  BACKEND_DESCRIPTOR_PATH,
  type BackendDescriptor,
} from "../../../shared/contract/backend.js";
import { notFoundResponse } from "../lib/not-found.js";
import { DATASET_ID_PREFIXES } from "../services/datasetId.js";
import type { Bindings, Variables } from "../types/bindings.js";

const DESCRIPTOR: BackendDescriptor = {
  contract: BACKEND_CONTRACT_NAME,
  contract_version: BACKEND_CONTRACT_VERSION,
  name: "nemar",
  api_version: pkg.version,
  openapi: { path: "/openapi.json", auth: "none" },
  auth: { methods: ["api_key", "session"] },
  datasets: {
    // Six digits, as `formatDatasetId` writes them. `isValidDatasetId` also stops at 99999, which this
    // does not say: a match is a reason to ask, and the item route answers a number above it with a 400.
    ids: { prefixes: DATASET_ID_PREFIXES, digits: 6 },
    list: {
      items: "/datasets",
      id: "/dataset_id",
      name: "/name",
      // 200 is the list's own ceiling (`GET /datasets`, routes/datasets/catalog.ts).
      paging: { style: "offset", param: "offset", limit: { param: "limit", max: 200 } },
    },
    // A published version's tag, `v1.0.0`; null for a dataset that has none.
    current_ref: "/dataset/latest_version",
  },
  capabilities: ["catalog", "manifest"],
  routes: {
    catalog_list: "/datasets",
    catalog_item: "/datasets/{id}",
    manifest: "/data/{id}/{ref}/manifest.json",
  },
  agreements: [],
};

const BODY = JSON.stringify(DESCRIPTOR);

export const backendDescriptorRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>();

backendDescriptorRoutes.get(BACKEND_DESCRIPTOR_PATH, (c) => {
  // The path the router matched by, decoded: under `/nemar`, however that is spelled, it is longer.
  if (c.req.path !== BACKEND_DESCRIPTOR_PATH) return notFoundResponse(c);
  return c.body(BODY, 200, {
    "Content-Type": "application/json",
    "Cache-Control": "public, max-age=300",
    [BACKEND_API_VERSION_HEADER]: DESCRIPTOR.api_version,
  });
});
