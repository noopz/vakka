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
import { type AgentGraphSummary, summarizeGraph } from "../shared/agent-graph-summary.js";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonlRecordsCached } from "./jsonl-cache.js";
import { listSubagents } from "./subagent-reader.js";
import { discoverTasksDir, listBashTasks, parseTaskNotifications } from "./task-registry.js";
import type { JournalEvent, JournalState, WorkflowSnapshot } from "./workflow-reader.js";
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

// Monotonic current-phase pointer (spec §3). Replays the ORDERED journal events:
// the pointer starts at 0 and advances by one only when a NEW `started` burst
// begins after every prior started agent has resolved (a full drain). It never
// moves backward and is capped at phaseCount-1. Returns null when there's no
// plan (phaseCount 0) — honest "unknown" rather than a fake 0.
export function computeCurrentPhase(events: JournalEvent[], phaseCount: number): number | null {
  return computePhaseState(events, phaseCount).currentPhaseIndex;
}

// Re-entry ("round-N") detection over the same ordered replay as the monotonic
// pointer (spec §3/§5). Each drained burst enters a phase: the first burst is
// phase 0, and every subsequent drained-then-started burst advances the pointer
// by one (capped at phaseCount-1). When a workflow loops back and re-runs a
// phase, more drained bursts occur than there are phases, so the pointer sits at
// the cap and that phase gets *entered* again. `iterations` records every phase
// entered more than once, value = the total number of times it was entered
// (2 = "round 2"). Only re-entered phases appear — a linear run yields `{}`.
export interface PhaseState {
  currentPhaseIndex: number | null;
  iterations: Record<number, number>;
}

export function computePhaseState(events: JournalEvent[], phaseCount: number): PhaseState {
  if (phaseCount <= 0) return { currentPhaseIndex: null, iterations: {} };
  let ptr = 0;
  let pending = 0;
  let sawStarted = false;
  let drained = false; // a prior burst has fully resolved → next started advances
  const entries: Record<number, number> = {}; // phaseIndex → times entered
  const enter = (idx: number): void => {
    entries[idx] = (entries[idx] ?? 0) + 1;
  };
  for (const e of events) {
    if (e.type === "started") {
      if (pending === 0 && sawStarted && drained) {
        ptr = Math.min(ptr + 1, phaseCount - 1);
        drained = false;
        enter(ptr); // advanced (or re-entered the capped phase)
      } else if (!sawStarted) {
        enter(ptr); // the very first burst enters phase 0
      }
      pending++;
      sawStarted = true;
    } else {
      // result
      if (pending > 0) pending--;
      if (pending === 0 && sawStarted) drained = true;
    }
  }
  const iterations: Record<number, number> = {};
  for (const [idx, count] of Object.entries(entries)) {
    if (count > 1) iterations[Number(idx)] = count;
  }
  return { currentPhaseIndex: ptr, iterations };
}

function subStatus(s: SubagentSummary, live: boolean, notif?: TaskNotification): NodeStatus {
  if (notif?.status) return notif.status as NodeStatus;
  if (s.endsWithText) return "completed";
  return live ? "running" : "interrupted";
}

// Row summaries are for the tree/inspector preview only — the full transcript is
// fetched lazily. Cap so a big graph doesn't ship hundreds of KB of report text.
const SUMMARY_MAX = 500;
const cap = (s: string | null): string | null => (s == null ? null : s.slice(0, SUMMARY_MAX));

// Map a wf.json workflow_agent.state (authoritative post-hoc) onto a NodeStatus.
// Returns null for an unrecognized/absent state so the caller keeps its value.
function workflowStateStatus(state: string | null): NodeStatus | null {
  switch (state) {
    case "done":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "killed":
    case "stopped":
      return "killed";
    case "running":
    case "start":
      return "running";
    default:
      return null;
  }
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
      summary: cap(s.finalReport),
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
      // No on-disk terminal signal for bash in P1a (notifications empty), so a
      // live session must NOT default to "running" (a finished bash would show
      // running forever) — "unknown" is the honest open-enum value.
      status: (notif?.status as NodeStatus) ?? "unknown",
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
  // Historical background-bash synthesis: a session whose /tmp registry is gone
  // has no bashTasks, but the parent jsonl's <task-notification> blocks still
  // name its b* tasks. Synthesize a bash node (status from the notification) for
  // every b* notification not already emitted so background bash stays visible
  // for historical sessions.
  const existingIds = new Set(nodes.map((n) => n.id));
  for (const [taskId, notif] of input.notifications) {
    if (!taskId.startsWith("b") || existingIds.has(taskId)) continue;
    existingIds.add(taskId);
    nodes.push({
      id: taskId,
      kind: "bash",
      parentId: input.sessionId,
      runId: null,
      title: taskId,
      status: notif.status as NodeStatus,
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
  }
  // Index nodes by id ONCE — the snapshot loop below applied per-agent data with
  // nodes.find() per agent (O(n·m) on a big graph). All lookups target the
  // session/agent/bash nodes added above; workflow group nodes are pushed during
  // the loop but never looked up, so a single up-front map is correct.
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const runs: AgentGraphRun[] = input.runs.map((r) => {
    const phases = r.snapshot?.phases?.length ? r.snapshot.phases : (r.plan ?? []);
    // Apply exact per-agent data from the snapshot (post-hoc, authoritative).
    if (r.snapshot) {
      for (const a of r.snapshot.agents) {
        const n = nodeById.get(a.agentId);
        if (n) {
          n.phaseIndex = a.phaseIndex;
          if (a.model) n.model = a.model;
          if (a.tokens != null) n.tokens = a.tokens;
          if (a.durationMs != null) n.durationMs = a.durationMs;
          const st = workflowStateStatus(a.state);
          if (st) n.status = st; // wf.json state overrides the endsWithText heuristic
        }
      }
    }
    const status: NodeStatus = (r.snapshot?.status as NodeStatus) ?? (live ? "running" : "unknown");
    // Live pointer + re-entry iterations come from the ordered journal; a
    // post-hoc snapshot supersedes the live pointer (currentPhaseIndex null).
    const phaseState = r.snapshot ? null : computePhaseState(r.journal.events, phases.length);
    // Emit a workflow GROUP node so its agents' parentId (= runId) resolves to a
    // real node (spec §4/§5: runs render as group nodes; parentId is the only edge).
    nodes.push({
      id: r.runId,
      kind: "workflow",
      parentId: input.sessionId,
      runId: r.runId,
      title: r.runId,
      status,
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
    return {
      runId: r.runId,
      status,
      phases,
      currentPhaseIndex: phaseState ? phaseState.currentPhaseIndex : null,
      iterations: phaseState ? phaseState.iterations : {},
    };
  });
  // failure-first, then stable by startedAt (agents only; session stays first)
  const session = nodes[0];
  const rest = nodes
    .slice(1)
    .sort((a, b) => RANK[a.status] - RANK[b.status] || (a.startedAt ?? 0) - (b.startedAt ?? 0));
  return { sessionId: input.sessionId, nodes: [session, ...rest], runs, updatedAt: 0 };
}

// App-wide chip feed. The rollup lives in the shared `agent-graph-summary`
// module so the frontend's SwarmChip and this server-side builder share ONE
// implementation. Kept here as a thin re-exporting delegate for back-compat
// (existing callers/tests import buildAgentGraphSummary from the manager).
export type { AgentGraphSummary };

export function buildAgentGraphSummary(g: AgentGraph): AgentGraphSummary {
  return summarizeGraph(g);
}

// Cold-build: read a session's on-disk artifacts and compose the AgentGraph.
// Every reader degrades gracefully on missing/partial files. Parent-jsonl
// <task-notification> blocks carry authoritative task statuses (bash tasks
// have no on-disk terminal signal otherwise), so read + parse them here and
// feed them into buildAgentGraph.
// Union run ids from the two on-disk run stores a subagent listing can miss:
// workflows/<runId>.json (post-hoc snapshots) and subagents/workflows/<runId>/
// (live journal dirs). Best-effort — a missing dir just contributes nothing.
function discoverRunIds(root: string, projectKey: string, sessionId: string): string[] {
  const out = new Set<string>();
  try {
    for (const n of readdirSync(join(root, projectKey, sessionId, "workflows"))) {
      if (n.endsWith(".json")) out.add(n.slice(0, -".json".length));
    }
  } catch {
    /* no workflows dir */
  }
  try {
    const dirents = readdirSync(join(root, projectKey, sessionId, "subagents", "workflows"), {
      withFileTypes: true,
    });
    for (const d of dirents) if (d.isDirectory()) out.add(d.name);
  } catch {
    /* no subagents/workflows dir */
  }
  return [...out];
}

export async function readAgentGraph(
  sessionId: string,
  projectKey: string,
  opts: { projectsRoot?: string; liveSessionIds: Set<string> },
): Promise<AgentGraph> {
  const root = opts.projectsRoot ?? join(homedir(), ".claude/projects");
  const subagents = await listSubagents(sessionId, projectKey, { projectsRoot: root });
  // Discover run ids from THREE sources and union them: the subagents' runId (a
  // live run with agents on disk), the post-hoc workflows/<runId>.json snapshots
  // (a historical run whose agents' files are gone), and the live
  // subagents/workflows/<runId>/ journal dirs (a run that has started but not yet
  // written agent files). Deriving from subagents alone hides journal-only or
  // historical-snapshot-only runs entirely.
  const runIds = [
    ...new Set([
      ...subagents.map((s) => s.runId).filter((x): x is string => !!x),
      ...discoverRunIds(root, projectKey, sessionId),
    ]),
  ];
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
  // Parent-jsonl <task-notification> blocks are the authoritative status source
  // (esp. for bash tasks, which have no other on-disk terminal signal). Degrade
  // to an empty map on any read/parse error.
  let notifications = new Map<string, TaskNotification>();
  try {
    const parentPath = join(root, projectKey, `${sessionId}.jsonl`);
    const records = readJsonlRecordsCached(parentPath) ?? [];
    notifications = parseTaskNotifications(records);
  } catch {
    /* no notifications */
  }
  return buildAgentGraph({
    sessionId,
    subagents,
    bashTasks,
    notifications,
    runs,
    liveSessionIds: opts.liveSessionIds,
  });
}
