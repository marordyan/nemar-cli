/**
 * `index.json` as the downloader accepts it from a loopback Zarr base, and as a downloaded copy
 * holds it on disk: the published schema, with bases that may be plain `http`. The reader of
 * either must check the bases against the host policy (`checkHost`) itself.
 */

import { z } from "zod";
import { zarrIndexSchema } from "../../../shared/contract/zarr-index.js";

export const loopbackIndexSchema = zarrIndexSchema.extend({
  contract_base: z.string(),
  data_base: z.string(),
  events_parquet: z.string().optional(),
});
