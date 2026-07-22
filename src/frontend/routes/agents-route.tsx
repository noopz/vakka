// /agents/:sdkId — the dedicated Agents/Swarm view for a session.
//
// Resolves the session's projectPath from the same sources CliRoute uses (the
// live-view feed, the DB session list, and the per-project session buckets),
// falling back to fetching the project listings across every known cwd when
// the id isn't cached yet — an agent-graph read needs both the sdkId and the
// on-disk projectPath. `useAgentGraph` then seeds via GET + live-tails over WS.
//
// This ships the failure-first tree + the two-pane shell; the inspector pane
// (transcript + staleness + session-root-only controls) lives in AgentInspector.
import { useEffect, useRef } from "preact/hooks";
import { useSignal } from "@preact/signals";
import type { AgentGraph } from "../../shared/agent-graph-types.js";
import { useAgentGraph } from "../hooks/use-agent-graph.js";
import { AgentTree } from "../components/agent-tree.js";
import { AgentInspector } from "../components/agent-inspector.js";
import { SwarmView } from "../components/swarm-view.js";
import {
  currentSessionId,
  sessions,
  projects,
  projectSessions,
  liveView,
} from "../signals/index.js";
import { fetchProjectSessions } from "../services/api.js";
import { samePath } from "../../shared/paths.js";

// Resolve projectPath from already-loaded signals. Reading `.value` here
// subscribes the caller so a later live-view poll / session hydration
// re-resolves without an extra effect. Returns null when nothing knows the id
// yet (the async fallback then fetches).
function resolveProjectPathSync(sdkId: string): string | null {
  const live = liveView.value.find((r) => r.sdk_session_id === sdkId);
  if (live?.project_path) return live.project_path;
  const sess = sessions.value.find((s) => s.sdk_session_id === sdkId);
  if (sess?.project_path) return sess.project_path;
  for (const [bucketKey, list] of projectSessions.value.entries()) {
    if (list.some((r) => r.sdk_session_id === sdkId)) return bucketKey;
  }
  return null;
}

// The run to default the swarm view to: the most recent one. We approximate
// recency by the latest node start time within each run, tie-broken toward
// later array positions (the backend appends newly discovered runs). Falls back
// to the last element when no node carries a startedAt.
function mostRecentRunId(g: AgentGraph): string | null {
  if (g.runs.length === 0) return null;
  let bestId = g.runs[g.runs.length - 1].runId;
  let bestKey = Number.NEGATIVE_INFINITY;
  for (const r of g.runs) {
    let maxStart = Number.NEGATIVE_INFINITY;
    for (const n of g.nodes) {
      if (n.runId === r.runId && n.startedAt != null && n.startedAt > maxStart)
        maxStart = n.startedAt;
    }
    // >= so a later run wins ties (most recently appended/discovered).
    if (maxStart >= bestKey) {
      bestKey = maxStart;
      bestId = r.runId;
    }
  }
  return bestId;
}

export function AgentsRoute({ sdkId }: { sdkId: string }) {
  if (currentSessionId.value !== sdkId) {
    currentSessionId.value = sdkId;
  }

  // Track only the selected node's id — never a frozen node object. The live
  // node is re-derived from the current graph each render, so its status,
  // lastActivityMs, and metrics stay honest as the graph updates (a frozen
  // snapshot would make the inspector's staleness clock lie).
  const selectedId = useSignal<string | null>(null);
  // View mode for the two-pane shell. Seeded null and set once when the graph
  // first loads (see the effect keyed on sessionId below): "swarm" when the run
  // exists, else "tree". After that the user's manual toggle wins — the effect
  // only reseeds when the session itself changes.
  const mode = useSignal<"swarm" | "tree" | null>(null);
  // Which run the swarm view shows. Null → follow the most-recent default.
  // A manual pick sticks until the session changes or the run disappears.
  const pickedRunId = useSignal<string | null>(null);
  // Async-fetched projectPath, used only when the sync sources don't know the
  // id. Mirrors CliRoute's cwd-sweep resolution.
  const fetched = useSignal<string | null>(null);

  const syncPath = resolveProjectPathSync(sdkId);
  const projectPath = syncPath ?? fetched.value;

  useEffect(() => {
    fetched.value = null;
    if (syncPath) return; // a sync source resolved it — no sweep needed.

    let cancelled = false;
    const resolve = async () => {
      const cwds: string[] = [];
      const addCwd = (c: string | null | undefined) => {
        if (c && !cwds.some((x) => samePath(x, c))) cwds.push(c);
      };
      const liveRow = liveView.peek().find((r) => r.sdk_session_id === sdkId);
      if (liveRow) {
        addCwd(liveRow.project_path);
        addCwd(liveRow.cwd);
      }
      for (const p of projects.peek()) addCwd(p.path);

      for (const cwd of cwds) {
        try {
          const list = await fetchProjectSessions(cwd);
          if (cancelled) return;
          const next = new Map(projectSessions.value);
          next.set(cwd, list);
          projectSessions.value = next;
          if (list.some((r) => r.sdk_session_id === sdkId)) {
            fetched.value = cwd;
            return;
          }
        } catch {
          /* try next cwd */
        }
      }
    };
    resolve();
    return () => {
      cancelled = true;
    };
  }, [sdkId, syncPath]);

  const graph = useAgentGraph(sdkId, projectPath);

  // Seed the default mode exactly once per session, the first time a graph with
  // a sessionId resolves. `useAgentGraph` transiently nulls the graph when
  // projectPath identity flips, then re-resolves the SAME sessionId — without a
  // guard that would reseed and clobber a manual Tree/Swarm choice. Track the
  // session we've already seeded for and only reseed on a genuinely new one.
  const seededFor = useRef<string | null>(null);
  useEffect(() => {
    const g = graph.value;
    if (!g?.sessionId) return;
    if (g.sessionId === seededFor.current) return;
    mode.value = g.runs.length > 0 ? "swarm" : "tree";
    seededFor.current = g.sessionId;
  }, [graph.value?.sessionId]);

  // Clear the selection when the session changes so navigating /agents/A →
  // /agents/B doesn't leave A's node id resolving against B's graph.
  useEffect(() => {
    selectedId.value = null;
    pickedRunId.value = null;
  }, [sdkId]);

  useEffect(
    () => () => {
      currentSessionId.value = null;
    },
    [],
  );

  const g = graph.value;
  // The LIVE node for the current selection — re-derived every render so the
  // inspector always sees fresh status/metrics. If the id vanished from the
  // graph (run replaced, node dropped) this is null → inspector closes.
  const selectedNode = g?.nodes.find((n) => n.id === selectedId.value) ?? null;
  const projectName = projectPath?.split("/").pop() ?? projectPath;
  // The chosen run: an in-range manual pick, else the most-recent default.
  const defaultRunId = g ? mostRecentRunId(g) : null;
  const chosenRunId =
    pickedRunId.value && g?.runs.some((r) => r.runId === pickedRunId.value)
      ? pickedRunId.value
      : defaultRunId;
  const run = g?.runs.find((r) => r.runId === chosenRunId) ?? null;
  const runStatus = run?.status ?? (g ? "session" : null);
  const runCount = g?.runs.length ?? 0;
  const chosenRunIndex = g?.runs.findIndex((r) => r.runId === chosenRunId) ?? -1;
  const running = g?.nodes.filter((n) => n.status === "running").length ?? 0;
  // Match the chip/rollup definition of "failed" (failed + killed +
  // interrupted) so the header count stays consistent with them.
  const failed =
    g?.nodes.filter(
      (n) =>
        n.status === "failed" ||
        n.status === "killed" ||
        n.status === "interrupted",
    ).length ?? 0;
  const total = g?.nodes.length ?? 0;
  const hasRun = (g?.runs.length ?? 0) > 0;
  // Effective mode: the seeded/toggled value, or (pre-seed / no-run) the same
  // default the effect will settle on, so the first paint matches.
  const effMode = mode.value ?? (hasRun ? "swarm" : "tree");

  return (
    <div class="agents-route">
      <header class="agents-header">
        <div class="agents-ctx">
          <span class="agents-title">agents</span>
          {projectName && <span class="agents-project">{projectName}</span>}
          <span class="agents-sdk">{sdkId.slice(0, 8)}</span>
        </div>
        {g && (
          <div class="agents-header-right">
            {hasRun && (
              <div class="agents-toggle">
                <button
                  type="button"
                  class={`agents-toggle-btn${effMode === "tree" ? " active" : ""}`}
                  aria-pressed={effMode === "tree"}
                  onClick={() => {
                    mode.value = "tree";
                  }}
                >
                  Tree
                </button>
                <button
                  type="button"
                  class={`agents-toggle-btn${effMode === "swarm" ? " active" : ""}`}
                  aria-pressed={effMode === "swarm"}
                  onClick={() => {
                    mode.value = "swarm";
                  }}
                >
                  Swarm
                </button>
              </div>
            )}
            {runCount > 1 && (
              <label class="agents-run-picker">
                <span class="agents-run-picker-lbl">
                  run {chosenRunIndex + 1} of {runCount}
                </span>
                <select
                  value={chosenRunId ?? ""}
                  onChange={(e) => {
                    pickedRunId.value = (e.target as HTMLSelectElement).value;
                  }}
                >
                  {g.runs.map((r, i) => (
                    <option key={r.runId} value={r.runId}>
                      run {i + 1} · {r.runId.slice(0, 8)} · {r.status}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div class="agents-summary">
              {runStatus && (
                <span class={`agents-runstate ${run?.status ?? "session"}`}>
                  {runStatus}
                </span>
              )}
              <span class="agents-count">{total} nodes</span>
              {running > 0 && (
                <span class="agents-count running">{running} running</span>
              )}
              {failed > 0 && (
                <span class="agents-count failed">{failed} failed</span>
              )}
            </div>
          </div>
        )}
      </header>

      <div class="agents-body">
        <section class="agents-main">
          {g ? (
            effMode === "swarm" && hasRun ? (
              <SwarmView
                graph={g}
                runId={chosenRunId ?? g.runs[0].runId}
                selectedId={selectedId.value}
                onSelect={(n) => {
                  selectedId.value = n.id;
                }}
              />
            ) : g.nodes.length > 0 ? (
              <AgentTree
                graph={g}
                selectedId={selectedId.value}
                onSelect={(n) => {
                  selectedId.value = n.id;
                }}
              />
            ) : (
              <div class="agents-empty">No agent activity for this session.</div>
            )
          ) : (
            <div class="agents-empty">
              {projectPath
                ? "Loading agent graph…"
                : "Resolving session…"}
            </div>
          )}
        </section>

        <aside class="agents-inspector">
          {selectedNode && projectPath ? (
            <AgentInspector
              node={selectedNode}
              sdkId={sdkId}
              projectPath={projectPath}
            />
          ) : (
            <div class="agents-inspector-empty">
              Select an agent to inspect.
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
