// CI TIER: unit-pure

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PARITY_CHANGES_ENV_VAR,
  deployedMatch,
  skipUnchangedParity,
} from "./helpers/deployed-dataset-workflows";

const relativePath = ".github/dataset-workflows/example.yml";
const authoringPath = join(import.meta.dir, "..", relativePath);
const current = "name: example\n# live\n";
const older = "name: example\n# older\n";
let scratch: string;
let localPath: string;
let livePath: string;
let originalChanges: string | undefined;

beforeEach(() => {
  originalChanges = process.env[PARITY_CHANGES_ENV_VAR];
  delete process.env[PARITY_CHANGES_ENV_VAR];
  scratch = mkdtempSync(join(tmpdir(), "deployed-workflow-parity-"));
  localPath = join(scratch, "authoring.yml");
  livePath = join(scratch, "live.yml");
  writeFileSync(localPath, older);
  writeFileSync(livePath, current);
});

afterEach(() => {
  if (originalChanges === undefined) delete process.env[PARITY_CHANGES_ENV_VAR];
  else process.env[PARITY_CHANGES_ENV_VAR] = originalChanges;
  rmSync(scratch, { recursive: true, force: true });
});

test.each([undefined, "", "  "])("push parity is strict with %j", (changes) => {
  if (changes !== undefined) process.env[PARITY_CHANGES_ENV_VAR] = changes;
  expect(skipUnchangedParity(authoringPath)).toBe(false);
  expect(deployedMatch(localPath, livePath).ok).toBe(false);
});

test("logs a visible skip for an unchanged authoring path on a PR", () => {
  process.env[PARITY_CHANGES_ENV_VAR] = "[]";
  const warning = spyOn(console, "warn");
  try {
    expect(skipUnchangedParity(authoringPath)).toBe(true);
    expect(warning).toHaveBeenCalledWith(
      `Skipping deployed parity for ${relativePath}: unchanged from the pull request base.`,
    );
  } finally {
    warning.mockRestore();
  }
});

test("a PR with a changed authoring path still compares strictly against live", () => {
  process.env[PARITY_CHANGES_ENV_VAR] = JSON.stringify([relativePath]);
  expect(skipUnchangedParity(authoringPath)).toBe(false);
  expect(deployedMatch(localPath, livePath).ok).toBe(false);
  writeFileSync(localPath, current);
  expect(deployedMatch(localPath, livePath)).toEqual({ ok: true, text: current });
});

test.each(["{}", "abc"])("a malformed change list %j fails instead of skipping", (changes) => {
  process.env[PARITY_CHANGES_ENV_VAR] = changes;
  expect(() => skipUnchangedParity(authoringPath)).toThrow(PARITY_CHANGES_ENV_VAR);
});

test("a mismatch names both files and the first differing line, and gives the supplied remedy", () => {
  const result = deployedMatch(
    localPath,
    livePath,
    "Copy the deployed annex fixture into this repo.",
  );
  expect(result).toEqual({
    ok: false,
    message: [
      `${localPath} differs from ${livePath}.\nFirst difference at line 2:\n`,
      '  authoring: "# older"\n  deployed:  "# live"\n\n',
      "The deploy is a whole-file copy, so any difference is a difference in what runs. ",
      "Copy the deployed annex fixture into this repo.",
    ].join(""),
  });
});

test("a matching decoded string does not hide differing bytes", () => {
  writeFileSync(localPath, Uint8Array.of(0xfe));
  writeFileSync(livePath, Uint8Array.of(0xff));
  expect(deployedMatch(localPath, livePath).ok).toBe(false);
});
