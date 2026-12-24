/**
 * Regression test for #2877: multi-file recording formats (BrainVision .vhdr/.vmrk,
 * NIRx .hdr/.inf) must be counted once per primary anchor file, not once per
 * companion header file, in structuralSummary, while formatCoverage counts every screened header.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTree, structuralSummary } from "../scripts/ci/publication-review-evidence";
import { formatCoverage } from "../shared/identifier-readers";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createMultifileFixture(): { dir: string; head: string; rawPaths: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "nemar-2877-"));
  tempDirs.push(dir);

  writeFileSync(
    join(dir, "dataset_description.json"),
    JSON.stringify({ Name: "Multifile count fixture", BIDSVersion: "1.9.0", License: "CC0" }),
  );
  writeFileSync(join(dir, "README"), "Two BrainVision and one NIRx recording.\n");

  const rawPaths: string[] = [];
  for (const s of ["01", "02"]) {
    const relDir = `sub-${s}/eeg`;
    const base = `sub-${s}_task-rest_eeg`;
    mkdirSync(join(dir, relDir), { recursive: true });
    writeFileSync(
      join(dir, relDir, `${base}.vhdr`),
      `Brain Vision Data Exchange Header File Version 1.0\n\n[Common Infos]\nDataFile=${base}.eeg\nMarkerFile=${base}.vmrk\n`,
    );
    writeFileSync(
      join(dir, relDir, `${base}.vmrk`),
      `Brain Vision Data Exchange Marker File, Version 1.0\n\n[Common Infos]\nDataFile=${base}.eeg\n`,
    );
    writeFileSync(join(dir, relDir, `${base}.eeg`), new Uint8Array(64));
    rawPaths.push(`${relDir}/${base}.vhdr`, `${relDir}/${base}.vmrk`, `${relDir}/${base}.eeg`);
  }

  const nirxDir = "sub-03/nirs";
  const nirxBase = "sub-03_task-rest_nirs";
  mkdirSync(join(dir, nirxDir), { recursive: true });
  writeFileSync(join(dir, nirxDir, `${nirxBase}.hdr`), '[GeneralInfo]\nFileName="sub-03"\n');
  writeFileSync(join(dir, nirxDir, `${nirxBase}.inf`), '[SubjectInfo]\nName=""\n');
  writeFileSync(join(dir, nirxDir, `${nirxBase}.wl1`), "0 0\n");
  writeFileSync(join(dir, nirxDir, `${nirxBase}.wl2`), "0 0\n");
  writeFileSync(join(dir, nirxDir, `${nirxBase}.evt`), "0\t1\n");
  writeFileSync(join(dir, nirxDir, `${nirxBase}.dat`), "0\n");
  rawPaths.push(
    `${nirxDir}/${nirxBase}.hdr`,
    `${nirxDir}/${nirxBase}.inf`,
    `${nirxDir}/${nirxBase}.wl1`,
    `${nirxDir}/${nirxBase}.wl2`,
    `${nirxDir}/${nirxBase}.evt`,
    `${nirxDir}/${nirxBase}.dat`,
  );

  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-qm", "fixture");
  const head = git(dir, "rev-parse", "HEAD");
  return { dir, head, rawPaths };
}

/** A fresh git repo holding the given raw paths (a minimal BIDS root), for targeted cases. */
function createPathsFixture(paths: string[]): { dir: string; head: string } {
  const dir = mkdtempSync(join(tmpdir(), "nemar-2877-"));
  tempDirs.push(dir);
  writeFileSync(
    join(dir, "dataset_description.json"),
    JSON.stringify({ Name: "Split fixture", BIDSVersion: "1.9.0", License: "CC0" }),
  );
  writeFileSync(join(dir, "README"), "Split FIF recordings.\n");
  for (const path of paths) {
    const full = join(dir, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, "header");
  }
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-qm", "fixture");
  return { dir, head: git(dir, "rev-parse", "HEAD") };
}

describe("multi-file recording counts (#2877)", () => {
  test("groups companion files without changing identifier-screen file coverage", async () => {
    const { dir, head, rawPaths } = createMultifileFixture();
    const coverage = formatCoverage(rawPaths);
    expect(coverage.byReader.brainvision).toBe(4);
    expect(coverage.byReader.nirx).toBe(2);

    const summary = structuralSummary(dir, await readTree(dir, head));
    expect(summary.recordings).toBe(3);
    expect(summary.formats).toEqual({ ".vhdr": 2, ".hdr": 1 });
  });
  test("counts BDF, compressed FIF and split FIF without losing orphan headers", async () => {
    const { dir } = createMultifileFixture();
    const paths = [
      "sub-01_task-rest_run-1_eeg.bdf",
      "sub-01_task-rest_run-2_eeg.vmrk",
      "sub-01_task-rest_run-3_meg.fif.gz",
      "sub-01_task-rest_run-4_split-01_meg.fif",
      "sub-01_task-rest_run-4_split-02_meg.fif",
      "sub-01_task-rest_run-5_split-01_meg.fif.gz",
      "sub-01_task-rest_run-5_split-02_meg.fif.gz",
    ].map((name) => `sub-01/eeg/${name}`);
    for (const path of paths) writeFileSync(join(dir, path), "header");
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-qm", "formats");
    const summary = structuralSummary(dir, await readTree(dir, git(dir, "rev-parse", "HEAD")));
    expect(summary.recordings).toBe(8);
    expect(summary.formats).toEqual({
      ".vhdr": 2,
      ".hdr": 1,
      ".bdf": 1,
      ".vmrk": 1,
      ".fif": 1,
      ".fif.gz": 2,
    });
    expect(formatCoverage(paths).byReader).toEqual({ edf: 1, brainvision: 1, fif: 5 });
  });
  test("strips the split entity from the file name only, never a directory named _split", async () => {
    // The split pair lives inside a directory whose name carries `_split-01_`. Stripping that
    // directory segment would leave the real split entities distinct and count two recordings.
    const { dir, head } = createPathsFixture([
      "sub-01/x_split-01_y/sub-01_task-a_split-01_meg.fif",
      "sub-01/x_split-01_y/sub-01_task-a_split-02_meg.fif",
    ]);
    const summary = structuralSummary(dir, await readTree(dir, head));
    expect(summary.recordings).toBe(1);
    expect(summary.formats).toEqual({ ".fif": 1 });
  });
  test("groups a plain FIF and its gzip twin as one recording", async () => {
    const { dir, head } = createPathsFixture([
      "sub-01/meg/sub-01_task-a_meg.fif",
      "sub-01/meg/sub-01_task-a_meg.fif.gz",
    ]);
    const summary = structuralSummary(dir, await readTree(dir, head));
    expect(summary.recordings).toBe(1);
    expect(summary.formats).toEqual({ ".fif": 1 });
  });
});
