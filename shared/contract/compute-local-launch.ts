/**
 * The local launch specification, `nemar.local-launch.v1` (ADR 0134 decision 8, epic #2324 phase 6):
 * the file a person hands the launcher's standalone entry (`nemar-launch-local --spec FILE`) to run one
 * job on their own machine, with no NEMAR service involved.
 *
 * THE JSON SCHEMA NEXT TO THIS FILE (`compute-local-launch.schema.json`) IS COPIED BYTE FOR BYTE BY
 * `nemarOrg/nemar-process` (`launcher/schema/compute-local-launch.v1.json`), whose launcher parses the
 * file. `test/compute-local-launch-contract.unit.test.ts` holds the two to each other.
 *
 * It is the launch specification (`./compute-launch.ts`) without what only NEMAR's service gives: no
 * `job_id`, `api_base`, `job_token` or `limits`, and no NEMAR `datasets`. What runs, and how, is the
 * same: `runtime`, `entry`, `command`, `args`, `bundle`, `image`, `env` and `resources` are the launch
 * specification's own members, with its rules (exactly one of `entry` and `command`; an `entry` comes
 * with the `bundle` that holds it; the image file and the image reference are the ones the image
 * digest names). A test holds those members of the two JSON Schemas equal, value for value.
 *
 * It adds a required `format` word and `datasets` as names only: the person binds each name to a
 * directory on their own machine on the command line (`--data NAME=DIR`), never in this file, so the
 * file holds no host path. Because each document has a key the other refuses (`format` here, `job_id`
 * there), a launch specification and a local one can never be taken for each other.
 *
 * The shared members keep the launch specification's descriptions, which describe the service path.
 * Standalone, the bundle is the archive given with `--code FILE` (the launcher asks no Worker for it),
 * and `image.sif` is relative to the directory given with `--sif-root DIR`, not `NEMAR_SIF_ROOT`.
 *
 * The text is read under the launch specification's own encoding rules: printable ASCII JSON, at most
 * {@link LOCAL_LAUNCH_MAX_BYTES} bytes, no duplicate keys, no fractions. Its digest is the SHA-256 of
 * the file's bytes.
 *
 * It is closed (`.strict()`) at every level: a mistyped key is a bug to refuse. Like
 * `./compute-launch.ts`, this file is exempted by name in `test/contract-schemas.test.ts`.
 *
 * Nothing here reads a clock, a database or a network.
 */

import { z } from "zod";
import {
  LAUNCH_SPEC_MAX_BYTES,
  LAUNCH_SPEC_MAX_DATASETS,
  LaunchSpecSchema,
  refineRunnable,
} from "./compute-launch.js";

/** The format word every local launch specification carries; a later version is refused by name. */
export const LOCAL_LAUNCH_FORMAT = "nemar.local-launch.v1";

/** The largest local launch specification, in bytes: the launch specification's own bound. */
export const LOCAL_LAUNCH_MAX_BYTES = LAUNCH_SPEC_MAX_BYTES;

/** The most datasets one local job names: the launch specification's own bound. */
export const LOCAL_LAUNCH_MAX_DATASETS = LAUNCH_SPEC_MAX_DATASETS;

/**
 * A dataset's name: the directory under `/data` the job reads it from, and the `NAME` of
 * `--data NAME=DIR`. A letter or digit, then up to 63 letters, digits, `.`, `_` or `-`.
 */
export const LOCAL_DATASET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The members a local job shares with the launch specification, taken from it, not copied. Read from
 * `.shape` because zod refuses `.pick()` on an object schema that carries a refinement.
 */
const { runtime, entry, command, args, bundle, image, env, resources } = LaunchSpecSchema.shape;
const shared = { runtime, entry, command, args, bundle, image, env, resources };

/** One dataset a local job reads: its name only. */
export const LocalLaunchDatasetSchema = z
  .object({ name: z.string().regex(LOCAL_DATASET_NAME_RE) })
  .strict();

/**
 * The local launch specification. Every key but `entry`, `command` and `bundle` is required, as in the
 * launch specification. No unknown key is accepted, at any level.
 */
export const LocalLaunchSpecSchema = z
  .object({
    format: z.literal(LOCAL_LAUNCH_FORMAT),
    ...shared,
    datasets: z.array(LocalLaunchDatasetSchema).max(LOCAL_LAUNCH_MAX_DATASETS),
  })
  .strict()
  .superRefine((spec, ctx) => {
    // The launch specification's own rules (one of entry and command, the bundle, both image rules).
    refineRunnable(spec, ctx);
    const seen = new Set<string>();
    spec.datasets.forEach((d, i) => {
      if (seen.has(d.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["datasets", i, "name"],
          message: "a dataset name is given twice",
        });
      }
      seen.add(d.name);
    });
  });

export type LocalLaunchDataset = z.infer<typeof LocalLaunchDatasetSchema>;
export type LocalLaunchSpec = z.infer<typeof LocalLaunchSpecSchema>;
