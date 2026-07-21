// Compose the file readers into one AgentGraph. buildAgentGraph is pure (no I/O)
// so it unit-tests against in-memory reader outputs; readAgentGraph does the reads.
import type {
  AgentGraph,
  AgentGraphNode,
  AgentGraphRun,
  NodeStatus,
  WorkflowPhase,
} from "../shared/agent-graph-types.js";
import type { BashTask, SubagentSummary, TaskNotification } from "../shared/background-task-types.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { listSubagents } from "./subagent-reader.js";
import { discoverTasksDir, listBashTasks } from "./task-registry.js";
import type { JournalState, WorkflowSnapshot } from "./workflow-reader.js";
import { readWorkflowJournal, readWorkflowPlan, readWorkflowSnapshot } from "./workflow-reader.js";

export interface RunInput {
  runId: string;
  plan: WorkflowPhase[] | null; // scripts .js
  journal: JournalState; // live
  snapshot: WorkflowSnapshot | null; // post-hoc wf.json
}
export interface GraphInput {
  sessionId: string;
  subagents: SubagentSummary[];
  bashTasks: BashTask[];
  notifications: Map<string, TaskNotification>;
  runs: RunInput[];
  liveSessionIds: Set<string>;
}

// Monotonic current-phase pointer (spec §3): advance only when every started
// agent has finished, then a new burst begins. Bounded by phaseCount-1.
export function computeCurrentPhase(j: JournalState, phaseCount: number): number {
  if (phaseCount <= 0) return 0;
  const allResolved = j.started.size > 0 && [...j.started].every((id) => j.finished.has(id));
  // crude but deterministic: pointer = min(finished-batches, phaseCount-1).
  // A batch boundary is "all prior started resolved"; we approximate the count
  // of completed phases as (allResolved ? finishedCount-based step : current).
  const step = allResolved ? 1 : 0;
  const done = Math.min(j.finished.size === 0 ? 0 : step, phaseCount - 1);
  return done;
}

function subStatus(s: SubagentSummary, live: boolean, notif?: TaskNotification): NodeStatus {
  if (notif?.status) return notif.status as NodeStatus;
  if (s.endsWithText) return "completed";
  return live ? "running" : "interrupted";
}

// Attention-first ordering for a LIVE monitoring view: anomalies you must act on
// sort to the very top, then ACTIVE work (running/queued — the things worth
// watching), then healthy completed work (which collapses), then unknown. A
// running agent must rank ABOVE a completed sibling — the live view exists to
// surface what's happening now, not what already finished.
const RANK: Record<NodeStatus, number> = {
  failed: 0,
  killed: 1,
  interrupted: 2,
  stale: 3,
  running: 4,
  queued: 5,
  completed: 6,
  unknown: 7,
};

export function buildAgentGraph(input: GraphInput): AgentGraph {
  const live = input.liveSessionIds.has(input.sessionId);
  const nodes: AgentGraphNode[] = [];
  nodes.push({
    id: input.sessionId,
    kind: "session",
    parentId: null,
    runId: null,
    title: "session",
    status: live ? "running" : "completed",
    agentType: null,
    model: null,
    tokens: null,
    toolUses: null,
    startedAt: null,
    durationMs: null,
    lastActivityMs: null,
    phaseIndex: null,
    summary: null,
  });
  for (const s of input.subagents) {
    const notif = input.notifications.get(s.agentId);
    nodes.push({
      id: s.agentId,
      kind: "agent",
      parentId: s.parentAgentId ?? (s.runId ?? input.sessionId),
      runId: s.runId,
      title: s.taskPrompt ?? s.agentId,
      status: subStatus(s, live, notif),
      agentType: s.agentType,
      model: s.model,
      tokens: notif?.usage?.tokens ?? null,
      toolUses: s.toolUseCount,
      startedAt: s.startedAt,
      durationMs: notif?.usage?.durationMs ?? null,
      lastActivityMs: s.mtimeMs,
      phaseIndex: null,
      summary: s.finalReport,
    });
  }
  for (const b of input.bashTasks) {
    const notif = input.notifications.get(b.taskId);
    nodes.push({
      id: b.taskId,
      kind: "bash",
      parentId: input.sessionId,
      runId: null,
      title: b.taskId,
      status: (notif?.status as NodeStatus) ?? (live ? "running" : "unknown"),
      agentType: null,
      model: null,
      tokens: null,
      toolUses: null,
      startedAt: null,
      durationMs: null,
      lastActivityMs: b.mtimeMs,
      phaseIndex: null,
      summary: null,
    });
  }
  const runs: AgentGraphRun[] = input.runs.map((r) => {
    const phases = r.snapshot?.phases?.length ? r.snapshot.phases : (r.plan ?? []);
    // apply exact phaseIndex from the snapshot to agent nodes when present
    if (r.snapshot) {
      for (const a of r.snapshot.agents) {
        const n = nodes.find((x) => x.id === a.agentId);
        if (n) {
          n.phaseIndex = a.phaseIndex;
          if (a.model) n.model = a.model;
          if (a.tokens != null) n.tokens = a.tokens;
        }
      }
    }
    const status: NodeStatus = (r.snapshot?.status as NodeStatus) ?? (live ? "running" : "unknown");
    return {
      runId: r.runId,
      status,
      phases,
      currentPhaseIndex: r.snapshot ? null : computeCurrentPhase(r.journal, phases.length),
      iterations: {},
    };
  });
  // failure-first, then stable by startedAt (agents only; session stays first)
  const session = nodes[0];
  const rest = nodes
    .slice(1)
    .sort((a, b) => RANK[a.status] - RANK[b.status] || (a.startedAt ?? 0) - (b.startedAt ?? 0));
  return { sessionId: input.sessionId, nodes: [session, ...rest], runs, updatedAt: 0 };
}

// Cold-build: read a session's on-disk artifacts and compose the AgentGraph.
// Every reader degrades gracefully on missing/partial files. Parent-jsonl
// <task-notification> parsing is deferred to P1b (statuses derive from
// subagent + live signals here), so `notifications` is intentionally empty.
export async function readAgentGraph(
  sessionId: string,
  projectKey: string,
  opts: { projectsRoot?: string; liveSessionIds: Set<string> },
): Promise<AgentGraph> {
  const root = opts.projectsRoot ?? join(homedir(), ".claude/projects");
  const subagents = await listSubagents(sessionId, projectKey, { projectsRoot: root });
  // Discover run ids from the subagents that live under subagents/workflows/<runId>/.
  const runIds = [...new Set(subagents.map((s) => s.runId).filter((x): x is string => !!x))];
  const runs: RunInput[] = runIds.map((runId) => ({
    runId,
    plan: readWorkflowPlan(sessionId, projectKey, runId, { projectsRoot: root }),
    journal: readWorkflowJournal(sessionId, projectKey, runId, { projectsRoot: root }),
    snapshot: readWorkflowSnapshot(sessionId, projectKey, runId, { projectsRoot: root }),
  }));
  // bash tasks (best-effort; empty when the /tmp registry is gone)
  let bashTasks: BashTask[] = [];
  try {
    const dir = discoverTasksDir(sessionId, projectKey, { projectsRoot: root });
    if (dir) bashTasks = listBashTasks(dir);
  } catch {
    /* no registry */
  }
  return buildAgentGraph({
    sessionId,
    subagents,
    bashTasks,
    notifications: new Map(),
    runs,
    liveSessionIds: opts.liveSessionIds,
  });
}
