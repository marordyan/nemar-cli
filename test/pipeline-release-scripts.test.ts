/** CI TIER: process. Run both scripts with a cosign executable and a loopback API. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FIRST_PARTY_OIDC_ISSUER,
  FIRST_PARTY_SIGNING_IDENTITY,
  manifestSha256,
} from "../shared/contract/pipeline-release";

const repository = "ghcr.io/nemarorg/nemar-python";
const predicateType = "https://nemar.org/attestations/pipeline-manifest/v1";
// Exact manifest bytes from the v0.1.16 CUDA statement verified by cosign 3.1.4.
const recordedManifest =
  '{"contract": {"launch_spec": 3, "progress": 1}, "flavor": "cuda", "format": "nemar.pipeline-manifest.v1", "pipelines": [{"checkpoints": [{"checkpoint": "import", "steps": ["load", "signal_channels"]}, {"checkpoint": "preprocess", "steps": ["flatline", "drift", "line_noise_measure", "line_noise", "qc_amplitude", "bad_channels", "bad_windows"]}, {"checkpoint": "quality", "steps": ["qc", "signal"]}], "engine": "eegprep@0.6.0+67ee52f33b7566f96b15b3549a1a0949cf9f1e51", "id": "nemar-floor", "inputs": ["bids", "zarr"], "outputs": {"signals": true}, "plugins": [], "pre_checks": ["qc_amplitude"], "resources": {"memory": {"base_mib": 256, "bytes_per_channel_sample": 88, "cpu_percent": 31, "margin": 1.25, "max_width": 8, "rule": "nemar.width-memory.v1"}}, "terminal_exits": {"3": "nothing_to_process", "7": "nothing_to_process"}, "version": "1.0.0-b7"}, {"checkpoints": [{"checkpoint": "import", "steps": ["load", "signal_channels"]}, {"checkpoint": "preprocess", "steps": ["floor_decisions", "flatline", "drift", "line_noise_measure", "line_noise", "qc_amplitude", "bad_channels", "bad_windows", "qc", "ica_eligibility", "iclabel_locations", "asr", "reref"]}, {"checkpoint": "ica", "steps": ["ica"]}, {"checkpoint": "iclabel", "steps": ["iclabel"]}, {"checkpoint": "quality", "steps": ["nemar-quality", "nemar-spectrum"]}], "engine": "eegprep@0.6.0+67ee52f33b7566f96b15b3549a1a0949cf9f1e51", "id": "nemar-ica", "inputs": ["bids", "zarr"], "plugins": [{"name": "nemar-quality", "version": "0.2.0"}, {"name": "nemar-spectrum", "version": "0.1.0"}], "pre_checks": ["floor_decisions", "qc_amplitude", "ica_eligibility", "iclabel_locations"], "terminal_exits": {"17": "ica_data_gated", "3": "nothing_to_process", "7": "nothing_to_process"}, "version": "1.0.0-b7"}], "provider": "nemar", "release": "0.1.16", "source": {"commit": "6e3900e4d1c43e45ae144e6b908e9c753533682a", "repository": "nemarOrg/nemar-process"}}';
const recorded = {
  _type: "https://in-toto.io/Statement/v0.1",
  subject: [
    {
      name: repository,
      digest: { sha256: "5c2e233abd828ae306c76659c9281a951102bd551c48ce6c457c200b04e6befd" },
    },
  ],
  predicateType,
  predicate: {
    manifest_text: recordedManifest,
    manifest_sha256: "925ba10ce0f0c781992524bfa678fbf707b1db6f0fa12a3a117c06a33188f38c",
    sif_digest: "sha256:57b9081e9cb591069f86a89e476f1cd26ae69e031b66b1433a68060f70a6fe7f",
  },
};
const digest = `sha256:${recorded.subject[0]?.digest.sha256}`;
const image = `${repository}@${digest}`;
const otherDigest = `sha256:${"b".repeat(64)}`;
const otherHash = "a".repeat(64);
let scratch: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "pipeline-release-scripts-"));
  const cosign = join(scratch, "cosign");
  await Bun.write(
    cosign,
    `#!/bin/sh
printf '%s\\n' "$@" > "$HOME/$1.args"
case "$1" in
  verify)
    code=$(cat "$HOME/signature-exit")
    if [ "$code" -ne 0 ]; then echo 'cosign: signature diagnostic' >&2; fi
    exit "$code" ;;
  verify-attestation) cat "$HOME/envelope.jsonl"; exit "$(cat "$HOME/attestation-exit")" ;;
  *) exit 1 ;;
esac
`,
  );
  await chmod(cosign, 0o700);
});

afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

async function spawn(name: string, args: string[], extra: Record<string, string> = {}) {
  const script = new URL(`../scripts/pipeline-release-${name}.ts`, import.meta.url).pathname;
  const proc = Bun.spawn([process.execPath, script, ...args], {
    env: { PATH: `${scratch}:/usr/bin:/bin`, HOME: scratch, ...extra },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

async function verify(
  statement = recorded,
  {
    signature = 0,
    attestation = 0,
    flavor = "cuda",
    expectedDigest = digest,
    release = "0.1.16",
  } = {},
) {
  const envelope = {
    payloadType: "application/vnd.in-toto+json",
    payload: Buffer.from(JSON.stringify(statement)).toString("base64"),
    signatures: [],
  };
  await Promise.all([
    Bun.write(join(scratch, "envelope.jsonl"), `${JSON.stringify(envelope)}\n`),
    Bun.write(join(scratch, "signature-exit"), String(signature)),
    Bun.write(join(scratch, "attestation-exit"), String(attestation)),
  ]);
  return spawn("verify", [
    image,
    "--digest",
    expectedDigest,
    "--flavor",
    flavor,
    "--release",
    release,
  ]);
}

async function refuses(result: ReturnType<typeof verify>, word: string) {
  expect(await result).toEqual({ code: 1, stdout: "", stderr: `${word}\n` });
}

test("cosign gets the pinned identity and only a verified manifest becomes a receipt", async () => {
  const result = await verify();
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(result.stdout)).toEqual({
    image,
    digest,
    flavor: "cuda",
    release: "0.1.16",
    ...recorded.predicate,
  });
  const trustArgs = [
    "--certificate-identity-regexp",
    FIRST_PARTY_SIGNING_IDENTITY,
    "--certificate-oidc-issuer",
    FIRST_PARTY_OIDC_ISSUER,
    "--certificate-github-workflow-repository",
    "nemarOrg/nemar-process",
    image,
  ];
  for (const args of [
    ["verify", ...trustArgs],
    ["verify-attestation", "--type", predicateType, ...trustArgs],
  ]) {
    expect((await Bun.file(join(scratch, `${args[0]}.args`)).text()).trimEnd().split("\n")).toEqual(
      args,
    );
  }
});

test("refuses a bad signature or missing attestation before reading the statement", async () => {
  expect(await verify(recorded, { signature: 1 })).toEqual({
    code: 1,
    stdout: "",
    stderr: "cosign: signature diagnostic\nsignature_refused\n",
  });
  await refuses(verify(recorded, { attestation: 1 }), "attestation_refused");
});

test("an unavailable cosign reports verifier_failed", async () => {
  expect(await spawn("verify", [image], { PATH: join(scratch, "empty-bin") })).toEqual({
    code: 1,
    stdout: "",
    stderr: "verifier_failed\n",
  });
});

test("unexpected verifier errors report verifier_failed", async () => {
  await refuses(spawn("verify", [image, "--unknown-option"]), "verifier_failed");
});

test("refuses a subject that differs from the image or digest record", async () => {
  const subject = [{ name: repository, digest: { sha256: otherDigest.slice(7) } }];
  await refuses(verify({ ...recorded, subject }), "subject_differs");
  await refuses(verify(recorded, { expectedDigest: otherDigest }), "subject_differs");
});

test("refuses an invalid predicate or a predicate hash that differs", async () => {
  await refuses(
    verify({ ...recorded, predicate: { ...recorded.predicate, sif_digest: "missing" } }),
    "predicate_invalid",
  );
  await refuses(
    verify({ ...recorded, predicate: { ...recorded.predicate, manifest_sha256: otherHash } }),
    "hash_differs",
  );
});

test("refuses an invalid manifest or a release or flavor that differs", async () => {
  const manifest_text = "{}";
  const predicate = {
    ...recorded.predicate,
    manifest_text,
    manifest_sha256: await manifestSha256(manifest_text),
  };
  await refuses(verify({ ...recorded, predicate }), "manifest_invalid");
  await refuses(verify(recorded, { release: "0.1.17" }), "manifest_invalid");
  await refuses(verify(recorded, { flavor: "cpu" }), "flavor_differs");
});

type ResponseMode = "created" | "existing" | "re-admission" | "other-hash" | "missing";
const adminKey = "test-only-admin-credential";
const ownerKey = "test_only_owner_credential";
const releasePath = "/admin/compute/releases";

async function admit({
  mode = "created",
  promote = false,
  key = true,
  current = false,
  verification = "verified",
  errorCode,
}: {
  mode?: ResponseMode;
  promote?: boolean;
  key?: boolean;
  current?: boolean;
  verification?: string;
  errorCode?: string;
} = {}) {
  const cuda = { image, digest, release: "0.1.16", flavor: "cuda", ...recorded.predicate };
  const cpuText = JSON.stringify({ ...JSON.parse(recordedManifest), flavor: "cpu" });
  const cpu = {
    ...cuda,
    image: `${repository}@${otherDigest}`,
    digest: otherDigest,
    flavor: "cpu",
    manifest_text: cpuText,
    manifest_sha256: await manifestSha256(cpuText),
  };
  const files = [join(scratch, "cuda.json"), join(scratch, "cpu.json")] as const;
  const output = join(scratch, "github-output");
  await Promise.all([
    Bun.write(files[0], JSON.stringify(cuda)),
    Bun.write(files[1], JSON.stringify(cpu)),
    Bun.write(output, ""),
  ]);
  const calls: { path: string; method: string; auth: string | null; body: unknown }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body: unknown = req.method === "POST" ? await req.json() : null;
      calls.push({ path, method: req.method, auth: req.headers.get("Authorization"), body });
      if (path === `${releasePath}/promote`) {
        if (errorCode) return Response.json({ code: errorCode, detail: ownerKey }, { status: 422 });
        return current
          ? Response.json({ code: "release_current" }, { status: 409 })
          : Response.json({ dry_run: false });
      }
      if (path === `${releasePath}/${digest}` && mode !== "missing") {
        return Response.json({
          object: { manifest_sha256: mode === "re-admission" ? cuda.manifest_sha256 : otherHash },
          verification,
        });
      }
      if (req.method === "GET")
        return Response.json({ code: "release_unknown", detail: adminKey }, { status: 404 });
      if (
        body &&
        typeof body === "object" &&
        "image" in body &&
        body.image === image &&
        ["re-admission", "other-hash", "missing"].includes(mode)
      ) {
        return Response.json({ code: "release_exists", detail: adminKey }, { status: 409 });
      }
      return Response.json({ created: mode !== "existing" });
    },
  });
  try {
    const result = await spawn("admit", [...files, ...(promote ? ["--promote"] : [])], {
      NEMAR_API_BASE: server.url.origin,
      NEMAR_API_KEY: adminKey,
      ...(key && { NEMAR_PROMOTE_KEY: ownerKey }),
      GITHUB_RUN_ID: "50068743507",
      GITHUB_OUTPUT: output,
    });
    const conflicts = await Bun.file(output).text();
    for (const credential of [adminKey, ownerKey])
      expect(result.stdout + result.stderr + conflicts).not.toContain(credential);
    return { result, calls, conflicts, receipts: [cuda, cpu] };
  } finally {
    server.stop(true);
  }
}

test("admission sends the exact two bodies, and created false succeeds", async () => {
  for (const mode of ["created", "existing"] as const) {
    const { result, calls, receipts } = await admit({ mode });
    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(calls).toEqual(
      receipts.map(({ image, manifest_text, release, sif_digest }) => ({
        path: releasePath,
        method: "POST",
        auth: `Bearer ${adminKey}`,
        body: {
          image,
          manifest: manifest_text,
          release,
          sif_digest,
          apply: true,
          admitted_by: "workflow",
          run_id: 50068743507,
        },
      })),
    );
  }
});

test("re-admission accepts a matching verified hash and reports a different hash", async () => {
  for (const mode of ["re-admission", "other-hash"] as const) {
    const { result, calls, conflicts } = await admit({ mode, promote: mode === "other-hash" });
    expect(calls.filter(({ method }) => method === "GET")).toEqual([
      { path: `${releasePath}/${digest}`, method: "GET", auth: `Bearer ${adminKey}`, body: null },
    ]);
    expect(calls.some(({ path }) => path.endsWith("/promote"))).toBe(false);
    expect(result).toEqual(
      mode === "re-admission"
        ? { code: 0, stdout: "", stderr: "" }
        : {
            code: 1,
            stdout: "",
            stderr: `release_conflict digest=${digest} status=409 code=release_exists\n`,
          },
    );
    const hashes = [
      {
        digest,
        verified: recorded.predicate.manifest_sha256,
        stored: otherHash,
        verification_failed: false,
      },
    ];
    expect(conflicts).toBe(mode === "other-hash" ? `conflicts=${JSON.stringify(hashes)}\n` : "");
  }
});

test.each(["tampered", "unreadable", "unknown"])(
  "re-admission conflicts when the same stored hash is %s",
  async (verification) => {
    const { result, calls, conflicts } = await admit({
      mode: "re-admission",
      verification,
      promote: true,
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `release_conflict digest=${digest} status=409 code=release_exists`,
    );
    expect(calls.some(({ path }) => path.endsWith("/promote"))).toBe(false);
    const hash = recorded.predicate.manifest_sha256;
    expect(conflicts).toBe(
      `conflicts=${JSON.stringify([
        { digest, verified: hash, stored: hash, verification_failed: true },
      ])}\n`,
    );
  },
);

test("a failed release lookup prints only its digest, HTTP status and API code", async () => {
  const { result, calls, conflicts } = await admit({ mode: "missing", promote: true });
  expect(result).toEqual({
    code: 1,
    stdout: "",
    stderr: `admission_refused digest=${digest} status=404 code=release_unknown\n`,
  });
  expect(calls.some(({ path }) => path.endsWith("/promote"))).toBe(false);
  expect(conflicts).toBe("");
});

test("promotion logs the API code without printing malformed or credential values", async () => {
  for (const [errorCode, loggedCode] of [
    ["release_incompatible", "release_incompatible"],
    [`Bearer ${ownerKey}\n`, "none"],
    [ownerKey, "none"],
  ]) {
    const { result } = await admit({ promote: true, errorCode });
    expect(result).toEqual({
      code: 1,
      stdout: "",
      stderr: `promotion_refused digest=${digest} status=422 code=${loggedCode}\n`,
    });
  }
});

test("promotion requires the flag and owner key and an already-current pair succeeds", async () => {
  const noKey = await admit({ promote: true, key: false });
  expect(noKey.result.code).toBe(1);
  expect(noKey.calls).toEqual([]);
  for (const current of [false, true]) {
    const { result, calls } = await admit({ promote: true, current, mode: "existing" });
    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(calls[2]).toEqual({
      path: `${releasePath}/promote`,
      method: "POST",
      auth: `Bearer ${ownerKey}`,
      body: {
        cuda: digest,
        cpu: otherDigest,
        apply: true,
        accept: true,
        note: "release 0.1.16 admitted and promoted by the admission workflow in staging",
      },
    });
    expect(calls).toHaveLength(3);
  }
});
