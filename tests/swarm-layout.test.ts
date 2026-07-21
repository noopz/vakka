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
