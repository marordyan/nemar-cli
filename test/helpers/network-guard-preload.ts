/**
 * Guard in-process fetches in both Bun test entry points. Production API hosts
 * follow the fence in "The default data host derives from the API host".
 *
 * This checks the first URL only and requires any explicit fetch proxy to be
 * loopback. Redirects followed internally by fetch,
 * proxy variables, node:http, node:https, node:net, Bun.s3, and S3Client are not covered.
 * Spawned processes have separate checks in loopback-api.ts and egress-spy.ts.
 */
import { afterEach } from "bun:test";
import {
  NETWORK_GUARD_MESSAGE,
  recordNetworkRefusal,
  takeUnconsumedRefusals,
  testFetchVerdict,
} from "./network-guard";

const nativeFetch = globalThis.fetch;

globalThis.fetch = new Proxy(nativeFetch, {
  apply(fetch, thisArg, args: Parameters<typeof nativeFetch>) {
    const [input, init] = args;
    const verdict = testFetchVerdict(input, init);
    if (verdict.allow) return Reflect.apply(fetch, thisArg, args);

    const error = recordNetworkRefusal(verdict);
    console.error(error.message);
    return Promise.reject(error);
  },
});

afterEach(() => {
  const origins = takeUnconsumedRefusals();
  if (origins.length === 0) return;
  throw new Error(`${NETWORK_GUARD_MESSAGE} during this test: ${origins.join(", ")}`);
});
