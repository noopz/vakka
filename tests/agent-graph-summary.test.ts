import { describe, expect, test } from "bun:test";
import { summarizeGraph } from "../src/shared/agent-graph-summary.js";
import type { AgentGraph } from "../src/shared/agent-graph-types.js";

describe("summarizeGraph", () => {
  test("summarizes run phase + running/failed/token rollup across agent+bash nodes", () => {
    const graph: AgentGraph = {
      sessionId: "s1",
      nodes: [
        { id: "s1", kind: "session", parentId: null, runId: null, title: "session", status: "running", agentType: null, model: null, tokens: null, toolUses: null, startedAt: null, durationMs: null, lastActivityMs: null, phaseIndex: null, summary: null },
        { id: "a1", kind: "agent", parentId: "s1", runId: "r1", title: "a1", status: "running", agentType: null, model: null, tokens: 100, toolUses: null, startedAt: null, durationMs: null, lastActivityMs: null, phaseIndex: null, summary: null },
        { id: "a2", kind: "agent", parentId: "s1", runId: "r1", title: "a2", status: "running", agentType: null, model: null, tokens: 200, toolUses: null, startedAt: null, durationMs: null, lastActivityMs: null, phaseIndex: null, summary: null },
        { id: "b1", kind: "bash", parentId: "s1", runId: null, title: "b1", status: "failed", agentType: null, model: null, tokens: 50, toolUses: null, startedAt: null, durationMs: null, lastActivityMs: null, phaseIndex: null, summary: null },
      ],
      runs: [
        {
          runId: "r1",
          status: "running",
          phases: [
            { index: 0, title: "p0", detail: "" },
            { index: 1, title: "p1", detail: "" },
            { index: 2, title: "p2", detail: "" },
            { index: 3, title: "p3", detail: "" },
            { index: 4, title: "p4", detail: "" },
          ],
          currentPhaseIndex: 1,
          iterations: {},
        },
      ],
      updatedAt: 0,
    };
    expect(summarizeGraph(graph)).toEqual({ hasRun: true, phase: [2, 5], running: 2, failed: 1, tokens: 350 });
  });

  test("no run + no agents → hasRun false, null phase, zeroed counts", () => {
    const graph: AgentGraph = {
      sessionId: "s1",
      nodes: [
        { id: "s1", kind: "session", parentId: null, runId: null, title: "session", status: "completed", agentType: null, model: null, tokens: null, toolUses: null, startedAt: null, durationMs: null, lastActivityMs: null, phaseIndex: null, summary: null },
      ],
      runs: [],
      updatedAt: 0,
    };
    expect(summarizeGraph(graph)).toEqual({ hasRun: false, phase: null, running: 0, failed: 0, tokens: 0 });
  });
});
