# NEMAR CLI

[![License: CC BY-NC-ND 4.0](https://img.shields.io/badge/License-CC%20BY--NC--ND%204.0-lightgrey.svg)](https://creativecommons.org/licenses/by-nc-nd/4.0/)
[![Documentation](https://img.shields.io/badge/docs-docs.nemar.org-blue)](https://docs.nemar.org)
[![Tests](https://github.com/nemarOrg/nemar-cli/actions/workflows/test.yml/badge.svg)](https://github.com/nemarOrg/nemar-cli/actions/workflows/test.yml)

Command-line interface for [NEMAR](https://nemar.org) (Neuroelectromagnetic Data Archive and Tools Resource) dataset management.

**[Documentation](https://docs.nemar.org)** | [Quick Start](https://docs.nemar.org/cli/getting-started/quickstart/) | [Commands](https://docs.nemar.org/cli/commands/)

> Documentation now lives in its own repository, [nemarOrg/docs](https://github.com/nemarOrg/docs) (Astro Starlight), and is published at [docs.nemar.org](https://docs.nemar.org).

## Features

- **Dataset Management**: Upload, download, validate, and version BIDS datasets
- **Resume Uploads**: Failed uploads can be resumed; CLI stores state in `.nemar/config.json`
- **Smart Authentication**: Verifies GitHub CLI authentication matches NEMAR user
- **Auto-Accept Invitations**: Automatically accepts GitHub collaboration invitations
- **IAM Retry Logic**: Handles AWS IAM eventual consistency with automatic retries
- **Commit Authorship**: Commits attributed to your NEMAR user identity
- **Private First**: New datasets are private; branch protection applied only on DOI creation
- **PR-Based Updates**: After DOI, all changes require pull requests
- **Collaborative**: Any NEMAR user can contribute to any dataset
- **BIDS Validation**: Automatic validation before upload and on PRs
- **Zarr Reading**: Read a time window of a public recording's Zarr data (`nemar zarr read`), from the downloaded copy where it covers the window, otherwise remotely and cached on disk
- **Zarr Download**: Copy a public dataset's Zarr serving copy to this machine, resumable and versioned (`nemar zarr download`)
- **Local MCP Server**: Give an agent the recording tools over stdio, reading the downloaded copy where it can (`nemar mcp serve`)
- **Derivatives**: List and download public derivatives from `derivatives.nemar.org` with `nemar derivatives list`, `files`, and `get`, with no sign-in and SHA-256 verification of every downloaded file
- **DOI Integration**: Zenodo DOI creation for dataset versioning
- **DataLad Backend**: Git-annex for large file management with S3 storage

## Installation

Requires [Bun](https://bun.sh) runtime.

```bash
# Install Bun (if not already installed)
curl -fsSL https://bun.sh/install | bash

# Install NEMAR CLI
bun install -g nemar-cli

# Or run directly without installing
bunx nemar-cli
```

If `nemar` then fails with "permission denied", see [Installation Issues](#installation-issues) under Troubleshooting.

### Prerequisites

For dataset operations:

- [DataLad](https://www.datalad.org/) and git-annex
- [Deno](https://deno.land/) (for BIDS validation)
- [GitHub CLI](https://cli.github.com/) (`gh`) - authenticated as your NEMAR user
- SSH key registered with GitHub

```bash
# macOS
brew install datalad git-annex deno gh

# Ubuntu/Debian
sudo apt-get install git-annex
pip install datalad
curl -fsSL https://deno.land/install.sh | sh
# Install gh: https://github.com/cli/cli/blob/trunk/docs/install_linux.md

# Authenticate GitHub CLI (required for upload)
gh auth login
```

**Important:** The GitHub account authenticated with `gh` must match your NEMAR username. The CLI verifies this before upload.

## Quick Start

```bash
# 1. Sign up for NEMAR (opens your browser to sign in with ORCID, then a few quick questions)
nemar auth signup

# 2. Complete sandbox training
nemar sandbox

# 3. Validate your BIDS dataset
nemar dataset validate /path/to/dataset

# 4. Upload to NEMAR
nemar dataset upload /path/to/dataset
```

On another machine, `nemar auth login` signs in the same way (browser by default; `--key <api-key>`
pastes an existing key for a host that cannot open one).

## Architecture Overview

```mermaid
graph TB
    subgraph "User's Machine"
        CLI[NEMAR CLI]
        DL[DataLad]
    end

    subgraph "NEMAR Backend"
        API[Cloudflare Workers API]
        DB[(D1 Database)]
    end

    subgraph "Storage"
        GH[GitHub nemarDatasets]
        S3[(AWS S3)]
        ZEN[Zenodo DOI]
    end

    CLI --> API
    CLI --> DL
    DL --> GH
    DL --> S3
    API --> DB
    API --> GH
    API --> S3
    API --> ZEN
```

## Workflows

### User Registration & Authentication

```mermaid
sequenceDiagram
    participant U as User
    participant CLI as NEMAR CLI
    participant API as Backend
    participant Admin as Admin

    U->>CLI: nemar auth signup
    CLI->>API: Start browser sign-in (device flow, ADR 0047)
    U->>API: Sign in with ORCID in the browser
    API-->>U: Verification email
    U->>API: Click verification link
    API->>Admin: Notification: new user pending
    Admin->>CLI: nemar admin users approve <user>
    CLI->>API: POST /admin/approve
    API-->>U: Approval email with instructions
    U->>CLI: nemar auth login
    CLI->>API: Validate API key
    API-->>CLI: Success + user info
```

### Dataset Upload (New Dataset)

```mermaid
sequenceDiagram
    participant U as User
    participant CLI as NEMAR CLI
    participant API as Backend
    participant GH as GitHub
    participant S3 as AWS S3

    U->>CLI: nemar dataset upload /path
    CLI->>CLI: Validate BIDS locally
    CLI->>GH: Verify gh CLI authentication
    CLI->>API: POST /datasets/create
    API->>API: Assign dataset ID (nm000XXX)
    API->>API: Create IAM credentials
    API->>GH: Create repo (Admin PAT)
    API->>GH: Add user as collaborator
    API-->>CLI: Dataset ID + presigned URLs
    CLI->>GH: Auto-accept invitation (gh API)
    CLI->>CLI: Wait for IAM propagation
    CLI->>S3: Upload data files (with retry)
    CLI->>GH: Commit with user identity
    CLI->>GH: Push via DataLad
    CLI-->>U: Success! URLs provided
```

**Note:** Branch protection is NOT applied during initial upload. Private datasets allow direct pushes to main. Protection is applied when creating a DOI (permanent record).

### Resume Failed Uploads

If an upload fails (network issues, S3 errors), you can resume:

```bash
# Just run upload again - CLI detects existing dataset
nemar dataset upload /path/to/dataset
```

The CLI stores dataset metadata in `.nemar/config.json` within your dataset directory. On resume:
1. Detects existing dataset ID from local config
2. Requests fresh presigned URLs from backend
3. Re-uploads files (git-annex handles duplicates)

To start fresh (new dataset ID), remove the config:
```bash
rm -rf /path/to/dataset/.nemar
```

### Pull Request Workflow (Contributing to Dataset)

```mermaid
sequenceDiagram
    participant C as Contributor
    participant CLI as NEMAR CLI
    participant API as Backend
    participant S3 as AWS S3
    participant GH as GitHub
    participant GA as GitHub Actions
    participant O as Dataset Owner

    C->>CLI: nemar dataset clone nm000104
    CLI->>GH: datalad clone
    CLI->>S3: datalad get (fetch data)

    Note over C: Make local changes

    C->>CLI: nemar dataset pr create
    CLI->>API: POST /pr/create
    API->>S3: Create staging area
    API-->>CLI: Presigned URLs
    CLI->>S3: Upload to staging/pr-XXX/
    CLI->>GH: Push branch + create PR

    GH->>GA: Trigger: PR opened
    GA->>S3: Fetch staged data
    GA->>GA: Run BIDS validation
    GA->>GH: Report status

    O->>GH: Review PR
    O->>GH: Approve & Merge

    GH->>GA: Trigger: PR merged
    GA->>S3: Copy staging → final
    GA->>S3: Delete staging
    GA->>GH: Post success comment
```

### PR Data Flow (S3 Staging)

```mermaid
graph LR
    subgraph "Before Merge"
        A[Local Files] -->|Upload| B[S3 staging/pr-XXX/]
        B -->|git-annex points to| C[PR Branch]
    end

    subgraph "After Merge"
        B -->|Copy| D[S3 nm000XXX/]
        D -->|git-annex points to| E[Main Branch]
        B -->|Delete| F[Cleaned Up]
    end
```

### Dataset Versioning & DOI

```mermaid
sequenceDiagram
    participant A as Admin
    participant CLI as NEMAR CLI
    participant API as Backend
    participant ZEN as Zenodo
    participant GH as GitHub

    Note over A: First release: Admin creates concept DOI
    A->>CLI: nemar admin dataset doi create nm000104
    CLI->>API: POST /admin/doi/create
    API->>ZEN: Pre-reserve DOI
    API->>GH: Update dataset_description.json
    API->>GH: Create release tag
    API->>ZEN: Upload & publish
    API-->>A: Concept DOI: 10.5281/zenodo.XXX

    Note over A: Later: User creates version DOI
    participant U as User
    U->>CLI: nemar dataset version nm000104 v1.1.0
    CLI->>API: POST /datasets/version
    API->>ZEN: Create new version DOI
    API->>GH: Create release tag
    API-->>U: Version DOI created
```

## Commands

### Authentication

```bash
nemar auth signup              # Sign in with your browser; create or continue your account
nemar auth login               # Sign in with your browser (-k/--key to paste an existing key)
nemar auth status              # Check authentication status
nemar auth switch              # Switch between accounts
nemar auth logout              # Remove active account (--all for all)
nemar auth setup-ssh           # Configure SSH for GitHub
nemar auth keys                # List, create, or revoke this account's named API keys
nemar auth mail                # Show or change which mail NEMAR sends you (set <category> <on|off>)
```

### Dataset Management

```bash
nemar dataset validate <path>  # Validate BIDS dataset
nemar dataset upload <path>    # Upload new dataset
nemar dataset download <id>    # Download dataset (with data)
nemar dataset clone <id>       # Clone metadata only (--host <origin> for an authenticated data host)
nemar dataset get [files]      # Download annexed data files (--all includes historical versions)
nemar dataset drop [files]     # Free local copies of data
nemar dataset list             # List all datasets (--mine for own)
nemar dataset search <query>   # Search every dataset you can see: public ones, plus your own and collaborated private datasets when signed in, and all datasets for administrators
nemar dataset status <id>      # Check dataset status
nemar dataset release <id>     # Create version bump PR
nemar dataset update [path]    # Push local changes via PR (needs -m title and --description)
nemar dataset save             # Stage and commit changes
nemar dataset push             # Push commits and data
nemar dataset ci [id]          # Check BIDS validation CI status
nemar dataset manifest [ver]   # View version manifests
```

### Collaboration

```bash
nemar dataset request-access <id>          # Request collaborator access
nemar dataset invite <user> <id>           # Invite collaborator (read by default)
nemar dataset approve <user> <id>          # Also: nemar dataset access approve
nemar dataset collaborator-access <id> <user> read|write  # Change a collaborator's tier
nemar dataset collaborators <id>           # List collaborators
```

### Derivatives

```bash
nemar derivatives list [dataset]                                   # List datasets with derivatives or one dataset's derivatives
nemar derivatives files <dataset> <folder>                         # List files, sizes, and SHA-256 digests
nemar derivatives get <dataset> <folder> [--to <dir>] [--file <path>] # Download and verify files
```

The store defaults to the one for the API in use (`derivatives.nemar.org` for `api.nemar.org`), and `--store <url>` selects another.

### Publication Workflow

```bash
# User: Request publication
nemar dataset publish request <dataset-id> # Submit publication request
nemar dataset publish status <dataset-id>  # Check publication status
nemar dataset publish resend <dataset-id>  # Resend admin notification
nemar dataset publish withdraw <dataset-id> # Take back your request (a withdrawn request; no admin step)

# Admin: Manage publication requests
nemar admin dataset publish list                # List active publication requests
nemar admin dataset publish list --all          # Every request, whatever its state
nemar admin dataset publish list --denied       # One state (also --published, --requested, ...)
nemar admin dataset publish list -s denied      # Same as --denied (--status, as before)
nemar admin dataset publish list --search nm099999 --all
                                           # Look up a dataset by ID, user or name
nemar admin dataset publish list --needs-me     # Only the requests you can act on now
nemar admin dataset publish show <dataset-id>   # The automated review of one request, in full
nemar admin dataset publish start <dataset-id>  # Start the automated review (--all: every request waiting)
nemar admin dataset publish next                # A short card per request that needs you (what is missing or wrong, what holds the approval): y approves, n denies, c comments, d shows the whole review
nemar admin dataset publish approve <dataset-id>   # Approve and publish dataset
nemar admin dataset publish approve <dataset-id> --force
                                           # Approve over a review that is not a pass
nemar admin dataset publish approve <dataset-id> --acknowledge-identifier-screen "<reason>"
                                           # Approve over a screen that needs review
nemar admin dataset publish approve <dataset-id> --request-id <n>
                                           # Approve only if request n is the one in force
nemar admin dataset publish deny <dataset-id>   # Deny publication request
nemar admin dataset publish deny <dataset-id> --request-id <n>
                                           # Deny only if request n is the one in force
nemar admin dataset publish screen <dataset-id> # Re-run the identifier screen
```

A publication request is screened for identifying information before the
admins are mailed; the mail, `publish status` and `admin dataset publish list` state
the result, and approval waits for a screen that is clear for the current
`main`.
Each request also gets an automated review of what the depositor submitted,
which `admin dataset publish list` and `admin dataset publish show` state.
An approval over a review that is not a pass needs `--force` and is recorded
with your account.
An approval is for the request it showed, and the API refuses it when that
request was denied or filed again since (`--request-id` names it yourself).
An approval started from the website is run by a workflow that is handed a
token in the environment variable `NEMAR_APPROVAL_DISPATCH_TOKEN` and runs
`approve <dataset> --yes` with it (adding `--resume` when the click resumes a
request or the request is already approving), so the token is never typed at a
terminal.
With the variable set, the API records the administrator who clicked as the
approver, and `--force`, `--acknowledge-identifier-screen`, `--skip-ci-check`
and `--sandbox` are refused.
Without the variable the command is your own approval, recorded under your
account, and `next` never reads it.
Every failure of `admin dataset publish` exits 1, and so does an outcome that is not
what was asked: `publish screen` exits 1 when the API accepted the call but
could not start the screen (the dispatch failed), and `publish approve` exits 1
when the API's answer is not `published` (a tail job's warning leaves the
request `approving`; run it again once the cause the warning names is fixed).
`next` counts such an approval as failed, not approved.

### Admin Commands

```bash
# User management
nemar admin users                          # List all users
nemar admin users --pending                # List pending approvals
nemar admin users approve <username>       # Approve user
nemar admin users revoke <username>        # Revoke user access
nemar admin users role <username> <role>   # Change user role
nemar admin users kind <username> <kind>   # Change account kind (person, service, test)
nemar admin users keys list <username>     # API keys of a service or test account

# Dataset management (`admin dataset`; `admin repo` is an alias)
nemar admin dataset unpublish <id>         # Authors pull a published dataset back to private (DOIs untouched, can publish again)
nemar admin dataset withdraw <id>          # Broken or removed dataset: private and DOIs tombstoned
nemar admin dataset restore <id>           # Reverse a withdraw
nemar admin dataset doctor purge-gate <id>        # Drop data.nemar.org's cached public answer now (retry of a failed purge)
nemar admin dataset ci check <id>          # Check CI status
nemar admin dataset ci add <id>            # Deploy CI workflows
nemar admin dataset s3 lock <id>           # Apply S3 Object Lock to a dataset
nemar admin dataset delete <id>            # Delete dataset
nemar admin dataset reindex <id>           # Refresh a dataset's metadata
nemar admin dataset doctor scan            # Diagnose stuck-dataset patterns (read-only)
nemar admin dataset doctor fix <check>     # Preview a check's remediation; --apply runs it

# DOI management
nemar admin dataset doi create <id>        # Create concept DOI
nemar admin dataset doi info <id>          # Get DOI info
nemar admin dataset doi update <id>        # Update DOI metadata
nemar admin dataset doi enrich <id>        # Enrich DOI metadata

# Changes to an existing dataset
nemar admin rework delete-version-tag <id> [tag] # Inspect or remove an early tag, release and archive before first publication
nemar admin rework revert <id>             # Revert a dataset to a previous version (via PR)
nemar admin rework annex normalize <id>    # Move data kept in git into the annex; --apply makes the change

# Imports and upstream re-pulls
nemar admin import openneuro <ds-ids>      # Import an OpenNeuro dataset
nemar admin import status [id]             # Follow an import job
nemar admin repull plan <id>               # Plan a re-pull of a newer upstream snapshot
nemar admin repull upstream-status         # Which mirrors are behind upstream

# Across all datasets
nemar admin fleet drift                    # Repositories off the governance spec
nemar admin fleet sweep hed                # A metadata sweep (also recording-stats, signal-defaults, ...)
nemar admin fleet summary check            # summary.json coverage; --apply dispatches repairs
nemar admin fleet e2e-test                 # End-to-end test against nm099999
```

`nemar admin --help` lists seventeen groups, including the fourteen of ADR 0135 plus `mesh`, `heartbeats`, and `storage`.
`--apply` is the one flag that makes a dry-run-by-default command write; the spellings commands had before (`--execute`, `--write`, `--fix`) still work as hidden aliases.
A moved admin command, such as `nemar admin ci check`, exits 1 and names its new path; the CHANGELOG lists every one.

## Access Control

| Role | Push Branches | Merge PRs | Delete Repos | Create DOI |
|------|--------------|-----------|--------------|------------|
| NEMAR User | All repos | Own datasets | No | Version DOI |
| Dataset Owner | All repos | Own datasets | No | Version DOI |
| Admin | All repos | All datasets | Yes | Concept DOI |

### Key Principles

1. **Private First**: New datasets are private; owners can push directly to main
2. **Protection on DOI**: Branch protection applied when creating a DOI (permanent record)
3. **PR-Based Updates**: After DOI creation, all changes require pull requests
4. **Collaborative**: Any NEMAR user can create PRs on any dataset
5. **Owner Approval**: Only dataset owner (or admin) can merge PRs
6. **No Deletion**: Users cannot delete repositories or S3 data
7. **Audit Trail**: All changes tracked via PR history

## Storage Architecture

```mermaid
graph TB
    subgraph "GitHub (nemarDatasets org)"
        META[Metadata + git history]
        REL[Releases + tags]
    end

    subgraph "AWS S3 (nemar bucket)"
        FINAL[nm000XXX/ - Published data]
        STAGE[staging/pr-XXX/ - PR data]
    end

    subgraph "Zenodo"
        DOI[DOIs + archived releases]
    end

    META ---|git-annex pointers| FINAL
    STAGE -->|On merge| FINAL
    REL -->|Archive| DOI
```

## Testing

### Running Tests

```bash
# All tests
bun test

# Specific test file
bun test test/cli.test.ts
bun test test/api.test.ts
```

### Zenodo Sandbox Tests

DOI workflows can be tested using Zenodo's sandbox environment without affecting production:

```bash
# Run Zenodo sandbox tests (requires configuration)
RUN_ZENODO_TESTS=true TEST_DATASET_ID=nm099999 bun test test/zenodo-sandbox.test.ts
```

**Setup requirements:**
1. Create account on [sandbox.zenodo.org](https://sandbox.zenodo.org)
2. Generate API token with `deposit:write` scope
3. Add to `test/.env.test`:
   ```bash
   ZENODO_SANDBOX_API_KEY=your_sandbox_token
   RUN_ZENODO_TESTS=true
   TEST_DATASET_ID=nm099999
   ```

**Test coverage:**
- Concept DOI creation and retrieval
- Version DOI publishing workflows
- Metadata updates (title, keywords, related identifiers)
- Error handling (401, 404, 400 responses)
- Rate limiting and request throttling
- Deposition lifecycle (create → upload → publish)
- File uploads with checksum verification

See [the Zenodo testing guide](https://docs.nemar.org/develop/zenodo-testing/) for a comprehensive walkthrough.

## Environment Variables

### CLI Usage

```bash
NEMAR_API_KEY                  # API key (alternative to `nemar auth login -k`)
NEMAR_NO_BROWSER=1             # Never try to open a browser during sign-in (same as --no-open)
NEMAR_NO_COLOR                 # Disable colored output
NEMAR_DATA_HOSTS               # Extra https origins of authenticated NEMAR data hosts the CLI may send your API key to (comma-separated; loopback http is accepted for local tests)
NEMAR_DATA_HOSTS_ONLY=1        # Use only NEMAR_DATA_HOSTS, not the build's default data host
NEMAR_CREDENTIAL_HELPER        # Program git runs as the credential helper in a data host clone, in place of `nemar` (an absolute path to an executable, or a bare command name with no slash; `auth git-credential` is added)
NEMAR_DATA_HOST_TIMEOUT_MS     # Whole milliseconds a data host request may go without progress; it can only shorten the default 60000 (for tests)
NEMAR_APPROVAL_DISPATCH_TOKEN  # Dispatch token of a web approval; set only by the web approval executor, never by a person
NEMAR_APPROVE_RETRY_DELAY_MS   # Whole milliseconds to wait between retries of an approval; it can only shorten the default wait (for tests), never lengthen it
NEMAR_RENEW_RETRY_DELAY_MS     # Whole milliseconds to wait before the first retry of an upload credential renewal (later waits double, up to 60 s); it can only shorten the default 5000 (for tests), never lengthen it
```

### Testing

```bash
# Required for Zenodo sandbox tests
ZENODO_SANDBOX_API_KEY # Sandbox Zenodo API token
RUN_ZENODO_TESTS       # Enable Zenodo tests (set to "true")
TEST_DATASET_ID        # Test dataset ID (default: nm099999)

# API testing
TEST_API_URL           # Test API endpoint (dev environment)
TEST_ADMIN_API_KEY     # Admin API key for tests
TEST_USER_API_KEY      # User API key for tests
```

## Troubleshooting

### Installation Issues

**`nemar: permission denied` right after `bun install -g nemar-cli`**

Some Bun versions link the `nemar` command without setting its executable bit.
Set it once, then run `nemar` again:

```bash
chmod +x "$(bun pm bin -g)/nemar"
```

If your shell reports `command not found: nemar` instead, add Bun's global bin directory to your `PATH` (`bun pm bin -g` prints it, usually `~/.bun/bin`).

**`nemar --version` did not change after updating**

Bun reuses its copy of the registry's package list for a few minutes.
Wait a few minutes and run the update command again, or add `--no-cache` to it.

### Upload Issues

**"GitHub CLI not authenticated" or "gh CLI username mismatch"**
```bash
# Login to GitHub CLI with your NEMAR account
gh auth login
# Verify the authenticated username matches your NEMAR username
gh auth status
```
The CLI verifies `gh` is authenticated as your NEMAR user to prevent permission issues.

**"S3 upload failed" or "AccessDenied (403)"**
- AWS IAM policy changes take 10-30 seconds to propagate globally
- The CLI has built-in retry logic (4 retries with progressive delays)
- If retries fail, wait 30 seconds and run upload again
- Admin users don't hit this issue (full bucket access)

**"Failed to accept GitHub invitation"**
- The CLI auto-accepts repo invitations, but `gh` must be authenticated as the invited user
- Manually accept at: https://github.com/nemarDatasets/[dataset-id]/invitations
- Then re-run the upload command

**"Failed to push to GitHub"**
- Check SSH configuration for multiple GitHub accounts
- If you have multiple GitHub accounts, configure SSH host aliases:
  ```bash
  # ~/.ssh/config
  Host github-nemar
    HostName github.com
    User git
    IdentityFile ~/.ssh/id_nemar
  ```
- See `nemar auth status` for SSH setup instructions

**"Dataset already exists" / Resume Upload**
- The CLI stores dataset metadata in `.nemar/config.json`
- To **resume**: just run `nemar dataset upload` again
- To **start fresh** with new dataset ID: `rm -rf /path/to/dataset/.nemar`

**Upload completes but commits show wrong author**
- Commits use your NEMAR user identity (username and registered email)
- Ensure your NEMAR account has correct email registered
- Check with `nemar auth status`

### Authentication Issues

**"API key invalid"**
```bash
nemar auth logout
nemar auth login
```

**Browser doesn't open, or you're on a headless/remote host**
- The printed link is the real mechanism, not the browser: copy it into any
  browser, on any machine, and authorize there
- `nemar auth login --no-open` (or `NEMAR_NO_BROWSER=1`) skips the attempt
  entirely and just prints the link
- If nothing can open a browser at all, paste an existing key instead:
  `nemar auth login -k <api-key>` (create one with `nemar auth keys create`
  on a machine that can)

**Upload access is not granted yet**
- Upload access is a separate, one-time admin approval requested with
  `nemar auth request-upload-access` (or automatically at the end of
  `nemar auth signup`)
- Browsing, downloading, and sandbox training all work without it
- Contact your NEMAR administrator if the request has been pending a while

### Branch Protection

**"Cannot push directly to main"**
- If your dataset has a DOI, branch protection is enabled
- All changes require pull requests after DOI creation
- Private datasets without DOI allow direct pushes

**"Branch protection not applied after upload"**
- This is expected for new private datasets
- Protection is applied when admin creates a DOI (`nemar admin dataset doi create`)
- Allows owners to freely modify their private workspace

## Development

```bash
# Clone repository
git clone https://github.com/nemarOrg/nemar-cli.git
cd nemar-cli

# Install dependencies
bun install

# Run in development
bun run dev

# Run tests
bun test

# Lint
bun run lint

# Build
bun run build
```

## Related Projects

- [NEMAR](https://nemar.org) - Neuroelectromagnetic Data Archive
- [OpenNeuro](https://openneuro.org) - Open platform for neuroimaging data
- [BIDS](https://bids.neuroimaging.io) - Brain Imaging Data Structure
- [DataLad](https://www.datalad.org) - Distributed data management
- [BIDS Validator](https://github.com/bids-standard/bids-validator) - BIDS validation tool

## Community and Policies

- [NEMAR policies](https://docs.nemar.org/policies/) - privacy policy, data contributor terms, GDPR position statement, takedown procedure
- [Code of Conduct](https://github.com/nemarOrg/.github/blob/main/CODE_OF_CONDUCT.md), [Contributing](https://github.com/nemarOrg/.github/blob/main/CONTRIBUTING.md), and [Security policy](https://github.com/nemarOrg/.github/blob/main/SECURITY.md) apply org-wide from [nemarOrg/.github](https://github.com/nemarOrg/.github).
- Help using NEMAR: support@nemar.org. Bugs and feature requests: open an issue on this repository.

## License

This project is licensed under the [Creative Commons Attribution-NonCommercial-NoDerivatives 4.0 International License](https://creativecommons.org/licenses/by-nc-nd/4.0/).

You are free to share (copy and redistribute) the material for non-commercial purposes, with appropriate attribution. No derivatives or adaptations are permitted.
