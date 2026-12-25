/**
 * Per-message queue failures reach the error record (#2672, ADR "Production logs are sampled and every
 * server failure is recorded unsampled"). Driven through `dispatchQueueBatch`, the entry the Worker's
 * queue handler calls, over the real migrated schema. The boundaries replaced: the send_email binding
 * (helpers/cloudflare-email.ts), the consumer batch with ack/retry recorders (helpers/queue-binding.ts),
 * the `ANALYTICS_ERRORS` dataset (a `writeDataPoint` that appends to an array, as in
 * `server-errors.test.ts`), and a D1 fault thrown ahead of one real statement (`interceptingD1`).
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { __resetServerErrorCapForTests } from "../src/middleware/server-errors";
import { OUTBOX_FINAL_ATTEMPT } from "../src/services/email-outbox";
import { dispatchQueueBatch } from "../src/services/queue-dispatch";
import type { Bindings } from "../src/types/bindings";
import { type BindingMessage, bindingError, recordingBinding } from "./helpers/cloudflare-email";
import { freshDb, interceptingD1, realD1 } from "./helpers/d1";
import { type RecordedMessage, recordingBatch } from "./helpers/queue-binding";

const OUTBOX = "nemar-email-outbox-dev";
const EVENTS = "nemar-email-events";
/** A transient D1 refusal, in D1's own words (`lib/d1-guard.ts` lists it). */
const D1_RESET = "Network connection lost";
/** A hard bounce, in Cloudflare's documented event shape. */
const BOUNCE = {
  type: "cf.email.sending.message.bounced",
  payload: { eventId: "evt-1", recipient: "user@example.net", bounce: { type: "hard" } },
  metadata: { eventTimestamp: "2026-06-01T02:48:57.132Z" },
};

/** A batch hook that refuses every D1 batch (the outcome writes run as one batch). */
const failEveryBatch = (): never => {
  throw new Error(D1_RESET);
};

function recorder(): { binding: AnalyticsEngineDataset; points: AnalyticsEngineDataPoint[] } {
  const points: AnalyticsEngineDataPoint[] = [];
  const binding = {
    writeDataPoint: (point?: AnalyticsEngineDataPoint) => {
      if (point) points.push(point);
    },
  } as AnalyticsEngineDataset;
  return { binding, points };
}

function seedBroadcast(db: Database, queued: number, category: string | null = null): void {
  db.prepare(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified, email_preferences)
     VALUES ('broadcastadmin', 'broadcastadmin@nemar.test', 'x', 'approved', 'admin', 1, ?)`,
  ).run(category === null ? null : JSON.stringify({ [category]: false }));
  db.prepare(
    `INSERT INTO broadcast_emails
       (sent_by, recipient_group, subject, body_markdown, recipient_count, status, queued_count, category)
     VALUES (1, 'admins', 'Maintenance window', 'Hello **all**', ?, 'queued', ?, ?)`,
  ).run(queued, queued, category);
}

function setup(options: { failure?: (m: BindingMessage) => unknown; db?: Database } = {}) {
  const db = options.db ?? freshDb();
  const { binding, sent } = recordingBinding(options.failure);
  const errors = recorder();
  const env = {
    DB: realD1(db),
    ENVIRONMENT: "development",
    DEV_EMAIL_ALLOWLIST: "@nemar.test",
    EMAIL: binding,
    FROM_EMAIL: "NEMAR Staging <noreply@staging.nemar.test>",
    ANALYTICS_ERRORS: errors.binding,
  } as unknown as Bindings;
  return { db, env, sent, points: errors.points };
}

/** A batch of `bodies` from the queue named `queue`, each on delivery attempt `attempts`. */
function batchOf(queue: string, bodies: unknown[], attempts = 1) {
  const made = recordingBatch(bodies, attempts);
  (made.batch as { queue: string }).queue = queue;
  return made;
}

const msg = (to: string, broadcast_id = 1, user_id?: number) => ({
  kind: "broadcast",
  broadcast_id,
  to,
  ...(user_id === undefined ? {} : { user_id }),
});

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const e = console.error;
  const w = console.warn;
  console.error = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.error = e;
    console.warn = w;
  }
};

/** The one point a queue message failure writes, in the module comment's layout. */
const point = (queue: string, reason: string, suppressed = 0): AnalyticsEngineDataPoint => ({
  indexes: ["queue:500"],
  blobs: ["queue", "", queue, "", "", "", reason],
  doubles: [500, suppressed],
});

/** A D1 that refuses the broadcast row's read as D1 does when its connection is lost. */
function rowUnreadable(env: Bindings): Bindings {
  return {
    ...env,
    DB: interceptingD1(env.DB, (sql) => {
      if (sql.includes("FROM broadcast_emails WHERE id = ?")) throw new Error(D1_RESET);
    }),
  };
}

beforeEach(() => __resetServerErrorCapForTests());
afterEach(() => setSystemTime());

describe("the outbox writes one point per failed message", () => {
  test("an unreadable row on a non-final attempt is retried: queue-retry", async () => {
    const { db, env, sent, points } = setup();
    seedBroadcast(db, 1);
    const { batch, recorded } = batchOf(OUTBOX, [msg("a@nemar.test")], 1);
    await quiet(() => dispatchQueueBatch(batch, rowUnreadable(env)));
    expect(recorded[0]).toMatchObject({ acked: false, retried: { delaySeconds: 60 } });
    expect(sent).toEqual([]);
    expect(points).toEqual([point(OUTBOX, "queue-retry")]);
  });

  test("an unreadable row on the final attempt is given up: queue-give-up", async () => {
    const { db, env, points } = setup();
    seedBroadcast(db, 1);
    const { batch, recorded } = batchOf(OUTBOX, [msg("a@nemar.test")], OUTBOX_FINAL_ATTEMPT);
    await quiet(() => dispatchQueueBatch(batch, rowUnreadable(env)));
    expect(recorded[0]).toMatchObject({ acked: true, retried: null });
    expect(points).toEqual([point(OUTBOX, "queue-give-up")]);
  });

  test("a send that throws a certain non-delivery is recorded failed and acked: queue-acked-after-error", async () => {
    const { db, env, points } = setup({
      failure: () => bindingError("E_RECIPIENT_SUPPRESSED", "suppressed"),
    });
    seedBroadcast(db, 1);
    const { batch, recorded } = batchOf(OUTBOX, [msg("a@nemar.test")]);
    await quiet(() => dispatchQueueBatch(batch, env));
    expect(recorded[0]).toMatchObject({ acked: true, retried: null });
    expect(db.query("SELECT failure_count FROM broadcast_emails").get()).toEqual({
      failure_count: 1,
    });
    expect(points).toEqual([point(OUTBOX, "queue-acked-after-error")]);
  });

  test("a missing broadcast row is acked: queue-acked-after-error", async () => {
    const { env, points } = setup();
    const { batch, recorded } = batchOf(OUTBOX, [msg("a@nemar.test", 99)]);
    await quiet(() => dispatchQueueBatch(batch, env));
    expect(recorded[0]).toMatchObject({ acked: true, retried: null });
    expect(points).toEqual([point(OUTBOX, "queue-acked-after-error")]);
  });

  test("a failed give-up record is retried: queue-retry, not queue-give-up", async () => {
    const { db, env, points } = setup();
    seedBroadcast(db, 1);
    const broken = {
      ...env,
      DB: interceptingD1(
        env.DB,
        (sql) => {
          if (sql.includes("FROM broadcast_emails WHERE id = ?")) throw new Error(D1_RESET);
        },
        () => {
          throw new Error(D1_RESET);
        },
      ),
    };
    const { batch, recorded } = batchOf(OUTBOX, [msg("a@nemar.test")], OUTBOX_FINAL_ATTEMPT);
    await quiet(() => dispatchQueueBatch(batch, broken));
    expect(recorded[0]).toMatchObject({ acked: false, retried: { delaySeconds: 60 } });
    expect(points).toEqual([point(OUTBOX, "queue-retry")]);
  });

  test("a send whose outcome is unknown is recorded unknown and acked: queue-acked-after-error", async () => {
    const { db, env, points } = setup({
      failure: () => bindingError("E_INTERNAL_SERVER_ERROR", "boom"),
    });
    seedBroadcast(db, 1);
    const { batch, recorded } = batchOf(OUTBOX, [msg("a@nemar.test")]);
    await quiet(() => dispatchQueueBatch(batch, env));
    expect(recorded[0]).toMatchObject({ acked: true, retried: null });
    expect(db.query("SELECT unknown_count FROM broadcast_emails").get()).toEqual({
      unknown_count: 1,
    });
    expect(points).toEqual([point(OUTBOX, "queue-acked-after-error")]);
  });

  test("a delivered send whose outcome record fails is acked: queue-acked-after-error", async () => {
    const { db, env, sent, points } = setup();
    seedBroadcast(db, 1);
    const broken = { ...env, DB: interceptingD1(env.DB, () => {}, failEveryBatch) };
    const { batch, recorded } = batchOf(OUTBOX, [msg("a@nemar.test")]);
    await quiet(() => dispatchQueueBatch(batch, broken));
    expect(sent.length).toBe(1);
    expect(recorded[0]).toMatchObject({ acked: true, retried: null });
    expect(points).toEqual([point(OUTBOX, "queue-acked-after-error")]);
  });

  test("an outcome check that fails is retried: queue-retry", async () => {
    const { db, env, sent, points } = setup();
    seedBroadcast(db, 1);
    const broken = {
      ...env,
      DB: interceptingD1(env.DB, (sql) => {
        if (sql.includes("FROM broadcast_outcomes")) throw new Error(D1_RESET);
      }),
    };
    const { batch, recorded } = batchOf(OUTBOX, [msg("a@nemar.test")]);
    await quiet(() => dispatchQueueBatch(batch, broken));
    expect(sent).toEqual([]);
    expect(recorded[0]).toMatchObject({ acked: false, retried: { delaySeconds: 60 } });
    expect(points).toEqual([point(OUTBOX, "queue-retry")]);
  });

  test("a preference read that fails on attempt 1 is retried: queue-retry", async () => {
    const { db, env, sent, points } = setup();
    seedBroadcast(db, 1, "news");
    const broken = {
      ...env,
      DB: interceptingD1(env.DB, (sql) => {
        if (sql.includes("email_preferences") && sql.includes("FROM users")) {
          throw new Error(D1_RESET);
        }
      }),
    };
    const { batch, recorded } = batchOf(OUTBOX, [msg("broadcastadmin@nemar.test", 1, 1)], 1);
    await quiet(() => dispatchQueueBatch(batch, broken));
    expect(sent).toEqual([]);
    expect(recorded[0]).toMatchObject({ acked: false, retried: { delaySeconds: 60 } });
    expect(points).toEqual([point(OUTBOX, "queue-retry")]);
  });

  test("a skipped record that fails is retried: queue-retry", async () => {
    const { db, env, sent, points } = setup();
    seedBroadcast(db, 1, "news");
    const broken = { ...env, DB: interceptingD1(env.DB, () => {}, failEveryBatch) };
    const { batch, recorded } = batchOf(OUTBOX, [msg("broadcastadmin@nemar.test", 1, 1)]);
    await quiet(() => dispatchQueueBatch(batch, broken));
    expect(sent).toEqual([]);
    expect(recorded[0]).toMatchObject({ acked: false, retried: { delaySeconds: 60 } });
    expect(points).toEqual([point(OUTBOX, "queue-retry")]);
  });
});

describe("a point is written only after the message's ack or retry", () => {
  /** A binding that records, at each write, what had already been decided for the batch's messages. */
  function decisionAtWrite(recorded: readonly RecordedMessage[]) {
    const seen: { acked: boolean; retried: boolean }[] = [];
    const binding = {
      writeDataPoint: () => {
        seen.push({ acked: recorded[0].acked, retried: recorded[0].retried !== null });
      },
    } as AnalyticsEngineDataset;
    return { binding, seen };
  }

  test("the outbox: a missing row is already acked when its point is written", async () => {
    const { env } = setup();
    const { batch, recorded } = batchOf(OUTBOX, [msg("a@nemar.test", 99)]);
    const { binding, seen } = decisionAtWrite(recorded);
    await quiet(() => dispatchQueueBatch(batch, { ...env, ANALYTICS_ERRORS: binding }));
    expect(seen).toEqual([{ acked: true, retried: false }]);
  });

  test("the events consumer: a failed store is already retried when its point is written", async () => {
    const { env } = setup();
    const broken = {
      ...env,
      DB: interceptingD1(env.DB, (sql) => {
        if (sql.includes("email_delivery_events")) throw new Error(D1_RESET);
      }),
    };
    const { batch, recorded } = batchOf(EVENTS, [BOUNCE]);
    const { binding, seen } = decisionAtWrite(recorded);
    await quiet(() => dispatchQueueBatch(batch, { ...broken, ANALYTICS_ERRORS: binding }));
    expect(seen).toEqual([{ acked: false, retried: true }]);
  });
});

describe("the outbox writes nothing when nothing failed", () => {
  test("a delivered send", async () => {
    const { db, env, sent, points } = setup();
    seedBroadcast(db, 1);
    const { batch, recorded } = batchOf(OUTBOX, [msg("a@nemar.test")]);
    await dispatchQueueBatch(batch, env);
    expect(sent.length).toBe(1);
    expect(recorded[0]).toMatchObject({ acked: true, retried: null });
    expect(points).toEqual([]);
  });

  test("a rate-limit deferral before the final attempt (the whole deferred batch)", async () => {
    const { db, env, points } = setup({ failure: () => bindingError("E_RATE_LIMIT_EXCEEDED") });
    seedBroadcast(db, 2);
    const { batch, recorded } = batchOf(OUTBOX, [msg("a@nemar.test"), msg("b@nemar.test")], 3);
    await quiet(() => dispatchQueueBatch(batch, env));
    for (const r of recorded)
      expect(r).toMatchObject({ acked: false, retried: { delaySeconds: 900 } });
    expect(points).toEqual([]);
  });

  test("the same deferral on the final attempt IS a give-up: one queue-give-up per message", async () => {
    const { db, env, points } = setup({ failure: () => bindingError("E_DAILY_LIMIT_EXCEEDED") });
    seedBroadcast(db, 2);
    const { batch } = batchOf(
      OUTBOX,
      [msg("a@nemar.test"), msg("b@nemar.test")],
      OUTBOX_FINAL_ATTEMPT,
    );
    await quiet(() => dispatchQueueBatch(batch, env));
    expect(points).toEqual([point(OUTBOX, "queue-give-up"), point(OUTBOX, "queue-give-up")]);
  });

  test("an unsubscribed recipient is skipped", async () => {
    const { db, env, sent, points } = setup();
    seedBroadcast(db, 1, "news");
    const { batch, recorded } = batchOf(OUTBOX, [msg("broadcastadmin@nemar.test", 1, 1)]);
    await quiet(() => dispatchQueueBatch(batch, env));
    expect(sent).toEqual([]);
    expect(recorded[0]).toMatchObject({ acked: true, retried: null });
    expect(db.query("SELECT skipped_count FROM broadcast_emails").get()).toEqual({
      skipped_count: 1,
    });
    expect(points).toEqual([]);
  });

  test("a redelivered message that already has an outcome", async () => {
    const { db, env, points } = setup();
    seedBroadcast(db, 2);
    await dispatchQueueBatch(batchOf(OUTBOX, [msg("a@nemar.test")]).batch, env);
    const again = batchOf(OUTBOX, [msg("a@nemar.test")]);
    await quiet(() => dispatchQueueBatch(again.batch, env));
    expect(again.recorded[0]).toMatchObject({ acked: true, retried: null });
    expect(points).toEqual([]);
  });
});

describe("the email-event consumer", () => {
  test("a store that throws is retried: queue-retry with the events queue's name", async () => {
    const { env, points } = setup();
    const broken = {
      ...env,
      DB: interceptingD1(env.DB, (sql) => {
        if (sql.includes("email_delivery_events")) throw new Error(D1_RESET);
      }),
    };
    const { batch, recorded } = batchOf(EVENTS, [BOUNCE]);
    await quiet(() => dispatchQueueBatch(batch, broken));
    expect(recorded[0]).toMatchObject({ acked: false, retried: { delaySeconds: 30 } });
    expect(points).toEqual([point(EVENTS, "queue-retry")]);
  });

  test("a stored event and a malformed event acked by design write nothing", async () => {
    const { db, env, points } = setup();
    const { batch, recorded } = batchOf(EVENTS, [
      BOUNCE,
      { type: "cf.email.sending.message.bounced" },
    ]);
    await quiet(() => dispatchQueueBatch(batch, env));
    expect(recorded.every((r) => r.acked && r.retried === null)).toBe(true);
    expect(db.query("SELECT COUNT(*) AS n FROM email_delivery_events").get()).toEqual({ n: 1 });
    expect(points).toEqual([]);
  });
});

describe("the queue cap", () => {
  test("25 failures in one minute write 20 points; the next minute's point carries 5", async () => {
    const { env, points } = setup();
    setSystemTime(new Date("2026-12-03T12:00:05Z"));
    const bodies = Array.from({ length: 25 }, (_, i) => msg(`r${i}@nemar.test`, 99));
    const first = batchOf(OUTBOX, bodies);
    await quiet(() => dispatchQueueBatch(first.batch, env));
    expect(first.recorded.every((r) => r.acked)).toBe(true);
    expect(points).toEqual(Array(20).fill(point(OUTBOX, "queue-acked-after-error")));

    setSystemTime(new Date("2026-12-03T12:01:00Z"));
    await quiet(() => dispatchQueueBatch(batchOf(OUTBOX, [msg("late@nemar.test", 99)]).batch, env));
    expect(points.length).toBe(21);
    expect(points[20]).toEqual(point(OUTBOX, "queue-acked-after-error", 5));
  });
});
