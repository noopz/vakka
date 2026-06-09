import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSubagents, decodeSubagent, _clearSubagentCache } from "../src/manager/subagent-reader.js";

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

describe("listSubagents mtime cache", () => {
  test("re-read picks up content changes (cache invalidates on mtime change)", async () => {
    _clearSubagentCache();
    const cacheKey = join(root, KEY, SESSION, "subagents");
    const file = join(cacheKey, "agent-c0ffee0000000001.jsonl");
    writeFileSync(file, jsonl([
      { type: "user", message: { role: "user", content: "v1 task" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "v1 done" }] } },
    ]));
    let list = await listSubagents(SESSION, KEY, { projectsRoot: root });
    expect(list.find((s) => s.agentId === "c0ffee0000000001")?.finalReport).toBe("v1 done");

    // Rewrite with new content + bump mtime explicitly (mtime resolution can be
    // coarse, so force it forward to guarantee invalidation).
    writeFileSync(file, jsonl([
      { type: "user", message: { role: "user", content: "v2 task" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "v2 done" }] } },
    ]));
    const future = new Date(Date.now() + 5000);
    utimesSync(file, future, future);

    list = await listSubagents(SESSION, KEY, { projectsRoot: root });
    expect(list.find((s) => s.agentId === "c0ffee0000000001")?.finalReport).toBe("v2 done");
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
