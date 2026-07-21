// Compact app-wide swarm rollup. Two placements share one component:
//   - variant="list"  — a chip on a live session row in the sidebar
//   - variant="strip" — a chip in the chat-view header, fed by the live graph
// Renders nothing until there is a workflow run (`hasRun`). Turns danger-red
// when any agent ended badly. Click opens the /agents route (onOpen).
import type { AgentGraphSummary } from "../../shared/agent-graph-summary.js";
import { Clickable } from "./clickable.js";

export function SwarmChip({
  summary,
  onOpen,
  variant,
}: {
  summary: AgentGraphSummary | null;
  onOpen: () => void;
  variant: "list" | "strip";
}) {
  if (!summary?.hasRun) return null;

  const parts: string[] = [];
  if (summary.phase) parts.push(`phase ${summary.phase[0]}/${summary.phase[1]}`);
  if (summary.running > 0) parts.push(`${summary.running} running`);
  if (summary.failed > 0) parts.push(`${summary.failed} failed`);
  const detail = parts.join(" · ");

  const cls = `swarm-chip is-${variant}${summary.failed > 0 ? " has-failed" : ""}`;
  return (
    <Clickable
      class={cls}
      onClick={(e: Event) => {
        e.stopPropagation();
        onOpen();
      }}
      title="Open the Agents view"
    >
      <span class="swarm-chip-dot">⏺</span>
      <span class="swarm-chip-label">Workflow</span>
      {detail && (
        <span class="swarm-chip-detail">
          {" · "}
          {detail}
        </span>
      )}
    </Clickable>
  );
}
