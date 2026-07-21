// Pure data helpers for the swarm/phase view. See
// internal design notes Task 1.
import type { AgentGraph, AgentGraphNode } from "../../shared/agent-graph-types.js";

function runAgents(graph: AgentGraph, runId: string): AgentGraphNode[] {
  return graph.nodes.filter((n) => n.kind === "agent" && n.runId === runId);
}

// phaseIndex → agents; unphased agents bucket under -1 ("pending / not yet placed").
export function groupByPhase(graph: AgentGraph, runId: string): Map<number, AgentGraphNode[]> {
  const m = new Map<number, AgentGraphNode[]>();
  for (const n of runAgents(graph, runId)) {
    const p = n.phaseIndex ?? -1;
    (m.get(p) ?? m.set(p, []).get(p)!).push(n);
  }
  return m;
}

export interface PhaseRollup {
  tokens: number;
  toolUses: number;
  durationMs: number;
  running: number;
  failed: number;
  done: number;
  total: number;
}

export function phaseRollups(graph: AgentGraph, runId: string): Map<number, PhaseRollup> {
  const out = new Map<number, PhaseRollup>();
  for (const [p, agents] of groupByPhase(graph, runId)) {
    const r: PhaseRollup = {
      tokens: 0,
      toolUses: 0,
      durationMs: 0,
      running: 0,
      failed: 0,
      done: 0,
      total: agents.length,
    };
    // durationMs is the phase wall-clock span (last end − first start), not a
    // naive sum of per-agent durations, so overlapping agents aren't double-counted.
    let minStart = Number.POSITIVE_INFINITY;
    let maxEnd = Number.NEGATIVE_INFINITY;
    for (const a of agents) {
      r.tokens += a.tokens ?? 0;
      r.toolUses += a.toolUses ?? 0;
      if (a.startedAt != null) {
        const end = a.startedAt + (a.durationMs ?? 0);
        if (a.startedAt < minStart) minStart = a.startedAt;
        if (end > maxEnd) maxEnd = end;
      }
      if (a.status === "running") r.running++;
      else if (a.status === "failed" || a.status === "killed" || a.status === "interrupted") r.failed++;
      else if (a.status === "completed") r.done++;
    }
    if (maxEnd > minStart) r.durationMs = maxEnd - minStart;
    out.set(p, r);
  }
  return out;
}

// Max number of agents whose [startedAt, startedAt+durationMs) intervals overlap.
export function peakParallelism(agents: AgentGraphNode[]): number {
  const events: Array<[number, number]> = []; // [time, +1|-1]
  for (const a of agents) {
    if (a.startedAt == null) continue;
    events.push([a.startedAt, 1]);
    events.push([a.startedAt + (a.durationMs ?? 0), -1]);
  }
  events.sort((x, y) => x[0] - y[0] || x[1] - y[1]); // ends (-1) before starts (+1) at a tie
  let cur = 0;
  let peak = 0;
  for (const [, delta] of events) {
    cur += delta;
    if (cur > peak) peak = cur;
  }
  return peak;
}
