/**
 * `PendingRequestsTransport` over the SDK's real `StdioServerTransport`, on real Node streams (a
 * `PassThrough` pair stands in for the process's stdin and stdout): what counts as a pending
 * request, and what settles one.
 */

import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { PendingRequestsTransport } from "../src/lib/mcp/pending-requests";

async function open() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const wire = new PendingRequestsTransport(new StdioServerTransport(stdin, stdout));
  const received: unknown[] = [];
  wire.onmessage = (m) => received.push(m);
  await wire.start();
  const send = async (message: object, expected: number): Promise<void> => {
    stdin.write(`${JSON.stringify(message)}\n`);
    const deadline = Date.now() + 5_000;
    while (received.length < expected && Date.now() < deadline) await Bun.sleep(2);
    expect(received.length).toBe(expected);
  };
  return { wire, send, received, close: () => wire.close() };
}

describe("PendingRequestsTransport", () => {
  test("a notification is not counted", async () => {
    const t = await open();
    await t.send({ jsonrpc: "2.0", method: "notifications/initialized" }, 1);
    expect(t.wire.count).toBe(0);
    expect(await t.wire.idle(10)).toBe(true);
    await t.close();
  });

  test("a request is pending until its response is sent", async () => {
    const t = await open();
    await t.send({ jsonrpc: "2.0", id: 1, method: "tools/list" }, 1);
    expect(t.wire.count).toBe(1);
    expect(await t.wire.idle(30)).toBe(false);
    const idle = t.wire.idle(5_000);
    await t.wire.send({ jsonrpc: "2.0", id: 1, result: {} });
    expect(await idle).toBe(true);
    expect(t.wire.count).toBe(0);
    await t.close();
  });

  test("an error response settles it too", async () => {
    const t = await open();
    await t.send({ jsonrpc: "2.0", id: "x", method: "tools/call" }, 1);
    expect(t.wire.count).toBe(1);
    await t.wire.send({ jsonrpc: "2.0", id: "x", error: { code: -32603, message: "boom" } });
    expect(t.wire.count).toBe(0);
    await t.close();
  });

  test("notifications/cancelled settles it", async () => {
    const t = await open();
    await t.send({ jsonrpc: "2.0", id: 7, method: "tools/call" }, 1);
    expect(t.wire.count).toBe(1);
    await t.send(
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } },
      2,
    );
    expect(t.wire.count).toBe(0);
    await t.close();
  });

  test("subscriptions/listen is not counted, and a drain with it open finishes at once", async () => {
    const t = await open();
    await t.send({ jsonrpc: "2.0", id: 3, method: "subscriptions/listen", params: {} }, 1);
    expect(t.wire.count).toBe(0);
    const started = Date.now();
    expect(await t.wire.idle(30_000)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
    await t.close();
  });
});
