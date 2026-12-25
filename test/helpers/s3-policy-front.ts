/**
 * The authorization S3 does, in front of the S3 stand-in, which does none: every request is judged by
 * the credentials it carries before it is passed on.
 *
 *  - The Worker's own key may do anything, and is the only one that reads or writes the bucket policy.
 *  - A session key may do what the session policy it was minted with says, evaluated from the real
 *    policy document: action, resource, and a `StringLike` condition on `s3:prefix`. A request that
 *    carries no prefix does not meet that condition.
 *  - A request with no credentials may read what the stored bucket policy lets a stranger read.
 *
 * A session that may not list the bucket is answered 403, not 404, for a key that is not there, which is
 * what AWS documents. What Amazon itself answers is the canary's to show
 * (`.context/sts-policy-canary-runbook.md`); this only holds the CLI to the policy as it is written.
 */

import { anonymousMayRead } from "../../backend/test/helpers/s3-manifest-standin";

interface Statement {
  Effect: string;
  Action: string | string[];
  Resource: string;
  Condition?: { StringLike?: Record<string, string> };
}

export interface FrontRequest {
  /** `worker`, `session` or `anonymous`. */
  who: string;
  method: string;
  key: string;
  /** The `prefix` of a list; null for a list without one, absent for anything else. */
  prefix?: string | null;
  status: number;
}

export interface S3PolicyFront {
  /** The bucket's URL for the Worker (`S3_ENDPOINT_URL`), which adds keys to it. */
  bucketUrl: string;
  /** The endpoint for the CLI and git-annex, path-style. */
  url: string;
  log: FrontRequest[];
  /** Mint a session under `policy`; returns its access key id. */
  session(policy: string): string;
  setBucketPolicy(policy: unknown): void;
  bucketPolicy(): string | null;
  /** Answer 500 to every session write of a key that matches, until cleared with null. */
  failSessionWrites(match: RegExp | null): void;
  stop(): void;
}

const like = (pattern: string, value: string): boolean =>
  new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")}$`,
  ).test(value);

function allows(
  policy: string,
  action: string,
  resource: string,
  prefix: string | null | undefined,
): boolean {
  const { Statement: statements } = JSON.parse(policy) as { Statement: Statement[] };
  return statements.some((s) => {
    if (s.Effect !== "Allow" || ![s.Action].flat().includes(action)) return false;
    if (!like(s.Resource, resource)) return false;
    const wanted = s.Condition?.StringLike?.["s3:prefix"];
    return wanted === undefined || (typeof prefix === "string" && like(wanted, prefix));
  });
}

const refusal = (status: number, code: string) =>
  new Response(
    `<?xml version="1.0"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`,
    {
      status,
      headers: { "content-type": "application/xml" },
    },
  );

export function startS3PolicyFront(opts: {
  bucket: string;
  /** The stand-in's URL, path-style. */
  upstream: string;
  workerKeyId: string;
}): S3PolicyFront {
  const { bucket, upstream, workerKeyId } = opts;
  const sessions = new Map<string, string>();
  const log: FrontRequest[] = [];
  let bucketPolicy: string | null = null;
  let failing: RegExp | null = null;

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const [named = "", ...rest] = url.pathname.slice(1).split("/");
      const key = decodeURIComponent(rest.join("/"));
      const keyId =
        /Credential=([^/]+)\//.exec(req.headers.get("authorization") ?? "")?.[1] ??
        url.searchParams.get("X-Amz-Credential")?.split("/")[0];
      const session = keyId === undefined ? undefined : sessions.get(keyId);
      const who = keyId === undefined ? "anonymous" : keyId === workerKeyId ? "worker" : "session";
      const isList = key === "" && (req.method === "GET" || req.method === "HEAD");
      const entry: FrontRequest = {
        who,
        method: req.method,
        key,
        ...(isList ? { prefix: url.searchParams.get("prefix") } : {}),
        status: 0,
      };
      log.push(entry);
      const answer = (res: Response): Response => {
        entry.status = res.status;
        return res;
      };
      if (named !== bucket) return answer(refusal(404, "NoSuchBucket"));
      if (key === "" && url.searchParams.has("policy")) {
        if (who !== "worker") return answer(refusal(403, "AccessDenied"));
        if (req.method === "PUT") {
          bucketPolicy = await req.text();
          return answer(new Response(null, { status: 204 }));
        }
        return answer(
          bucketPolicy === null
            ? refusal(404, "NoSuchBucketPolicy")
            : new Response(bucketPolicy, { headers: { "content-type": "application/json" } }),
        );
      }
      if (who === "anonymous" && !(key !== "" && anonymousMayRead(bucketPolicy, key))) {
        return answer(refusal(403, "AccessDenied"));
      }
      if (who === "session") {
        if (session === undefined) return answer(refusal(403, "InvalidAccessKeyId"));
        const reads = req.method === "GET" || req.method === "HEAD";
        const action = isList
          ? "s3:ListBucket"
          : key === ""
            ? "s3:CreateBucket"
            : reads
              ? "s3:GetObject"
              : req.method === "DELETE"
                ? "s3:DeleteObject"
                : "s3:PutObject";
        const arn = `arn:aws:s3:::${bucket}${key === "" ? "" : `/${key}`}`;
        if (!allows(session, action, arn, entry.prefix)) {
          return answer(refusal(403, "AccessDenied"));
        }
        if (action === "s3:PutObject" && failing?.test(key)) {
          return answer(refusal(500, "InternalError"));
        }
      }
      const bodyless = req.method === "GET" || req.method === "HEAD";
      const res = await fetch(`${upstream.replace(/\/+$/, "")}${url.pathname}${url.search}`, {
        method: req.method,
        headers: req.headers,
        ...(bodyless ? {} : { body: await req.bytes() }),
      });
      if (
        res.status === 404 &&
        session !== undefined &&
        !allows(session, "s3:ListBucket", `arn:aws:s3:::${bucket}`, null)
      ) {
        await res.body?.cancel();
        return answer(
          req.method === "HEAD"
            ? new Response(null, { status: 403 })
            : refusal(403, "AccessDenied"),
        );
      }
      return answer(res);
    },
  });

  const url = `http://127.0.0.1:${server.port}`;
  return {
    url,
    bucketUrl: `${url}/${bucket}`,
    log,
    session(policy) {
      const id = `ASIASTANDIN${String(sessions.size + 1).padStart(9, "0")}`;
      sessions.set(id, policy);
      return id;
    },
    setBucketPolicy(policy) {
      bucketPolicy = JSON.stringify(policy);
    },
    bucketPolicy: () => bucketPolicy,
    failSessionWrites(match) {
      failing = match;
    },
    stop: () => server.stop(true),
  };
}
