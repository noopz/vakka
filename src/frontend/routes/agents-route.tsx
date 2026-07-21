// /agents/:sdkId — the dedicated Agents/Swarm view for a session.
//
// Resolves the session's projectPath from the same sources CliRoute uses (the
// live-view feed, the DB session list, and the per-project session buckets),
// falling back to fetching the project listings across every known cwd when
// the id isn't cached yet — an agent-graph read needs both the sdkId and the
// on-disk projectPath. `useAgentGraph` then seeds via GET + live-tails over WS.
//
// This task ships the failure-first tree + the two-pane shell; the inspector
// pane is a Task-3 stub that only echoes the selected node.
import { useEffect } from "preact/hooks";
import { useSignal } from "@preact/signals";
import type { AgentGraphNode } from "../../shared/agent-graph-types.js";
import { useAgentGraph } from "../hooks/use-agent-graph.js";
import { AgentTree } from "../components/agent-tree.js";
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

export function AgentsRoute({ sdkId }: { sdkId: string }) {
  if (currentSessionId.value !== sdkId) {
    currentSessionId.value = sdkId;
  }

  const selected = useSignal<AgentGraphNode | null>(null);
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

  useEffect(
    () => () => {
      currentSessionId.value = null;
    },
    [],
  );

  const g = graph.value;
  const projectName = projectPath?.split("/").pop() ?? projectPath;
  const run = g?.runs[0] ?? null;
  const runStatus = run?.status ?? (g ? "session" : null);
  const running = g?.nodes.filter((n) => n.status === "running").length ?? 0;
  const failed =
    g?.nodes.filter((n) => n.status === "failed" || n.status === "killed")
      .length ?? 0;
  const total = g?.nodes.length ?? 0;

  return (
    <div class="agents-route">
      <header class="agents-header">
        <div class="agents-ctx">
          <span class="agents-title">agents</span>
          {projectName && <span class="agents-project">{projectName}</span>}
          <span class="agents-sdk">{sdkId.slice(0, 8)}</span>
        </div>
        {g && (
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
        )}
      </header>

      <div class="agents-body">
        <section class="agents-main">
          {g ? (
            g.nodes.length > 0 ? (
              <AgentTree
                graph={g}
                selectedId={selected.value?.id ?? null}
                onSelect={(n) => {
                  selected.value = n;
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

        {/* Inspector pane — Task 3 fills this in. For now it only echoes the
            selected node so the row → select wiring is verifiable. */}
        <aside class="agents-inspector">
          {selected.value ? (
            <div class="agents-inspector-stub">
              <div class="agents-inspector-title">{selected.value.title}</div>
              <div class="agents-inspector-meta">
                {selected.value.kind} · {selected.value.status}
              </div>
              <div class="agents-inspector-note">
                Inspector coming soon (Task 3).
              </div>
            </div>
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
