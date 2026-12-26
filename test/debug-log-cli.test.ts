/**
 * CLI-level tests for the --debug diagnostic bundle (issue #1256, epic
 * #1250 phase 6): the failure hint (and its --json / usage-error
 * suppression), the debug log's redacted content, and log rotation.
 *
 * All driven through the real `nemar` entry point via Bun.spawn, following
 * the pattern already used across test/ (e.g. test/manifest.test.ts,
 * test/search-color.unit.test.ts): NEMAR_CONFIG_DIR isolates config/logs
 * per test, TEST_API_URL points network calls at either a deliberately
 * unreachable address (127.0.0.1:1, reserved+unused -- test/rate-limit-retry.test.ts's
 * precedent) or a real local Bun.serve stub. Subprocess isolation also
 * sidesteps the shared-module-state risk that would come from touching
 * src/lib/debug-log.ts's or src/lib/config.ts's module-level state
 * in-process (see MEMORY: bun-test-shared-process-root-and-backend).
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "bun";

// Every test here spawns a real `nemar` subprocess, several of which (the
// `doctor`/`--report`/`--debug` ones) themselves spawn five MORE subprocesses
// to probe external tools. Under the full suite's parallel load this can
// blow past bun:test's 5s default even though each spawn is fast in
// isolation -- test/cli.test.ts sets the same 30s budget for the same reason
// (a `doctor --report` run was observed to take just over 5s under full-suite
// contention and get killed mid-test, which showed up as both a failed test
// and an "Unhandled error between tests" from the orphaned subprocess).
setDefaultTimeout(30000);

const CLI_ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const REPO_ROOT = join(import.meta.dir, "..");
const UNREACHABLE = "http://127.0.0.1:1";
const HINT_URL = "https://github.com/nemarOrg/nemar-cli/issues/new?template=bug_report.yml";

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function makeConfigDir(): string {
  return mkdtempSync(join(tmpdir(), "nemar-debug-cli-"));
}

function writeConfig(configDir: string, config: Record<string, unknown>): void {
  writeFileSync(join(configDir, "config.json"), JSON.stringify(config));
}

async function runCli(
  args: string[],
  configDir: string,
  testApiUrl: string | undefined,
  extraEnv: Record<string, string> = {},
): Promise<RunResult> {
  const proc = spawn({
    cmd: ["bun", "run", CLI_ENTRY, ...args],
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NEMAR_CONFIG_DIR: configDir,
      TEST_API_URL: testApiUrl ?? "",
      NEMAR_NO_UPDATE_CHECK: "1",
      NO_COLOR: "1",
      ...extraEnv,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;
  return { stdout, stderr, exitCode };
}

describe("failure hint (#1256)", () => {
  test("prints the hint on a real failing command", async () => {
    const configDir = makeConfigDir();
    writeConfig(configDir, { apiKey: "fake-key", apiUrl: UNREACHABLE, username: "test" });
    const result = await runCli(["dataset", "manifest", "-d", "nm000104"], configDir, UNREACHABLE);
    rmSync(configDir, { recursive: true, force: true });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(HINT_URL);
  });

  test("--json suppresses the hint", async () => {
    const configDir = makeConfigDir();
    writeConfig(configDir, { apiKey: "fake-key", apiUrl: UNREACHABLE, username: "test" });
    const result = await runCli(
      ["dataset", "manifest", "-d", "nm000104", "--json"],
      configDir,
      UNREACHABLE,
    );
    rmSync(configDir, { recursive: true, force: true });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toContain(HINT_URL);
  });

  test("a Commander usage error suppresses the hint", async () => {
    const configDir = makeConfigDir();
    const result = await runCli(
      ["dataset", "manifest", "--this-flag-does-not-exist"],
      configDir,
      undefined,
    );
    rmSync(configDir, { recursive: true, force: true });

    // Commander's own usage-error exit; it already explained itself.
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("error:");
    expect(result.stderr).not.toContain(HINT_URL);
  });

  test("NEMAR_DEBUG=1 (no --debug flag) also prints the log path", async () => {
    const configDir = makeConfigDir();
    writeConfig(configDir, { apiKey: "fake-key", apiUrl: UNREACHABLE, username: "test" });
    const result = await runCli(["dataset", "manifest", "-d", "nm000104"], configDir, UNREACHABLE, {
      NEMAR_DEBUG: "1",
    });
    rmSync(configDir, { recursive: true, force: true });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toContain(HINT_URL);
    expect(result.stderr).toContain("Debug log:");
  });

  test("--debug prints the log path instead of the generic hint", async () => {
    const configDir = makeConfigDir();
    writeConfig(configDir, { apiKey: "fake-key", apiUrl: UNREACHABLE, username: "test" });
    const result = await runCli(
      ["--debug", "dataset", "manifest", "-d", "nm000104"],
      configDir,
      UNREACHABLE,
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toContain(HINT_URL);
    expect(result.stderr).toContain("Debug log:");

    const logPath = result.stderr
      .split("\n")
      .find((line) => line.startsWith("Debug log:"))
      ?.replace("Debug log:", "")
      .trim();
    expect(logPath).toBeTruthy();
    const content = readFileSync(logPath as string, "utf8");
    expect(content).toContain("Exit code: 1");
    rmSync(configDir, { recursive: true, force: true });
  });
});

describe("--debug log content is redacted (real request, real failure)", () => {
  test("request body, response body, and the command line are redacted", async () => {
    const configDir = makeConfigDir();
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(
          JSON.stringify({
            valid: true,
            user: {
              username: "alice",
              email: "alice@example.com",
              github_username: "alice-gh",
              role: "member",
              sandbox_completed: false,
            },
            aws_secret_access_key: "wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY",
            note: "Bearer abcDEF123456.token-part",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const apiUrl = `http://localhost:${server.port}`;
    const fakeApiKey = "sk-fake-cli-test-secret-0123456789";

    const result = await runCli(["--debug", "login", "-k", fakeApiKey], configDir, apiUrl);
    server.stop(true);

    // A successful login exits 0, so the failure hint (and the log-path
    // line that replaces it) never fires -- the log is still written
    // unconditionally whenever --debug is on, so read it directly.
    expect(result.exitCode).toBe(0);
    const logsDir = join(configDir, "logs");
    const logFiles = readdirSync(logsDir);
    expect(logFiles.length).toBe(1);

    // Item 20 (CRITICAL, reviewer-reproduced): the FILENAME itself used to
    // leak the key, since `nemar login -k <key>` is only one word before
    // the flag and the key became buildCommandLabel's second "non-flag
    // token" -- and this is the exact file the issue form tells users to
    // drag onto GitHub. Must never appear in the filename, on ANY exit
    // (this one is a successful login, exit 0).
    expect(logFiles[0]).not.toContain(fakeApiKey);
    expect(logFiles[0]).toContain("-login.log");

    const content = readFileSync(join(logsDir, logFiles[0]), "utf8");

    // Command line: the -k value must never appear in the clear.
    expect(content).not.toContain(fakeApiKey);
    expect(content).toContain("Command: nemar --debug login -k [REDACTED]");

    // Request body: {"api_key": "<fakeApiKey>"} -> key fully redacted.
    expect(content).toContain('"api_key":"[REDACTED]"');

    // Response body: email masked, AWS secret masked, Bearer token masked.
    expect(content).not.toContain("alice@example.com");
    expect(content).toContain("a***@example.com");
    expect(content).not.toContain("wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY");
    expect(content).not.toContain("Bearer abcDEF123456.token-part");
    expect(content).toContain("Bearer [REDACTED]");

    // Non-sensitive fields survive.
    expect(content).toContain("alice-gh");

    rmSync(configDir, { recursive: true, force: true });
  });
});

describe("--debug never writes the approval dispatch token (ADR 0105 decision 2)", () => {
  // The executor of a web approval hands the CLI a per-claim token (env var, then a header on
  // every `/approve` call). The token is not the API key, so the log's header redaction did not
  // know it, and the debug log is the file users are told to drag onto a public issue. This runs
  // the real client and the real log writer in a real process: a request that carries the header
  // against a real local server, in debug mode, and then reads the file back. The CLI command
  // that sends the header at its call site is covered where that command is.
  test("the header is redacted in the log file, and the rest of the request still is there", async () => {
    const configDir = makeConfigDir();
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        seen.push(request.headers.get("x-approval-dispatch-token") ?? "");
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    const token = "5ecb4c0ffee0123456789abcdef0123456789abcdef0123456789abcdefd1ce";
    const script = `
      const { enableDebug, writeDebugLogSync } = await import(${JSON.stringify(join(REPO_ROOT, "src/lib/debug-log"))});
      const { request } = await import(${JSON.stringify(join(REPO_ROOT, "src/lib/api/client"))});
      enableDebug();
      await request("/admin/publish/nm000123/approve", {
        method: "POST",
        headers: { "X-Approval-Dispatch-Token": process.env.DEBUG_PROBE_TOKEN },
        body: JSON.stringify({ resume: true }),
      }, false);
      console.log(writeDebugLogSync(["admin", "repo", "publish", "approve", "nm000123"], 0));
    `;
    const proc = spawn({
      cmd: ["bun", "-e", script],
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        NEMAR_CONFIG_DIR: configDir,
        TEST_API_URL: `http://localhost:${server.port}`,
        DEBUG_PROBE_TOKEN: token,
        NEMAR_NO_UPDATE_CHECK: "1",
        NO_COLOR: "1",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    server.stop(true);

    // Debug mode narrates each exchange on stderr, so the live output must not hold it either.
    expect(stderr).not.toContain(token);
    expect(exitCode).toBe(0);
    // The control: the server received the real token, so the request is the one that was logged.
    expect(seen).toEqual([token]);
    const logPath = stdout.trim().split("\n").pop() as string;
    const content = readFileSync(logPath, "utf8");
    expect(content).toContain("POST ");
    expect(content).toContain("/admin/publish/nm000123/approve");
    expect(content).not.toContain(token);
    expect(content).toMatch(/"X-Approval-Dispatch-Token":"\[REDACTED\]"/);
    rmSync(configDir, { recursive: true, force: true });
  });
});

describe("--debug redacts attached-value flag spellings (#1257 item 24)", () => {
  // CRITICAL, reviewer-reproduced: redactArgv/stripSecretFlagValues matched
  // SECRET_FLAGS by exact token equality, so the two attached-value
  // spellings Commander itself accepts for `-k`/`--key` slipped through
  // untouched and put the raw key in the "Command:" line (the filename was
  // never at risk from these two spellings -- see item 20's test for why).
  function makeLoginOkServer() {
    return Bun.serve({
      port: 0,
      fetch() {
        return new Response(
          JSON.stringify({
            valid: true,
            user: {
              username: "carol",
              email: "carol@example.com",
              github_username: "carol-gh",
              role: "member",
              sandbox_completed: true,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
  }

  test("--key=<value> never appears, in the log content or the filename", async () => {
    const configDir = makeConfigDir();
    const server = makeLoginOkServer();
    const apiUrl = `http://localhost:${server.port}`;
    const fakeApiKey = "sk-fake-eq-spelling-secret-0123456789";

    const result = await runCli(["--debug", "login", `--key=${fakeApiKey}`], configDir, apiUrl);
    server.stop(true);

    expect(result.exitCode).toBe(0);
    const logsDir = join(configDir, "logs");
    const logFiles = readdirSync(logsDir);
    expect(logFiles.length).toBe(1);
    expect(logFiles[0]).not.toContain(fakeApiKey);

    const content = readFileSync(join(logsDir, logFiles[0]), "utf8");
    expect(content).not.toContain(fakeApiKey);
    expect(content).toContain("Command: nemar --debug login --key=[REDACTED]");

    rmSync(configDir, { recursive: true, force: true });
  });

  test("-k<value> (no separator) never appears, in the log content or the filename", async () => {
    const configDir = makeConfigDir();
    const server = makeLoginOkServer();
    const apiUrl = `http://localhost:${server.port}`;
    const fakeApiKey = "sk-fake-attached-spelling-secret-0123456789";

    const result = await runCli(["--debug", "login", `-k${fakeApiKey}`], configDir, apiUrl);
    server.stop(true);

    expect(result.exitCode).toBe(0);
    const logsDir = join(configDir, "logs");
    const logFiles = readdirSync(logsDir);
    expect(logFiles.length).toBe(1);
    expect(logFiles[0]).not.toContain(fakeApiKey);

    const content = readFileSync(join(logsDir, logFiles[0]), "utf8");
    expect(content).not.toContain(fakeApiKey);
    expect(content).toContain("Command: nemar --debug login -k[REDACTED]");

    rmSync(configDir, { recursive: true, force: true });
  });
});

describe("nemar doctor --report", () => {
  test("prints the environment section with no HTTP trace", async () => {
    const configDir = makeConfigDir();
    const result = await runCli(["doctor", "--report"], configDir, undefined);
    rmSync(configDir, { recursive: true, force: true });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("CLI version:");
    expect(result.stdout).toContain("External tools:");
    expect(result.stdout).not.toContain("HTTP requests:");
  });

  // Item D11: an authenticated account's username/role show up, and the
  // key never does -- this is the whole point of the "no credential" rule.
  //
  // Written directly in the nested `accounts` shape (rather than the flat
  // legacy shape migrateConfig() upgrades), since `role` is new in this
  // phase and was never part of that legacy flat shape -- there is nothing
  // for a migration path to carry over.
  test("authenticated: shows username and role, never the API key", async () => {
    const configDir = makeConfigDir();
    const fakeApiKey = "sk-fake-doctor-report-secret-999";
    writeConfig(configDir, {
      activeAccount: "alice",
      accounts: {
        alice: {
          apiKey: fakeApiKey,
          apiUrl: "https://example.invalid",
          username: "alice",
          role: "admin",
        },
      },
    });
    const result = await runCli(["doctor", "--report"], configDir, undefined);
    rmSync(configDir, { recursive: true, force: true });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Username: alice");
    expect(result.stdout).toContain("Role: admin");
    expect(result.stdout).not.toContain(fakeApiKey);
  });

  test.each([
    ["a mistyped password", "https://127.0.0.1:1/45@host/api", "45@host"],
    ["a secret path", "https://127.0.0.1:1/SECRETPATH/api", "SECRETPATH"],
  ])("a custom API URL with %s is in no output and no log", async (_name, apiUrl, secret) => {
    const configDir = makeConfigDir();
    writeConfig(configDir, { apiKey: "fake-key", apiUrl, username: "alice" });
    const report = await runCli(["doctor", "--report"], configDir, undefined);
    const debug = await runCli(["--debug", "doctor"], configDir, undefined);
    const logsDir = join(configDir, "logs");
    const logs = readdirSync(logsDir).map((f) => readFileSync(join(logsDir, f), "utf8"));
    rmSync(configDir, { recursive: true, force: true });

    expect(report.stdout).toContain("API URL: the saved API URL");
    const log = logs.join("\n");
    expect(log).toContain("API URL: the saved API URL");
    // The notices request every command starts with, in the HTTP trace.
    expect(log).toMatch(/GET TEST_API_URL \/ the saved API URL\/notices\S* -> ERROR/);
    for (const text of [report.stdout, report.stderr, debug.stdout, debug.stderr, ...logs]) {
      expect(text).not.toContain(secret);
    }
  });

  const SECRET_API = "https://127.0.0.1:1/SECRETPATH/api";
  test.each([
    ["TEST_API_URL", UNREACHABLE, SECRET_API],
    ["the saved config", SECRET_API, undefined],
  ])(
    "a command that cannot reach a custom API URL from %s never writes it",
    async (_name, saved, override) => {
      const configDir = makeConfigDir();
      writeConfig(configDir, { apiKey: "fake-key", apiUrl: saved, username: "alice" });
      const result = await runCli(["--debug", "auth", "status", "--refresh"], configDir, override);
      const logsDir = join(configDir, "logs");
      const logs = readdirSync(logsDir).map((f) => readFileSync(join(logsDir, f), "utf8"));
      rmSync(configDir, { recursive: true, force: true });

      // The failing request was made and reported, by the setting's name.
      expect(result.stdout + result.stderr).toContain(
        "Could not connect to TEST_API_URL / the saved API URL",
      );
      expect(logs.length).toBeGreaterThan(0);
      for (const text of [result.stdout, result.stderr, ...logs]) {
        expect(text).not.toContain("SECRETPATH");
      }
    },
  );

  test("a saved API URL that cannot be parsed is not echoed", async () => {
    const configDir = makeConfigDir();
    // No scheme, so it parses nowhere and can send nothing.
    writeConfig(configDir, {
      apiKey: "fake-key",
      apiUrl: "//user:SECRETPATH@[bad",
      username: "alice",
    });
    const result = await runCli(["doctor", "--report"], configDir, undefined);
    rmSync(configDir, { recursive: true, force: true });

    expect(result.stderr).toContain("the saved API URL could not be parsed; leaving as-is");
    expect(result.stdout + result.stderr).not.toContain("SECRETPATH");
  });

  // Item 22: a config predating the `role` field (this phase's own addition)
  // must still load without crashing, and simply omit the Role line.
  test("a pre-existing config without `role` loads fine and omits the Role line", async () => {
    const configDir = makeConfigDir();
    writeConfig(configDir, {
      apiKey: "fake-key",
      apiUrl: "https://example.invalid",
      username: "legacy-user",
      // no `role` field -- this is the shape every account had before #1257
    });
    const result = await runCli(["doctor", "--report"], configDir, undefined);
    rmSync(configDir, { recursive: true, force: true });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Username: legacy-user");
    expect(result.stdout).not.toContain("Role:");
  });
});

describe("unwritable log directory (#1257 item D12)", () => {
  test("a failing command still exits with its own code; write failure is reported, not a crash", async () => {
    const configDir = makeConfigDir();
    // Create a FILE named "logs" so mkdirSync({recursive:true}) fails with
    // ENOTDIR/EEXIST rather than the log directory ever existing.
    writeFileSync(join(configDir, "logs"), "not a directory");
    writeConfig(configDir, { apiKey: "fake-key", apiUrl: UNREACHABLE, username: "test" });

    const result = await runCli(
      ["--debug", "dataset", "manifest", "-d", "nm000104"],
      configDir,
      UNREACHABLE,
    );
    rmSync(configDir, { recursive: true, force: true });

    // The wrapped command's own exit code is unaffected by the diagnostic
    // machinery failing to write its own log.
    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toContain(HINT_URL);
    // Item 6: the failure reason is surfaced, not swallowed by a bare catch
    // -- both in the final hint line and as its own [debug] line naming the
    // exact path that couldn't be created.
    expect(result.stderr).toMatch(/Debug log could not be written \(.+\)/);
    expect(result.stderr).toContain(
      `[debug] could not create log directory ${join(configDir, "logs")}`,
    );
  });
});

describe("role persistence (#1257 item 22)", () => {
  test("nemar login writes the account's role into config.json", async () => {
    const configDir = makeConfigDir();
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(
          JSON.stringify({
            valid: true,
            user: {
              username: "bob",
              email: "bob@example.com",
              github_username: "bob-gh",
              role: "owner",
              sandbox_completed: true,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const apiUrl = `http://localhost:${server.port}`;

    const result = await runCli(["login", "-k", "sk-fake-role-test-key"], configDir, apiUrl);
    server.stop(true);

    expect(result.exitCode).toBe(0);
    const config = JSON.parse(readFileSync(join(configDir, "config.json"), "utf8"));
    expect(config.accounts.bob.role).toBe("owner");
  });
});

describe("a failed login exits non-zero (#1257 item 23)", () => {
  // Before this fix, `spinner.fail(...); return;` (three separate places in
  // loginAction) left the default exit code (0) in place -- a failed login,
  // for the very command a brand-new user runs first, looked like a success
  // to the debug bundle (`Exit code: 0`, `Failing step: (none recorded)`)
  // and never triggered the failure hint at all.
  //
  // TEST_API_URL (not a "NEMAR_API_URL" -- no such env var exists; apiUrl
  // only ever comes from the active account's config or DEFAULT_API_URL) is
  // enough here because there is no pre-existing account for a fresh `login`
  // to read an apiUrl from in the first place -- the same fake-server
  // pattern the role-persistence test above already uses.
  function makeInvalidKeyServer() {
    return Bun.serve({
      port: 0,
      fetch() {
        return new Response(JSON.stringify({ error: "Invalid API key" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
  }

  test("a 401 from /auth/login exits 1 and prints the failure hint", async () => {
    const configDir = makeConfigDir();
    const server = makeInvalidKeyServer();
    const apiUrl = `http://localhost:${server.port}`;

    const result = await runCli(
      ["login", "-k", "sk-fake-bad-key-0000000000000000"],
      configDir,
      apiUrl,
    );
    server.stop(true);
    rmSync(configDir, { recursive: true, force: true });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(HINT_URL);
  });

  test("--debug records the failing step and the real exit code", async () => {
    const configDir = makeConfigDir();
    const server = makeInvalidKeyServer();
    const apiUrl = `http://localhost:${server.port}`;

    const result = await runCli(
      ["--debug", "login", "-k", "sk-fake-bad-key-0000000000000000"],
      configDir,
      apiUrl,
    );
    server.stop(true);

    expect(result.exitCode).toBe(1);
    const logsDir = join(configDir, "logs");
    const logFiles = readdirSync(logsDir);
    expect(logFiles.length).toBe(1);
    const content = readFileSync(join(logsDir, logFiles[0]), "utf8");
    expect(content).toContain("Exit code: 1");
    expect(content).toContain("Failing step: Invalid API key");

    rmSync(configDir, { recursive: true, force: true });
  });
});

describe("--debug records a failing step outside the upload flow (#1259)", () => {
  // `printStepFailure` only feeds the log from the dataset-upload flow. These commands fail
  // through a bare `spinner.fail(...)`, which left the bundle at `Failing step: (none recorded)`.
  // Each family below is a different call site: a command in the auth, dataset and admin groups.
  // The stand-in answers every request with a 500 so the failure is the command's own.
  function makeFailingServer() {
    return Bun.serve({
      port: 0,
      fetch() {
        return new Response(JSON.stringify({ error: "stand-in failure" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
  }

  async function failingStepOf(args: string[]): Promise<{ result: RunResult; log: string }> {
    const configDir = makeConfigDir();
    const server = makeFailingServer();
    try {
      writeConfig(configDir, {
        activeAccount: "alice",
        accounts: {
          alice: {
            apiKey: "sk-fake-failing-step-key-0000000000",
            apiUrl: `http://localhost:${server.port}`,
            username: "alice",
            role: "admin",
          },
        },
      });
      const result = await runCli(
        ["--debug", ...args],
        configDir,
        `http://localhost:${server.port}`,
      );
      const logsDir = join(configDir, "logs");
      const logFiles = readdirSync(logsDir);
      expect(logFiles.length).toBe(1);
      return { result, log: readFileSync(join(logsDir, logFiles[0]), "utf8") };
    } finally {
      server.stop(true);
      rmSync(configDir, { recursive: true, force: true });
    }
  }

  test("auth family: a profile fetch that fails names its step", async () => {
    const { result, log } = await failingStepOf(["auth", "profile"]);
    expect(result.exitCode).toBe(1);
    expect(log).toMatch(/Failing step: Could not fetch your profile: .+/);
    expect(log).not.toContain("(none recorded)");
  });

  test("dataset family: a dataset list that fails names its step", async () => {
    const { result, log } = await failingStepOf(["dataset", "list"]);
    expect(result.exitCode).toBe(1);
    expect(log).toContain("Failing step: Failed to fetch datasets");
  });

  test("admin family: a users listing that fails names its step", async () => {
    // A plain `admin users` listing keeps exit code 0 on failure (admin.ts), so only the step is asserted.
    const { log } = await failingStepOf(["admin", "users"]);
    expect(log).toContain("Failing step: stand-in failure\n");
    expect(log).not.toContain("(none recorded)");
  });

  test("a label that carries a secret is scrubbed before it reaches the log", async () => {
    const configDir = makeConfigDir();
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(
          JSON.stringify({
            error: "denied for dev.person@example.org with Bearer abcdef0123456789",
          }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    try {
      writeConfig(configDir, {
        activeAccount: "alice",
        accounts: {
          alice: {
            apiKey: "sk-fake-failing-step-key-0000000000",
            apiUrl: `http://localhost:${server.port}`,
            username: "alice",
          },
        },
      });
      const result = await runCli(
        ["--debug", "auth", "profile"],
        configDir,
        `http://localhost:${server.port}`,
      );
      expect(result.exitCode).toBe(1);
      const logsDir = join(configDir, "logs");
      const log = readFileSync(join(logsDir, readdirSync(logsDir)[0]), "utf8");
      const step = log.split("\n").find((l) => l.startsWith("Failing step:")) ?? "";
      expect(step).toContain("Could not fetch your profile");
      expect(step).not.toContain("dev.person@example.org");
      expect(step).not.toContain("abcdef0123456789");
    } finally {
      server.stop(true);
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});

describe("failing-step hook on ora (#1259)", () => {
  const DEBUG_LOG_MODULE = JSON.stringify(join(REPO_ROOT, "src/lib/debug-log"));
  const CLI_OUTPUT_MODULE = JSON.stringify(join(REPO_ROOT, "src/lib/cli-output"));

  /** Runs `body` in a fresh Bun process (the hook is process-wide state on ora's prototype). */
  async function runScript(body: string, debug = true): Promise<RunResult & { logs: string[] }> {
    const configDir = makeConfigDir();
    const script = `
      const dbg = await import(${DEBUG_LOG_MODULE});
      const out = await import(${CLI_OUTPUT_MODULE});
      const { default: ora } = await import("ora");
      ${debug ? "dbg.enableDebug();" : ""}
      ${body}
    `;
    try {
      const proc = spawn({
        cmd: ["bun", "-e", script],
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          NEMAR_CONFIG_DIR: configDir,
          TEST_API_URL: UNREACHABLE,
          NEMAR_NO_UPDATE_CHECK: "1",
          NO_COLOR: "1",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      const exitCode = await proc.exited;
      const logsDir = join(configDir, "logs");
      const logs = existsSync(logsDir)
        ? readdirSync(logsDir).map((f) => readFileSync(join(logsDir, f), "utf8"))
        : [];
      return { stdout, stderr, exitCode, logs };
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  }

  const stepLines = (stderr: string) =>
    stderr.split("\n").filter((l) => l.startsWith("[debug] Step:"));

  test("a label with a home path and API keys is scrubbed in the log", async () => {
    const result = await runScript(
      `
      ora({ isSilent: true }).fail(
        "cannot read /Users/jdoe/data/x and /home/jdoe/y and C:\\\\Users\\\\jdoe\\\\z with nm_" + "A".repeat(43) +
          " ghp_" + "b".repeat(30) + " sk-live-" + "c".repeat(20) + " nmo_at_" + "d".repeat(20),
      );
      dbg.writeDebugLogSync(["x"], 1);
      `,
    );
    expect(result.exitCode).toBe(0);
    const step = result.logs[0].split("\n").find((l) => l.startsWith("Failing step:")) ?? "";
    expect(step).toContain("/Users/[user]/data/x");
    expect(step).toContain("/home/[user]/y");
    expect(step).toContain("C:\\Users\\[user]\\z");
    expect(step).not.toContain("jdoe");
    expect(step).not.toMatch(/nm_A|ghp_b|sk-live|nmo_at_d/);
    expect(step).toContain("[redacted]");
  });

  test("after enableDebug(), a fresh spinner's fail is the wrapper (fails if the patch stops applying)", async () => {
    const result = await runScript(
      "console.log(JSON.stringify(Object.getPrototypeOf(ora({ isSilent: true })).fail.name));",
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toBe("recordingFail");
  });

  test("a run without --debug leaves ora's prototype fail untouched and records nothing", async () => {
    const result = await runScript(
      `
      const before = Object.getPrototypeOf(ora({ isSilent: true })).fail;
      ora({ isSilent: true }).fail("quiet failure");
      dbg.recordStep("direct");
      console.log(JSON.stringify({ name: before.name, same: before === Object.getPrototypeOf(ora({ isSilent: true })).fail }));
      console.log(JSON.stringify(dbg.writeDebugLogSync([], 1)));
      `,
      false,
    );
    expect(result.exitCode).toBe(0);
    const [first, second] = result.stdout.trim().split("\n");
    expect(JSON.parse(first)).toEqual({ name: "fail", same: true });
    expect(second).toBe("null");
    expect(result.stderr).not.toContain("Step:");
    expect(result.logs).toEqual([]);
  });

  test("enableDebug() twice, then one spinner.fail, records exactly one step line", async () => {
    const result = await runScript(`dbg.enableDebug(); ora({ isSilent: true }).fail("only once");`);
    expect(result.exitCode).toBe(0);
    expect(stepLines(result.stderr)).toEqual(["[debug] Step: only once"]);
  });

  test("printStepFailure records exactly one step line", async () => {
    const result = await runScript(
      `out.printStepFailure(ora({ isSilent: true }), "Failed to do it", new Error("because"));`,
    );
    expect(result.exitCode).toBe(0);
    expect(stepLines(result.stderr)).toEqual(["[debug] Step: Failed to do it"]);
  });

  test("a color-coded label is stored without the escape codes", async () => {
    const result = await runScript(
      `
      ora({ isSilent: true }).fail("\u001b[31mboom\u001b[39m happened");
      dbg.writeDebugLogSync(["x"], 1);
      `,
    );
    expect(result.exitCode).toBe(0);
    expect(stepLines(result.stderr)).toEqual(["[debug] Step: boom happened"]);
    expect(result.logs.length).toBe(1);
    expect(result.logs[0]).toContain("Failing step: boom happened\n");
    expect(result.logs[0]).not.toContain("\u001b");
  });
});

describe("log rotation (#1256)", () => {
  test("keeps only the 10 most recent debug logs", async () => {
    const configDir = makeConfigDir();
    const logsDir = join(configDir, "logs");
    mkdirSync(logsDir, { recursive: true });

    // Seed 10 pre-existing logs, oldest to newest by name (ISO-prefixed
    // names sort chronologically -- see debug-log.ts's pruneLogsDir).
    for (let i = 0; i < 10; i++) {
      const ms = String(i).padStart(3, "0");
      writeFileSync(join(logsDir, `nemar-2020-01-01T00-00-00-${ms}Z-fake.log`), `seed log ${i}\n`);
    }
    expect(readdirSync(logsDir).length).toBe(10);

    // doctor needs no auth/network and always exits 0 -- a clean, fast way
    // to drive one more real write through the actual entry point.
    const result = await runCli(["--debug", "doctor"], configDir, undefined);
    expect(result.exitCode).toBe(0);

    const remaining = readdirSync(logsDir);
    expect(remaining.length).toBe(10);
    // The very oldest seeded file must be the one pruned.
    expect(remaining).not.toContain("nemar-2020-01-01T00-00-00-000Z-fake.log");
    expect(remaining).toContain("nemar-2020-01-01T00-00-00-009Z-fake.log");
    expect(remaining.some((name) => name.endsWith("-doctor.log"))).toBe(true);

    rmSync(configDir, { recursive: true, force: true });
  });
});
