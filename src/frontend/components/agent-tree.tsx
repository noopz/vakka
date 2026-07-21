// Indented, failure-first agent-graph tree (Agents view · scene 1).
//
// The server already emits nodes failure-first + stable (spawn order); this
// component only *nests* them by `parentId` and preserves that order within
// each parent. Rows are dense: status dot, kind pill, title (indented by
// depth), model, tokens, tools, elapsed, and an inline elapsed bar whose width
// is that node's duration relative to the slowest node.
import type {
  AgentGraph,
  AgentGraphNode,
  NodeStatus,
} from "../../shared/agent-graph-types.js";
import { Clickable } from "./clickable.js";

// Map the wire status to a css class shared by the dot + elapsed bar. Keeps the
// palette honest: failed/killed read red, interrupted/stale read amber-outline,
// queued/unknown read faint. Mirrors the /tmp mock's `.dot.*` / `.ebar.*`.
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

function statusClass(status: NodeStatus): string {
  return STATUS_CLASS[status] ?? "queued";
}

/** Direct children of `parentId`, in server order (roots when parentId=null). */
export function childrenOf(
  nodes: AgentGraphNode[],
  parentId: string | null,
): AgentGraphNode[] {
  return nodes.filter((n) => n.parentId === parentId);
}

export interface TreeRow {
  node: AgentGraphNode;
  depth: number;
}

// Flatten the graph into depth-annotated rows in tree order (roots first, each
// followed by its subtree). Preserves the server's per-parent ordering. Any
// node not reachable from a null-parent root (orphan whose parent is missing,
// or a cycle) is surfaced at depth 0 so nothing silently vanishes.
export function buildTreeOrder(graph: AgentGraph): TreeRow[] {
  const rows: TreeRow[] = [];
  const seen = new Set<string>();
  const walk = (parentId: string | null, depth: number) => {
    for (const node of childrenOf(graph.nodes, parentId)) {
      if (seen.has(node.id)) continue;
      seen.add(node.id);
      rows.push({ node, depth });
      walk(node.id, depth + 1);
    }
  };
  walk(null, 0);
  for (const node of graph.nodes) {
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    rows.push({ node, depth: 0 });
  }
  return rows;
}

function formatTokens(tokens: number | null): string {
  if (tokens == null) return "—";
  return `${(tokens / 1000).toFixed(1)}k`;
}

function formatElapsed(durationMs: number | null): string {
  if (durationMs == null) return "—";
  const total = Math.max(0, Math.round(durationMs / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function barPct(durationMs: number | null, maxMs: number): number {
  if (durationMs == null || maxMs <= 0) return 0;
  return Math.min(100, Math.round((durationMs / maxMs) * 100));
}

function Row({
  row,
  maxMs,
  selectedId,
  onSelect,
}: {
  row: TreeRow;
  maxMs: number;
  selectedId: string | null;
  onSelect: (n: AgentGraphNode) => void;
}) {
  const { node, depth } = row;
  const cls = statusClass(node.status);
  const failed = cls === "failed";
  const rowClass = `agent-row${failed ? " failed-row" : ""}${
    node.id === selectedId ? " selected" : ""
  }`;
  return (
    <Clickable
      class={rowClass}
      onClick={() => onSelect(node)}
      title={`${node.title} · ${node.status}`}
      aria-label={`${node.kind} ${node.title} — ${node.status}`}
    >
      <span class="agent-dcell">
        <span class={`agent-dot ${cls}`} />
      </span>
      <span class={`agent-kind ${node.kind}`}>{node.kind}</span>
      <span class="agent-title" style={`padding-left:${depth * 16}px`}>
        {depth > 0 && <span class="agent-indent">└ </span>}
        {node.title}
      </span>
      <span class="agent-model">{node.model ?? "—"}</span>
      <span class="agent-metric">{formatTokens(node.tokens)}</span>
      <span class="agent-metric dim">{node.toolUses ?? "—"}</span>
      <span class="agent-metric">{formatElapsed(node.durationMs)}</span>
      <span class="agent-status">{node.status}</span>
      <span class="agent-bar">
        <span
          class={`agent-ebar ${cls}`}
          title={`elapsed ${formatElapsed(node.durationMs)}`}
        >
          <i style={`width:${barPct(node.durationMs, maxMs)}%`} />
        </span>
      </span>
    </Clickable>
  );
}

export function AgentTree({
  graph,
  onSelect,
  selectedId = null,
}: {
  graph: AgentGraph;
  onSelect: (n: AgentGraphNode) => void;
  selectedId?: string | null;
}) {
  const rows = buildTreeOrder(graph);
  const maxMs = Math.max(0, ...graph.nodes.map((n) => n.durationMs ?? 0));
  const hasFail = graph.nodes.some(
    (n) => statusClass(n.status) === "failed" || n.status === "stale",
  );
  return (
    <div class="agent-tree-wrap">
      <div class="agent-tree">
        <div class="agent-tree-head">
          <span />
          <span>kind</span>
          <span>title</span>
          <span>model</span>
          <span class="ta-r">tokens</span>
          <span class="ta-r">tools</span>
          <span class="ta-r">elapsed</span>
          <span>status</span>
          <span>activity</span>
        </div>
        {rows.map((row) => (
          <Row
            key={row.node.id}
            row={row}
            maxMs={maxMs}
            selectedId={selectedId}
            onSelect={onSelect}
          />
        ))}
      </div>
      <div class="agent-tree-note">
        {hasFail ? (
          <>
            <span class="fdot">●</span> failed and stale rows pinned to top —
            ordering is otherwise stable (spawn order)
          </>
        ) : (
          "stable ordering (spawn order) — failed / stale rows pin to top"
        )}
      </div>
    </div>
  );
}
