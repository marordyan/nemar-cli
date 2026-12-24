/**
 * Drift check between `shared/contract/account-copy.ts` and the website's
 * transcription of it (#1268, ADR 0045; nemarOrg/website#310).
 *
 * The two repos share no package, so the website's `src/lib/account-copy.ts` is
 * a copy of this contract rather than an import of it. A copy with nothing
 * watching it is a fork with a delay, which is what this test exists to
 * prevent. Shared keys must carry the same string on both sides. See the ADR
 * "Cross-repo parity compares pre-release branches, never `main`" for when
 * a shared key can be reported as pending and when a release requires it.
 *
 * **It reads the website file as TEXT, and does not import it.** A dynamic
 * import would drag that repo's module graph (astro, vite-resolved specifiers)
 * in for a table of string constants and would fail for reasons that have
 * nothing to do with drift. Text extraction has one requirement in exchange,
 * documented in account-copy.ts and enforced below: every value is a plain
 * string literal.
 *
 * **The extractor is proved on THIS file, which is the same shape.** A
 * developer running the suite may have no website checkout at all, so the
 * reader that will be pointed at a file they cannot see is first pointed at one
 * they can — and those assertions run either way.
 *
 * **CI IS THE POINT, and it used to be excluded from it.** This block ended in
 * an early `return` when no website checkout was found, so the parity claim was
 * enforced on developer machines and nowhere else — a green required check that
 * had never once compared the two files. The `unit-pure` job now sparse-checks
 * out `nemarOrg/website`'s `src/lib/account-copy.ts` (public, no token) and
 * names it in `NEMAR_WEBSITE_ACCOUNT_COPY`.
 *
 * The website path is resolved in two ways:
 *
 *   `NEMAR_WEBSITE_ACCOUNT_COPY` set   that path IS the contract. A file that
 *                                      is not there FAILS, naming the path and
 *                                      the variable — because the only way to
 *                                      reach it is a checkout step that broke,
 *                                      and a silent skip would hand the check
 *                                      straight back to nobody.
 *   unset                              search the sibling checkouts a developer
 *                                      is likely to have. Without a checkout,
 *                                      ordinary local runs report a skip and
 *                                      strict runs fail.
 *
 * The website's own `test/account-copy-drift.test.ts` is the mirror image of
 * this file, and is getting the same treatment via `NEMAR_CLI_ACCOUNT_COPY`.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { ACCOUNT_COPY } from "../shared/contract/account-copy.js";
import { COLLABORATOR_ATTESTATION_VERSION } from "../shared/contract/collaborators.js";
import {
  COMPUTE_PURPOSE_MAX_CHARS,
  COMPUTE_PURPOSE_MIN_CHARS,
} from "../shared/contract/compute-access.js";
import { IDENTITY_CONFLICT_MESSAGES } from "../shared/contract/identity.js";
import {
  UPLOAD_ACCESS_WHY_MAX_CHARS,
  UPLOAD_ACCESS_WHY_MIN_CHARS,
} from "../shared/contract/user.js";

const REPO_ROOT = join(import.meta.dir, "..");
const CONTRACT_PATH = "shared/contract/account-copy.ts";
const CONTRACT_FILE = join(REPO_ROOT, CONTRACT_PATH);
const DEV_COPY = `origin/dev:${CONTRACT_PATH}`;
function isStrict(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.GITHUB_BASE_REF === "main" || env.NEMAR_ACCOUNT_COPY_STRICT === "1";
}

const STRICT = isStrict(process.env);

/**
 * Where a website checkout is expected to sit relative to this one.
 *
 * Both repos live under one parent directory, and this repo is often a
 * WORKTREE (`account-tiers-phase8/`, `epic-account-tiers/`, ...) rather than
 * `nemar-cli/` itself — so the search is one level up from the repo root
 * whatever the root is called.
 *
 * Only consulted when {@link WEBSITE_ENV_VAR} is unset; CI names the file
 * outright rather than hoping it landed somewhere on this list.
 */
const WEBSITE_CANDIDATES = [
  join(REPO_ROOT, "..", "website", "src", "lib", "account-copy.ts"),
  join(REPO_ROOT, "..", "..", "website", "src", "lib", "account-copy.ts"),
];

/** Set by the `unit-pure` job to the sparse checkout it made. A relative value
 *  is resolved against the repo root, which is the workflow's working
 *  directory. */
const WEBSITE_ENV_VAR = "NEMAR_WEBSITE_ACCOUNT_COPY";
const declaredRaw = process.env[WEBSITE_ENV_VAR];
const DECLARED_PATH =
  declaredRaw && declaredRaw.trim() !== ""
    ? isAbsolute(declaredRaw)
      ? declaredRaw
      : join(REPO_ROOT, declaredRaw)
    : null;

/**
 * Pull `"key": "value"` pairs out of a TypeScript source file.
 *
 * Byte-for-byte the extractor the website's drift test uses (its
 * `test/copy-drift.ts`), so the two halves of the mirror cannot disagree about
 * what they are comparing. Comments are stripped first so a key quoted in prose
 * cannot become an entry; a value that is not a plain string literal is
 * invisible to it, which is why the literal-only rule exists and is asserted
 * below.
 */
function extractCopy(source: string): Map<string, string> {
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^[ \t]*\/\/.*$/gm, " ");
  const entries = new Map<string, string>();
  const pattern = /"([A-Za-z0-9_.]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  for (const match of withoutComments.matchAll(pattern)) {
    entries.set(match[1], match[2].replace(/\\(.)/g, "$1"));
  }
  return entries;
}

function readDevCopy(directory: string): { revision: string; copy: Map<string, string> } {
  function git(...args: string[]): string {
    const result = spawnSync("git", ["-C", directory, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, LC_ALL: "C", GIT_NO_LAZY_FETCH: "1" },
    });
    if (result.status !== 0) {
      throw new Error(
        `Could not read ${DEV_COPY}. Fetch origin/dev before running parity. Git: ${result.error?.message ?? result.stderr.trim()}`,
      );
    }
    return result.stdout;
  }

  const revision = git("rev-parse", "--short", "origin/dev").trim();
  const copy = extractCopy(git("show", `${revision}:${CONTRACT_PATH}`));
  if (copy.size === 0)
    throw new Error(`No account copy entries found in ${DEV_COPY} at ${revision}.`);
  return { revision, copy };
}

function compareSharedCopy(
  current: Readonly<Record<string, string>>,
  website: ReadonlyMap<string, string>,
  dev: ReadonlyMap<string, string>,
): { drifted: string[]; missing: string[]; pending: string[] } {
  const drifted: string[] = [];
  const missing: string[] = [];
  const pending: string[] = [];
  for (const [key, mine] of Object.entries(current)) {
    if (key.startsWith("cli.")) continue;
    const yours = website.get(key);
    if (yours === undefined) {
      const absent = dev.has(key) ? missing : pending;
      absent.push(key);
    } else if (yours !== mine) {
      drifted.push(`${key}\n    nemar-cli: ${mine}\n    website:   ${yours}`);
    }
  }
  return { drifted, missing, pending };
}

function parityFailures(
  { drifted, missing, pending }: ReturnType<typeof compareSharedCopy>,
  strict: boolean,
): string[] {
  const failures: string[] = [];
  if (drifted.length > 0) {
    failures.push(
      `Account copy differs from the website. Update the website:\n${drifted.join("\n")}`,
    );
  }
  if (missing.length > 0) {
    failures.push(`Shared keys on origin/dev are missing from the website: ${missing.join(", ")}`);
  }
  if (strict && pending.length > 0) {
    failures.push(
      `Strict account-copy parity requires these keys on the website: ${pending.join(", ")}`,
    );
  }
  return failures;
}

describe("pending account-copy mirrors", () => {
  const key = "tier.base.label";
  const current = { [key]: "Base access" };

  test("a key absent from the website and dev is pending", () => {
    expect(compareSharedCopy(current, new Map(), new Map())).toEqual({
      drifted: [],
      missing: [],
      pending: [key],
    });
  });

  test.each([
    ["main base", { GITHUB_BASE_REF: "main" }, true],
    ["explicit flag", { NEMAR_ACCOUNT_COPY_STRICT: "1" }, true],
    ["dev base", { GITHUB_BASE_REF: "dev" }, false],
    ["flag set to true", { NEMAR_ACCOUNT_COPY_STRICT: "true" }, false],
  ] as const)("strict mode for %s", (_name, env, strict) => {
    expect(isStrict(env)).toBe(strict);
  });

  test("strict mode fails on a pending mirror", () => {
    const comparison = compareSharedCopy(current, new Map(), new Map());
    expect(parityFailures(comparison, true)).toEqual([
      `Strict account-copy parity requires these keys on the website: ${key}`,
    ]);
    expect(parityFailures(comparison, false)).toEqual([]);
  });

  test("a new key with different website text is drift", () => {
    const website = new Map([[key, "Basic access"]]);
    const comparison = compareSharedCopy(current, website, new Map());
    expect(comparison).toEqual({
      drifted: [`${key}\n    nemar-cli: Base access\n    website:   Basic access`],
      missing: [],
      pending: [],
    });
    expect(parityFailures(comparison, false)).toEqual([
      `Account copy differs from the website. Update the website:\n${comparison.drifted[0]}`,
    ]);
  });

  test("a key already on dev is required on the website", () => {
    const dev = new Map([[key, "Base access"]]);
    const comparison = compareSharedCopy(current, new Map(), dev);
    expect(comparison).toEqual({
      drifted: [],
      missing: [key],
      pending: [],
    });
    expect(parityFailures(comparison, false)).toEqual([
      `Shared keys on origin/dev are missing from the website: ${key}`,
    ]);
  });

  test("an unreadable dev copy fails with the Git reason", () => {
    expect(() => readDevCopy(CONTRACT_FILE)).toThrow(
      /Could not read origin\/dev:shared\/contract\/account-copy\.ts\..*Git: fatal: cannot change to .*Not a directory/,
    );
  });
});

describe("the copy table's own rules", () => {
  test("the collaborator attestation version identifies verbatim text", () => {
    const versions: Record<string, string> = {
      "2026-12-1": "e01f3dc50ee94e529aa4f0555c3dfe80dda3615c000573991672fd9c8eadc187",
    };
    const hash = new Bun.CryptoHasher("sha256")
      .update(ACCOUNT_COPY["collaborator.attestation.text"])
      .digest("hex");
    expect(hash).toBe(versions[COLLABORATOR_ATTESTATION_VERSION]);
  });

  test("every value is a plain string literal, so the drift check can see it", () => {
    // The failure this prevents: a template literal or a concatenation is
    // extracted as NOTHING, so a silently unread key becomes a silently
    // unchecked key on both sides of the mirror.
    const extracted = extractCopy(readFileSync(CONTRACT_FILE, "utf8"));
    expect(Object.fromEntries(extracted)).toEqual({ ...ACCOUNT_COPY });
  });

  test("the extractor ignores a key quoted inside a comment", () => {
    const source = [
      '/* the key "tier.base.label": "Not this one" appears in prose */',
      '// "tier.base.label": "Nor this one"',
      'const X = { "tier.base.label": "Base access" };',
    ].join("\n");
    expect(extractCopy(source).get("tier.base.label")).toBe("Base access");
    expect(extractCopy(source).size).toBe(1);
  });

  test("the extractor invents nothing for a computed value", () => {
    const source = 'const X = { "a.b": `${MIN}-${MAX} chars`, "c.d": "plain" };';
    expect(extractCopy(source).has("a.b")).toBe(false);
    expect(extractCopy(source).get("c.d")).toBe("plain");
  });

  test("the why-hint's written-out bounds still match the constants", () => {
    // Rule 1 forbids interpolating them, so this is what keeps the sentence
    // honest when the bounds move.
    expect(ACCOUNT_COPY["upload_access.request.why_hint"]).toBe(
      `Describe what you intend to upload in ${UPLOAD_ACCESS_WHY_MIN_CHARS}-${UPLOAD_ACCESS_WHY_MAX_CHARS} characters`,
    );
  });

  test("the compute purpose hint's written-out bounds still match the constants", () => {
    // Epic #2021 phase D1: the same rule 1, for the compute request's purpose text.
    expect(ACCOUNT_COPY["compute_access.request.purpose_hint"]).toBe(
      `Describe what you intend to compute in ${COMPUTE_PURPOSE_MIN_CHARS}-${COMPUTE_PURPOSE_MAX_CHARS} characters`,
    );
  });

  test("every placeholder comes from the declared vocabulary", () => {
    const allowed = new Set([
      "label",
      "name",
      "blocks",
      "web",
      "cli",
      "date",
      "client",
      "redirect_host",
      "reason",
      // The admin Compute tab's (website#497): the numbers and fixed words its sentences carry.
      "kind",
      "version",
      "id",
      "cpu",
      "gpu",
      "count",
      "max",
      "word",
      "what",
      "shown",
      "total",
      "state",
      "flag",
      "token",
      "health",
      "status",
    ]);
    for (const [key, value] of Object.entries(ACCOUNT_COPY)) {
      for (const [, name] of value.matchAll(/\{(\w+)\}/g)) {
        expect({ key, name, allowed: [...allowed] }).toEqual({
          key,
          name: allowed.has(name) ? name : `UNDECLARED:${name}`,
          allowed: [...allowed],
        });
      }
    }
  });

  test("every collaborator and recovery sentence is declared, with its placeholders", () => {
    // The sentences the collaborator GitHub state (#2196) and the recovery ladder (#2691) show a
    // person. Each is listed with the placeholders its call site fills, so a removed key fails
    // here by name and a sentence that grows a moving part nobody fills fails here too.
    const expected: Record<string, string[]> = {
      "collaborator.github.accepted": [],
      "collaborator.github.pending": ["date"],
      "collaborator.github.pending_undated": [],
      "collaborator.github.expired": [],
      "collaborator.github.absent": [],
      "collaborator.github.unchecked": [],
      "collaborator.github.no_handle": [],
      "collaborator.github.stale_note": [],
      "collaborator.attestation.text": [],
      "collaborator.attestation.required": [],
      "collaborator.invite.sent": [],
      "collaborator.invite.resent": [],
      "collaborator.invite.still_pending": ["date"],
      "collaborator.invite.already_accepted": [],
      "collaborator.invite.github_unavailable": [],
      "collaborator.invite.github_refused": [],
      "collaborator.invite.handle_not_found": [],
      "collaborator.invite.handle_changed": [],
      "collaborator.invite.no_handle": [],
      "claim.offer": ["label"],
      "claim.code_sent": ["label"],
      "claim.code_incorrect": ["count"],
      "claim.too_many": [],
      "claim.completed": [],
      "claim.expired": [],
      "claim.unavailable": [],
      "claim.ambiguous": [],
      "claim.contact_support": [],
      "cli.claim.key_holder_hint": [],
      "cli.claim.help_orcid_link": [],
      "cli.claim.page_offer_hint": [],
      "cli.collaborator.accept_hint": [],
      "cli.collaborator.invitee_hint": [],
      "cli.collaborator.invitations.none": [],
      "cli.collaborator.invitations.none_for_dataset": ["id"],
      "cli.collaborator.invitations.expired": [],
      "cli.collaborator.invitations.accepted": [],
      "cli.collaborator.invitations.accept_failed": [],
      "cli.collaborator.removed": [],
      "cli.collaborator.not_removed": [],
    };
    const table: Record<string, string> = ACCOUNT_COPY;
    const found: Record<string, string[] | "MISSING"> = {};
    for (const key of Object.keys(expected)) {
      const value = Object.hasOwn(table, key) ? table[key] : undefined;
      found[key] =
        value === undefined ? "MISSING" : [...value.matchAll(/\{(\w+)\}/g)].map(([, n]) => n);
    }
    expect(found).toEqual(expected);
  });

  test("no identity refusal sends a person to sign in to the account they cannot reach", () => {
    // #2691: the holder of an iD with no ORCID sign-in record has no way to "sign in to that
    // account", so that advice was a loop.
    for (const [code, message] of Object.entries(IDENTITY_CONFLICT_MESSAGES)) {
      expect({ code, loops: /sign in to that account/i.test(message) }).toEqual({
        code,
        loops: false,
      });
    }
    expect(IDENTITY_CONFLICT_MESSAGES.orcid_in_use).toBe(
      IDENTITY_CONFLICT_MESSAGES.orcid_already_linked,
    );
  });

  test("keys are dotted lowercase tokens, which is what makes them extractable", () => {
    for (const key of Object.keys(ACCOUNT_COPY)) {
      expect(key).toMatch(/^[a-z0-9_]+(\.[a-z0-9_]+)+$/);
    }
  });
});

/** Where the website's table is, or null when nobody has told us and none of
 *  the usual sibling checkouts is present. A DECLARED path counts as found
 *  whether or not it exists — the existence check is a failing assertion, not a
 *  reason to skip. */
const FOUND = DECLARED_PATH ?? WEBSITE_CANDIDATES.find((path) => existsSync(path)) ?? null;
const SKIP_PARITY = FOUND === null && !STRICT;

if (SKIP_PARITY) {
  console.info(
    `[account-copy parity] skipping: no website checkout at ${WEBSITE_CANDIDATES.join(" or ")}, ` +
      `and ${WEBSITE_ENV_VAR} is unset. CI sets it; this is the developer-machine path.`,
  );
}

/**
 * The website's table, or a failure that says exactly what to fix.
 *
 * The throw is the whole difference between this file and the version that
 * silently returned: when CI has named a path, a file that is not there means
 * the checkout step broke, and that must fail the job rather than quietly
 * disable the check it exists to run.
 */
function websiteCopy(): Map<string, string> {
  if (FOUND === null)
    throw new Error(
      `Strict account-copy parity requires ${WEBSITE_ENV_VAR} or a website checkout.`,
    );
  if (!existsSync(FOUND)) {
    throw new Error(
      `${WEBSITE_ENV_VAR}=${declaredRaw} resolves to ${FOUND}, which does not exist. That variable is the contract: CI points it at the sparse checkout of nemarOrg/website made by the unit-pure job. If that step changed or was removed, fix the workflow -- do not unset the variable to make this pass.`,
    );
  }
  return extractCopy(readFileSync(FOUND, "utf8"));
}

describe.skipIf(SKIP_PARITY)("website parity", () => {
  test("every shared key matches the website or is pending", () => {
    const website = websiteCopy();
    const { revision, copy } = readDevCopy(REPO_ROOT);
    const comparison = compareSharedCopy(ACCOUNT_COPY, website, copy);
    if (comparison.pending.length > 0) {
      console.info(
        `[account-copy parity] pending website mirrors against origin/dev (${revision}): ${comparison.pending.join(", ")}`,
      );
    }
    const failures = parityFailures(comparison, STRICT);
    if (failures.length > 0)
      throw new Error(`Account-copy parity with ${FOUND}:\n${failures.join("\n")}`);
  });

  test("nothing the website carries is missing here", () => {
    // The other direction, and the one this repo can actually fix: a key the
    // website has and this contract does not is a sentence with no source of
    // truth. The website's own drift test fails on exactly this.
    const theirs = websiteCopy();
    const unmirrored = [...theirs.keys()].filter((key) => !(key in ACCOUNT_COPY));
    expect(unmirrored, "Add these to shared/contract/account-copy.ts.").toEqual([]);
  });

  test("the website does not carry CLI-only keys", () => {
    const cliOnly = Object.keys(ACCOUNT_COPY).filter((key) => key.startsWith("cli."));
    expect(cliOnly.length).toBeGreaterThan(0);
    const theirs = websiteCopy();
    for (const key of cliOnly) expect(theirs.has(key)).toBe(false);
  });
});
