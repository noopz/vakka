import { describe, expect, test } from "bun:test";
import { mergeBackgroundTasks, detectTurnInFlight } from "../src/manager/background-tasks.js";
import type { SubagentSummary, BashTask, TaskNotification } from "../src/shared/background-task-types.js";

const sub = (agentId: string, over: Partial<SubagentSummary> = {}): SubagentSummary => ({
  agentId,
  taskPrompt: "do thing",
  finalReport: "done",
  toolUseCount: 3,
  mtimeMs: 1000,
  endsWithText: true,
  ...over,
});

describe("mergeBackgroundTasks", () => {
  test("notification status wins for a subagent", () => {
    const subs = [sub("a1")];
    const notifs = new Map<string, TaskNotification>([
      [
        "a1",
        {
          taskId: "a1",
          toolUseId: "tu1",
          status: "failed", // notification overrides even an endsWithText subagent
          summary: "ok",
          result: "r",
          usage: { tokens: 10, toolUses: 2, durationMs: 5 },
        },
      ],
    ]);
    const a1 = mergeBackgroundTasks(subs, [], notifs).find((t) => t.agentId === "a1")!;
    expect(a1.status).toBe("failed");
    expect(a1.toolUseId).toBe("tu1");
    expect(a1.usage?.tokens).toBe(10);
  });

  test("no notification: endsWithText → completed, mid-tool → running", () => {
    const subs = [
      sub("a1", { endsWithText: true, mtimeMs: 1000 }),
      sub("a2", { endsWithText: false, mtimeMs: 2000 }),
    ];
    const tasks = mergeBackgroundTasks(subs, [], new Map());
    expect(tasks.find((t) => t.agentId === "a1")!.status).toBe("completed");
    expect(tasks.find((t) => t.agentId === "a2")!.status).toBe("running");
  });

  test("bash task picks up failed status + summary as title", () => {
    const bash: BashTask[] = [{ taskId: "b1", mtimeMs: 3000, byteSize: 12 }];
    const notifs = new Map<string, TaskNotification>([
      ["b1", { taskId: "b1", toolUseId: null, status: "failed", summary: "Run extractor failed", result: null, usage: null }],
    ]);
    const tasks = mergeBackgroundTasks([], bash, notifs);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].kind).toBe("bash");
    expect(tasks[0].status).toBe("failed");
    expect(tasks[0].title).toBe("Run extractor failed");
  });

  test("ordered by mtime ascending", () => {
    const tasks = mergeBackgroundTasks([sub("a2", { mtimeMs: 5000 }), sub("a1", { mtimeMs: 1000 })], [], new Map());
    expect(tasks.map((t) => t.agentId)).toEqual(["a1", "a2"]);
  });
});

describe("detectTurnInFlight", () => {
  test("true when newest record is housekeeping after the last message", () => {
    const records = [
      { type: "assistant", timestamp: "2026-06-08T22:48:00.000Z", message: { content: [{ type: "text", text: "x" }] } },
      { type: "queue-operation", timestamp: "2026-06-08T23:17:00.000Z", operation: "enqueue", content: "hi" },
    ];
    expect(detectTurnInFlight(records, true)).toBe(true);
  });
  test("false when session not live", () => {
    expect(detectTurnInFlight([], false)).toBe(false);
  });
  test("false when newest record is a message", () => {
    const records = [
      { type: "assistant", timestamp: "2026-06-08T22:48:00.000Z", message: { content: [{ type: "text", text: "x" }] } },
    ];
    expect(detectTurnInFlight(records, true)).toBe(false);
  });
});
