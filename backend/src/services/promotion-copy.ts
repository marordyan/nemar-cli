/**
 * The copying half of a promotion (ADR 0194, #3322): everything under `prepublish/<id>/` to `<id>/`, each
 * object verified, and each annexed one locked, before it is counted. It knows S3 and a place to keep one
 * unfinished multipart copy, and nothing of requests, rows or git: `promotion.ts` is the rest, and
 * `scripts/promotion-canary.ts` drives this alone against Amazon.
 *
 * It works in passes over the whole source, in calls of about twenty seconds. A pass that finds nothing to
 * copy is the end: what arrived during an earlier pass has been seen by then. A {@link CopyCursor} says
 * where a call stopped; losing it costs a pass over what is done, never an object.
 *
 * AN ANNEXED OBJECT THAT CARRIES OUR LOCK WAS VERIFIED, because the lock is put on the version that was,
 * and only then. So the lock is the record of the work, and a run that was cut off anywhere is resumed by
 * asking each object for it. The other folders carry no lock and are compared with the source every time.
 *
 * Two runs at once do each other's work twice and nothing worse: a second copy of a data file is a new
 * version of the same bytes, verified on its own.
 *
 * WHAT THE PUBLICATION WROTE IS NEVER WRITTEN OVER. Outside `objects/` a public file has no digest in its
 * name, and the steps after the promotion make some of them anew. So there a copy replaces only the very
 * object that was listed, by a condition S3 checks, and only while the promotion is still running, when
 * nothing else writes to the public root. Afterwards ({@link LateLook}) nothing is replaced at all.
 *
 * THE MOVE OF A PRIVATE DATASET to `prepublish/`, and the way back, use the same code with the roots the other
 * way around (#3323, `dataset-migration.ts`). What differs is a {@link MoveKind}: nothing is locked, so each
 * copy is compared again on every pass, and what cannot be compared is refused in every folder.
 *
 * Messages carry no key. A {@link PromotionStop} has it as a field, because the storage of a dataset that
 * is not published is private and an approval's words end up in a public log.
 */

import { annexKeyFieldSize, isAnnexObjectName, parseChunkKey } from "../../../shared/annex-key.js";
import { isVersionTag } from "../../../shared/contract/version.js";
import {
  type StorageRoot,
  annexMarkerKey,
  archiveObjectKey,
  archivesPrefix,
  derivativesPrefix,
  hasDotSegment,
  legacyArchiveObjectKey,
  objectsPrefix,
  qaPrefix,
  versionPrefix,
  zarrPrefix,
} from "../../../shared/storage-location.js";
import { SUBREQUESTS_PER_INVOCATION } from "../lib/invocation-budget.js";
import {
  type CopiedPart,
  type ListedObject,
  type ObjectFacts,
  type Replaces,
  S3CopyError,
  type S3Io,
  SINGLE_COPY_MAX_BYTES,
  completeMultipartCopy,
  copyObject,
  copyPart,
  createMultipartCopy,
  headObject,
  hideObject,
  listObjectsAfter,
  partSizeFor,
  pauseBeforeRetry,
  readSmallObject,
} from "./s3-object-copy.js";
import { type PresignedUrlOptions, isArchivalLock, lockObjectVersion } from "./s3.js";

/**
 * What is copied, in this order. `archives/` is not: an archive is built again from the publication's own
 * tag, and the Worker may not read the tags the old one carries.
 */
export const PROMOTED_FOLDERS: ReadonlyArray<{
  name: "objects" | "version" | "zarr" | "nemar-derivatives" | "qa";
  prefix: (root: StorageRoot) => string;
}> = [
  { name: "objects", prefix: objectsPrefix },
  { name: "version", prefix: versionPrefix },
  { name: "zarr", prefix: zarrPrefix },
  { name: "nemar-derivatives", prefix: derivativesPrefix },
  { name: "qa", prefix: qaPrefix },
];

export type PromotedFolder = (typeof PROMOTED_FOLDERS)[number]["name"];

/** A source that is written to faster than it can be copied is not going to settle. */
export const MAX_PASSES = 20;

/** How much one call does before it answers, and how it copies. */
export interface CopyLimits {
  /** No new work is begun after this long. */
  callMs: number;
  /** Nor after this many requests to S3. */
  requests: number;
  /** Requests under way at once: a Worker may hold six connections. */
  inFlight: number;
  /** The largest object copied in one request. */
  singleCopyMaxBytes: number;
  /** The size of a part of a larger one. */
  partBytes: number;
}

/** A fifth of an invocation's requests: the publication's other steps run in the same one. */
export const COPY_LIMITS: CopyLimits = {
  callMs: 20_000,
  requests: SUBREQUESTS_PER_INVOCATION / 5,
  inFlight: 6,
  singleCopyMaxBytes: SINGLE_COPY_MAX_BYTES,
  partBytes: 512 * 1024 ** 2,
};

/** An unfinished multipart copy, for one object at a time. */
export interface MultipartCopy {
  key: string;
  etag: string;
  size: number;
  upload_id: string;
  part_bytes: number;
  /** ETag and CRC64NVME of each part S3 has, by part number. */
  parts: Record<string, [string, string | null]>;
}

/** Where {@link MultipartCopy} is kept between calls: the Worker may not ask S3 which parts it has. */
export interface MultipartLedger {
  load(): Promise<MultipartCopy | null>;
  save(copy: MultipartCopy | null): Promise<void>;
}

/** Where a call stopped, and what has been counted. */
export interface CopyCursor {
  pass: number;
  folder: number;
  /** The last key of that folder that is done, or null at its start. */
  after: string | null;
  /** Objects this pass copied, or found changed under it. The last pass has none. */
  changed: number;
  /** Objects and bytes done in the first pass, for the progress line. */
  objects: number;
  bytes: number;
}

export const FIRST_CURSOR: CopyCursor = {
  pass: 1,
  folder: 0,
  after: null,
  changed: 0,
  objects: 0,
  bytes: 0,
};

/** Staged files that only a person can settle, each with what is wrong with its public one. */
export interface KeptFiles<Because extends string> {
  count: number;
  /** The first of the staged files in key order, at most {@link KEPT_NAMED}, each as it is now. */
  files: Array<{ key: string; etag: string; public: Because }>;
}

/**
 * What the look afterwards keeps: `differs` for a public file with other bytes, `missing` for none, when the
 * staged one is dated before the promotion and is not copied, and a {@link NameProblem}, whatever is public.
 */
export type KeptBecause = "differs" | "missing" | NameProblem;
export type KeptPublic = KeptFiles<KeptBecause>;

/** How many files a {@link KeptFiles} names. */
export const KEPT_NAMED = 20;

/**
 * A look at the source of a promotion that is over, for what arrived too late for it. `since` is the start
 * of the promotion. A date before it does not show that the promotion saw the file: Amazon dates an object
 * uploaded in parts from the start of its upload, and it can land long after. `kept` is filled by the last
 * pass.
 */
export interface LateLook {
  since: number;
  kept: KeptPublic;
}

/** Count a staged file among the kept ones, and name it if it is one of the first. */
export function keep<Because extends string>(
  kept: KeptFiles<Because>,
  source: ListedObject,
  because: Because,
): void {
  kept.count += 1;
  kept.files.push({ key: source.key, etag: source.etag, public: because });
  // The same ones whatever order they were settled in, so two looks at one state say the same.
  kept.files.sort((a, b) => (sortsBefore(a.key, b.key) ? -1 : 1));
  kept.files.length = Math.min(kept.files.length, KEPT_NAMED);
}

/** The promotion cannot go on past `key`. `retry` when trying again may be enough. */
export class PromotionStop extends Error {
  constructor(
    readonly phase: PromotedFolder | "marker" | "counting",
    readonly key: string | null,
    readonly reason: string,
    readonly retry: boolean,
    cause?: unknown,
    /**
     * What sending the file again cannot repair: `checksum` when it is as long as its key says, and S3 lacks a
     * checksum to verify it by, or what is wrong with its name.
     */
    readonly needs: "checksum" | NameProblem | null = null,
  ) {
    super(reason, { cause });
    this.name = "PromotionStop";
  }
}

const asStop = (phase: PromotionStop["phase"], key: string | null, err: unknown): PromotionStop => {
  if (err instanceof PromotionStop) return err;
  return new PromotionStop(
    phase,
    key,
    err instanceof S3CopyError
      ? err.message
      : `an error (${err instanceof Error ? err.name : "?"})`,
    true,
    err,
  );
};

/** One call's worth of work between a staged root and its public one: it counts the requests and the time. */
export class BoundedRun {
  readonly io: S3Io;
  /** Set once this call has done something, so that however short a call is, a run of them ends. */
  moved = false;
  /** Requests made so far. */
  requests = 0;
  private readonly startedAt = Date.now();

  constructor(
    readonly options: PresignedUrlOptions,
    readonly bounds: Pick<CopyLimits, "callMs" | "requests">,
  ) {
    this.io = {
      options,
      onRequest: () => {
        this.requests += 1;
      },
    };
  }

  /** Whether new work may not be begun in this call any more. */
  get spent(): boolean {
    return (
      this.moved &&
      (this.requests >= this.bounds.requests || Date.now() - this.startedAt >= this.bounds.callMs)
    );
  }
}

/** What a promotion and the move of a private dataset do differently. */
export interface MoveKind {
  /**
   * Whether a data file's copy gets the archival lock, which then says that it was verified. Without it every
   * copy is compared with its source on every pass, a source file that carries any lock is refused, and so is
   * one of any folder that S3 states nothing to compare a copy by.
   */
  locks: boolean;
  /** How a message names a file of the source ("the staged file"), and the place its copy goes to. */
  which: string;
  place: string;
}

/** A file of `<id>/`, as a move knows it: its name under the root, and its ETag there. */
export interface OldCopy {
  name: string;
  etag: string;
}

/** Which bytes of `<id>/` have been at the other place of a move, for the files a dataset writes anew. */
export interface OldCopies {
  remember(files: readonly OldCopy[]): Promise<void>;
  knows(file: OldCopy): Promise<boolean>;
}

/** What the run of a private dataset's move has besides a promotion's. */
export interface OldPlace {
  copies: OldCopies;
  /**
   * The destination is `<id>/`: the move is taken back. A file there whose bytes were never at the new place
   * arrived after the copy. It is put into `kept` and not replaced.
   */
  back: boolean;
  kept: KeptPublic;
}

export const PROMOTION: MoveKind = { locks: true, which: "staged", place: "public storage" };

/** Nothing under `prepublish/` is ever locked, and nothing of an unpublished dataset is. */
export const MOVE: MoveKind = { locks: false, which: "stored", place: "the new storage" };

/** What the copying needs. One per call. */
export class CopyRun extends BoundedRun {
  constructor(
    options: PresignedUrlOptions,
    readonly source: StorageRoot,
    readonly destination: StorageRoot,
    readonly ledger: MultipartLedger,
    readonly limits: CopyLimits,
    /** Whether the copying is under way at this moment, so that a file at the destination may be replaced. */
    readonly promoting: () => Promise<boolean>,
    readonly kind: MoveKind = PROMOTION,
    readonly old: OldPlace | null = null,
  ) {
    super(options, limits);
  }

  private compared: OldCopy[] = [];
  /** The two were compared and have the same bytes: `etag` is what the one at `<id>/` has. */
  same(source: ListedObject, etag: string): void {
    this.compared.push({ name: source.key.slice(this.source.length), etag });
  }
  private remembering: Promise<void> = Promise.resolve();
  /**
   * Record them, before anything says how far the run got. When it returns, every one of before it was called is
   * recorded: a call under way is waited for, and what it could not record is recorded by the next.
   */
  rememberCompared(): Promise<void> {
    const mine = this.remembering
      .catch(() => {})
      .then(async () => {
        const files = this.compared;
        this.compared = [];
        if (this.old === null || files.length === 0) return;
        try {
          await this.old.copies.remember(files);
        } catch (err) {
          this.compared.push(...files);
          throw err;
        }
      });
    this.remembering = mine;
    return mine;
  }
  /** Whether what is at the destination arrived at `<id>/` unseen, and may not be replaced. */
  async arrivedUnseen(source: ListedObject, present: ListedObject): Promise<boolean> {
    if (this.old === null || !this.old.back) return false;
    const name = source.key.slice(this.source.length);
    if (await this.old.copies.knows({ name, etag: present.etag })) return false;
    keep(this.old.kept, present, "differs");
    return true;
  }

  /** The destination of a key of the source. */
  to(key: string): string {
    return `${this.destination}${key.slice(this.source.length)}`;
  }
}

/** S3 lists by the bytes of a key's UTF-8, which is not how JavaScript compares two strings. */
export function sortsBefore(a: string, b: string): boolean {
  const [x, y] = [new TextEncoder().encode(a), new TextEncoder().encode(b)];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i]) return (x[i] as number) < (y[i] as number);
  }
  return x.length < y.length;
}

/** What `root` has of the keys after `after` up to `last` (both without the root), by that same name. */
export async function listRange(
  io: S3Io,
  root: string,
  after: string | null,
  last: string,
  folder: string,
): Promise<Map<string, ListedObject>> {
  const found = new Map<string, ListedObject>();
  for (let from = after; ; ) {
    const page = await listObjectsAfter(
      io,
      `${root}${folder}`,
      from === null ? null : `${root}${from}`,
    );
    for (const object of page.objects) found.set(object.key.slice(root.length), object);
    const end = page.objects.at(-1)?.key.slice(root.length);
    if (!page.more || end === undefined || !sortsBefore(end, last)) return found;
    from = end;
  }
}

/** What a page of a listing has of the keys up to `until` (all, when that is null), and whether more of them follow. */
export function upTo(
  until: string | null,
  page: { objects: ListedObject[]; more: boolean },
): { objects: ListedObject[]; more: boolean } {
  const last = page.objects.at(-1);
  if (until === null || last === undefined || !sortsBefore(until, last.key)) return page;
  return { objects: page.objects.filter(({ key }) => !sortsBefore(until, key)), more: false };
}

/** Whether anything but the git-annex marker is stored in the root's `objects/`. */
export async function hasDataFiles(io: S3Io, root: StorageRoot): Promise<boolean> {
  const listed = await listObjectsAfter(io, objectsPrefix(root), null, 2);
  return listed.objects.some((object) => object.key !== annexMarkerKey(root));
}

// --- What a copy has to show ---------------------------------------------------------------------

const bare = (etag: string) => etag.replace(/^"|"$/g, "");
const MD5 = /^[0-9a-f]{32}$/;

/** Whether two listed objects have one ETag that is the MD5 of their bytes, which needs no other request. */
export const sameMd5 = (
  a: Pick<ListedObject, "etag" | "size">,
  b: Pick<ListedObject, "etag" | "size">,
): boolean => a.size === b.size && MD5.test(bare(a.etag)) && bare(a.etag) === bare(b.etag);

const hexOfBase64 = (value: string): string => {
  let hex = "";
  for (const char of atob(value)) hex += char.charCodeAt(0).toString(16).padStart(2, "0");
  return hex;
};

/** The bytes an annex key says its object has: a chunk's own share of the file. Null when it says none. */
function sizeOfKey(annexKey: string): number | null {
  const size = annexKeyFieldSize(annexKey);
  const chunk = parseChunkKey(annexKey);
  if (size === null || chunk === null) return size;
  return Math.max(0, Math.min(chunk.chunkSize, size - (chunk.chunkNumber - 1) * chunk.chunkSize));
}

/** The digest in an annex key of a whole file, for the two backends S3 can answer for. */
function digestOfKey(annexKey: string): { algorithm: "SHA256" | "MD5"; hex: string } | null {
  if (parseChunkKey(annexKey) !== null) return null;
  const found = /^(SHA256|MD5)E?-.*?--([0-9a-f]+)(?:\.|$)/.exec(annexKey);
  if (!found) return null;
  const [, algorithm, hex] = found as unknown as [string, "SHA256" | "MD5", string];
  return hex.length === (algorithm === "SHA256" ? 64 : 32) ? { algorithm, hex } : null;
}

/** Whether the copy's own bytes match the digest in its key; null when S3 states nothing comparable. */
export function matchesKey(annexKey: string, copy: ObjectFacts): boolean | null {
  const digest = digestOfKey(annexKey);
  if (digest === null) return null;
  if (digest.algorithm === "SHA256") {
    return copy.sha256 === null ? null : hexOfBase64(copy.sha256) === digest.hex;
  }
  const etag = bare(copy.etag);
  return MD5.test(etag) ? etag === digest.hex : null;
}

/** Whether two objects have the same bytes; null when S3 states nothing about both that says so. */
export function sameBytes(a: ObjectFacts, b: ObjectFacts): boolean | null {
  if (a.crc64nvme !== null && b.crc64nvme !== null) return a.crc64nvme === b.crc64nvme;
  if (a.sha256 !== null && b.sha256 !== null) return a.sha256 === b.sha256;
  const [x, y] = [bare(a.etag), bare(b.etag)];
  return MD5.test(x) && MD5.test(y) ? x === y : null;
}

const uncheckableWords = ({ which }: MoveKind) =>
  `S3 holds no checksum of the ${which} file that its copy can be compared with, so it cannot be verified`;

const uncheckable = (run: CopyRun, source: ListedObject): PromotionStop =>
  new PromotionStop(
    folderOf(run.source, source.key),
    source.key,
    uncheckableWords(run.kind),
    false,
    undefined,
    "checksum",
  );

/**
 * What is wrong with a staged file's name, or null. Such a file is never put into a request: not copied, not
 * locked, not deleted, and not asked for.
 *
 * `unaddressable`: it is a git-annex key with a segment that a URL would resolve, as an address with `/../` in
 * it gives one. No request can name it, and IT MAY BE A DATA FILE of the dataset, so nobody is told to remove
 * it: its depositor gives the file another key. `unexpected`: it is no name that NEMAR or git-annex stores a
 * file under.
 */
export type NameProblem = "unaddressable" | "unexpected";

export function nameProblem(source: StorageRoot, key: string): NameProblem | null {
  if (!key.startsWith(source)) return "unexpected";
  const objects = objectsPrefix(source);
  const dots = hasDotSegment(key);
  if (!key.startsWith(objects)) return dots ? "unexpected" : null;
  if (key === annexMarkerKey(source)) return null;
  if (!isAnnexObjectName(key.slice(objects.length))) return "unexpected";
  return dots ? "unaddressable" : null;
}

/** Whether a key under `archives/` is one of the two names an archive has. */
export function isArchiveName(source: StorageRoot, key: string): boolean {
  const tag = /(v[^/_]*)\.zip$/.exec(key.slice(archivesPrefix(source).length))?.[1];
  if (tag === undefined || !isVersionTag(tag)) return false;
  return key === archiveObjectKey(source, tag) || key === legacyArchiveObjectKey(source, tag);
}

/** The folder a staged file is in, for a stop's `phase`; the first one for a key of none of them. */
const folderOf = (source: StorageRoot, key: string): PromotedFolder =>
  PROMOTED_FOLDERS.find((folder) => key.startsWith(folder.prefix(source)))?.name ?? "objects";

const NAME_REASONS: Record<NameProblem, (kind: MoveKind) => string> = {
  unaddressable: () =>
    "a data file is stored under a git-annex key with . or .. in place of a folder, as the web address it came from has it, and no request can name such a file",
  unexpected: ({ which }) => `a ${which} file has a name that NEMAR stores no file under`,
};

const misnamed = ({ source, kind }: CopyRun, key: string, problem: NameProblem): PromotionStop =>
  new PromotionStop(
    folderOf(source, key),
    key,
    NAME_REASONS[problem](kind),
    false,
    undefined,
    problem,
  );

/** What became of one object: `held` was right already, `copied` is now, `changed` has to be looked at again. */
type Settled = "held" | "copied" | "changed";

/**
 * What became of copying one object whole; `paused` when the call is spent before the last part. The
 * version S3 made goes with `whole`, and is undefined when the object was there already.
 */
type Copied = "whole" | "paused" | "changed";

async function copyWhole(
  run: CopyRun,
  source: ListedObject,
  algorithm: "SHA256" | "CRC64NVME",
  replaces?: Replaces,
): Promise<{ how: Copied; versionId?: string | null }> {
  try {
    if (source.size > run.limits.singleCopyMaxBytes) {
      return await copyInParts(run, source, replaces);
    }
    const versionId = await copyObject(run.io, source, run.to(source.key), algorithm, replaces);
    return { how: "whole", versionId };
  } catch (err) {
    // It, or what it was to replace, is not the object that was listed any more: the next pass sees what
    // is there now.
    if (err instanceof S3CopyError && err.kind === "source") return { how: "changed" };
    throw err;
  }
}

/** Copy one object over the size of a single request, going on from the parts that are done. */
async function copyInParts(
  run: CopyRun,
  source: ListedObject,
  replaces: Replaces,
): Promise<{ how: Copied; versionId?: string | null }> {
  const destination = run.to(source.key);
  for (let begun = 0; ; begun++) {
    let copy = await run.ledger.load();
    if (
      copy === null ||
      copy.key !== source.key ||
      copy.etag !== source.etag ||
      copy.size !== source.size
    ) {
      const facts = await headObject(run.io, source.key);
      if (facts === null || facts.etag !== source.etag) return { how: "changed" };
      copy = {
        key: source.key,
        etag: source.etag,
        size: source.size,
        upload_id: await createMultipartCopy(run.io, destination, facts.describing),
        part_bytes: partSizeFor(source.size, run.limits.partBytes),
        parts: {},
      };
      await run.ledger.save(copy);
    }
    try {
      if (!(await copyMissingParts(run, source, destination, copy))) return { how: "paused" };
      const parts = Object.keys(copy.parts)
        .map(Number)
        .sort((a, b) => a - b)
        .map((n): CopiedPart => {
          const [etag, crc64nvme] = (copy as MultipartCopy).parts[n] as [string, string | null];
          return { etag, crc64nvme };
        });
      const versionId = await completeMultipartCopy(
        run.io,
        destination,
        copy.upload_id,
        parts,
        source.size,
        replaces,
      );
      await run.ledger.save(null);
      return { how: "whole", versionId };
    } catch (err) {
      if (!(err instanceof S3CopyError) || err.kind === "failed") throw err;
      // S3 no longer knows the upload, or the source is another object now. Either way these parts are of
      // no use. An upload is also unknown once it was completed, by a call whose answer was lost or by
      // another run, and then the object is there.
      await run.ledger.save(null);
      if (err.kind === "source") return { how: "changed" };
      if ((await headObject(run.io, destination))?.size === source.size) return { how: "whole" };
      if (begun > 0) throw new S3CopyError("failed", err.message);
    }
  }
}

/** Copy the parts that are missing, recording each round of them. False when the call is spent first. */
async function copyMissingParts(
  run: CopyRun,
  source: ListedObject,
  destination: string,
  copy: MultipartCopy,
): Promise<boolean> {
  const count = Math.ceil(copy.size / copy.part_bytes);
  const missing = Array.from({ length: count }, (_, i) => i + 1).filter((n) => !copy.parts[n]);
  while (missing.length > 0) {
    const round = missing.splice(0, run.limits.inFlight);
    const results = await Promise.allSettled(
      round.map(async (number) => {
        const first = (number - 1) * copy.part_bytes;
        const last = Math.min(first + copy.part_bytes, copy.size) - 1;
        const part = await copyPart(run.io, source, destination, copy.upload_id, {
          number,
          first,
          last,
        });
        copy.parts[number] = [part.etag, part.crc64nvme];
      }),
    );
    await run.ledger.save(copy);
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
    if (missing.length > 0 && run.spent) return false;
  }
  return true;
}

/** Take back a copy that is not what it should be, and stop at it. */
async function refuseCopy(
  run: CopyRun,
  phase: PromotedFolder,
  source: ListedObject,
  copy: ObjectFacts,
  why: string,
): Promise<never> {
  await hideObject(run.io, run.to(source.key), copy.etag);
  throw new PromotionStop(phase, source.key, `${why}. The copy was deleted`, false);
}

/** Why `copy` is not the object `annexKey` names, or null when it is. Asks for the source only if it must. */
async function problemWithAnnexed(
  run: CopyRun,
  annexKey: string,
  source: ListedObject,
  copy: ObjectFacts,
): Promise<{ why: string; uncheckable?: true } | null> {
  if (copy.size !== source.size) {
    return { why: `the copy has ${copy.size} bytes, not ${source.size}` };
  }
  const byKey = matchesKey(annexKey, copy);
  if (byKey !== null) {
    return byKey ? null : { why: "the copy's checksum is not the one in the file's key" };
  }
  const original = await headObject(run.io, source.key);
  if (original === null) throw new S3CopyError("source", `the ${run.kind.which} file is gone`);
  if (original.crc64nvme === null || copy.crc64nvme === null) {
    return { why: uncheckableWords(run.kind), uncheckable: true };
  }
  return original.crc64nvme === copy.crc64nvme
    ? null
    : { why: `the copy's checksum is not the ${run.kind.which} file's` };
}

/**
 * Lock an object under the destination's `objects/`, the named version or the current one. Null when it is locked,
 * or how S3 refused, without the key that S3 names in its text.
 */
export async function lockAt(
  run: CopyRun,
  key: string,
  versionId: string | null,
): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    await run.io.beforeWrite?.();
    run.io.onRequest();
    const locked = await lockObjectVersion(run.options, run.destination, key, versionId);
    if (locked.ok) return null;
    const status = /^HTTP \d+/.exec(locked.error)?.[0] ?? "no answer";
    const tries = status.startsWith("HTTP 5") ? (run.io.patience?.tries ?? 1) : 1;
    if (attempt >= tries) return status;
    await pauseBeforeRetry(run.io, attempt);
  }
}

async function lockCopy(run: CopyRun, source: ListedObject, copy: ObjectFacts): Promise<void> {
  const status = await lockAt(run, run.to(source.key), copy.versionId);
  if (status !== null) {
    throw new PromotionStop(
      "objects",
      source.key,
      `the copy could not be locked (${status})`,
      true,
    );
  }
}

/** Why a file under the source's `objects/` is not what its key says, as far as a listing shows, or null. */
function wrongSize({ kind }: CopyRun, annexKey: string, source: ListedObject): string | null {
  const declared = sizeOfKey(annexKey);
  return declared === null || declared === source.size
    ? null
    : `the ${kind.which} file has ${source.size} bytes and its key says ${declared}`;
}

/** Whether a copy of it can be verified only against a checksum S3 holds of the staged file. */
const needsChecksum = (run: CopyRun, annexKey: string, source: ListedObject): boolean =>
  digestOfKey(annexKey) === null || source.size > run.limits.singleCopyMaxBytes;

/**
 * One file under `objects/`: there, right, and locked where the {@link MoveKind} locks. Without locks, a look
 * afterwards replaces nothing: the destination is the dataset by then, so what is there and does not verify is
 * for a person.
 */
async function settleAnnexed(
  run: CopyRun,
  source: ListedObject,
  present: ListedObject | undefined,
  late: LateLook | null,
): Promise<Settled | "paused"> {
  const annexKey = source.key.slice(objectsPrefix(run.source).length);
  const wrong = wrongSize(run, annexKey, source);
  if (wrong !== null) throw new PromotionStop("objects", source.key, wrong, false);
  const destination = run.to(source.key);

  if (present?.size === source.size) {
    const copy = await headObject(run.io, destination);
    if (copy?.size === source.size) {
      const locked = isArchivalLock(copy.lockMode, copy.lockUntil);
      if (run.kind.locks && locked && source.lastModified < copy.lastModified) return "held";
      // Copied and not yet looked at, or the source was written again since.
      if ((await problemWithAnnexed(run, annexKey, source, copy)) === null) {
        if (!locked && run.kind.locks) await lockCopy(run, source, copy);
        return "held";
      }
    }
  }
  if (late !== null && present !== undefined && !run.kind.locks) {
    keep(late.kept, source, "differs");
    return "held";
  }
  if (present !== undefined && run.old?.back) {
    // The file whose bytes are the ones its key names may replace any other. Of two that no digest tells apart,
    // the one at `<id>/` may be the only one of its kind.
    const original = await headObject(run.io, source.key);
    if (original === null || original.etag !== source.etag) return "changed";
    if (matchesKey(annexKey, original) !== true && (await run.arrivedUnseen(source, present))) {
      return "held";
    }
  }

  if (needsChecksum(run, annexKey, source)) {
    // Known before a byte is copied to where anyone can read it.
    const original = await headObject(run.io, source.key);
    if (original === null || original.etag !== source.etag) return "changed";
    if (original.crc64nvme === null) {
      throw uncheckable(run, source);
    }
  }
  const algorithm = digestOfKey(annexKey)?.algorithm === "SHA256" ? "SHA256" : "CRC64NVME";
  // Without locks the destination can be the dataset itself: an upload since the listing is not written over.
  const replaces = run.kind.locks ? undefined : (present?.etag ?? null);
  const { how } = await copyWhole(run, source, algorithm, replaces);
  if (how !== "whole") return how;
  const copy = await headObject(run.io, destination);
  if (copy === null) {
    throw new PromotionStop("objects", source.key, "the copy is not there after S3 made it", true);
  }
  const problem = await problemWithAnnexed(run, annexKey, source, copy);
  if (problem) return refuseCopy(run, "objects", source, copy, problem.why);
  if (run.kind.locks) await lockCopy(run, source, copy);
  run.same(source, run.old?.back ? copy.etag : source.etag);
  return "copied";
}

/**
 * One file of any other folder: there, and with the source's bytes as far as S3 can say. Never locked.
 *
 * What is there already and has other bytes is replaced while the promotion runs, because only it can have
 * written that, and otherwise kept: `late` counts it. Each write is conditional on what the listing showed
 * at the destination, so what is written there in between is not lost either.
 */
async function settleOther(
  run: CopyRun,
  phase: PromotedFolder,
  source: ListedObject,
  present: ListedObject | undefined,
  late: LateLook | null,
): Promise<Settled | "paused"> {
  if (late !== null && source.lastModified < late.since) {
    // Settled by the promotion when there is a public one. When there is none, it was deleted since, or
    // this file landed after the last listing under an earlier date: nothing here can tell which.
    if (present === undefined) keep(late.kept, source, "missing");
    return "held";
  }
  const destination = run.to(source.key);
  // The ETag at `<id>/`, whichever way the files go.
  const atOld = (there: string) => (run.old?.back ? there : source.etag);
  if (present?.size === source.size) {
    if (sameMd5(source, present)) {
      run.same(source, atOld(present.etag));
      return "held";
    }
    const copy = await headObject(run.io, destination);
    const original = await headObject(run.io, source.key);
    if (copy !== null && original !== null && copy.size === original.size) {
      const same = sameBytes(copy, original);
      if (same === true) {
        if (original.etag === source.etag) run.same(source, atOld(copy.etag));
        return "held";
      }
      if (
        run.kind.locks &&
        same === null &&
        late === null &&
        source.lastModified < copy.lastModified
      ) {
        return "held";
      }
    }
  }
  if (present !== undefined) {
    if (late !== null) {
      keep(late.kept, source, "differs");
      return "held";
    }
    if (await run.arrivedUnseen(source, present)) return "held";
    // Asked after the listing, so what the end of the promotion let in since fails the condition below.
    if (!(await run.promoting())) return "held";
  }
  const { how, versionId } = await copyWhole(run, source, "CRC64NVME", present?.etag ?? null);
  if (how !== "whole") return how;
  const copy = await headObject(run.io, destination);
  const original = await headObject(run.io, source.key);
  if (original === null || original.etag !== source.etag) return "changed";
  if (copy === null) {
    throw new PromotionStop(phase, source.key, "the copy is not there after S3 made it", true);
  }
  // Written by somebody else since, and theirs to answer for.
  if (copy.versionId !== versionId) return "changed";
  if (copy.size !== source.size) {
    const why = `the copy has ${copy.size} bytes, not ${source.size}`;
    return refuseCopy(run, phase, source, copy, why);
  }
  const same = sameBytes(copy, original);
  if (same === false) {
    const why = `the copy's checksum is not the ${run.kind.which} file's`;
    return refuseCopy(run, phase, source, copy, why);
  }
  if (same === null && !run.kind.locks) {
    return refuseCopy(run, phase, source, copy, uncheckableWords(run.kind));
  }
  if (same === true) run.same(source, atOld(copy.etag));
  return "copied";
}

// --- The marker, before anything else -------------------------------------------------------------

/**
 * What the marker is at both places. git-annex takes a remote only where the marker names it, so another
 * one at the destination would mean these files are not this dataset's, which is a {@link PromotionStop}.
 */
export async function readMarkers(
  run: CopyRun,
): Promise<{ staged: string | null; there: string | null }> {
  const to = annexMarkerKey(run.destination);
  const staged = await readSmallObject(run.io, annexMarkerKey(run.source));
  const there = await readSmallObject(run.io, to);
  if (there !== null && there !== staged) {
    throw new PromotionStop(
      "marker",
      to,
      `${run.kind.place} already holds the git-annex marker of another remote`,
      false,
    );
  }
  return { staged, there };
}

/**
 * The uuid of the dataset's git-annex remote, once its marker is at the destination, or null for a dataset
 * that has none.
 */
export async function promoteMarker(run: CopyRun): Promise<string | null> {
  const from = annexMarkerKey(run.source);
  const to = annexMarkerKey(run.destination);
  try {
    const { staged, there } = await readMarkers(run);
    if (staged === null) return null;
    if (there === null) {
      const facts = await headObject(run.io, from);
      if (facts === null) throw new S3CopyError("source", `the ${run.kind.which} marker is gone`);
      await copyObject(run.io, { key: from, etag: facts.etag }, to, "CRC64NVME");
      if ((await readSmallObject(run.io, to)) !== staged) {
        throw new PromotionStop("marker", to, "the copied git-annex marker is another one", true);
      }
    }
    return staged.trim();
  } catch (err) {
    throw asStop("marker", from, err);
  }
}

// --- Before the first copy ----------------------------------------------------------------------------

/** How far {@link checkStagedFiles} got, and how many data files it has looked at. */
export interface CheckCursor {
  after: string | null;
  objects: number;
  bytes: number;
}

/**
 * What S3 says of a source file that a copy could not pass, or null. `facts` may be of an object that is gone
 * or another by now, which is the copying's to look at.
 */
function problemAtSource(
  run: CopyRun,
  source: ListedObject,
  facts: ObjectFacts | null,
): PromotionStop | null {
  if (facts?.etag !== source.etag) return null;
  if (run.kind.locks) return facts.crc64nvme === null ? uncheckable(run, source) : null;
  if (facts.lockMode !== null) {
    const why = `a ${run.kind.which} file carries an archival lock, which only published data does`;
    return new PromotionStop(folderOf(run.source, source.key), source.key, why, false);
  }
  // No copy is made of an archive, and the marker's is compared by its text.
  const uncompared =
    source.key.startsWith(archivesPrefix(run.source)) || source.key === annexMarkerKey(run.source);
  if (uncompared || facts.crc64nvme !== null) return null;
  // Without that checksum, a data file's copy is compared by the digest in its key, and any other file's by the
  // MD5 that both ETags are.
  const objects = objectsPrefix(run.source);
  const comparable = source.key.startsWith(objects)
    ? !needsChecksum(run, source.key.slice(objects.length), source)
    : source.size <= run.limits.singleCopyMaxBytes && MD5.test(bare(facts.etag));
  return comparable ? null : uncheckable(run, source);
}

/**
 * Look at every staged file, in every folder, for a {@link NameProblem}, and at each one
 * under `objects/` for what no copy could pass: another size than its key says, or nothing its copy could be
 * verified against. It asks for one listing a thousand files, and S3 for each
 * file whose key does not answer for its bytes. Where nothing is locked it asks S3 for every file, and refuses
 * one that carries a lock, one of any folder that no copy could be compared with, and anything under
 * `archives/` but a dataset's own zip. Goes on from `cursor` until all are seen (`done`) or this
 * call is spent; throws a {@link PromotionStop} at the first that is not right. It writes nothing.
 */
export async function checkStagedFiles(
  run: CopyRun,
  cursor: CheckCursor,
): Promise<{ done: boolean; cursor: CheckCursor }> {
  const at = { ...cursor };
  return { done: await checkRange(run, at, null), cursor: at };
}

/**
 * {@link checkStagedFiles} of the keys after `at.after` up to `until`, or to the end when that is null. It moves
 * `at` along, which has only what was looked at when this throws. False when the call is spent before the end.
 */
export async function checkRange(
  run: CopyRun,
  at: CheckCursor,
  until: string | null,
): Promise<boolean> {
  const prefix = objectsPrefix(run.source);
  const marker = annexMarkerKey(run.source);
  for (;;) {
    if (run.spent) return false;
    const page = upTo(until, await listObjectsAfter(run.io, run.source, at.after));
    for (let next = 0; next < page.objects.length; ) {
      if (run.spent) return false;
      run.moved = true;
      const ask: ListedObject[] = [];
      const seen = { after: at.after, objects: at.objects, bytes: at.bytes };
      for (; next < page.objects.length && ask.length < run.limits.inFlight; next++) {
        const source = page.objects[next] as ListedObject;
        seen.after = source.key;
        const problem = nameProblem(run.source, source.key);
        if (problem !== null) throw misnamed(run, source.key, problem);
        if (!run.kind.locks) {
          const archived = source.key.startsWith(archivesPrefix(run.source));
          if (archived && !isArchiveName(run.source, source.key)) {
            throw misnamed(run, source.key, "unexpected");
          }
          ask.push(source);
        }
        if (source.key === marker || !source.key.startsWith(prefix)) continue;
        const annexKey = source.key.slice(prefix.length);
        const wrong = wrongSize(run, annexKey, source);
        if (wrong !== null) throw new PromotionStop("objects", source.key, wrong, false);
        if (run.kind.locks && needsChecksum(run, annexKey, source)) ask.push(source);
        seen.objects += 1;
        seen.bytes += source.size;
      }
      const facts = await Promise.all(ask.map((source) => headObject(run.io, source.key)));
      facts.forEach((found, i) => {
        const problem = problemAtSource(run, ask[i] as ListedObject, found);
        if (problem !== null) throw problem;
      });
      Object.assign(at, seen);
    }
    if (!page.more) return true;
  }
}

// --- The passes ----------------------------------------------------------------------------------

/**
 * Go on from `cursor` until a pass over the source finds nothing to copy (`done`) or this call is spent.
 *
 * With `late` it is a look at the source of a promotion that is over. Under `objects/` it settles what is
 * missing at the public root, has another size there, or was written since. In the other folders it copies
 * only a file that was written since and has no public one: a public file is never replaced, and an older
 * file without a public one may have been deleted on purpose. `late.kept` then holds what a person has to
 * settle: a staged file written since whose public one has other bytes, an older one that has none, and any
 * with a {@link NameProblem}, which is not even asked for.
 * `archives/` is not among the folders, so what stays behind there by design is never held against it.
 */
export async function copyStagedFiles(
  run: CopyRun,
  cursor: CopyCursor,
  late: LateLook | null = null,
): Promise<{ done: boolean; cursor: CopyCursor }> {
  try {
    return await copyPasses(run, cursor, late);
  } finally {
    await run.rememberCompared();
  }
}

async function copyPasses(
  run: CopyRun,
  cursor: CopyCursor,
  late: LateLook | null,
): Promise<{ done: boolean; cursor: CopyCursor }> {
  const at = { ...cursor };
  while (at.pass <= MAX_PASSES) {
    for (; at.folder < PROMOTED_FOLDERS.length; at.folder++, at.after = null) {
      const folder = PROMOTED_FOLDERS[at.folder] as (typeof PROMOTED_FOLDERS)[number];
      if (!(await copyFolder(run, folder, at, late))) return { done: false, cursor: at };
    }
    if (at.changed === 0) return { done: true, cursor: at };
    at.pass += 1;
    at.folder = 0;
    at.after = null;
    at.changed = 0;
    if (late !== null) Object.assign(late.kept, { count: 0, files: [] });
    if (run.old !== null) Object.assign(run.old.kept, { count: 0, files: [] });
  }
  throw new PromotionStop("objects", null, `the ${run.kind.which} files keep changing`, true);
}

/** Where the copying of one folder, or of a part of it, stands. */
export type FolderCursor = Omit<CopyCursor, "folder">;

/**
 * The keys of one folder after `at.after` up to `until`, or to its end when that is null: a lane's part of a pass
 * (`copy-lanes.ts`). It moves `at` along, also when it throws. False when the call is spent before the end.
 */
export async function copyRange(
  run: CopyRun,
  name: PromotedFolder,
  at: FolderCursor,
  until: string | null,
): Promise<boolean> {
  const folder = PROMOTED_FOLDERS.find((f) => f.name === name);
  if (folder === undefined) throw new Error("a promotion has no such folder");
  return copyFolder(run, folder, at, null, until);
}

/**
 * One folder from where `at` stands, moving it along. False when the call is spent before the end.
 *
 * `at.after` and the counts say only what is settled together with everything before it, at any moment;
 * `at.changed` counts each file as it is settled. So a cursor kept from a call that failed or was cut off skips
 * nothing and counts nothing twice.
 */
async function copyFolder(
  run: CopyRun,
  folder: (typeof PROMOTED_FOLDERS)[number],
  at: FolderCursor,
  late: LateLook | null,
  until: string | null = null,
): Promise<boolean> {
  const under = folder.prefix(run.source).slice(run.source.length);
  const marker = annexMarkerKey(run.source);
  for (;;) {
    if (run.spent) return false;
    let page: Awaited<ReturnType<typeof listObjectsAfter>>;
    let there: Map<string, ListedObject>;
    try {
      page = upTo(until, await listObjectsAfter(run.io, `${run.source}${under}`, at.after));
      const last = page.objects.at(-1);
      if (last === undefined) return true;
      const name = (key: string) => key.slice(run.source.length);
      there = await listRange(
        run.io,
        run.destination,
        at.after === null ? null : name(at.after),
        name(last.key),
        under,
      );
    } catch (err) {
      throw asStop(folder.name, null, err);
    }

    const settle = async (source: ListedObject): Promise<Settled | "paused"> => {
      run.moved = true;
      const problem = nameProblem(run.source, source.key);
      if (problem !== null) {
        // Written since the check. The look afterwards goes on with the others, and a person settles this.
        if (late === null) throw misnamed(run, source.key, problem);
        keep(late.kept, source, problem);
        return "held";
      }
      if (source.key === marker) return "held";
      const present = there.get(source.key.slice(run.source.length));
      if (folder.name !== "objects") return settleOther(run, folder.name, source, present, late);
      if (late !== null && present?.size === source.size && source.lastModified < late.since) {
        return "held";
      }
      return settleAnnexed(run, source, present, late);
    };
    const settled = new Set<number>();
    let front = 0;
    const count = (index: number, how: Settled) => {
      if (how !== "held") at.changed += 1;
      settled.add(index);
      for (; settled.has(front); front++) {
        const source = page.objects[front] as ListedObject;
        at.after = source.key;
        if (at.pass === 1 && source.key !== marker) {
          at.objects += 1;
          at.bytes += source.size;
        }
      }
    };

    // Up to `inFlight` at once, begun in key order. An object that takes several parts goes alone: its parts
    // share the same connections.
    let next = 0;
    while (next < page.objects.length) {
      if (run.spent) return false;
      const large = page.objects[next] as ListedObject;
      if (large.size > run.limits.singleCopyMaxBytes) {
        let how: Settled | "paused";
        try {
          how = await settle(large);
        } catch (err) {
          throw asStop(folder.name, large.key, err);
        }
        if (how === "paused") return false;
        count(next, how);
        next += 1;
        continue;
      }
      let stop: PromotionStop | null = null;
      const work = async () => {
        while (stop === null && next < page.objects.length && !run.spent) {
          const index = next;
          const source = page.objects[index] as ListedObject;
          if (source.size > run.limits.singleCopyMaxBytes) return;
          next += 1;
          try {
            count(index, (await settle(source)) as Settled);
          } catch (err) {
            stop ??= asStop(folder.name, source.key, err);
          }
        }
      };
      await Promise.all(Array.from({ length: run.limits.inFlight }, work));
      if (stop !== null) throw stop;
    }
    if (!page.more) return true;
  }
}

/** Listing pages the count of a source may take; a larger one shows no total. */
const COUNT_PAGES = 40;

/** How many objects and bytes there are to copy, or null when counting them would take too long. */
export async function countStagedFiles(
  run: CopyRun,
): Promise<{ objects: number; bytes: number } | null> {
  const total = { objects: 0, bytes: 0 };
  let pages = 0;
  for (const folder of PROMOTED_FOLDERS) {
    for (let after: string | null = null; ; ) {
      if (++pages > COUNT_PAGES) return null;
      const page = await listObjectsAfter(run.io, folder.prefix(run.source), after);
      for (const object of page.objects) {
        if (object.key === annexMarkerKey(run.source)) continue;
        total.objects += 1;
        total.bytes += object.size;
      }
      if (!page.more) break;
      after = page.objects.at(-1)?.key ?? null;
    }
  }
  return total;
}
