import { describe, expect, test } from "bun:test";
import { buildAgentGraph, computeCurrentPhase } from "../src/manager/agent-graph.js";
import type { SubagentSummary } from "../src/shared/background-task-types.js";

function sub(p: Partial<SubagentSummary>): SubagentSummary {
  return {
    agentId: "a",
    taskPrompt: null,
    finalReport: null,
    toolUseCount: 0,
    mtimeMs: 0,
    endsWithText: false,
    agentType: null,
    parentAgentId: null,
    toolUseId: null,
    startedAt: null,
    model: null,
    runId: null,
    ...p,
  };
}

describe("computeCurrentPhase (monotonic pointer)", () => {
  test("advances only when all prior started agents have finished", () => {
    // phase 0 agents started but not all finished → pointer stays 0
    expect(computeCurrentPhase({ started: new Set(["a1", "a2"]), finished: new Set(["a1"]) }, 3)).toBe(0);
    // all started finished → next burst → pointer 1
    expect(
      computeCurrentPhase({ started: new Set(["a1", "a2", "a3"]), finished: new Set(["a1", "a2", "a3"]) }, 3),
    ).toBe(1);
  });
});

describe("buildAgentGraph", () => {
  test("flat subagents → session root + agent nodes, failure sorted first", () => {
    const g = buildAgentGraph({
      sessionId: "s1",
      subagents: [
        sub({ agentId: "a1", taskPrompt: "ok task", endsWithText: true, startedAt: 100 }),
        sub({ agentId: "a2", taskPrompt: "running task", endsWithText: false, startedAt: 50 }),
      ],
      bashTasks: [],
      notifications: new Map(),
      runs: [],
      liveSessionIds: new Set(["s1"]),
    });
    expect(g.nodes.find((n) => n.kind === "session")).toBeTruthy();
    const agents = g.nodes.filter((n) => n.kind === "agent");
    expect(agents).toHaveLength(2);
    expect(agents[0].status).toBe("completed"); // a1 endsWithText
  });

  test("dead session downgrades running→interrupted", () => {
    const g = buildAgentGraph({
      sessionId: "s1",
      subagents: [sub({ agentId: "a2", endsWithText: false, startedAt: 50 })],
      bashTasks: [],
      notifications: new Map(),
      runs: [],
      liveSessionIds: new Set(), // s1 not live
    });
    expect(g.nodes.find((n) => n.kind === "agent")!.status).toBe("interrupted");
  });
});
