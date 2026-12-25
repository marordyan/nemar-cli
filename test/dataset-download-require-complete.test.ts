/**
 * CI TIER: process
 *
 * "Availability is reported, never a precondition for serving": missing bytes
 * leave a partial download, while an infrastructure failure always fails the run.
 */

import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PUBLISHED_FILE_MISSING_ERROR } from "../shared/contract/data-plane";
import { startIsolatedCli } from "./helpers/isolated-cli";

const ID = "nm000281";
const VERSION = "v1.0.3";
const VERSION_PATH = `/data/${ID}/${VERSION}`;
const RECORDING_PATH = "sub-01/eeg/sub-01_task-rest_eeg.set";
const METADATA = [
  { path: "dataset_description.json", body: '{"Name":"Example"}' },
  { path: "participants.tsv", body: "participant_id\nsub-01\n" },
];
const TIMEOUT_MS = 60_000;

async function download(recordingStatus: 502 | 503, flags: string[] = []) {
  const out = mkdtempSync(join(tmpdir(), "nemar-require-complete-"));
  try {
    let apiUrl: string;
    const cli = startIsolatedCli((req) => {
      if (req.method !== "GET") return new Response(null, { status: 405 });
      if (req.path === `/data/${ID}`) {
        return Response.json({ dataset_id: ID, latest: VERSION, versions: [{ version: VERSION }] });
      }
      if (req.path === `${VERSION_PATH}/manifest.json`) {
        const entries = [
          ...METADATA.map(({ path, body }) => ({
            path,
            size: Buffer.byteLength(body),
            checksum_algorithm: "git",
          })),
          { path: RECORDING_PATH, size: 12, checksum_algorithm: "SHA256E" },
        ];
        return Response.json(
          entries.map((entry) => ({
            ...entry,
            bytes_url: `${apiUrl}${VERSION_PATH}/${entry.path}`,
          })),
        );
      }
      if (req.path === `${VERSION_PATH}/${RECORDING_PATH}`) {
        return recordingStatus === 502
          ? Response.json({ error: PUBLISHED_FILE_MISSING_ERROR }, { status: 502 })
          : new Response("Service Unavailable", { status: 503 });
      }
      const file = METADATA.find(({ path }) => req.path === `${VERSION_PATH}/${path}`);
      return file ? new Response(file.body) : new Response(null, { status: 404 });
    });
    try {
      const config = JSON.parse(
        readFileSync(join(cli.env().NEMAR_CONFIG_DIR as string, "config.json"), "utf8"),
      );
      apiUrl = config.accounts.root.apiUrl;
      const run = await cli.run(["dataset", "download", ID, "--http", "-o", out, ...flags]);
      for (const { path, body } of METADATA)
        expect(readFileSync(join(out, path), "utf8")).toBe(body);
      const recordingRequests = cli.requests.filter(
        ({ path }) => path === `${VERSION_PATH}/${RECORDING_PATH}`,
      ).length;
      return { ...run, recordingRequests };
    } finally {
      cli.stop();
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

test(
  "missing published bytes are reported and the partial download succeeds",
  async () => {
    const run = await download(502);
    expect(run.exitCode).toBe(0);
    expect(`${run.stdout}${run.stderr}`).toContain(RECORDING_PATH);
  },
  TIMEOUT_MS,
);

test(
  "--require-complete fails the same partial download",
  async () => {
    expect((await download(502, ["--require-complete"])).exitCode).toBe(1);
  },
  TIMEOUT_MS,
);

test(
  "a 503 is retried and fails the download without --require-complete",
  async () => {
    const run = await download(503);
    expect(run.exitCode).toBe(1);
    expect(run.recordingRequests).toBe(3);
  },
  TIMEOUT_MS,
);
