// Shared status → css-class map + metric formatters for the Agents/Swarm view.
// The tree (rows + elapsed bars) and the swarm (cards + timeline) both key their
// palette off the same 8-status record so the two surfaces stay in lockstep:
// failed/killed read red, interrupted/stale read amber-outline, queued/unknown
// read faint, running amber, completed green. Mirrors the /tmp mock's `.dot.*`.
import type { NodeStatus } from "../../shared/agent-graph-types.js";

const STATUS_CLASS: Record<NodeStatus, string> = {
  running: "running",
  completed: "done",
  failed: "failed",
  killed: "failed",
  interrupted: "interrupted",
  stale: "stale",
  queued: "queued",
  unknown: "queued",
};

export function statusClass(status: NodeStatus): string {
  return STATUS_CLASS[status] ?? "queued";
}

export function formatTokens(tokens: number | null): string {
  if (tokens == null) return "—";
  return `${(tokens / 1000).toFixed(1)}k`;
}

export function formatElapsed(durationMs: number | null): string {
  if (durationMs == null) return "—";
  const total = Math.max(0, Math.round(durationMs / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}
