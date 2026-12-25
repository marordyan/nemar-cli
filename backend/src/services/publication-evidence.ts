/**
 * Publication history is richer than the depositor stamp. See "Anonymity is
 * available before first publication and never after, and it is withheld by
 * the writer" and "Unpublish is the one way a published dataset goes back to
 * private, and a bare visibility flip no longer exists".
 */
export const PUBLICATION_FACTS_SQL = `
  SELECT d.visibility, d.first_published_at, d.withdrawn_at, d.concept_doi, d.latest_version_doi,
    EXISTS (SELECT 1 FROM dataset_versions v WHERE v.dataset_id = d.dataset_id) AS version_row,
    EXISTS (SELECT 1 FROM manifest_jobs m WHERE m.dataset_id = d.dataset_id) AS manifest_job,
    EXISTS (SELECT 1 FROM publication_requests p WHERE p.dataset_id = d.dataset_id
      AND (p.status = 'published' OR p.unpublished_at IS NOT NULL)) AS publication_record,
    EXISTS (SELECT 1 FROM publication_requests p WHERE p.dataset_id = d.dataset_id
      AND p.status = 'approving') AS approving
  FROM datasets d WHERE d.dataset_id = ?
`;

export interface PublicationFacts {
  visibility: string;
  first_published_at: string | null;
  withdrawn_at: string | null;
  concept_doi: string | null;
  latest_version_doi: string | null;
  version_row: number;
  manifest_job: number;
  publication_record: number;
  approving: number;
}

export const PUBLICATION_EVIDENCE = [
  "public",
  "first_published",
  "withdrawn",
  "concept_doi",
  "version_doi",
  "version_row",
  "manifest_job",
  "publication_record",
] as const;

export type PublicationEvidence = (typeof PUBLICATION_EVIDENCE)[number];

export function publicationEvidence(facts: PublicationFacts): PublicationEvidence[] {
  const evidence: Record<PublicationEvidence, boolean> = {
    public: facts.visibility === "public",
    first_published: facts.first_published_at !== null,
    withdrawn: facts.withdrawn_at !== null,
    concept_doi: Boolean(facts.concept_doi?.trim()),
    version_doi: Boolean(facts.latest_version_doi?.trim()),
    version_row: facts.version_row === 1,
    manifest_job: facts.manifest_job === 1,
    publication_record: facts.publication_record === 1,
  };
  return PUBLICATION_EVIDENCE.filter((word) => evidence[word]);
}

export function readPublicationFacts(db: D1Database, datasetId: string) {
  return db.prepare(PUBLICATION_FACTS_SQL).bind(datasetId).first<PublicationFacts>();
}

/** The sweep requires a catalog row and historical publication evidence. */
export async function isPublishedForSweep(db: D1Database, datasetId: string): Promise<boolean> {
  const facts = await readPublicationFacts(db, datasetId);
  return facts !== null && publicationEvidence(facts).length > 0;
}
