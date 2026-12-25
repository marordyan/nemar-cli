/**
 * AWS STS has no endpoint override, so a test whose request gets as far as asking it for a session answers
 * that one host here, as STS answers a caller it refuses. Every other request goes where it was going.
 */
export async function withStsRefusal<T>(fn: (asked: URL[]) => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  const asked: URL[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!/^sts\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname)) return real(input, init);
    asked.push(url);
    return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
  }) as typeof fetch;
  try {
    return await fn(asked);
  } finally {
    globalThis.fetch = real;
  }
}
