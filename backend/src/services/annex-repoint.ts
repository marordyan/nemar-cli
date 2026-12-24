/**
 * Tell every clone where the files of a dataset that moved are: the new `fileprefix` of `nemar-s3` on origin's
 * git-annex branch (ADR 0194, decision 4). The location log names a remote and not a path, so this one line
 * moves the whole dataset; `shared/annex-remote-log.ts` says how it is written. A promotion records the public
 * root and the move of a private dataset the one under `prepublish/`, so each caller names the root it means.
 */

import { type RemoteMove, moveRecordedRemote } from "../../../shared/annex-remote-log.js";
import type { StorageRoot } from "../../../shared/storage-location.js";
import { branchExists, commitFilesAsTreeWithOutcome, getFileContent } from "./github/contents.js";

const REMOTE_NAME = "nemar-s3";
const BRANCH = "git-annex";

/** The branch records something that a move must not change. A person has to look. */
export class AnnexRepointRefused extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "AnnexRepointRefused";
  }
}

/** What the bucket holds of the dataset. `uuid` is what its marker says, null when there is none. */
export interface AnnexedDataset {
  uuid: string | null;
  hasObjects: boolean;
}

const NO_BRANCH = "the repository has data files and no git-annex branch";

/**
 * What recording `root` would do to the branch as it is at `ref`. A dataset without data files may
 * have a branch that names no such remote; for any other it has to agree with the marker, or this throws an
 * {@link AnnexRepointRefused}.
 */
async function moveAt(
  repo: string,
  pat: string,
  dataset: AnnexedDataset,
  root: StorageRoot,
  ref: string,
): Promise<Exclude<RemoteMove, { kind: "refused" }>> {
  const log = (await getFileContent(repo, "remote.log", pat, ref)) ?? "";
  const move = moveRecordedRemote(
    log,
    REMOTE_NAME,
    dataset.uuid ?? "",
    root,
    Math.floor(Date.now() / 1000),
  );
  if (move.kind === "refused") {
    throw new AnnexRepointRefused(`the git-annex branch ${move.reason}`);
  }
  if (move.kind === "none" && dataset.hasObjects) {
    throw new AnnexRepointRefused(`the git-annex branch names no remote ${REMOTE_NAME}`);
  }
  return move;
}

/**
 * Where the branch says the data files are, writing nothing: `current` at `root`, `elsewhere` at the dataset's
 * other root, where {@link recordPlace} would move them from, `nothing` for a dataset without data files whose
 * branch, if it has one, names no such remote. Throws the {@link AnnexRepointRefused} that function would.
 */
export async function checkRecordedPlace(
  repo: string,
  pat: string,
  dataset: AnnexedDataset,
  root: StorageRoot,
): Promise<"current" | "elsewhere" | "nothing"> {
  if (!(await branchExists(repo, BRANCH, pat))) {
    if (dataset.hasObjects) throw new AnnexRepointRefused(NO_BRANCH);
    return "nothing";
  }
  const { kind } = await moveAt(repo, pat, dataset, root, BRANCH);
  return kind === "moved" ? "elsewhere" : kind === "current" ? "current" : "nothing";
}

/**
 * Record `root` for `nemar-s3` on origin's git-annex branch, unless it is there already. A dataset
 * without data files may have no branch.
 *
 * The line is computed from the commit each attempt builds on, so a push that lands meanwhile is kept.
 */
export async function recordPlace(
  repo: string,
  pat: string,
  dataset: AnnexedDataset,
  root: StorageRoot,
): Promise<"moved" | "current" | "nothing"> {
  if (!(await branchExists(repo, BRANCH, pat))) {
    if (!dataset.hasObjects) return "nothing";
    throw new AnnexRepointRefused(NO_BRANCH);
  }
  let outcome: Exclude<RemoteMove["kind"], "refused"> = "none";
  await commitFilesAsTreeWithOutcome(
    repo,
    BRANCH,
    async (base) => {
      const move = await moveAt(repo, pat, dataset, root, base);
      outcome = move.kind;
      return move.kind === "moved" ? [{ path: "remote.log", content: move.log }] : [];
    },
    "Record where the data files are stored now",
    pat,
  );
  return outcome === "none" ? "nothing" : outcome;
}
