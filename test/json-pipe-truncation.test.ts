/**
 * Regression test for #2879: CLI JSON output must not truncate
 * at 64 KiB when stdout is a pipe, and early reader close (`EPIPE`)
 * must exit 0 quietly.
 *
 * CI TIER: process. Spawns real CLI child processes writing >1 MiB JSON
 * through real OS pipes against a loopback Bun.serve({ port: 0 }) stand-in.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function makeTestDatasets() {
  return Array.from({ length: 200 }, (_, i) => ({
    id: `nm${String(1000 + i).padStart(6, "0")}`,
    name: `Dataset ${i} `.repeat(10),
    description: "A".repeat(8000),
    modality: "eeg",
    status: "active",
    visibility: "private",
    subjects_count: 10,
    size_bytes: 1024,
    created_at: "2025-01-01T00:00:00Z",
  }));
}

function makeConfigDir(apiUrl: string): string {
  const cfgDir = mkdtempSync(join(tmpdir(), "nemar-2879-"));
  writeFileSync(
    join(cfgDir, "config.json"),
    JSON.stringify({
      version: 2,
      activeAccount: "test",
      accounts: { test: { apiUrl, apiKey: "placeholder-key" } },
    }),
  );
  return cfgDir;
}

describe("shared JSON writer over a pipe (#2879)", () => {
  for (const spec of [
    { command: ["dataset", "list", "-n", "200"], expectedExit: 0 },
    { command: ["dataset", "status", "nm099999"], expectedExit: 0 },
    { command: ["dataset", "search", "eeg", "--limit", "200"], expectedExit: 0 },
    { command: ["admin", "dataset", "reindex", "nm099999"], expectedExit: 1 },
  ])
    test(`${spec.command.join(" ")} writes a complete document over 200 KiB (exit ${spec.expectedExit})`, async () => {
      const datasets = makeTestDatasets();
      const largeError = "E".repeat(2 * 1024 * 1024);

      const server = Bun.serve({
        port: 0,
        fetch(request) {
          const pathname = new URL(request.url).pathname;
          if (pathname === "/notices") return Response.json({ notices: [] });
          if (pathname === "/admin/datasets/nm099999/reindex") {
            return Response.json({
              dataset_id: "nm099999",
              enrichment: { status: "failed", error: largeError },
              sync: { status: "ok" },
            });
          }
          if (pathname === "/datasets/search")
            return Response.json({ results: datasets, count: 200 });
          if (pathname === "/datasets/nm099999") {
            return Response.json({
              dataset: { ...datasets[0], description: "A".repeat(2 * 1024 * 1024) },
            });
          }
          return Response.json({ datasets, total_count: 200, count: 200, query: "eeg" });
        },
      });
      const cfgDir = makeConfigDir(`http://127.0.0.1:${server.port}`);

      try {
        const proc = Bun.spawn(
          [process.execPath, "run", "src/index.ts", ...spec.command, "--json"],
          {
            cwd: join(import.meta.dir, ".."),
            env: {
              PATH: process.env.PATH ?? "",
              HOME: cfgDir,
              NEMAR_CONFIG_DIR: cfgDir,
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        // A slow downstream reader must not truncate output even when the command calls process.exit(1).
        await Bun.sleep(1000);
        const [stdout, stderr] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        const exitCode = await proc.exited;

        expect(exitCode, stderr + stdout.slice(0, 200)).toBe(spec.expectedExit);
        expect(stdout.length).toBeGreaterThan(200 * 1024);
        const parsed = JSON.parse(stdout) as Record<string, unknown>;
        if (spec.command[0] === "admin") {
          expect((parsed.enrichment as { status: string; error: string }).error).toBe(largeError);
        } else if (spec.command[1] === "status") {
          expect(parsed.description).toBe("A".repeat(2 * 1024 * 1024));
        } else if (spec.command[1] === "search") {
          expect(parsed.results as unknown[]).toHaveLength(200);
        } else {
          expect(parsed.datasets).toEqual(datasets);
        }
      } finally {
        server.stop(true);
        rmSync(cfgDir, { recursive: true, force: true });
      }
    }, 30_000);

  test("dataset list --json exits 0 without EPIPE or stack trace when the pipe reader closes early", async () => {
    const datasets = makeTestDatasets();
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname === "/notices") return Response.json({ notices: [] });
        return Response.json({ datasets, total_count: 200, count: 200 });
      },
    });
    const cfgDir = makeConfigDir(`http://127.0.0.1:${server.port}`);

    try {
      const direct = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
            const child = Bun.spawn([process.execPath, "run", "src/index.ts", "dataset", "list", "-n", "200", "--json"], {
              stdout: "pipe",
              stderr: "pipe",
              env: process.env,
            });
            const reader = child.stdout.getReader();
            let got = 0;
            while (got < 100) {
              const { value, done } = await reader.read();
              if (done) break;
              got += value.byteLength;
            }
            await reader.cancel();
            const stderr = await new Response(child.stderr).text();
            const code = await child.exited;
            process.stdout.write(JSON.stringify({ got, code, stderr }));
          `,
        ],
        {
          cwd: join(import.meta.dir, ".."),
          env: {
            PATH: process.env.PATH ?? "",
            HOME: cfgDir,
            NEMAR_CONFIG_DIR: cfgDir,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const report = JSON.parse(await new Response(direct.stdout).text()) as {
        got: number;
        code: number;
        stderr: string;
      };
      expect(await direct.exited).toBe(0);
      expect(report.got).toBeGreaterThanOrEqual(100);
      expect(report.code, report.stderr).toBe(0);
      expect(report.stderr).not.toMatch(/EPIPE|broken pipe|Error|\bat\s+\S+/i);
    } finally {
      server.stop(true);
      rmSync(cfgDir, { recursive: true, force: true });
    }
  }, 30_000);

  for (const serialized of [false, true])
    test(`a caller can exit nonzero after writing (serialized: ${serialized})`, async () => {
      const proc = Bun.spawn(
        [
          process.execPath,
          "-e",
          serialized
            ? 'import { writeJsonText } from "./src/lib/json-output.ts"; await writeJsonText(JSON.stringify({value: "x".repeat(2 * 1024 * 1024)}) + "\\n"); process.exit(2);'
            : 'import { writeJson } from "./src/lib/json-output.ts"; await writeJson({value: "x".repeat(2 * 1024 * 1024)}); process.exit(2);',
        ],
        {
          cwd: join(import.meta.dir, ".."),
          env: { PATH: process.env.PATH ?? "" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      await Bun.sleep(1000);
      const stdout = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(2);
      expect(JSON.parse(stdout).value).toBe("x".repeat(2 * 1024 * 1024));
    });

  test("writeJsonText still rejects on non-EPIPE write errors", async () => {
    const proc = Bun.spawn(
      [
        process.execPath,
        "-e",
        'import { closeSync } from "node:fs"; import { writeJsonText } from "./src/lib/json-output.ts"; closeSync(1); try { await writeJsonText("{\\"ok\\":true}\\n"); process.exit(0); } catch (err) { process.stderr.write(String((err as { code?: string }).code ?? err)); process.exit(3); }',
      ],
      {
        cwd: join(import.meta.dir, ".."),
        env: { PATH: process.env.PATH ?? "" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(exitCode).toBe(3);
    expect(stderr.length).toBeGreaterThan(0);
  });
});
