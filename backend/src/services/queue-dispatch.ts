import type { Bindings } from "../types/bindings";
import type { BroadcastOutboxMessage } from "./broadcast";
import { type CopyLaneMessage, handleCopyLaneMessage, isCopyLaneMessage } from "./copy-lanes";
import { handleEmailEventBatch, isEmailEventMessage } from "./email-events";
import { handleOutboxBatch, isBroadcastOutboxMessage } from "./email-outbox";

/**
 * Queue consumer entry (epic #1893). One Worker consumes several queues, and a batch holds
 * messages of one queue, so dispatch is per message on its body. A branch is added here for
 * each kind of message; anything unrecognised is acked and logged, never retried, because a
 * retry of a message nobody handles only delays its dead-lettering. The batch's `batch.queue`
 * (it differs by environment) is passed to each handler, which names it in the error record of a
 * failed message.
 */
export async function dispatchQueueBatch(batch: MessageBatch<unknown>, env: Bindings) {
  const broadcasts: Message<BroadcastOutboxMessage>[] = [];
  const emailEvents: Message<unknown>[] = [];
  const copyLanes: Message<CopyLaneMessage>[] = [];
  for (const message of batch.messages) {
    if (isBroadcastOutboxMessage(message.body)) {
      broadcasts.push(message as Message<BroadcastOutboxMessage>);
    } else if (isEmailEventMessage(message.body)) {
      emailEvents.push(message);
    } else if (isCopyLaneMessage(message.body)) {
      copyLanes.push(message as Message<CopyLaneMessage>);
    } else {
      // Stable tag: alert on "[queue] unrecognised message".
      console.warn(`[queue] unrecognised message queue=${batch.queue}; acking`);
      message.ack();
    }
  }
  if (broadcasts.length > 0) await handleOutboxBatch(broadcasts, env, batch.queue);
  if (emailEvents.length > 0) await handleEmailEventBatch(emailEvents, env, batch.queue);
  // One a batch, by the queue's configuration: a turn is budgeted for a whole invocation.
  for (const message of copyLanes) await handleCopyLaneMessage(message, env, batch.queue);
}
