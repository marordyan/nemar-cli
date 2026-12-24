import { KEY_SET_DIGEST_RE } from "./content-recovery-report.js";

/** Private recording details carried by the prepare attestation. */
export interface ScrubUncheckedRecording {
  path: string;
  key: string | null;
  word: string;
}

export const SCRUB_UNCHECKED_LIMIT = 200;

const ANNEX_KEY = /^[A-Z0-9]+(?:-[a-z][0-9]+)*--[!-~]{1,200}$/;
const WORD = /^[a-z0-9-]{1,40}$/;

export function isScrubUncheckedAnnexKey(key: unknown): key is string {
  return typeof key === "string" && ANNEX_KEY.test(key) && !key.includes("/");
}

/** Validate the attestation on both sides of the import-state callback. */
export function validateScrubUnchecked(body: Record<string, unknown>): string | null {
  const {
    scrub_unchecked: list,
    scrub_unchecked_total: total,
    scrub_unchecked_keys: keys,
    scrub_unchecked_digest: digest,
  } = body;
  if (list === undefined && total === undefined && keys === undefined && digest === undefined) {
    return null;
  }
  if (!Array.isArray(list) || list.length > SCRUB_UNCHECKED_LIMIT) {
    return "scrub_unchecked must be a list of at most 200 recordings";
  }
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < list.length) {
    return "scrub_unchecked_total must be an integer at least as large as the list";
  }
  if ((keys === undefined) !== (digest === undefined)) {
    return "scrub_unchecked_keys and scrub_unchecked_digest must be sent together";
  }
  if (keys !== undefined) {
    if (typeof keys !== "number" || !Number.isSafeInteger(keys) || keys < 1 || keys > total) {
      return "scrub_unchecked_keys must be an integer from 1 to scrub_unchecked_total";
    }
    if (typeof digest !== "string" || !KEY_SET_DIGEST_RE.test(digest)) {
      return "scrub_unchecked_digest must be 64 lower-case hex characters";
    }
  }
  if (keys !== undefined && list.some((entry) => entry?.key === null)) {
    return "scrub_unchecked_keys requires every listed recording to have an annex key";
  }
  if (
    body.stage !== "prepare" ||
    body.status !== "preparing" ||
    body.source !== "openneuro" ||
    typeof body.dataset_id !== "string" ||
    !/^on0[0-9]{5}$/.test(body.dataset_id)
  ) {
    return "scrub_unchecked is only allowed while preparing an OpenNeuro mirror";
  }
  for (const entry of list) {
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      Object.keys(entry).length !== 3
    ) {
      return "scrub_unchecked entries must be recording objects";
    }
    const { path, key, word } = entry;
    if (typeof path !== "string" || path.length < 1 || path.length > 512 || /\p{Cc}/u.test(path)) {
      return "scrub_unchecked paths must have 1 to 512 characters and no control characters";
    }
    if (key !== null && !isScrubUncheckedAnnexKey(key)) {
      return "scrub_unchecked keys must be annex keys or null";
    }
    if (typeof word !== "string" || !WORD.test(word)) {
      return "scrub_unchecked words must have 1 to 40 lower-case letters, digits or hyphens";
    }
  }
  return null;
}
