/**
 * A dataset row's recorded storage location as the root its keys are built on
 * (`shared/storage-location.ts`).
 *
 * A caller that already loads the dataset's row adds `storage_location` to that SELECT and uses
 * {@link storageRootOf}. {@link loadStorageRoot} is for the callbacks and jobs that hold only an id;
 * a data-plane request never calls it, because its gate already answers the root.
 */

import {
  type StorageRoot,
  parseStorageLocation,
  storageRoot,
} from "../../../shared/storage-location.js";

/** What a dataset row has to carry for its keys to be built. `string`, as D1 returns it. */
export interface StorageLocationRow {
  dataset_id: string;
  storage_location: string;
}

/** No `datasets` row records where the dataset's data is, so no key of it can be built. */
export class DatasetRowMissingError extends Error {
  constructor(readonly datasetId: string) {
    super(`no dataset row records where ${datasetId} is stored`);
    this.name = "DatasetRowMissingError";
  }
}

/** The row's storage root. A location this code does not know throws; it is never read as public. */
export function storageRootOf(row: StorageLocationRow): StorageRoot {
  return storageRoot(row.dataset_id, parseStorageLocation(row.storage_location));
}

/** The storage root of a dataset known only by its id. A dataset with no row has none: {@link DatasetRowMissingError}. */
export async function loadStorageRoot(db: D1Database, datasetId: string): Promise<StorageRoot> {
  const row = await db
    .prepare("SELECT dataset_id, storage_location FROM datasets WHERE dataset_id = ?")
    .bind(datasetId)
    .first<StorageLocationRow>();
  if (!row) throw new DatasetRowMissingError(datasetId);
  return storageRootOf(row);
}
