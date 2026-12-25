# CI/CD Workflow Standards

## Purpose: Automated Quality Gates
**Why CI/CD?** Catch issues before users do.
**Think:** Every pipeline failure is a production bug prevented.
**Goal:** Fast feedback, high confidence, zero surprises.

## Essential Workflows

### 1. Testing (`test.yml`)
**Triggers:** `on: [push, pull_request]` to main branches  
**Jobs (in order):**
- **Lint:** `ruff check` / `eslint` (fails fast)
- **Test:** Real tests only, matrix for versions
- **Build:** Verify compilation if applicable
- **Coverage:** Optional reporting to Codecov

### 2. Documentation (`docs.yml`)
**Triggers:** `on: push: branches: [main]`  
**Jobs:** Build with MkDocs → Deploy to GitHub Pages

### 3. Release (`release.yml`)
**Triggers:** Tag creation or manual  
**Jobs:** Build → Create release → Publish packages

## Minimal Python Example
```yaml
name: CI
on: [push, pull_request]

jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
    - uses: actions/checkout@v4
    - uses: actions/setup-python@v4
      with: { python-version: '3.11', cache: 'pip' }
    - run: pip install ruff && ruff check .

  test:
    needs: lint
    runs-on: ubuntu-latest
    strategy:
      matrix: { python-version: ['3.10', '3.11', '3.12'] }
    steps:
    - uses: actions/checkout@v4
    - uses: actions/setup-python@v4
      with: { python-version: '${{ matrix.python-version }}', cache: 'pip' }
    - run: pip install .[test]
    - run: pytest --cov=src
```

## nemar-cli: long-lived GitHub-token secrets

This repo's CI holds three long-lived GitHub personal access token (PAT) secrets. Only
`GH_TOKEN` is known to have expired without warning (issues #1321 and #1022); neither of the
other two has expired so far, and the daily probe below watches all three. **`GH_TOKEN`**
backs the `e2e-upload` job's real upload flow (accepting collaborator invitations, pushing,
opening PRs) as the user, so it has to stay a classic PAT owned by the `nemarAdmin` GitHub account with `repo` and `workflow`
scopes -- a GitHub App installation token cannot substitute, because `gh api user` 403s for one.
**`AUTO_TAG_PAT`** lets the release automation (`auto-tag.yml`, `auto-bump-dev.yml`,
`sync-dev.yml`) push bump/release commits to protected `main`/`dev` and create GitHub Releases.
**`DOCS_READ_TOKEN`** is the read-only fallback that lets `test.yml` check out the private
`nemarOrg/docs` content tree (ADR 0059). Rotate any of them with
`gh secret set <NAME> --repo nemarOrg/nemar-cli`. `scripts/ci/probe-github-token.ts` checks all
three daily (`.github/workflows/credential-probe.yml`, `--fail-days 14`) and also runs `GH_TOKEN`
specifically as a labeled pre-flight step in `e2e-upload` itself, so a dead credential fails
there instead of as two opaque "Bad credentials (HTTP 401)" test failures.

## Fork pull requests: notice, then a maintainer mirror

A fork pull request gets no repository secrets, so every secret-dependent job of `test.yml` prints one notice and succeeds there (ADR 0149).
Any new job that reads a secret takes the same `FORK_PR` guard and notice; `test/fork-pr-mirror.unit.test.ts` fails a job that does not.
To run the live tiers, review the fork's head commit (including `.github/` and the package scripts: the mirror's push runs that commit's own push workflows), then run the "Mirror fork pull request" workflow with the pull request number and that commit's full SHA;
it opens a same-repository mirror where the tiers run with secrets.
Never add a `pull_request_target` workflow that runs pull request code: it would run in the default branch's cache scope.

## Key Practices (Think About Pipeline Flow)
- **Pin versions:** `actions/checkout@v4` (reproducibility)
- **Cache deps:** Speed matters for developer happiness
- **Fail fast:** Lint→Test→Build→Deploy (catch cheap failures first)
- **Matrix testing:** Test all supported versions
- **Secrets:** Never commit credentials
- **Conditional:** Deploy only from protected branches

## Docs-only commits: `[skip ci]`

A commit that changes only documentation (`CHANGELOG.md`, Markdown under `.context/`,
`AGENTS.md`, `.rules/`) may go straight to `dev`, without a pull request, with `[skip ci]` in
its message.
GitHub's marker is per commit: it skips every workflow for that push, including `Auto Bump Dev`
and the dev deploy.

Never use it:

- on a commit that changes code, tests, workflows or configuration;
- as the head commit of a release pull request (`dev` to `main`), or of any pull request with
  required checks: the checks of a skipped head never run and the merge stays blocked, so push a
  real commit on top;
- on `main` or on a commit that gets a tag (`auto-tag.yml` explains why: a skipped push also
  blocks `npm-publish.yml`);
- in a pull request title or body.
- in any commit of a pull request that will be squash-merged into `dev`: the squash commit's body
  lists every commit message, so the marker lands on `dev`'s head, skips `Auto Bump Dev`, and
  leaves the open release pull request with no checks at all (0.10.41, 2026-11-26).
  `gh pr checks` then prints "no checks reported", which a poll must treat as a failure, not as pending.

## Migration numbers

`wrangler d1 migrations apply` records applied D1 migrations by file name and applies the rest in string order, so a migration numbered below an applied one runs out of order in production and in a fresh replay (#2128).
The `lint` job's step "Migration numbers above the base" runs `bun run scripts/ci/migration-number-check.ts --base <ref>` and refuses:

- a new migration numbered at or below the base's highest;
- an existing migration deleted or renamed;
- an existing migration whose SQL changed; a change to full-line `--` comments or blank lines only passes with a notice, but a trailing comment on a SQL line, a `--` inside a string, and a line starting with a single `-` count as SQL.

On a pull request the base is the commit the merge commit was built from (`pull_request.base.sha`), and `--tip` adds the base branch as it is now: a number the base gained since then still refuses yours, with a message to merge the base in and renumber.
On a push the base is the previous tip; a push that creates a new branch passes without a check.
The second and third refusals apply only when the base is `dev` or `main`, the branches whose migrations a database has applied.
Against any other base (an epic branch) the step passes `--base-unapplied`, which allows edits, renames and deletes of the base's migrations and still enforces the numbering rule, and `--known` with the `dev` tip.

An applied migration is never edited, renamed or deleted: add a new migration instead.
The one exception is a migration that reached `dev` or `main` but that no database applied, such as 0209, whose deploy D1 refused before it applied anything.
It is listed in `NEVER_APPLIED_MIGRATIONS` in the check script, pinned to the SHA-256 of its broken text, and an edit away from that exact text passes with a notice; once the fix is on the base, a further edit fails again.
Add an entry only after reading `d1_migrations` in production and staging, and only in the hotfix pull request that fixes the file, reviewed like any other change to a gate.
Numbers are assigned at the gate: a branch that waits for review may hold provisional numbers, and at the epic-to-`dev` pull request you renumber its new migrations above `dev`'s highest (`git mv`, then update every reference to the old name) before the merge.
Merging `dev` into an epic brings `dev`'s new migrations, which may sort below the epic's provisional ones; `--known` makes a file whose name and text are on `dev` not new, so that merge passes, and the epic renumbers its own files at the gate.
Run the strict check locally with `bun run migrations:number-check --base origin/dev`.

## Long jobs: agents push and report, the driver watches

A full test run (about 80 minutes under load) and a CI watch are long jobs.
The full run belongs to the epic -> `dev` gate, as the full CI run; phases, fixes and review rounds run only targeted tests (`.rules/testing.md`, "Test cost").

- **An implementer or fixer agent never waits on a long job.**
  It pushes, then reports "not run, would check: X because Y" for what it did not run.
- **The driver decides.**
  The orchestrating session reads those lines and runs a long job only when one is needed.
- **CI-only checks are the driver's to watch.**
  Checks the agent cannot run locally (for example container tests that need Linux) are watched by the driver, who resumes the agent only if something is red.
- **Watch unpiped.**
  Run `gh pr checks <n> --watch` standalone and branch on its own exit status; a pipe into `grep` or `tail` replaces it (`.memory/ci-tier-grep-and-checks-exit-code.md`).
- **Do not trust a merge response blindly.**
  A squash merge sometimes answers 502 and has merged; check `gh pr view <n> --json state,mergeCommit` (`.memory/squash-merge-502-may-have-merged.md`).

## Pipeline Philosophy
**Fast feedback:** Developers should know in <5 min
**Clear failures:** Error messages should guide fixes
**No surprises:** If it passes CI, it works in production

**Ask yourself:**
- Will this catch real issues?
- Is the feedback loop fast enough?
- Are we testing what actually matters?
