// CI TIER: unit-pure

import { expect, test } from "bun:test";
import { appendUncheckedFifNote, splitUncheckedFifNote } from "../shared/privacy-correction-text";
import { readmeProvenanceStub } from "../shared/standard-edits/readme";

const note =
  "1 FIF recording is published as OpenNeuro holds it: NEMAR could not read it to check or scrub identifiers (`fif-corrupt` x 1).";
const stub =
  "<!-- nemar:provenance -->\n## Provenance\n\nThis dataset is mirrored on NEMAR from OpenNeuro.\n\n- Source: [ds000001](https://openneuro.org/datasets/ds000001)\n";

test.each([
  ["a final newline", "Upstream README\n", "Upstream README\n"],
  ["no final newline", "Upstream README", "Upstream README\n"],
  ["the import stub", readmeProvenanceStub("ds000001", null), stub],
])("first-import attestation bytes with %s", (_name, content, rest) => {
  const expected = `${rest}\n${note}\n`;
  expect(appendUncheckedFifNote(Buffer.from(content), note)).toEqual(
    new Uint8Array(Buffer.from(expected)),
  );
  expect(splitUncheckedFifNote(expected)).toEqual({ rest, note });
});

test("recognizes the exact wording and count for more than one reason", () => {
  const plural =
    "3 FIF recordings are published as OpenNeuro holds them: NEMAR could not read them to check or scrub identifiers (`fif-corrupt` x 2, `fif-person-field-unread` x 1).";
  expect(splitUncheckedFifNote(`Upstream README\n\n${plural}\n`)).toEqual({
    rest: "Upstream README\n",
    note: plural,
  });
});

test.each([
  ["one word changed", `Upstream README\n\n${note.replace("read", "check")}\n`],
  [
    "a reason changed to a path",
    `Upstream README\n\n${note.replace("fif-corrupt", "sub/a.fif")}\n`,
  ],
  ["the note is not at the end", `Upstream README\n\n${note}\n\nMore text.\n`],
  ["two notes", `Upstream README\n\n${note}\n\n${note}\n`],
  ["the final newline is missing", `Upstream README\n\n${note}`],
])("rejects a README when %s", (_name, readme) => {
  expect(splitUncheckedFifNote(readme)).toBeNull();
});
