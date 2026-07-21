import { describe, expect, test } from "bun:test";
import {
  buildAgentGraph,
  buildAgentGraphSummary,
  computeCurrentPhase,
  computePhaseState,
} from "../src/manager/agent-graph.js";
import type { AgentGraph } from "../src/shared/agent-graph-types.js";
import type { SubagentSummary } from "../src/shared/background-task-types.js";
import type { JournalEvent } from "../src/manager/workflow-reader.js";

const start = (id: string): JournalEvent => ({ type: "started", agentId: id });
const result = (id: string): JournalEvent => ({ type: "result", agentId: id });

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

describe("computeCurrentPhase (monotonic pointer, ordered replay)", () => {
  test("stays at 0 during the first burst", () => {
    expect(computeCurrentPhase([start("a1"), start("a2"), result("a1")], 3)).toBe(0);
  });

  test("advances to 1 when a new burst begins after phase 0 fully drains", () => {
    const ev = [start("a1"), start("a2"), result("a1"), result("a2"), start("a3")];
    expect(computeCurrentPhase(ev, 3)).toBe(1);
  });

  test("does NOT regress: a second agent in phase 1 (pending) keeps the pointer at 1", () => {
    // This is the exact bug the old impl had (0→1→0). Pointer must stay 1.
    const ev = [
      start("a1"), start("a2"), result("a1"), result("a2"), // phase 0 drains
      start("a3"), // → phase 1
      start("a4"), // pending, NOT a new drained burst → stays 1
    ];
    expect(computeCurrentPhase(ev, 3)).toBe(1);
  });

  test("advances across multiple phases and saturates at phaseCount-1", () => {
    const ev = [
      start("a1"), result("a1"), // phase 0 drains
      start("a2"), result("a2"), // → 1, drains
      start("a3"), result("a3"), // → 2, drains
      start("a4"), result("a4"), // → would be 3, capped at 2 (phaseCount 3)
    ];
    expect(computeCurrentPhase(ev, 3)).toBe(2);
  });

  test("no plan (phaseCount 0) → null (honest unknown, not a fake 0)", () => {
    expect(computeCurrentPhase([start("a1")], 0)).toBeNull();
  });

  test("empty journal → pointer 0", () => {
    expect(computeCurrentPhase([], 3)).toBe(0);
  });
});

describe("computePhaseState (pointer + re-entry iterations)", () => {
  test("its currentPhaseIndex matches computeCurrentPhase", () => {
    const ev = [start("a1"), start("a2"), result("a1"), result("a2"), start("a3")];
    expect(computePhaseState(ev, 3).currentPhaseIndex).toBe(computeCurrentPhase(ev, 3));
  });

  test("no re-entry: fewer/equal drained bursts than phaseCount → empty iterations", () => {
    const ev = [
      start("a1"), result("a1"), // phase 0 drains
      start("a2"), result("a2"), // → phase 1
    ];
    expect(computePhaseState(ev, 3)).toEqual({ currentPhaseIndex: 1, iterations: {} });
  });

  test("MORE drained bursts than phaseCount → the saturated phase records a re-entry", () => {
    // 4 drained bursts, phaseCount 3: phases 0,1,2 entered once, then the 4th
    // burst can't advance past the cap → phase 2 is entered a 2nd time.
    const ev = [
      start("a1"), result("a1"), // → phase 0 (entered 1×)
      start("a2"), result("a2"), // → phase 1
      start("a3"), result("a3"), // → phase 2
      start("a4"), result("a4"), // capped → phase 2 re-entered
    ];
    expect(computePhaseState(ev, 3)).toEqual({ currentPhaseIndex: 2, iterations: { 2: 2 } });
  });

  test("no plan (phaseCount 0) → null pointer, empty iterations", () => {
    expect(computePhaseState([start("a1")], 0)).toEqual({ currentPhaseIndex: null, iterations: {} });
  });
});

describe("buildAgentGraph", () => {
  test("flat subagents → session root + agent nodes; active (running) sorts above completed", () => {
    const g = buildAgentGraph({
      sessionId: "s1",
      subagents: [
        sub({ agentId: "a1", taskPrompt: "ok task", endsWithText: true, startedAt: 100 }), // completed
        sub({ agentId: "a2", taskPrompt: "running task", endsWithText: false, startedAt: 50 }), // running (live)
      ],
      bashTasks: [],
      notifications: new Map(),
      runs: [],
      liveSessionIds: new Set(["s1"]),
    });
    expect(g.nodes.find((n) => n.kind === "session")).toBeTruthy();
    const agents = g.nodes.filter((n) => n.kind === "agent");
    expect(agents).toHaveLength(2);
    // Live monitoring view: the running agent leads the completed one (active work
    // outranks finished work; only failures/anomalies would sort above it).
    expect(agents[0].status).toBe("running");
    expect(agents[0].id).toBe("a2");
    expect(agents[1].status).toBe("completed");
  });

  test("failures and anomalies sort above active + completed work", () => {
    const g = buildAgentGraph({
      sessionId: "s1",
      subagents: [
        sub({ agentId: "a1", endsWithText: true, startedAt: 10 }), // completed
        sub({ agentId: "a2", endsWithText: false, startedAt: 20 }), // running (live)
        sub({ agentId: "a3", endsWithText: false, startedAt: 30 }), // interrupted (dead? no — session live, so running)
      ],
      bashTasks: [],
      notifications: new Map([
        ["a3", { taskId: "a3", toolUseId: null, status: "failed", summary: null, result: null, usage: null }],
      ]),
      runs: [],
      liveSessionIds: new Set(["s1"]),
    });
    const agents = g.nodes.filter((n) => n.kind === "agent");
    expect(agents[0].status).toBe("failed"); // a3 notification wins
    expect(agents[0].id).toBe("a3");
  });

  test("synthesizes a bash node for a b* notification with no /tmp registry entry", () => {
    // Historical session: the /tmp bash registry is gone (bashTasks empty) but the
    // parent jsonl still carries the <task-notification> for the background bash.
    const g = buildAgentGraph({
      sessionId: "s1",
      subagents: [],
      bashTasks: [], // registry gone
      notifications: new Map([
        ["b1", { taskId: "b1", toolUseId: null, status: "completed", summary: null, result: null, usage: null }],
      ]),
      runs: [],
      liveSessionIds: new Set(["s1"]),
    });
    const bash = g.nodes.find((n) => n.id === "b1");
    expect(bash?.kind).toBe("bash");
    expect(bash?.status).toBe("completed");
  });

  test("does NOT duplicate a bash node already present from the /tmp registry", () => {
    const g = buildAgentGraph({
      sessionId: "s1",
      subagents: [],
      bashTasks: [{ taskId: "b1", mtimeMs: 5, byteSize: 10 }],
      notifications: new Map([
        ["b1", { taskId: "b1", toolUseId: null, status: "killed", summary: null, result: null, usage: null }],
      ]),
      runs: [],
      liveSessionIds: new Set(["s1"]),
    });
    const bashNodes = g.nodes.filter((n) => n.id === "b1");
    expect(bashNodes.length).toBe(1);
    // The registry node still gets the notification status applied.
    expect(bashNodes[0].status).toBe("killed");
  });

  test("does NOT synthesize a node for a non-bash (a*) notification", () => {
    const g = buildAgentGraph({
      sessionId: "s1",
      subagents: [],
      bashTasks: [],
      notifications: new Map([
        ["a9999999999999999", { taskId: "a9999999999999999", toolUseId: null, status: "completed", summary: null, result: null, usage: null }],
      ]),
      runs: [],
      liveSessionIds: new Set(["s1"]),
    });
    expect(g.nodes.some((n) => n.id === "a9999999999999999")).toBe(false);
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

describe("buildAgentGraphSummary", () => {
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
    const s = buildAgentGraphSummary(graph);
    expect(s).toEqual({ hasRun: true, phase: [2, 5], running: 2, failed: 1, tokens: 350 });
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
    expect(buildAgentGraphSummary(graph)).toEqual({ hasRun: false, phase: null, running: 0, failed: 0, tokens: 0 });
  });
});
