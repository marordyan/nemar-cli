import {
  type AttestationUpstreamDecision,
  attestationUpstreamDecision,
} from "../../../shared/attestation-upstream.js";
import { applyEditWithAudit } from "../db/audit-log";
import type { Bindings } from "../types/bindings";
import { getDatasetsToken } from "./github-auth";
import { getFileContent } from "./github/contents";
import { errorWords } from "./publication-review-log";

type Reconciliation =
  | AttestationUpstreamDecision
  | { kind: "keep"; why: "not_private" | "read_failed" | "row_changed" | "failed" };

/** Reconcile before the license-evidence gate, per "Deposit attestation is recorded, not assumed". */
export async function reconcileAttestationUpstream(
  env: Bindings,
  { datasetId, repo, userId }: { datasetId: string; repo: string; userId: number },
): Promise<Reconciliation> {
  try {
    const row = await env.DB.prepare(
      "SELECT attestation FROM datasets WHERE dataset_id = ? AND visibility = 'private' AND first_published_at IS NULL",
    )
      .bind(datasetId)
      .first<{ attestation: string | null }>();
    if (row === null) return { kind: "keep", why: "not_private" };

    const beforeRead = attestationUpstreamDecision(row.attestation, null);
    if (beforeRead.kind !== "keep" || beforeRead.why !== "no_description") return beforeRead;

    let description: string | null;
    try {
      const token = await getDatasetsToken(env);
      description = await getFileContent(repo, "dataset_description.json", token, "main");
    } catch (err) {
      console.warn(
        `[attestation-upstream] ${datasetId}: description read failed (${errorWords(err)})`,
      );
      return { kind: "keep", why: "read_failed" };
    }

    const decision = attestationUpstreamDecision(row.attestation, description);
    if (decision.kind === "keep") return decision;
    const { previous, current } = decision;
    const edited = await applyEditWithAudit(
      env.DB,
      env.DB.prepare(
        `UPDATE datasets SET attestation = json_set(attestation, '$.upstream_source', ?,
          '$.upstream_source_attested', CASE WHEN json_type(attestation, '$.upstream_source_attested') IS NULL THEN ? ELSE json_extract(attestation, '$.upstream_source_attested') END,
          '$.upstream_source_derived_at', ?)
         WHERE dataset_id = ? AND attestation = ? AND visibility = 'private' AND first_published_at IS NULL`,
      ).bind(current, previous, new Date().toISOString(), datasetId, row.attestation),
      {
        userId,
        action: "attestation_upstream_derived",
        resourceType: "dataset",
        resourceId: datasetId,
        details: JSON.stringify({ previous, current }),
      },
    );
    if (!edited) {
      console.warn(
        `[attestation-upstream] ${datasetId}: attestation row changed during reconciliation`,
      );
      return { kind: "keep", why: "row_changed" };
    }
    return decision;
  } catch (err) {
    console.error(
      `[attestation-upstream] ${datasetId}: reconciliation failed (${errorWords(err)})`,
    );
    return { kind: "keep", why: "failed" };
  }
}
