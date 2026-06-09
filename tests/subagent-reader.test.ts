import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSubagents, decodeSubagent } from "../src/manager/subagent-reader.js";

const SESSION = "41c94756-f620-4900-89dc-e70cb3a655df";
const KEY = "-Users-test-proj";
let root: string;
let subDir: string;

function jsonl(records: object[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "vakka-sub-"));
  subDir = join(root, KEY, SESSION, "subagents");
  mkdirSync(subDir, { recursive: true });
  // a complete agent: task prompt (first user) + assistant work + final text
  writeFileSync(
    join(subDir, "agent-a1111111111111111.jsonl"),
    jsonl([
      {
        type: "user",
        agentId: "a1111111111111111",
        sessionId: SESSION,
        isSidechain: true,
        message: { role: "user", content: "Author POI pages, then validate." },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "Write", input: { file_path: "/x.md", content: "hi" } }],
        },
      },
      {
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      },
      {
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "All POI pages created. Done." }] },
      },
    ]),
  );
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("listSubagents", () => {
  test("summarizes each agent jsonl", async () => {
    const list = await listSubagents(SESSION, KEY, { projectsRoot: root });
    expect(list).toHaveLength(1);
    const s = list[0];
    expect(s.agentId).toBe("a1111111111111111");
    expect(s.taskPrompt).toBe("Author POI pages, then validate.");
    expect(s.finalReport).toBe("All POI pages created. Done.");
    expect(s.toolUseCount).toBe(1);
    expect(s.endsWithText).toBe(true);
  });

  test("missing subagents dir → []", async () => {
    const list = await listSubagents("no-such-session", KEY, { projectsRoot: root });
    expect(list).toEqual([]);
  });
});

describe("decodeSubagent", () => {
  test("returns decoded NormalizedMessage rows", async () => {
    const rows = await decodeSubagent(SESSION, KEY, "a1111111111111111", { projectsRoot: root });
    const kinds = rows.map((r) => r.kind);
    expect(kinds).toContain("user");
    expect(kinds).toContain("tool_result");
    expect(kinds).toContain("assistant");
  });
});
