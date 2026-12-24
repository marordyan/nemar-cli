/**
 * `nemar dataset collaborators`, `invite` and `uninvite` against the collaborator contract
 * (#2196): the table prints what GitHub confirmed for each grant, an invite prints the server's
 * sentence and exits by its outcome, and a removal is confirmed before one DELETE is sent.
 *
 * Driven through the real entry point (`bun run src/index.ts ...`) against a recording Bun.serve
 * stand-in that answers with the shapes of shared/contract/collaborators.ts. Every expected
 * sentence is read from shared/contract/account-copy.ts, never retyped here.
 *
 * CI TIER: unit-pure. Hermetic: the CLI is spawned with an environment built from nothing.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nextTestDatasetId } from "../backend/test/helpers/fixture-ids";
import { accountCopy, fillCopy } from "../shared/contract/account-copy";
import {
  COLLABORATOR_ATTESTATION_VERSION,
  COLLABORATOR_INVITE_COPY,
  COLLABORATOR_INVITE_REFUSAL_STATUS,
  type CollaboratorInviteCode,
  type CollaboratorListItem,
  collaboratorListItemSchema,
} from "../shared/contract/collaborators";
import {
  type CliRun,
  type IsolatedCli,
  type RecordedRequest,
  startIsolatedCli,
  stripAnsi,
} from "./helpers/isolated-cli";

setDefaultTimeout(60_000);

const DATASET = nextTestDatasetId();

/** A row of the list route; the handles end in a hyphen, which GitHub issues to nobody. */
function row(username: string, over: Partial<CollaboratorListItem>): CollaboratorListItem {
  return collaboratorListItemSchema.parse({
    username,
    github_username: `${username}-gh-`,
    access_type: "invited",
    granted_at: "2026-11-20 10:00:00",
    granted_by_username: "root",
    github_state: null,
    github_checked_at: null,
    github_invitation_id: null,
    github_invited_at: null,
    github_user_id: null,
    github_login: null,
    ...over,
  });
}

/** Longer than the widest the username column grows. */
const LONG_USERNAME = `long-${"n".repeat(60)}`;

const ROWS: CollaboratorListItem[] = [
  row("accepted-one", {
    access: "write",
    github_state: "accepted",
    github_login: "accepted-one-gh-",
  }),
  row("pending-one", {
    access: "read",
    github_state: "pending",
    github_invitation_id: 7001,
    github_invited_at: "2026-11-28 09:30:00",
  }),
  row("expired-one", { github_state: "expired" }),
  row("absent-one", { github_state: "absent" }),
  row("unchecked-one", {}),
  row("nohandle-one", { github_username: null }),
  row("renamed-one", { github_state: "accepted", github_login: "renamed-later-gh-" }),
  row("undated-one", { github_state: "pending" }),
  // The handle left the profile after GitHub confirmed the grant: the stored state still stands.
  row("lefthandle-one", { github_state: "accepted", github_username: null }),
  row(LONG_USERNAME, { github_state: "absent" }),
];

/** What the stand-in answers next; each test sets what it needs. */
let listBody: Record<string, unknown>;
let inviteAnswer: () => Response;
let githubRoleUpdate: "updated" | "unchanged" | "owed";
let deleteAnswer: () => Response;

function inviteBody(code: CollaboratorInviteCode, values: Record<string, string> = {}) {
  const message = fillCopy(accountCopy(COLLABORATOR_INVITE_COPY[code]), values);
  return { code, message, github_state: null, dataset_id: DATASET, invitee: "invitee-one" };
}

function answer(req: RecordedRequest): Response {
  if (req.method === "GET" && req.path === `/datasets/${DATASET}/collaborators`) {
    return Response.json(listBody);
  }
  if (req.method === "POST" && req.path === `/datasets/${DATASET}/invite`) return inviteAnswer();
  if (
    req.method === "POST" &&
    req.path === `/datasets/${DATASET}/access-requests/invitee-one/approve`
  ) {
    return Response.json({ message: "Request approved", access: "write" });
  }
  if (
    req.method === "PUT" &&
    req.path === `/datasets/${DATASET}/collaborators/invitee-one/access`
  ) {
    return Response.json({
      dataset_id: DATASET,
      user_id: 42,
      access: "write",
      github: githubRoleUpdate,
    });
  }
  if (req.method === "DELETE" && req.path.startsWith(`/datasets/${DATASET}/collaborators/`)) {
    return deleteAnswer();
  }
  return Response.json({ error: "not stood in" }, { status: 500 });
}

let cli: IsolatedCli;
let scratch: string;
beforeAll(() => {
  cli = startIsolatedCli(answer);
  scratch = mkdtempSync(join(tmpdir(), "nemar-collaborators-cli-"));
});
afterAll(() => {
  cli.stop();
  rmSync(scratch, { recursive: true, force: true });
});

/**
 * Run the CLI and check what every one of these commands owes: no sentence is printed with a
 * placeholder left in it. `--json` output is the server's body, which is JSON and has braces.
 */
async function run(args: string[], extraEnv: Record<string, string> = {}): Promise<CliRun> {
  const raw = await cli.runRaw(args, extraEnv);
  const r = { ...raw, stdout: stripAnsi(raw.stdout), stderr: stripAnsi(raw.stderr) };
  if (!args.includes("--json")) expect(r.stdout + r.stderr).not.toMatch(/[{}]/);
  return r;
}

/** The stand-in's address, as the isolated account stores it. */
function standinUrl(): string {
  const dir = cli.env().NEMAR_CONFIG_DIR as string;
  const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as {
    accounts: { root: { apiUrl: string } };
  };
  return config.accounts.root.apiUrl;
}

/**
 * A config directory of its own, for a run that is signed out or points at another backend. The
 * account always stores a loopback API address: a config with none sends the CLI's first request
 * (the notices read) to the production API, which `startIsolatedCli` refuses before it spawns.
 */
function configDir(name: string, account: { apiUrl: string; apiKey?: string }): string {
  const made = mkdtempSync(join(scratch, `${name}-`));
  writeFileSync(
    join(made, "config.json"),
    JSON.stringify({ activeAccount: "root", accounts: { root: { username: "root", ...account } } }),
  );
  return made;
}
beforeEach(() => {
  cli.reset();
  listBody = { dataset_id: DATASET, collaborators: ROWS, count: ROWS.length };
  githubRoleUpdate = "updated";
  inviteAnswer = () => Response.json({ error: "not stood in" }, { status: 500 });
  deleteAnswer = () => Response.json({ error: "not stood in" }, { status: 500 });
});

/** The table line of one collaborator. */
function lineOf(stdout: string, username: string): string {
  const line = stdout.split("\n").find((l) => l.trimStart().startsWith(`${username} `));
  if (line === undefined) throw new Error(`no row for ${username} in:\n${stdout}`);
  return line;
}

describe("dataset collaborators", () => {
  test("shows the stored read and write tiers", async () => {
    const r = await run(["dataset", "collaborators", DATASET]);
    expect(r.exitCode).toBe(0);
    expect(lineOf(r.stdout, "accepted-one")).toMatch(/\binvited\s+write\s/);
    expect(lineOf(r.stdout, "pending-one")).toMatch(/\binvited\s+read\s/);
  });

  test("prints the declared label for each GitHub state, NULL and no handle", async () => {
    const r = await run(["dataset", "collaborators", DATASET]);
    expect(r.exitCode).toBe(0);
    expect(lineOf(r.stdout, "accepted-one")).toEndWith(accountCopy("collaborator.github.accepted"));
    expect(lineOf(r.stdout, "pending-one")).toEndWith(
      fillCopy(accountCopy("collaborator.github.pending"), { date: "2026-11-28" }),
    );
    expect(lineOf(r.stdout, "expired-one")).toEndWith(accountCopy("collaborator.github.expired"));
    expect(lineOf(r.stdout, "absent-one")).toEndWith(accountCopy("collaborator.github.absent"));
    expect(lineOf(r.stdout, "unchecked-one")).toEndWith(
      accountCopy("collaborator.github.unchecked"),
    );
    expect(lineOf(r.stdout, "nohandle-one")).toEndWith(
      accountCopy("collaborator.github.no_handle"),
    );
    // A NULL state is its own label: it is not printed as access, and not as absence.
    expect(lineOf(r.stdout, "unchecked-one")).not.toContain(
      accountCopy("collaborator.github.accepted"),
    );
    expect(r.stdout).not.toContain(accountCopy("collaborator.github.stale_note"));
  });

  test("a pending row with no stored date prints the undated label, never a placeholder", async () => {
    const r = await run(["dataset", "collaborators", DATASET]);
    expect(lineOf(r.stdout, "undated-one")).toEndWith(
      accountCopy("collaborator.github.pending_undated"),
    );
  });

  test("a stored state is printed even when the profile has no handle now", async () => {
    const r = await run(["dataset", "collaborators", DATASET]);
    expect(lineOf(r.stdout, "lefthandle-one")).toEndWith(
      accountCopy("collaborator.github.accepted"),
    );
  });

  test("a state word this CLI does not know is printed as data", async () => {
    listBody = {
      ...listBody,
      collaborators: [{ ...ROWS[0], username: "future-one", github_state: "suspended" }],
      count: 1,
    };
    const r = await run(["dataset", "collaborators", DATASET]);
    expect(r.exitCode).toBe(0);
    expect(lineOf(r.stdout, "future-one")).toEndWith("  suspended");
  });

  test("a long username is cut so its row keeps the columns of the others", async () => {
    const r = await run(["dataset", "collaborators", DATASET]);
    const long = r.stdout.split("\n").find((l) => l.trimStart().startsWith("long-nnnn")) ?? "";
    expect(long).not.toContain(LONG_USERNAME);
    expect(long).toContain("…");
    const column = (line: string, label: string) => line.indexOf(label);
    expect(column(long, accountCopy("collaborator.github.absent"))).toBe(
      column(lineOf(r.stdout, "absent-one"), accountCopy("collaborator.github.absent")),
    );
  });

  test("prints the login GitHub confirmed beside a profile handle that differs", async () => {
    const r = await run(["dataset", "collaborators", DATASET]);
    expect(lineOf(r.stdout, "renamed-one")).toContain("@renamed-one-gh- (@renamed-later-gh-)");
    // The same login as the profile's is printed once.
    expect(lineOf(r.stdout, "accepted-one")).toContain("@accepted-one-gh- ");
    expect(lineOf(r.stdout, "accepted-one")).not.toContain("(@");
  });

  test("says the states are the stored ones when the server marks them stale", async () => {
    listBody = { ...listBody, github_state_stale: true };
    const r = await run(["dataset", "collaborators", DATASET]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain(accountCopy("collaborator.github.stale_note"));
    expect(lineOf(r.stdout, "expired-one")).toEndWith(accountCopy("collaborator.github.expired"));
  });

  test("--json passes the server's body through unchanged", async () => {
    listBody = { ...listBody, github_state_stale: true, a_later_field: { kept: 1 } };
    const r = await run(["dataset", "collaborators", DATASET, "--json"]);
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(listBody);
  });
});

describe("dataset invite", () => {
  test("resent: exit 0, the server's sentence and the hint for the owner", async () => {
    inviteAnswer = () => Response.json(inviteBody("resent"));
    const r = await run(["dataset", "invite", "invitee-one", DATASET, "--attest"]);
    expect(r.exitCode).toBe(0);
    const out = r.stdout + r.stderr;
    expect(out).toContain(accountCopy("collaborator.invite.resent"));
    expect(out).toContain(accountCopy("cli.collaborator.invitee_hint"));
    expect(cli.requests).toEqual([
      {
        method: "POST",
        path: `/datasets/${DATASET}/invite`,
        body: {
          username: "invitee-one",
          access: "read",
          attestation: { version: COLLABORATOR_ATTESTATION_VERSION },
        },
      },
    ]);
  });

  test("still_pending: exit 0, the server's sentence, and no hint because nothing was sent", async () => {
    inviteAnswer = () => Response.json(inviteBody("still_pending", { date: "2026-11-28" }));
    const r = await run(["dataset", "invite", "invitee-one", DATASET, "--attest"]);
    expect(r.exitCode).toBe(0);
    const out = r.stdout + r.stderr;
    expect(out).toContain(
      fillCopy(accountCopy("collaborator.invite.still_pending"), { date: "2026-11-28" }),
    );
    expect(out).not.toContain(accountCopy("cli.collaborator.invitee_hint"));
  });

  test("github_unavailable: exit 1 with the server's sentence and nothing else claimed", async () => {
    const body = inviteBody("github_unavailable");
    inviteAnswer = () =>
      Response.json(
        { ...body, error: body.message },
        { status: COLLABORATOR_INVITE_REFUSAL_STATUS.github_unavailable },
      );
    const r = await run(["dataset", "invite", "invitee-one", DATASET, "--attest"]);
    expect(r.exitCode).toBe(1);
    const out = r.stdout + r.stderr;
    expect(out).toContain(accountCopy("collaborator.invite.github_unavailable"));
    expect(out).not.toContain(accountCopy("cli.collaborator.invitee_hint"));
    expect(out).not.toContain(accountCopy("collaborator.invite.sent"));
  });
});

describe("collaborator grant attestation", () => {
  const inviteArgs = ["invite", "invitee-one", DATASET];
  const approveArgs = ["approve", "invitee-one", DATASET];
  const changeArgs = ["collaborator-access", DATASET, "invitee-one", "write"];
  const attestation = { version: COLLABORATOR_ATTESTATION_VERSION };
  const text = accountCopy("collaborator.attestation.text");

  test("the CLI warns when an older API omits a grant's tier", async () => {
    inviteAnswer = () => Response.json(inviteBody("sent"));
    const r = await run(["dataset", ...inviteArgs, "--attest"]);
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toContain(accountCopy("cli.collaborator.access_unconfirmed"));
  });

  test("invite --access write --attest sends the tier and attestation", async () => {
    inviteAnswer = () => Response.json({ ...inviteBody("sent"), access: "write" });
    const r = await run(["dataset", ...inviteArgs, "--access", "write", "--attest"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain(text);
    expect(cli.requests).toEqual([
      {
        method: "POST",
        path: `/datasets/${DATASET}/invite`,
        body: { username: "invitee-one", access: "write", attestation },
      },
    ]);
  });

  test.each([[], ["access"]])(
    "approve --attest sends the tier and attestation with prefix %j",
    async (...prefix) => {
      const r = await run(["dataset", ...prefix, ...approveArgs, "--access", "write", "--attest"]);
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain(text);
      expect(cli.requests).toEqual([
        {
          method: "POST",
          path: `/datasets/${DATASET}/access-requests/invitee-one/approve`,
          body: { access: "write", attestation },
        },
      ]);
    },
  );

  test("collaborator-access --attest sends the tier and attestation", async () => {
    const r = await run(["dataset", ...changeArgs, "--attest"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain(text);
    expect(r.stdout).toContain("GitHub role: updated");
    expect(cli.requests).toEqual([
      {
        method: "PUT",
        path: `/datasets/${DATASET}/collaborators/invitee-one/access`,
        body: { access: "write", attestation },
      },
    ]);
  });

  test("collaborator-access prints the owed role and the account-copy warning", async () => {
    githubRoleUpdate = "owed";
    const r = await run(["dataset", ...changeArgs, "--attest"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("GitHub role: owed");
    expect(r.stderr).toContain(accountCopy("collaborator.access.github_owed"));
  });

  test("declining attestation at the terminal exits without sending a grant", async () => {
    const decoder = new TextDecoder();
    let transcript = "";
    let answered = false;
    const { promise: closed, resolve: closeTerminal } = Promise.withResolvers<void>();
    const proc = Bun.spawn({
      cmd: [process.execPath, "--no-env-file", "run", cli.entry, "dataset", ...inviteArgs],
      env: cli.env({ TERM: "xterm-256color" }),
      terminal: {
        cols: 160,
        data(terminal, data) {
          transcript += decoder.decode(data, { stream: true });
          if (!answered && transcript.includes("Do you attest to this?")) {
            answered = true;
            terminal.write("n\r");
          }
        },
        exit: () => closeTerminal(),
      },
    });
    const timeout = setTimeout(() => proc.kill(), 10_000);
    try {
      expect(await proc.exited).toBe(1);
      await Promise.race([closed, Bun.sleep(500)]);
      const output = stripAnsi(transcript);
      expect(answered).toBe(true);
      expect(output).toContain(text);
      expect(output).toContain(accountCopy("cli.collaborator.attest_declined"));
      expect(output).not.toContain("--yes");
      expect(output).not.toContain("--no");
      expect(cli.requests).toEqual([]);
    } finally {
      clearTimeout(timeout);
      proc.terminal?.close();
    }
  });

  for (const args of [inviteArgs, approveArgs, changeArgs]) {
    test(`${args[0]} refuses non-interactive use without --attest`, async () => {
      const r = await run(["dataset", ...args]);
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain(accountCopy("cli.collaborator.attest_required"));
      expect(cli.requests).toEqual([]);
    });

    test(`${args[0]} --help shows the attestation`, async () => {
      const r = await run(["dataset", args[0], "--help"]);
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain(text);
    });
  }
});

describe("dataset uninvite", () => {
  test("--yes sends one DELETE and prints the declared line", async () => {
    deleteAnswer = () => new Response(null, { status: 204 });
    const r = await run(["dataset", "uninvite", "pending-one", DATASET, "--yes"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout + r.stderr).toContain(accountCopy("cli.collaborator.removed"));
    expect(cli.requests).toEqual([
      { method: "DELETE", path: `/datasets/${DATASET}/collaborators/pending-one`, body: null },
    ]);
  });

  test("takes the dataset id and the username in either order", async () => {
    deleteAnswer = () => new Response(null, { status: 204 });
    const r = await run(["dataset", "uninvite", DATASET, "pending-one", "-y"]);
    expect(r.exitCode).toBe(0);
    expect(cli.requests.map((q) => `${q.method} ${q.path}`)).toEqual([
      `DELETE /datasets/${DATASET}/collaborators/pending-one`,
    ]);
  });

  test("without a terminal and without --yes it refuses and sends nothing", async () => {
    deleteAnswer = () => new Response(null, { status: 204 });
    // The helper spawns with stdin ignored, so there is no terminal to confirm at.
    const r = await run(["dataset", "uninvite", "pending-one", DATASET]);
    expect(r.exitCode).toBe(1);
    expect(cli.requests).toEqual([]);
    expect(r.stdout + r.stderr).not.toContain(accountCopy("cli.collaborator.removed"));
    expect(r.stderr).toContain(accountCopy("cli.collaborator.not_removed"));
    expect(r.stderr).toContain("--yes");
  });

  test("a username that starts with an underscore is removed like any other", async () => {
    deleteAnswer = () => new Response(null, { status: 204 });
    const r = await run(["dataset", "uninvite", "_abc", DATASET, "--yes"]);
    expect(r.exitCode).toBe(0);
    expect(cli.requests.map((q) => `${q.method} ${q.path}`)).toEqual([
      `DELETE /datasets/${DATASET}/collaborators/_abc`,
    ]);
  });

  test("a username that starts with a hyphen is removed after the option separator", async () => {
    deleteAnswer = () => new Response(null, { status: 204 });
    // `--yes` comes first: everything after `--` is an argument, a later `--yes` included.
    const r = await run(["dataset", "uninvite", "--yes", "--", "-abc", DATASET]);
    expect(r.exitCode).toBe(0);
    expect(cli.requests.map((q) => `${q.method} ${q.path}`)).toEqual([
      `DELETE /datasets/${DATASET}/collaborators/-abc`,
    ]);
  });

  test("a name with a slash is sent percent-encoded, as one path step", async () => {
    deleteAnswer = () =>
      Response.json({ error: "not_found", message: "User 'a/b' not found" }, { status: 404 });
    const r = await run(["dataset", "uninvite", "a/b", DATASET, "--yes"]);
    expect(r.exitCode).toBe(1);
    expect(cli.requests.map((q) => `${q.method} ${q.path}`)).toEqual([
      `DELETE /datasets/${DATASET}/collaborators/a%2Fb`,
    ]);
  });

  for (const bad of [".", "..", ""]) {
    test(`a username of ${JSON.stringify(bad)} is refused before any request`, async () => {
      deleteAnswer = () => new Response(null, { status: 204 });
      // After `--`, so a leading hyphen reaches the command as the username it was typed as.
      const r = await run(["dataset", "uninvite", "--yes", "--", bad, DATASET]);
      expect(r.exitCode).toBe(1);
      expect(cli.requests).toEqual([]);
      expect(r.stdout + r.stderr).not.toContain(accountCopy("cli.collaborator.removed"));
    });
  }

  test("the owner refusal prints the server's sentence, not its word", async () => {
    const message = "The dataset owner cannot be removed.";
    deleteAnswer = () => Response.json({ error: "cannot_remove_owner", message }, { status: 400 });
    const r = await run(["dataset", "uninvite", "pending-one", DATASET, "--yes"]);
    expect(r.exitCode).toBe(1);
    const out = r.stdout + r.stderr;
    expect(out).toContain(message);
    expect(out).not.toContain("cannot_remove_owner");
  });

  test("a backend without the route keeps the client's own wording", async () => {
    deleteAnswer = () =>
      Response.json(
        { error: "Not Found", message: "Route DELETE /standin not found" },
        { status: 404 },
      );
    const r = await run(["dataset", "uninvite", "pending-one", DATASET, "--yes"]);
    expect(r.exitCode).toBe(1);
    expect(r.stdout + r.stderr).toContain("This NEMAR backend does not support this command yet.");
  });

  test("a 403 prints the server's refusal and exits 1", async () => {
    const error = "Only dataset owner or admin can remove collaborators";
    deleteAnswer = () => Response.json({ error }, { status: 403 });
    const r = await run(["dataset", "uninvite", "pending-one", DATASET, "--yes"]);
    expect(r.exitCode).toBe(1);
    expect(r.stdout + r.stderr).toContain(error);
    expect(r.stdout + r.stderr).not.toContain(accountCopy("cli.collaborator.removed"));
  });

  test("signed out: exit 1, the sign-in command, and no request", async () => {
    // An account with the stand-in's address and no key: signed out, and still not production.
    const dir = configDir("signed-out", { apiUrl: standinUrl() });
    const r = await run(["dataset", "uninvite", "pending-one", DATASET, "--yes"], {
      NEMAR_CONFIG_DIR: dir,
    });
    expect(r.exitCode).toBe(1);
    expect(r.stdout + r.stderr).toContain("nemar auth login");
    expect(cli.requests).toEqual([]);
  });

  test("a backend that cannot be reached is exit 1 and claims no removal", async () => {
    // A loopback port nothing listens on: taken by a server that is stopped before the run.
    const gone = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null) });
    const port = gone.port;
    gone.stop(true);
    const dir = configDir("unreachable", {
      apiKey: "test-admin-key",
      apiUrl: `http://127.0.0.1:${port}`,
    });
    const r = await run(["dataset", "uninvite", "pending-one", DATASET, "--yes"], {
      NEMAR_CONFIG_DIR: dir,
    });
    expect(r.exitCode).toBe(1);
    expect(r.stdout + r.stderr).not.toContain(accountCopy("cli.collaborator.removed"));
    expect(cli.requests).toEqual([]);
  });

  test("a 404 prints the server's message and exits 1", async () => {
    const message = "User 'pending-one' is not a collaborator on this dataset";
    deleteAnswer = () => Response.json({ error: "not_found", message }, { status: 404 });
    const r = await run(["dataset", "uninvite", "pending-one", DATASET, "--yes"]);
    expect(r.exitCode).toBe(1);
    const out = r.stdout + r.stderr;
    expect(out).toContain(message);
    expect(out).not.toContain(accountCopy("cli.collaborator.removed"));
    expect(cli.requests).toHaveLength(1);
  });

  test("--help prints the usage", async () => {
    const r = await run(["dataset", "uninvite", "--help"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Usage: nemar dataset uninvite [options] <username> <dataset-id>");
    expect(cli.requests).toEqual([]);
  });
});
