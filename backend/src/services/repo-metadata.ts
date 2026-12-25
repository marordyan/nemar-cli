/**
 * Repository metadata reading helpers
 *
 * Extracts common patterns for reading BIDS and NEMAR metadata
 * from GitHub repository trees.
 */

import type { DataCiteEnrichment } from "./datacite.js";
import { nemarMetadataToEnrichment, parseNemarMetadata } from "./datacite.js";
import {
  TreeUncheckedError,
  findTreeBlob,
  getBlobContent,
  getFileContent,
  getTreeAtRef,
} from "./github.js";

/**
 * Extract the repo name (e.g., "nm000104") from a "org/repo" string.
 * Returns null if the format is invalid.
 */
export function extractRepoName(githubRepo: string): string | null {
  const parts = githubRepo.split("/");
  if (parts.length !== 2 || !parts[1]) return null;
  return parts[1];
}

/**
 * Extract the error message from an unknown thrown value.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface BidsMetadataResult {
  bidsDescription: Record<string, unknown>;
  warning?: string;
}

/**
 * Read and parse dataset_description.json from a GitHub repo tree.
 * Returns a default object with the dataset name if reading fails.
 */
export async function readBidsDescription(
  repoName: string,
  pat: string,
  fallbackName?: string,
  ref = "main",
): Promise<BidsMetadataResult> {
  const result: BidsMetadataResult = {
    bidsDescription: fallbackName ? { Name: fallbackName } : {},
  };

  try {
    const tree = await getTreeAtRef(repoName, ref, pat);
    const descFile = findTreeBlob(tree, "dataset_description.json");
    if (descFile.kind === "unknown") {
      result.warning = `Could not read BIDS metadata: the repository tree was not read completely (${descFile.reason})`;
      return result;
    }
    if (descFile.kind === "absent") return result;

    const content = await getBlobContent(repoName, descFile.entry.sha, pat);
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      result.bidsDescription = parsed as Record<string, unknown>;
    } else {
      result.warning = "dataset_description.json is not a JSON object; using fallback metadata";
    }
  } catch (error) {
    result.warning = `Could not read BIDS metadata: ${errorMessage(error)}`;
  }

  return result;
}

export interface RepoMetadataResult {
  bidsDescription: Record<string, unknown>;
  enrichment?: DataCiteEnrichment;
  warnings: string[];
}

/**
 * Prefix of the one warning that means "nothing was read", as opposed to "what
 * was read is thin".
 *
 * `readRepoMetadata` never throws: a failed read degrades to the `{ Name }`
 * fallback and a warning, which DataCite then renders with a `(:unav)` creator.
 * That is a fine outcome for a mint whose alternative is no DOI at all, and the
 * wrong one for a caller deciding whether to make an identifier PUBLIC -- for
 * that, "this dataset declares no authors" and "we could not read what it
 * declares" have to be told apart, and the returned description alone cannot do
 * it. Exported for the callers that must refuse rather than publish a placeholder
 * (`completeConcealedEraVersionDois`).
 */
export const BIDS_METADATA_UNAVAILABLE = "BIDS metadata unavailable";

/**
 * Read both dataset_description.json and nemar_metadata.json from a GitHub repo.
 * Combines them into BIDS description and DataCite enrichment.
 * Returns warnings for any non-fatal errors encountered.
 *
 * Two fetch strategies (same files, same parsing — only how the raw content is
 * obtained differs):
 *   - default: one recursive `getTreeAtRef` then `getBlobContent` per file.
 *     O(files) — the whole tree is fetched just to locate two files. Fine for
 *     small repos; the cost wall for 10k-file OpenNeuro imports.
 *   - `options.useContentsApi`: fetch the two files directly via the Contents
 *     API (`getFileContent`). O(1) regardless of file count. Used by the
 *     version-DOI publish paths (epic #749 / #751) so the read can't blow the
 *     CI step's curl budget. Opt-in so existing callers keep identical behavior.
 */
export async function readRepoMetadata(
  repoName: string,
  pat: string,
  baseEnrichment?: DataCiteEnrichment,
  fallbackName?: string,
  ref = "main",
  options?: { useContentsApi?: boolean },
): Promise<RepoMetadataResult> {
  const warnings: string[] = [];
  let bidsDescription: Record<string, unknown> = fallbackName ? { Name: fallbackName } : {};
  let enrichment = baseEnrichment;

  try {
    let descContent: string | null;
    let nemarContent: string | null;

    if (options?.useContentsApi) {
      // O(1): address the two files by path; no whole-tree walk.
      descContent = await getFileContent(repoName, "dataset_description.json", pat, ref);
      nemarContent =
        (await getFileContent(repoName, ".nemar/metadata.json", pat, ref)) ??
        (await getFileContent(repoName, "nemar_metadata.json", pat, ref));
    } else {
      const tree = await getTreeAtRef(repoName, ref, pat);
      const descFile = findTreeBlob(tree, "dataset_description.json");
      if (descFile.kind === "unknown") {
        throw new TreeUncheckedError(tree.repo, tree.ref, descFile.reason, tree.treeRequests);
      }
      descContent =
        descFile.kind === "found" ? await getBlobContent(repoName, descFile.entry.sha, pat) : null;
      const nemarMetaFile = findTreeBlob(tree, ".nemar/metadata.json", "nemar_metadata.json");
      if (nemarMetaFile.kind === "unknown") {
        throw new TreeUncheckedError(tree.repo, tree.ref, nemarMetaFile.reason, tree.treeRequests);
      }
      nemarContent =
        nemarMetaFile.kind === "found"
          ? await getBlobContent(repoName, nemarMetaFile.entry.sha, pat)
          : null;
    }

    // Read dataset_description.json
    if (descContent) {
      const parsed = JSON.parse(descContent);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        bidsDescription = parsed as Record<string, unknown>;
      }
    }

    // Read enrichment metadata (.nemar/metadata.json first, fall back to nemar_metadata.json)
    if (nemarContent) {
      try {
        const nemarRaw = JSON.parse(nemarContent);
        const nemarParsed = parseNemarMetadata(nemarRaw);
        if (nemarParsed) {
          enrichment = nemarMetadataToEnrichment(nemarParsed, enrichment);
        } else if (
          nemarRaw &&
          typeof nemarRaw === "object" &&
          (nemarRaw as Record<string, unknown>).version
        ) {
          warnings.push(
            `Enrichment metadata has unrecognized version '${(nemarRaw as Record<string, unknown>).version}'; supported: 1.0, 2.0`,
          );
        }
      } catch (nemarErr) {
        warnings.push(`Enrichment metadata skipped: ${errorMessage(nemarErr)}`);
      }
    }
  } catch (error) {
    warnings.push(
      `${BIDS_METADATA_UNAVAILABLE}: ${errorMessage(error)}. DOI minted with minimal metadata.`,
    );
  }

  return { bidsDescription, enrichment, warnings };
}
