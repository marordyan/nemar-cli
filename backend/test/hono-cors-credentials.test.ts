// CI TIER: unit-pure

/**
 * Guards the Hono lockfile against origin reflection in GHSA-88fw-hqm2-52qc
 * (the affected 4.12.x range before 4.12.25). NEMAR's own CORS configuration
 * is covered by cors-origins.test.ts.
 */
import { expect, test } from "bun:test";
import { Hono } from "hono";
import { cors } from "hono/cors";

test("Hono's default CORS origin is never reflected with credentials", async () => {
  const app = new Hono();
  app.use("*", cors({ credentials: true }));
  app.get("/", (c) => c.text("ok"));

  const origin = "https://evil.example";
  const get = await app.request("/", { headers: { Origin: origin } });
  const preflight = await app.request("/", {
    method: "OPTIONS",
    headers: { Origin: origin, "Access-Control-Request-Method": "GET" },
  });

  expect(get.status).toBe(200);
  expect(preflight.status).toBe(204);
  for (const response of [get, preflight]) {
    expect([
      response.headers.get("Access-Control-Allow-Origin"),
      response.headers.get("Access-Control-Allow-Credentials"),
    ]).not.toEqual([origin, "true"]);
  }
});
