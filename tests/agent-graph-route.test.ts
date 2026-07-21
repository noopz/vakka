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
});
