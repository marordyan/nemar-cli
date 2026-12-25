/**
 * New deposits under `prepublish/<id>/` (ADR 0194): the switch, the proof that the prefix is private,
 * the git-annex marker a session cannot do without, the refusal to make a staged dataset public without
 * promoting it, and the refusal to write to one that is being promoted.
 *
 * Whether a dataset is staged is read from its row's `storage_location`, never from the switch: the
 * switch decides one thing, where a NEW dataset is stored.
 */

import {
  PREPUBLISH_PROBE_KEY,
  PREPUBLISH_SEGMENT,
  type StorageLocation,
  type StorageRoot,
  accessProbeKey,
  annexMarkerKey,
  isBeingMoved,
  isPrepublishRoot,
  parseStorageLocation,
  storageRootDatasetId,
} from "../../../shared/storage-location.js";
import { RESETTABLE_TEST_DATASET_ID } from "../constants.js";
import type { Bindings } from "../types/bindings.js";
import { excludesPrepublish, isDatasetPrivate } from "./bucket-policy.js";
import { DIRECT_PUBLICATION_SQL } from "./direct-publication.js";
import { APPROVAL_REACHED_ENTRY_SQL, entriesThatMustStay } from "./public-root-entry.js";
import {
  type PresignedUrlOptions,
  buildPublicObjectUrl,
  createS3Client,
  fetchS3Object,
  fetchSignedNoStore,
  getBucketPolicy,
  s3OptionsFromEnv,
} from "./s3.js";
import { notifyStoragePolicyAlert } from "./storage-policy-alert.js";
import { type StorageLocationRow, storageRootOf } from "./storage-root.js";

/**
 * The first CLI that stores a dataset where the server says. An older one builds `<id>/objects`
 * itself, and its credentials for a staged dataset could not write there. The dev builds of this
 * version count: the comparison reads only the three numbers.
 */
export const PREPUBLISH_MIN_CLI_VERSION = "0.10.80";

/** Stable log tag for a credential or a URL that was not issued because the prefix is not proven private. */
export const PREPUBLISH_NOT_PRIVATE_TAG = "[prepublish:not-private]";

/** Stable log tag for upload access refused because a private dataset's public root is not shown to be private. */
export const DATASET_STORAGE_NOT_PRIVATE_TAG = "[storage:dataset-not-private]";

/** How long each request of the proof may take. No answer is a refusal, so it is short. */
const PROOF_TIMEOUT_MS = 10_000;

/** Where a dataset created now is stored. On only when the switch is exactly "1". */
export function newDepositLocation(
  env: Pick<Bindings, "PREPUBLISH_DEPOSITS_ENABLED">,
): StorageLocation {
  return env.PREPUBLISH_DEPOSITS_ENABLED === "1" ? "prepublish" : "public";
}

/**
 * `prepublish/` was not shown to be private, so nothing that writes or reads there is issued.
 * `exposed` is true when it was shown to be open (no entry in the policy, or a stranger's read was
 * answered 200), which an administrator has to correct; false when a request had no usable answer,
 * which the next attempt may well get.
 */
export class PrepublishNotPrivateError extends Error {
  constructor(
    readonly reason: string,
    readonly exposed = false,
  ) {
    super(`the storage of unpublished data could not be shown to be private: ${reason}`);
    this.name = "PrepublishNotPrivateError";
  }
}

async function statusOf(what: string, send: () => Promise<Response>): Promise<number> {
  let response: Response;
  try {
    response = await send();
  } catch (err) {
    throw new PrepublishNotPrivateError(
      `${what} got no answer (${err instanceof Error ? err.name : "error"})`,
    );
  }
  await response.body?.cancel();
  return response.status;
}

/** Store the probe object at `key` unless the Worker's own credentials show it is there already. */
async function ensureProbeObject(options: PresignedUrlOptions, key: string): Promise<void> {
  const signal = () => AbortSignal.timeout(PROOF_TIMEOUT_MS);
  const head = () =>
    statusOf("a signed read of the probe object", () =>
      fetchS3Object(options, key, { method: "HEAD", signal: signal() }),
    );
  const before = await head();
  if (before === 200) return;
  if (before !== 404) {
    throw new PrepublishNotPrivateError(`a signed read of the probe object answered ${before}`);
  }
  const put = await statusOf("storing the probe object", async () =>
    fetch(
      await createS3Client(options).sign(buildPublicObjectUrl(options, key), {
        method: "PUT",
        body: "An anonymous read of this object must be refused.\n",
        headers: { "Content-Type": "text/plain" },
      }),
      { signal: signal() },
    ),
  );
  if (put !== 200) {
    throw new PrepublishNotPrivateError(`storing the probe object answered ${put}`);
  }
  const after = await head();
  if (after !== 200) {
    throw new PrepublishNotPrivateError(
      `a signed read of the probe object just stored answered ${after}`,
    );
  }
}

/**
 * Prove that `prepublish/` is private, or throw {@link PrepublishNotPrivateError}. Called before every
 * credential and URL for a staged dataset, and never answered from a cache: three or four requests are
 * nothing beside an upload, and a remembered answer would outlive the policy it was read from.
 *
 * Two independent facts, because neither is enough. The live policy must hold the static entry, which
 * another statement could still override; and a stranger must be refused an object that exists, which
 * a refusal of a missing key does not show.
 */
export async function assertPrepublishPrivate(options: PresignedUrlOptions): Promise<void> {
  await assertPrivate(options, `${PREPUBLISH_SEGMENT}/`, PREPUBLISH_PROBE_KEY, (policy) =>
    excludesPrepublish(policy, options.bucket),
  );
}

/**
 * The same proof for `<id>/`, before private files are copied back there (#3323): the dataset's own entry is in
 * the live policy, and a stranger is refused an object that exists. It leaves that object
 * ({@link accessProbeKey}) for the caller to remove.
 */
export async function assertPublicRootPrivate(
  options: PresignedUrlOptions,
  root: StorageRoot,
): Promise<void> {
  const datasetId = storageRootDatasetId(root);
  await assertPrivate(options, root, accessProbeKey(root), (policy) =>
    isDatasetPrivate(policy, options.bucket, datasetId),
  );
}

async function assertPrivate(
  options: PresignedUrlOptions,
  prefix: string,
  probeKey: string,
  excluded: (policy: Awaited<ReturnType<typeof getBucketPolicy>>) => boolean,
): Promise<void> {
  let policy: Awaited<ReturnType<typeof getBucketPolicy>>;
  try {
    policy = await getBucketPolicy(options, AbortSignal.timeout(PROOF_TIMEOUT_MS));
  } catch (err) {
    throw new PrepublishNotPrivateError(
      `the bucket policy could not be read (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (!excluded(policy)) {
    throw new PrepublishNotPrivateError(
      `the bucket policy does not exclude ${prefix} from public read`,
      true,
    );
  }
  await ensureProbeObject(options, probeKey);
  const anonymous = await statusOf("an anonymous read of the probe object", () =>
    fetchSignedNoStore(
      new Request(buildPublicObjectUrl(options, probeKey), { redirect: "manual" }),
      AbortSignal.timeout(PROOF_TIMEOUT_MS),
    ),
  );
  if (anonymous !== 403) {
    throw new PrepublishNotPrivateError(
      `an anonymous read of the probe object answered ${anonymous}, not 403`,
      anonymous === 200,
    );
  }
}

/**
 * What a route answers when the storage it would give access to is not shown to be private:
 * `prepublish/` ({@link assertPrepublishPrivate}), or a private dataset's own public root
 * ({@link refuseUnlessPublicRootIsPrivate}).
 */
export interface NotPrivateRefusal {
  /** The sentence a person reads; the CLI shows this field. */
  error: string;
  code: "prepublish_not_private" | "dataset_storage_not_private" | "dataset_being_published";
  /** Absent when the refusal came before any id was claimed. */
  dataset_id?: string;
}

/**
 * The refusal of a failed proof, logged with its tag. When the storage was shown to be open the
 * administrators are told, at most once a day, and the depositor is not told to retry: only an
 * administrator can end that. `datasetId` is null before one is claimed.
 */
export async function prepublishNotPrivateRefusal(
  env: Bindings,
  datasetId: string | null,
  err: unknown,
): Promise<NotPrivateRefusal> {
  console.error(
    `${PREPUBLISH_NOT_PRIVATE_TAG} ${datasetId ?? "a new dataset"}: ${err instanceof Error ? err.message : String(err)}`,
  );
  const exposed = err instanceof PrepublishNotPrivateError && err.exposed;
  if (exposed) {
    await notifyStoragePolicyAlert(env, { condition: "prepublish_exposed", reason: err.reason });
  }
  return {
    error: exposed
      ? "The storage for unpublished data is not private at the moment, so NEMAR gave no access to it. A NEMAR administrator has to correct this, and trying again before then will not help. Write to support@nemar.org to ask when it is done."
      : "NEMAR could not confirm that the storage for unpublished data is private, so it gave no access to it. Try again in a few minutes; if this comes back, write to support@nemar.org.",
    code: "prepublish_not_private",
    ...(datasetId === null ? {} : { dataset_id: datasetId }),
  };
}

/**
 * What an existing dataset's credential and URL routes ask first: null when `root` is a staged root just
 * proven private, or a public root, about which this says nothing. A private dataset at its public root is
 * private only while its own entry is in the policy, and an entry can be missing: whoever gives access to
 * write there asks {@link refuseUnlessPublicRootIsPrivate} as well.
 */
export async function refuseUnlessStagedIsPrivate(
  env: Bindings,
  root: StorageRoot,
): Promise<NotPrivateRefusal | null> {
  if (!isPrepublishRoot(root)) return null;
  try {
    await assertPrepublishPrivate(s3OptionsFromEnv(env));
    return null;
  } catch (err) {
    return prepublishNotPrivateRefusal(env, storageRootDatasetId(root), err);
  }
}

/** What {@link refuseUnlessPublicRootIsPrivate} reads of the dataset's row. */
export type UploadTarget = StorageLocationRow & {
  visibility: string;
  source: string | null;
  is_exemplar: number | null;
};

/**
 * What the routes that let somebody upload to an existing dataset ask besides
 * {@link refuseUnlessStagedIsPrivate}: null unless the dataset is private, is stored at its public root, and
 * the live bucket policy does not hold its entry, or could not be read. The bucket is public but for what
 * the policy names, so a file uploaded then could be read by anyone. Never answered from a cache.
 *
 * It does not write the entry: that could undo a publication under way, which takes the entry out before
 * the row says `public`, and the policy may have no room for it.
 *
 * A missing entry is answered 409 and not 5xx: the CLI takes a 5xx for no answer, and its push then falls back
 * on AWS keys from the environment, which would store the files in the open place. A policy that could not be
 * read is 503, so that the renewal of a long upload tries again.
 *
 * A publication takes the entry out before the row says `public`. So when it is missing the row is read
 * again: one that is public by now is let through, and one whose publication is under way is refused with 503
 * and its own code (`dataset_being_published`), and nobody is mailed.
 *
 * Exempt are the three kinds of private row that have no entry on purpose, and hold public data: a mirror of an
 * OpenNeuro dataset (`source = 'openneuro'`), a staging exemplar (`is_exemplar = 1`), and the test dataset
 * whose reset makes it private without one.
 */
export async function refuseUnlessPublicRootIsPrivate(
  env: Bindings,
  row: UploadTarget,
): Promise<{ status: 409 | 503; body: NotPrivateRefusal } | null> {
  const datasetId = row.dataset_id;
  if (row.visibility === "public" || isPrepublishRoot(storageRootOf(row))) return null;
  if (
    row.source === "openneuro" ||
    row.is_exemplar === 1 ||
    datasetId === RESETTABLE_TEST_DATASET_ID
  ) {
    return null;
  }

  const refusal = (
    status: 409 | 503,
    error: string,
    code: NotPrivateRefusal["code"] = "dataset_storage_not_private",
  ) => ({ status, body: { error, code, dataset_id: datasetId } });
  const options = s3OptionsFromEnv(env);
  let policy: Awaited<ReturnType<typeof getBucketPolicy>>;
  try {
    policy = await getBucketPolicy(options, AbortSignal.timeout(PROOF_TIMEOUT_MS));
  } catch (err) {
    console.error(
      `${DATASET_STORAGE_NOT_PRIVATE_TAG} ${datasetId}: the bucket policy could not be read: ${err instanceof Error ? err.message : String(err)}`,
    );
    return refusal(
      503,
      `NEMAR could not confirm that the storage of ${datasetId} is private, so it gave no access to upload to it. Try again in a few minutes; if this comes back, write to support@nemar.org.`,
    );
  }
  if (isDatasetPrivate(policy, options.bucket, datasetId)) return null;
  // Read after the policy: a publication that ended in between has its row changed by now.
  const now = await env.DB.prepare(
    `SELECT d.visibility, (${APPROVAL_REACHED_ENTRY_SQL} OR ${DIRECT_PUBLICATION_SQL}) AS being_published
       FROM datasets d WHERE d.dataset_id = ?`,
  )
    .bind(datasetId)
    .first<{ visibility: string; being_published: number }>();
  if (now?.visibility === "public") return null;
  if (now?.being_published) {
    console.warn(
      `${DATASET_STORAGE_NOT_PRIVATE_TAG} ${datasetId}: without an entry in the bucket policy, and its publication is under way`,
    );
    return refusal(
      503,
      `${datasetId} is being published, and nothing can be added until that is done. Try again when the publication is finished; if it stays like this, write to support@nemar.org.`,
      "dataset_being_published",
    );
  }
  console.error(
    `${DATASET_STORAGE_NOT_PRIVATE_TAG} ${datasetId}: private, stored at its public root, and without an entry in the bucket policy`,
  );
  await notifyStoragePolicyAlert(env, { condition: "dataset_entry_missing", datasetId });
  return refusal(
    409,
    `The storage of ${datasetId} is not private at the moment, so NEMAR gave no access to upload to it. A NEMAR administrator has to correct this, and trying again before then will not help. Write to support@nemar.org to ask when it is done.`,
  );
}

/**
 * Give a staged root its git-annex marker unless it has one. A session for a staged root may list only
 * its own prefix (services/sts.ts), and `git annex initremote` on a prefix with no marker lists the
 * whole bucket; with a marker it reads that one object and asks nothing else. The CLI adopts the uuid
 * it finds, as it does for an interrupted upload (ADR 0185).
 *
 * Read before it is written, and written only if still absent (`If-None-Match: *`), so of two
 * requests at once the second keeps the first's marker. S3 answers the second 412, or 409 when the two
 * writes overlap and neither has won yet; after a 409 the marker is read again, and one that is there is
 * the answer. No newline: git-annex compares the whole object.
 */
export async function ensureAnnexMarker(
  options: PresignedUrlOptions,
  root: StorageRoot,
): Promise<void> {
  if (!isPrepublishRoot(root)) {
    throw new Error(
      `git-annex writes the marker of ${storageRootDatasetId(root)} itself; only a staged root gets one here`,
    );
  }
  const key = annexMarkerKey(root);
  const signal = () => AbortSignal.timeout(PROOF_TIMEOUT_MS);
  const head = async () => {
    const read = await fetchS3Object(options, key, { method: "HEAD", signal: signal() });
    await read.body?.cancel();
    return read.status;
  };
  const before = await head();
  if (before === 200) return;
  if (before !== 404) throw new Error(`reading the git-annex marker answered HTTP ${before}`);
  const response = await fetch(
    await createS3Client(options).sign(buildPublicObjectUrl(options, key), {
      method: "PUT",
      body: crypto.randomUUID(),
      headers: { "Content-Type": "text/plain", "If-None-Match": "*" },
    }),
    { signal: signal() },
  );
  await response.body?.cancel();
  if (response.status === 409 && (await head()) === 200) return;
  if (response.status !== 200 && response.status !== 412) {
    throw new Error(`storing the git-annex marker answered HTTP ${response.status}`);
  }
}

/** Why a dataset that is not at its public root is not made public. */
export interface PromotionRefusal {
  /** The sentence a person reads. */
  error: string;
  code: "prepublish_not_promotable" | "migration_running";
  dataset_id: string;
}

/** What a person is told of a dataset whose files are moving to `prepublish/` or back (#3323). */
const migrationRunning = (datasetId: string, what: string) => ({
  error: `${datasetId} is being moved to the storage for unpublished data, and ${what} until that is done. Downloads work meanwhile. Try again in some hours; if it stays like this, write to support@nemar.org.`,
  code: "migration_running" as const,
  dataset_id: datasetId,
});

/**
 * The refusal of every path but the approval that would make a dataset public while its data is under
 * `prepublish/`, or null for one at its public root. Its files would stay unreadable and its DOIs would
 * name them, and a DOI cannot be withdrawn, so each path asks this before it changes anything. Only the
 * approval of a publication request promotes (`promotion.ts`), and by the time it reaches a DOI the row
 * is `public`.
 */
export function refuseUnpromoted(row: {
  dataset_id: string;
  storage_location: string;
}): PromotionRefusal | null {
  const location = parseStorageLocation(row.storage_location);
  if (location === "public") return null;
  if (location === "migrating" || location === "returning") {
    return migrationRunning(row.dataset_id, "it cannot be published");
  }
  return {
    error: `${row.dataset_id} is stored under ${PREPUBLISH_SEGMENT}/, and only the approval of its publication request moves it to public storage: nemar admin dataset publish approve ${row.dataset_id}. Nothing was changed.`,
    code: "prepublish_not_promotable",
    dataset_id: row.dataset_id,
  };
}

/** The refusal of a publication without an approval when a move of the dataset's files began since its row was read. */
export const refuseMoveBegun = (datasetId: string): PromotionRefusal =>
  migrationRunning(datasetId, "it cannot be published");

/**
 * What the approval of a publication asks besides {@link refuseUnpromoted}: null unless the dataset's files are
 * moving between its public root and `prepublish/`, or old private ones may still be at the public root, which
 * a publication would show to everyone. An entry that was only left in the policy does not hinder it.
 */
export async function refuseWhileMigrating(
  db: D1Database,
  datasetId: string,
): Promise<{ error: string; code: "migration_running" } | null> {
  if ((await entriesThatMustStay(db, [datasetId])).length === 0) return null;
  const { error, code } = migrationRunning(datasetId, "it cannot be published");
  return { error: `${error} Nothing was changed.`, code };
}

/** Why nothing is written to a dataset's storage now. */
export interface PromotionRunning {
  error: string;
  code: "promotion_running" | "migration_running";
  dataset_id: string;
}

/**
 * The refusal (409) of everything that writes to a dataset's staged storage, or lets somebody write there,
 * while it is being promoted, or moved to `prepublish/` or back; null for a dataset that is not. A file written
 * after the last listing of the copy is not in it, and would be deleted with the source.
 */
export function refuseWhilePromoting(row: {
  dataset_id: string;
  storage_location: string;
}): PromotionRunning | null {
  const location = parseStorageLocation(row.storage_location);
  if (!isBeingMoved(location)) return null;
  if (location !== "promoting") return migrationRunning(row.dataset_id, "nothing can be added");
  return {
    error: `${row.dataset_id} is being published: its files are moving to public storage, and nothing can be added until that is done. Downloads work meanwhile. Try again once it is published; if it stays like this, write to support@nemar.org.`,
    code: "promotion_running",
    dataset_id: row.dataset_id,
  };
}
