/**
 * `remote.log` of a git-annex branch: which special remotes it records, and how one is moved to another
 * prefix of its bucket.
 *
 * Each line is `<uuid> name=<name> key=value ... timestamp=<seconds>s`. A uuid may have several lines (git
 * joins two versions of the file by keeping the lines of both), and the one with the latest timestamp is
 * its configuration. So a remote is moved by ADDING a line, dated after every line it has, and a push made
 * meanwhile keeps both.
 *
 * Pure: the CLI reads a clone's branches with it and the Worker rewrites origin's.
 */

import {
  type StorageRoot,
  allStorageRoots,
  objectsPrefix,
  objectsWirePrefix,
  storageRootDatasetId,
} from "./storage-location.js";

interface RemoteLine {
  uuid: string;
  /** The line's `key=value` words, as they are written: git-annex escapes a value and nothing here does. */
  tokens: string[];
  fields: Map<string, string>;
  at: number;
}

/** The current line of each uuid: the latest timestamp, and among equals the last written. */
function currentLines(remoteLog: string): Map<string, RemoteLine> {
  const latest = new Map<string, RemoteLine>();
  for (const line of remoteLog.split("\n")) {
    const [uuid, ...tokens] = line.trim().split(/\s+/).filter(Boolean);
    if (uuid === undefined || tokens.length === 0) continue;
    const fields = new Map<string, string>();
    for (const token of tokens) {
      const eq = token.indexOf("=");
      if (eq > 0) fields.set(token.slice(0, eq), token.slice(eq + 1));
    }
    const stamp = Number.parseFloat((fields.get("timestamp") ?? "").replace(/s$/, ""));
    const at = Number.isFinite(stamp) ? stamp : Number.NEGATIVE_INFINITY;
    const prior = latest.get(uuid);
    if (!prior || at >= prior.at) latest.set(uuid, { uuid, tokens, fields, at });
  }
  return latest;
}

/** The configuration fields the log currently records for `uuid`, or null when it records none. */
export function remoteLogFields(remoteLog: string, uuid: string): Map<string, string> | null {
  return currentLines(remoteLog).get(uuid)?.fields ?? null;
}

/**
 * Whether two lines of `uuid` share its latest date and name different prefixes. git-annex then goes by one of
 * them, and not by a rule anything here can rely on, so the place is not known until a later line says it.
 */
export function placeIsAmbiguous(remoteLog: string, uuid: string): boolean {
  const latest = currentLines(remoteLog).get(uuid)?.at;
  const prefixes = remoteLog
    .split("\n")
    .map((line) => currentLines(line).get(uuid))
    .filter((line) => line !== undefined && line.at === latest)
    .map((line) => line?.fields.get("fileprefix"));
  return new Set(prefixes).size > 1;
}

/** The uuids the log currently names `name`; a remote renamed away from it no longer counts. */
export function uuidsNamedInRemoteLog(remoteLog: string, name: string): string[] {
  return [...currentLines(remoteLog).values()]
    .filter((line) => line.fields.get("name") === name)
    .map((line) => line.uuid)
    .sort();
}

/** What {@link moveRecordedRemote} found. */
export type RemoteMove =
  /** The log to write. */
  | { kind: "moved"; log: string }
  /** The remote is recorded at the new place already. */
  | { kind: "current" }
  /** The log names no such remote. */
  | { kind: "none" }
  /** The log records something this must not touch. The reason reads after "the git-annex branch". */
  | { kind: "refused"; reason: string };

/**
 * The log with the remote `name` recorded under `to` instead of the dataset's other root: a new line for
 * the same uuid with every field kept, the new `fileprefix`, and any other field that spells the old
 * prefix out (a `publicurl`) moved with it. Its timestamp is later than any the remote has, so it wins over
 * them here and in any union with a clone's own. `uuid` is what the bucket's marker says the remote is.
 */
export function moveRecordedRemote(
  remoteLog: string,
  name: string,
  uuid: string,
  to: StorageRoot,
  nowSeconds: number,
): RemoteMove {
  const named = uuidsNamedInRemoteLog(remoteLog, name);
  if (named.length === 0) return { kind: "none" };
  if (named.length > 1) {
    return { kind: "refused", reason: `names ${named.length} remotes ${name}` };
  }
  if (named[0] !== uuid) {
    return {
      kind: "refused",
      reason: `records another remote as ${name} than the one the bucket's marker names`,
    };
  }
  const line = currentLines(remoteLog).get(uuid) as RemoteLine;
  const recorded = line.fields.get("fileprefix") ?? "";
  if (recorded.replace(/\/$/, "") === objectsWirePrefix(to)) return { kind: "current" };
  const from = allStorageRoots(storageRootDatasetId(to)).find(
    (root) => recorded.replace(/\/$/, "") === objectsWirePrefix(root),
  );
  if (from === undefined) {
    return {
      kind: "refused",
      reason: `records ${name} at a prefix that is not this dataset's`,
    };
  }
  const tokens = line.tokens.map((token) => {
    if (token.startsWith("fileprefix=")) return `fileprefix=${objectsPrefix(to)}`;
    if (token.startsWith("timestamp="))
      return `timestamp=${Math.max(nowSeconds, Math.floor(line.at) + 1)}s`;
    return token.replaceAll(objectsWirePrefix(from), objectsWirePrefix(to));
  });
  if (!line.fields.has("timestamp")) tokens.push(`timestamp=${nowSeconds}s`);
  const log = remoteLog === "" || remoteLog.endsWith("\n") ? remoteLog : `${remoteLog}\n`;
  return { kind: "moved", log: `${log}${uuid} ${tokens.join(" ")}\n` };
}
