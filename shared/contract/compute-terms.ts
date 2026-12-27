/**
 * The compute terms a person accepts when they ask for compute access (epic #2021 phase D1, #2022).
 *
 * `COMPUTE_TERMS_VERSION` is the version a request must name (`accept_terms_version`), and is stored
 * on the account (`users.compute_terms_version`) with the time it was accepted. The terms text is
 * written in phase D5 (#2026); that phase edits this file and nothing else here. The version is a
 * short word of letters, digits and `. _ -` (at most 32 characters), which is exactly what the
 * migration's CHECK allows.
 *
 * `COMPUTE_TERMS_PUBLISHED` means "requests are open". The text itself has been public since 2026-11-23
 * (https://docs.nemar.org/policies/compute-terms/, `Version: 2026-11-23`). While the constant is false, a
 * request in the exact production environment is refused 503 `terms_unpublished`; other environments
 * take requests, so the flow is built and tested before compute opens. Opening compute is the owner's
 * act: one reviewed change sets `COMPUTE_TERMS_VERSION` to the page's `Version:` label and this to true.
 *
 * Re-acceptance when the terms version changes is not designed: an account keeps the version it
 * accepted, and nothing here asks again.
 */

export const COMPUTE_TERMS_VERSION = "2026-11-draft";

export const COMPUTE_TERMS_PUBLISHED = false;

/** The shape a version takes: the migration's CHECK, written as a pattern. */
export const COMPUTE_TERMS_VERSION_RE = /^[0-9A-Za-z._-]{1,32}$/;
