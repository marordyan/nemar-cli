/**
 * Moving private datasets from their public root to `prepublish/` (ADR 0194, #3323):
 *
 *   GET  /admin/storage/migrations       admin   every private dataset that is not wholly there, and why not
 *   POST /admin/storage/migrations/:id   admin   one dataset, one call's worth: `services/dataset-migration.ts`
 *
 * A call changes nothing unless its body says `execute: true` and repeats the id of the path in `confirm`, and is
 * then accepted only with an API key: a session cookie rides along with whatever a browser can be made to send.
 * Each step writes its own audit row (`storage.migration.*`), in one batch with what it records.
 */

import {
  STORAGE_MIGRATION_KEYS,
  type StorageMigrationList,
  type StorageMigrationRefusal,
  storageMigrationRequestSchema,
} from "../../../../shared/contract/storage-migration.js";
import { privateEntryOf } from "../../services/bucket-policy.js";
import { migrationCall } from "../../services/dataset-migration.js";
import { isValidDatasetId } from "../../services/datasetId.js";
import { type Move, listUnmoved, phaseOf, whyNotMovable } from "../../services/migration-record.js";
import { getBucketPolicy, s3OptionsFromEnv } from "../../services/s3.js";
import type { AdminRouter } from "./shared.js";

const refused = (error: string, code: string): StorageMigrationRefusal => ({ error, code });

export function registerStorageMigrationRoutes(admin: AdminRouter): void {
  admin.get("/storage/migrations", async (c) => {
    c.header("Cache-Control", "no-store");
    const options = s3OptionsFromEnv(c.env);
    const [rows, policy] = await Promise.all([listUnmoved(c.env.DB), getBucketPolicy(options)]);
    const answer: StorageMigrationList = {
      bucket: options.bucket,
      datasets: rows.map((row) => {
        const step = phaseOf(row as unknown as Move);
        return {
          dataset_id: row.dataset_id,
          location: row.storage_location,
          step,
          bytes: row.file_size,
          files: row.total_files,
          entry: privateEntryOf(policy, options.bucket, row.dataset_id),
          request: row.request,
          blocked: step === "public" ? whyNotMovable(row, c.env) : null,
          stopped: row.stopped_reason,
        };
      }),
    };
    return c.json(answer);
  });

  admin.post("/storage/migrations/:id", async (c) => {
    c.header("Cache-Control", "no-store");
    const datasetId = c.req.param("id");
    if (!isValidDatasetId(datasetId)) {
      return c.json(refused("That is not a dataset id.", "invalid_id"), 400);
    }
    const raw: unknown = await c.req.json().catch(() => null);
    const body = storageMigrationRequestSchema.safeParse(raw);
    // The schema is not strict, so that an old CLI is not broken by a new field; a key nobody knows is refused
    // here, or a misspelled one would run something else than was meant.
    if (
      !body.success ||
      Object.keys(raw as object).some((k) => !STORAGE_MIGRATION_KEYS.includes(k))
    ) {
      return c.json(
        refused(
          `The body has to be JSON with an "action", and may hold only ${STORAGE_MIGRATION_KEYS.join(", ")}.`,
          "invalid_body",
        ),
        400,
      );
    }
    const request = body.data;
    if (request.execute === true) {
      if (c.get("authMethod") !== "token") {
        return c.json(
          refused("A dataset is moved only with an API key: use the CLI.", "origin_not_allowed"),
          403,
        );
      }
      if (request.confirm !== datasetId) {
        return c.json(
          refused(
            `Nothing was done: "confirm" has to repeat the dataset's id, ${datasetId}.`,
            "not_confirmed",
          ),
          400,
        );
      }
    }
    const call = migrationCall({
      env: c.env,
      actor: { userId: c.get("user").id },
      datasetId,
      request,
    });
    // With the queue bound, a call whose caller has gone away comes to its end: it hands the work to the lanes, which
    // need no caller, and gives the move back (ADR 0195).
    if (c.env.COPY_LANES) c.executionCtx.waitUntil(call.catch(() => {}));
    const { status, body: said } = await call;
    return c.json(said, status);
  });
}
