/**
 * `remote.log` as `shared/annex-remote-log.ts` reads and extends it, in both directions a dataset moves
 * (ADR 0194): a line for the new place that wins, and two places under one date, which nothing can choose
 * between. What git-annex makes of the same lines is in `promotion-cli.test.ts` and `storage-migrate-cli.test.ts`.
 *
 * CI TIER: unit-pure. Offline.
 */

import { describe, expect, test } from "bun:test";
import {
  moveRecordedRemote,
  placeIsAmbiguous,
  remoteLogFields,
} from "../shared/annex-remote-log.js";
import { migrationRoots, promotionRoots } from "../shared/storage-location.js";

const ID = "nm000132";
const UUID = "11111111-2222-4333-8444-555555555555";
const line = (prefix: string, at: string, uuid = UUID) =>
  `${uuid} bucket=nemar fileprefix=${prefix} name=nemar-s3 publicurl=https://x.example/${prefix.replace(/\/$/, "")} type=S3 timestamp=${at}\n`;
const PUBLIC = `${ID}/objects/`;
const STAGED = `prepublish/${ID}/objects/`;

describe("a remote is moved by one later line", () => {
  test.each([
    ["published", STAGED, PUBLIC, promotionRoots(ID).destination],
    ["moved to prepublish/", PUBLIC, STAGED, migrationRoots(ID).destination],
    ["moved back", STAGED, PUBLIC, migrationRoots(ID).source],
  ])("%s", (_what, from, to, root) => {
    const log = line(from, "1790000000.5s");
    const move = moveRecordedRemote(log, "nemar-s3", UUID, root, 1_700_000_000);
    if (move.kind !== "moved") throw new Error(move.kind);
    expect(move.log).toBe(log + line(to, "1790000001s"));
    expect(placeIsAmbiguous(move.log, UUID)).toBe(false);
    expect(moveRecordedRemote(move.log, "nemar-s3", UUID, root, 1_900_000_000).kind).toBe(
      "current",
    );
  });
});

describe("two places under one date", () => {
  test.each([
    [line(PUBLIC, "1790000000s") + line(STAGED, "1790000000s"), true],
    [line(STAGED, "1790000000s") + line(PUBLIC, "1790000000s"), true],
    // One later line settles it, wherever it is written.
    [
      line(PUBLIC, "1790000000s") + line(STAGED, "1790000000s") + line(PUBLIC, "1790000001s"),
      false,
    ],
    [
      line(PUBLIC, "1790000001s") + line(PUBLIC, "1790000000s") + line(STAGED, "1790000000s"),
      false,
    ],
    // The same place twice, and another remote's line, say nothing of two places.
    [line(PUBLIC, "1790000000s") + line(PUBLIC, "1790000000s"), false],
    [line(PUBLIC, "1790000000s") + line(STAGED, "1790000000s", UUID.replace("1", "9")), false],
    ["", false],
  ])("%#", (log, ambiguous) => {
    expect(placeIsAmbiguous(log, UUID)).toBe(ambiguous);
    if (!ambiguous && log !== "") {
      expect(remoteLogFields(log, UUID)?.get("fileprefix")).toBe(PUBLIC);
    }
  });
});
