/**
 * Vouching for special remotes git-annex has not verified (#2675).
 *
 * git-annex 10.20261113 and later marks a special remote that another repository set up as
 * unverified when this repository enables it: `remote.<name>.annex-verified` is `manual` after
 * `git annex enableremote` and `automatic` after autoenable during `git annex init`. While any
 * remote is unverified, the pre-push hook refuses every `git push` ("Push prevented due to an
 * unverified special remote") and git-annex refuses every transfer to that remote, and a get
 * from it only while it is `manual` (an `automatic` one still allows a get; measured on
 * 10.20261113), until `git annex verifyremote` vouches for it. A remote this repository initialized is recorded as
 * `verified`; one enabled before the gate existed has no value and is not gated. Older git-annex
 * (the CI runners' 10.20251029) sets no value at all, so everything here is a no-op there.
 *
 * NEMAR vouches for a remote only when it is the one NEMAR expects under that name (the rule
 * #2674 set for a resumed exemplar's dev remote): exactly one uuid is named for it in every
 * git-annex branch this clone holds (its own and each remote-tracking one, so the configuration a
 * remote repository recorded before this clone's `enableremote` rewrote it is checked too), that
 * uuid is the enabled one, its recorded fields are exactly the expected ones (git-annex's
 * location-neutral S3 defaults accepted only at their default values), and, for an S3 remote,
 * the bucket prefix's annex-uuid marker names that uuid. Anything else is refused, naming the
 * remote and the mismatch, and nothing is verified.
 */

import {
  placeIsAmbiguous,
  remoteLogFields,
  uuidsNamedInRemoteLog,
} from "../../../shared/annex-remote-log.js";
import {
  isStagedObjectsPrefix,
  objectsWirePrefix,
  otherObjectsPrefix,
  publicStorageRoot,
} from "../../../shared/storage-location.js";
import { getDatasetIdFromRemote } from "./repo-state.js";
import { runCommand } from "./run-command.js";
import {
  type S3RemoteConfig,
  buildS3RemoteArgs,
  fetchOriginAnnexBranch,
  loopbackTestEndpoint,
  readBucketAnnexUuid,
} from "./s3-remote.js";

export { remoteLogFields };

/**
 * The configuration fields `configureS3Remote` passes for `config`, as `remote.log` records them:
 * what an S3 remote NEMAR configured must carry, exactly. Pure.
 */
export function s3RemoteFields(config: S3RemoteConfig): Record<string, string> {
  return Object.fromEntries(
    buildS3RemoteArgs(config).map((arg) => {
      const eq = arg.indexOf("=");
      return [arg.slice(0, eq), arg.slice(eq + 1)];
    }),
  );
}

/** Fields git-annex keeps on every `remote.log` line that are bookkeeping, not configuration. */
const REMOTE_LOG_BOOKKEEPING = new Set(["name", "timestamp"]);

/**
 * Fields git-annex may record on an S3 remote's line that configure never passes, each accepted only
 * at a value that names no other location or storage. `initremote type=S3` with exactly
 * `buildS3RemoteArgs`' parameters recorded `storageclass=STANDARD` beside them (measured with
 * git-annex 10.20261113 against the local S3 stand-in; test/exemplar-prepare-retry.test.ts keeps
 * it measured). `host` and `port` are git-annex's endpoint defaults, accepted absent or at AWS's own
 * values, because a recorded line may carry them: any other host or port is another location, the
 * evil-host case. Nothing else is accepted. A default git-annex 10.20251029 (the CI runners) writes
 * and this list lacks makes a check refuse, naming the field, which fails safe: add it here,
 * pinned to its default, once measured.
 */
const S3_LOCATION_NEUTRAL_DEFAULTS: Readonly<Record<string, readonly string[]>> = {
  storageclass: ["STANDARD"],
  host: ["s3.amazonaws.com"],
  port: ["80", "443"],
};

/** What an optional field may hold: one of these values, or any value the pattern matches. */
export type AllowedValues = readonly string[] | RegExp;

function allows(allowed: AllowedValues, value: string): boolean {
  return Array.isArray(allowed) ? allowed.includes(value) : (allowed as RegExp).test(value);
}

/**
 * What a git-annex branch's `remote.log` records for the remote `name`, against `expect`: `uuid`
 * null when it records no remote of that name, the one uuid it records when that uuid's current
 * configuration is `expect`, and otherwise a `problem` naming the difference, two uuids of the
 * name included. The list is closed: every field of `expect` must be recorded with the same value;
 * a field in `optional` may be absent or hold an allowed value; git-annex's own S3 defaults are
 * accepted at their default values ({@link S3_LOCATION_NEUTRAL_DEFAULTS}); any other field (a
 * `chunk=`, `embedcreds`, `cipher`, an unknown `x-amz-*`) makes it another remote. The problem
 * reads after "the git-annex branch". Pure.
 */
export function checkRecordedRemote(
  remoteLog: string,
  name: string,
  expect: Record<string, string>,
  optional: Readonly<Record<string, AllowedValues>> = {},
): { uuid: string | null } | { problem: string } {
  const uuids = uuidsNamedInRemoteLog(remoteLog, name);
  if (uuids.length === 0) return { uuid: null };
  if (uuids.length > 1)
    return { problem: `names ${uuids.length} remotes ${name} (${uuids.join(", ")})` };
  const uuid = uuids[0] as string;
  const fields = remoteLogFields(remoteLog, uuid);
  if (!fields) return { problem: `records no configuration for ${name} (${uuid})` };
  const differences: string[] = [];
  for (const [key, value] of Object.entries(expect)) {
    if (fields.get(key) !== value) {
      differences.push(`${key} is ${fields.get(key) ?? "unset"}, expected ${value}`);
    }
  }
  for (const [key, value] of fields) {
    if (key in expect || REMOTE_LOG_BOOKKEEPING.has(key)) continue;
    const allowed = optional[key];
    if (allowed) {
      if (!allows(allowed, value)) differences.push(`${key}=${value} is not an accepted value`);
      continue;
    }
    const neutral = expect.type === "S3" ? S3_LOCATION_NEUTRAL_DEFAULTS[key] : undefined;
    if (!neutral?.includes(value)) differences.push(`${key}=${value} is not expected`);
  }
  if (differences.length > 0) {
    return { problem: `records ${name} (${uuid}) as another remote: ${differences.join("; ")}` };
  }
  return { uuid };
}

/** What NEMAR expects of one special remote it may vouch for. */
export interface ExpectedRemote {
  /** Every configuration field the remote's `remote.log` line must record, exactly. */
  fields: Record<string, string>;
  /** Fields the line may leave out, or record at an allowed value only. */
  optional?: Readonly<Record<string, AllowedValues>>;
  /** The uuid the remote must be, when the caller checked one before enabling it. */
  uuid?: string;
  /**
   * For an S3 remote: where its annex-uuid marker is, which must name the enabled uuid. `env`
   * carries the credentials the marker is read with (no aws CLI; `readBucketAnnexUuid`) and, for a
   * test, the stand-in's endpoint.
   */
  bucket?: { bucket: string; prefix: string; region: string; env?: Record<string, string> };
}

/** The remotes NEMAR expects, by name. A remote absent from it is never vouched for. */
export type ExpectedRemotes = Readonly<Record<string, ExpectedRemote>>;

/** NEMAR's bucket and region, where every `nm`/`on` dataset's `nemar-s3` remote points. */
const NEMAR_BUCKET = "nemar";
const NEMAR_REGION = "us-east-2";
/** OpenNeuro's public bucket and its region, where an `on` dataset's `s3-PUBLIC` points. */
const OPENNEURO_BUCKET = "openneuro.org";
const OPENNEURO_REGION = "us-east-1";

/** A part size as git-annex writes one (`1GiB`, `500MiB`): a performance setting, not a place. */
const PARTSIZE = /^\d+[KMG]iB$/;

/**
 * Where git-annex's S3 remotes are expected to point.
 *
 * TEST SEAM, keyed on `NEMAR_TEST_S3_ENDPOINT` only, read through `loopbackTestEndpoint` (a value
 * whose host is not loopback is ignored, with a warning). Absent it, as in every production run,
 * AWS itself: no endpoint fields are pinned, and git-annex's own defaults are accepted
 * ({@link S3_LOCATION_NEUTRAL_DEFAULTS}). `AWS_ENDPOINT_URL_S3`, which a user's or CI's shell may
 * carry, changes nothing here. With the test variable set (a local S3 stand-in's URL), that
 * endpoint: `host`, `port`, `requeststyle=path` and its protocol are pinned, the stand-in's bucket
 * URLs are accepted as public URLs, and a remote recording AWS's own host is refused. It decides
 * only what NEMAR vouches for, never where content goes: `configureS3Remote` points a remote at a
 * stand-in only when its caller passes `testEndpoint`, and a production caller takes that only
 * from `loopbackTestEndpoint`, which ignores any value whose host is not loopback.
 */
export function s3Endpoint(): {
  /** Fields pinned for the endpoint; empty for AWS. */
  fields: Record<string, string>;
  /** The stand-in's URL of a bucket, or null for AWS. */
  bucketUrl: (bucket: string) => string | null;
} {
  const origin = loopbackTestEndpoint();
  if (!origin) return { fields: {}, bucketUrl: () => null };
  const url = new URL(origin);
  const protocol = url.protocol.replace(/:$/, "");
  const port = url.port || (protocol === "https" ? "443" : "80");
  return {
    fields: { host: url.hostname, port, protocol, requeststyle: "path" },
    bucketUrl: (bucket) => `${url.origin}/${bucket}`,
  };
}

/**
 * The public URLs of `bucket` in AWS's own forms, path-style and virtual-host, global and
 * regional, over http or https, with or without a trailing slash, each followed by `suffix`; and
 * the stand-in's when the test seam is set. Pure but for {@link s3Endpoint}.
 */
export function bucketPublicUrls(bucket: string, region: string, suffix = ""): string[] {
  const hosts = [
    `s3.amazonaws.com/${bucket}`,
    `s3.${region}.amazonaws.com/${bucket}`,
    `${bucket}.s3.amazonaws.com`,
    `${bucket}.s3.${region}.amazonaws.com`,
  ];
  const bases = hosts.flatMap((h) => [`https://${h}`, `http://${h}`]);
  const standIn = s3Endpoint().bucketUrl(bucket);
  if (standIn) bases.push(standIn);
  return bases.flatMap((base) => [`${base}${suffix}`, `${base}${suffix}/`]);
}

/**
 * Fields a remote NEMAR set up (`nemar-s3`) may carry besides the pinned ones: `autoenable`, the
 * part size, and the protocol. Never `public` or `versioning`: NEMAR never passes either, and the
 * fleet sample records neither on nemar-s3.
 */
function commonVariantFields(): Record<string, AllowedValues> {
  return {
    autoenable: ["true", "false"],
    partsize: PARTSIZE,
    ...(s3Endpoint().fields.protocol ? {} : { protocol: ["http", "https"] }),
  };
}

/**
 * What NEMAR expects of an S3 remote at `bucket`/`prefix` that NEMAR set up (`nemar-s3`, an
 * exemplar's dev remote): pinned `type=S3`, the bucket, `fileprefix`, `encryption=none`,
 * `datacenter` (the region) and `signature=v4`, as `configureS3Remote` passes them. Accepted
 * besides: a public URL of that bucket in an AWS form, alone (the backend's
 * `https://<bucket>.s3.<region>.amazonaws.com`, backend/src/routes/datasets/upload.ts) or followed
 * by the prefix (e2e-test.ts records that for nm099999); any part size; `autoenable` and
 * `protocol` at their usual values. Never `public` or `versioning`. Measured across a sample of the fleet (32 nm
 * and 62 on datasets' `remote.log`, 2026-12-02): four field sets, all of them accepted.
 */
export function expectedS3Remote(
  config: Pick<S3RemoteConfig, "bucket" | "prefix" | "region">,
  env?: Record<string, string>,
  options: { marker?: boolean } = {},
): ExpectedRemote {
  const prefix = config.prefix.replace(/\/$/, "");
  return {
    fields: {
      type: "S3",
      bucket: config.bucket,
      fileprefix: `${prefix}/`,
      encryption: "none",
      datacenter: config.region,
      signature: "v4",
      ...s3Endpoint().fields,
    },
    optional: {
      ...commonVariantFields(),
      publicurl: [
        ...bucketPublicUrls(config.bucket, config.region),
        ...bucketPublicUrls(config.bucket, config.region, `/${prefix}`),
      ],
    },
    ...(options.marker === false
      ? {}
      : {
          bucket: {
            bucket: config.bucket,
            prefix: config.prefix,
            region: config.region,
            ...(env ? { env } : {}),
          },
        }),
  };
}

/**
 * What a NEMAR path expects of the `nemar-s3` it configured from the backend's S3 configuration
 * for a dataset (the `s3` of its upload or download credentials, or `s3_config` with the dataset's
 * `<id>/objects` prefix): {@link expectedS3Remote} at that bucket, prefix and region, so the remote
 * of the environment the backend named (staging's `nemar-dev` bucket included) is the one vouched
 * for, and no other. With `credentialsEnv` the bucket marker is read with those credentials;
 * without, it is not checked, as in a user's clone ({@link expectedNemarS3Remote}).
 */
export function expectedFromS3Config(
  s3: Pick<S3RemoteConfig, "bucket" | "prefix" | "region">,
  credentialsEnv?: Record<string, string>,
  name = "nemar-s3",
): ExpectedRemotes {
  return {
    [name]: expectedS3Remote(s3, credentialsEnv, { marker: credentialsEnv !== undefined }),
  };
}

/**
 * What NEMAR expects of the `nemar-s3` remote of an `nm` or `on` dataset in a user's clone:
 * {@link expectedS3Remote} at `prefix` in the `nemar` bucket, without the bucket marker, which a
 * user's clone has no credentials to read. `prefix` is what the backend named, or the public root's
 * `<id>/objects` where no answer names one ({@link defaultExpectedRemotes}).
 */
export function expectedNemarS3Remote(prefix: string): ExpectedRemote {
  return expectedS3Remote({ bucket: NEMAR_BUCKET, prefix, region: NEMAR_REGION }, undefined, {
    marker: false,
  });
}

/**
 * What NEMAR expects of the `s3-PUBLIC` remote an `on` dataset inherits from OpenNeuro's mirror of
 * `openneuroId`: OpenNeuro's public export of that dataset. Pinned: `type=S3`,
 * `bucket=openneuro.org`, `fileprefix=<ds>/`, `encryption=none`, `exporttree=yes`. Accepted besides:
 * a public URL of openneuro.org in an AWS form (the fleet records
 * `https://s3.amazonaws.com/openneuro.org`, which is `OPENNEURO_S3_BASE_URL` in src/lib/openneuro.ts,
 * the same for every dataset), `datacenter=US`, any part size, `public` yes or no, `versioning=yes`,
 * and `x-amz-tagging` at `access=public` or `access=private` (7 of 62 sampled mirrors carry it: an
 * object tag set on upload, not a place). Measured across 62 `on` datasets' `remote.log`
 * (2026-12-02): two field sets, both accepted. No bucket marker: an export remote keeps none, and
 * the bucket is OpenNeuro's.
 */
export function expectedOpenNeuroPublicRemote(openneuroId: string): ExpectedRemote {
  return {
    fields: {
      type: "S3",
      bucket: OPENNEURO_BUCKET,
      fileprefix: `${openneuroId}/`,
      encryption: "none",
      exporttree: "yes",
      ...s3Endpoint().fields,
    },
    optional: {
      ...commonVariantFields(),
      public: ["yes", "no"],
      versioning: ["yes"],
      datacenter: ["US"],
      "x-amz-tagging": ["access=public", "access=private"],
      publicurl: bucketPublicUrls(OPENNEURO_BUCKET, OPENNEURO_REGION),
    },
  };
}

/**
 * The remotes NEMAR expects in a clone of a NEMAR dataset, from the dataset its `origin` names
 * (`getDatasetIdFromRemote`): `nemar-s3` for an `nm` or `on` dataset, and for an `on` dataset the
 * `s3-PUBLIC` it inherits from OpenNeuro (`on` and `ds` share the number). Empty for any other
 * origin, so nothing is vouched for by default there.
 *
 * `nemar-s3` is expected at the public root unless the server names another place
 * ({@link stagedPlaceFromServer}). A caller that holds a server answer passes its own expectation, which
 * replaces this one.
 */
export async function defaultExpectedRemotes(path: string): Promise<ExpectedRemotes> {
  const id = await getDatasetIdFromRemote(path);
  if (!id) return {};
  const staged = await stagedPlaceFromServer(path, id);
  if (staged) return expectedFromS3Config(staged);
  if (!/^(nm|on)\d{6}$/.test(id)) return {};
  return {
    "nemar-s3": expectedNemarS3Remote(objectsWirePrefix(publicStorageRoot(id))),
    ...(id.startsWith("on")
      ? { "s3-PUBLIC": expectedOpenNeuroPublicRemote(`ds${id.slice(2)}`) }
      : {}),
  };
}

/**
 * Where the server says the dataset is stored, when this clone records its `nemar-s3` under
 * `prepublish/` and the server names a place there too; null otherwise. What the clone records only
 * decides whether to ask: a place is never accepted because a clone names it, and a server that does not
 * answer (nobody signed in, no access, a public dataset) leaves the remote refused.
 */
async function stagedPlaceFromServer(
  path: string,
  datasetId: string,
): Promise<Pick<S3RemoteConfig, "bucket" | "prefix" | "region"> | null> {
  const log = await remoteLogAt(path, "refs/heads/git-annex").catch(() => "");
  const recordedStaged = uuidsNamedInRemoteLog(log, "nemar-s3").some((uuid) =>
    isStagedObjectsPrefix(remoteLogFields(log, uuid)?.get("fileprefix") ?? ""),
  );
  if (!recordedStaged) return null;
  const { askObjectsPlace } = await import("../api/data.js");
  const answer = await askObjectsPlace(datasetId);
  return "place" in answer && isStagedObjectsPrefix(answer.place.prefix) ? answer.place : null;
}

/**
 * The special remotes enabled here that git-annex has not verified, with the state it records
 * (`manual`, `automatic`, ...). Empty on a git-annex without the gate.
 */
export async function unverifiedSpecialRemotes(
  path: string,
): Promise<Array<{ name: string; state: string }>> {
  const listed = await runCommand(
    ["git", "config", "--get-regexp", "^remote\\..+\\.annex-verified$"],
    { cwd: path },
  );
  // 1: no such key, the ordinary answer.
  if (listed.exitCode === 1 && listed.stdout.trim() === "") return [];
  if (listed.exitCode !== 0) {
    throw new Error(
      `Could not read which special remotes git-annex verified: ${listed.stderr.trim()}`,
    );
  }
  const found: Array<{ name: string; state: string }> = [];
  for (const line of listed.stdout.split("\n")) {
    const match = /^remote\.(.+)\.annex-verified\s+(.*)$/.exec(line.trim());
    if (!match) continue;
    const state = (match[2] as string).trim();
    if (state !== "verified") found.push({ name: match[1] as string, state });
  }
  return found;
}

/** The git-annex branches this clone holds: its own, then each remote-tracking one. */
async function annexBranchRefs(path: string): Promise<string[]> {
  const listed = await runCommand(
    [
      "git",
      "for-each-ref",
      "--format=%(refname)",
      "refs/heads/git-annex",
      "refs/remotes/*/git-annex",
    ],
    { cwd: path },
  );
  if (listed.exitCode !== 0) {
    throw new Error(`Could not list the git-annex branches: ${listed.stderr.trim()}`);
  }
  return listed.stdout
    .split("\n")
    .map((r) => r.trim())
    .filter(Boolean);
}

/** `remote.log` on `ref`, empty when the branch has none. */
async function remoteLogAt(path: string, ref: string): Promise<string> {
  const listed = await runCommand(["git", "ls-tree", "--name-only", ref, "--", "remote.log"], {
    cwd: path,
  });
  if (listed.exitCode !== 0) {
    throw new Error(`Could not read ${ref}: ${listed.stderr.trim()}`);
  }
  if (listed.stdout.trim() === "") return "";
  const shown = await runCommand(["git", "cat-file", "blob", `${ref}:remote.log`], { cwd: path });
  if (shown.exitCode !== 0) {
    throw new Error(`Could not read ${ref}:remote.log: ${shown.stderr.trim()}`);
  }
  return shown.stdout;
}

/** How a ref is named in a message. */
function refLabel(ref: string): string {
  if (ref === "refs/heads/git-annex") return "this clone's git-annex branch";
  const remote = /^refs\/remotes\/(.+)\/git-annex$/.exec(ref)?.[1];
  return remote ? `${remote}'s git-annex branch` : ref;
}

/**
 * Why `name` (state `state`, enabled as `enabled`) is not the remote `expect` describes, or null
 * when it is.
 */
async function mismatch(
  path: string,
  name: string,
  expect: ExpectedRemote | undefined,
): Promise<string | null> {
  if (!expect) return "NEMAR expects no special remote of that name here";
  const enabled = (
    await runCommand(["git", "config", "--get", `remote.${name}.annex-uuid`], { cwd: path })
  ).stdout.trim();
  if (!enabled) return "it has no uuid in this clone's git config";
  if (expect.uuid !== undefined && enabled !== expect.uuid) {
    return `it is enabled as ${enabled}, not ${expect.uuid}, the remote checked before it was enabled`;
  }
  let recordedHere = false;
  for (const ref of await annexBranchRefs(path)) {
    const checked = checkRecordedRemote(
      await remoteLogAt(path, ref),
      name,
      expect.fields,
      expect.optional,
    );
    if ("problem" in checked) return `${refLabel(ref)} ${checked.problem}`;
    if (checked.uuid === null) continue;
    if (checked.uuid !== enabled) {
      return `${refLabel(ref)} names ${name} ${checked.uuid}, but ${enabled} is enabled`;
    }
    if (ref === "refs/heads/git-annex") recordedHere = true;
  }
  if (!recordedHere) return "this clone's git-annex branch records no remote of that name";
  if (expect.bucket) {
    const { bucket, prefix, region, env } = expect.bucket;
    const marker = `s3://${bucket}/${prefix.replace(/\/$/, "")}/annex-uuid`;
    const read = await readBucketAnnexUuid({ bucket, prefix, region, env });
    if ("error" in read) return `${marker} could not be read (${read.error})`;
    if (read.uuid !== enabled) return `${marker} names ${read.uuid ?? "no remote"}, not ${enabled}`;
  }
  return null;
}

/**
 * Why the S3 special remote `name` may not store its objects where a listing of `listed` looks, or
 * null when it does. The rule is the one {@link verifyExpectedRemotes} vouches by, stated once in
 * {@link expectedS3Remote} and applied by {@link mismatch} (marker left out): the `remote.log` line
 * of the uuid this clone has enabled must record `type=S3`, `listed`'s bucket, its prefix as
 * `fileprefix`, `encryption=none`, its region as `datacenter`, `signature=v4`, and the endpoint (no
 * host or port but AWS's own; the stand-in's under the test seam); may record `autoenable`, a part
 * size, the protocol and a public URL of that bucket; and records nothing else, so `exporttree=yes`,
 * `importtree=yes`, a `chunk=` or another host is another remote. Every branch of the git-annex
 * history this clone holds must agree. A remote whose configuration is another remote's
 * (`remote.<name>.annex-config-uuid`, a `sameas` remote) is not read. Unlike
 * {@link verifyExpectedRemotes} this asks on every git-annex version, verified remote or not. The
 * reason names the listed place.
 */
export async function listedPlaceProblem(
  path: string,
  name: string,
  listed: { bucket: string; prefix: string; region: string },
): Promise<string | null> {
  const listedAt = `s3://${listed.bucket}/${listed.prefix.replace(/\/+$/, "")}/`;
  const notShown = (why: string) =>
    `nothing shows that the listing of ${listedAt} is of the place ${name} stores to: ${why}`;
  const sameas = (
    await runCommand(["git", "config", "--get", `remote.${name}.annex-config-uuid`], { cwd: path })
  ).stdout.trim();
  if (sameas) {
    return notShown(
      `its configuration is that of another remote (${sameas}, a sameas remote), which is not read`,
    );
  }
  let problem: string | null;
  try {
    problem = await mismatch(path, name, expectedS3Remote(listed, undefined, { marker: false }));
  } catch (error) {
    problem = `its configuration could not be read (${error instanceof Error ? error.message : String(error)})`;
  }
  return problem === null ? null : notShown(problem);
}

/** The confirmation `git annex verifyremote` asks for, when there is a change to confirm. */
const SAFE_NONCE = /--safe (\d+)/;

/**
 * Run `git annex verifyremote <name>` and confirm it with the nonce it prints, so git-annex lets
 * pushes and transfers through again. Only for a remote {@link verifyExpectedRemotes} matched.
 */
async function vouchFor(path: string, name: string): Promise<void> {
  const asked = await runCommand(["git", "annex", "verifyremote", name], { cwd: path });
  const nonce = SAFE_NONCE.exec(`${asked.stdout}\n${asked.stderr}`)?.[1];
  if (!nonce) {
    throw new Error(
      `git annex verifyremote ${name} did not offer a confirmation (${asked.stderr.trim() || asked.stdout.trim()})`,
    );
  }
  const safe = await runCommand(["git", "annex", "verifyremote", name, "--safe", nonce], {
    cwd: path,
  });
  if (safe.exitCode !== 0) {
    throw new Error(`git annex verifyremote ${name} --safe failed: ${safe.stderr.trim()}`);
  }
}

/**
 * Make git-annex use the configuration this clone's git-annex branch records for `name`. Once a remote
 * is verified, git-annex 10.20261113 and later goes on using the configuration it verified, whatever is
 * fetched and merged later, until `verifyremote` accepts the change; `listedPlaceProblem` reads the
 * record, so without this the record would say one place and the files would go to another. Called only
 * for a record that was just found to be the place the server names. A remote git-annex holds
 * unverified is left to {@link verifyExpectedRemotes}. Returns why it could not be done, or null.
 */
async function useRecordedConfiguration(path: string, name: string): Promise<string | null> {
  const state = (
    await runCommand(["git", "config", "--get", `remote.${name}.annex-verified`], { cwd: path })
  ).stdout.trim();
  if (state !== "verified") return null;
  const asked = await runCommand(["git", "annex", "verifyremote", name], { cwd: path });
  if (asked.exitCode !== 0) {
    return `git-annex did not say whether it uses the recorded configuration of ${name} (${asked.stderr.trim()})`;
  }
  if (!SAFE_NONCE.test(`${asked.stdout}\n${asked.stderr}`)) return null; // Nothing changed.
  try {
    await vouchFor(path, name);
    return null;
  } catch (error) {
    return `git-annex did not take the new configuration of ${name}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * {@link listedPlaceProblem}, asked a second time with origin's git-annex branch fetched and merged when
 * the first answer is a problem, and then made true of the remote git-annex uses
 * ({@link useRecordedConfiguration}). A dataset that moved keeps its remote and gets a new `fileprefix`
 * on that branch (ADR 0194), so a clone from before the move only has to take it; the merge is
 * git-annex's own and loses nothing recorded here. What it returns says what a person can still do.
 */
export async function placeProblemAfterFetch(
  path: string,
  name: string,
  listed: { bucket: string; prefix: string; region: string },
): Promise<string | null> {
  const before = await listedPlaceProblem(path, name, listed);
  if (before === null && (await recordIsAmbiguous(path, name))) {
    await fetchOriginAnnexBranch(path);
    await takeOriginsPlace(path, name, listed);
  }
  if (before !== null) {
    const origin = await fetchOriginAnnexBranch(path);
    if (origin.state !== "merged") {
      const why = origin.error ? `could not be fetched: ${origin.error}` : "is not there yet";
      return `${before}. If the dataset was moved, its git-annex branch at origin says where to, and that branch ${why}`;
    }
    let after = await listedPlaceProblem(path, name, listed);
    if (after !== null && (await takeOriginsPlace(path, name, listed))) {
      after = await listedPlaceProblem(path, name, listed);
    }
    if (after !== null) {
      return `${after}. The git-annex branch at origin was fetched and does not change this, so running the command again will not either; write to support@nemar.org`;
    }
  }
  return useRecordedConfiguration(path, name);
}

/** Whether this clone records two places for `name` under one date ({@link placeIsAmbiguous}). */
async function recordIsAmbiguous(path: string, name: string): Promise<boolean> {
  const log = await remoteLogAt(path, "refs/heads/git-annex").catch(() => "");
  return uuidsNamedInRemoteLog(log, name).some((uuid) => placeIsAmbiguous(log, uuid));
}

/**
 * Record `listed` for `name` in this clone when origin's git-annex branch records it there and only this
 * clone's own does not. `git annex enableremote`, run in a clone that had not taken a move yet, writes the
 * old configuration again with today's date, and git-annex goes by the latest line, so a merge does not
 * help; nor does it when both have one date, and then this writes a later line. The uuid has to be the one enabled here; the rest is git-annex's to write. True when it did.
 */
async function takeOriginsPlace(
  path: string,
  name: string,
  listed: { bucket: string; prefix: string; region: string },
): Promise<boolean> {
  const recorded = checkRecordedRemote(
    await remoteLogAt(path, "refs/remotes/origin/git-annex").catch(() => ""),
    name,
    expectedS3Remote(listed, undefined, { marker: false }).fields,
    expectedS3Remote(listed, undefined, { marker: false }).optional,
  );
  if ("problem" in recorded || recorded.uuid === null) return false;
  const log = await remoteLogAt(path, "refs/heads/git-annex").catch(() => "");
  const own = remoteLogFields(log, recorded.uuid);
  const from = own?.get("fileprefix")?.replace(/\/$/, "");
  const to = listed.prefix.replace(/\/$/, "");
  // Only between the dataset's own two places, in either direction: published, or moved to `prepublish/`.
  if (own?.get("name") !== name || from === undefined) return false;
  const ambiguous = from === to && placeIsAmbiguous(log, recorded.uuid);
  if (otherObjectsPrefix(to) !== from && !ambiguous) return false;
  // A public address that spells the old prefix out moves with it, as it did at origin.
  const publicUrl = own.get("publicurl");
  const taken = await runCommand(
    [
      "git",
      "annex",
      "enableremote",
      name,
      `fileprefix=${to}/`,
      ...(publicUrl?.includes(from) ? [`publicurl=${publicUrl.replaceAll(from, to)}`] : []),
    ],
    { cwd: path },
  );
  return taken.exitCode === 0;
}

/**
 * What has to happen before `git annex enableremote` may run in this clone, which writes the
 * configuration the clone records back with today's date: run over a record from before the dataset was
 * published, or moved to `prepublish/` (ADR 0194), it would undo the move for this clone, and for everybody
 * once it is pushed.
 *
 * `listed` is where the server says the objects are, when it was asked. Without it, a clone that records
 * the staged place takes origin's git-annex branch, which is all a person who is not signed in has. A clone
 * that records the public place asks nobody and answers `enable`, as does one with no such remote: a dataset
 * that moved to `prepublish/` is private, and nobody is told of a private one without being signed in.
 *
 * `enabled`: leave it as it is, git-annex knows the remote. `problem`: neither; the sentence says why.
 */
export async function beforeEnablingRemote(
  path: string,
  name: string,
  listed?: { bucket: string; prefix: string; region: string },
): Promise<{ next: "enable" } | { next: "enabled" } | { problem: string }> {
  const log = await remoteLogAt(path, "refs/heads/git-annex").catch(() => "");
  const uuids = uuidsNamedInRemoteLog(log, name);
  const recorded = uuids.length === 1 ? remoteLogFields(log, uuids[0] as string) : null;
  const prefix = recorded?.get("fileprefix")?.replace(/\/$/, "");
  if (!recorded || prefix === undefined) return { next: "enable" };
  if (listed) {
    const known = !placeIsAmbiguous(log, uuids[0] as string);
    if (known && prefix === listed.prefix.replace(/\/$/, "")) return { next: "enable" };
    const problem = await placeProblemAfterFetch(path, name, listed);
    return problem === null ? { next: "enable" } : { problem };
  }
  if (!isStagedObjectsPrefix(prefix)) return { next: "enable" };
  const id = await getDatasetIdFromRemote(path);
  const bucket = recorded.get("bucket");
  if (id && bucket) {
    const problem = await placeProblemAfterFetch(path, name, {
      bucket,
      prefix: objectsWirePrefix(publicStorageRoot(id)),
      region: recorded.get("datacenter") ?? NEMAR_REGION,
    });
    if (problem === null) return { next: "enable" };
  }
  // Not published as far as anybody here can say.
  const enabled = await runCommand(["git", "config", "--get", `remote.${name}.annex-uuid`], {
    cwd: path,
  });
  return { next: enabled.stdout.trim() === uuids[0] ? "enabled" : "enable" };
}

/**
 * Before a push or a transfer: vouch for each special remote git-annex has not verified when it is
 * the remote `expected` names (the rule in this module's comment), and otherwise refuse, naming the
 * remote and the mismatch, with nothing verified. Unless `defaults` is false, `expected` is laid
 * over {@link defaultExpectedRemotes}, so a user's clone of a NEMAR dataset, which autoenables
 * `nemar-s3` and an `on` dataset's `s3-PUBLIC`, can download and push. A no-op when no remote is unverified, which is
 * always the case on a git-annex without the gate. Every remote is checked before any is vouched
 * for, so a refusal verifies none.
 */
export async function verifyExpectedRemotes(
  path: string,
  expected: ExpectedRemotes = {},
  options: { defaults?: boolean; only?: readonly string[] } = {},
): Promise<{ ok: true; verified: string[] } | { ok: false; error: string }> {
  try {
    const unverified = (await unverifiedSpecialRemotes(path)).filter(
      (r) => !options.only || options.only.includes(r.name),
    );
    if (unverified.length === 0) return { ok: true, verified: [] };
    const all =
      options.defaults === false
        ? expected
        : { ...(await defaultExpectedRemotes(path)), ...expected };
    for (const { name, state } of unverified) {
      const problem = await mismatch(path, name, all[name]);
      if (problem) {
        return {
          ok: false,
          error: `git-annex has not verified the special remote ${name} (${state}), and NEMAR did not vouch for it: ${problem}. It was not verified; nothing was pushed. ${wayForward(name)}`,
        };
      }
    }
    for (const { name } of unverified) await vouchFor(path, name);
    return { ok: true, verified: unverified.map((r) => r.name) };
  } catch (err) {
    return {
      ok: false,
      error: `Could not check the special remotes git-annex has not verified (${err instanceof Error ? err.message : String(err)}); nothing was pushed.`,
    };
  }
}

/** What a person can do about a remote NEMAR would not vouch for. NEMAR itself never does either. */
export function wayForward(name: string): string {
  return `If you do not need ${name} here, run \`git remote remove ${name}\`; downloads still work. If you trust it, run \`git annex verifyremote ${name}\`. Then re-run.`;
}

/**
 * What a copy with credentials expects: the dataset's `nemar-s3` ({@link expectedS3Remote} at
 * `nemar/<id>/objects`, or the staged place the server names, {@link stagedPlaceFromServer}) with its
 * bucket marker read using those credentials, for an `nm` or `on` dataset `origin` names; nothing
 * otherwise (the defaults then apply, without the marker).
 */
export async function expectedForCopy(
  path: string,
  credentialsEnv: Record<string, string> | undefined,
): Promise<ExpectedRemotes> {
  if (!credentialsEnv) return {};
  // Nothing to vouch for, so nothing to ask the server before each batch of an upload.
  const unverified = await unverifiedSpecialRemotes(path).catch(() => null);
  if (unverified?.length === 0) return {};
  const id = await getDatasetIdFromRemote(path);
  if (!id) return {};
  const staged = await stagedPlaceFromServer(path, id);
  if (staged) return expectedFromS3Config(staged, credentialsEnv);
  if (!/^(nm|on)\d{6}$/.test(id)) return {};
  return {
    "nemar-s3": expectedS3Remote(
      {
        bucket: NEMAR_BUCKET,
        prefix: objectsWirePrefix(publicStorageRoot(id)),
        region: NEMAR_REGION,
      },
      credentialsEnv,
    ),
  };
}

/**
 * Before a download: vouch for each unverified special remote that is one NEMAR expects of this
 * dataset (the rule of {@link verifyExpectedRemotes}), and leave any other as it is, so the get
 * behaves exactly as it would have without this call for every remote NEMAR cannot vouch for. It
 * never refuses and never throws: a download is never stopped here (#2675). Returns the remotes
 * vouched for and, by name, why each other one was not.
 */
export async function vouchForExpectedRemotes(
  path: string,
  expected: ExpectedRemotes = {},
): Promise<{ verified: string[]; skipped: Record<string, string> }> {
  const verified: string[] = [];
  const skipped: Record<string, string> = {};
  try {
    const unverified = await unverifiedSpecialRemotes(path);
    if (unverified.length === 0) return { verified, skipped };
    const all = { ...(await defaultExpectedRemotes(path)), ...expected };
    for (const { name } of unverified) {
      try {
        const problem = await mismatch(path, name, all[name]);
        if (problem) {
          skipped[name] = problem;
          continue;
        }
        await vouchFor(path, name);
        verified.push(name);
      } catch (err) {
        skipped[name] = err instanceof Error ? err.message : String(err);
      }
    }
  } catch (err) {
    skipped["*"] = err instanceof Error ? err.message : String(err);
  }
  return { verified, skipped };
}

/**
 * Disable a special remote in this clone (its git config only; the git-annex branch keeps its
 * record), for one a caller enabled to read from and no longer needs. git-annex's own advice for
 * an unverified remote one will not vouch for: while it is enabled, every push is refused.
 */
export async function disableSpecialRemote(path: string, name: string): Promise<void> {
  const configured = await runCommand(["git", "config", "--get", `remote.${name}.annex-uuid`], {
    cwd: path,
  });
  if (configured.exitCode !== 0 || configured.stdout.trim() === "") return;
  const removed = await runCommand(["git", "remote", "remove", name], { cwd: path });
  if (removed.exitCode !== 0) {
    throw new Error(`Could not disable the special remote ${name}: ${removed.stderr.trim()}`);
  }
}
