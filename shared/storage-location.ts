/**
 * Where a dataset's data lives in the bucket, and the one place that turns it into a key
 * (ADR "Unpublished data lives under one `prepublish/` prefix and is promoted at publication").
 *
 * The location is a recorded fact, `datasets.storage_location`, and is never inferred: not from
 * `visibility` (a legacy private dataset is private and still at `<id>/`), and not from a missing
 * value, which throws. No code builds a dataset storage key any other way;
 * `test/storage-key-tripwire.unit.test.ts` fails on a new hand-built one.
 *
 * Pure: no I/O and no dependency, so the Worker, the CLI and the scripts share it.
 *
 * Three locations have two roots, because the files are being copied from one to the other:
 *
 *  - `promoting`: a publication copies `prepublish/<id>/` to `<id>/`;
 *  - `migrating`: a private dataset from before `prepublish/` moves from `<id>/` to `prepublish/<id>/`;
 *  - `returning`: that move is taken back, from `prepublish/<id>/` to `<id>/`.
 *
 * The source stays complete until the copy ends, while the destination may hold any part of it. So
 * {@link storageRoot} answers the SOURCE, which is right for every reader, nothing writes to either
 * ({@link isBeingMoved}), and {@link promotionRoots} and {@link migrationRoots} name both for the code
 * that copies.
 *
 * The location says where a dataset is read from, not where everything of it is: a promoted dataset
 * is `public` and its staged copy stays for 14 days, and a migrated one is `prepublish` while its old
 * files are still at `<id>/`. So whoever has to reach everything stored for a dataset (a deletion)
 * takes both roots from {@link allStorageRoots}, whatever the row says.
 *
 * Not dataset storage, and not built here: data-plane URL paths, `staging/`, and the records,
 * logs and job results of compute.
 */

export const STORAGE_LOCATIONS = [
  "public",
  "prepublish",
  "promoting",
  "migrating",
  "returning",
] as const;

/** What `datasets.storage_location` holds. About where the bytes are, never about visibility. */
export type StorageLocation = (typeof STORAGE_LOCATIONS)[number];

/** The bucket's one private segment for datasets that have not been published. */
export const PREPUBLISH_SEGMENT = "prepublish";

/**
 * One object of no dataset, whose anonymous read shows whether `prepublish/` is private. S3 answers a
 * missing key 403 to a stranger even in a public prefix, so the object has to exist to prove it.
 */
export const PREPUBLISH_PROBE_KEY = `${PREPUBLISH_SEGMENT}/access-probe.txt`;

/** The same for one dataset's root: there only while a move back to its public root proves that private. */
export function accessProbeKey(root: StorageRoot): string {
  return `${root}access-probe.txt`;
}

/** The folder of a dataset's stored derivatives, under its root. */
export const DERIVATIVES_SEGMENT = "nemar-derivatives";

/** A storage location or a storage root that is not one this code knows. Never defaulted. */
export class StorageLocationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageLocationError";
  }
}

/** Whether a value read from somewhere other than the row, such as a cache entry, is a location. */
export function isStorageLocation(value: unknown): value is StorageLocation {
  return STORAGE_LOCATIONS.some((location) => location === value);
}

/** The recorded location, or a throw for anything else: unknown, null and undefined alike. */
export function parseStorageLocation(value: unknown): StorageLocation {
  if (!isStorageLocation(value)) {
    const shown = typeof value === "string" ? JSON.stringify(value.slice(0, 40)) : String(value);
    throw new StorageLocationError(`unknown dataset storage location: ${shown}`);
  }
  return value;
}

/** Whether the files are being copied between the two roots, so that nothing may be written to either. */
export function isBeingMoved(location: StorageLocation): boolean {
  switch (location) {
    case "public":
    case "prepublish":
      return false;
    case "promoting":
    case "migrating":
    case "returning":
      return true;
  }
}

declare const storageRootBrand: unique symbol;

/**
 * A dataset's root prefix, `<id>/` or `prepublish/<id>/`, with its trailing slash. Only this module
 * produces one, so a bare dataset id where a root is expected is a type error. A cast to it
 * anywhere else is a review finding.
 */
export type StorageRoot = string & { readonly [storageRootBrand]: true };

declare const stagedRootBrand: unique symbol;

/**
 * `prepublish/<id>/`, the root of a staged copy. Code that deletes a staged copy asks for this type, which
 * only {@link promotionRoots} produces, so the public root, or a root whose location was not looked at, is a
 * type error there. {@link assertUnderStagedRoot} checks the same at run time.
 */
export type StagedRoot = StorageRoot & { readonly [stagedRootBrand]: true };

declare const oldPublicRootBrand: unique symbol;

/**
 * `<id>/`, as the place a private dataset is moved away from. Only {@link migrationRoots} produces one. The
 * one function that deletes there (`old-files.ts`) asks for this type, and {@link assertUnderOldRoot} checks
 * the same at run time.
 */
export type OldPublicRoot = StorageRoot & { readonly [oldPublicRootBrand]: true };

/** One path segment that cannot be read as another prefix of the bucket. */
const DATASET_ID_SHAPE = /^[a-z]{2}[0-9]{6}$/;

const ROOT_SHAPE = new RegExp(`^(?:${PREPUBLISH_SEGMENT}/)?([a-z]{2}[0-9]{6})/$`);

function checkedId(datasetId: string): string {
  if (typeof datasetId !== "string" || !DATASET_ID_SHAPE.test(datasetId)) {
    throw new StorageLocationError(
      `not a dataset id, so it has no storage root: ${JSON.stringify(datasetId)}`,
    );
  }
  return datasetId;
}

/**
 * `<id>/`. For code that is about the public root by definition (the bucket policy, a mirror
 * import, a public redirect). Everything that has a dataset row uses {@link storageRoot}.
 */
export function publicStorageRoot(datasetId: string): StorageRoot {
  return `${checkedId(datasetId)}/` as StorageRoot;
}

function prepublishStorageRoot(datasetId: string): StorageRoot {
  return `${PREPUBLISH_SEGMENT}/${checkedId(datasetId)}/` as StorageRoot;
}

/** The root a dataset is read from. For one that is being moved, the source (see the module comment). */
export function storageRoot(datasetId: string, location: StorageLocation): StorageRoot {
  switch (parseStorageLocation(location)) {
    case "public":
    case "migrating":
      return publicStorageRoot(datasetId);
    case "prepublish":
    case "promoting":
    case "returning":
      return prepublishStorageRoot(datasetId);
  }
}

/** Both ends of a promotion, named, so the code that copies never has to guess which is which. */
export function promotionRoots(datasetId: string): {
  source: StagedRoot;
  destination: StorageRoot;
} {
  return {
    source: prepublishStorageRoot(datasetId) as StagedRoot,
    destination: publicStorageRoot(datasetId),
  };
}

/** Both ends of a private dataset's move to `prepublish/`. A move back has them the other way around. */
export function migrationRoots(datasetId: string): {
  source: OldPublicRoot;
  destination: StorageRoot;
} {
  return {
    source: publicStorageRoot(datasetId) as OldPublicRoot,
    destination: prepublishStorageRoot(datasetId),
  };
}

/**
 * Every root that may hold something of the dataset. It takes no location on purpose: a dataset's
 * row can say `public` while its staged copy is still there (see the module comment).
 */
export function allStorageRoots(datasetId: string): StorageRoot[] {
  return [prepublishStorageRoot(datasetId), publicStorageRoot(datasetId)];
}

/**
 * The storage root a job was given for `datasetId` (an environment variable or a flag, filled from
 * the Worker's answer), once it is known to be exactly one of that dataset's own two. Anything else,
 * a missing value included, throws: a job never falls back to a root of its own.
 */
export function storageRootFromInput(datasetId: string, value: unknown): StorageRoot {
  const root = allStorageRoots(datasetId).find((known) => known === value);
  if (root === undefined) {
    throw new StorageLocationError(
      `not a storage root of ${datasetId}: ${typeof value === "string" ? JSON.stringify(value.slice(0, 60)) : String(value)}`,
    );
  }
  return root;
}

/** The dataset a root belongs to. */
export function storageRootDatasetId(root: StorageRoot): string {
  const id = ROOT_SHAPE.exec(root)?.[1];
  if (id === undefined) {
    throw new StorageLocationError(`not a dataset storage root: ${JSON.stringify(root)}`);
  }
  return id;
}

/** Whether the root is under the private `prepublish/` segment. */
export function isPrepublishRoot(root: StorageRoot): boolean {
  storageRootDatasetId(root);
  return root.startsWith(`${PREPUBLISH_SEGMENT}/`);
}

/** A path segment that a URL parser resolves instead of keeping: `.` or `..`, each dot percent-encoded or not. */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i;

/**
 * Whether a key has a segment that a URL parser takes for "this folder" or "the one above". S3 keeps such a
 * key as it is written, and a request that names it in its path goes to another one, so what the key begins
 * with says nothing about what the request reaches.
 */
export function hasDotSegment(key: string): boolean {
  return key.split("/").some((segment) => DOT_SEGMENT.test(segment));
}

/**
 * Throw unless `root` is one dataset's staged root, and `key` is under it and stays there when it is read as
 * a path. Asked before every delete of a staged file, whatever the types say: a key anywhere else in the
 * bucket may be the only copy.
 */
export function assertUnderStagedRoot(root: StagedRoot, key: string): void {
  if (!isPrepublishRoot(root) || !key.startsWith(root) || hasDotSegment(key)) {
    throw new StorageLocationError(
      `refused to delete: not a key of the staged copy at ${JSON.stringify(root)}`,
    );
  }
}

/**
 * Throw unless `root` is one dataset's public root, and `key` is under it and stays there when it is read as a
 * path. Asked before every delete of a file a private dataset was moved away from. It says nothing of whether
 * the file may go: that is `old-files.ts`.
 */
export function assertUnderOldRoot(root: OldPublicRoot, key: string): void {
  if (isPrepublishRoot(root) || !key.startsWith(root) || hasDotSegment(key)) {
    throw new StorageLocationError(
      `refused to delete: not a key of the old place at ${JSON.stringify(root)}`,
    );
  }
}

/** The root without its trailing slash: the wire form of `dataset.s3_prefix`. */
export function storageRootWirePrefix(root: StorageRoot): string {
  return root.slice(0, -1);
}

// --- The artifact families ----------------------------------------------------------------------

/** `<root>objects/`: the annexed content and the `annex-uuid` marker. */
export function objectsPrefix(root: StorageRoot): string {
  return `${root}objects/`;
}

/**
 * `<root>objects/annex-uuid`: the uuid of the git-annex remote this root belongs to. git-annex takes a
 * remote only where the marker holds its uuid.
 */
export function annexMarkerKey(root: StorageRoot): string {
  return `${objectsPrefix(root)}annex-uuid`;
}

export function objectKey(root: StorageRoot, annexKey: string): string {
  return `${objectsPrefix(root)}${annexKey}`;
}

/** The objects prefix without its trailing slash: the wire form of the credentials' `s3.prefix`. */
export function objectsWirePrefix(root: StorageRoot): string {
  return `${root}objects`;
}

/** `<root>version/`: the manifests and their siblings. */
export function versionPrefix(root: StorageRoot): string {
  return `${root}version/`;
}

/** `file` is the artifact's name with its version tag, such as `v1.0.0-summary.json`. */
export function versionKey(root: StorageRoot, file: string): string {
  return `${versionPrefix(root)}${file}`;
}

/** `<root>archives/`: the downloadable zips. */
export function archivesPrefix(root: StorageRoot): string {
  return `${root}archives/`;
}

/** The current archive name, which carries the dataset id (#1491). `versionTag` is `vX.Y.Z`. */
export function archiveObjectKey(root: StorageRoot, versionTag: string): string {
  return `${archivesPrefix(root)}${storageRootDatasetId(root)}_${versionTag}.zip`;
}

/** The archive name from before #1491, without the dataset id. */
export function legacyArchiveObjectKey(root: StorageRoot, versionTag: string): string {
  return `${archivesPrefix(root)}${versionTag}.zip`;
}

/** `<root>zarr/`: the serving copy and its index. */
export function zarrPrefix(root: StorageRoot): string {
  return `${root}zarr/`;
}

export function zarrKey(root: StorageRoot, path: string): string {
  return `${zarrPrefix(root)}${path}`;
}

/** `<root>nemar-derivatives/`: one folder per stored derivative. */
export function derivativesPrefix(root: StorageRoot): string {
  return `${root}${DERIVATIVES_SEGMENT}/`;
}

/** `<root>qa/`: the pipeline's QA reports. */
export function qaPrefix(root: StorageRoot): string {
  return `${root}qa/`;
}

// --- What a server answer says ------------------------------------------------------------------

/**
 * Whether an objects prefix, with or without its trailing slash, is one under `prepublish/`. For a
 * client that holds the prefix as text: a server's answer, or what a clone records.
 */
export function isStagedObjectsPrefix(prefix: string): boolean {
  return prefix.startsWith(`${PREPUBLISH_SEGMENT}/`);
}

/**
 * The objects prefix of the same dataset's other root, without its trailing slash; null for text that is not an
 * objects prefix of a dataset. A dataset moves between exactly these two.
 */
export function otherObjectsPrefix(prefix: string): string | null {
  const id = new RegExp(`^(?:${PREPUBLISH_SEGMENT}/)?([a-z]{2}[0-9]{6})/objects/?$`).exec(
    prefix,
  )?.[1];
  if (id === undefined) return null;
  const known = allStorageRoots(id).map(objectsWirePrefix);
  return known.find((other) => other !== prefix.replace(/\/$/, "")) ?? null;
}

/**
 * The objects prefix a server answer named for `datasetId`, once it is known to be one of that
 * dataset's own two, in the one wire form ({@link objectsWirePrefix}) whether or not the answer had
 * a trailing slash. A client uses this value and never builds its own.
 * An answer without a prefix (a server too old to send one) or with another dataset's throws, so
 * nothing is configured, copied or listed at a guessed place.
 */
export function objectsPrefixFromServer(datasetId: string, prefix: unknown): string {
  if (typeof prefix !== "string" || prefix === "") {
    throw new StorageLocationError(
      `the server's answer for ${datasetId} does not say where its objects are stored (no s3.prefix)`,
    );
  }
  const named = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  if (!allStorageRoots(datasetId).some((root) => named === objectsWirePrefix(root))) {
    throw new StorageLocationError(
      `the server's answer for ${datasetId} names ${JSON.stringify(prefix)}, which is not this dataset's storage`,
    );
  }
  return named;
}
