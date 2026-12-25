/**
 * `nemar admin users collaborations USERNAME` (#2196): one account's collaborator grants as GitHub
 * shows them, through `POST /admin/collaborators/reconcile`.
 *
 * What is under test is what the command SENDS, what it tells the person to run next, and how it
 * EXITS: a dry run must reach the server with `apply` false whatever else is given, `--reinvite`
 * alone must never be sent as an apply (a renewal makes GitHub mail a person), a bad `--limit` or
 * `--after` is refused before any request, the printed next command walks the whole pass by its
 * cursor, and the exit code is 0 only for the last batch of a clean pass.
 *
 * Driven through the real entry point against a recording Bun.serve stand-in. The stand-in pages
 * its own fixture list by the route's rule (dataset id order, `limit` after `after`; `remaining`
 * and `next_after` from where the batch ended), and every answer is parsed with the contract's own
 * schema (shared/contract/collaborators.ts) before it is served.
 *
 * CI TIER: unit-pure. Hermetic: the CLI is spawned with an environment built from nothing.
 */

import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "bun";
import { nextTestDatasetId } from "../backend/test/helpers/fixture-ids";
import {
  COLLABORATOR_RECONCILE_DEFAULT_LIMIT,
  COLLABORATOR_RECONCILE_OUTCOMES,
  COLLABORATOR_RECONCILE_SETTLED_OUTCOMES,
  COLLABORATOR_RECONCILE_UNSETTLED_OUTCOMES,
  type CollaboratorGithubState,
  type CollaboratorReconcileGrant,
  type CollaboratorReconcileResponse,
  collaboratorReconcilePage,
  collaboratorReconcileResponseSchema,
} from "../shared/contract/collaborators";
import { type RecordedRequest, startIsolatedCli, stripAnsi } from "./helpers/isolated-cli";

setDefaultTimeout(60_000);

/** A NEMAR username of no real person. */
const USERNAME = "collab-tester";
const ROUTE = "/admin/collaborators/reconcile";

/** The stand-in's datasets, in dataset id order, each with the state GitHub shows for the grant. */
let fixture: Array<{ id: string; state: CollaboratorGithubState }>;
/** The outcome the stand-in gives one grant; by default what the route gives a plain read. */
let outcomeOf: (state: CollaboratorGithubState, body: Record<string, unknown>) => string;
/** Replaces the whole answer when set: a refusal, or a call that stopped. */
let override: (() => Response) | null;

function datasets(n: number): Array<{ id: string; state: CollaboratorGithubState }> {
  const states: CollaboratorGithubState[] = ["accepted", "expired", "absent", "pending"];
  return Array.from({ length: n }, (_, i) => ({
    id: nextTestDatasetId(),
    state: states[i % states.length] ?? "absent",
  })).sort((a, b) => (a.id < b.id ? -1 : 1));
}

function defaultOutcome(state: CollaboratorGithubState, body: Record<string, unknown>): string {
  const dead = state === "expired" || state === "absent";
  if (body.reinvite === true && dead) return body.apply === true ? "resent" : "would_renew";
  return body.apply === true ? "stamped" : "read";
}

/** The route's paging rule (the contract's own function), applied to the fixture. */
function page(body: Record<string, unknown>): CollaboratorReconcileResponse {
  const after = typeof body.after === "string" ? body.after : undefined;
  const limit = typeof body.limit === "number" ? body.limit : COLLABORATOR_RECONCILE_DEFAULT_LIMIT;
  const ids = fixture.map((d) => d.id);
  // This stand-in finishes every dataset of its batch, as a call that is not stopped does.
  const { batch: batchIds } = collaboratorReconcilePage(ids, after, limit);
  const { remaining, next_after } = collaboratorReconcilePage(ids, after, limit, new Set(batchIds));
  const batch = batchIds.map((id) => fixture.find((d) => d.id === id) as (typeof fixture)[number]);
  const grants: CollaboratorReconcileGrant[] = batch.map((d) => ({
    dataset_id: d.id,
    username: USERNAME,
    github_state: d.state,
    outcome: outcomeOf(d.state, body) as CollaboratorReconcileGrant["outcome"],
  }));
  const states = { accepted: 0, pending: 0, expired: 0, absent: 0 };
  for (const d of batch) states[d.state]++;
  return collaboratorReconcileResponseSchema.parse({
    apply: body.apply === true,
    reinvite: body.reinvite === true,
    grants,
    states,
    renewed: grants.filter((g) => g.outcome === "resent" || g.outcome === "sent").length,
    renewals_attempted: grants.filter(
      (g) => !["read", "stamped", "would_renew"].includes(g.outcome),
    ).length,
    would_renew: grants.filter((g) => g.outcome === "would_renew").length,
    remaining,
    next_after,
    stopped: null,
    unavailable: grants.filter((g) => g.outcome === "github_unavailable").map((g) => g.dataset_id),
    accepted_without_push: { count: 0, dataset_ids: [] },
    stray_invitations: 0,
  });
}

const cli = startIsolatedCli((req: RecordedRequest) => {
  if (req.method === "POST" && req.path === ROUTE) {
    return override ? override() : Response.json(page(req.body ?? {}));
  }
  return Response.json({ error: "not stood in" }, { status: 500 });
});
afterAll(() => cli.stop());
beforeEach(() => {
  cli.reset();
  fixture = datasets(3);
  outcomeOf = defaultOutcome;
  override = null;
});

/** The one reconcile body the command sent. */
function sentBody(): Record<string, unknown> {
  const calls = cli.requests.filter((r) => r.path === ROUTE);
  expect(calls).toHaveLength(1);
  return calls[0]?.body ?? {};
}

/** The next command the output prints, as CLI arguments, or null when it prints none. */
function nextArgs(stdout: string): string[] | null {
  const lines = stdout.split("\n");
  const at = lines.findIndex((l) => l.includes("Next batch:"));
  if (at < 0) return null;
  const command = (lines[at + 1] ?? "").trim();
  expect(command.startsWith("nemar ")).toBe(true);
  return command.split(/\s+/).slice(1);
}

describe("the contract's outcome lists", () => {
  test("the paging rule counts only the finished prefix", () => {
    const ids = ["nm000003", "nm000001", "nm000002", "nm000004"];
    expect(collaboratorReconcilePage(ids, undefined, 3).batch).toEqual([
      "nm000001",
      "nm000002",
      "nm000003",
    ]);
    // The second is finished, the first is not: the cursor stays before the first.
    expect(collaboratorReconcilePage(ids, undefined, 3, new Set(["nm000002"]))).toEqual({
      batch: ["nm000001", "nm000002", "nm000003"],
      remaining: 4,
      next_after: null,
    });
    expect(collaboratorReconcilePage(ids, "nm000001", 2, new Set(["nm000002"]))).toEqual({
      batch: ["nm000002", "nm000003"],
      remaining: 2,
      next_after: "nm000002",
    });
    expect(
      collaboratorReconcilePage(ids, "nm000002", 5, new Set(["nm000003", "nm000004"])),
    ).toEqual({ batch: ["nm000003", "nm000004"], remaining: 0, next_after: null });
  });

  test("every outcome is settled or unsettled, and none is both", () => {
    const settled: readonly string[] = COLLABORATOR_RECONCILE_SETTLED_OUTCOMES;
    const unsettled: readonly string[] = COLLABORATOR_RECONCILE_UNSETTLED_OUTCOMES;
    expect(settled.filter((o) => unsettled.includes(o))).toEqual([]);
    expect([...settled, ...unsettled].sort()).toEqual([...COLLABORATOR_RECONCILE_OUTCOMES].sort());
  });
});

describe("admin users collaborations: what is sent", () => {
  test("no flag is a dry run: apply and reinvite are sent false, for the named account only", async () => {
    const r = await cli.run(["admin", "users", "collaborations", USERNAME]);
    expect(sentBody()).toEqual({
      username: USERNAME,
      reinvite: false,
      apply: false,
      limit: COLLABORATOR_RECONCILE_DEFAULT_LIMIT,
    });
    expect(r.stdout).toContain("DRY RUN: nothing was written.");
    const expired = fixture.find((d) => d.state === "expired");
    // One row per grant: dataset, the state GitHub shows now, and what happened to it.
    expect(r.stdout).toMatch(new RegExp(`${expired?.id}\\s+${USERNAME}\\s+expired\\s+read`));
    expect(r.stdout).toContain("states: accepted=1 pending=0 expired=1 absent=1");
    expect(nextArgs(r.stdout)).toBeNull();
    expect(r.exitCode).toBe(0);
  });

  test("--reinvite alone sends apply false and only reports what would be renewed", async () => {
    const r = await cli.run(["admin", "users", "collaborations", USERNAME, "--reinvite"]);
    const body = sentBody();
    expect(body.apply).toBe(false);
    expect(body.reinvite).toBe(true);
    expect(r.stdout).toContain("no invitation was sent");
    expect(r.stdout).toContain("would_renew=2");
    // Work left to send is not a clean batch.
    expect(r.stdout).toContain("Not settled: would_renew=2");
    expect(r.exitCode).toBe(1);
  });

  test("--apply alone stamps: apply true, reinvite false", async () => {
    const r = await cli.run(["admin", "users", "collaborations", USERNAME, "--apply"]);
    const body = sentBody();
    expect(body.apply).toBe(true);
    expect(body.reinvite).toBe(false);
    expect(r.stdout).not.toContain("DRY RUN");
    expect(r.exitCode).toBe(0);
  });

  test.each([false, true])("prints GitHub role changes and drift (apply=%s)", async (apply) => {
    const dataset = fixture[0]?.id ?? "";
    override = () =>
      Response.json({
        ...page({ apply }),
        demoted: 1,
        promoted: 1,
        untouched: 2,
        role_errors: 0,
        role_changes: [
          { dataset_id: dataset, demoted: ["c2r-reader-"], promoted: ["c2r-writer-"] },
        ],
        accepted_below_tier: { count: 1, dataset_ids: [dataset] },
      });

    const r = await cli.run([
      "admin",
      "users",
      "collaborations",
      USERNAME,
      ...(apply ? ["--apply"] : []),
    ]);

    const demote = apply ? "demoted" : "would_demote";
    const promote = apply ? "promoted" : "would_promote";
    expect(r.stdout).toContain(`${demote}=1 ${promote}=1 untouched=2 role_errors=0`);
    expect(r.stdout).toContain(`${dataset} ${demote}=c2r-reader- ${promote}=c2r-writer-`);
    expect(r.stdout).toContain(`Accepted below tier: ${dataset}`);
    expect(r.exitCode).toBe(0);
  });

  test("--dataset, --limit and --after reach the server as dataset_id, limit and after", async () => {
    const [first] = fixture;
    await cli.run([
      "admin",
      "users",
      "collaborations",
      USERNAME,
      "--dataset",
      first?.id ?? "",
      "--limit",
      "7",
      "--after",
      "nm000001",
    ]);
    expect(sentBody()).toMatchObject({
      username: USERNAME,
      dataset_id: first?.id,
      limit: 7,
      after: "nm000001",
    });
  });

  test.each(["500", "0", "abc", "1.5"])(
    "--limit %s is refused before any request",
    async (limit) => {
      const r = await cli.run(["admin", "users", "collaborations", USERNAME, "--limit", limit]);
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain(`Invalid --limit '${limit}'`);
      expect(cli.requests).toHaveLength(0);
    },
  );

  test.each(["../nm000001", "NM000001", "nm1"])(
    "--after %s is refused before any request",
    async (after) => {
      const r = await cli.run(["admin", "users", "collaborations", USERNAME, "--after", after]);
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain(`Invalid --after '${after}'`);
      expect(cli.requests).toHaveLength(0);
    },
  );
});

describe("admin users collaborations: the cursor", () => {
  for (const [name, flags] of [
    ["a dry run", [] as string[]],
    ["a re-invite", ["--reinvite", "--apply"]],
  ] as const) {
    test(`${name} walks every dataset once by following the printed next command`, async () => {
      fixture = datasets(5);
      const exits: number[] = [];
      let args: string[] | null = [
        "admin",
        "users",
        "collaborations",
        USERNAME,
        ...flags,
        "--limit",
        "2",
      ];
      for (let call = 0; args !== null && call < 10; call++) {
        const r = await cli.run(args);
        exits.push(r.exitCode);
        args = nextArgs(r.stdout);
        if (args !== null) {
          // The next command keeps the flags it was given, so a dry run stays a dry run.
          expect(args.includes("--apply")).toBe(flags.includes("--apply"));
          expect(args.includes("--reinvite")).toBe(flags.includes("--reinvite"));
        }
      }
      // ceil(5 / 2) calls; only the last, with nothing remaining, exits 0.
      expect(exits).toEqual([1, 1, 0]);
      const read = cli.requests.flatMap((q) =>
        page({ ...(q.body ?? {}) }).grants.map((g) => g.dataset_id),
      );
      expect(read).toEqual(fixture.map((d) => d.id));
      expect(cli.requests.map((q) => q.body?.after)).toEqual([
        undefined,
        fixture[1]?.id,
        fixture[3]?.id,
      ]);
    });
  }
});

describe("admin users collaborations: the exit code", () => {
  test("--reinvite --apply with nothing remaining and every grant settled exits 0", async () => {
    const r = await cli.run([
      "admin",
      "users",
      "collaborations",
      USERNAME,
      "--reinvite",
      "--apply",
    ]);
    expect(r.stdout).toContain("renewed=2");
    expect(r.stdout).toContain("remaining=0");
    expect(r.stdout).not.toContain("Next batch:");
    expect(r.exitCode).toBe(0);
  });

  test("renewals GitHub refused exit 1 and are counted by outcome", async () => {
    outcomeOf = (state, body) =>
      (state === "expired" || state === "absent") && body.apply === true
        ? "github_refused"
        : defaultOutcome(state, body);
    const r = await cli.run([
      "admin",
      "users",
      "collaborations",
      USERNAME,
      "--reinvite",
      "--apply",
    ]);
    expect(r.stdout).toContain("remaining=0");
    expect(r.stdout).toContain("Not settled: github_refused=2");
    expect(r.exitCode).toBe(1);
  });

  test("an unreadable dataset in the middle is named, the batch goes on, and it exits 1", async () => {
    const middle = fixture[1];
    outcomeOf = (state, body) =>
      state === middle?.state ? "github_unavailable" : defaultOutcome(state, body);
    const r = await cli.run(["admin", "users", "collaborations", USERNAME]);
    expect(r.stderr).toContain(`GitHub could not be read for: ${middle?.id}`);
    expect(r.stdout).not.toContain("GitHub could not be read for:");
    // Counted as finished: the dataset after it was read and nothing remains.
    expect(r.stdout).toMatch(new RegExp(`${fixture[2]?.id}\\s+${USERNAME}\\s+\\S+\\s+read`));
    expect(r.stdout).toContain("remaining=0");
    expect(r.stdout).not.toContain("Next batch:");
    expect(r.exitCode).toBe(1);
  });

  test("prints the reason for a repository that needs repair and documents the scoped retry", async () => {
    const [first] = fixture;
    const id = first?.id ?? "";
    const reason = "invitations_list_forbidden (invitations page 1: HTTP 403)";
    outcomeOf = (state, body) =>
      state === first?.state ? "github_unavailable" : defaultOutcome(state, body);
    override = () =>
      Response.json(
        collaboratorReconcileResponseSchema.parse({
          ...page({}),
          unavailable_reasons: { [id]: reason },
        }),
      );

    const r = await cli.run(["admin", "users", "collaborations", USERNAME]);
    expect(r.stderr).toContain(`GitHub could not be read for: ${id} (${reason})`);
    expect(r.exitCode).toBe(1);
    const help = await cli.run(["admin", "users", "collaborations", "--help-all"]);
    expect(help.stdout).toContain("repair it and rerun with --dataset");
  });

  test("a call stopped before any grant names the stop, not 'nothing matched'", async () => {
    override = () =>
      Response.json(
        collaboratorReconcileResponseSchema.parse({
          ...page({ limit: 0 }),
          grants: [],
          remaining: 3,
          next_after: null,
          stopped: "github_unavailable",
        }),
      );
    const r = await cli.run(["admin", "users", "collaborations", USERNAME]);
    expect(r.stdout).toContain("Stopped early: github_unavailable");
    expect(r.stdout).not.toContain("No collaborator grants matched");
    // Nothing finished and no --after was given: the next batch starts at the beginning.
    expect(nextArgs(r.stdout)).not.toContain("--after");
    expect(r.exitCode).toBe(1);
  });

  test("an account with no grants says nothing matched and exits 0", async () => {
    fixture = [];
    const r = await cli.run(["admin", "users", "collaborations", USERNAME]);
    expect(r.stdout).toContain("No collaborator grants matched");
    expect(r.exitCode).toBe(0);
  });

  test("--json prints the server's answer and keeps the same exit code", async () => {
    const r = await cli.run([
      "admin",
      "users",
      "collaborations",
      USERNAME,
      "--limit",
      "1",
      "--json",
    ]);
    expect(JSON.parse(r.stdout)).toMatchObject({ remaining: 2, next_after: fixture[0]?.id });
    expect(r.exitCode).toBe(1);
  });

  test("a refusal prints the server's sentence and exits 1", async () => {
    override = () =>
      Response.json({ error: "Outside production a dataset_id is required" }, { status: 400 });
    const r = await cli.run([
      "admin",
      "users",
      "collaborations",
      USERNAME,
      "--reinvite",
      "--apply",
    ]);
    expect(r.stderr).toContain("Outside production a dataset_id is required");
    // A refusal is answered before anything is read or sent: no "outcome unknown".
    expect(r.stderr).not.toContain("outcome is unknown");
    expect(r.exitCode).toBe(1);
  });
});

describe("admin users collaborations: a call that gets no answer", () => {
  /** A loopback server that reads each request and closes the connection without answering. */
  function startHangUp() {
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket) {
          socket.end();
        },
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "nemar-collaborations-hangup-"));
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        activeAccount: "root",
        accounts: {
          root: {
            apiKey: "test-admin-key",
            username: "root",
            role: "admin",
            apiUrl: `http://127.0.0.1:${listener.port}`,
          },
        },
      }),
    );
    return {
      dir,
      stop: () => {
        listener.stop(true);
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  async function runAgainst(dir: string, args: string[]) {
    const proc = spawn({
      cmd: ["bun", "run", cli.entry, ...args],
      cwd: join(import.meta.dir, ".."),
      env: cli.env({ NEMAR_CONFIG_DIR: dir }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout: stripAnsi(stdout), stderr: stripAnsi(stderr), exitCode };
  }

  test("--reinvite --apply says the outcome is unknown and invitations may have been sent", async () => {
    const hangUp = startHangUp();
    try {
      const r = await runAgainst(hangUp.dir, [
        "admin",
        "users",
        "collaborations",
        USERNAME,
        "--dataset",
        "nm050001",
        "--reinvite",
        "--apply",
        "--limit",
        "7",
        "--after",
        "nm050000",
      ]);
      expect(r.stderr).toContain("The outcome is unknown");
      expect(r.stderr).toContain("invitations may have been sent");
      // The same batch without --apply: everything else kept.
      expect(r.stderr).toContain(
        `A dry run of this batch shows what GitHub has now: nemar admin users collaborations ${USERNAME} --dataset nm050001 --reinvite --limit 7 --after nm050000`,
      );
      expect(r.stderr).toContain(
        "Running the same command again is safe: an invitation already sent reads as pending, and nothing is sent for it.",
      );
      expect(r.stdout + r.stderr).not.toMatch(/nothing (was )?sent|no invitation was sent/i);
      expect(r.exitCode).toBe(1);
    } finally {
      hangUp.stop();
    }
  });

  test("a dry run that gets no answer says nothing about invitations", async () => {
    const hangUp = startHangUp();
    try {
      const r = await runAgainst(hangUp.dir, ["admin", "users", "collaborations", USERNAME]);
      expect(r.stderr).not.toContain("outcome is unknown");
      expect(r.exitCode).toBe(1);
    } finally {
      hangUp.stop();
    }
  });
});
