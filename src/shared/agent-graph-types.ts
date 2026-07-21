// Wire types for the Agents/Swarm view. See
// internal design notes §4.
export type NodeKind = "session" | "workflow" | "phase" | "agent" | "bash";
export type NodeStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "killed"
  | "interrupted"
  | "stale"
  | "unknown";

export interface AgentGraphNode {
  id: string; // agentId | taskId | runId | sessionId
  kind: NodeKind;
  parentId: string | null; // spawn/parent edge — the ONLY edge kind
  runId: string | null; // set for workflow/phase/agent-under-a-run
  title: string;
  status: NodeStatus;
  agentType: string | null;
  model: string | null;
  tokens: number | null;
  toolUses: number | null;
  startedAt: number | null; // epoch ms
  durationMs: number | null;
  lastActivityMs: number | null; // mtime — drives the staleness line
  phaseIndex: number | null; // EXACT only post-hoc; null live
  summary: string | null;
}

export interface WorkflowPhase {
  index: number;
  title: string;
  detail: string;
}

export interface AgentGraphRun {
  runId: string;
  status: NodeStatus;
  phases: WorkflowPhase[];
  currentPhaseIndex: number | null; // live monotonic pointer
  iterations: Record<number, number>; // phaseIndex -> re-entry count
}

export interface AgentGraph {
  sessionId: string;
  nodes: AgentGraphNode[];
  runs: AgentGraphRun[];
  updatedAt: number;
}
