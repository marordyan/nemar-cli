/**
 * New deposits under `prepublish/<id>/`, behind the owner's switch (ADR 0194, #3321).
 *
 * Every case drives the real routes: Hono dispatch, the auth middleware, bun:sqlite with every
 * migration behind realD1. S3 is the local stand-in, which here judges an unsigned read by the bucket
 * policy it holds, as S3 does; GitHub is a local server. AWS STS has no endpoint override, so a canned
 * HTTP answer stands for that one host and records the session policy it was sent.
 *
 * CI TIER: unit-pure. Offline: no request leaves the machine.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import worker from "../src/index";
import {
  type BucketPolicy,
  MAX_BUCKET_POLICY_BYTES,
  addPrivateDataset,
  buildPublicAccessPolicy,
  isDatasetPrivate,
  policyByteSize,
  prefixArn,
} from "../src/services/bucket-policy";
import { deleteDatasetCascade } from "../src/services/deletion";
import { markDatasetPrivate, s3OptionsFromEnv } from "../src/services/s3";
import { policyWriteContext } from "../src/services/storage-policy-alert";
import { hashApiKey } from "../src/services/token";
import { issueSession } from "../src/services/web-session";
import type { Bindings } from "../src/types/bindings";
import { CAPTURE_EMAIL, sendsTo, withMailCapture } from "./helpers/cloudflare-email";
import { freshDb, realD1 } from "./helpers/d1";
import {
  type S3ManifestStandin,
  anonymousMayRead,
  startS3ManifestStandin,
} from "./helpers/s3-manifest-standin";

const BUCKET = "nemar";
const OWNER_KEY = "prepub-owner-key-0123456789abcdef0123456789abcdef01";
const ADMIN_KEY = "prepub-admin-key-0123456789abcdef0123456789abcdef01";
const ADMIN_MAIL = "prepub-admin@example.org";
const PROBE = "/prepublish/access-probe.txt";
const STATIC_ENTRY = "arn:aws:s3:::nemar/prepublish/*";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

let db: Database;
let s3: S3ManifestStandin;
let github: Server;
let githubLog: string[];
/** Run when the GitHub stand-in creates a repository. */
let onRepoCreated: () => void;
/** EZID, the DOI registrar: the status it holds, and each status it was asked to set. */
let ezidStatuses: string[];
let ownerId: number;
let sessionPolicies: Array<{ Statement: Array<Record<string, unknown>> }>;
let logged: string[];
const realFetch = globalThis.fetch;
const realError = console.error;
/** What a request left running, awaited before its database is closed. */
let background: Promise<unknown>[] = [];
const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    background.push(p.catch(() => {}));
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

async function addUser(name: string, role: string, key: string): Promise<number> {
  const { id } = db
    .query<{ id: number }, [string, string, string, string]>(
      `INSERT INTO users (username, email, password_hash, github_username, status, role, email_verified, service_access, sandbox_completed)
       VALUES (?, ?, 'x', ?, 'approved', ?, 1, 1, 1) RETURNING id`,
    )
    .get(name, `${name}@example.org`, `${name}-gh`, role) as { id: number };
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    id,
    await hashApiKey(key),
    key.slice(0, 8),
  );
  return id;
}

beforeEach(async () => {
  db = freshDb();
  ownerId = await addUser("prepub-owner", "member", OWNER_KEY);
  await addUser("prepub-admin", "admin", ADMIN_KEY);
  s3 = startS3ManifestStandin();
  s3.enforceBucketPolicy();
  s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, ["nm000111"]));
  githubLog = [];
  onRepoCreated = () => {};
  github = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      githubLog.push(`${req.method} ${path}`);
      if (req.method === "POST" && path === "/orgs/nemarDatasets/repos") {
        const { name } = (await req.json()) as { name: string };
        onRepoCreated();
        return Response.json(
          {
            name,
            full_name: `nemarDatasets/${name}`,
            html_url: `https://github.invalid/nemarDatasets/${name}`,
            ssh_url: `git@github.invalid:nemarDatasets/${name}.git`,
            private: true,
          },
          { status: 201 },
        );
      }
      if (req.method === "DELETE") return new Response(null, { status: 204 });
      return Response.json({ private: true }, { status: req.method === "GET" ? 200 : 201 });
    },
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL =
    `http://127.0.0.1:${github.port}`;
  sessionPolicies = [];
  ezidStatuses = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "ezid.cdlib.org") {
      const sent = await new Request(input, init).text();
      const status = /_status: *(\w+)/.exec(sent)?.[1];
      if (status) ezidStatuses.push(status);
      const id = decodeURIComponent(url.pathname.replace("/id/", ""));
      return new Response(`success: ${id}\n_status: ${status ?? "reserved"}\n`, { status: 200 });
    }
    if (!/^sts\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname)) return realFetch(input, init);
    sessionPolicies.push(JSON.parse(url.searchParams.get("Policy") ?? "null"));
    return new Response(
      "<Credentials><AccessKeyId>ASIADUMMY</AccessKeyId><SecretAccessKey>dummy</SecretAccessKey><SessionToken>dummy</SessionToken><Expiration>2030-01-01T00:00:00Z</Expiration></Credentials>",
    );
  }) as typeof fetch;
  logged = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
});

afterEach(async () => {
  await Promise.all(background);
  background = [];
  console.error = realError;
  globalThis.fetch = realFetch;
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  github.stop(true);
  s3.stop();
  db.close(false);
});

function env(enabled = true): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    SANDBOX_ID_FLOOR: "90001",
    S3_BUCKET: BUCKET,
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "ASIASTANDINONLY00000",
    AWS_SECRET_ACCESS_KEY: "standin-secret-never-real",
    S3_ENDPOINT_URL: s3.url,
    GITHUB_ADMIN_PAT: "ghp_standin_only_never_real",
    EZID_SANDBOX_USERNAME: "apitest",
    EZID_SANDBOX_PASSWORD: "apitest",
    EZID_USERNAME: "standin",
    EZID_PASSWORD: "standin",
    NEMAR_WEBHOOK_TOKEN: "standin-webhook-token",
    DEV_ADMIN_NOTIFICATIONS: "1",
    DEV_EMAIL_ALLOWLIST: ADMIN_MAIL,
    EMAIL: CAPTURE_EMAIL,
    FROM_EMAIL: "NEMAR <noreply@nemar.org>",
    ...(enabled ? { PREPUBLISH_DEPOSITS_ENABLED: "1" } : {}),
  } as Bindings;
}

interface Answer {
  status: number;
  body: Record<string, unknown> & {
    dataset?: { dataset_id: string; s3_prefix: string };
    upload_urls?: Record<string, string>;
    s3?: { prefix: string };
  };
}

async function post(
  path: string,
  body: unknown,
  opts: {
    enabled?: boolean;
    version?: string | null;
    key?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<Answer> {
  const version = opts.version === undefined ? "0.10.80" : opts.version;
  const res = await worker.fetch(
    new Request(`https://api.nemar.org${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.key ?? OWNER_KEY}`,
        "Content-Type": "application/json",
        ...(version === null ? {} : { "X-CLI-Version": version }),
        ...opts.headers,
      },
      body: JSON.stringify(body),
    }),
    env(opts.enabled ?? true),
    ctx,
  );
  return { status: res.status, body: (await res.json()) as Answer["body"] };
}

const FILE = "sub-01/eeg/sub-01_task-rest_eeg.set";
const create = (name: string, opts?: Parameters<typeof post>[2]) =>
  post("/datasets", { name, files: [{ path: FILE, size: 10, type: "data" }] }, opts);

const policy = () => s3.getBucketPolicy() as BucketPolicy;
const policyPuts = () => s3.log.filter((r) => r.method === "PUT" && r.path === "/").length;
const rowsOf = (table: string) =>
  db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n;
const locationOf = (id: string) =>
  db
    .query<{ storage_location: string }, [string]>(
      "SELECT storage_location FROM datasets WHERE dataset_id = ?",
    )
    .get(id)?.storage_location;

function addDataset(id: string, location: string, extra: Record<string, string | number> = {}) {
  const row: Record<string, string | number> = {
    dataset_id: id,
    name: `Fixture ${id}`,
    owner_user_id: ownerId,
    github_repo: `nemarDatasets/${id}`,
    is_sandbox: 1,
    visibility: "private",
    status: "active",
    storage_location: location,
    ...extra,
  };
  db.query(
    `INSERT INTO datasets (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row)
      .map(() => "?")
      .join(", ")})`,
  ).run(...Object.values(row));
  db.query("INSERT INTO user_s3_permissions (user_id, s3_prefix) VALUES (?, ?)").run(ownerId, id);
}

/** Give a private dataset at its public root the entry that its creation writes. */
function addEntry(id: string): void {
  s3.setBucketPolicy(addPrivateDataset(policy(), BUCKET, id));
}

/** Take the static entry out, as in a policy written before it existed. */
function dropStaticEntry(): void {
  const live = policy();
  const stmt = live.Statement[0] as { NotResource: string[] };
  stmt.NotResource = stmt.NotResource.filter((arn) => arn !== STATIC_ENTRY);
  s3.setBucketPolicy(live);
}

describe("creating a dataset with the switch on", () => {
  test("the row says prepublish, the answer names the staged root, and no policy is written", async () => {
    const before = policy();
    const { status, body } = await create("Staged");
    expect(status).toBe(201);
    const id = body.dataset?.dataset_id as string;
    expect(locationOf(id)).toBe("prepublish");
    expect(body.dataset?.s3_prefix).toBe(`prepublish/${id}`);
    expect(new URL(body.upload_urls?.[FILE] as string).pathname).toBe(
      `/prepublish/${id}/objects/${FILE}`,
    );
    expect(policyPuts()).toBe(0);
    expect(policy()).toEqual(before);
    // The proof: the probe was stored and read by the Worker, then refused to a stranger. Once before
    // the id was claimed, and again before the URL was issued.
    const probe = s3.log.filter((r) => r.path === PROBE);
    expect(probe.map((r) => [r.method, r.signed, r.status])).toEqual([
      ["HEAD", true, 404],
      ["PUT", true, 200],
      ["HEAD", true, 200],
      ["GET", false, 403],
      ["HEAD", true, 200],
      ["GET", false, 403],
    ]);
  });

  test("50 creates and a policy write after them leave the policy the size it was", async () => {
    const before = policyByteSize(policy());
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) {
      const { status, body } = await create(`Staged ${i}`);
      expect(status).toBe(201);
      ids.push(body.dataset?.dataset_id as string);
    }
    expect(new Set(ids).size).toBe(50);
    expect(policyPuts()).toBe(0);
    // A new deposit's license tier is `unknown`, which gives a dataset at `<id>/` a derivative entry at
    // the next write of any other dataset. That write is where 50 staged ones would show up.
    addDataset("nm000222", "public");
    const written = await markDatasetPrivate(
      s3OptionsFromEnv(env()),
      "nm000222",
      policyWriteContext(env()),
    );
    expect(written).toBe(before + `,"${prefixArn(BUCKET, "nm000222")}"`.length);
    for (const id of ids) expect(JSON.stringify(policy())).not.toContain(id);
  });

  test("two at once both end private: with one static entry there is none to lose", async () => {
    const answers = await Promise.all([create("Racing A"), create("Racing B")]);
    expect(answers.map((a) => a.status)).toEqual([201, 201]);
    expect(policyPuts()).toBe(0);
    for (const { body } of answers) {
      const id = body.dataset?.dataset_id as string;
      const key = `prepublish/${id}/objects/x`;
      s3.put(`/${key}`, "private data");
      expect((await realFetch(`${s3.url}/${key}`)).status).toBe(403);
      expect(anonymousMayRead(JSON.stringify(policy()), key)).toBe(false);
    }
  });

  test("a policy with no room for one more entry does not refuse it", async () => {
    let n = 1;
    const full = (k: number) =>
      buildPublicAccessPolicy(
        BUCKET,
        Array.from({ length: k }, (_, i) => `nm${String(i * 10).padStart(6, "0")}`),
      );
    while (policyByteSize(full(n + 1)) <= MAX_BUCKET_POLICY_BYTES) n++;
    s3.setBucketPolicy(full(n));
    expect((await create("Refused", { enabled: false })).status).toBe(503);
    expect((await create("Staged")).status).toBe(201);
  });
});

describe("the prefix is not proven private: nothing is issued", () => {
  /** Each way the proof can fail, and what the log says about it. */
  const FAULTS: Array<[string, () => void, string]> = [
    ["the policy lacks the static entry", dropStaticEntry, "does not exclude prepublish/"],
    ["there is no policy", () => s3.setBucketPolicy(null), "does not exclude prepublish/"],
    [
      "a stranger can read the probe",
      () => s3.setFixedStatus(PROBE, 200, "GET"),
      "anonymous read of the probe object answered 200, not 403",
    ],
    [
      "the stranger's read is answered 404",
      () => s3.setFixedStatus(PROBE, 404, "GET"),
      "answered 404, not 403",
    ],
    [
      "the stranger's read is answered 503",
      () => s3.setFixedStatus(PROBE, 503, "GET"),
      "answered 503, not 403",
    ],
    [
      "the Worker cannot tell whether the probe exists",
      () => s3.setMissingKeyStatus(403),
      "a signed read of the probe object answered 403",
    ],
    [
      "the probe cannot be stored",
      () => s3.setFixedStatus(PROBE, 500, "PUT"),
      "storing the probe object answered 500",
    ],
    [
      "the probe is not there after it was stored",
      () => s3.setFixedStatus(PROBE, 404, "HEAD"),
      "just stored answered 404",
    ],
  ];

  const tagged = (reason: string) =>
    logged.some((l) => l.startsWith("[prepublish:not-private]") && l.includes(reason));

  test.each(FAULTS)("create, %s: 503 before anything is claimed", async (_name, fault, reason) => {
    fault();
    const { status, body } = await create("Unproven");
    expect(status).toBe(503);
    expect(body).toMatchObject({ code: "prepublish_not_private" });
    expect(body.error).toStartWith("No dataset was created. ");
    expect(body.dataset_id).toBeUndefined();
    expect(rowsOf("datasets")).toBe(0);
    expect(githubLog).toEqual([]);
    expect(tagged(reason)).toBe(true);
  });

  test.each(FAULTS)(
    "create, %s after the id is claimed: rolled back",
    async (_n, fault, reason) => {
      onRepoCreated = () => {
        fault();
        // The first proof stored the probe; the faults about storing it need it gone.
        s3.remove(PROBE);
      };
      const { status, body } = await create("Unproven");
      expect(status).toBe(500);
      expect(body).toMatchObject({
        code: "prepublish_not_private",
        rolled_back: true,
      });
      expect(body.upload_urls).toBeUndefined();
      expect(rowsOf("datasets")).toBe(0);
      expect(rowsOf("user_s3_permissions")).toBe(0);
      expect(githubLog).toContain(`DELETE /repos/nemarDatasets/${body.dataset_id}`);
      expect(tagged(reason)).toBe(true);
    },
  );

  /** The two faults that show the prefix open; every other one is a question without an answer. */
  const EXPOSED = [
    "the policy lacks the static entry",
    "there is no policy",
    "a stranger can read the probe",
  ];

  test.each(FAULTS)("%s: who is told, and what", async (name, fault, reason) => {
    addDataset("xx090500", "prepublish");
    fault();
    const exposed = EXPOSED.includes(name);
    await withMailCapture(async (sent) => {
      for (const ask of [
        () => post("/datasets/xx090500/upload-credentials", {}),
        () => post("/datasets/xx090500/download-credentials", {}),
        () => create("Another one"),
      ]) {
        const { status, body } = await ask();
        expect(status).toBe(503);
        if (exposed) {
          expect(body.error).toContain("trying again before then will not help");
          expect(body.error).not.toContain("Try again in a few minutes");
        } else {
          expect(body.error).toContain("Try again in a few minutes");
        }
      }
      // One mail a day, whichever dataset asked.
      const mails = sendsTo(sent, ADMIN_MAIL);
      expect(mails.map((m) => m.subject)).toEqual(
        exposed ? ["[NEMAR] ALERT: the storage of unpublished data is not private"] : [],
      );
      if (exposed) expect(JSON.stringify(mails[0])).toContain(reason);
    });
  });

  const ISSUERS: Array<[string, (id: string) => Promise<Answer>]> = [
    ["upload-credentials", (id) => post(`/datasets/${id}/upload-credentials`, {})],
    ["download-credentials", (id) => post(`/datasets/${id}/download-credentials`, {})],
    ["upload-urls", (id) => post(`/datasets/${id}/upload-urls`, { files: [FILE] })],
    ["a resumed create", (id) => create(`Fixture ${id}`)],
  ];
  const CASES = ISSUERS.flatMap(([route, ask]) =>
    FAULTS.map(([fault, plant]) => [route, fault, ask, plant] as const),
  );

  test.each(CASES)("%s, %s: 503 and nothing issued", async (_r, _f, ask, plant) => {
    addDataset("xx090500", "prepublish");
    plant();
    const { status, body } = await ask("xx090500");
    expect(status).toBe(503);
    expect(body).toMatchObject({ code: "prepublish_not_private", dataset_id: "xx090500" });
    expect(body.upload_urls ?? body.credentials ?? body.s3).toBeUndefined();
    expect(sessionPolicies).toEqual([]);
  });

  test("S3 that does not answer is a refusal, not a pass", async () => {
    addDataset("xx090500", "prepublish");
    s3.put(PROBE, "probe");
    const dead = Bun.serve({ port: 0, fetch: () => new Response() });
    const gone = `http://127.0.0.1:${dead.port}`;
    dead.stop(true);
    // The Worker's signed requests reach S3; only the stranger's read gets no answer.
    const stubbed = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      return new URL(req.url).pathname === PROBE && !req.headers.has("authorization")
        ? realFetch(gone)
        : stubbed(input, init);
    }) as typeof fetch;
    const { status, body } = await post("/datasets/xx090500/upload-credentials", {});
    expect(status).toBe(503);
    expect(body.code).toBe("prepublish_not_private");
    expect(logged.join("\n")).toContain("an anonymous read of the probe object got no answer");
  });

  test("a policy that cannot be read is a refusal", async () => {
    addDataset("xx090500", "prepublish");
    s3.put(PROBE, "probe");
    const stubbed = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      new URL(input instanceof Request ? input.url : String(input)).searchParams.has("policy")
        ? new Response(null, { status: 500 })
        : stubbed(input, init)) as typeof fetch;
    const { status, body } = await post("/datasets/xx090500/upload-credentials", {});
    expect(status).toBe(503);
    expect(body.code).toBe("prepublish_not_private");
    expect(logged.join("\n")).toContain("the bucket policy could not be read");
    expect(sessionPolicies).toEqual([]);
  });

  test("a dataset at its public root asks none of it: only whether the policy has its own entry", async () => {
    addDataset("xx090501", "public");
    addEntry("xx090501");
    dropStaticEntry();
    expect((await post("/datasets/xx090501/upload-credentials", {})).status).toBe(200);
    expect(s3.log.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /"]);
  });
});

describe("upload access to a private dataset at its public root", () => {
  const ID = "nm000432";
  const ROUTES: Array<[string, Record<string, unknown>]> = [
    ["upload-credentials", {}],
    ["upload-urls", { files: [FILE] }],
  ];
  const ask = (route: string, body: Record<string, unknown>, id = ID) =>
    post(`/datasets/${id}/${route}`, body);
  const activity = () =>
    db.query("SELECT last_activity_at FROM datasets WHERE dataset_id = ?").get(ID);
  const alerts = () =>
    db
      .query<{ resource_id: string }, []>(
        "SELECT resource_id FROM audit_log WHERE action = 'storage_policy_alert'",
      )
      .all()
      .map((r) => r.resource_id);
  const OLD_ACTIVITY = { last_activity_at: "2026-01-01 00:00:00" };

  function expectIssued(route: string, { status, body }: Answer): void {
    expect(status).toBe(200);
    if (route === "upload-credentials") expect(sessionPolicies).toHaveLength(1);
    else expect(body.upload_urls?.[FILE]).toContain("X-Amz-Signature=");
  }

  function expectNothingIssued({ status, body }: Answer, expected: 409 | 503): void {
    expect(status).toBe(expected);
    expect(body).toMatchObject({ code: "dataset_storage_not_private", dataset_id: ID });
    expect(body.upload_urls ?? body.credentials ?? body.s3).toBeUndefined();
    expect(sessionPolicies).toEqual([]);
    expect(activity()).toEqual(OLD_ACTIVITY);
    expect(policyPuts()).toBe(0);
  }

  describe.each(ROUTES)("%s", (route, body) => {
    test("its own entry is in the policy: issued", async () => {
      addDataset(ID, "public", OLD_ACTIVITY);
      addEntry(ID);
      expectIssued(route, await ask(route, body));
      expect(alerts()).toEqual([]);
    });

    test("a wildcard entry covers it: issued", async () => {
      addDataset(ID, "public", OLD_ACTIVITY);
      s3.setBucketPolicy(
        buildPublicAccessPolicy(
          BUCKET,
          Array.from({ length: 10 }, (_, i) => `nm00043${i}`),
        ),
      );
      expect(JSON.stringify(policy())).toContain("nm00043?");
      expect(JSON.stringify(policy())).not.toContain(ID);
      expectIssued(route, await ask(route, body));
    });

    test.each([
      ["the policy has no entry for it", () => {}],
      ["there is no policy", () => s3.setBucketPolicy(null)],
    ])("%s: 409, nothing issued, and one mail a day", async (_name, plant) => {
      addDataset(ID, "public", OLD_ACTIVITY);
      plant();
      await withMailCapture(async (sent) => {
        for (let i = 0; i < 2; i++) {
          const answer = await ask(route, body);
          expectNothingIssued(answer, 409);
          expect(answer.body.error).toContain("trying again before then will not help");
          expect(answer.body.error).not.toContain("Try again in a few minutes");
        }
        const mails = sendsTo(sent, ADMIN_MAIL);
        expect(mails.map((m) => m.subject)).toEqual([
          `[NEMAR] ALERT: the private dataset ${ID} has no bucket-policy entry`,
        ]);
        expect(JSON.stringify(mails[0])).toContain("until the entry is written");
        expect(JSON.stringify(mails[0])).toContain(
          "section 16 of .context/sts-policy-canary-runbook.md",
        );
      });
      expect(alerts()).toEqual([`dataset_entry_missing:${ID}`]);
      expect(logged.some((l) => l.startsWith("[storage:dataset-not-private]"))).toBe(true);
    });

    test("the policy cannot be read: 503, nothing issued, and nobody is mailed", async () => {
      addDataset(ID, "public", OLD_ACTIVITY);
      addEntry(ID);
      const stubbed = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
        new URL(input instanceof Request ? input.url : String(input)).searchParams.has("policy")
          ? new Response(null, { status: 500 })
          : stubbed(input, init)) as typeof fetch;
      await withMailCapture(async (sent) => {
        const answer = await ask(route, body);
        expectNothingIssued(answer, 503);
        expect(answer.body.error).toContain("Try again in a few minutes");
        expect(sendsTo(sent, ADMIN_MAIL)).toEqual([]);
      });
      expect(alerts()).toEqual([]);
      expect(logged.join("\n")).toContain("the bucket policy could not be read");
    });

    test.each([
      ["a public dataset", ID, { visibility: "public" }],
      ["a mirror of OpenNeuro data", "on000432", { source: "openneuro" }],
      ["a staging exemplar", "xx099950", { is_exemplar: 1 }],
      ["the test dataset whose reset writes no entry", "nm099999", {}],
    ])("%s needs no entry, and the policy is not read", async (_name, id, extra) => {
      addDataset(id, "public", extra);
      expectIssued(route, await ask(route, body, id));
      expect(s3.log).toEqual([]);
    });

    /** Answer the read of the policy as it is, and run `then` before the route goes on. */
    async function afterPolicyRead(then: () => void, run: () => Promise<void>): Promise<void> {
      const stubbed = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await stubbed(input, init);
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.searchParams.has("policy")) then();
        return res;
      }) as typeof fetch;
      try {
        await run();
      } finally {
        globalThis.fetch = stubbed;
      }
    }

    test("a publication that ended since the row was read: issued, and nobody is mailed", async () => {
      addDataset(ID, "public", OLD_ACTIVITY);
      await afterPolicyRead(
        () => db.query("UPDATE datasets SET visibility = 'public' WHERE dataset_id = ?").run(ID),
        async () => expectIssued(route, await ask(route, body)),
      );
      expect(alerts()).toEqual([]);
    });

    const publicationRequest = (
      status: string,
      steps: string[],
      currentStep: string | null = null,
    ) =>
      db
        .query(
          "INSERT INTO publication_requests (dataset_id, requested_by, status, steps_completed, current_step) VALUES (?, ?, ?, ?, ?)",
        )
        .run(ID, ownerId, status, JSON.stringify(steps), currentStep);
    const directPublication = (until: string) =>
      db
        .query(
          "INSERT INTO direct_publications (claim, dataset_id, until) VALUES ('c', ?, datetime('now', ?))",
        )
        .run(ID, until);

    test.each<[string, () => void]>([
      [
        "an approval is at the step that takes the entry out",
        () => publicationRequest("approving", ["ci_check"], "s3_public_read"),
      ],
      [
        "an approval took the entry out and goes on",
        () => publicationRequest("approving", ["ci_check", "s3_promote", "s3_public_read"]),
      ],
      [
        "an approval took the entry out and was stopped",
        () => publicationRequest("blocked", ["ci_check", "s3_promote", "s3_public_read"]),
      ],
      ["a direct publish or a restore is running", () => directPublication("+15 minutes")],
    ])("%s: 503 with its own code, and nobody is mailed", async (_name, plant) => {
      addDataset(ID, "public", OLD_ACTIVITY);
      plant();
      await withMailCapture(async (sent) => {
        const answer = await ask(route, body);
        expect(answer.status).toBe(503);
        expect(answer.body).toEqual({
          error: expect.stringContaining("Try again when the publication is finished"),
          code: "dataset_being_published",
          dataset_id: ID,
        });
        expect(sendsTo(sent, ADMIN_MAIL)).toEqual([]);
      });
      expect(sessionPolicies).toEqual([]);
      expect(activity()).toEqual(OLD_ACTIVITY);
      expect(alerts()).toEqual([]);
    });

    test.each<[string, () => void]>([
      ["a claim that has run out", () => directPublication("-1 seconds")],
      [
        "the finished request of a dataset taken back since",
        () => publicationRequest("published", ["ci_check", "s3_promote", "s3_public_read"]),
      ],
      ["a request nobody has approved", () => publicationRequest("requested", [])],
      [
        "an approval that stopped at a check",
        () => publicationRequest("approving", ["ci_check"], "enrichment_check"),
      ],
    ])("%s is no publication under way: 409, and the mail", async (_name, plant) => {
      addDataset(ID, "public", OLD_ACTIVITY);
      plant();
      await withMailCapture(async (sent) => {
        expectNothingIssued(await ask(route, body), 409);
        expect(sendsTo(sent, ADMIN_MAIL)).toHaveLength(1);
      });
      expect(alerts()).toEqual([`dataset_entry_missing:${ID}`]);
    });

    test("a staged dataset needs none: its prefix is proven instead", async () => {
      addDataset(ID, "prepublish");
      expect(isDatasetPrivate(policy(), BUCKET, ID)).toBe(false);
      expectIssued(route, await ask(route, body));
    });

    test("a stranger is refused as before, whatever the policy says", async () => {
      addDataset(ID, "public", OLD_ACTIVITY);
      db.query("DELETE FROM user_s3_permissions").run();
      expect((await ask(route, body)).status).toBe(403);
      expect(s3.log).toEqual([]);
    });
  });

  test("downloading from it goes on, and the policy is not read", async () => {
    addDataset(ID, "public");
    const { status, body } = await post(`/datasets/${ID}/download-credentials`, {});
    expect(status).toBe(200);
    expect(body).not.toHaveProperty("accepts_uploads");
    expect(s3.log).toEqual([]);
  });

  describe("download credentials asked for an upload with other keys (for_upload)", () => {
    const forUpload = (id = ID) =>
      post(`/datasets/${id}/download-credentials`, { for_upload: true });

    test("its entry is in the policy: a yes, beside the place", async () => {
      addDataset(ID, "public");
      addEntry(ID);
      const { status, body } = await forUpload();
      expect(status).toBe(200);
      expect(body).toMatchObject({
        accepts_uploads: true,
        storage_location: "public",
        s3: { prefix: `${ID}/objects` },
      });
    });

    test("no entry: refused as an upload is, no session, one mail", async () => {
      addDataset(ID, "public", OLD_ACTIVITY);
      await withMailCapture(async (sent) => {
        const answer = await forUpload();
        expectNothingIssued(answer, 409);
        expect(answer.body).not.toHaveProperty("accepts_uploads");
        expect(sendsTo(sent, ADMIN_MAIL)).toHaveLength(1);
      });
    });

    test("the policy cannot be read: 503, and no session", async () => {
      addDataset(ID, "public", OLD_ACTIVITY);
      addEntry(ID);
      const stubbed = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
        new URL(input instanceof Request ? input.url : String(input)).searchParams.has("policy")
          ? new Response(null, { status: 500 })
          : stubbed(input, init)) as typeof fetch;
      expectNothingIssued(await forUpload(), 503);
    });

    test("a staged dataset is a yes, and one being moved is not", async () => {
      addDataset(ID, "prepublish");
      expect((await forUpload()).body.accepts_uploads).toBe(true);
      addDataset("nm000433", "promoting");
      const moving = await forUpload("nm000433");
      expect(moving.status).toBe(200);
      expect(moving.body.accepts_uploads).toBe(false);
    });

    test("a public dataset is answered as without it", async () => {
      addDataset(ID, "public", { visibility: "public" });
      const { status, body } = await forUpload();
      expect(status).toBe(400);
      expect(body.code).toBe("dataset_public");
      expect(s3.log).toEqual([]);
    });
  });

  test("two datasets are two mails", async () => {
    addDataset(ID, "public");
    addDataset("nm000433", "public");
    await withMailCapture(async (sent) => {
      for (const id of [ID, "nm000433"]) {
        expect((await ask("upload-credentials", {}, id)).status).toBe(409);
      }
      expect(sendsTo(sent, ADMIN_MAIL)).toHaveLength(2);
    });
  });
});

describe("the row's location decides, not the switch", () => {
  test("resuming a staged dataset with the switch off stays staged and writes no policy", async () => {
    addDataset("xx090500", "prepublish");
    const { status, body } = await create("Fixture xx090500", { enabled: false });
    expect(status).toBe(200);
    expect(body.dataset?.s3_prefix).toBe("prepublish/xx090500");
    expect(new URL(body.upload_urls?.[FILE] as string).pathname).toStartWith(
      "/prepublish/xx090500/objects/",
    );
    expect(policyPuts()).toBe(0);
  });

  test("resuming a dataset at its public root with the switch on keeps it and its own entry", async () => {
    addDataset("xx090501", "public");
    const { status, body } = await create("Fixture xx090501", { version: "0.10.79" });
    expect(status).toBe(200);
    expect(body.dataset?.s3_prefix).toBe("xx090501");
    expect(isDatasetPrivate(policy(), BUCKET, "xx090501")).toBe(true);
  });
});

describe("the CLI version a staged dataset asks for", () => {
  const OLD = ["0.10.79", "0.9.16"] as const;

  test.each(OLD)("creating with %s is 426, and nothing is created", async (version) => {
    const { status, body } = await create("Old client", { version });
    expect(status).toBe(426);
    expect(body).toEqual({
      error: "CLI version too old",
      message: `Your CLI version (${version}) is below the minimum required (0.10.80). Run: bun install -g nemar-cli@latest`,
      minimum_version: "0.10.80",
      current_version: version,
    });
    expect(rowsOf("datasets")).toBe(0);
    expect(githubLog).toEqual([]);
  });

  test("upload credentials and a resume of a staged dataset are 426 to an old one", async () => {
    addDataset("xx090500", "prepublish");
    const old = { version: "0.10.79", enabled: false };
    expect((await post("/datasets/xx090500/upload-credentials", {}, old)).status).toBe(426);
    expect((await create("Fixture xx090500", old)).status).toBe(426);
    expect(sessionPolicies).toEqual([]);
  });

  test.each(["0.10.80", "0.10.80-dev1", "0.11.0"])("%s is let through", async (version) => {
    const { status, body } = await create("New client", { version });
    expect(status).toBe(201);
    const id = body.dataset?.dataset_id;
    const creds = await post(`/datasets/${id}/upload-credentials`, {}, { version });
    expect(creds.status).toBe(200);
  });

  test("the website, which sends no version, is let through and writes only to the URLs it is given", async () => {
    const { cookieIdRaw } = await issueSession(env(), ownerId, false, null, null, "email_code");
    const res = await worker.fetch(
      new Request("https://api.nemar.org/datasets", {
        method: "POST",
        headers: {
          Cookie: `nemar_session=${cookieIdRaw}`,
          Origin: "https://app.nemar.org",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "From the website",
          files: [{ path: FILE, size: 10, type: "data" }],
        }),
      }),
      env(),
      ctx,
    );
    expect(res.status).toBe(201);
    const { dataset, upload_urls } = (await res.json()) as Answer["body"];
    expect(locationOf(dataset?.dataset_id as string)).toBe("prepublish");
    expect(new URL(upload_urls?.[FILE] as string).pathname).toBe(
      `/prepublish/${dataset?.dataset_id}/objects/${FILE}`,
    );
  });

  test("an old client is still served with the switch off, and at a public root", async () => {
    const old = { version: "0.10.79" };
    const { status, body } = await create("Old and off", { ...old, enabled: false });
    expect(status).toBe(201);
    const id = body.dataset?.dataset_id;
    expect((await post(`/datasets/${id}/upload-credentials`, {}, old)).status).toBe(200);
  });
});

describe("upload credentials for a staged dataset", () => {
  test("the git-annex marker is written once and kept", async () => {
    addDataset("xx090500", "prepublish");
    const marker = "/prepublish/xx090500/objects/annex-uuid";
    const read = () => new TextDecoder().decode(s3.objects.get(marker)?.body);
    const answers = await Promise.all(
      [1, 2].map(() => post("/datasets/xx090500/upload-credentials", {})),
    );
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    expect(answers[0]?.body.s3?.prefix).toBe("prepublish/xx090500/objects");
    const first = read();
    expect(first).toMatch(UUID);
    expect((await post("/datasets/xx090500/upload-credentials", {})).status).toBe(200);
    expect(read()).toBe(first);
    const stored = s3.log.filter((r) => r.path === marker && r.method === "PUT");
    expect(stored.filter((r) => r.status === 200)).toHaveLength(1);
  });

  test("a marker whose write S3 answers 409 is read again, and one that is there is kept", async () => {
    addDataset("xx090500", "prepublish");
    const marker = "/prepublish/xx090500/objects/annex-uuid";
    s3.setFixedStatus(marker, 409, "PUT", { code: "ConditionalRequestConflict", requestId: "r1" });
    // Nobody else's marker is there: nothing is issued.
    expect((await post("/datasets/xx090500/upload-credentials", {})).status).toBe(502);
    expect(sessionPolicies).toEqual([]);
    // The other writer's lands while this write is refused.
    const theirs = "11111111-2222-4333-8444-555555555555";
    const stubbed = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const res = await stubbed(req);
      if (new URL(req.url).pathname === marker && req.method === "PUT") s3.put(marker, theirs);
      return res;
    }) as typeof fetch;
    expect((await post("/datasets/xx090500/upload-credentials", {})).status).toBe(200);
    expect(new TextDecoder().decode(s3.objects.get(marker)?.body)).toBe(theirs);
  });

  test("a marker that cannot be written issues nothing", async () => {
    addDataset("xx090500", "prepublish");
    s3.setFixedStatus("/prepublish/xx090500/objects/annex-uuid", 500, "PUT");
    expect((await post("/datasets/xx090500/upload-credentials", {})).status).toBe(502);
    expect(sessionPolicies).toEqual([]);
  });

  test("a dataset at its public root gets no marker from the server", async () => {
    addDataset("xx090501", "public");
    addEntry("xx090501");
    expect((await post("/datasets/xx090501/upload-credentials", {})).status).toBe(200);
    expect(s3.objects.size).toBe(0);
  });
});

describe("where a dataset is stored, as the download credentials say it", () => {
  test.each([
    ["public", "xx090500/objects"],
    ["prepublish", "prepublish/xx090500/objects"],
    ["promoting", "prepublish/xx090500/objects"],
  ])("private, at %s", async (location, prefix) => {
    addDataset("xx090500", location);
    const { status, body } = await post("/datasets/xx090500/download-credentials", {});
    expect(status).toBe(200);
    expect(body.storage_location).toBe(location);
    expect(body.s3).toEqual({ bucket: BUCKET, region: "us-east-2", prefix });
  });

  // The recorded location, never the visibility: `prepublish` and public is a state no flow makes.
  test.each([
    ["public", "xx090500/objects"],
    ["prepublish", "prepublish/xx090500/objects"],
  ])("public, at %s: no credentials, and the place all the same", async (location, prefix) => {
    addDataset("xx090500", location, { visibility: "public" });
    const { status, body } = await post("/datasets/xx090500/download-credentials", {});
    expect(status).toBe(400);
    expect(body).toEqual({
      error: "Public datasets do not require download credentials",
      code: "dataset_public",
      storage_location: location,
      s3: { bucket: BUCKET, region: "us-east-2", prefix },
    });
    expect(sessionPolicies).toEqual([]);
  });
});

// Only the approval of a publication request promotes: promotion.test.ts.
describe("a staged dataset cannot be made public before promotion", () => {
  const ID = "nm000779";

  async function expectRefusedUntouched(ask: () => Promise<Answer>): Promise<Answer> {
    const snapshot = () => ({
      dataset: db.query("SELECT * FROM datasets WHERE dataset_id = ?").get(ID),
      requests: db.query("SELECT * FROM publication_requests").all(),
      policy: policy(),
    });
    const before = snapshot();
    const answer = await ask();
    expect(snapshot()).toEqual(before);
    expect(githubLog.filter((l) => !l.startsWith("GET "))).toEqual([]);
    expect(policyPuts()).toBe(0);
    expect(ezidStatuses).toEqual([]);
    return answer;
  }

  /** What the central workflow sends when a version tag was pushed. */
  const versionWebhook = () =>
    post(
      "/webhooks/publish-version-doi",
      { dataset_id: ID, version: "1.0.0", release_url: "https://github.invalid/r" },
      { headers: { "X-Webhook-Token": "standin-webhook-token" } },
    );

  const request = (status = "requested") =>
    db
      .query(
        "INSERT INTO publication_requests (dataset_id, requested_by, status, steps_completed) VALUES (?, ?, ?, '[]')",
      )
      .run(ID, ownerId, status);

  describe.each(["prepublish", "promoting"])("at %s", (location) => {
    beforeEach(() => addDataset(ID, location, { is_sandbox: 0 }));

    test("the administrator's direct publish", async () => {
      const { status, body } = await expectRefusedUntouched(() =>
        post(`/datasets/${ID}/publish`, {}, { key: ADMIN_KEY }),
      );
      expect(status).toBe(409);
      expect(body.code).toBe("prepublish_not_promotable");
      expect(body.error).toContain(`nemar admin dataset publish approve ${ID}`);
    });

    test.each([true, false])("restore of a withdrawn one, dry_run %p", async (dry_run) => {
      db.query(
        "UPDATE datasets SET concept_doi = '10.5072/FK2X', withdrawn_at = datetime('now') WHERE dataset_id = ?",
      ).run(ID);
      const { status, body } = await expectRefusedUntouched(() =>
        post(`/admin/datasets/${ID}/restore`, { dry_run }, { key: ADMIN_KEY }),
      );
      expect(status).toBe(dry_run ? 200 : 409);
      expect(body.visibility).toMatchObject({ status: "failed", stage: "not_promotable" });
    });
  });

  describe.each(["prepublish", "promoting"])("its DOIs, at %s", (location) => {
    beforeEach(() =>
      addDataset(ID, location, {
        is_sandbox: 0,
        concept_doi: "10.5072/FK2NEMAR.NM000779",
        ezid_status: "reserved",
        zenodo_concept_id: "123",
      }),
    );

    test.each([
      ["concept", { sandbox: true, skip_enrichment_check: true }],
      ["publish", { version: "1.0.0", release_url: "https://github.invalid/r", sandbox: true }],
      ["update", { status: "public" }],
    ])("the administrator's doi/%s: 409", async (route, body) => {
      const answer = await expectRefusedUntouched(() =>
        post(`/admin/datasets/${ID}/doi/${route}`, body, { key: ADMIN_KEY }),
      );
      expect(answer.status).toBe(409);
      expect(answer.body.code).toBe("prepublish_not_promotable");
    });

    test("the version webhook: skipped, so the workflow does not fail", async () => {
      const { status, body } = await expectRefusedUntouched(versionWebhook);
      expect(status).toBe(200);
      expect(body).toMatchObject({ skipped: true, code: "prepublish_not_promotable" });
      expect(rowsOf("manifest_jobs")).toBe(0);
    });
  });

  test("a private dataset at its public root gets no version DOI either; a public one goes on", async () => {
    addDataset(ID, "public", { is_sandbox: 0, concept_doi: "10.5072/FK2NEMAR.NM000779" });
    const refused = await expectRefusedUntouched(versionWebhook);
    expect(refused).toMatchObject({ status: 200, body: { skipped: true } });
    expect(refused.body.error).toContain("not public");
    db.query("UPDATE datasets SET visibility = 'public', concept_doi = NULL").run();
    expect((await versionWebhook()).body.error).toContain("No concept DOI exists");
  });

  test("at its public root, doi/update still makes a reserved DOI public", async () => {
    addDataset(ID, "public", { concept_doi: "10.5072/FK2NEMAR.NM000779", ezid_status: "reserved" });
    const { status } = await post(
      `/admin/datasets/${ID}/doi/update`,
      { status: "public" },
      { key: ADMIN_KEY },
    );
    expect(status).toBe(200);
    expect(ezidStatuses).toEqual(["public"]);
  });

  test("the visibility service itself refuses public, for a caller that forgot to ask", async () => {
    addDataset(ID, "prepublish", { is_sandbox: 0 });
    const { applyDatasetVisibility } = await import("../src/services/visibility");
    expect(await applyDatasetVisibility(env(), ID, "public")).toMatchObject({
      ok: false,
      stage: "not_promotable",
    });
    expect(githubLog).toEqual([]);
    expect(policyPuts()).toBe(0);
  });
});

describe("the other callers of the policy functions", () => {
  test("making a staged dataset private writes no entry of its own", async () => {
    addDataset("nm000779", "prepublish", { is_sandbox: 0, visibility: "public" });
    const { applyDatasetVisibility } = await import("../src/services/visibility");
    // Public with its data staged is a state no flow makes; the flip to private is what is asked here.
    // The visibility service takes its S3 options without the endpoint override, so a policy request
    // of any kind would leave for the real host: this stands there and records it.
    const real: string[] = [];
    const stubbed = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname.endsWith("amazonaws.com")) {
        real.push(url.href);
        return new Response(null, { status: 500 });
      }
      return stubbed(input, init);
    }) as typeof fetch;
    const result = await applyDatasetVisibility(env(), "nm000779", "private");
    expect(result.ok).toBe(true);
    expect(real).toEqual([]);
    expect(policyPuts()).toBe(0);
  });

  test("deleting a staged dataset writes no policy and keeps the static entry", async () => {
    addDataset("xx090500", "prepublish");
    const before = policy();
    await deleteDatasetCascade(realD1(db), env(), "xx090500");
    expect(locationOf("xx090500")).toBeUndefined();
    expect(policyPuts()).toBe(0);
    expect(policy()).toEqual(before);
  });
});

describe("a mirror import and an exemplar with the switch on", () => {
  test("are stored at the public root", async () => {
    const mirror = await worker.fetch(
      new Request("https://api.nemar.org/admin/datasets/import", {
        method: "POST",
        headers: { Authorization: `Bearer ${ADMIN_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          dataset_id: "on099321",
          name: "Mirror",
          source: "openneuro",
          source_id: "ds099321",
        }),
      }),
      { ...env(), ENVIRONMENT: "production" }, // The import route is production-only.
      ctx,
    );
    expect(mirror.status).toBe(201);
    expect(locationOf("on099321")).toBe("public");
    const exemplar = await post(
      "/admin/datasets/exemplar",
      { dataset_id: "xx099950", source_id: "nm000132" },
      { key: ADMIN_KEY },
    );
    expect(exemplar.status).toBe(201);
    expect(locationOf("xx099950")).toBe("public");
  });
});

describe("the switch off", () => {
  test("a create is what it was: the public root, its own entry, the same answer", async () => {
    const { status, body } = await create("Off", { enabled: false, version: "0.9.16" });
    expect(status).toBe(201);
    const id = body.dataset?.dataset_id as string;
    expect(locationOf(id)).toBe("public");
    expect(body).toEqual({
      message: "Dataset created successfully",
      resumed: false,
      identifier_preflight_recorded: false,
      dataset: {
        id,
        dataset_id: id,
        name: "Off",
        description: null,
        github_repo: `nemarDatasets/${id}`,
        github_url: `https://github.invalid/nemarDatasets/${id}`,
        ssh_url: `git@github.invalid:nemarDatasets/${id}.git`,
        s3_prefix: id,
      },
      upload_urls: { [FILE]: expect.stringContaining(`/${id}/objects/${FILE}?`) },
      s3_config: {
        bucket: BUCKET,
        region: "us-east-2",
        public_url: "https://nemar.s3.us-east-2.amazonaws.com",
      },
    });
    expect(policy().Statement[0]?.NotResource).toEqual([
      "arn:aws:s3:::nemar/staging/*",
      STATIC_ENTRY,
      "arn:aws:s3:::nemar/nm000111/*",
      `arn:aws:s3:::nemar/${id}/*`,
    ]);
    // Only the policy was asked of S3: no probe, no marker.
    expect(new Set(s3.log.map((r) => r.path))).toEqual(new Set(["/"]));
  });
});
