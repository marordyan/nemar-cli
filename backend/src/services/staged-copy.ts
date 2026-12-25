/**
 * What has to hold before a promoted dataset's staged copy may be deleted (ADR 0194, #3323): the questions,
 * and the one function that deletes. `staged-cleanup.ts` asks them every day, and
 * `scripts/prepublish-purge.ts` when the owner ends the grace period of one dataset early, so the two cannot
 * come to differ.
 *
 * OF THE DATASET ({@link whyNotDeletable}, {@link recordedPlace}): its row says `public`, its promotion
 * finished 14 days ago, the look for late files is done and kept nothing, and origin's git-annex branch
 * sends its clones to the public root.
 *
 * OF EACH FILE ({@link judgeStaged}): its public counterpart is there and answers for it. An `archives/` zip
 * needs none, because a promotion never copies one. A file that nothing answers for stays, and so does one
 * whose name NEMAR stores nothing under. The public files are listed anew for each group of files, just
 * before the group is judged, so that one that has gone since is missed for no longer than a group takes.
 *
 * Every question is asked anew when it is needed, and an answer that is missing or cannot be read is an error
 * or a "no", never a "yes". Messages carry no key.
 */

import {
  type StagedRoot,
  type StorageRoot,
  annexMarkerKey,
  archivesPrefix,
  assertUnderStagedRoot,
  objectsPrefix,
  parseStorageLocation,
} from "../../../shared/storage-location.js";
import { type AnnexedDataset, checkRecordedPlace } from "./annex-repoint.js";
import {
  type NameProblem,
  hasDataFiles,
  isArchiveName,
  listRange,
  matchesKey,
  nameProblem,
  sameBytes,
  sameMd5,
} from "./promotion-copy.js";
import {
  type ListedObject,
  type S3Io,
  headObject,
  hideObject,
  listObjectsAfter,
  readSmallObject,
} from "./s3-object-copy.js";
import { isArchivalLock } from "./s3.js";

/** How long a staged copy is kept after its promotion, as a modifier of D1's `datetime`. */
export const GRACE_PERIOD = "-14 days";

/** Both ends of a copy that is over: where the files were, and where they are now. */
export interface MovedRoots {
  source: StorageRoot;
  destination: StorageRoot;
}

/** Both ends of the promotion that is over: `promotionRoots`. */
export interface PromotedRoots extends MovedRoots {
  source: StagedRoot;
}

/** What a counterpart has to show besides its size and its bytes. */
export interface CounterpartRules {
  /** A data file's carries the archival lock. */
  locked: boolean;
  /**
   * How a file of another folder is answered for by a counterpart that is not shown to have its bytes. Null: by
   * one that was written after the promotion ended, by its date. Otherwise only when this says that its bytes
   * were at the counterpart's place before, so that the counterpart was written over them.
   */
  knownBytes: ((file: ListedObject) => Promise<boolean>) | null;
}

/** What answers for a staged file after a promotion. */
export const PUBLISHED_COUNTERPART: CounterpartRules = { locked: true, knownBytes: null };

// --- Of the dataset ---------------------------------------------------------------------------------

/** A dataset's row and its promotion's, as {@link standingSql} reads them. */
export interface Standing {
  storage_location: string;
  github_repo: string | null;
  finished_at: string | null;
  /** 1 when the grace period is over; null when the promotion has not finished. */
  grace_over: number | null;
  late_checked_at: string | null;
  late_kept: string | null;
}

/**
 * The query for {@link Standing}. `id` is what it compares the dataset's id with: a placeholder, or the id
 * itself, quoted, for a reader that takes no parameters (it is letters and digits by its shape).
 */
export const standingSql = (id: string): string =>
  `SELECT d.storage_location, d.github_repo, p.finished_at, p.finished_at <= datetime('now', '${GRACE_PERIOD}') AS grace_over, p.late_checked_at, p.late_kept FROM datasets d JOIN dataset_promotions p ON p.dataset_id = d.dataset_id WHERE d.dataset_id = ${id}`;

/**
 * Why nothing of the staged copy may be deleted now, or null. `early` leaves out the 14 days and nothing
 * else. A location this code does not know throws.
 */
export function whyNotDeletable(standing: Standing | null, early = false): string | null {
  if (standing === null) return "it has no record of a promotion";
  const location = parseStorageLocation(standing.storage_location);
  if (location === "migrating") {
    return `its row says that it is "${location}": its files are being copied to prepublish/, and that copy is about to be the dataset itself`;
  }
  if (location !== "public") {
    return `its row says that it is stored at "${location}", so the staged copy is the dataset itself`;
  }
  if (standing.finished_at === null) return "its promotion is not recorded as finished";
  if (!early && standing.grace_over !== 1) return "its promotion finished less than 14 days ago";
  if (standing.late_checked_at === null) {
    return "the look for files that arrived late has not finished";
  }
  if (standing.late_kept !== null) return "staged files wait for an administrator's decision";
  return null;
}

/** The end of the promotion, in milliseconds. D1 records whole seconds, so it lies within the next one. */
export function finishedAtMs(standing: Standing): number {
  const at = Date.parse(`${(standing.finished_at ?? "").replace(" ", "T")}Z`);
  if (Number.isNaN(at)) throw new Error("the end of the promotion could not be read");
  return at;
}

/** The dataset as origin's git-annex branch has to know it, by the marker at the PUBLIC root. */
export async function promotedDataset(io: S3Io, roots: PromotedRoots): Promise<AnnexedDataset> {
  return {
    uuid: (await readSmallObject(io, annexMarkerKey(roots.destination)))?.trim() ?? null,
    hasObjects:
      (await hasDataFiles(io, roots.destination)) || (await hasDataFiles(io, roots.source)),
  };
}

/**
 * Whether origin's git-annex branch sends clones to the public root. An older CLI, or a push by hand, can
 * have written the staged place back, and then a clone would look for its files where they are about to be
 * deleted. Throws when the branch cannot be read, or records something nobody wrote for this dataset.
 */
export async function recordedPlace(
  repo: string,
  pat: string,
  dataset: AnnexedDataset,
  roots: PromotedRoots,
): Promise<"public" | "staged"> {
  const place = await checkRecordedPlace(repo, pat, dataset, roots.destination);
  return place === "elsewhere" ? "staged" : "public";
}

// --- Of each file -----------------------------------------------------------------------------------

/** Why a staged file stays: what is wrong with its public counterpart, or with its own name. */
export type KeptBecause =
  /** There is none. */
  | "missing"
  /** It has other content, and nothing shows that it was written later on purpose. */
  | "differs"
  /** It is a data file without the archival lock. */
  | "unlocked"
  /** It is a data file, and S3 states no checksum that shows it is the right one. */
  | "unverified"
  /** No request can name it, or NEMAR stores nothing under its name, so nothing is asked about it. */
  | NameProblem;

/**
 * What is to become of a staged file: null when it may be deleted, a reason when it stays, and `gone` when
 * it is not the one that was listed any more, which says nothing of its public one: neither kept nor deleted.
 */
export type Verdict = KeptBecause | "gone" | null;

/** Files judged against one listing of the public side, and deleted before the next. */
export const FILES_AT_ONCE = 50;

/** The public files of the same names as some staged ones, by the staged ones' keys, as they are now. */
async function counterpartsOf(
  io: S3Io,
  { source, destination }: MovedRoots,
  group: readonly ListedObject[],
  after: string | null,
): Promise<Map<string, ListedObject>> {
  const name = (key: string) => key.slice(source.length);
  const last = group.at(-1);
  if (last === undefined) return new Map();
  const there = await listRange(
    io,
    destination,
    after === null ? null : name(after),
    name(last.key),
    "",
  );
  const found = group.flatMap((staged): Array<[string, ListedObject]> => {
    const counterpart = there.get(name(staged.key));
    return counterpart === undefined ? [] : [[staged.key, counterpart]];
  });
  return new Map(found);
}

/**
 * A staged data file. Its public one has to carry the archival lock, and S3 has to state a checksum that
 * shows its bytes: the digest in its key, or the same checksum as the staged file's. A promotion copies
 * nothing it cannot compare, so a pair that cannot be compared is not one it left.
 */
async function judgeDataFile(
  io: S3Io,
  { source, destination }: MovedRoots,
  staged: ListedObject,
  rules: CounterpartRules,
): Promise<Verdict> {
  const copy = await headObject(io, `${destination}${staged.key.slice(source.length)}`);
  if (copy === null) return "missing";
  if (copy.size !== staged.size) return "differs";
  if (rules.locked && !isArchivalLock(copy.lockMode, copy.lockUntil)) return "unlocked";
  let same = matchesKey(staged.key.slice(objectsPrefix(source).length), copy);
  if (same === null) {
    const original = await headObject(io, staged.key);
    if (original?.etag !== staged.etag) return "gone";
    same = sameBytes(copy, original);
  }
  return same === null ? "unverified" : same ? null : "differs";
}

/**
 * A staged file of any other folder but `archives/`.
 *
 * The publication writes such files anew, so a public one written after the promotion ended, and after the
 * staged one, counts whatever it holds. Any other has to have the same size and the same bytes; when S3
 * states nothing to compare, it has to be newer than the staged one, as a copy of it is.
 *
 * After a move no date is believed ({@link CounterpartRules.knownBytes}): the late files are copied after its end,
 * and S3 dates a multipart object from the beginning of its upload, so one that landed on a copied file can look
 * older than the copy.
 */
async function judgeOther(
  io: S3Io,
  { source, destination }: MovedRoots,
  finishedAt: number,
  staged: ListedObject,
  counterpart: ListedObject,
  rules: CounterpartRules,
): Promise<Verdict> {
  const newer = counterpart.lastModified > staged.lastModified;
  const { knownBytes } = rules;
  if (knownBytes !== null) {
    if (sameMd5(staged, counterpart)) return null;
    const verdict = await compareOther(io, { source, destination }, staged, counterpart);
    if (verdict === null || verdict === "missing" || verdict === "gone") return verdict;
    return newer && (await knownBytes(staged)) ? null : verdict;
  }
  // The whole second the row names may still have been before the end.
  if (newer && counterpart.lastModified >= finishedAt + 1000) return null;
  if (counterpart.size !== staged.size) return "differs";
  if (sameMd5(staged, counterpart)) return null;
  const copy = await headObject(io, `${destination}${staged.key.slice(source.length)}`);
  if (copy === null) return "missing";
  const original = await headObject(io, staged.key);
  if (original?.etag !== staged.etag) return "gone";
  if (copy.size !== original.size) return "differs";
  const same = sameBytes(copy, original);
  return same === true || (same === null && newer) ? null : "differs";
}

/** What S3 states of the bytes of the two, and nothing else. */
async function compareOther(
  io: S3Io,
  { source, destination }: MovedRoots,
  staged: ListedObject,
  counterpart: ListedObject,
): Promise<Verdict> {
  if (counterpart.size !== staged.size) return "differs";
  const copy = await headObject(io, `${destination}${staged.key.slice(source.length)}`);
  if (copy === null) return "missing";
  const original = await headObject(io, staged.key);
  if (original?.etag !== staged.etag) return "gone";
  const same = copy.size === original.size ? sameBytes(copy, original) : false;
  return same === null ? "unverified" : same ? null : "differs";
}

/** Runs `work` for each of some files, and answers in their order. */
export type ForEachFile = <T>(
  files: readonly ListedObject[],
  work: (file: ListedObject) => Promise<T>,
) => Promise<T[]>;

/** A failure at one file. Its key goes to the administrators and nowhere else. */
export class StagedFileError extends Error {
  constructor(
    readonly key: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "StagedFileError";
  }
}

/** Some at a time; when one fails, no other is begun and a {@link StagedFileError} is thrown. */
export function atMostAtOnce(inFlight: number): ForEachFile {
  return async <T>(files: readonly ListedObject[], work: (file: ListedObject) => Promise<T>) => {
    const results = new Array<T>(files.length);
    let next = 0;
    let failed: StagedFileError | null = null;
    const worker = async () => {
      while (failed === null && next < files.length) {
        const i = next++;
        const file = files[i] as ListedObject;
        try {
          results[i] = await work(file);
        } catch (err) {
          failed ??= new StagedFileError(file.key, err);
        }
      }
    };
    await Promise.all(Array.from({ length: inFlight }, worker));
    if (failed !== null) throw failed;
    return results;
  };
}

/**
 * What is to become of each of a group of staged files, in key order, `after` being the staged key before the
 * first. It lists their public ones first. A deleted public file is not listed, so it is no counterpart; a
 * listing that fails throws. `old-files.ts` asks it with the roots of a private dataset's move and its own rules;
 * "staged" is then the old file and "public" the one under `prepublish/`.
 */
export async function judgeStaged(
  io: S3Io,
  roots: MovedRoots,
  finishedAt: number,
  group: readonly ListedObject[],
  after: string | null,
  forEachFile: ForEachFile,
  rules: CounterpartRules = PUBLISHED_COUNTERPART,
): Promise<Verdict[]> {
  const { source } = roots;
  const counterparts = await counterpartsOf(io, roots, group, after);
  return forEachFile(group, async (staged): Promise<Verdict> => {
    const problem = nameProblem(source, staged.key);
    if (problem !== null) return problem;
    if (staged.key.startsWith(archivesPrefix(source))) {
      return isArchiveName(source, staged.key) ? null : "unexpected";
    }
    const counterpart = counterparts.get(staged.key);
    if (counterpart === undefined) return "missing";
    return staged.key.startsWith(objectsPrefix(source))
      ? judgeDataFile(io, roots, staged, rules)
      : judgeOther(io, roots, finishedAt, staged, counterpart, rules);
  });
}

// --- The delete ---------------------------------------------------------------------------------------

/**
 * Take one staged file out of sight, if it is still the one that was listed; false when it is not. A plain
 * delete: the version stays until the lifecycle rule on `prepublish/` expires it. A key that is not under
 * the staged root, or would not stay there as a path, throws before any request.
 */
export async function deleteStagedFile(
  io: S3Io,
  root: StagedRoot,
  file: Pick<ListedObject, "key" | "etag">,
): Promise<boolean> {
  assertUnderStagedRoot(root, file.key);
  return hideObject(io, file.key, file.etag);
}
