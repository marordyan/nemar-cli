/**
 * Dataset creation and the upload lifecycle: create, presigned upload URLs,
 * scoped upload/download credentials, and finalize.
 *
 * Moved verbatim from routes/datasets.ts (#906, epic #902); the only
 * intentional changes are import paths and the register-function wrapper.
 */

import { z } from "zod";
import { ATTESTATION_UPSTREAM_MAX } from "../../../../shared/attestation-upstream.js";
import { accountCopy } from "../../../../shared/contract/account-copy.js";
import type { AccountKind } from "../../../../shared/contract/user.js";
import type { UploaderPreflight } from "../../../../shared/identifier-screen-report.js";
import {
  type StorageRoot,
  isPrepublishRoot,
  objectsWirePrefix,
  storageRootDatasetId,
  storageRootWirePrefix,
} from "../../../../shared/storage-location.js";
import { authMiddleware } from "../../middleware/auth";
import { cliVersionGuard, refuseOldCli } from "../../middleware/cliVersion";
import { zValidator } from "../../middleware/validator";
import {
  MAX_BUCKET_POLICY_BYTES,
  POLICY_FULL_TAG,
  hasHeadroomForNewDataset,
} from "../../services/bucket-policy";
import { centralCheckDispatchOn } from "../../services/central-check-dispatch";
import { generateDatasetId, isSandboxDatasetId, isValidDatasetId } from "../../services/datasetId";
import { isNonProductionEnv } from "../../services/environment";
import {
  type GitHubRepo,
  addCollaborator,
  createRepository,
  deleteRepository,
  enableAutoMerge,
  ensureMainBranch,
  ensureWorkflowsDeployed,
  reconcileCollaborators,
} from "../../services/github";
import { getDatasetsToken } from "../../services/github-auth";
import type { CollaboratorReconcileResult } from "../../services/github/collaborators";
import { preflightRecording, takePreflight } from "../../services/identifier-preflight";
import {
  PREPUBLISH_MIN_CLI_VERSION,
  PrepublishNotPrivateError,
  type UploadTarget,
  assertPrepublishPrivate,
  ensureAnnexMarker,
  newDepositLocation,
  prepublishNotPrivateRefusal,
  refuseUnlessPublicRootIsPrivate,
  refuseUnlessStagedIsPrivate,
  refuseWhilePromoting,
} from "../../services/prepublish";
import { mirrorReconcileRemovals, resolveRepoCollaborators } from "../../services/repo-spec";
import {
  generateDatasetUploadUrls,
  getBucketPolicy,
  markDatasetPrivate,
  s3OptionsFromEnv,
} from "../../services/s3";
import {
  alertIfPolicyFull,
  notifyIfPolicyNearCap,
  notifyStoragePolicyAlert,
  policyWriteContext,
} from "../../services/storage-policy-alert";
import { type StorageLocationRow, storageRootOf } from "../../services/storage-root.js";
import {
  generateDownloadPolicy,
  generateUploadPolicy,
  getFederationToken,
} from "../../services/sts";
import {
  explicitDatasetIdGate,
  realDatasetCreateGate,
  realDatasetServiceGate,
  uploadChannelForAuthMethod,
} from "../../services/upload-gate";
import { type Bindings, hasRole } from "../../types/bindings";
import type { DatasetsRouter } from "./shared";

/**
 * True when `userId` is a collaborator on the dataset identified by its public
 * string id. Centralizes the owner/admin-bypass authorization check shared by
 * POST /:id/upload-urls, POST /:id/upload-credentials, and
 * POST /:id/download-credentials (#190).
 */
async function isDatasetCollaborator(
  db: D1Database,
  datasetId: string,
  userId: number,
): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT 1 FROM dataset_collaborators dc JOIN datasets d ON dc.dataset_id = d.id WHERE d.dataset_id = ? AND dc.user_id = ?",
    )
    .bind(datasetId, userId)
    .first();
  return row !== null;
}

async function datasetUploadPermission(db: D1Database, userId: number, datasetId: string) {
  const grant = await db
    .prepare(
      `SELECT permission IN ('write', 'read_write') AS can_write
       FROM user_s3_permissions WHERE user_id = ? AND s3_prefix = ?`,
    )
    .bind(userId, datasetId)
    .first<{ can_write: number }>();
  if (grant?.can_write) return null;
  if (grant) {
    const message = accountCopy("collaborator.access.read_only");
    return { code: "collaborator_read_only", error: message, message };
  }
  return {
    error: "You do not have S3 upload permission for this dataset",
    message: "Request access to this dataset first",
  };
}

/**
 * Seed catalog stats from the declared file manifest (#1091). The web GUI
 * runs no enrichment at upload, so without this a fresh draft's dashboard
 * card shows nothing for subjects/size. Both numbers are already in the
 * create request; enrichment later overwrites them with authoritative
 * values, so these are first-paint seeds, not the record.
 */
export function manifestSeedStats(files: { path: string; size: number }[] | undefined): {
  bytes: number | null;
  subjects: number | null;
} {
  if (!files || files.length === 0) return { bytes: null, subjects: null };
  let bytes = 0;
  const subjects = new Set<string>();
  for (const f of files) {
    bytes += f.size;
    // Paths are dataset-root-relative with no leading slash (both the CLI and
    // the web uploader send them that way); a leading "/" would hide the
    // subject from the count, not miscount it.
    const top = f.path.split("/")[0];
    if (/^sub-[^/]+$/.test(top)) subjects.add(top);
  }
  return { bytes, subjects: subjects.size > 0 ? subjects.size : null };
}

// File schema for upload requests
const fileSchema = z.object({
  path: z.string(),
  // Zero-byte files are legal: BIDS folders carry empty placeholder files,
  // an empty-body presigned PUT is valid S3, and the web upload flow sends
  // File.size verbatim — a single empty file must not block the whole
  // create (#1084). Only negative sizes are rejected.
  size: z.number().int().nonnegative(),
  type: z.enum(["metadata", "data"]),
});

// Deposit attestation (#1077): the depositor's acceptance of the Data
// Contributor Terms, recorded on the dataset row (migration 0067). Optional at
// the wire level so pre-attestation CLIs keep working; the CLI collects it for
// every new upload. A 'redistribution' deposit must affirm no_duplicate — the
// dataset is not already on NEMAR or an upstream archive in BIDS form.
const attestationSchema = z
  .object({
    deposit_type: z.enum(["owner", "redistribution"]),
    key_status: z.enum(["destroyed", "retained"]),
    // Literal true: an attestation that does not confirm de-identification is
    // not an attestation; the CLI aborts the upload before ever sending false.
    deidentified: z.literal(true),
    no_duplicate: z.boolean().optional(),
    upstream_source: z.string().max(ATTESTATION_UPSTREAM_MAX).optional(),
  })
  .superRefine((a, ctx) => {
    if (a.deposit_type === "redistribution" && a.no_duplicate !== true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["no_duplicate"],
        message:
          "Redistribution deposits must affirm the dataset is not already archived in BIDS format",
      });
    }
    if (a.deposit_type === "owner" && a.no_duplicate !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["no_duplicate"],
        message:
          "no_duplicate only applies to redistribution deposits (owner deposits leave it unset)",
      });
    }
  });

// Create dataset schema
const createDatasetSchema = z.object({
  // Trimmed before the length checks (#1479): a stored name with a leading space sorts ahead of every title, and dedup
  // below compares names exactly, so the value written is the value compared. A whitespace-only name is "required" again.
  name: z.string().trim().min(1, "Name is required").max(200),
  description: z.string().optional(),
  files: z.array(fileSchema).optional(),
  sandbox: z.boolean().optional(), // If true, creates sandbox dataset (xx000XXX)
  attestation: attestationSchema.optional(),
  // The uploader's identifier preflight (ADR 0087), recorded inside the attestation. Unknown here
  // on purpose: the report contract's parser is the door (services/identifier-preflight.ts), and
  // a record it refuses is not stored but never fails the create.
  identifier_preflight: z.unknown().optional(),
  // Name the id instead of being allocated one. Non-production, admin, and the
  // reserved fixture band only -- see explicitDatasetIdGate. Exists because
  // ADR 0068 makes generateDatasetId structurally unable to return a reserved
  // id, so the standing fixtures that live there have no other way in through
  // the route that creates everything else.
  dataset_id: z.string().optional(),
});

/**
 * Serialize a validated attestation into the single `datasets.attestation`
 * JSON column (#1182; the six flat columns were collapsed by migration
 * 0071). Key names and value types match what that migration produced from
 * the old columns: 0/1 integers for the booleans, null for the optional
 * fields, and a UTC `YYYY-MM-DD HH:MM:SS` accepted_at (the same shape
 * SQLite's datetime('now') wrote before). `deidentified` is always 1 here:
 * the schema requires literal true. The wire contract still serves the six
 * flat attestation_* fields; the detail route explodes this JSON back out.
 */
function attestationJson(
  attestation: z.infer<typeof attestationSchema>,
  preflight: UploaderPreflight | null = null,
): string {
  return JSON.stringify({
    deposit_type: attestation.deposit_type,
    key_status: attestation.key_status,
    deidentified: 1,
    no_duplicate: attestation.no_duplicate === undefined ? null : attestation.no_duplicate ? 1 : 0,
    upstream_source: attestation.upstream_source ?? null,
    accepted_at: new Date().toISOString().replace("T", " ").slice(0, 19),
    // The identifier preflight of the files this attestation covers (ADR 0087), already parsed by
    // the report contract. Absent when none was sent: absent is "no preflight on record".
    ...(preflight ? { identifier_preflight: preflight } : {}),
  });
}

// "The upload preflight screens on the uploader's machine, refuses direct identifiers,
// records its verdict with the attestation, and is never trusted".
// "Deposit attestation is recorded, not assumed" keeps the first attested source across resumes.
export const ATTESTATION_SET_SQL = `attestation = (
  SELECT CASE
    WHEN json_valid(attestation) AND json_type(attestation, '$.upstream_source_attested') IS NOT NULL
    THEN json_set(replacement, '$.upstream_source_attested', json_extract(attestation, '$.upstream_source_attested'))
    ELSE replacement
  END
  FROM (
    SELECT CASE
      WHEN ? = 0 AND json_valid(attestation) AND json_type(attestation, '$.identifier_preflight') = 'object'
      THEN json_set(?, '$.identifier_preflight', json(json_extract(attestation, '$.identifier_preflight')))
      ELSE ?
    END AS replacement
  )
)`;

function attestationSetParams(
  column: string,
  preflight: UploaderPreflight | null,
): [number, string, string] {
  return [preflight ? 1 : 0, column, column];
}

// Sandbox file size limit: 10MB total in production (sandbox is for exercising
// the workflow, not storing real data). Non-production staging (epic #923) needs
// realistic exemplars, so it gets a larger cap; the exemplar clone tool bypasses
// this path entirely via server-side S3 copy, but direct CLI staging uploads
// still flow through here.
const SANDBOX_MAX_TOTAL_SIZE = 10 * 1024 * 1024;
const SANDBOX_MAX_TOTAL_SIZE_NONPROD = 500 * 1024 * 1024;

/**
 * Generate presigned upload URLs for data files.
 * Returns { urls, error } where error is set on failure with status and body for the response.
 */
async function generateUploadUrlsForFiles(
  env: Bindings,
  root: StorageRoot,
  files?: Array<{ path: string; size: number; type: string }>,
): Promise<{
  urls: Record<string, string>;
  error?: {
    status: number;
    body: { error: string; details?: string; dataset_id?: string; note?: string };
  };
}> {
  const datasetId = storageRootDatasetId(root);
  if (!files || files.length === 0) return { urls: {} };
  const dataFiles = files.filter((f) => f.type === "data").map((f) => f.path);
  if (dataFiles.length === 0) return { urls: {} };

  try {
    const urls = await generateDatasetUploadUrls(
      {
        bucket: env.S3_BUCKET,
        region: env.AWS_REGION,
        accessKeyId: env.AWS_ACCESS_KEY_ID,
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      },
      root,
      dataFiles,
    );
    return { urls };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    if (message.includes("Invalid file path")) {
      return { urls: {}, error: { status: 400, body: { error: message } } };
    }
    console.error(`Failed to generate presigned URLs for ${datasetId}:`, error);
    return {
      urls: {},
      error: {
        status: 500,
        body: {
          error: "Failed to generate upload URLs",
          details: message,
          dataset_id: datasetId,
          note: "Dataset exists but upload URLs could not be generated. Re-run the upload.",
        },
      },
    };
  }
}

/**
 * Before any credential or URL for `root` leaves the Worker: the dataset's storage is private, or this
 * throws. A staged root is private by the policy's one static entry, which is read and tested here and
 * never written. A public root gets its own carve-out, as before.
 */
async function secureDatasetStorage(env: Bindings, root: StorageRoot): Promise<void> {
  const options = s3OptionsFromEnv(env);
  if (isPrepublishRoot(root)) {
    await assertPrepublishPrivate(options);
    return;
  }
  try {
    const written = await markDatasetPrivate(
      options,
      storageRootDatasetId(root),
      policyWriteContext(env),
    );
    await notifyIfPolicyNearCap(env, written);
  } catch (error) {
    await alertIfPolicyFull(env, error);
    throw error;
  }
}

/** Stable log tag for a create rollback that left something behind. */
const ROLLBACK_INCOMPLETE_TAG = "[datasets:rollback-incomplete]";

/**
 * Undo a create that failed after its id was claimed and its repository was
 * created (#2497). The owner's S3 permission is always removed (its prefix
 * was never secured). The repository is deleted with `deleteRepository` and
 * the `getDatasetsToken` token, exactly as the admin dataset delete does
 * (`services/deletion.ts`), and only then the claimed `datasets` row: if the
 * repository cannot be deleted, the row is kept and records the repository's
 * name, so the leftover stays findable by its id. Anything left behind is
 * logged with `ROLLBACK_INCOMPLETE_TAG` and mailed to the admins. Returns the
 * names of what could not be removed (empty when complete).
 */
async function rollBackNewDataset(
  env: Bindings,
  datasetId: string,
  userId: number,
  repoFullName: string,
  pat: string,
): Promise<string[]> {
  const db = env.DB;
  const leftovers: string[] = [];
  try {
    await db
      .prepare("DELETE FROM user_s3_permissions WHERE user_id = ? AND s3_prefix = ?")
      .bind(userId, datasetId)
      .run();
  } catch (err) {
    console.error(`[datasets] rollback: could not delete S3 permission for ${datasetId}:`, err);
    leftovers.push("s3_permission");
  }
  let repoDeleted = false;
  try {
    await deleteRepository(datasetId, pat);
    repoDeleted = true;
  } catch (err) {
    console.error(`[datasets] rollback: could not delete repository ${datasetId}:`, err);
    leftovers.push("github_repository");
  }
  try {
    if (repoDeleted) {
      await db.prepare("DELETE FROM datasets WHERE dataset_id = ?").bind(datasetId).run();
    } else {
      await db
        .prepare("UPDATE datasets SET github_repo = ? WHERE dataset_id = ?")
        .bind(repoFullName, datasetId)
        .run();
      leftovers.push("dataset_row");
    }
  } catch (err) {
    console.error(`[datasets] rollback: could not settle dataset row ${datasetId}:`, err);
    leftovers.push("dataset_row");
  }
  if (leftovers.length > 0) {
    console.error(
      `${ROLLBACK_INCOMPLETE_TAG} ${datasetId} (${repoFullName}) left behind: ${leftovers.join(", ")}`,
    );
    await notifyStoragePolicyAlert(env, { condition: "rollback_incomplete", datasetId, leftovers });
  }
  return leftovers;
}

export function registerUploadRoutes(datasetRoutes: DatasetsRouter): void {
  /**
   * POST /datasets - Create a new dataset
   *
   * Creates GitHub repo, assigns dataset ID, and returns presigned URLs for upload.
   * Uses backend-scoped credentials for presigned URL generation.
   * Authorization enforced via user_s3_permissions in D1.
   */
  datasetRoutes.post(
    "/",
    authMiddleware,
    cliVersionGuard,
    zValidator("json", createDatasetSchema),
    async (c) => {
      const {
        name,
        description,
        files,
        sandbox: requestedSandbox,
        attestation,
        identifier_preflight: preflightField,
        dataset_id: requestedDatasetId,
      } = c.req.valid("json");
      const user = c.get("user");
      const db = c.env.DB;
      const preflight = takePreflight(preflightField, attestation !== undefined);
      // One serialization for both writes below (the resume branch's UPDATE and the claim
      // INSERT), so the preflight cannot ride one and not the other.
      const attestationColumn = attestation
        ? attestationJson(attestation, preflight.preflight)
        : null;

      // Non-production environments can only create sandbox (xx-prefix) datasets.
      // This prevents dev from minting real nm-prefix dataset IDs.
      const environment = c.env.ENVIRONMENT;
      if (!environment) {
        console.warn(
          "[datasets] ENVIRONMENT not configured; defaulting to non-production (sandbox-only)",
        );
      }
      // TWO predicates, deliberately, because this route runs two rules whose
      // SAFE directions are opposite. One variable cannot serve both, and an
      // earlier version of this epic tried: it replaced the literal comparison
      // with `!isNonProductionEnv` for the named-id gate's benefit and thereby
      // INVERTED the allocation rule underneath it. Measured on the composed
      // branch before this was caught: `ENVIRONMENT` unset and no `dataset_id`
      // allocated `nm000108`, a real id, where it had always allocated
      // `xx000001`. That is the exact collision class ADR 0068 exists to
      // prevent, introduced by a change made to prevent a different one.
      //
      // Allocation: an UNRECOGNIZED environment must force sandbox, so the
      // literal comparison is right here. Unknown means "not production" in the
      // restrictive direction.
      const forceSandbox = c.env.ENVIRONMENT !== "production";
      // Naming a reserved id: an UNRECOGNIZED environment must refuse, so the
      // allowlist is right here. Unknown means "treat as production" in the
      // permissive direction. Matches webhooks/github.ts, services/deletion.ts
      // and services/exemplar.ts.
      const isProduction = !isNonProductionEnv(c.env);

      // A named id is gated before anything reads it (ADR 0068, #1432).
      if (requestedDatasetId !== undefined) {
        const gate = explicitDatasetIdGate({
          isProduction,
          isAdmin: hasRole(user.role, "admin"),
          datasetId: requestedDatasetId,
        });
        if (gate) {
          console.warn(
            `[datasets] explicit id refused: id=${requestedDatasetId} user=${user.username} reason=${gate.error}`,
          );
          return c.json(gate, 403);
        }
      }

      // Non-production forces sandbox, EXCEPT for a named reserved id, whose
      // prefix decides. The forcing exists to stop dev minting real nm ids; a
      // reserved id is one the allocator can never mint for anybody, so naming
      // one does not do that. Derived from the id rather than from the
      // request's `sandbox` flag, so the two can never disagree.
      const sandbox =
        requestedDatasetId !== undefined
          ? isSandboxDatasetId(requestedDatasetId)
          : forceSandbox
            ? true
            : !!requestedSandbox;

      if (forceSandbox && requestedDatasetId === undefined && !requestedSandbox) {
        console.warn(
          `[datasets] Non-production env: forcing sandbox=true for user ${user.username} (requested: ${requestedSandbox})`,
        );
      }

      // Non-sandbox (real) dataset creation is gated on account kind first
      // (epic #1272 phase 4, #1284; ADR 0048: a `test`-kind account may only
      // own `xx` sandbox datasets), then service access, then — on the CLI
      // channel — sandbox training (website ADR 0010, #1013; ADR 0040 phase
      // 2 for the channel). The channel comes from the credential that
      // authenticated this request, never from the request body. See
      // services/upload-gate.ts.
      if (!sandbox) {
        const userStatus = await db
          .prepare("SELECT service_access, sandbox_completed, account_kind FROM users WHERE id = ?")
          .bind(user.id)
          .first<{
            service_access: number;
            sandbox_completed: number;
            account_kind: AccountKind;
          }>();

        const gate = realDatasetCreateGate(
          {
            service_access: userStatus?.service_access ?? 0,
            sandbox_completed: userStatus?.sandbox_completed ?? 0,
            // `person` (the fail-safe default) when the row could not be
            // read, matching `service_access`'s own `?? 0` fallback -- an
            // unreadable kind must not be treated as an automatic refusal
            // here (the OTHER two fields already gate an unreadable row
            // closed).
            account_kind: userStatus?.account_kind ?? "person",
          },
          uploadChannelForAuthMethod(c.get("authMethod")),
        );
        if (gate) return c.json(gate, 403);
      }

      // Validate sandbox file size limit (larger outside production, see const)
      // `isProduction` (the allowlist) is right here too: an unrecognized
      // environment gets production's SMALLER cap, which is the restrictive
      // direction. This is a deliberate tightening over the literal comparison,
      // which gave an unknown environment the larger non-production cap.
      const sandboxMaxTotalSize = isProduction
        ? SANDBOX_MAX_TOTAL_SIZE
        : SANDBOX_MAX_TOTAL_SIZE_NONPROD;
      if (sandbox && files && files.length > 0) {
        const totalSize = manifestSeedStats(files).bytes ?? 0;
        if (totalSize > sandboxMaxTotalSize) {
          const sizeMB = (totalSize / (1024 * 1024)).toFixed(2);
          const limitMB = (sandboxMaxTotalSize / (1024 * 1024)).toFixed(0);
          return c.json(
            {
              error: "Sandbox file size limit exceeded",
              message: `Sandbox datasets are limited to ${limitMB}MB total. Your dataset is ${sizeMB}MB. Sandbox is for testing the workflow, not storing real data.`,
              total_size: totalSize,
              limit: sandboxMaxTotalSize,
            },
            400,
          );
        }
      }

      // S3 credentials: use backend-owned credentials for presigned URL generation.
      // Authorization is enforced via user_s3_permissions in D1, not IAM policies.

      // Server-side dedup: if this user already has an incomplete dataset with the
      // same name, return it instead of creating a new one. This prevents phantom
      // datasets when the CLI loses .nemar/config.json and retries.
      // "Incomplete" = private, no DOI, no version records, has a GitHub repo.
      // Skipped for a named id: dedup matches on (owner, name, sandbox) and
      // would return a DIFFERENT dataset than the one named, which is the one
      // answer an operator naming an id can never want. The named id's own
      // uniqueness check below is the right conflict signal.
      const existingIncomplete =
        requestedDatasetId !== undefined
          ? null
          : await db
              .prepare(
                `SELECT d.dataset_id, d.storage_location, d.github_repo
           FROM datasets d
           WHERE d.owner_user_id = ?
             AND trim(d.name, ' ' || char(9, 10, 11, 12, 13, 160, 65279)) = ?
             AND d.is_sandbox = ?
             AND d.visibility = 'private'
             AND d.concept_doi IS NULL
             AND d.github_repo IS NOT NULL AND d.github_repo != ''
             AND NOT EXISTS (
               SELECT 1 FROM dataset_versions dv WHERE dv.dataset_id = d.dataset_id
             )
           ORDER BY d.created_at DESC
           LIMIT 1`,
              )
              .bind(user.id, name, sandbox ? 1 : 0)
              .first<StorageLocationRow & { github_repo: string }>();

      if (existingIncomplete) {
        console.log(
          `[datasets] Dedup hit: returning existing incomplete dataset ${existingIncomplete.dataset_id} for user ${user.username}, name "${name}"`,
        );

        const datasetId = existingIncomplete.dataset_id;
        // Where the row says, not where the switch says: a dataset stays where it was created.
        const root = storageRootOf(existingIncomplete);
        const githubRepo = existingIncomplete.github_repo;
        const promoting = refuseWhilePromoting(existingIncomplete);
        if (promoting) return c.json(promoting, 409);
        if (isPrepublishRoot(root)) {
          const tooOld = refuseOldCli(c, PREPUBLISH_MIN_CLI_VERSION);
          if (tooOld) return tooOld;
        }

        // A resumed create is the same depositor re-affirming: record the
        // attestation they sent now (also backfills rows whose original
        // create predated attestation collection). Failure here must not
        // block the resume; the column stays NULL and the next attempt
        // records it.
        let attestationStored = false;
        if (attestationColumn) {
          try {
            await db
              .prepare(`UPDATE datasets SET ${ATTESTATION_SET_SQL} WHERE dataset_id = ?`)
              .bind(...attestationSetParams(attestationColumn, preflight.preflight), datasetId)
              .run();
            attestationStored = true;
          } catch (err) {
            console.error(`Failed to record attestation on resumed ${datasetId}:`, err);
          }
        }

        // Re-seed subjects/size from the manifest sent with this resume
        // (#1091): the row predates the seed columns or carries a stale
        // selection. The dedup WHERE does NOT prove enrichment never ran (a
        // pushed-then-lost-config dataset can be enriched while still
        // "incomplete"), so the metadata_updated_at guard keeps this seed off
        // any row writeDatasetMetadataColumns has already stamped. Non-fatal.
        const resumeSeed = manifestSeedStats(files);
        if (resumeSeed.bytes !== null) {
          try {
            await db
              .prepare(
                "UPDATE datasets SET subject_count = ?, file_size = ? WHERE dataset_id = ? AND json_extract(sweep_stamps, '$.metadata_updated_at') IS NULL",
              )
              .bind(resumeSeed.subjects, resumeSeed.bytes, datasetId)
              .run();
          } catch (err) {
            console.error(`Failed to seed manifest stats on resumed ${datasetId}:`, err);
          }
        }

        // Ensure the resumed dataset is still private before re-issuing upload
        // URLs (idempotent; covers rows created before this invariant existed or
        // whose carve-out was lost). Fail closed.
        try {
          await secureDatasetStorage(c.env, root);
        } catch (s3Error) {
          if (s3Error instanceof PrepublishNotPrivateError) {
            return c.json(await prepublishNotPrivateRefusal(c.env, datasetId, s3Error), 503);
          }
          const s3Msg = s3Error instanceof Error ? s3Error.message : String(s3Error);
          console.error(`Failed to mark resumed dataset ${datasetId} private:`, s3Msg);
          return c.json(
            {
              error: "Failed to secure dataset storage",
              dataset_id: datasetId,
              note: "Could not confirm the dataset's S3 storage is private, so upload was not resumed. Retry shortly; an administrator should check the bucket policy if this persists.",
            },
            500,
          );
        }

        // Generate fresh presigned URLs for the resumed upload
        const { urls: uploadUrls, error: urlError } = await generateUploadUrlsForFiles(
          c.env,
          root,
          files,
        );
        if (urlError) {
          return c.json(urlError.body, urlError.status as 400 | 500);
        }

        return c.json(
          {
            message: "Resuming existing incomplete dataset",
            resumed: true,
            ...preflightRecording(preflight, attestationStored),
            dataset: {
              id: datasetId,
              dataset_id: datasetId,
              name,
              description: description || null,
              github_repo: githubRepo,
              github_url: `https://github.com/${githubRepo}`,
              ssh_url: `git@github.com:${githubRepo}.git`,
              s3_prefix: storageRootWirePrefix(root),
            },
            upload_urls: uploadUrls,
            s3_config: {
              bucket: c.env.S3_BUCKET,
              region: c.env.AWS_REGION,
              public_url: `https://${c.env.S3_BUCKET}.s3.${c.env.AWS_REGION}.amazonaws.com`,
            },
          },
          200,
        );
      }

      // Where the new dataset is stored (ADR 0194), decided once, here.
      const location = newDepositLocation(c.env);
      const staged = location === "prepublish";
      if (staged) {
        const tooOld = refuseOldCli(c, PREPUBLISH_MIN_CLI_VERSION);
        if (tooOld) return tooOld;
        // Before an id is claimed and a repository created, so that a prefix which is not private
        // costs neither. It is proven again below, when the first URL is about to be issued.
        try {
          await assertPrepublishPrivate(s3OptionsFromEnv(c.env));
        } catch (error) {
          const refusal = await prepublishNotPrivateRefusal(c.env, null, error);
          return c.json({ ...refusal, error: `No dataset was created. ${refusal.error}` }, 503);
        }
      }

      // Bucket-policy headroom BEFORE anything is claimed or created (#2497). A
      // staged dataset adds no entry, so a full policy does not refuse it.
      // Every other new dataset adds a private carve-out to one shared policy
      // document capped by AWS at 20,480 bytes; when it was full, every
      // create claimed an id, created a GitHub repository and only then
      // failed at the carve-out, leaving both behind. Refusing here leaves
      // nothing behind.
      //
      // The check is ADVISORY (lead decision on #2500, ADR 0145): a policy
      // that cannot be READ is not a refusal here. The check is inconclusive,
      // and the create goes on to the carve-out write, which fails closed and
      // rolls the create back (below). Storage is never
      // left unsecured on either path; this check only saves the round trip
      // through GitHub when the answer is already known.
      let currentPolicy: Awaited<ReturnType<typeof getBucketPolicy>> | undefined;
      try {
        if (!staged) currentPolicy = await getBucketPolicy(s3OptionsFromEnv(c.env));
      } catch (policyError) {
        const msg = policyError instanceof Error ? policyError.message : String(policyError);
        console.error(
          `${POLICY_FULL_TAG} headroom check inconclusive, bucket policy unreadable: ${msg}`,
        );
      }
      if (currentPolicy !== undefined) {
        const headroom = hasHeadroomForNewDataset(currentPolicy, c.env.S3_BUCKET);
        if (!headroom.ok) {
          console.error(
            `${POLICY_FULL_TAG} dataset creation refused for user ${user.username}: ` +
              `one more carve-out would make the bucket policy ${headroom.bytes} of ` +
              `${MAX_BUCKET_POLICY_BYTES} bytes (#2497)`,
          );
          await notifyStoragePolicyAlert(c.env, {
            condition: "full",
            bytes: headroom.bytes,
            capBytes: MAX_BUCKET_POLICY_BYTES,
          });
          return c.json(
            {
              error: "Storage policy full, administrators notified",
              note: "No dataset was created. NEMAR cannot mark new dataset storage private until an administrator frees space in the bucket policy. Retry later.",
            },
            503,
          );
        }
      }

      // Generate dataset ID (xx000XXX for sandbox, nm000XXX for regular).
      // There is a TOCTOU gap between ID generation (SELECT) and the INSERT
      // below. The UNIQUE constraint on datasets.dataset_id prevents duplicates;
      // we retry on conflict to handle the rare concurrent-creation case.
      // Sandbox ID range partition (epic #923): prod caps at SANDBOX_ID_CEILING
      // (89999), dev/test floors at SANDBOX_ID_FLOOR (90001), so the shared
      // nemarDatasets org never has xx repo-name collisions. Unset -> full range.
      const parseRangeBound = (v: string | undefined, name: string): number | undefined => {
        if (!v) return undefined;
        const n = Number.parseInt(v, 10);
        if (!Number.isFinite(n)) {
          // A typo'd bound must not silently revert to the full xx range and let
          // prod/dev collide again unnoticed; surface it (mirrors the ENVIRONMENT
          // warning above).
          console.warn(
            `[datasets] ${name}="${v}" is not a valid number; ignoring (sandbox ID partition weakened for this bound)`,
          );
          return undefined;
        }
        return n;
      };
      const sandboxIdFloor = parseRangeBound(c.env.SANDBOX_ID_FLOOR, "SANDBOX_ID_FLOOR");
      const sandboxIdCeiling = parseRangeBound(c.env.SANDBOX_ID_CEILING, "SANDBOX_ID_CEILING");

      let datasetId: string;
      let root: StorageRoot;
      const MAX_ID_RETRIES = 3;
      for (let attempt = 0; ; attempt++) {
        // A named id is not allocated and must not be retried: the retry loop
        // exists to walk past a concurrent claim, and walking past a NAMED id
        // would silently create a different dataset than the operator asked
        // for. A collision is a conflict, reported as one.
        datasetId =
          requestedDatasetId ??
          (await generateDatasetId(db, !!sandbox, { sandboxIdFloor, sandboxIdCeiling }));
        try {
          // Claim the ID early with a minimal INSERT to close the TOCTOU gap.
          // license/license_tier are intentionally omitted: no license is known
          // at upload time, so license_tier rests on its NOT NULL DEFAULT
          // 'unknown' (0034) until enrichment sets the real value via
          // writeDatasetCatalogFields. If `license` is ever added here, add
          // license_tier alongside it or the tier will stay stale (#653).
          // The attestation JSON (0067, collapsed to one column by 0071)
          // rides the claim INSERT because it is known at create time; NULL
          // means "no attestation on record" (pre-attestation CLIs,
          // server-side imports).
          // Manifest-derived seeds (#1091): subjects/size are known from the
          // declared file list, so the dashboard card is populated from the
          // first render; enrichment overwrites with authoritative values.
          const seed = manifestSeedStats(files);
          const claimed = await db
            .prepare(
              `INSERT INTO datasets (dataset_id, name, description, owner_user_id, github_repo, is_sandbox, visibility,
                subject_count, file_size, attestation, storage_location)
             VALUES (?, ?, ?, ?, '', ?, 'private', ?, ?, ?, ?)
             RETURNING dataset_id, storage_location`,
            )
            .bind(
              datasetId,
              name,
              description || null,
              user.id,
              sandbox ? 1 : 0,
              seed.subjects,
              seed.bytes,
              attestationColumn,
              location,
            )
            .first<StorageLocationRow>();
          if (!claimed) throw new Error("the claim returned no row");
          root = storageRootOf(claimed);
          break; // ID claimed successfully
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (requestedDatasetId !== undefined && msg.includes("UNIQUE constraint failed")) {
            return c.json(
              {
                error: "Dataset id already exists",
                dataset_id: requestedDatasetId,
                // Deliberately NOT "run delete-dataset". Two reasons, both
                // learned the hard way in review:
                //
                // 1. The reserved band is where the STANDING fixtures live, and
                //    their whole value is that they persist. nm099998 is the
                //    anonymous deposit, whose value accrues the longer it stays
                //    concealed, and nm099999 has a reset endpoint rather than a
                //    delete/recreate cycle. Blanket delete advice aimed at this
                //    band is aimed at them.
                // 2. It used to be worse: for a reserved `nm` id the command
                //    did not work off production at all. #1440 fixed that by
                //    fencing the cascade on OWNERSHIP, and making
                //    delete-then-recreate work on the only worker that can
                //    rebuild a fixture was one of its four motivating defects.
                //    So the note no longer warns the operator off it -- it just
                //    stops short of recommending deletion in a band whose
                //    contents are supposed to persist.
                note: "Naming an id never overwrites an existing dataset. The reserved band holds standing fixtures that are meant to persist, so check what is there before removing anything. A non-production worker may cascade-delete only the ids it owns: the dev range (xx090000-xx099999) and its declared reserved fixtures.",
              },
              409,
            );
          }
          if (attempt < MAX_ID_RETRIES - 1 && msg.includes("UNIQUE constraint failed")) {
            continue; // Retry with a new ID
          }
          console.error("Failed to reserve dataset ID:", err);
          return c.json({ error: "Failed to reserve dataset ID" }, 500);
        }
      }

      // Create GitHub repository
      const pat = await getDatasetsToken(c.env);
      let githubRepo: GitHubRepo;
      try {
        githubRepo = await createRepository(
          datasetId,
          `${name} - NEMAR Dataset`,
          true, // Private - owner added as collaborator
          pat,
        );
      } catch (error) {
        console.error("Failed to create GitHub repo:", error);
        // Clean up the claimed dataset row
        await db.prepare("DELETE FROM datasets WHERE dataset_id = ?").bind(datasetId).run();
        return c.json({ error: "Failed to create GitHub repository" }, 500);
      }

      // Add dataset owner as maintainer
      try {
        await addCollaborator(datasetId, user.github_username, "maintain", pat);
      } catch (error) {
        console.error("Failed to add owner as collaborator:", error);
      }

      // Record S3 permission in D1 (sole authorization source; skip for admins)
      if (!hasRole(user.role, "admin")) {
        try {
          await db
            .prepare(
              "INSERT INTO user_s3_permissions (user_id, s3_prefix, permission, granted_by) VALUES (?, ?, 'read_write', ?)",
            )
            .bind(user.id, datasetId, user.id)
            .run();
        } catch (error) {
          console.error("Failed to record S3 permission for dataset:", datasetId, error);
          // Roll back like a failed carve-out (#2497): no orphan row or repo.
          const leftovers = await rollBackNewDataset(
            c.env,
            datasetId,
            user.id,
            githubRepo.full_name,
            pat,
          );
          return c.json(
            {
              error: "Failed to configure S3 access for dataset",
              dataset_id: datasetId,
              rolled_back: leftovers.length === 0,
              note:
                leftovers.length === 0
                  ? "S3 upload permissions could not be configured, so the dataset was not created. Retry `nemar dataset upload`."
                  : `S3 upload permissions could not be configured, and the rollback could not remove: ${leftovers.join(", ")}. Administrators have been notified.`,
            },
            500,
          );
        }
      }

      // NOTE: Branch protection is applied in the finalize endpoint after initial upload

      // Make sure the new dataset is not publicly readable BEFORE issuing any
      // upload URL. The bucket is public-by-default; objects are anonymously
      // readable unless their prefix is listed private in the bucket policy. A
      // staged dataset is covered by the static entry, which is proven here; any
      // other gets a carve-out of its own. Either way, fail closed here rather
      // than hand out upload URLs for an un-secured prefix.
      //
      // On failure, roll the create back (#2497): delete the repository, the
      // S3 permission and the claimed row, so a refused create leaves no
      // orphan. No upload URL is ever issued on this path.
      try {
        await secureDatasetStorage(c.env, root);
      } catch (s3Error) {
        const s3Msg = s3Error instanceof Error ? s3Error.message : String(s3Error);
        const notPrivate =
          s3Error instanceof PrepublishNotPrivateError
            ? await prepublishNotPrivateRefusal(c.env, datasetId, s3Error)
            : null;
        if (!notPrivate) {
          console.error(`Failed to mark new dataset ${datasetId} private: ${s3Msg}`);
        }
        const leftovers = await rollBackNewDataset(
          c.env,
          datasetId,
          user.id,
          githubRepo.full_name,
          pat,
        );
        return c.json(
          {
            error: "Failed to secure dataset storage",
            ...notPrivate,
            dataset_id: datasetId,
            rolled_back: leftovers.length === 0,
            note:
              leftovers.length === 0
                ? `The dataset's S3 storage could not be marked private, so the dataset was not created and nothing was uploaded.${notPrivate ? "" : " Retry `nemar dataset upload`; an administrator should check the bucket policy if this persists."}`
                : `The dataset's S3 storage could not be marked private, so nothing was uploaded, and the rollback could not remove: ${leftovers.join(", ")}. Administrators have been notified.`,
          },
          500,
        );
      }

      // Generate presigned URLs, then record the repository and the audit
      // row. Any failure here rolls the create back like the branches above
      // (#2497); the carve-out may stay, which is harmless (ADR 0145).
      let uploadUrls: Record<string, string>;
      try {
        const generated = await generateUploadUrlsForFiles(c.env, root, files);
        if (generated.error) {
          const leftovers = await rollBackNewDataset(
            c.env,
            datasetId,
            user.id,
            githubRepo.full_name,
            pat,
          );
          return c.json(
            {
              ...generated.error.body,
              dataset_id: datasetId,
              rolled_back: leftovers.length === 0,
              note:
                leftovers.length === 0
                  ? "Upload URLs could not be generated, so the dataset was not created. Fix the request and retry."
                  : `Upload URLs could not be generated, and the rollback could not remove: ${leftovers.join(", ")}. Administrators have been notified.`,
            },
            generated.error.status as 400 | 500,
          );
        }
        uploadUrls = generated.urls;

        // Update the claimed dataset record with the GitHub repo info
        await db
          .prepare("UPDATE datasets SET github_repo = ? WHERE dataset_id = ?")
          .bind(githubRepo.full_name, datasetId)
          .run();

        // Audit log
        await db
          .prepare(
            `INSERT INTO audit_log (user_id, action, resource_type, resource_id, details)
             VALUES (?, 'dataset_created', 'dataset', ?, ?)`,
          )
          .bind(user.id, datasetId, JSON.stringify({ name, file_count: files?.length || 0 }))
          .run();
      } catch (finishError) {
        console.error(`Failed to finish creating ${datasetId}:`, finishError);
        const leftovers = await rollBackNewDataset(
          c.env,
          datasetId,
          user.id,
          githubRepo.full_name,
          pat,
        );
        return c.json(
          {
            error: "Failed to create dataset",
            dataset_id: datasetId,
            rolled_back: leftovers.length === 0,
            note:
              leftovers.length === 0
                ? "The dataset could not be recorded, so it was not created. Retry `nemar dataset upload`."
                : `The dataset could not be recorded, and the rollback could not remove: ${leftovers.join(", ")}. Administrators have been notified.`,
          },
          500,
        );
      }

      // Note: We no longer return AWS credentials to the CLI
      // The CLI will use the presigned URLs for upload
      return c.json(
        {
          message: "Dataset created successfully",
          resumed: false,
          // The claim INSERT above carried the attestation, and with it the preflight.
          ...preflightRecording(preflight, true),
          dataset: {
            id: datasetId,
            dataset_id: datasetId,
            name,
            description: description || null,
            github_repo: githubRepo.full_name,
            github_url: githubRepo.html_url,
            ssh_url: githubRepo.ssh_url,
            s3_prefix: storageRootWirePrefix(root),
          },
          upload_urls: uploadUrls,
          s3_config: {
            bucket: c.env.S3_BUCKET,
            region: c.env.AWS_REGION,
            public_url: `https://${c.env.S3_BUCKET}.s3.${c.env.AWS_REGION}.amazonaws.com`,
          },
        },
        201,
      );
    },
  );

  /**
   * PUT /datasets/:id/attestation - Record the deposit attestation, and the identifier preflight
   * with it, on a dataset an upload is resuming (ADR 0087).
   *
   * A resume from the CLI's local config never calls POST /datasets, so the attestation answered
   * at the prompt, and the preflight of the files about to be sent, would otherwise not reach the
   * row at all. This records both exactly as the create call's own resume path does. Owner or
   * admin only, and only while the dataset is private and has never been published: an upload's
   * attestation is a statement about a deposit, and a published dataset's is settled. The
   * preflight is parsed by the report contract and, if refused, not stored; the attestation is
   * recorded either way, and the response says which.
   */
  const recordAttestationSchema = z.object({
    attestation: attestationSchema,
    identifier_preflight: z.unknown().optional(),
  });

  datasetRoutes.put(
    "/:id/attestation",
    authMiddleware,
    cliVersionGuard,
    zValidator("json", recordAttestationSchema),
    async (c) => {
      const datasetId = c.req.param("id");
      const { attestation, identifier_preflight: preflightField } = c.req.valid("json");
      const user = c.get("user");
      const db = c.env.DB;

      const dataset = await db
        .prepare("SELECT owner_user_id FROM datasets WHERE dataset_id = ?")
        .bind(datasetId)
        .first<{ owner_user_id: number }>();
      if (!dataset) return c.json({ error: "Dataset not found" }, 404);
      if (dataset.owner_user_id !== user.id && !hasRole(user.role, "admin")) {
        return c.json({ error: "Only the dataset owner can record its attestation" }, 403);
      }
      const preflight = takePreflight(preflightField, true);
      // The publication guard lives in the statement alone, so a publication that lands between
      // the read above and this write cannot be overwritten, and there is one guard to test.
      const result = await db
        .prepare(
          `UPDATE datasets SET ${ATTESTATION_SET_SQL} WHERE dataset_id = ? AND visibility = 'private' AND first_published_at IS NULL`,
        )
        .bind(
          ...attestationSetParams(
            attestationJson(attestation, preflight.preflight),
            preflight.preflight,
          ),
          datasetId,
        )
        .run();
      if ((result.meta?.changes ?? 0) !== 1) {
        return c.json(
          {
            error: "Cannot record an attestation on a published dataset",
            message:
              "The attestation of a dataset that is public, or was ever published, is not re-recorded.",
          },
          409,
        );
      }
      return c.json({ recorded: true, ...preflightRecording(preflight, true) }, 200);
    },
  );

  /**
   * POST /datasets/:id/upload-urls - Get presigned URLs for additional uploads
   */
  const uploadUrlsSchema = z.object({
    files: z.array(z.string()).min(1, "At least one file path required"),
  });

  datasetRoutes.post(
    "/:id/upload-urls",
    authMiddleware,
    zValidator("json", uploadUrlsSchema),
    async (c) => {
      const datasetId = c.req.param("id");
      const { files } = c.req.valid("json");
      const user = c.get("user");
      const db = c.env.DB;

      // Verify dataset exists and user is owner or collaborator
      const dataset = await db
        .prepare(
          "SELECT dataset_id, storage_location, owner_user_id, is_sandbox, visibility, source, is_exemplar FROM datasets WHERE dataset_id = ?",
        )
        .bind(datasetId)
        .first<UploadTarget & { owner_user_id: number; is_sandbox: number }>();

      if (!dataset) {
        return c.json({ error: "Dataset not found" }, 404);
      }

      if (dataset.owner_user_id !== user.id && !hasRole(user.role, "admin")) {
        // Check if user is a collaborator
        const isCollaborator = await isDatasetCollaborator(db, datasetId, user.id);

        if (!isCollaborator) {
          return c.json(
            { error: "Only dataset owner or collaborators can request upload URLs" },
            403,
          );
        }
      }

      // Check if user has permission for this dataset prefix
      if (!hasRole(user.role, "admin")) {
        const refusal = await datasetUploadPermission(db, user.id, datasetId);
        if (refusal) return c.json(refusal, 403);

        // Pushing bytes to a real dataset requires service access (website ADR 0010,
        // #1013), even for collaborators: a collaborator keeps download but
        // cannot upload without passing export-control review. Sandbox datasets
        // are exempt (capped training playground).
        if (!dataset.is_sandbox) {
          const su = await db
            .prepare("SELECT service_access FROM users WHERE id = ?")
            .bind(user.id)
            .first<{ service_access: number }>();
          const gate = realDatasetServiceGate({ service_access: su?.service_access ?? 0 });
          if (gate) return c.json(gate, 403);
        }
      }

      const promoting = refuseWhilePromoting(dataset);
      if (promoting) return c.json(promoting, 409);
      const root = storageRootOf(dataset);
      const notPrivate = await refuseUnlessStagedIsPrivate(c.env, root);
      if (notPrivate) return c.json(notPrivate, 503);
      const open = await refuseUnlessPublicRootIsPrivate(c.env, dataset);
      if (open) return c.json(open.body, open.status);

      // Generate presigned URLs using backend credentials
      let uploadUrls: Record<string, string>;
      try {
        uploadUrls = await generateDatasetUploadUrls(
          {
            bucket: c.env.S3_BUCKET,
            region: c.env.AWS_REGION,
            accessKeyId: c.env.AWS_ACCESS_KEY_ID,
            secretAccessKey: c.env.AWS_SECRET_ACCESS_KEY,
          },
          root,
          files,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        if (message.includes("Invalid file path")) {
          return c.json({ error: message }, 400);
        }
        throw error;
      }

      return c.json({ upload_urls: uploadUrls });
    },
  );

  // Schema for upload credentials request
  const uploadCredentialsSchema = z.object({
    duration_seconds: z.number().int().min(900).max(7200).optional(),
  });

  /**
   * POST /datasets/:id/upload-credentials - Get temporary S3 credentials
   *
   * Returns STS temporary credentials scoped to PutObject on the dataset's
   * objects/ prefix. Intended for use with `aws s3 sync` for faster uploads
   * than presigned URLs.
   */
  datasetRoutes.post(
    "/:id/upload-credentials",
    authMiddleware,
    cliVersionGuard,
    zValidator("json", uploadCredentialsSchema),
    async (c) => {
      const datasetId = c.req.param("id");
      const { duration_seconds } = c.req.valid("json");
      const user = c.get("user");
      const db = c.env.DB;

      if (!isValidDatasetId(datasetId)) {
        return c.json({ error: "Invalid dataset ID format" }, 400);
      }

      // Verify dataset exists and user is owner or collaborator
      const dataset = await db
        .prepare(
          "SELECT dataset_id, storage_location, owner_user_id, is_sandbox, visibility, source, is_exemplar FROM datasets WHERE dataset_id = ?",
        )
        .bind(datasetId)
        .first<UploadTarget & { owner_user_id: number; is_sandbox: number }>();

      if (!dataset) {
        return c.json({ error: "Dataset not found" }, 404);
      }

      if (dataset.owner_user_id !== user.id && !hasRole(user.role, "admin")) {
        const isCollaborator = await isDatasetCollaborator(db, datasetId, user.id);

        if (!isCollaborator) {
          return c.json(
            { error: "Only dataset owner or collaborators can request upload credentials" },
            403,
          );
        }
      }

      // Non-admin users need explicit S3 permission for this prefix
      if (!hasRole(user.role, "admin")) {
        const refusal = await datasetUploadPermission(db, user.id, datasetId);
        if (refusal) return c.json(refusal, 403);

        // Real-dataset uploads require service access (website ADR 0010, #1013).
        // Collaborators keep download but cannot push bytes without passing
        // export-control review. Sandbox datasets are exempt.
        if (!dataset.is_sandbox) {
          const su = await db
            .prepare("SELECT service_access FROM users WHERE id = ?")
            .bind(user.id)
            .first<{ service_access: number }>();
          const gate = realDatasetServiceGate({ service_access: su?.service_access ?? 0 });
          if (gate) return c.json(gate, 403);
        }
      }

      const promoting = refuseWhilePromoting(dataset);
      if (promoting) return c.json(promoting, 409);
      const root = storageRootOf(dataset);
      if (isPrepublishRoot(root)) {
        const tooOld = refuseOldCli(c, PREPUBLISH_MIN_CLI_VERSION);
        if (tooOld) return tooOld;
        const notPrivate = await refuseUnlessStagedIsPrivate(c.env, root);
        if (notPrivate) return c.json(notPrivate, 503);
        try {
          await ensureAnnexMarker(s3OptionsFromEnv(c.env), root);
        } catch (error) {
          console.error(`Failed to prepare the git-annex marker of ${datasetId}:`, error);
          return c.json({ error: "Failed to generate upload credentials" }, 502);
        }
      }

      const open = await refuseUnlessPublicRootIsPrivate(c.env, dataset);
      if (open) return c.json(open.body, open.status);

      // Update last_activity_at to prevent staleness cleanup
      await db
        .prepare("UPDATE datasets SET last_activity_at = datetime('now') WHERE dataset_id = ?")
        .bind(datasetId)
        .run();

      const policy = generateUploadPolicy(c.env.S3_BUCKET, root);

      // Sanitize federation token name ([\w+=,.@-]{2,32})
      const tokenName = `upload-${datasetId}`.replace(/[^\w=,.@-]/g, "").slice(0, 32);
      if (tokenName.length < 2) {
        return c.json({ error: `Cannot generate token name from dataset ID: ${datasetId}` }, 400);
      }

      try {
        const token = await getFederationToken(
          {
            accessKeyId: c.env.AWS_ACCESS_KEY_ID,
            secretAccessKey: c.env.AWS_SECRET_ACCESS_KEY,
            region: c.env.AWS_REGION,
          },
          {
            name: tokenName,
            policy,
            durationSeconds: duration_seconds ?? 7200,
          },
        );

        return c.json({
          credentials: {
            access_key_id: token.accessKeyId,
            secret_access_key: token.secretAccessKey,
            session_token: token.sessionToken,
            expiration: token.expiration,
          },
          s3: {
            bucket: c.env.S3_BUCKET,
            region: c.env.AWS_REGION,
            prefix: objectsWirePrefix(root),
          },
        });
      } catch (error) {
        console.error("Failed to generate upload credentials:", error);
        return c.json({ error: "Failed to generate upload credentials" }, 502);
      }
    },
  );

  // Schema for download credentials request
  const downloadCredentialsSchema = z.object({
    duration_seconds: z.number().int().min(900).max(7200).optional(),
    /** Asked by a push that would write with AWS keys NEMAR did not issue: may it, now? */
    for_upload: z.boolean().optional(),
  });

  /**
   * POST /datasets/:id/download-credentials - Get temporary read-only S3 credentials
   *
   * Returns STS temporary credentials scoped to GetObject on the dataset's
   * objects/ prefix. Required for downloading private datasets via git-annex.
   * Public datasets use the publicurl path and don't need this endpoint.
   *
   * With `for_upload` it also answers whether the dataset's storage takes new objects now
   * (`accepts_uploads`), or refuses as the upload routes do. Without it, neither is looked at.
   */
  datasetRoutes.post(
    "/:id/download-credentials",
    authMiddleware,
    zValidator("json", downloadCredentialsSchema),
    async (c) => {
      const datasetId = c.req.param("id");
      const { duration_seconds, for_upload } = c.req.valid("json");
      const user = c.get("user");
      const db = c.env.DB;

      if (!isValidDatasetId(datasetId)) {
        return c.json({ error: "Invalid dataset ID format" }, 400);
      }

      const dataset = await db
        .prepare(
          "SELECT dataset_id, storage_location, owner_user_id, visibility, source, is_exemplar FROM datasets WHERE dataset_id = ?",
        )
        .bind(datasetId)
        .first<UploadTarget & { owner_user_id: number }>();

      if (!dataset) {
        return c.json({ error: "Dataset not found" }, 404);
      }

      const root = storageRootOf(dataset);
      // Where the objects are, and whether they may be added to: `promoting` is a no. A push with keys
      // NEMAR did not issue is held to this answer (`nemar dataset push`).
      const place = {
        storage_location: dataset.storage_location,
        s3: {
          bucket: c.env.S3_BUCKET,
          region: c.env.AWS_REGION,
          prefix: objectsWirePrefix(root),
        },
      };
      if (dataset.visibility === "public") {
        return c.json(
          {
            error: "Public datasets do not require download credentials",
            code: "dataset_public",
            ...place,
          },
          400,
        );
      }

      // Owner or admin can always download; otherwise check collaborator status
      if (dataset.owner_user_id !== user.id && !hasRole(user.role, "admin")) {
        const isCollaborator = await isDatasetCollaborator(db, datasetId, user.id);

        if (!isCollaborator) {
          return c.json(
            { error: "Only dataset owner or collaborators can download this dataset" },
            403,
          );
        }
      }

      const notPrivate = await refuseUnlessStagedIsPrivate(c.env, root);
      if (notPrivate) return c.json(notPrivate, 503);
      if (for_upload) {
        const open = await refuseUnlessPublicRootIsPrivate(c.env, dataset);
        if (open) return c.json(open.body, open.status);
      }
      const policy = generateDownloadPolicy(c.env.S3_BUCKET, root);

      const tokenName = `dl-${datasetId}`.replace(/[^\w=,.@-]/g, "").slice(0, 32);
      if (tokenName.length < 2) {
        return c.json({ error: `Cannot generate token name from dataset ID: ${datasetId}` }, 400);
      }

      try {
        const token = await getFederationToken(
          {
            accessKeyId: c.env.AWS_ACCESS_KEY_ID,
            secretAccessKey: c.env.AWS_SECRET_ACCESS_KEY,
            region: c.env.AWS_REGION,
          },
          {
            name: tokenName,
            policy,
            durationSeconds: duration_seconds ?? 7200,
          },
        );

        return c.json({
          credentials: {
            access_key_id: token.accessKeyId,
            secret_access_key: token.secretAccessKey,
            session_token: token.sessionToken,
            expiration: token.expiration,
          },
          ...place,
          ...(for_upload ? { accepts_uploads: refuseWhilePromoting(dataset) === null } : {}),
        });
      } catch (error) {
        console.error("Failed to generate download credentials:", error);
        return c.json({ error: "Failed to generate download credentials" }, 502);
      }
    },
  );

  /**
   * POST /datasets/:id/finalize - Finalize dataset repo setup after upload
   *
   * Pre-publish setup on a still-private repo: ensures the default branch is
   * "main", deploys the CI workflow shims, enables auto-merge, and applies the
   * private-repo collaborator spec. Branch protection is NOT applied here; it is
   * applied at make-public and removed at make-private (epic #713). Refuses on an
   * already-public dataset, whose repo spec is owned by the publication flow.
   */
  datasetRoutes.post("/:id/finalize", authMiddleware, async (c) => {
    const datasetId = c.req.param("id") as string;
    const user = c.get("user");
    const db = c.env.DB;

    try {
      // Verify dataset exists and user is owner
      const dataset = await db
        .prepare(
          "SELECT owner_user_id, github_repo, status, visibility FROM datasets WHERE dataset_id = ?",
        )
        .bind(datasetId)
        .first<{
          owner_user_id: number;
          github_repo: string;
          status: string;
          visibility: string;
        }>();

      if (!dataset) {
        return c.json({ error: "Dataset not found" }, 404);
      }

      if (dataset.owner_user_id !== user.id && !hasRole(user.role, "admin")) {
        return c.json({ error: "Only dataset owner can finalize upload" }, 403);
      }

      // Finalize is a pre-publish step: it renames the default branch, re-commits
      // workflow templates, and applies the PRIVATE-repo collaborator spec. Running
      // it on an already-published dataset would push through the published-repo
      // ruleset and re-apply the private spec to a public repo. Publication and its
      // spec enforcement own the published repo instead.
      // `visibility` is NOT NULL CHECK ('private','public') (migration 0006), so
      // `=== "public"` is exhaustive today; revisit if a third state is ever added.
      if (dataset.visibility === "public") {
        return c.json(
          {
            error: "Cannot finalize a published dataset",
            message:
              "This dataset is already public; its repository spec is managed by the publication flow.",
          },
          409,
        );
      }

      // Note: We could track finalization state separately if needed
      // For now, finalize is idempotent - can be called multiple times

      // Track warnings for non-fatal operations
      const warnings: string[] = [];
      const pat = await getDatasetsToken(c.env);

      // Ensure default branch is "main" (handles DataLad or legacy repos)
      try {
        const branchResult = await ensureMainBranch(datasetId, pat);
        if (branchResult.changed) {
          warnings.push(
            `Default branch ${branchResult.action} from "${branchResult.previousBranch}" to "main"`,
          );
        }
      } catch (error) {
        console.error(`Failed to check/rename default branch for ${datasetId}:`, error);
        warnings.push("Could not verify default branch is 'main'; CI and protection may not work");
      }

      // Deploy GitHub Actions workflows (idempotent: only writes the missing
      // templates; in the steady state this is a single Contents API list call).
      let workflowDeployed: string[] = [];
      let workflowAlreadyPresent: string[] = [];
      if (!centralCheckDispatchOn(c.env, datasetId)) {
        try {
          const workflowResult = await ensureWorkflowsDeployed(datasetId, "main", pat);
          workflowDeployed = workflowResult.deployed;
          workflowAlreadyPresent = workflowResult.alreadyPresent;
          if (workflowResult.errors.length > 0) {
            console.error("Failed to deploy some workflows:", workflowResult.errors);
            warnings.push(
              `Some GitHub workflows could not be deployed: ${workflowResult.errors.join("; ")}`,
            );
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          console.error("Failed to deploy workflows:", error);
          warnings.push(`GitHub workflow deployment failed: ${msg}`);
        }
      }

      // No branch protection here (epic #713): a newly finalized dataset is
      // PRIVATE/unpublished and must stay open-push for curation. Protection is
      // applied at make-public and removed at make-private, not at creation.

      // Enable auto-merge
      try {
        await enableAutoMerge(datasetId, pat);
      } catch (error) {
        console.error("Failed to enable auto-merge:", error);
        warnings.push("Auto-merge could not be enabled; PRs will need manual merging");
      }

      // Ensure the owner holds maintain on their repo (the create-time grant is
      // non-fatal and can silently fail). Private reconcile: owner=maintain +
      // ledger writers=push, no ruleset.
      let finalizeReconcile: CollaboratorReconcileResult | undefined;
      try {
        const { ownerLogin, approvedWriters } = await resolveRepoCollaborators(db, datasetId);
        const rec = await reconcileCollaborators(
          { repo: datasetId, visibility: "private", ownerLogin, approvedWriters },
          pat,
        );
        finalizeReconcile = rec;
        if (rec.errors.length > 0) {
          warnings.push(`Collaborator reconcile: ${rec.errors.join("; ")}`);
        }
      } catch (error) {
        console.error("Failed to reconcile collaborators on finalize:", error);
      }
      // Mirror any reconcile removals into D1 (own try/catch; flags a divergence).
      await mirrorReconcileRemovals(db, datasetId, finalizeReconcile);

      // Update dataset timestamp (status remains 'active' per schema constraint)
      await db
        .prepare("UPDATE datasets SET updated_at = CURRENT_TIMESTAMP WHERE dataset_id = ?")
        .bind(datasetId)
        .run();

      // Audit log (non-fatal; don't fail the operation if this fails)
      try {
        await db
          .prepare(
            `
          INSERT INTO audit_log (user_id, action, resource_type, resource_id, details)
          VALUES (?, 'dataset_finalized', 'dataset', ?, ?)
        `,
          )
          .bind(user.id, datasetId, JSON.stringify({ finalized: true, warnings }))
          .run();
      } catch (auditError) {
        console.error(
          `Failed to write audit log for dataset ${datasetId} finalization:`,
          auditError,
        );
        // Continue; audit log failure should not fail the operation
      }

      const githubUrl = `https://github.com/${dataset.github_repo}`;

      return c.json({
        message:
          warnings.length > 0
            ? "Dataset finalized with warnings"
            : "Dataset finalized successfully",
        warnings: warnings.length > 0 ? warnings : undefined,
        dataset: {
          dataset_id: datasetId,
          status: "active",
          github_url: githubUrl,
        },
        workflows: {
          deployed: workflowDeployed,
          already_present: workflowAlreadyPresent,
        },
      });
    } catch (error) {
      console.error("Error finalizing dataset:", error);
      const errorMessage = error instanceof Error ? error.message : "Unknown error";
      return c.json({ error: "Failed to finalize dataset", details: errorMessage }, 500);
    }
  });
}
