// Reconstruct CC's pending input queue from the parent jsonl's append-only
// queue-operation records.
//
// When you type while the agent is mid-turn, CC enqueues the message (a
// `queue-operation` `enqueue` record carrying the text). It is NOT delivered
// as a real `user` turn until the agent finishes and consumes it — at which
// point CC writes a removal op (`dequeue`/`remove`/`popAll`). The records carry
// no id/index, so we reconstruct the live queue by FIFO replay: enqueue pushes,
// any removal pops the oldest, popAll clears. Whatever remains is currently
// pending.
//
// Validated against a real session: replaying to a point just after the user's
// typed message left exactly that message pending — matching the CLI's queue.
//
// Note: CC also enqueues SYSTEM <task-notification> blocks through the same
// queue. We must replay over ALL enqueues (so FIFO pairing with removals stays
// correct) and only filter the notifications out of the final pending list.
import type { QueuedMessage } from "../shared/background-task-types.js";

interface QEntry {
  content: string;
  enqueuedAt: string;
}

function isUserInput(content: string): boolean {
  return content.length > 0 && !content.includes("<task-notification>");
}

export function parseQueuedMessages(records: any[]): QueuedMessage[] {
  const queue: QEntry[] = [];
  for (const r of records) {
    if (r?.type !== "queue-operation") continue;
    const op = r.operation;
    if (op === "enqueue") {
      queue.push({
        content: typeof r.content === "string" ? r.content : "",
        enqueuedAt: typeof r.timestamp === "string" ? r.timestamp : "",
      });
    } else if (op === "popAll") {
      queue.length = 0;
    } else {
      // remove | dequeue | any other removal → pop the oldest (FIFO)
      queue.shift();
    }
  }
  return queue
    .filter((e) => isUserInput(e.content))
    .map((e) => ({ content: e.content, enqueuedAt: e.enqueuedAt }));
}
