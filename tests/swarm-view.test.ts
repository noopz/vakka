import { expect, test } from "bun:test";
import { stepState } from "../src/frontend/components/swarm-view.js";
import type { AgentGraphRun } from "../src/shared/agent-graph-types.js";
import type { PhaseRollup } from "../src/frontend/utils/swarm-layout.js";

function run(currentPhaseIndex: number | null): AgentGraphRun {
  return {
    runId: "r1",
    status: currentPhaseIndex == null ? "completed" : "running",
    currentPhaseIndex,
    iterations: {},
    phases: [
      { index: 0, title: "Sweep", detail: "" },
      { index: 1, title: "Verify", detail: "" },
      { index: 2, title: "Synthesize", detail: "" },
    ],
  };
}

function roll(o: Partial<PhaseRollup>): PhaseRollup {
  return {
    tokens: 0,
    toolUses: 0,
    durationMs: 0,
    running: 0,
    failed: 0,
    done: 0,
    total: 0,
    ...o,
  };
}

test("live pointer: earlier=done, pointer=active, later=queued", () => {
  const r = run(1);
  const rollups = new Map<number, PhaseRollup>();
  expect(stepState(0, r, rollups)).toBe("done");
  expect(stepState(1, r, rollups)).toBe("active");
  expect(stepState(2, r, rollups)).toBe("queued");
});

test("post-hoc (null pointer): infer per-phase state from column rollup", () => {
  const r = run(null);
  const rollups = new Map<number, PhaseRollup>([
    [0, roll({ total: 2, done: 2 })], // finished → done
    [1, roll({ total: 3, running: 1, done: 2 })], // still running → active
    // phase 2 has no rollup → queued
  ]);
  expect(stepState(0, r, rollups)).toBe("done");
  expect(stepState(1, r, rollups)).toBe("active");
  expect(stepState(2, r, rollups)).toBe("queued");
});

test("post-hoc empty column (total 0) is queued", () => {
  const r = run(null);
  const rollups = new Map<number, PhaseRollup>([[0, roll({ total: 0 })]]);
  expect(stepState(0, r, rollups)).toBe("queued");
});
