// The swarm/phase surface for the Agents route (/tmp mock scenes 2 + 3):
//
//   • a phase STEPPER derived from run.phases + the live pointer (or, post-hoc,
//     from each column's rollup),
//   • one COLUMN per planned phase (so the full plan shows before agents land),
//     each headed by a rollup ("6 agents · 4 running · 1 failed · 214k tok ·
//     peak 7") and filled with AgentCards,
//   • an observed TIMELINE strip whose segments are sized by each phase's
//     wall-clock span (rollup.durationMs, NOT a sum), with round-N badges where
//     a phase was re-entered.
//
// Pure presentation over the existing AgentGraph — all grouping/rollup math is
// in ../utils/swarm-layout.js. Task 3 drops this into AgentsRoute behind a
// Tree | Swarm toggle; the component is self-contained so that wiring is trivial.
import { Fragment } from "preact";
import type {
  AgentGraph,
  AgentGraphNode,
  AgentGraphRun,
} from "../../shared/agent-graph-types.js";
import {
  type PhaseRollup,
  groupByPhase,
  peakParallelism,
  phaseRollups,
} from "../utils/swarm-layout.js";
import { formatElapsed, formatTokens } from "./agent-status.js";
import { AgentCard } from "./agent-card.js";

export type StepState = "done" | "active" | "queued";

// A phase's stepper state. When the run carries a live monotonic pointer
// (currentPhaseIndex), it wins: earlier phases are done, the pointer is active,
// later phases queued. Post-hoc (pointer null) we infer from the column rollup:
// any running → active, has agents and none running → done, empty → queued.
export function stepState(
  i: number,
  run: AgentGraphRun,
  rollups: Map<number, PhaseRollup>,
): StepState {
  if (run.currentPhaseIndex != null) {
    if (i < run.currentPhaseIndex) return "done";
    if (i === run.currentPhaseIndex) return "active";
    return "queued";
  }
  const r = rollups.get(i);
  if (!r || r.total === 0) return "queued";
  if (r.running > 0) return "active";
  return "done";
}

function rollupSummary(r: PhaseRollup | undefined, peak: number): string {
  if (!r || r.total === 0) return "no agents yet";
  const parts = [`${r.total} agent${r.total === 1 ? "" : "s"}`];
  if (r.running > 0) parts.push(`${r.running} running`);
  if (r.failed > 0) parts.push(`${r.failed} failed`);
  if (r.tokens > 0) parts.push(`${formatTokens(r.tokens)} tok`);
  if (peak > 1) parts.push(`peak ${peak}`);
  return parts.join(" · ");
}

function Column({
  index,
  title,
  agents,
  rollup,
  iterations,
  onSelect,
  selectedId,
  pending,
}: {
  index: number;
  title: string;
  agents: AgentGraphNode[];
  rollup: PhaseRollup | undefined;
  iterations: number;
  onSelect: (n: AgentGraphNode) => void;
  selectedId: string | null;
  pending?: boolean;
}) {
  const peak = peakParallelism(agents);
  const dur = rollup?.durationMs ?? 0;
  return (
    <div class={`swarm-col${pending ? " pending" : ""}`}>
      <div class="swarm-col-head">
        <div class="swarm-col-r1">
          <span class="swarm-col-title">{title}</span>
          {pending ? (
            <span class="swarm-col-idx">phase inferred</span>
          ) : (
            <span class="swarm-col-idx">phase {index + 1}</span>
          )}
          {iterations > 1 && (
            <span class="swarm-iter-badge">round {iterations}</span>
          )}
          {dur > 0 && <span class="swarm-col-dur">{formatElapsed(dur)}</span>}
        </div>
        <div class="swarm-col-rollup">{rollupSummary(rollup, peak)}</div>
      </div>
      <div class="swarm-col-body">
        {agents.length === 0 ? (
          <div class="swarm-col-empty">
            {pending ? "pending — phase inferred" : "queued"}
          </div>
        ) : (
          agents.map((n) => (
            <AgentCard
              key={n.id}
              node={n}
              onSelect={onSelect}
              selectedId={selectedId}
            />
          ))
        )}
      </div>
    </div>
  );
}

export function SwarmView({
  graph,
  runId,
  onSelect,
  selectedId = null,
}: {
  graph: AgentGraph | null;
  runId: string;
  onSelect: (n: AgentGraphNode) => void;
  selectedId?: string | null;
}) {
  const run = graph?.runs.find((r) => r.runId === runId) ?? null;
  if (!graph || !run || run.phases.length === 0) {
    return (
      <div class="swarm-empty">
        No workflow phases for this run — switch to the tree view.
      </div>
    );
  }

  const cols = groupByPhase(graph, runId);
  const rollups = phaseRollups(graph, runId);
  const unphased = cols.get(-1) ?? [];
  const live = run.currentPhaseIndex != null;
  const runState =
    run.status === "running"
      ? "live"
      : run.status === "completed"
        ? "complete"
        : run.status;

  // Timeline segments: one per planned phase, sized by its wall-clock span.
  // Fall back to a small floor so empty/instant phases stay visible.
  const segs = run.phases.map((p) => {
    const span = rollups.get(p.index)?.durationMs ?? 0;
    return { phase: p, span, flex: Math.max(span, 1) };
  });
  const anySpan = segs.some((s) => s.span > 0);

  return (
    <div class="swarm-view">
      <div class="swarm-title">
        <h2>workflow</h2>
        <span class="swarm-run">{runId.slice(0, 8)}</span>
        <span class={`swarm-state ${live ? "live" : runState}`}>
          {live ? "live" : runState}
        </span>
      </div>

      {/* phase stepper */}
      <div class="swarm-stepper">
        {run.phases.map((p, i) => {
          // Key stepper state/iterations off the phase's own index (matching the
          // columns), not the loop position — the two diverge if phases aren't a
          // contiguous 0..n range.
          const st = stepState(p.index, run, rollups);
          const iters = run.iterations[p.index] ?? 1;
          return (
            <Fragment key={p.index}>
              {i > 0 && <span class="swarm-stepline" />}
              <div class={`swarm-step ${st}`}>
                <span class="swarm-step-num">
                  {st === "done" ? "✓" : p.index + 1}
                </span>
                <span class="swarm-step-label">
                  <span class="swarm-step-name">{p.title}</span>
                  {iters > 1 && (
                    <span class="swarm-iter-badge">round {iters}</span>
                  )}
                </span>
              </div>
            </Fragment>
          );
        })}
      </div>

      {/* observed timeline */}
      <div class="swarm-timeline">
        <div class="swarm-tl-head">
          <span class="swarm-tl-lbl">
            {live ? "elapsed timeline" : "observed timeline"}
          </span>
          <span class="swarm-tl-note">
            phases in planned order — spans are wall-clock, not summed
          </span>
        </div>
        <div class="swarm-tl-track">
          {segs.map((s, i) => {
            const iters = run.iterations[s.phase.index] ?? 1;
            return (
              <div
                class={`swarm-tl-seg c${i % 3}`}
                key={s.phase.index}
                style={`flex:${s.flex} ${s.flex} 0`}
                title={`${s.phase.title} · ${formatElapsed(s.span)}`}
              >
                <span class="swarm-tl-nm">{s.phase.title}</span>
                {anySpan && (
                  <span class="swarm-tl-du">{formatElapsed(s.span)}</span>
                )}
                {iters > 1 && (
                  <span class="swarm-iter-badge">round {iters}</span>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* phase columns */}
      <div class="swarm-cols">
        {unphased.length > 0 && (
          <Column
            index={-1}
            title="pending"
            agents={unphased}
            rollup={rollups.get(-1)}
            iterations={1}
            onSelect={onSelect}
            selectedId={selectedId}
            pending
          />
        )}
        {run.phases.map((p) => (
          <Column
            key={p.index}
            index={p.index}
            title={p.title}
            agents={cols.get(p.index) ?? []}
            rollup={rollups.get(p.index)}
            iterations={run.iterations[p.index] ?? 1}
            onSelect={onSelect}
            selectedId={selectedId}
          />
        ))}
      </div>
    </div>
  );
}
