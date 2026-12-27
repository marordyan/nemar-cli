/**
 * Preloaded into the `nemar mcp serve` child of `test/mcp-serve.test.ts` (`bun --preload`).
 *
 * The converted indexes the recording tools' goldens were captured from name the data host as
 * `https://fixture.nemar.test` (the shared index schema requires https), and the events.tsv
 * fallback reads `https://raw.githubusercontent.com`. Neither host exists on this machine, so the
 * child's `fetch` sends a request for either to the real local fixture server instead
 * (`NEMAR_ZARR_TEST_FIXTURE_BASE`), the same translation the Worker suites' `translatingFetch` makes.
 * Every other URL, the CLI's public-fetcher host policy included, is untouched, so the code under
 * test is the shipped code.
 */

const base = process.env.NEMAR_ZARR_TEST_FIXTURE_BASE;
const ORIGINS = ["https://fixture.nemar.test", "https://raw.githubusercontent.com"];

if (base) {
  const real = globalThis.fetch;
  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const origin = ORIGINS.find((o) => url.startsWith(o));
      if (origin) {
        return real(base + url.slice(origin.length), init);
      }
      return real(input, init);
    },
    { preconnect: real.preconnect },
  ) as typeof fetch;
}
