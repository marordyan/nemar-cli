// The external boundary of Cloudflare Queues for work that is done by its consumer (ADR 0195, #3343).
//
// Not a mock of the lanes: what is sent goes to the Worker's own `queue()` handler, and that sends, acknowledges and
// retries. Only the service between the two is stood in for. As Cloudflare's does, it may deliver a message more
// than once, in any order, and any number at a time; a test says which.

import worker from "../../src/index";
import type { Bindings } from "../../src/types/bindings";

/** A delay that waits for something to end, such as the lease of a call that was cut off. */
export const LONG_SECONDS = 100;

export interface Waiting {
  body: unknown;
  /** The number of its next delivery. */
  attempts: number;
  delaySeconds: number;
}

export interface DrivenQueue {
  queue: Queue;
  /** Sent and not delivered yet, or to be delivered again. */
  waiting: Waiting[];
  /** Everything that was ever sent. */
  sent: unknown[];
  /** Deliver one message and wait for its handler.  */
  deliver(message: Waiting, env: Bindings): Promise<"acked" | "retried">;
  /**
   * Deliver what waits, and what is sent meanwhile, up to `atOnce` at a time, until nothing does. Short delays are
   * not waited for; a message with one of {@link LONG_SECONDS} or more stays, until a test ends its delay. `pick` chooses the next one (the oldest without it).
   */
  drain(
    env: Bindings,
    opts?: { atOnce?: number; pick?: (waiting: number) => number; max?: number },
  ): Promise<number>;
  /** Deliver everything as it is sent, until `stop()`, which waits for the ones under way. */
  run(env: () => Bindings, atOnce?: number): { stop(): Promise<void> };
}

export function drivenQueue(): DrivenQueue {
  const waiting: Waiting[] = [];
  const sent: unknown[] = [];
  const put = (body: unknown, delaySeconds = 0) => {
    // A message is what was sent, and not an object that the sender may still change.
    const copy = JSON.parse(JSON.stringify(body));
    sent.push(copy);
    waiting.push({ body: copy, attempts: 1, delaySeconds });
  };

  const driven: DrivenQueue = {
    waiting,
    sent,
    queue: {
      async send(body: unknown, options?: { delaySeconds?: number }) {
        put(body, options?.delaySeconds);
      },
      async sendBatch(messages: Iterable<{ body: unknown; delaySeconds?: number }>) {
        const list = [...messages];
        if (list.length > 100) throw new Error("a batch holds 100 messages at the most");
        for (const { body, delaySeconds } of list) put(body, delaySeconds);
      },
    } as unknown as Queue,
    async deliver(message, env) {
      let outcome: "acked" | "retried" = "retried";
      let delaySeconds = 0;
      const batch = {
        queue: "nemar-copy-lanes-test",
        messages: [
          {
            id: crypto.randomUUID(),
            timestamp: new Date(),
            attempts: message.attempts,
            body: message.body,
            ack() {
              outcome = "acked";
            },
            retry(options?: { delaySeconds?: number }) {
              outcome = "retried";
              delaySeconds = options?.delaySeconds ?? 0;
            },
          },
        ],
      } as unknown as MessageBatch<unknown>;
      await worker.queue(batch, env, {} as ExecutionContext);
      if (outcome === "retried") {
        waiting.push({ body: message.body, attempts: message.attempts + 1, delaySeconds });
      }
      return outcome;
    },
    async drain(env, { atOnce = 1, pick = () => 0, max = 5000 } = {}) {
      let delivered = 0;
      const due = () => waiting.filter((m) => m.delaySeconds < LONG_SECONDS);
      const lane = async () => {
        for (let ready = due(); ready.length > 0; ready = due()) {
          if (++delivered > max) throw new Error("the queue does not become empty");
          const message = ready[pick(ready.length)] as Waiting;
          waiting.splice(waiting.indexOf(message), 1);
          // One that is delivered again at once must leave the others time to go on.
          if ((await driven.deliver(message, env)) === "retried") await Bun.sleep(1);
        }
      };
      // Another round for what the last ones sent after the others had found nothing.
      while (due().length > 0) await Promise.all(Array.from({ length: atOnce }, lane));
      return delivered;
    },
    run(env, atOnce = 8) {
      let stopped = false;
      const lane = async () => {
        while (!stopped) {
          const message = waiting.shift();
          if (message) await driven.deliver(message, env());
          else await Bun.sleep(5);
        }
      };
      const lanes = Array.from({ length: atOnce }, lane);
      return {
        async stop() {
          stopped = true;
          await Promise.all(lanes);
        },
      };
    },
  };
  return driven;
}
