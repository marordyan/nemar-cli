import { parseArgs } from "node:util";
import { z } from "zod";
import { COMPUTE_IMAGE_DIGEST_RE } from "../shared/contract/compute.js";
import {
  FIRST_PARTY_IMAGE_REPOSITORY,
  FIRST_PARTY_OIDC_ISSUER,
  FIRST_PARTY_SIGNING_IDENTITY,
  PIPELINE_MANIFEST_PREDICATE_TYPE,
  type PipelineManifestPredicateSchema,
  parseManifestPredicate,
  parseManifestV1,
} from "../shared/contract/pipeline-release.js";

const envelope = z.object({
  payload: z.string(),
  payloadType: z.literal("application/vnd.in-toto+json"),
});
const statement = z.object({
  predicateType: z.literal(PIPELINE_MANIFEST_PREDICATE_TYPE),
  subject: z.array(z.object({ name: z.string(), digest: z.object({ sha256: z.string() }) })),
  predicate: z.unknown(),
});

async function cosign(args: string[], identity: string, image: string): Promise<string | null> {
  const child = Bun.spawn(
    [
      "cosign",
      ...args,
      "--certificate-identity-regexp",
      identity,
      "--certificate-oidc-issuer",
      FIRST_PARTY_OIDC_ISSUER,
      "--certificate-github-workflow-repository",
      "nemarOrg/nemar-process",
      image,
    ],
    {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return code === 0 ? output : null;
}

function decode(line: string) {
  try {
    const { payload } = envelope.parse(JSON.parse(line));
    return statement.parse(JSON.parse(Buffer.from(payload, "base64").toString("utf8")));
  } catch {
    return null;
  }
}

function refuse(word: string): never {
  console.error(word);
  process.exit(1);
}

async function main() {
  const {
    positionals: [image],
    values,
  } = parseArgs({
    allowPositionals: true,
    options: {
      digest: { type: "string" },
      flavor: { type: "string" },
      release: { type: "string" },
    },
  });
  const digest = image?.slice(FIRST_PARTY_IMAGE_REPOSITORY.length + 1);
  if (
    !digest ||
    !COMPUTE_IMAGE_DIGEST_RE.test(digest) ||
    image !== `${FIRST_PARTY_IMAGE_REPOSITORY}@${digest}`
  )
    refuse("signature_refused");
  const identity = FIRST_PARTY_SIGNING_IDENTITY;
  if ((await cosign(["verify"], identity, image)) === null) refuse("signature_refused");
  const verified = await cosign(
    ["verify-attestation", "--type", PIPELINE_MANIFEST_PREDICATE_TYPE],
    identity,
    image,
  );
  if (!verified?.trim()) refuse("attestation_refused");

  let receipt:
    | (z.infer<typeof PipelineManifestPredicateSchema> & {
        image: string;
        digest: string;
        flavor: "cpu" | "cuda";
        release: string;
      })
    | undefined;
  for (const line of verified.trim().split("\n")) {
    const attestation = decode(line);
    if (!attestation) refuse("attestation_refused");
    if (
      !attestation.subject.some(
        ({ name, digest: subject }) =>
          name === FIRST_PARTY_IMAGE_REPOSITORY &&
          `sha256:${subject.sha256}` === digest &&
          (values.digest === undefined || `sha256:${subject.sha256}` === values.digest),
      )
    )
      refuse("subject_differs");
    const parsed = await parseManifestPredicate(attestation.predicate);
    if (!parsed.ok)
      refuse(parsed.reason === "predicate_hash_differs" ? "hash_differs" : "predicate_invalid");
    const manifest = parseManifestV1(parsed.predicate.manifest_text);
    if (
      !manifest.ok ||
      (values.release !== undefined && manifest.manifest.release !== values.release)
    )
      refuse("manifest_invalid");
    const { release, flavor } = manifest.manifest;
    if (values.flavor !== undefined && flavor !== values.flavor) refuse("flavor_differs");
    const next = { image, digest, flavor, release, ...parsed.predicate };
    if (
      receipt &&
      (receipt.manifest_text !== next.manifest_text || receipt.sif_digest !== next.sif_digest)
    )
      refuse("predicate_invalid");
    receipt = next;
  }
  console.log(JSON.stringify(receipt));
}

await main().catch(() => refuse("verifier_failed"));
