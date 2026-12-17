/**
 * Counts the requests the client has sent that the server has not yet answered, at the wire:
 * a request is pending from the moment the transport parses it until its response (result or
 * error) is handed to the transport, or the client cancels it. The SDK keeps the same bookkeeping
 * on private fields only, so this wraps the transport `serveStdio` is given instead. Counting at
 * the wire means a request still on its way to a tool (the server is not yet connected, a handler
 * has not started) counts too, which a count taken inside the tool wrapper cannot do.
 */

import type { Transport } from "@modelcontextprotocol/server";

type Message = Parameters<NonNullable<Transport["onmessage"]>>[0];

export class PendingRequestsTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: Transport["onmessage"];
  private readonly pending = new Set<string | number>();
  private waiters: Array<() => void> = [];

  constructor(private readonly wire: Transport) {
    wire.onclose = () => this.onclose?.();
    wire.onerror = (error) => this.onerror?.(error);
    wire.onmessage = (message, extra) => {
      this.note(message);
      this.onmessage?.(message, extra);
    };
  }

  /** Requests received and not yet answered. */
  get count(): number {
    return this.pending.size;
  }

  /** Resolves true when nothing is pending, or false after `timeoutMs` with something still pending. */
  idle(timeoutMs: number): Promise<boolean> {
    if (this.pending.size === 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== done);
        resolve(false);
      }, timeoutMs);
      const done = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      this.waiters.push(done);
    });
  }

  start(): Promise<void> {
    return this.wire.start();
  }

  send(message: Message, options?: Parameters<Transport["send"]>[1]): Promise<void> {
    const m = message as { id?: string | number; method?: string };
    if (m.id !== undefined && m.method === undefined) this.settle(m.id);
    return this.wire.send(message, options);
  }

  close(): Promise<void> {
    return this.wire.close();
  }

  setProtocolVersion = (version: string): void => {
    this.wire.setProtocolVersion?.(version);
  };

  private note(message: Message): void {
    const m = message as {
      id?: string | number;
      method?: string;
      params?: { requestId?: string | number };
    };
    if (m.method === undefined) return;
    // `subscriptions/listen` stays open for the life of the connection and is never answered by a
    // response, so it is not a request to wait for.
    if (m.method === "subscriptions/listen") return;
    if (m.id !== undefined) this.pending.add(m.id);
    else if (m.method === "notifications/cancelled" && m.params?.requestId !== undefined) {
      this.settle(m.params.requestId);
    }
  }

  private settle(id: string | number): void {
    if (!this.pending.delete(id) || this.pending.size > 0) return;
    for (const w of this.waiters.splice(0)) w();
  }
}
