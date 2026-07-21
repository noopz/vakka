import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWorkflowPlan } from "../src/manager/workflow-reader.js";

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
