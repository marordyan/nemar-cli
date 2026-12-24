/**
 * What actually went wrong with an OpenNeuro import (epic #1306, issue #1309).
 *
 * Replaces a two-entry stage->hint map that guessed "possible git-divergence"
 * for every prepare failure and "possible upstream-403/shard-gap" for every copy
 * failure. Between 2026-07-22 and 2026-09-08 every automated import failed, and
 * that map described none of them: the real causes were an expired GitHub PAT, a
 * git-annex bucket uuid collision, a branch-protection ruleset, and a rebase
 * conflict. Meanwhile a human was reading Actions logs and hand-applying the
 * labels this module now derives, so the taxonomy below is transcribed from
 * triage that was already known to be correct -- not invented.
 *
 * ## Classify the message, never the log
 *
 * Input is `import_jobs.last_error` -- the structured message the failing job
 * posted -- and nothing else. Two false positives make whole-log matching
 * actively wrong, both hit while diagnosing this:
 *
 *   - `403` matches apt output on every runner (`Packages [403 kB]`), so any
 *     rule keying on a bare status code classifies healthy setup noise.
 *   - `[openneuro-upstream-inaccessible]` appears in EVERY prepare log, because
 *     the reporting step's own source is echoed by Actions
 *     (`if grep -qF "[openneuro-upstream-inaccessible]" "$log"`). Matching a
 *     whole log for it marks every failure upstream-inaccessible -- the most
 *     likely origin of the misattributed `upstream-403` labels on the existing
 *     tracking issues.
 *
 * ## `unknown` is a real answer
 *
 * A generic roll-up (`terminal: ...`) or a null carries no diagnosis, and the
 * honest classification is `unknown`, routed to `needs-triage` so a person still
 * looks. Guessing is what produced the misleading labels in the first place.
 */

import {
  NEMAR_ANNEX_UUID_CONFLICT_MARKER,
  OPENNEURO_MIRROR_LAG_MARKER,
  OPENNEURO_UPSTREAM_MOVED_MARKER,
} from "../../../shared/import-markers.js";

/** Marker the import CLI emits for an OpenNeuro-side fetch failure. Duplicated
 *  from import-recovery.ts on purpose -- see the note there; importing it would
 *  couple this pure module to the recovery service. */
const UPSTREAM_MARKER = "[openneuro-upstream-inaccessible]";

/** Marker the publish gate emits when the bucket cannot back the tree's data keys
 *  (#1396, ADR 0064). Duplicated from import-openneuro.ts for the same reason as
 *  UPSTREAM_MARKER above: this module stays pure. */
const DATA_UNAVAILABLE_MARKER = "[nemar-data-unavailable]";

/** Marker the import's identifier scrub puts in front of a refusal (ADR 0089). Duplicated from
 *  `src/lib/import-markers.ts` for the same reason, and pinned to it by a test. */
const IDENTIFIER_SCRUB_MARKER = "[nemar-identifier-scrub]";

export type ImportFailureCause =
  | "upstream_inaccessible"
  | "data_unavailable"
  | "identifier_scrub"
  | "mirror_lag"
  | "upstream_moved"
  | "auth_invalid"
  | "annex_uuid_conflict"
  | "branch_protection"
  | "git_divergence"
  | "bids_validation"
  | "rate_limit"
  | "timeout"
  | "unknown";

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A rule that matches one marker literally: `[` and `]` are a character class in a regex. */
function literalMatch(marker: string): RegExp {
  return new RegExp(escapeRegExp(marker));
}

export interface ClassifiedImportFailure {
  cause: ImportFailureCause;
  /** Label applied to the tracking issue on nemarDatasets/.github. */
  label: string;
  /** One sentence naming the cause and what to do about it. */
  summary: string;
}

/**
 * Ordered rules, first match wins. Order matters where messages can overlap: the
 * upstream marker is checked first because it is an explicit, deliberate signal
 * from the CLI, and `timeout` is checked last because "cancelled" appears in
 * cascading messages from other causes.
 */
const RULES: {
  cause: Exclude<ImportFailureCause, "unknown">;
  label: string;
  summary: string;
  match: RegExp;
}[] = [
  {
    cause: "upstream_inaccessible",
    label: "upstream-inaccessible",
    summary:
      "OpenNeuro's own objects could not be fetched. Verify with an anonymous ranged GET before assuming it is still true -- this has resolved upstream before without notice.",
    // Literal marker, escaped: [ ] are a character class in a regex.
    match: /\[openneuro-upstream-inaccessible\]/,
  },
  {
    // After upstream_inaccessible, which is the more specific claim: that one says
    // OpenNeuro will not serve the bytes, this one says only that our bucket does
    // not have them. Before everything else, because the gate's own message is
    // long and could brush a generic pattern.
    cause: "data_unavailable",
    label: "data-unavailable",
    summary:
      "NEMAR's bucket has no object for some of the keys this dataset's tree names, so it was not published (ADR 0064 withdraws a dataset below 90% of its data keys). This does NOT yet say the content is gone upstream: run `nemar admin rework annex content-recovery <id>` to find out, per key, whether any recorded source is still readable.",
    match: /\[nemar-data-unavailable\]/,
  },
  {
    // After upstream_inaccessible: a header read that OpenNeuro refused carries both markers, and
    // the upstream one is the more useful claim there. A refusal of the scrub is deterministic
    // for the same upstream content, so a retry alone does not clear it.
    cause: "identifier_scrub",
    label: "identifier-scrub",
    summary:
      "The import's identifier scrub refused before anything was copied or pushed (ADR 0089). The word after `refused:` says why: a recording header it could not read, an upstream object that is not the content its key names, recordings to scrub over the bound (re-run on a host that can move them, with --normalize-max-gb), or a dataset NEMAR already holds unscrubbed, which ADR 0085's procedure corrects rather than a re-import.",
    match: /\[nemar-identifier-scrub\]/,
  },
  {
    // The tag pin's refusals (ADR 0111 decision 10). Both are deliberate signals the CLI prints
    // before Step 2 (mirror lag) or before any reset or push (upstream moved), so nothing else in
    // the message can be more specific.
    cause: "mirror_lag",
    label: "mirror-lag",
    summary:
      "The upstream snapshot tag being imported is not on OpenNeuro's GitHub mirror yet, or OpenNeuro could not say which tag is its latest, so the import refused before creating anything (ADR 0111). This is usually minutes of lag after a new snapshot. The retry engine retries it and parks it as `mirror_lag` once its 14-day window has passed; a tag still missing then needs OpenNeuro to push it to github.com/OpenNeuroDatasets/<ds>.",
    match: literalMatch(OPENNEURO_MIRROR_LAG_MARKER),
  },
  {
    cause: "upstream_moved",
    label: "upstream-moved",
    summary:
      "The dataset has released a version that mirrors one upstream tag, and the import was at another. A released mirror moves to a newer snapshot through an upstream re-pull (ADR 0111), never by re-importing, so nothing was reset, copied or pushed. To repair the released version's data at the tag it mirrors, run the command the refusal line names, `nemar admin import openneuro <ds> --tag <recorded tag>`, which passes the guard; the retry engine dispatches no tag, so it never does this by itself.",
    match: literalMatch(OPENNEURO_UPSTREAM_MOVED_MARKER),
  },
  {
    cause: "auth_invalid",
    label: "auth-invalid",
    summary:
      "GitHub rejected the credential. NEMAR_GITHUB_PAT (repo secret on nemarDatasets/.github) is expired, revoked, or lacks Contents: write.",
    match: /Invalid username or token|Authentication failed for|^git-auth-invalid$/i,
  },
  {
    cause: "annex_uuid_conflict",
    label: "annex-uuid-conflict",
    summary:
      "The S3 prefix carries an annex-uuid that the dataset's git-annex branch does not record as nemar-s3. Prepare adopts an orphaned marker automatically. For a remaining conflict, delete nothing and adopt the marker by hand as the refusal describes, or reconcile per nemarOrg/nemar-cli#1320. Once reconciled, an operator restarts the import by hand (`nemar admin import retry <id>`, then `nemar admin import openneuro <ds>`).",
    // git-annex's own wording, from before the preflight existed, and the preflight's marker.
    match: new RegExp(
      `annex-uuid file indicates it is used by a different special remote|${escapeRegExp(NEMAR_ANNEX_UUID_CONFLICT_MARKER)}`,
      "i",
    ),
  },
  {
    cause: "branch_protection",
    label: "branch-protection",
    summary:
      "A branch-protection ruleset on the published dataset repo rejected the push. See nemarOrg/nemar-cli#998.",
    // Only the two GH0xx codes that actually mean protection: GH006 (protected
    // branch update failed) and GH013 (repository rule violations). A bare
    // `GH0\d{2}` would also swallow GH001/GH002 (file too large), GH003
    // (force-push refused) and GH007 (private email blocked), none of which is a
    // protection rule -- and each would then be handed the summary below, which
    // would send triage to the wrong issue entirely.
    match: /GH0(?:06|13):|Repository rule violations|protected branch|^git-branch-protection$/i,
  },
  {
    cause: "git_divergence",
    label: "git-divergence",
    summary:
      "The dataset repo's main has diverged from the import's history and auto-rebase failed. Needs a human to reconcile the two histories.",
    match: /diverging commits|auto-rebase failed|^git-divergence$/i,
  },
  {
    cause: "bids_validation",
    label: "bids-validation",
    summary: "The dataset failed BIDS validation. This is a data problem, not a pipeline problem.",
    match: /bids-validator|BIDS validation failed/i,
  },
  {
    cause: "rate_limit",
    label: "rate-limit",
    summary:
      "GitHub rate-limited the run. Retrying later is usually sufficient; a burst of dispatches is the usual trigger.",
    match: /secondary rate limit|API rate limit exceeded|^github-rate-limit$/i,
  },
  {
    cause: "timeout",
    label: "timeout",
    summary:
      "The job hit its time limit or was cancelled. Large datasets may need sharding or a longer window.",
    match: /timed out|exceeded the maximum execution time|The job was cancelled|^prepare-timeout$/i,
  },
];

const UNKNOWN: ClassifiedImportFailure = {
  cause: "unknown",
  label: "needs-triage",
  summary:
    "No cause could be determined from the reported error. Open the workflow run to classify it by hand.",
};

/**
 * Classify a failure from its structured error message.
 *
 * `stage` is accepted for call-site symmetry and future stage-specific rules but
 * is deliberately NOT used to infer a cause: inferring from stage alone is what
 * the old STAGE_HINTS map did, and it was wrong for every failure it ever
 * described.
 */
export function classifyImportFailure(args: {
  stage: string;
  lastError: string | null | undefined;
}): ClassifiedImportFailure {
  const message = args.lastError?.trim().replace(/^prepare-failure:\s*/i, "");
  if (!message) return UNKNOWN;
  for (const rule of RULES) {
    if (rule.match.test(message)) {
      return { cause: rule.cause, label: rule.label, summary: rule.summary };
    }
  }
  return UNKNOWN;
}

/** Every label this module can apply, for the label-provisioning checklist. */
export const IMPORT_FAILURE_CAUSE_LABELS: string[] = [...RULES.map((r) => r.label), UNKNOWN.label];

/**
 * The private copy above, exposed so a test can assert it still equals
 * `OPENNEURO_UPSTREAM_MARKER` in import-recovery.ts. Duplicating the literal keeps
 * this module pure, but a drift between the copies would be silent -- upstream
 * failures would quietly start classifying as `unknown` -- so the copies are pinned
 * together in import-failure-cause.test.ts rather than merely hoped to match.
 */
export const IMPORT_UPSTREAM_MARKER_FOR_CLASSIFY = UPSTREAM_MARKER;

/**
 * Same arrangement for the data-availability marker (#1396): pinned against
 * `DATA_AVAILABILITY_MARKER` in import-openneuro.ts by a test, because a drift
 * here is silent in the same way -- a publish-gate failure would go back to
 * classifying as `unknown` with no label, which is the gap this closed.
 */
export const IMPORT_DATA_UNAVAILABLE_MARKER_FOR_CLASSIFY = DATA_UNAVAILABLE_MARKER;

/** The scrub's marker, exposed for the same pin (ADR 0089). */
export const IMPORT_IDENTIFIER_SCRUB_MARKER_FOR_CLASSIFY = IDENTIFIER_SCRUB_MARKER;

/**
 * The scrub's refusal words a retry cannot clear (ADR 0089): the bytes to move are over the bound,
 * the dataset already holds an unscrubbed original, a key the tools cannot follow, or a scrub that
 * could not be proven. A person acts on each; re-dispatching the import only repeats the refusal.
 * The other words (a header that could not be read, an upload that failed, an upstream object that
 * is not its key) can clear on their own. Pinned to the CLI's word list by a test.
 */
export const DETERMINISTIC_SCRUB_REFUSALS: readonly string[] = [
  "bound-exceeded",
  "already-imported-unscrubbed",
  "unsupported-key-backend",
  "old-key-still-named",
  "scrub-unverified",
  "retire-failed",
];

/** True when `last_error` is a scrub refusal whose word is one a retry cannot clear. */
export function isDeterministicScrubRefusal(lastError: string | null | undefined): boolean {
  const m = /\[nemar-identifier-scrub\] refused: ([a-z-]+)/.exec(lastError ?? "");
  return m !== null && DETERMINISTIC_SCRUB_REFUSALS.includes(m[1] as string);
}
