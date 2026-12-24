/**
 * `pickVersion`, the page bundle's choice of version row for a requested version: a `v`-prefixed
 * or bare request names the row, and anything else (an unknown version, an uppercase `V1.0.0`)
 * falls through to the latest row rather than 404 the whole bundle.
 *
 * CI TIER: unit-pure. Offline: a pure function over literal rows.
 */

import { describe, expect, test } from "bun:test";
import type { DatasetVersionRow } from "../src/services/data-router";
import { pickVersion } from "../src/services/page-bundle";

function row(version: string): DatasetVersionRow {
  return { version, doi: null, created_at: "2026-01-01T00:00:00Z" };
}

// Newest first, as listDatasetVersions returns them.
const rows = [row("2.0.0"), row("1.0.0")];

describe("pickVersion", () => {
  test("a tagged or bare request names its row", () => {
    expect(pickVersion("v1.0.0", rows)).toBe("1.0.0");
    expect(pickVersion("1.0.0", rows)).toBe("1.0.0");
  });

  test("no request and an unknown request fall through to the latest row", () => {
    expect(pickVersion(null, rows)).toBe("2.0.0");
    expect(pickVersion("v9.9.9", rows)).toBe("2.0.0");
  });

  test("an uppercase V1.0.0 is not the 1.0.0 row: it falls through to the latest", () => {
    expect(pickVersion("V1.0.0", rows)).toBe("2.0.0");
  });

  test("no rows, no version", () => {
    expect(pickVersion("v1.0.0", [])).toBeNull();
  });
});
