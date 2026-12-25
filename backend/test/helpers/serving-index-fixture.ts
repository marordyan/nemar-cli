/**
 * A serving index whose EEG stores state their size, as the data plane's index does (ADR 0163): each store's one
 * EEG group names `n_channels` and `n_samples`. nemar-floor writes derivative signals from `1.0.0-b6` on (ADR 0176),
 * so a floor dispatch over the Zarr input is bounded by its stores' `int16` level-0 bytes, and an index that does
 * not size every store is refused `index_unsized` (card SIG1c). A test world that dispatches the floor over Zarr
 * serves this index instead of one that lists no stores.
 *
 * The default stores are three of 8 channels and 6,500,000 samples (7 hours at 250 Hz): the floor's memory grant
 * sized from them reaches its ceiling, 16384 MB, the registry's figure, so a world that is not about memory keeps the
 * figure it had (a worker of ceil(1.25 * (256 + 88 * 52,000,000 / 2^20)) = 5,775 MiB, three at once and the parent's
 * 256 MiB, 17,581 MiB, past the 16384 MB cap), and a job's signal bytes are 3 * 8 * 6,500,000 * 2 = 312,000,000.
 */

import type { CompareFile, GithubCompareStandin } from "./github-compare-standin";

export const ANNEX_LARGEFILES_LINE = "* annex.largefiles=nothing";

type DeltaFile = CompareFile & { patch?: string };
const changed = (filename: string): DeltaFile => ({ filename, status: "modified" });

export const SIGNAL_NEUTRAL_DELTA_CASES: { files: DeltaFile[]; refused?: string }[] = [
  { files: ["dataset_description.json", ".nemar/x"].map(changed) },
  { files: [changed(".bidsignore")] },
  { files: [changed(".datalad/config")] },
  { files: ["README.md", "CHANGES"].map(changed) },
  { files: ["README", "README.rst", "README.txt", "LICENSE"].map(changed) },
  {
    files: [
      ".gitattributes",
      ".datalad/.gitattributes",
      ".nemar/.gitattributes",
      ".github/.gitattributes",
    ].map((filename) => ({
      ...changed(filename),
      patch: `@@ -0,0 +1 @@\n+${ANNEX_LARGEFILES_LINE}`,
    })),
  },
  ...[
    "participants.tsv",
    "sub-01/eeg/sub-01_task-x_eeg.json",
    "sub-01/README",
    "derivatives/README",
    "readme",
  ].map((path) => ({ files: [changed(".nemar/x"), changed(path)], refused: path })),
  {
    files: [
      changed(".nemar/x"),
      { filename: ".nemar/a.edf", previous_filename: "sub-01/eeg/a.edf", status: "renamed" },
    ],
    refused: "sub-01/eeg/a.edf",
  },
];

export function seedSignalNeutralDelta(
  github: GithubCompareStandin,
  datasetId: string,
  tagCommit: string,
  sourceCommit: string,
  files: DeltaFile[],
): string[] {
  github.compare(datasetId, tagCommit, sourceCommit, { status: "ahead", behind_by: 0, files });
  const paths = files.filter((file) => file.patch !== undefined).map((file) => file.filename);
  if (paths.length > 0) {
    github.tree(datasetId, sourceCommit, { paths });
    for (const path of paths)
      github.contents(datasetId, sourceCommit, path, `${ANNEX_LARGEFILES_LINE}\n`);
  }
  return paths;
}

export interface SizedIndexOptions {
  /** The stores the index lists, three by default. */
  stores?: number;
  channels?: number;
  samples?: number;
  /** Extra top-level members (a test's own `store_count`, for one). */
  extra?: Record<string, unknown>;
}

export const SIZED_INDEX_CHANNELS = 8;
export const SIZED_INDEX_SAMPLES = 6_500_000;

export function sizedServingIndex(
  sourceCommit: string,
  o: SizedIndexOptions = {},
): Record<string, unknown> {
  const count = o.stores ?? 3;
  return {
    source_commit: sourceCommit,
    store_count: count,
    stores: Array.from({ length: count }, (_, i) => {
      const path = `sub-${String(i + 1).padStart(2, "0")}/eeg/sub-${String(i + 1).padStart(2, "0")}_task-rest_eeg.edf`;
      return {
        path,
        zarr: path.replace(/\.edf$/, ".zarr"),
        groups: [
          {
            name: "eeg_250hz",
            modality: "EEG",
            rate: 250,
            n_channels: o.channels ?? SIZED_INDEX_CHANNELS,
            n_samples: o.samples ?? SIZED_INDEX_SAMPLES,
          },
        ],
      };
    }),
    ...(o.extra ?? {}),
  };
}
