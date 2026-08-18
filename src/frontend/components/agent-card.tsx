// One agent as a compact card, used in the swarm view's phase columns. Mirrors
// the /tmp mock's `.acard`: status dot + title (+ round badge), an agentType ·
// model meta line, a turn-in-flight / summary line, and a `tokens · tools ·
// elapsed` footer with an elapsed bar. Click → onSelect(node). The palette is
// keyed off the shared statusClass so cards match the tree's dots exactly.
import type { AgentGraphNode } from "../../shared/agent-graph-types.js";
import { formatElapsed, formatTokens, statusClass } from "./agent-status.js";
import { Clickable } from "./clickable.js";

export function AgentCard({
  node,
  onSelect,
  selectedId = null,
}: {
  node: AgentGraphNode;
  onSelect: (n: AgentGraphNode) => void;
  selectedId?: string | null;
}) {
  const cls = statusClass(node.status);
  const running = node.status === "running";
  // Running cards surface the latest summary (the turn in flight); a finished
  // card shows its summary only if it has one — otherwise the footer carries it.
  const line = node.summary ?? (running ? "running…" : null);
  const lineCls =
    cls === "failed" ? " err" : cls === "stale" || cls === "interrupted"
      ? " warn"
      : "";
  const cardClass = `agent-card ${cls}${
    node.id === selectedId ? " selected" : ""
  }`;
  // "—" already reads as "unknown"; don't tack " tok" onto it.
  const tokens = formatTokens(node.tokens);
  const tokenText = tokens === "—" ? tokens : `${tokens} tok`;
  return (
    <Clickable
      as="button"
      class={cardClass}
      onClick={() => onSelect(node)}
      title={`${node.title} · ${node.status}`}
      aria-label={`agent ${node.title} — ${node.status}`}
    >
      <span class="agent-card-top">
        <span class={`agent-dot ${cls}`} />
        <span class="agent-card-title">{node.title}</span>
      </span>
      <span class="agent-card-meta">
        <span>{node.agentType ?? "Task"}</span>
        <span class="agent-card-model">{node.model ?? "—"}</span>
      </span>
      {line && (
        <span class={`agent-card-line${lineCls}`}>
          {running && <span class="agent-card-caret">▸ </span>}
          {line}
        </span>
      )}
      <span class="agent-card-foot">
        <span>{tokenText}</span>
        <span class="dim">{node.toolUses ?? "—"} tools</span>
        <span>{formatElapsed(node.durationMs)}</span>
      </span>
    </Clickable>
  );
}
