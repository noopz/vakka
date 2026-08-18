// Live agent-graph for the Agents/Swarm view.
//
// Mirrors use-background-tasks' lifecycle (reset-on-change signal + cleanup),
// but the transport is WS-push instead of a poll: the backend watcher emits
// `{ type: "mqtt", sessionId, subtopic: "agent-graph", data: <AgentGraph> }`
// which the wsManager re-dispatches as a CustomEvent with the envelope on
// `e.detail` (see websocket-manager.ts dispatchEvent + chat-view.tsx onMessage).
// A one-shot GET seeds cold state before the first push arrives.
import { useEffect } from "preact/hooks";
import { useSignal } from "@preact/signals";
import { wsManager } from "../services/websocket-manager.js";
import { fetchAgentGraph } from "../services/api.js";
import type { AgentGraph } from "../../shared/agent-graph-types.js";

// Pure reducer: accept an incoming WS envelope only when it is the
// agent-graph subtopic for the subscribed session; otherwise null.
export function agentGraphFromMessage(msg: any, sdkId: string): AgentGraph | null {
  if (msg?.type !== "mqtt" || msg.subtopic !== "agent-graph") return null;
  if (msg.sessionId !== sdkId) return null;
  return (msg.data as AgentGraph) ?? null;
}

export function useAgentGraph(sdkId: string | null, projectPath: string | null) {
  const graph = useSignal<AgentGraph | null>(null);
  useEffect(() => {
    graph.value = null;
    if (!sdkId || !projectPath) return;
    let cancelled = false;

    // Cold state — seed from the GET while we wait for the first live push.
    fetchAgentGraph(sdkId, projectPath)
      .then((g) => {
        if (!cancelled) graph.value = g;
      })
      .catch(() => {});

    wsManager.subscribe(sdkId);
    const onMessage = (e: Event) => {
      // Envelope arrives on the CustomEvent detail (see chat-view.tsx onMessage).
      const g = agentGraphFromMessage((e as CustomEvent).detail, sdkId);
      if (g && !cancelled) graph.value = g;
    };
    wsManager.addEventListener("message", onMessage);

    return () => {
      cancelled = true;
      wsManager.removeEventListener("message", onMessage);
      wsManager.unsubscribe(sdkId);
    };
  }, [sdkId, projectPath]);
  return graph;
}
