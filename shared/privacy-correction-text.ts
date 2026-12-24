/**
 * The sentences a privacy correction writes into a mirror's provenance file and its README
 * (ADR 0085, amendment of 2026-10-06 "A mirror's provenance file keeps the upstream checksums").
 *
 * Shared by the two writers: ADR 0085's git plan (`scripts/scrub/plan/build-git-plan.ts`), which
 * corrects every commit of a published dataset, and the importer's prepare step (ADR 0089), which
 * scrubs a tree before its first push. One spelling, so a dataset corrected by either says the same
 * thing. Fixed words, a date, and for the import attestation counts and reason words; never a file name or value.
 */

/**
 * The provenance file of a dataset that mirrors upstream recordings under `sourcedata/`: a JSON
 * object whose top-level `files` array lists each mirrored file, with the `sha256` of the ORIGINAL
 * upstream file. Those checksums are kept as provenance (ADR 0085).
 */
export const PROVENANCE_PATH = "sourcedata/sourcedata_provenance.json";

/** The README beside it, which gets the same note. */
export const PROVENANCE_README_PATH = "sourcedata/README_sourcedata_provenance.md";

/** The top-level key whose sentence says the checksums describe the files before the correction. */
export const PROVENANCE_NOTE_KEY = "privacy_correction";

export const PROVENANCE_UNCHECKED_KEY = "import_unchecked";

/** Public wording for the first-import attestation, shared by the README and JSON provenance. */
export function uncheckedFifNote(words: ReadonlyMap<string, number>): string {
  const entries = [...words].sort(([a], [b]) => a.localeCompare(b));
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  const reasons = entries.map(([word, count]) => `\`${word}\` x ${count}`).join(", ");
  const recordings = total === 1 ? "recording is" : "recordings are";
  const pronoun = total === 1 ? "it" : "them";
  return `${total} FIF ${recordings} published as OpenNeuro holds ${pronoun}: NEMAR could not read ${pronoun} to check or scrub identifiers (${reasons}).`;
}

/** Append the first-import note with the importer's blank-line separator. */
export function appendUncheckedFifNote(content: Uint8Array, note: string): Uint8Array {
  const appendix = new TextEncoder().encode(`${content.at(-1) === 0x0a ? "" : "\n"}\n${note}\n`);
  const bytes = new Uint8Array(content.length + appendix.length);
  bytes.set(content);
  bytes.set(appendix, content.length);
  return bytes;
}

const FIF_REASON = "`(?:fif-corrupt|fif-person-field-unread)` x [1-9][0-9]*";
const FIF_NOTE = new RegExp(
  `^[1-9][0-9]* FIF (?:recording is|recordings are) published as OpenNeuro holds (it|them): NEMAR could not read \\1 to check or scrub identifiers \\(${FIF_REASON}(?:, ${FIF_REASON})*\\)\\.$`,
  "gm",
);

/** Recognize one exact note at the end, keeping the newline the import ensured before its blank line. */
export function splitUncheckedFifNote(text: string): { rest: string; note: string } | null {
  const matches = text.matchAll(FIF_NOTE);
  const match = matches.next().value;
  if (!match || !matches.next().done) return null;
  const { index } = match;
  const note = match[0];
  if (text.slice(index - 2, index) !== "\n\n" || text.slice(index + note.length) !== "\n") {
    return null;
  }
  const words = new Map<string, number>();
  for (const [, word, count] of note.matchAll(/`([a-z-]+)` x ([0-9]+)/g)) {
    words.set(word as string, Number(count));
  }
  if (uncheckedFifNote(words) !== note) return null;
  return { rest: text.slice(0, index - 1), note };
}

/**
 * What the scrub changed in the files a provenance file describes. There is no value for
 * "nothing", so no sentence can be built that claims a change nobody made. The two `dates`
 * values are the importer's alone (ADR 0091): it sets a new recording's acquisition dates to
 * 1 January, and ADR 0085's correction of published data never does.
 */
export type ProvenanceChange =
  | "scrubbed-in-place"
  | "files-removed"
  | "both"
  | "dates-set"
  | "scrubbed-and-dates-set";

const SCRUBBED_IN_PLACE =
  "identification fields in the headers of the recording files were scrubbed in place";
const DATES_SET =
  "the acquisition dates in the headers of the recording files were set to 1 January of their year";
const ALSO_DATES_SET = "acquisition dates in the headers were set to 1 January of their year";

/** What was done to the recordings' headers, for the two sentences that are not about removal. */
function headerChange(change: Exclude<ProvenanceChange, "files-removed" | "both">): string {
  if (change === "dates-set") return DATES_SET;
  if (change === "scrubbed-and-dates-set") return `${SCRUBBED_IN_PLACE}, and ${ALSO_DATES_SET}`;
  return SCRUBBED_IN_PLACE;
}

/**
 * The `privacy_correction` sentence of the provenance file: what the scrub changed, and what its
 * checksums still describe. It names removed files only when some were removed.
 */
export function provenanceNote(date: string, change: ProvenanceChange): string {
  const removed =
    "files whose names or contents identify a person were removed, with their entries in this file";
  if (change === "files-removed") {
    return `${date}: ${removed}; the remaining checksums describe the original upstream files.`;
  }
  const done = change === "both" ? `${removed}, and ${SCRUBBED_IN_PLACE}` : headerChange(change);
  const copies = change === "dates-set" ? "the copies" : "the scrubbed copies";
  return `${date}: ${done}; the checksums in this file describe the original upstream files, not ${copies} in this dataset.`;
}

/** The note appended to the provenance README, on the same terms as {@link provenanceNote}. */
export function provenanceReadmeNote(date: string, change: ProvenanceChange): string {
  const removed =
    "files that identify a person were removed, with their entries in the provenance file";
  if (change === "files-removed") {
    return `\nPrivacy correction ${date}: ${removed}. The remaining checksums in the provenance file describe the original upstream files.\n`;
  }
  const done = change === "both" ? `${SCRUBBED_IN_PLACE}, and ${removed}` : headerChange(change);
  const copies = change === "dates-set" ? "the copies" : "the scrubbed copies";
  return `\nPrivacy correction ${date}: ${done}. The checksums in the provenance file describe the original upstream files, not ${copies}.\n`;
}
