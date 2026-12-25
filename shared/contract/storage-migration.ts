/**
 * Moving a private dataset from its public root to `prepublish/`: wire contract (ADR 0194, #3323).
 *
 *   GET  /admin/storage/migrations       every private dataset that is not wholly under `prepublish/`
 *   POST /admin/storage/migrations/:id   one call's worth of one dataset's move, or what it would be
 *
 * An operator surface, kept out of ./index.ts like ./storage-policy.ts. Zero deps beyond zod.
 */

import { z } from "zod";

/**
 * `move`: go on with the move. `rollback`: take it back. `drop_entries`: for a dataset whose move is complete but
 * for its policy entry, drop the entries of every such dataset of its decade in one write.
 */
export const STORAGE_MIGRATION_ACTIONS = ["move", "rollback", "drop_entries"] as const;
export type StorageMigrationAction = (typeof STORAGE_MIGRATION_ACTIONS)[number];

/**
 * Nothing is changed unless `execute` is true AND `confirm` repeats the id of the path. The route refuses a key it
 * does not know ({@link STORAGE_MIGRATION_KEYS}), so a misspelled one never runs a different action.
 */
export const storageMigrationRequestSchema = z.object({
  action: z.enum(STORAGE_MIGRATION_ACTIONS),
  execute: z.boolean().optional(),
  confirm: z.string().optional(),
  /** How the depositor said that the dataset will be published; needed when it has no open request. */
  publication_intended: z.string().trim().min(10).max(1000).optional(),
  /** The `continuation` of the answer before, while files are being checked. */
  continuation: z.string().max(4000).optional(),
});
export const STORAGE_MIGRATION_KEYS: readonly string[] = Object.keys(
  storageMigrationRequestSchema.shape,
);
export type StorageMigrationRequest = z.infer<typeof storageMigrationRequestSchema>;

const count = z.number().int().nonnegative();

export const storageMigrationResponseSchema = z.object({
  dataset_id: z.string(),
  action: z.enum(STORAGE_MIGRATION_ACTIONS),
  /** Whether this call was allowed to change anything. */
  executed: z.boolean(),
  /**
   * `more`: call again now. `waiting`: call again after `wait_until`. `ready`: a dry run, and `message` is what
   * would be done next. `entry_waits`: complete but for the policy entry. `done`: nothing is left to do.
   */
  state: z.enum(["more", "waiting", "ready", "entry_waits", "done"]),
  /** What it is at: `check`, `copy`, `clear`, `drop`, `rollback`, `return` or `over`. */
  step: z.string(),
  message: z.string(),
  /** UTC, ISO 8601. */
  wait_until: z.string().nullable(),
  continuation: z.string().nullable(),
  /** Files and bytes this step has gone through. */
  progress: z.object({ files: count, bytes: count }).nullable(),
  /** Zips under `archives/`, which are built again and not copied. Named once the files are checked. */
  archives: z.object({ files: count, bytes: count }).nullable(),
});
export type StorageMigrationResponse = z.infer<typeof storageMigrationResponseSchema>;

/** A refusal or a stop. The key of a file is only ever here, for administrators, and never in `error`. */
export interface StorageMigrationRefusal {
  error: string;
  code: string;
  step?: string;
  key?: string;
  files?: Array<{ key: string; because: string }>;
}

export const storageMigrationListSchema = z.object({
  bucket: z.string(),
  datasets: z.array(
    z.object({
      dataset_id: z.string(),
      /** `datasets.storage_location`. */
      location: z.string(),
      /** What the move is at, or `public` for one that has not begun. */
      step: z.string(),
      /** What the row says of its size; null when it says nothing. */
      bytes: count.nullable(),
      files: count.nullable(),
      /** The policy's entry for it: its own id, the wildcard it is part of, or null when it has none. */
      entry: z.string().nullable(),
      /** The status of its open publication request, or null. */
      request: z.string().nullable(),
      /** Why it cannot be moved, or null. */
      blocked: z.string().nullable(),
      /** What its move stopped at, or null. */
      stopped: z.string().nullable(),
    }),
  ),
});
export type StorageMigrationList = z.infer<typeof storageMigrationListSchema>;
