import { expect, test } from "bun:test";
import { groupByPhase, phaseRollups, peakParallelism } from "../src/frontend/utils/swarm-layout.js";
import type { AgentGraph } from "../src/shared/agent-graph-types.js";

function g(): AgentGraph {
  const node = (o: any) => ({ id: o.id, kind: "agent", parentId: "r1", runId: "r1", title: o.id, status: o.status ?? "completed", agentType: null, model: null, tokens: o.tokens ?? 0, toolUses: o.tools ?? 0, startedAt: o.s ?? null, durationMs: o.d ?? null, lastActivityMs: null, phaseIndex: o.p ?? null, summary: null });
  return {
    sessionId: "s", updatedAt: 0,
    runs: [{ runId: "r1", status: "running", currentPhaseIndex: 1, iterations: { 1: 2 },
      phases: [{ index: 0, title: "Sweep", detail: "" }, { index: 1, title: "Verify", detail: "" }, { index: 2, title: "Synthesize", detail: "" }] }],
    nodes: [
      node({ id: "a1", p: 0, tokens: 100, tools: 2, d: 1000, s: 0 }),
      node({ id: "a2", p: 1, tokens: 200, tools: 3, d: 2000, s: 500, status: "running" }),
      node({ id: "a3", p: 1, tokens: 50, tools: 1, d: 800, s: 600, status: "failed" }),
      node({ id: "a4", p: null }), // unphased → bucket "unknown"
    ],
  };
}

test("groupByPhase buckets agents by phaseIndex (unphased → -1)", () => {
  const cols = groupByPhase(g(), "r1");
  expect(cols.get(0)!.map((n) => n.id)).toEqual(["a1"]);
  expect(cols.get(1)!.map((n) => n.id).sort()).toEqual(["a2", "a3"]);
  expect(cols.get(-1)!.map((n) => n.id)).toEqual(["a4"]);
});

test("phaseRollups sums tokens/tools/duration + counts per phase", () => {
  const r = phaseRollups(g(), "r1");
  expect(r.get(1)).toEqual({ tokens: 250, toolUses: 4, durationMs: 2000, running: 1, failed: 1, done: 0, total: 2 });
});

test("peakParallelism = max overlapping [startedAt, startedAt+durationMs) intervals", () => {
  // a2 [500,2500) and a3 [600,1400) overlap → 2
  expect(peakParallelism(groupByPhase(g(), "r1").get(1)!)).toBe(2);
});

// A live (running, null-duration) agent must count its in-flight interval up to
// `now`, otherwise its zero-length interval makes peak/span undercount.
function node(o: any) {
  return {
    id: o.id,
    kind: "agent",
    parentId: "r1",
    runId: "r1",
    title: o.id,
    status: o.status ?? "completed",
    agentType: null,
    model: null,
    tokens: o.tokens ?? 0,
    toolUses: 0,
    startedAt: o.s ?? null,
    durationMs: o.d ?? null,
    lastActivityMs: null,
    phaseIndex: o.p ?? 0,
    summary: null,
  };
}

test("peakParallelism extends a running null-duration agent to `now`", () => {
  const agents = [
    node({ id: "run", status: "running", s: 0, d: null }), // [0, now)
    node({ id: "done", status: "completed", s: 100, d: 50 }), // [100, 150)
  ] as any;
  // Without the now-extension the running agent is [0,0) → peak 1.
  expect(peakParallelism(agents, 1000)).toBe(2);
});

test("phaseRollups span includes a running agent's in-flight time to `now`", () => {
  const graph: AgentGraph = {
    sessionId: "s",
    updatedAt: 0,
    runs: [
      {
        runId: "r1",
        status: "running",
        currentPhaseIndex: 0,
        iterations: {},
        phases: [{ index: 0, title: "P", detail: "" }],
      },
    ],
    nodes: [
      node({ id: "done", status: "completed", s: 0, d: 100 }), // ends 100
      node({ id: "run", status: "running", s: 200, d: null }), // extends to now
    ] as any,
  };
  // minStart 0, maxEnd now(5000) → span 5000. Without the fix maxEnd would be 200.
  expect(phaseRollups(graph, "r1", 5000).get(0)!.durationMs).toBe(5000);
});
