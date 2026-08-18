import { describe, expect, test } from "bun:test";
import { parseQueuedMessages } from "../src/manager/queued-messages.js";

const enq = (content: string, ts = "2026-06-08T00:00:00.000Z") => ({
  type: "queue-operation",
  operation: "enqueue",
  timestamp: ts,
  content,
});
const rm = (op: "remove" | "dequeue" | "popAll" = "remove") => ({
  type: "queue-operation",
  operation: op,
  timestamp: "2026-06-08T00:00:01.000Z",
});

describe("parseQueuedMessages", () => {
  test("an unmatched enqueue is pending", () => {
    const q = parseQueuedMessages([enq("fix the links")]);
    expect(q).toHaveLength(1);
    expect(q[0].content).toBe("fix the links");
  });

  test("enqueue then remove → not pending (delivered/cancelled)", () => {
    const q = parseQueuedMessages([enq("typo"), rm("remove")]);
    expect(q).toHaveLength(0);
  });

  test("FIFO: removal pops the OLDEST enqueue", () => {
    const q = parseQueuedMessages([enq("first"), enq("second"), rm("dequeue")]);
    expect(q.map((m) => m.content)).toEqual(["second"]);
  });

  test("popAll clears the whole queue", () => {
    const q = parseQueuedMessages([enq("a"), enq("b"), rm("popAll")]);
    expect(q).toHaveLength(0);
  });

  test("system task-notification enqueues are replayed for pairing but filtered from the result", () => {
    // notification enqueued+removed, then a real user msg enqueued and left pending.
    const q = parseQueuedMessages([
      enq("<task-notification><task-id>a1</task-id><status>completed</status></task-notification>"),
      rm("remove"),
      enq("real pending message"),
    ]);
    expect(q.map((m) => m.content)).toEqual(["real pending message"]);
  });

  test("notification still queued is NOT surfaced as a user message", () => {
    const q = parseQueuedMessages([
      enq("<task-notification><task-id>a1</task-id><status>completed</status></task-notification>"),
    ]);
    expect(q).toHaveLength(0);
  });

  test("removal on empty queue is a no-op (no throw, no negative state)", () => {
    const q = parseQueuedMessages([rm("remove"), enq("kept")]);
    expect(q.map((m) => m.content)).toEqual(["kept"]);
  });

  test("ignores non-queue records", () => {
    const q = parseQueuedMessages([
      { type: "assistant", message: { content: [{ type: "text", text: "hi" }] } },
      enq("pending"),
    ]);
    expect(q.map((m) => m.content)).toEqual(["pending"]);
  });
});
