import { afterAll, beforeAll } from "bun:test";
import { isProductionHostname, normalizeHostname } from "../../src/lib/production-hosts";
import { isInvalidName, isLoopbackUrl } from "./loopback-api";

export const NETWORK_GUARD_MESSAGE = "network-guard: refused a fetch";

const MAIL_HOST = "api.resend.com";
const CLOUDFLARE_API_HOST = "api.cloudflare.com";
const DASHBOARD_HOST = "dashboard.nemar.org";
const STAGING_API_HOSTS = new Set(["api-test.nemar.org", "nemar-api-dev.sccn-org.workers.dev"]);
const PUBLIC_DATA_HOSTS = new Set(["data.nemar.org", "zarr.nemar.org"]);
const LOCAL_PROTOCOLS = new Set(["file:", "data:", "blob:"]);
const CREDENTIAL_HEADERS = ["Authorization", "Cookie", "X-Api-Key", "X-Webhook-Token"];
const S3_ENDPOINT = /^(?:nemar\.)?s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com$/;

let fileHosts = { file: Bun.main, live: new Set<string>(), publicRead: new Set<string>() };
const refusals = new Map<TypeError, string>();

function currentFileHosts() {
  // Bun sets Bun.main before evaluating each test file, even when the preceding file skipped afterAll.
  const file = Bun.main;
  if (file !== fileHosts.file) {
    fileHosts = { file, live: new Set<string>(), publicRead: new Set<string>() };
  }
  return fileHosts;
}

type Verdict = { allow: true } | { allow: false; origin: string; reason: string };

type PublicRead = {
  hosts: ReadonlySet<string>;
  method: string;
  headers: RequestInit["headers"];
};

function parseUrl(url: string | undefined): URL | undefined {
  return url === undefined ? undefined : (URL.parse(url) ?? undefined);
}

function isHttp(url: URL): boolean {
  return url.protocol === "http:" || url.protocol === "https:";
}

function isBlockedHost(host: string): boolean {
  return (
    isProductionHostname(host) ||
    host === MAIL_HOST ||
    host === CLOUDFLARE_API_HOST ||
    host === DASHBOARD_HOST ||
    (host.startsWith("nemar.") && S3_ENDPOINT.test(host))
  );
}

function addressesProductionBucket(host: string, url: URL): boolean {
  if (!S3_ENDPOINT.test(host)) return false;
  // Decode the bucket segment only. A malformed escape cannot name the bucket.
  const segment = url.pathname.split("/", 2)[1] ?? "";
  try {
    return decodeURIComponent(segment).split("/", 1)[0] === "nemar";
  } catch {
    return false;
  }
}

/** The first URL is judged without doing I/O. Refusal diagnostics contain only its origin. */
export function networkVerdict(
  url: string,
  env: { TEST_API_URL?: string },
  declared: ReadonlySet<string>,
  publicRead?: PublicRead,
): Verdict {
  const parsed = parseUrl(url);
  if (!parsed) return { allow: false, origin: "(unparseable URL)", reason: "invalid URL" };
  if (LOCAL_PROTOCOLS.has(parsed.protocol)) return { allow: true };
  if (!isHttp(parsed)) {
    return { allow: false, origin: parsed.origin, reason: `unsupported scheme ${parsed.protocol}` };
  }
  if (isLoopbackUrl(url) || isInvalidName(url)) return { allow: true };

  const host = normalizeHostname(parsed.hostname);
  if (isBlockedHost(host) || addressesProductionBucket(host, parsed)) {
    if (
      PUBLIC_DATA_HOSTS.has(host) &&
      publicRead?.hosts.has(host) &&
      ["GET", "HEAD"].includes(publicRead.method.toUpperCase()) &&
      !parsed.username &&
      !parsed.password
    ) {
      const headers = new Headers(publicRead.headers);
      if (!CREDENTIAL_HEADERS.some((header) => headers.has(header))) return { allow: true };
    }
    return { allow: false, origin: parsed.origin, reason: "production host" };
  }

  const api = parseUrl(env.TEST_API_URL);
  if ((api && isHttp(api) && normalizeHostname(api.hostname) === host) || declared.has(host)) {
    return { allow: true };
  }
  return { allow: false, origin: parsed.origin, reason: "undeclared host" };
}

function declareHosts(
  hosts: readonly string[],
  why: string,
  destination: Set<string>,
  accepts: (host: string) => boolean,
  atFileScope = false,
): void {
  if (!why.trim() || hosts.length === 0)
    throw new TypeError("A host declaration needs a reason and a host");
  const names = hosts.map((host) => normalizeHostname(host.trim()));
  for (const host of names) {
    if (!host || host.includes("*") || !accepts(host)) {
      throw new TypeError(`Test network host cannot be declared: ${host}`);
    }
  }
  const add = () => {
    for (const host of names) destination.add(host);
  };
  if (atFileScope) add();
  else beforeAll(add);
  afterAll(() => {
    for (const host of names) destination.delete(host);
  });
}

/** Allow external hosts immediately, including for probes during file evaluation. */
export function allowLiveHosts(hosts: readonly string[], why: string): void {
  declareHosts(
    hosts,
    why,
    currentFileHosts().live,
    (host) => !isBlockedHost(host) && !STAGING_API_HOSTS.has(host),
    true,
  );
}

/** Call at file scope only inside the test file's explicit live opt-in. */
export function allowPublicReadHosts(hosts: readonly string[], why: string): void {
  declareHosts(hosts, why, currentFileHosts().publicRead, (host) => PUBLIC_DATA_HOSTS.has(host));
}

/** Read the API override and file's declarations at the time of each fetch. */
export function testFetchVerdict(
  input: string | URL | Request,
  init?: RequestInit & { unix?: string; proxy?: string | { url: string } },
): Verdict {
  const request = input instanceof Request ? input : undefined;
  const url = request?.url ?? String(input);
  const proxyUrl = typeof init?.proxy === "string" ? init.proxy : init?.proxy?.url;
  if (init && "proxy" in init && !(typeof proxyUrl === "string" && isLoopbackUrl(proxyUrl)))
    return {
      allow: false,
      origin: parseUrl(url)?.origin ?? "(unparseable URL)",
      reason: "explicit proxy",
    };
  if (init?.unix) {
    const parsed = parseUrl(url);
    if (parsed && isHttp(parsed)) return { allow: true };
  }
  const { live, publicRead } = currentFileHosts();
  return networkVerdict(url, { TEST_API_URL: process.env.TEST_API_URL }, live, {
    hosts: publicRead,
    method: init?.method ?? request?.method ?? "GET",
    headers: init?.headers ?? request?.headers,
  });
}

export function recordNetworkRefusal(verdict: Extract<Verdict, { allow: false }>): TypeError {
  const error = new TypeError(`${NETWORK_GUARD_MESSAGE} to ${verdict.origin} (${verdict.reason})`);
  refusals.set(error, verdict.origin);
  return error;
}

export function takeUnconsumedRefusals(): string[] {
  const origins = [...new Set(refusals.values())];
  refusals.clear();
  return origins;
}

/** Assert a refusal from this guard and consume only that request's error. */
export async function expectNetworkRefusal(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    if (
      error instanceof TypeError &&
      error.message.startsWith(NETWORK_GUARD_MESSAGE) &&
      refusals.delete(error)
    ) {
      return;
    }
    throw error;
  }
  throw new Error(`Expected ${NETWORK_GUARD_MESSAGE}`);
}
