import {
  type SourceRef,
  extractSources,
  refFromIdentifier,
  refKey,
  sourcesFromText,
} from "./license-lineage.js";

export const ATTESTATION_UPSTREAM_MAX = 500;

type KeepReason =
  | "no_attestation"
  | "attestation_unreadable"
  | "not_redistribution"
  | "no_description"
  | "description_unreadable"
  | "no_source"
  | "consistent";

export type AttestationUpstreamDecision =
  | { kind: "set"; previous: string | null; current: string }
  | { kind: "keep"; why: KeepReason };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseJsonObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function sourceDatasetsKeys(description: Record<string, unknown>): Set<string> {
  const { refs } = extractSources({
    datasetDescription: description,
    relatedIdentifiers: null,
    attestationUpstreamSource: null,
    readme: null,
  });
  return new Set(refs.map(refKey));
}

function attestedKeys(text: string): string[] {
  return sourcesFromText(text, "attestation", true).refs.map(refKey);
}

function canonicalText(ref: SourceRef): string {
  switch (ref.kind) {
    case "doi":
      return ref.doi;
    case "openneuro_latest":
      return `https://openneuro.org/datasets/${ref.ds}`;
    case "physionet":
      return `https://physionet.org/content/${ref.slug}${ref.version ? `/${ref.version}` : ""}`;
    default:
      return "";
  }
}

export function derivedUpstreamSource(description: Record<string, unknown>): string | null {
  if (!Array.isArray(description.SourceDatasets)) return null;
  const keys = sourceDatasetsKeys(description);
  // The stored text will be parsed again without the entry's Version hint.
  const readsBack = (text: string) =>
    text.length <= ATTESTATION_UPSTREAM_MAX &&
    /^[!-~]+$/.test(text) &&
    attestedKeys(text).every((key) => keys.has(key));

  const kept = new Set<string>();
  let length = 0;
  for (const entry of description.SourceDatasets) {
    if (!isObject(entry)) continue;
    const doi = typeof entry.DOI === "string" ? entry.DOI.trim() : "";
    const url = typeof entry.URL === "string" ? entry.URL.trim() : "";
    const identifier = doi || url;
    const version = typeof entry.Version === "string" ? entry.Version : null;
    const ref = refFromIdentifier(identifier, "source_datasets", version);
    if (ref === null || !keys.has(refKey(ref))) continue; // The lineage excludes the dataset's own DOI.

    const text = identifier.replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, "");
    let candidate = text;
    if (!readsBack(candidate)) {
      candidate = canonicalText(ref);
      if (!readsBack(candidate)) continue;
    }
    if (kept.has(candidate)) continue;
    const added = candidate.length + (kept.size === 0 ? 0 : 2);
    if (length + added > ATTESTATION_UPSTREAM_MAX) continue;
    kept.add(candidate);
    length += added;
  }
  return kept.size === 0 ? null : [...kept].join("; ");
}

export function attestationUpstreamDecision(
  attestationColumn: string | null,
  descriptionText: string | null,
): AttestationUpstreamDecision {
  if (attestationColumn === null) return { kind: "keep", why: "no_attestation" };
  const attestation = parseJsonObject(attestationColumn);
  if (attestation === null) return { kind: "keep", why: "attestation_unreadable" };
  if (attestation.deposit_type !== "redistribution")
    return { kind: "keep", why: "not_redistribution" };
  if (descriptionText === null) return { kind: "keep", why: "no_description" };
  const description = parseJsonObject(descriptionText);
  if (description === null) return { kind: "keep", why: "description_unreadable" };
  const current = derivedUpstreamSource(description);
  if (current === null) return { kind: "keep", why: "no_source" };

  const upstream = attestation.upstream_source;
  const previous = typeof upstream === "string" && upstream.trim() !== "" ? upstream : null;
  const keys = sourceDatasetsKeys(description);
  if (
    previous === current ||
    (previous !== null && attestedKeys(previous).every((key) => keys.has(key)))
  ) {
    return { kind: "keep", why: "consistent" };
  }
  return { kind: "set", previous, current };
}

export function upstreamSourceDerivedLine(previous: string | null, current: string): string {
  return `The upstream source in your deposit attestation now matches SourceDatasets in dataset_description.json: ${current} (it was ${previous ?? "not set"}).`;
}
