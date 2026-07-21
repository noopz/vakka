import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWorkflowPlan, readWorkflowJournal } from "../src/manager/workflow-reader.js";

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
