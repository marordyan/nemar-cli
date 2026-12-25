/**
 * The heartbeat registry's class guard (the ADR "Every scheduled job reports to one heartbeat ledger"):
 * a new Worker trigger or a new scheduled workflow in this repository is not merged without a registry
 * entry, and an entry cannot outlive the trigger or workflow it names.
 *
 * Read from the real files: `backend/wrangler-sccn.toml` (Bun's TOML parser, every environment's
 * `triggers`) and every `.github/workflows/*.yml` (the repository's `yaml` dependency, `on.schedule`).
 * Workflows in other repositories cannot be read here; the daily check's read of each repository's
 * scheduled runs covers them at run time.
 *
 * MUTATIONS (each fails a case below): change a registered workflow's `cron`; drop a trigger's cron from
 * `tick-daily`; add a scheduled workflow without an entry (a temporary file in `.github/workflows/`);
 * register a 46th Worker job; give a daily job a grace other than 360.
 *
 * CI TIER: unit-pure. Offline: it reads files from disk and runs nothing.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { DEV_CRON_ALLOWLIST } from "../backend/src/services/cron-safety";
import {
  HEARTBEAT_REGISTRY,
  type HeartbeatEntry,
  triggerEntryFor,
  workerJobIds,
} from "../backend/src/services/heartbeat-registry";

const ROOT = new URL("..", import.meta.url).pathname;
const WORKFLOWS = join(ROOT, ".github/workflows");
const THIS_REPO = "nemarOrg/nemar-cli";

/** Each `triggers` table of the Worker's configuration, by its dotted path, with its `crons` list. */
function triggerTables(): Record<string, string[]> {
  const config = Bun.TOML.parse(readFileSync(join(ROOT, "backend/wrangler-sccn.toml"), "utf8"));
  const found: Record<string, string[]> = {};
  const walk = (node: unknown, path: string[]) => {
    if (typeof node !== "object" || node === null || Array.isArray(node)) return;
    const table = node as Record<string, unknown>;
    if (path.at(-1) === "triggers") {
      const crons = table.crons;
      if (!Array.isArray(crons)) throw new Error("a triggers table without a crons list");
      found[path.join(".")] = crons.map(String);
    }
    for (const [k, v] of Object.entries(table)) walk(v, [...path, k]);
  };
  walk(config, []);
  return found;
}

/** Every cron of every `triggers` table, every environment's. */
function wranglerCrons(): string[] {
  return Object.values(triggerTables()).flat();
}

/**
 * The cadence, in minutes, of the cron shapes the registry uses; anything else throws, so a new shape
 * has to be taught here rather than pass unchecked.
 */
function cadenceOf(cron: string): number {
  const fields = cron.split(" ");
  if (fields.length !== 5) throw new Error(`not a five-field cron: ${cron}`);
  const [minute, hour, day, month, weekday] = fields as [string, string, string, string, string];
  const num = (f: string) => /^\d+$/.test(f);
  const every = (f: string) => /^\*\/(\d+)$/.exec(f)?.[1];
  if (month !== "*") throw new Error(`a cron with a month field: ${cron}`);
  const stepMinutes = every(minute);
  if (stepMinutes && hour === "*" && day === "*" && weekday === "*") return Number(stepMinutes);
  if ((minute === "15,45" || minute === "10,40") && hour === "*" && day === "*" && weekday === "*")
    return 30;
  if (num(minute) && hour === "*" && day === "*" && weekday === "*") return 60;
  const stepHours = every(hour);
  if (num(minute) && stepHours && day === "*" && weekday === "*") return Number(stepHours) * 60;
  if (num(minute) && num(hour) && day === "*" && weekday === "*") return 1_440;
  if (num(minute) && num(hour) && day === "*" && num(weekday)) return 10_080;
  if (num(minute) && num(hour) && num(day) && weekday === "*") return 31 * 1_440;
  throw new Error(`a cron shape cadenceOf does not know: ${cron}`);
}

/** Half-hour-trigger jobs called less often than every tick, and their cadence. */
const SPARSER_30M_JOBS: Readonly<Record<string, number>> = { "heartbeat-check": 1_440 };

/** Daily-trigger jobs called less often than every tick, and their cadence. */
const SPARSER_DAILY_JOBS: Readonly<Record<string, number>> = { "import-weekly": 10_080 };

/** Each scheduled workflow file of this repository with its cron expressions. */
function scheduledWorkflows(): { file: string; crons: string[] }[] {
  return readdirSync(WORKFLOWS)
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .sort()
    .flatMap((file) => {
      const doc = parse(readFileSync(join(WORKFLOWS, file), "utf8")) as {
        on?: { schedule?: { cron?: unknown }[] } | string | string[];
      } | null;
      const on = doc?.on;
      if (typeof on !== "object" || on === null || Array.isArray(on) || !on.schedule) return [];
      return [{ file, crons: on.schedule.map((s) => String(s.cron)) }];
    });
}

const byId = (id: string): HeartbeatEntry | undefined =>
  HEARTBEAT_REGISTRY.find((entry) => entry.id === id);

describe("the registry's entries", () => {
  test("ids are unique, `[a-z0-9-]` and at most 64 characters (the ledger's CHECK)", () => {
    const ids = HEARTBEAT_REGISTRY.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9-]{1,64}$/);
  });

  test("the registry and every entry in it are frozen", () => {
    expect(Object.isFrozen(HEARTBEAT_REGISTRY)).toBe(true);
    for (const entry of HEARTBEAT_REGISTRY) {
      expect(Object.isFrozen(entry)).toBe(true);
      if (entry.crons) expect(Object.isFrozen(entry.crons)).toBe(true);
    }
  });

  test("Worker jobs are registered for each trigger, including the runner feed", () => {
    expect(workerJobIds("30m")).toHaveLength(19);
    // pr-merge-tag-sweep joined the daily trigger; availability-report-sweep left it for its own;
    // promotion-late-check, staged-copy-cleanup and moved-datasets-look joined it.
    expect(workerJobIds("daily")).toHaveLength(30 + 1 - 1 + 1 + 1 + 1);
    expect(workerJobIds("mesh")).toEqual(["mesh-sync"]);
    expect(workerJobIds("import-release")).toEqual([
      "import-release-sweep",
      "publication-pending-sweep",
    ]);
    expect(workerJobIds("runner-feed")).toEqual(["compute-runner-feed"]);
    expect(workerJobIds("availability-report")).toEqual(["availability-report-sweep"]);
    const workers = HEARTBEAT_REGISTRY.filter((e) => e.source === "worker");
    // The existing jobs and triggers, plus compute-runner-feed, tick-runner-feed, pr-merge-tag-sweep
    // tick-availability-report, promotion-late-check, staged-copy-cleanup and moved-datasets-look.
    expect(workers).toHaveLength(56 + 2 + 1 + 1 + 1 + 1 + 1);
    expect(workers.filter((e) => e.crons).map((e) => e.id)).toEqual([
      "tick-30m",
      "tick-daily",
      "tick-mesh",
      "tick-import-release",
      "tick-runner-feed",
      "tick-availability-report",
    ]);
  });

  test("the merge tag sweep is a production-only daily job", () => {
    expect(workerJobIds("daily")).toContain("pr-merge-tag-sweep");
    expect(DEV_CRON_ALLOWLIST).not.toContain("sweepUntaggedMerges");
  });

  test("each source carries its own fields and no other source's", () => {
    for (const e of HEARTBEAT_REGISTRY) {
      const fields = {
        tick: e.tick !== undefined,
        crons: e.crons !== undefined,
        repo: e.repo !== undefined,
        workflow: e.workflow !== undefined,
        cron: e.cron !== undefined,
        pushSource: e.pushSource !== undefined,
      };
      if (e.source === "worker") {
        expect({ id: e.id, ...fields, xor: fields.tick !== fields.crons }).toEqual({
          id: e.id,
          ...fields,
          repo: false,
          workflow: false,
          cron: false,
          pushSource: false,
          xor: true,
        });
        expect(e.wired).toBe(true);
      } else if (e.source === "github") {
        expect({ id: e.id, ...fields }).toEqual({
          id: e.id,
          tick: false,
          crons: false,
          repo: true,
          workflow: true,
          cron: true,
          pushSource: false,
        });
        expect(e.repo).toMatch(/^nemarOrg\/[A-Za-z0-9._-]+$/);
      } else {
        expect({ id: e.id, ...fields }).toEqual({
          id: e.id,
          tick: false,
          crons: false,
          repo: false,
          workflow: false,
          cron: true,
          pushSource: true,
        });
      }
    }
  });

  test("grace: 90 min for 30-minute jobs, 6 h daily, a day weekly; pulled and pushed sources max(2 h, a quarter)", () => {
    for (const e of HEARTBEAT_REGISTRY) {
      if (e.source === "worker") {
        const expected = { 30: 90, 1440: 360, 10080: 1_440 }[e.everyMinutes as 30 | 1_440 | 10_080];
        expect({ id: e.id, grace: e.graceMinutes }).toEqual({ id: e.id, grace: expected });
      } else {
        expect({ id: e.id, grace: e.graceMinutes }).toEqual({
          id: e.id,
          grace: Math.max(120, Math.ceil(e.everyMinutes / 4)),
        });
      }
    }
    expect(byId("import-weekly")).toMatchObject({ everyMinutes: 10_080, graceMinutes: 1_440 });
  });

  test("`all` environments: exactly the daily jobs outside the production block and the daily trigger", () => {
    expect(
      HEARTBEAT_REGISTRY.filter((e) => e.environments === "all")
        .map((e) => e.id)
        .sort(),
    ).toEqual(
      [
        "citation-sync",
        "data-papers-sync",
        "drain-embedding-dirty",
        "scheduled-cleanup",
        "ticket-retention",
        "tick-daily",
        "zarr-catalog",
        "zarr-fidelity-sweep",
      ].sort(),
    );
  });

  test("only the host crontab lines are unwired", () => {
    expect(
      HEARTBEAT_REGISTRY.filter((e) => !e.wired)
        .map((e) => e.id)
        .sort(),
    ).toEqual(["hallu-sync", "hallu-zarr"]);
  });
});

describe("cadence follows the cron", () => {
  test("every entry with a cron is due as often as that cron fires; every trigger's crons agree with it", () => {
    const checked: string[] = [];
    for (const e of HEARTBEAT_REGISTRY) {
      for (const cron of e.cron !== undefined ? [e.cron] : (e.crons ?? [])) {
        expect({ id: e.id, cron, every: e.everyMinutes }).toEqual({
          id: e.id,
          cron,
          every: cadenceOf(cron),
        });
        checked.push(e.id);
      }
    }
    // Four existing triggers, eleven workflows and two host lines, plus tick-runner-feed and
    // tick-availability-report.
    expect(new Set(checked).size).toBe(17 + 1 + 1);
  });

  test("a Worker job follows its trigger's cadence, unless named sparser", () => {
    for (const e of HEARTBEAT_REGISTRY) {
      if (e.source !== "worker" || e.tick === undefined) continue;
      const trigger = byId(`tick-${e.tick}`);
      expect(trigger?.crons).toBeDefined();
      const expected = SPARSER_30M_JOBS[e.id] ?? SPARSER_DAILY_JOBS[e.id] ?? trigger?.everyMinutes;
      expect({ id: e.id, every: e.everyMinutes }).toEqual({ id: e.id, every: expected });
    }
    for (const id of Object.keys(SPARSER_30M_JOBS)) expect(byId(id)?.tick).toBe("30m");
    for (const id of Object.keys(SPARSER_DAILY_JOBS)) expect(byId(id)?.tick).toBe("daily");
  });

  test("cadenceOf reads each shape it knows and refuses the rest", () => {
    expect(
      [
        "*/15 * * * *",
        "15,45 * * * *",
        "30 * * * *",
        "0 */6 * * *",
        "0 3 * * *",
        "0 9 * * 1",
        "0 6 1 * *",
      ].map(cadenceOf),
    ).toEqual([15, 30, 60, 360, 1_440, 10_080, 44_640]);
    expect(() => cadenceOf("0 3 * 1 *")).toThrow();
    expect(() => cadenceOf("0 3,15 * * *")).toThrow();
  });
});

describe("the class guard: every trigger and scheduled workflow has an entry", () => {
  test("the Worker's trigger tables hold exactly production's six crons and the dev environment's one", () => {
    const tables = Object.fromEntries(
      Object.entries(triggerTables()).map(([path, crons]) => [path, [...crons].sort()]),
    );
    expect(tables).toEqual({
      triggers: [
        "*/30 * * * *",
        "0 3 * * *",
        "10,40 * * * *",
        "15,45 * * * *",
        "20 5 * * *",
        "50 3 * * *",
      ],
      "env.dev.triggers": ["0 4 * * *"],
    });
  });

  test("every cron in backend/wrangler-sccn.toml (every environment) fires a trigger entry, and every trigger entry's cron is there", () => {
    const crons = wranglerCrons();
    // Four existing production triggers and one dev trigger, plus the production runner-feed and
    // availability report triggers.
    expect(crons).toHaveLength(5 + 1 + 1);
    for (const cron of crons)
      expect({ cron, entry: triggerEntryFor(cron)?.id ?? null }).not.toEqual({
        cron,
        entry: null,
      });
    const registered = HEARTBEAT_REGISTRY.flatMap((e) => e.crons ?? []);
    expect([...registered].sort()).toEqual([...new Set(crons)].sort());
  });

  test("every .github/workflows file with on.schedule has an entry with this repository, its file and each cron", () => {
    const workflows = scheduledWorkflows();
    expect(workflows.length).toBeGreaterThanOrEqual(4);
    const mine = HEARTBEAT_REGISTRY.filter((e) => e.source === "github" && e.repo === THIS_REPO);
    for (const { file, crons } of workflows) {
      for (const cron of crons) {
        const entry = mine.find((e) => e.workflow === file && e.cron === cron);
        expect({ file, cron, registered: entry !== undefined }).toEqual({
          file,
          cron,
          registered: true,
        });
      }
    }
  });

  test("every entry for this repository names a workflow file that runs on exactly that cron", () => {
    const workflows = scheduledWorkflows();
    for (const e of HEARTBEAT_REGISTRY.filter(
      (x) => x.source === "github" && x.repo === THIS_REPO,
    )) {
      const file = workflows.find((w) => w.file === e.workflow);
      expect({ id: e.id, crons: file?.crons ?? null }).toEqual({
        id: e.id,
        crons: expect.arrayContaining([e.cron]),
      });
    }
  });
});
