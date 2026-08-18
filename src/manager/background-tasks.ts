// Merge subagent summaries + background-bash tasks + authoritative
// <task-notification> status into a single render-ready BackgroundTask[].
//
// Status precedence: a flushed notification wins (completed/failed/killed);
// otherwise the task is still "running". The notification is matched by id
// (agentId for subagents, taskId for bash).
import type {
  BackgroundTask,
  BashTask,
  SubagentSummary,
  TaskNotification,
} from "../shared/background-task-types.js";

const PREVIEW_MAX = 280;

export function mergeBackgroundTasks(
  subagents: SubagentSummary[],
  bashTasks: BashTask[],
  notifications: Map<string, TaskNotification>,
): BackgroundTask[] {
  const out: BackgroundTask[] = [];

  for (const s of subagents) {
    const n = notifications.get(s.agentId);
    // Status precedence: a flushed <task-notification> is authoritative. But
    // notifications flush to the parent jsonl only per-turn, so during a long
    // turn most finished subagents have none yet — defaulting those to
    // "running" badly over-reports activity. The subagent's OWN file is written
    // incrementally, and a subagent that ended with a pure-text final report
    // (endsWithText, no trailing tool call) has finished. Use that as the
    // documented secondary signal; only treat as running when still mid-tool.
    const status = n?.status ?? (s.endsWithText ? "completed" : "running");
    out.push({
      kind: "subagent",
      taskId: s.agentId,
      toolUseId: n?.toolUseId ?? null,
      agentId: s.agentId,
      title: s.taskPrompt ?? n?.summary ?? "subagent",
      status,
      summary: n?.summary ?? null,
      resultPreview: (n?.result ?? s.finalReport ?? null)?.slice(0, PREVIEW_MAX) ?? null,
      usage: n?.usage ?? null,
      mtimeMs: s.mtimeMs,
    });
  }

  for (const b of bashTasks) {
    const n = notifications.get(b.taskId);
    out.push({
      kind: "bash",
      taskId: b.taskId,
      toolUseId: n?.toolUseId ?? null,
      agentId: null,
      title: n?.summary ?? `background bash ${b.taskId}`,
      status: n?.status ?? "running",
      summary: n?.summary ?? null,
      resultPreview: n?.result?.slice(0, PREVIEW_MAX) ?? null,
      usage: n?.usage ?? null,
      mtimeMs: b.mtimeMs,
    });
  }

  out.sort((a, b) => a.mtimeMs - b.mtimeMs);
  return out;
}

const MESSAGE_TYPES = new Set(["user", "assistant"]);

/**
 * A turn is "in flight" when the session is live AND the newest record is a
 * non-message housekeeping record (queue-operation / file-history-snapshot /
 * permission-mode) newer than the last real message — i.e. CC has buffered the
 * current turn and not yet flushed its assistant/tool records.
 */
export function detectTurnInFlight(records: any[], isLive: boolean): boolean {
  if (!isLive || records.length === 0) return false;
  let lastMessageTs = "";
  let lastAnyTs = "";
  let lastIsHousekeeping = false;
  for (const r of records) {
    const ts = typeof r?.timestamp === "string" ? r.timestamp : "";
    if (ts && ts >= lastAnyTs) {
      lastAnyTs = ts;
      lastIsHousekeeping = !MESSAGE_TYPES.has(r?.type) || r?.isMeta === true;
    }
    if (MESSAGE_TYPES.has(r?.type) && r?.isMeta !== true && ts && ts > lastMessageTs) {
      lastMessageTs = ts;
    }
  }
  return lastIsHousekeeping && lastAnyTs > lastMessageTs;
}
