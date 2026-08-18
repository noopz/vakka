import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAgentGraph } from "../src/manager/agent-graph.js";

const KEY = "-Users-test-proj";
const S = "cccccccc-3333-4ccc-8ccc-cccccccccccc";

describe("readAgentGraph", () => {
  test("assembles a graph for a session with one flat subagent", async () => {
    const root = mkdtempSync(join(tmpdir(), "vakka-ag-"));
    const sd = join(root, KEY, S, "subagents");
    mkdirSync(sd, { recursive: true });
    writeFileSync(
      join(sd, "agent-a0000000000000001.jsonl"),
      JSON.stringify({
        type: "user",
        timestamp: "2026-07-21T10:00:00.000Z",
        message: { role: "user", content: "t" },
      }) +
        "\n" +
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "done" }] },
        }) +
        "\n",
    );
    const g = await readAgentGraph(S, KEY, { projectsRoot: root, liveSessionIds: new Set() });
    expect(g.sessionId).toBe(S);
    expect(g.nodes.some((n) => n.kind === "agent" && n.id === "a0000000000000001")).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  test("applies parent-jsonl <task-notification> statuses to nodes", async () => {
    const root = mkdtempSync(join(tmpdir(), "vakka-ag-"));
    const sd = join(root, KEY, S, "subagents");
    mkdirSync(sd, { recursive: true });
    // Subagent that ends with text → would be "completed" on its own heuristic.
    writeFileSync(
      join(sd, "agent-a0000000000000002.jsonl"),
      JSON.stringify({
        type: "user",
        timestamp: "2026-07-21T10:00:00.000Z",
        message: { role: "user", content: "t" },
      }) +
        "\n" +
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "done" }] },
        }) +
        "\n",
    );
    // Parent jsonl carries a notification that overrides the heuristic → "failed".
    writeFileSync(
      join(root, KEY, `${S}.jsonl`),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content:
            "<task-notification><task-id>a0000000000000002</task-id><status>failed</status></task-notification>",
        },
      }) + "\n",
    );
    const g = await readAgentGraph(S, KEY, { projectsRoot: root, liveSessionIds: new Set([S]) });
    const node = g.nodes.find((n) => n.id === "a0000000000000002");
    // Without the wiring the map is empty → endsWithText heuristic → "completed";
    // the notification proves the parent jsonl reached buildAgentGraph.
    expect(node?.status).toBe("failed");
    rmSync(root, { recursive: true, force: true });
  });

  test("discovers a historical run from workflows/<runId>.json even with no subagent files", async () => {
    const root = mkdtempSync(join(tmpdir(), "vakka-ag-"));
    const runId = "run-historical-1";
    const wfDir = join(root, KEY, S, "workflows");
    mkdirSync(wfDir, { recursive: true });
    // No subagents dir at all → the old subagent-derived discovery finds nothing.
    writeFileSync(
      join(wfDir, `${runId}.json`),
      JSON.stringify({
        status: "done",
        phases: [{ title: "Phase 1", detail: "d" }],
        workflowProgress: [],
      }),
    );
    const g = await readAgentGraph(S, KEY, { projectsRoot: root, liveSessionIds: new Set() });
    expect(g.runs.some((r) => r.runId === runId)).toBe(true);
    expect(g.nodes.some((n) => n.kind === "workflow" && n.id === runId)).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  test("discovers a journal-only run from subagents/workflows/<runId>/", async () => {
    const root = mkdtempSync(join(tmpdir(), "vakka-ag-"));
    const runId = "run-journal-1";
    const jd = join(root, KEY, S, "subagents", "workflows", runId);
    mkdirSync(jd, { recursive: true });
    writeFileSync(join(jd, "journal.jsonl"), "");
    const g = await readAgentGraph(S, KEY, { projectsRoot: root, liveSessionIds: new Set() });
    expect(g.runs.some((r) => r.runId === runId)).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });
});
