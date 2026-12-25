import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import pin from "../fixtures/nemar-process-pin.json";

export function readPin() {
  return pin;
}

export function checkoutDir(): string | undefined {
  return process.env.NEMAR_PROCESS_DIR || process.env.NEMAR_PROCESS_OBSERVATION_DIR;
}

/** Git run against a nemar-process checkout: never fetching a missing object, and bounded in time. */
function git(dir: string, args: string[], input?: string) {
  return spawnSync("git", ["-C", dir, ...args], {
    input,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 20_000,
    // A sparse CI checkout is a partial clone: without this, asking for an object it lacks fetches it
    // from GitHub, one round trip per file (the 5-second timeout of #2375's first CI run).
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  });
}

export function checkoutHead(dir: string): string {
  const result = git(dir, ["rev-parse", "--verify", "HEAD"]);
  if (result.status !== 0 || result.stdout === null) {
    throw new Error("Cannot read HEAD of the NEMAR_PROCESS_DIR checkout");
  }
  return result.stdout.toString("utf8").trim();
}

/**
 * The pinned nemar-process files the fixture copies, read from a checkout in one `git cat-file --batch`,
 * or why they cannot be read: the checkout is absent, lacks the pinned commit, or lacks a blob.
 */
export function pinnedCopies(
  dir: string | undefined,
  commit: string,
  files: readonly { source: string }[],
): { ok: true; blobs: Map<string, Buffer> } | { ok: false; reason: string } {
  if (dir === undefined || dir === "") return { ok: false, reason: "NEMAR_PROCESS_DIR is not set" };
  if (!existsSync(dir)) return { ok: false, reason: `NEMAR_PROCESS_DIR ${dir} does not exist` };
  if (git(dir, ["cat-file", "-e", `${commit}^{commit}`]).status !== 0) {
    return { ok: false, reason: `the checkout does not hold ${commit.slice(0, 8)}` };
  }
  const specs = files.map((f) => `${commit}:${f.source}`);
  const read = git(dir, ["cat-file", "--batch"], `${specs.join("\n")}\n`);
  if (read.status !== 0 || read.stdout === null) {
    return {
      ok: false,
      reason: `git cat-file --batch failed (${read.error?.message ?? read.status})`,
    };
  }
  const out = read.stdout as Buffer;
  const blobs = new Map<string, Buffer>();
  let at = 0;
  for (const [i, spec] of specs.entries()) {
    const eol = out.indexOf(0x0a, at);
    const header = out.subarray(at, eol).toString("utf8");
    if (header.endsWith(" missing")) {
      return { ok: false, reason: `the checkout lacks ${spec.slice(commit.length + 1)}` };
    }
    const size = Number(header.split(" ")[2]);
    blobs.set(files[i].source, out.subarray(eol + 1, eol + 1 + size));
    at = eol + 1 + size + 1;
  }
  return { ok: true, blobs };
}
