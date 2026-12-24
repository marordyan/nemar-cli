/**
 * The heartbeat registry: every scheduled job NEMAR runs, one entry each (the ADR "Every scheduled job
 * reports to one heartbeat ledger"). Code, not data: a job is added in a reviewed change, and
 * `test/heartbeat-registry.unit.test.ts` refuses a Worker trigger in `backend/wrangler-sccn.toml` or a
 * scheduled workflow in `.github/workflows/` that has no entry here.
 *
 * THREE SOURCES.
 *  - `worker`: a sub-job of the Worker's `scheduled()` (`tick` says which trigger runs it), reported by
 *    `beat` in `services/heartbeat.ts`; and the triggers themselves, with the cron expressions
 *    that fire them, reported at each tick's start.
 *  - `github`: a scheduled workflow (`repo`, `workflow`, `cron`), whose runs the daily check pulls.
 *  - `host`: a crontab line on one of our hosts (`pushSource`, `cron`), which pushes its own outcome.
 *    `wired: false` until the owner has wrapped the line: such an entry is listed and raises nothing.
 *
 * IDS. A Worker job's id is its log tag in `scheduled()` without the brackets (`[pr-review-sweep]` gives
 * `pr-review-sweep`), or its function's name in kebab-case where the call site has no tag
 * (`scheduledCleanup` gives `scheduled-cleanup`); two jobs that share a tag carry a suffix
 * (`compute-tenant-live` and `compute-tenant-week`). Ids are `[a-z0-9-]`, at most 64 characters, unique.
 *
 * LATE AND GRACE. A job is late when the evaluation time minus `last_ok_at ?? first_seen_at` exceeds
 * `everyMinutes + graceMinutes`. The admin list and weekly report evaluate a GitHub row at its pull
 * time while the pull is within heartbeat-check's cadence plus grace. After that they use read time.
 * The daily check and all evaluations of Worker and host entries use the current time.
 * Grace is 90 minutes for a 30-minute job, 6 hours for a daily one, a day for a weekly one and two days
 * for a monthly one; a GitHub workflow or a host line gets the larger of 2 hours and a quarter of its
 * cadence. A monthly cadence is counted as 31 days, the longest month.
 *
 * ENVIRONMENTS. `all` for a job that also runs on the dev Worker's trigger (the daily jobs outside the
 * production-only block, and the daily trigger itself), `production` for everything else.
 */

export type HeartbeatSource = "worker" | "github" | "host";
export type WorkerTick =
  | "30m"
  | "daily"
  | "mesh"
  | "import-release"
  | "runner-feed"
  | "availability-report";

/** What every entry carries. */
interface EntryBase {
  /** The ledger's `job_id`. */
  readonly id: string;
  /** How often the job is expected to run, in minutes. */
  readonly everyMinutes: number;
  /** How long past `everyMinutes` a missing run is tolerated, in minutes. */
  readonly graceMinutes: number;
  readonly environments: "production" | "all";
  /** False for a push source the owner has not installed yet. */
  readonly wired: boolean;
}

/** A sub-job of the Worker's `scheduled()`, reported by `beat`. */
export interface WorkerJobEntry extends EntryBase {
  readonly source: "worker";
  /** The trigger that runs it. */
  readonly tick: WorkerTick;
  readonly crons?: never;
  readonly repo?: never;
  readonly workflow?: never;
  readonly cron?: never;
  readonly pushSource?: never;
}

/** One of the Worker's triggers, reported at each tick's start. */
export interface WorkerTriggerEntry extends EntryBase {
  readonly source: "worker";
  /** Every cron expression that fires it (production's and `[env.dev]`'s). */
  readonly crons: readonly string[];
  readonly tick?: never;
  readonly repo?: never;
  readonly workflow?: never;
  readonly cron?: never;
  readonly pushSource?: never;
}

/** A GitHub scheduled workflow, pulled by the daily check. */
export interface GithubWorkflowEntry extends EntryBase {
  readonly source: "github";
  /** `owner/name`. */
  readonly repo: string;
  /** The file name under `.github/workflows/`. */
  readonly workflow: string;
  /** Uses authenticated Actions reads and hides run links and workflow paths from the public issue. */
  readonly private?: true;
  /** Its cron expression, exactly as the file spells it. */
  readonly cron: string;
  readonly tick?: never;
  readonly crons?: never;
  readonly pushSource?: never;
}

/** A crontab line on one of our hosts, which pushes its own outcome. */
export interface HostLineEntry extends EntryBase {
  readonly source: "host";
  /** The push source its token is minted for. */
  readonly pushSource: string;
  /** Its cron expression, as its crontab line spells it. */
  readonly cron: string;
  readonly tick?: never;
  readonly crons?: never;
  readonly repo?: never;
  readonly workflow?: never;
}

export type HeartbeatEntry =
  | WorkerJobEntry
  | WorkerTriggerEntry
  | GithubWorkflowEntry
  | HostLineEntry;

const HALF_HOUR = 30;
const HOUR = 60;
const DAY = 1_440;
const WEEK = 10_080;
/** A monthly cadence, counted as the longest month. */
const MONTH = 31 * DAY;

/** A Worker job's grace for its cadence. */
function workerGrace(everyMinutes: number): number {
  if (everyMinutes <= HALF_HOUR) return 90;
  if (everyMinutes <= DAY) return 360;
  if (everyMinutes <= WEEK) return DAY;
  return 2 * DAY;
}

/** A GitHub workflow's or host line's grace: the larger of 2 hours and a quarter of its cadence. */
function pulledGrace(everyMinutes: number): number {
  return Math.max(120, Math.ceil(everyMinutes / 4));
}

function worker(
  id: string,
  tick: WorkerTick,
  environments: "production" | "all" = "production",
  everyMinutes: number = tick === "30m" ? HALF_HOUR : DAY,
): WorkerJobEntry {
  return {
    id,
    source: "worker",
    tick,
    everyMinutes,
    graceMinutes: workerGrace(everyMinutes),
    environments,
    wired: true,
  };
}

function github(
  id: string,
  repo: string,
  workflow: string,
  cron: string,
  everyMinutes: number,
  wired = true,
): GithubWorkflowEntry {
  return {
    id,
    source: "github",
    repo,
    workflow,
    cron,
    everyMinutes,
    graceMinutes: pulledGrace(everyMinutes),
    environments: "production",
    wired,
  };
}

function host(id: string, pushSource: string, cron: string, everyMinutes: number): HostLineEntry {
  return {
    id,
    source: "host",
    pushSource,
    cron,
    everyMinutes,
    graceMinutes: pulledGrace(everyMinutes),
    environments: "production",
    wired: false,
  };
}

const ENTRIES: HeartbeatEntry[] = [
  // The Worker's triggers, written at the start of every tick.
  {
    id: "tick-30m",
    source: "worker",
    crons: ["*/30 * * * *"],
    everyMinutes: HALF_HOUR,
    graceMinutes: workerGrace(HALF_HOUR),
    environments: "production",
    wired: true,
  },
  {
    id: "tick-daily",
    source: "worker",
    // Production's `[triggers]`, then `[env.dev.triggers]`.
    crons: ["0 3 * * *", "0 4 * * *"],
    everyMinutes: DAY,
    graceMinutes: workerGrace(DAY),
    environments: "all",
    wired: true,
  },
  {
    id: "tick-mesh",
    source: "worker",
    // The MeSH mirror's own trigger, production's only.
    crons: ["20 5 * * *"],
    everyMinutes: DAY,
    graceMinutes: workerGrace(DAY),
    environments: "production",
    wired: true,
  },
  {
    id: "tick-import-release",
    source: "worker",
    crons: ["15,45 * * * *"],
    everyMinutes: HALF_HOUR,
    graceMinutes: workerGrace(HALF_HOUR),
    environments: "production",
    wired: true,
  },

  {
    id: "tick-runner-feed",
    source: "worker",
    crons: ["10,40 * * * *"],
    everyMinutes: HALF_HOUR,
    graceMinutes: workerGrace(HALF_HOUR),
    environments: "production",
    wired: true,
  },

  {
    id: "tick-availability-report",
    source: "worker",
    // The availability report sweep's own trigger (#3300), production's only.
    crons: ["50 3 * * *"],
    everyMinutes: DAY,
    graceMinutes: workerGrace(DAY),
    environments: "production",
    wired: true,
  },

  // `scheduled()`, the MeSH mirror's trigger.
  worker("mesh-sync", "mesh"),

  // `scheduled()`, the availability report sweep's trigger.
  worker("availability-report-sweep", "availability-report"),

  // `scheduled()`, the held-import release trigger, in call order.
  worker("import-release-sweep", "import-release", "production", HALF_HOUR),
  worker("publication-pending-sweep", "import-release", "production", HALF_HOUR),

  // `scheduled()`, the 30-minute trigger, in call order.
  worker("auto-import", "30m"),
  worker("identifier-screen-sweep", "30m"),
  worker("pr-review-sweep", "30m"),
  worker("publication-review-sweep", "30m"),
  worker("auto-deny-resume", "30m"),
  worker("identifier-sweep", "30m"),
  // Called on every tick; it claims and delivers once a week.
  worker("identifier-sweep-weekly", "30m"),
  worker("repull-advance", "30m"),
  worker("compute-advance", "30m"),
  worker("compute-cancel", "30m"),
  worker("compute-uploads", "30m"),
  worker("compute-runner-queue", "30m"),
  worker("compute-runner-feed", "runner-feed", "production", HALF_HOUR),
  // `[compute-derivatives]` tags the tick here and the daily sweep below.
  worker("compute-derivatives-tick", "30m"),
  worker("access-report", "30m"),
  worker("compute-reaper", "30m"),
  // `[compute-tenant]` tags the live sweep here and the week sweep below.
  worker("compute-tenant-live", "30m"),
  worker("oidc-logout", "30m"),
  worker("zarr-stale-conversion-sweep", "30m"),
  worker("heartbeat-check", "30m", "production", DAY),

  // `scheduled()`, the daily trigger, in call order.
  worker("scheduled-cleanup", "daily", "all"),
  worker("drain-embedding-dirty", "daily", "all"),
  worker("archive-retry-sweep", "daily"),
  worker("manifest-sweep", "daily"),
  worker("reconcile-reserved-version-dois", "daily"),
  worker("auto-deny-digest", "daily"),
  worker("repull-dispatch", "daily"),
  worker("repull-scheduler", "daily"),
  worker("pr-check-sweep", "daily"),
  worker("pr-merge-tag-sweep", "daily"),
  worker("compute-pipeline-dispatch", "daily"),
  worker("compute-tenant-week", "daily"),
  worker("compute-retention", "daily"),
  worker("compute-derivatives-sweep", "daily"),
  worker("import-retry", "daily"),
  worker("import-issue-sweep", "daily"),
  worker("import-coverage", "daily"),
  // Called on Mondays only (`shouldRunWeeklySummary`).
  worker("import-weekly", "daily", "production", WEEK),
  worker("recording-stats-sweep", "daily"),
  worker("signal-defaults-sweep", "daily"),
  worker("anonymity-sweep", "daily"),
  // `[neurobagel]` tags both the reconcile and the verification sweep.
  worker("neurobagel-reconcile", "daily"),
  worker("neurobagel-verification", "daily"),
  worker("collaborator-reconcile", "daily"),
  // `[github-removals-owed]`: the GitHub removals still owed after a grant ended (#2196).
  worker("github-removals-owed", "daily"),
  // `[promotion]`: the look for a file that arrived after its dataset's promotion had listed it (#3322).
  worker("promotion-late-check", "daily"),
  // `[staged-cleanup]`: the delete of staged copies 14 days after their promotion (#3323).
  worker("staged-copy-cleanup", "daily"),
  // `[storage-migration]`: the look at what datasets left at their public root when they moved (#3323).
  worker("moved-datasets-look", "daily"),
  worker("citation-sync", "daily", "all"),
  worker("data-papers-sync", "daily", "all"),
  worker("ticket-retention", "daily", "all"),
  worker("zarr-catalog", "daily", "all"),
  worker("zarr-fidelity-sweep", "daily", "all"),

  // Scheduled workflows in this repository.
  github("nightly-tests", "nemarOrg/nemar-cli", "nightly-tests.yml", "0 10 * * *", DAY),
  github("credential-probe", "nemarOrg/nemar-cli", "credential-probe.yml", "0 13 * * *", DAY),
  github("scheduled-watch", "nemarOrg/nemar-cli", "scheduled-watch.yml", "0 15 * * *", DAY),
  github(
    "admit-pipeline-release",
    "nemarOrg/nemar-cli",
    "admit-pipeline-release.yml",
    "17 6 * * *",
    DAY,
  ),
  github("check-summary-drift", "nemarOrg/nemar-cli", "check-summary-drift.yml", "0 9 * * 1", WEEK),
  github("bump-validator", "nemarOrg/nemar-cli", "bump-validator.yml", "0 6 1 * *", MONTH),

  // Scheduled workflows in other repositories, entered by hand (a unit test cannot read them; the daily
  // check's read of each repository's scheduled runs finds one that has no entry).
  github(
    "citations-nightly-pipeline",
    "nemarOrg/nemar-citations",
    "nightly-pipeline.yml",
    "0 11 * * *",
    DAY,
  ),
  github(
    "observability-health-monitor",
    "nemarOrg/nemar-observability",
    "health-monitor.yml",
    "*/15 * * * *",
    15,
  ),
  github(
    "observability-manifest-monitor",
    "nemarOrg/nemar-observability",
    "manifest-monitor.yml",
    "23 11 * * *",
    DAY,
  ),
  github("rfcs-rfc-clock", "nemarOrg/rfcs", "rfc-clock.yml", "0 14 * * *", DAY),
  {
    ...github("db-backup", "nemarOrg/nemar-db-backup", "backup.yml", "40 4 * * *", DAY),
    private: true,
  } satisfies GithubWorkflowEntry,

  // Host crontab lines, not wired until the owner wraps them. Hallu's Zarr conversion cron.
  host("hallu-zarr", "host:hallu", "30 * * * *", HOUR),
  // `scripts/hallu-sync.sh`, at the cron its header gives; the installed crontab line is unverified.
  host("hallu-sync", "host:hallu", "0 * * * *", HOUR),
];

/** Every entry, frozen. */
export const HEARTBEAT_REGISTRY: readonly HeartbeatEntry[] = Object.freeze(
  ENTRIES.map((entry) =>
    Object.freeze(entry.crons ? { ...entry, crons: Object.freeze([...entry.crons]) } : entry),
  ),
);

/** The trigger entry a cron expression fires, or null for a trigger the registry does not know. */
export function triggerEntryFor(cron: string): WorkerTriggerEntry | null {
  return (
    HEARTBEAT_REGISTRY.filter((e): e is WorkerTriggerEntry => e.crons !== undefined).find((e) =>
      e.crons.includes(cron),
    ) ?? null
  );
}

/** The ids of the Worker sub-jobs on one trigger, in call order. */
export function workerJobIds(tick: WorkerTick): string[] {
  return HEARTBEAT_REGISTRY.filter((entry) => entry.tick === tick).map((entry) => entry.id);
}

/**
 * PUSH SOURCES. Who may write to the ledger through `POST /webhooks/heartbeat`
 * (`routes/callbacks/heartbeat.ts`), each with a token of its own: HMAC-SHA256 of the Worker secret
 * `HEARTBEAT_PUSH_SECRET` over the source's name, minted by `scripts/ops/mint-heartbeat-token.ts`.
 * A name is `<kind>:<name>`, and its kind (`host` or `ci`) is the `credential_states.source` of the
 * rows it reports. A token speaks only for its own source: the host lines whose `pushSource` it is,
 * and the credential labels listed for it below. A source with no line and no label yet (nemaring,
 * until the owner lists its crontab) can be minted for and reports nothing.
 */
export const HOST_PUSH_SOURCES = ["host:hallu", "host:nemaring"] as const;

/** A source that reports credential states, and the labels it may report (names, never values). */
export interface CredentialSourceEntry {
  readonly source: `ci:${string}` | `host:${string}`;
  readonly labels: readonly string[];
}

/** The credential sources. A label is the `credential_states` key, so it belongs to one source only. */
export const CREDENTIAL_SOURCES: readonly CredentialSourceEntry[] = Object.freeze([
  Object.freeze({
    // This repository's workflows: the secrets its credential probe checks.
    source: "ci:nemar-cli" as const,
    labels: Object.freeze(["GH_TOKEN", "AUTO_TAG_PAT", "DOCS_READ_TOKEN"]),
  }),
]);

/** Every source a push token may be minted for. */
export const PUSH_SOURCES: readonly string[] = Object.freeze([
  ...new Set<string>([...HOST_PUSH_SOURCES, ...CREDENTIAL_SOURCES.map((entry) => entry.source)]),
]);

/** The host line `id` names when `source` may report it, or null (no such line, or another source's). */
export function pushedLineFor(source: string, id: string): HostLineEntry | null {
  const entry = HEARTBEAT_REGISTRY.find((e) => e.id === id);
  return entry?.source === "host" && entry.pushSource === source ? entry : null;
}

/** The credential labels `source` may report; empty for a source that reports none. */
export function credentialLabelsFor(source: string): readonly string[] {
  return CREDENTIAL_SOURCES.find((entry) => entry.source === source)?.labels ?? [];
}
