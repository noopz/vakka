import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readWorkflowPlan,
  readWorkflowJournal,
  readWorkflowSnapshot,
} from "../src/manager/workflow-reader.js";

const KEY = "-Users-test-proj";
const SESSION = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa";
const RUN = "wf_abcdef01-002";

function setup(scriptBody: string): string {
  const root = mkdtempSync(join(tmpdir(), "vakka-wfr-"));
  const dir = join(root, KEY, SESSION, "workflows", "scripts");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `review-changes-${RUN}.js`), scriptBody);
  return root;
}

describe("readWorkflowPlan", () => {
  test("extracts meta.phases {title,detail} without eval, incl. apostrophes", () => {
    const root = setup(
      `export const meta = {\n` +
        `  name: 'review-changes',\n` +
        `  description: "does stuff",\n` +
        `  phases: [\n` +
        `    { title: 'Sweep', detail: 'parallel dimension reviewers' },\n` +
        `    { title: "Verify", detail: "re-check the reviewers' findings [round 2]" },\n` +
        `    { title: 'Synthesize', detail: 'merge' },\n` +
        `  ],\n` +
        `}\n` +
        `phase('Sweep')\n`,
    );
    const plan = readWorkflowPlan(SESSION, KEY, RUN, { projectsRoot: root });
    expect(plan).not.toBeNull();
    expect(plan!.map((p) => p.title)).toEqual(["Sweep", "Verify", "Synthesize"]);
    expect(plan![1].detail).toBe("re-check the reviewers' findings [round 2]");
    expect(plan![0].index).toBe(0);
    rmSync(root, { recursive: true, force: true });
  });

  test("anchors on `export const meta` so an earlier decoy `phases: [...]` string is ignored", () => {
    const root = setup(
      // A decoy string literal (with its own bracket) BEFORE the meta object —
      // the old indexOf("phases:") from 0 would latch onto this and mis-parse.
      `const examples = "phases: [not, a, plan]";\n` +
        `export const meta = {\n` +
        `  name: 'review-changes',\n` +
        `  phases: [\n` +
        `    { title: 'Real', detail: 'the actual plan' },\n` +
        `  ],\n` +
        `}\n`,
    );
    const plan = readWorkflowPlan(SESSION, KEY, RUN, { projectsRoot: root });
    expect(plan).not.toBeNull();
    expect(plan!.map((p) => p.title)).toEqual(["Real"]);
    rmSync(root, { recursive: true, force: true });
  });

  test("unparseable / missing script → null (graceful fallback, no throw)", () => {
    const root = setup(`export const meta = { phases: [ { title: 'x', detail: `); // truncated
    expect(readWorkflowPlan(SESSION, KEY, RUN, { projectsRoot: root })).toBeNull();
    expect(readWorkflowPlan(SESSION, KEY, "wf_nope-001", { projectsRoot: root })).toBeNull();
    rmSync(root, { recursive: true, force: true });
  });
});

describe("readWorkflowJournal", () => {
  test("folds started/result lines into per-agent state", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "vakka-wfj-"));
    const run = join(rootDir, KEY, SESSION, "subagents", "workflows", RUN);
    mkdirSync(run, { recursive: true });
    const lines =
      [
        { type: "started", key: "v2:aaa", agentId: "a0000000000000001" },
        { type: "started", key: "v2:bbb", agentId: "a0000000000000002" },
        { type: "result", key: "v2:aaa", agentId: "a0000000000000001", result: { ok: 1 } },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n";
    writeFileSync(join(run, "journal.jsonl"), lines);
    const j = readWorkflowJournal(SESSION, KEY, RUN, { projectsRoot: rootDir });
    expect(j.started.size).toBe(2);
    expect(j.finished.has("a0000000000000001")).toBe(true);
    expect(j.finished.has("a0000000000000002")).toBe(false);
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("missing journal → empty sets, no throw", () => {
    const j = readWorkflowJournal(SESSION, KEY, "wf_nope-001", { projectsRoot: "/no/such" });
    expect(j.started.size).toBe(0);
    expect(j.finished.size).toBe(0);
  });
});

describe("readWorkflowSnapshot (post-hoc wf.json)", () => {
  test("returns phases + workflow_agent entries only; null when absent", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "vakka-wfs-"));
    const wf = join(rootDir, KEY, SESSION, "workflows");
    mkdirSync(wf, { recursive: true });
    writeFileSync(
      join(wf, `${RUN}.json`),
      JSON.stringify({
        status: "completed",
        phases: [
          { title: "Sweep", detail: "d" },
          { title: "Verify", detail: "d" },
        ],
        workflowProgress: [
          { type: "workflow_phase", index: 0, title: "Sweep" },
          {
            type: "workflow_agent",
            agentId: "a1",
            phaseIndex: 0,
            model: "opus",
            state: "done",
            tokens: 100,
            toolCalls: 3,
            durationMs: 900,
            label: "sweep:bugs",
          },
          { type: "workflow_log", message: "noise" },
        ],
      }),
    );
    const snap = readWorkflowSnapshot(SESSION, KEY, RUN, { projectsRoot: rootDir })!;
    expect(snap.status).toBe("completed");
    expect(snap.phases).toHaveLength(2);
    expect(snap.agents).toHaveLength(1);
    expect(snap.agents[0].agentId).toBe("a1");
    expect(snap.agents[0].phaseIndex).toBe(0);
    rmSync(rootDir, { recursive: true, force: true });
  });
});
