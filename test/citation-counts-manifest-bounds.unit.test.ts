/**
 * The citation counts manifest fetch is bounded in bytes and rows (#1573).
 *
 * Every case fetches from a local Bun.serve stand-in through the `url`
 * parameter of fetchCitationManifest; nothing here reaches dashboard.nemar.org.
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  MAX_MANIFEST_BYTES,
  MAX_MANIFEST_ROWS,
  fetchCitationManifest,
  syncCitationCounts,
} from "../backend/src/services/citation-counts-sync";
import { freshDb } from "../backend/test/helpers/d1";

const SIX_MIB = 6 * 1024 * 1024;

function row(i: number) {
  return {
    dataset_id: `nm${String(i).padStart(6, "0")}`,
    num_citations: 3,
    num_dataset_citations: 1,
    num_datapaper_citations: 2,
  };
}

// A syntactically valid manifest of at least `bytes` bytes (padding in a
// sibling field), so a guard that failed open would parse it and return rows.
function manifestOfSize(bytes: number): string {
  const head = JSON.stringify({ datasets: [row(1)], pad: "" });
  return JSON.stringify({ datasets: [row(1)], pad: "x".repeat(bytes - head.length) });
}

let server: ReturnType<typeof Bun.serve>;
let base: string;
const served: Record<string, () => Response> = {};

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const handler = served[new URL(req.url).pathname];
      return handler ? handler() : new Response("not found", { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore();
});

function captureErrors(): string[] {
  const lines: string[] = [];
  spies.push(
    spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      lines.push(a.join(" "));
    }),
  );
  return lines;
}

describe("fetchCitationManifest bounds", () => {
  test("a normal manifest is read whole", async () => {
    served["/ok.json"] = () =>
      Response.json({ datasets: [row(1), row(2), { dataset_id: "", num_citations: 1 }] });
    const rows = await fetchCitationManifest(`${base}/ok.json`);
    expect(rows.map((r) => r.dataset_id)).toEqual(["nm000001", "nm000002"]);
  });

  test("a 6 MiB body with a Content-Length is refused without reading it", async () => {
    const body = manifestOfSize(SIX_MIB);
    served["/big-declared.json"] = () =>
      new Response(body, {
        headers: { "content-type": "application/json", "content-length": String(body.length) },
      });
    const errors = captureErrors();
    const rows = await fetchCitationManifest(`${base}/big-declared.json`);
    expect(rows).toEqual([]);
    expect(errors.some((l) => l.includes(`declares ${body.length} bytes`))).toBe(true);
  });

  test("a streamed body without a Content-Length is cut off at the cap and cancelled", async () => {
    // Far more than the cap is on offer, so a reader that did not stop would
    // pull it all; the stand-in counts what it was actually asked for.
    const offered = 100 * MAX_MANIFEST_BYTES;
    const chunk = new TextEncoder().encode(`{"datasets":[],"pad":"${"x".repeat(64 * 1024)}`);
    let sent = 0;
    let cancelled!: () => void;
    const cancelFired = new Promise<void>((r) => {
      cancelled = r;
    });
    served["/big-streamed.json"] = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            if (sent >= offered) return controller.close();
            sent += chunk.length;
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled();
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    const errors = captureErrors();
    const rows = await fetchCitationManifest(`${base}/big-streamed.json`);
    expect(rows).toEqual([]);
    expect(errors.some((l) => l.includes(`streams more than ${MAX_MANIFEST_BYTES} bytes`))).toBe(
      true,
    );
    await Promise.race([
      cancelFired,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("stream never cancelled")), 5000),
      ),
    ]);
    expect(sent).toBeLessThan(offered / 4);
  });

  test("a body just under the cap is still accepted", async () => {
    const body = manifestOfSize(MAX_MANIFEST_BYTES - 1024);
    served["/edge.json"] = () => new Response(body);
    const rows = await fetchCitationManifest(`${base}/edge.json`);
    expect(rows).toHaveLength(1);
  });

  test("a malformed JSON body returns no rows and logs", async () => {
    served["/bad.json"] = () => new Response('{"datasets": [{"dataset_id": "nm000001",');
    const warns: string[] = [];
    spies.push(
      spyOn(console, "warn").mockImplementation((...a: unknown[]) => {
        warns.push(a.join(" "));
      }),
    );
    const rows = await fetchCitationManifest(`${base}/bad.json`);
    expect(rows).toEqual([]);
    expect(warns.some((l) => l.includes("[citation-sync] manifest fetch failed"))).toBe(true);
  });

  test("a list over the row cap is refused whole", async () => {
    const datasets = Array.from({ length: MAX_MANIFEST_ROWS + 1 }, (_, i) => row(i + 1));
    served["/rows.json"] = () => Response.json({ datasets });
    const errors = captureErrors();
    const rows = await fetchCitationManifest(`${base}/rows.json`);
    expect(rows).toEqual([]);
    expect(errors.some((l) => l.includes(`lists ${MAX_MANIFEST_ROWS + 1} datasets`))).toBe(true);
  });
});

describe("an empty manifest result writes nothing", () => {
  test("syncCitationCounts(db, []) issues no statement and leaves the rows alone", async () => {
    const sqlite = freshDb();
    sqlite.run(
      `INSERT INTO datasets (dataset_id, name, owner_user_id, num_dataset_citations, num_datapaper_citations)
         VALUES ('nm000001', 'Dataset', 1, 4, 5)`,
    );
    const statements: string[] = [];
    const db = {
      prepare(sql: string) {
        statements.push(sql);
        return sqlite.query(sql);
      },
      batch() {
        statements.push("batch");
        return Promise.resolve([]);
      },
    } as unknown as D1Database;
    expect(await syncCitationCounts(db, [])).toEqual({ updated: 0, skipped: 0 });
    expect(statements).toEqual([]);
    expect(
      sqlite
        .query(
          "SELECT dataset_id, source_id, num_dataset_citations, num_datapaper_citations, sweep_stamps FROM datasets",
        )
        .all(),
    ).toEqual([
      {
        dataset_id: "nm000001",
        source_id: null,
        num_dataset_citations: 4,
        num_datapaper_citations: 5,
        sweep_stamps: null,
      },
    ]);
  });
});
