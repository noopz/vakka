// Wire + internal types for the background-task tree (Task subagents +
// background bash). See internal design notes
export type BackgroundTaskStatus = "running" | "completed" | "failed" | "killed";

/** Parsed <task-notification> block from the parent jsonl (authoritative status). */
export interface TaskNotification {
  taskId: string;
  toolUseId: string | null;
  status: BackgroundTaskStatus;
  summary: string | null;
  result: string | null;
  usage: { tokens: number; toolUses: number; durationMs: number } | null;
}

/** Lightweight summary of one subagents/agent-*.jsonl, no full decode. */
export interface SubagentSummary {
  agentId: string;
  taskPrompt: string | null;
  finalReport: string | null;
  toolUseCount: number;
  mtimeMs: number;
  endsWithText: boolean;
  // agent-graph extension (P1a):
  agentType: string | null;
  parentAgentId: string | null;
  toolUseId: string | null;
  startedAt: number | null; // first record ts (epoch ms)
  model: string | null; // last assistant record's message.model
  runId: string | null; // set when the file lives under subagents/workflows/<runId>/
}

/** A background-bash task (b* id) — regular .output file holding stdout. */
export interface BashTask {
  taskId: string;
  mtimeMs: number;
  byteSize: number;
}

/** A user message currently waiting in CC's input queue (typed while the agent
    was busy, not yet delivered as a turn). Reconstructed from queue-operation
    records. */
export interface QueuedMessage {
  content: string;
  enqueuedAt: string;
}

/** Merged, render-ready task row. */
export interface BackgroundTask {
  kind: "subagent" | "bash";
  taskId: string;
  toolUseId: string | null;
  agentId: string | null;
  title: string;
  status: BackgroundTaskStatus;
  summary: string | null;
  resultPreview: string | null;
  usage: { tokens: number; toolUses: number; durationMs: number } | null;
  mtimeMs: number;
}
