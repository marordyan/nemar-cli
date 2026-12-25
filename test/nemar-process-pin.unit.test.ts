import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkoutDir, checkoutHead, pinnedCopies, readPin } from "./helpers/nemar-process-pin";

const root = join(import.meta.dir, "..");
const pin = readPin();
const copies = Object.values(pin.copies);

test("the nemar-process pin names one commit and all four copies", () => {
  expect(pin.ref).toMatch(/^[0-9a-f]{40}$/i);
  expect(Object.keys(pin.copies).sort()).toEqual([
    "exec_template",
    "observation_daily",
    "observation_quick",
    "observation_schema",
  ]);
});

for (const { copy, bytes, sha256 } of copies) {
  test(`${copy} matches its pinned size and SHA-256`, () => {
    const local = readFileSync(join(root, copy));
    expect(local.byteLength).toBe(bytes);
    expect(createHash("sha256").update(local).digest("hex")).toBe(sha256);
  });
}

const dir = checkoutDir();
const held = pinnedCopies(dir, pin.ref, copies);
const required = process.env.NEMAR_REQUIRE_PROCESS_PIN === "1";

if (required && dir) {
  test("the required nemar-process checkout has HEAD at the pin", () => {
    expect(checkoutHead(dir)).toBe(pin.ref);
  });
}
if (!held.ok && !required) {
  console.log(`[nemar-process pin] byte comparison skipped: ${held.reason}`);
}

test.skipIf(!held.ok && !required)(
  "each vendored copy equals the blob at the nemar-process pin",
  () => {
    if (!held.ok) {
      throw new Error(
        `NEMAR_REQUIRE_PROCESS_PIN=1 needs NEMAR_PROCESS_DIR with ${pin.ref}: ${held.reason}`,
      );
    }
    for (const { copy, source } of copies) {
      expect(held.blobs.get(source)?.equals(readFileSync(join(root, copy))), copy).toBe(true);
    }
  },
);
