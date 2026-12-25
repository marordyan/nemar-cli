/** CI TIER: process. Spawns the CLI against a loopback HTTP server. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";

const CLI = join(import.meta.dir, "../src/index.ts");

const refusals = [
  {
    args: ["dataset", "withdraw"],
    code: 1,
    diagnostics: ["Error: provide dataset id(s) or use --all"],
  },
  {
    args: ["fleet", "revalidate"],
    code: 1,
    diagnostics: ["Error: provide a dataset-id, or --all/--prefix"],
  },
  {
    args: ["rework", "annex", "content-recovery", "nm000103"],
    code: 1,
    diagnostics: ["Refusing to touch live dataset(s): nm000103", "--force to override."],
  },
  {
    args: ["rework", "annex", "content-recovery"],
    code: 0,
    diagnostics: ["Name the datasets to act on."],
  },
  {
    args: ["users", "email-preferences", "update"],
    code: 1,
    diagnostics: ["No preferences specified.", "--all <bool>"],
  },
];

for (const { args, code, diagnostics } of refusals) {
  test(`admin ${args.join(" ")} reports its refusal on stderr`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "nemar-admin-refusals-cli-"));
    const requests: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const { pathname, search } = new URL(req.url);
        const request = `${req.method} ${pathname}${search}`;
        requests.push(request);
        if (request === "GET /notices") return Response.json({ notices: [] });
        return new Response(null, { status: 404 });
      },
    });
    try {
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({
          activeAccount: "local",
          accounts: { local: { apiKey: "nm_local-admin-refusals-test" } },
        }),
      );
      const proc = Bun.spawn([process.execPath, "--no-env-file", "run", CLI, "admin", ...args], {
        cwd: dir,
        env: {
          HOME: dir,
          TMPDIR: dir,
          NEMAR_CONFIG_DIR: dir,
          NEMAR_NO_UPDATE_CHECK: "1",
          NO_COLOR: "1",
          [API_URL_OVERRIDE_ENV]: server.url.origin,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exit, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(exit).toBe(code);
      expect(stdout).toBe("");
      for (const diagnostic of diagnostics) {
        expect(stderr).toContain(diagnostic);
      }
      expect(requests).toEqual(["GET /notices"]);
    } finally {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
