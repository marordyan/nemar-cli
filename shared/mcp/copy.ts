/**
 * The downloaded Zarr copy as a source of the recording tools (ADR 0198 decisions 2, 3 and 7).
 * Only a local host sets {@link RecordingToolDeps.copy}; with none (the Worker), or with no copy
 * of the dataset, a tool behaves exactly as it did before and a response is byte for byte the same.
 *
 * {@link withDataset} decides once per call where the request may be answered from:
 *
 *  - online, only the folder of the live version is used; a copy holding only other versions is
 *    reported and nothing is read from it;
 *  - offline (a transport failure, never an HTTP answer), the newest usable version is used and
 *    every response says which checks could not be made. With the catalog unreachable the catalog
 *    row is built from the copy's own index.
 *
 * A request is answered wholly from the copy or wholly remotely: {@link DatasetSession.read}.
 */

import type { CallToolResult } from "@modelcontextprotocol/server";
import type { ProvenanceSource } from "../contract/mcp.js";
import type { ZarrIndex } from "../contract/zarr-index.js";
import { isV3Index } from "../zarr/index.js";
import { type RecordingDatasetRow, isZarrReady } from "./catalog-row.js";
import {
  NetworkUnreachableError,
  type ProjectionStore,
  type RecordingToolDeps,
  type ToolFetch,
  type ToolOutcome,
  type WindowReads,
} from "./deps.js";
import type { IndexReadResult } from "./index-reader.js";

/** `level0`: `read_window`; `views`: `render_overview`; `events`: `get_events`. */
export type ReadNeed = "level0" | "views" | "events";

export type CopyDataRootSource = "flag" | "env" | "config";

/** One usable downloaded version, with the caches that belong to it and to nothing else. */
export interface LocalVersion {
  versionId: string;
  versionDir: string;
  dataRoot: string;
  dataRootSource: CopyDataRootSource;
  /** The live index when online, the copy's own when offline. */
  index: ZarrIndex;
  /** The path on disk of a store (`index.stores[].zarr`). */
  storePath(zarr: string): string;
  /** Does the version hold what `need` reads of this store? */
  covers(zarr: string, need: ReadNeed): boolean;
  /** {@link covers} against what is on disk NOW; false: discard what was just read. */
  stillCovers(zarr: string, need: ReadNeed): boolean;
  /** Answers this version's object URLs from disk and refuses every other. */
  fetch: ToolFetch;
  /** In memory only: nothing read from a copy reaches a cache a remote read uses. */
  projections: ProjectionStore;
  forget(reads: WindowReads): void;
  /** Drop everything cached for this version. */
  discard(): void;
}

export type CopyAnswer =
  | { kind: "none" }
  | {
      kind: "stale";
      localVersions: string[];
      liveVersion: string;
      dataRoot: string;
      dataRootSource: CopyDataRootSource;
    }
  | { kind: "usable"; version: LocalVersion };

export interface CopySource {
  /** Is there a version folder of this dataset at all? When not, nothing changes for it. */
  holds(datasetId: string): boolean;
  choose(datasetId: string, live: ZarrIndex | "offline"): CopyAnswer;
}

/** Which check could not be made: both (`catalog`), or only the live version (`index`). */
export type Offline = "catalog" | "index";

export interface DatasetSession {
  offline: Offline | null;
  /** Where `list_recordings` lists from: the live index as ever, the copy's only offline. */
  listing: RecordingToolDeps;
  /** What the other tools look the recording up with: nothing from a remote cache when a local
   *  version may serve the request. */
  lookup: RecordingToolDeps;
  /** Run the reading half of a tool, on the copy when it covers `zarr` and remotely (online) or
   *  not at all (offline) when it does not. `local` is the version being read, or null. */
  read(
    need: ReadNeed,
    zarr: string,
    recording: string,
    run: (deps: RecordingToolDeps, local: LocalVersion | null) => Promise<ToolOutcome>,
  ): Promise<ToolOutcome>;
}

/** How a message names where the data root was set. */
export const ROOT_SOURCE_NAMES: Record<CopyDataRootSource, string> = {
  flag: "--data-root",
  env: "NEMAR_ZARR_DATA_ROOT",
  config: "config",
};

// The sentences and the `source` below are shared with `nemar zarr read`, which reads a copy by
// the same rules (ADR 0198 decision 7): change one here, never at a caller.

/** The part of a version a sentence or a `source` names. */
type VersionAt = Pick<LocalVersion, "versionId" | "dataRoot" | "dataRootSource">;

const where = (at: { dataRoot: string; dataRootSource: CopyDataRootSource }): string =>
  `data root ${at.dataRoot} (from ${ROOT_SOURCE_NAMES[at.dataRootSource]})`;

export function offlineNote(version: VersionAt, offline: Offline): string {
  const checks =
    offline === "catalog"
      ? "The network could not be reached, so neither the dataset's public status nor the live version could be checked."
      : "The dataset's public status was checked, but the live version could not be: index.json could not be reached.";
  return `Served offline from the downloaded copy, version ${version.versionId}, ${where(version)}. ${checks}`;
}

export const readFromCopyNote = (version: VersionAt): string =>
  `Read from the downloaded copy, version ${version.versionId}, ${where(version)}.`;

/** `alternative` is what the caller offers besides the update; the sentence ends after it. */
export const differentVersionNote = (
  datasetId: string,
  stale: Omit<Extract<CopyAnswer, { kind: "stale" }>, "kind">,
  alternative = "",
): string =>
  `The downloaded copy under ${where(stale)} holds a different version (local ${stale.localVersions.join(", ")}, live ${stale.liveVersion}), so nothing was read from it and this answer uses the remote copy. Run \`nemar zarr download ${datasetId} --update\` to read locally${alternative}.`;

/** `what` is the subject and its verb, such as `Store x.zarr isn't`. */
export const notDownloadedYetNote = (what: string, version: VersionAt): string =>
  `${what} downloaded yet in version ${version.versionId} under ${where(version)}, so this answer uses the remote copy.`;

/** How {@link notDownloadedOfflineMessage} ends. */
export const NOT_DOWNLOADED_OFFLINE_ENDING = ", and the network can't be reached.";

/** `what` names what was asked for, such as `Recording "x"`. */
export const notDownloadedOfflineMessage = (
  what: string,
  datasetId: string,
  versionId: string,
): string =>
  `${what} of dataset "${datasetId}" is not downloaded in version ${versionId}${NOT_DOWNLOADED_OFFLINE_ENDING}`;

/** Ends the engine's `decode_error` for bytes read from a downloaded copy, which `nemar zarr read`
 *  tells from a remote one by it. */
export const COPY_DECODE_ENDING = " (from the downloaded copy)";

export const CHANGED_COPY_NOTE =
  "The downloaded copy changed during the read, so this answer uses the remote copy.";
export const CHANGED_COPY_RETRY = "The downloaded copy changed during the read; try again.";

export const sourceOf = (version: VersionAt, offline: boolean): ProvenanceSource => ({
  kind: "local",
  version_id: version.versionId,
  data_root: version.dataRoot,
  data_root_source: version.dataRootSource,
  ...(offline ? { offline: true } : {}),
});

/** Add `source` to the response's envelope (and to the text block that repeats the structured
 *  output), and `lines` as further text blocks. */
function annotate(
  outcome: ToolOutcome,
  source: ProvenanceSource | null,
  lines: string[],
): ToolOutcome {
  let { content, structuredContent } = outcome.result;
  const envelope = (structuredContent as { envelope?: object } | undefined)?.envelope;
  if (source && envelope) {
    const before = JSON.stringify(structuredContent);
    structuredContent = { ...(structuredContent as object), envelope: { ...envelope, source } };
    const after = JSON.stringify(structuredContent);
    content = content.map((block) =>
      block.type === "text" && block.text === before ? { type: "text", text: after } : block,
    );
  }
  const result: CallToolResult = {
    ...outcome.result,
    content: [...content, ...lines.map((text) => ({ type: "text" as const, text }))],
    ...(structuredContent ? { structuredContent } : {}),
  };
  return { ...outcome, result };
}

const toolError = (text: string): ToolOutcome => ({
  result: { isError: true, content: [{ type: "text", text }] },
});

/** A session with no copy to think about: the host's dependencies, untouched. */
const remoteSession = (deps: RecordingToolDeps): DatasetSession => ({
  offline: null,
  listing: deps,
  lookup: deps,
  read: (_need, _zarr, _recording, run) => run(deps, null),
});

/** The row of a dataset whose catalog cannot be reached, from the copy's own index. `concept_doi`
 *  and `license` stay null: `index.doi` may hold a version DOI, which is not the concept DOI. */
function rowFromCopy(datasetId: string, index: ZarrIndex): RecordingDatasetRow {
  return {
    dataset_id: datasetId,
    concept_doi: null,
    license: null,
    zarr_status: "ready",
    zarr_store_count: index.stores.length,
    zarr_source_commit: index.source_commit,
    zarr_converted_at: index.updated_utc,
    zarr_verify_status: null,
  };
}

/** The copy's own `index.json` as the answer of an index read. */
const copyIndexResult = (index: ZarrIndex): IndexReadResult => ({
  status: "ok",
  index,
  formatVersion: 3,
  etag: null,
  sourceCommit: index.source_commit,
  bytes: 0,
});

/** Call `body` with the sources this call may read, and report them in what it answers. */
export async function withDataset(
  deps: RecordingToolDeps,
  datasetId: string,
  body: (session: DatasetSession) => Promise<ToolOutcome>,
): Promise<ToolOutcome> {
  const copy = deps.copy;
  if (!copy?.holds(datasetId)) return body(remoteSession(deps));

  const fixed = (row: RecordingDatasetRow | null, index?: IndexReadResult): RecordingToolDeps => ({
    ...deps,
    catalog: { loadPublicDatasetRow: async () => row },
    index: index ? { read: async () => index } : deps.index,
  });
  const localDeps = (
    row: RecordingDatasetRow,
    version: LocalVersion,
    index: IndexReadResult,
  ): RecordingToolDeps => ({
    ...fixed(row, index),
    projections: version.projections,
    fetch: version.fetch,
    forget: (reads) => version.forget(reads),
  });

  let row: RecordingDatasetRow | null;
  let offline: Offline | null = null;
  let version: LocalVersion | null = null;
  let stale: Extract<CopyAnswer, { kind: "stale" }> | null = null;
  let index: IndexReadResult | undefined;

  try {
    row = await deps.catalog.loadPublicDatasetRow(datasetId);
  } catch (err) {
    if (!(err instanceof NetworkUnreachableError)) throw err;
    const answer = copy.choose(datasetId, "offline");
    if (answer.kind !== "usable") throw err;
    offline = "catalog";
    version = answer.version;
    row = rowFromCopy(datasetId, version.index);
    index = copyIndexResult(version.index);
  }
  // An answer that says no (unknown, private, not converted) is final: the copy is not read.
  if (!row || !isZarrReady(row)) return body(remoteSession(fixed(row)));

  if (!offline) {
    index = await deps.index.read(datasetId);
    if (index.status === "invalid" && index.unreachable) {
      const answer = copy.choose(datasetId, "offline");
      if (answer.kind === "usable") {
        offline = "index";
        version = answer.version;
        index = copyIndexResult(version.index);
      }
    } else if (index.status === "ok" && isV3Index(index.index)) {
      const answer = copy.choose(datasetId, index.index);
      if (answer.kind === "usable") version = answer.version;
      if (answer.kind === "stale") stale = answer;
    }
  }

  const remote = fixed(row, index);
  if (!version && !stale) return body(remoteSession(remote));

  const local = version ? localDeps(row, version, index as IndexReadResult) : null;
  // What the response says it read: set by `read`, or by being offline at all.
  let source: ProvenanceSource | null = offline && version ? sourceOf(version, true) : null;
  const lines: string[] = offline && version ? [offlineNote(version, offline)] : [];

  const fromRemote = (line: string): void => {
    source = { kind: "remote" };
    lines.push(line);
  };
  const session: DatasetSession = {
    offline,
    listing: offline && local ? local : remote,
    lookup: local ?? remote,
    async read(need, zarr, recording, run) {
      if (stale) {
        fromRemote(
          differentVersionNote(datasetId, stale, ", or use the remote recipe (read_window)"),
        );
        return run(remote, null);
      }
      // Not stale and not offline without a version: `version` is set from here on.
      const held = version as LocalVersion;
      // A dataset with no events.parquet has its events in the repository, not in the copy.
      const inCopy = need !== "events" || Boolean(held.index.events_parquet);
      if (inCopy && held.covers(zarr, need)) {
        const outcome = await run(local as RecordingToolDeps, held);
        if (held.stillCovers(zarr, need)) {
          source = sourceOf(held, offline !== null);
          if (!offline) {
            lines.push(readFromCopyNote(held));
          }
          return outcome;
        }
        // A repair cleared the flag while the read ran: what was read is not to be trusted.
        held.discard();
        if (offline) return toolError(CHANGED_COPY_RETRY);
        fromRemote(CHANGED_COPY_NOTE);
        return run(remote, null);
      }
      if (offline) {
        if (!inCopy) {
          return toolError(
            `Dataset "${datasetId}" has no events.parquet (its events come from the repository's events.tsv), and the network can't be reached.`,
          );
        }
        const what =
          need === "events"
            ? `events.parquet for recording "${recording}"`
            : need === "views"
              ? `Recording "${recording}" (its overview views)`
              : `Recording "${recording}"`;
        return toolError(notDownloadedOfflineMessage(what, datasetId, held.versionId));
      }
      if (inCopy) {
        const what =
          need === "events"
            ? "events.parquet isn't"
            : need === "views"
              ? `The overview views of store ${zarr} aren't`
              : `Store ${zarr} isn't`;
        fromRemote(notDownloadedYetNote(what, held));
      } else {
        source = { kind: "remote" };
      }
      return run(remote, null);
    },
  };

  const outcome = await body(session);
  return annotate(outcome, source, lines);
}
