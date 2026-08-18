// App-wide chip feed: a tiny rollup of a session's graph — does it have a
// workflow run, which phase it's on (1-based, out of total), how many agents
// are still running, how many ended badly, and the total tokens burned. Pure
// over the built graph so it's shared verbatim by the manager (server, cold
// build + summary endpoint) and the frontend (live graph → SwarmChip). One
// implementation, one source of truth.
import type { AgentGraph } from "./agent-graph-types.js";

export interface AgentGraphSummary {
  hasRun: boolean;
  phase: [number, number] | null;
  running: number;
  failed: number;
  tokens: number;
}

export function summarizeGraph(g: AgentGraph): AgentGraphSummary {
  const agents = g.nodes.filter((n) => n.kind === "agent" || n.kind === "bash");
  const running = agents.filter((n) => n.status === "running").length;
  const failed = agents.filter(
    (n) => n.status === "failed" || n.status === "killed" || n.status === "interrupted",
  ).length;
  const tokens = agents.reduce((a, n) => a + (n.tokens ?? 0), 0);
  const run = g.runs[0];
  const phase: [number, number] | null =
    run && run.currentPhaseIndex != null ? [run.currentPhaseIndex + 1, run.phases.length] : null;
  return { hasRun: g.runs.length > 0, phase, running, failed, tokens };
}
