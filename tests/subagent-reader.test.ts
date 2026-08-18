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

// A Workflow run stores its agents under subagents/workflows/wf_<runId>/, not at
// the top of subagents/. The non-recursive listing skipped them entirely, so a
// session whose only agents were workflow agents showed NOTHING in vakka (and the
// A2 subagent-stream suppression means the chat is empty too). These agents must
// be discovered — and drilled into — like any other.
describe("listSubagents: workflow-nested agents (recursive)", () => {
  const WF_SESSION = "bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbbb";
  beforeAll(() => {
    const sd = join(root, KEY, WF_SESSION, "subagents");
    mkdirSync(sd, { recursive: true });
    // one ordinary flat subagent
    writeFileSync(
      join(sd, "agent-a0000000000000001.jsonl"),
      jsonl([
        { type: "user", message: { role: "user", content: "flat task" } },
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "flat done" }] } },
      ]),
    );
    // a workflow run dir with two agents + a journal + a meta sidecar (both skipped)
    const wf = join(sd, "workflows", "wf_abcdef01-001");
    mkdirSync(wf, { recursive: true });
    writeFileSync(
      join(wf, "agent-b0000000000000002.jsonl"),
      jsonl([
        { type: "user", message: { role: "user", content: "verify pty-lock" } },
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "verified" }] } },
      ]),
    );
    writeFileSync(
      join(wf, "agent-b0000000000000003.jsonl"),
      jsonl([
        { type: "user", message: { role: "user", content: "verify cache" } },
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "cache ok" }] } },
      ]),
    );
    writeFileSync(join(wf, "journal.jsonl"), jsonl([{ type: "started", agentId: "b0000000000000002" }]));
    writeFileSync(join(wf, "agent-b0000000000000002.meta.json"), JSON.stringify({ agentType: "workflow-subagent" }));
  });

  test("lists workflow-nested agents alongside flat ones, skipping journal + meta", async () => {
    const list = await listSubagents(WF_SESSION, KEY, { projectsRoot: root });
    const ids = list.map((s) => s.agentId).sort();
    expect(ids).toEqual(["a0000000000000001", "b0000000000000002", "b0000000000000003"]);
    expect(list.find((s) => s.agentId === "b0000000000000002")?.finalReport).toBe("verified");
  });

  test("decodeSubagent resolves a workflow-nested agent by id", async () => {
    const rows = await decodeSubagent(WF_SESSION, KEY, "b0000000000000003", { projectsRoot: root });
    expect(rows.map((r) => r.kind)).toContain("assistant");
  });
});

describe("SubagentSummary metadata extension", () => {
  test("reads agentType/parentAgentId/toolUseId from meta.json + startedAt + model", async () => {
    const sd = join(root, KEY, SESSION, "subagents");
    writeFileSync(join(sd, "agent-b0000000000000009.jsonl"), jsonl([
      { type: "user", timestamp: "2026-07-21T10:00:00.000Z", message: { role: "user", content: "task" } },
      { type: "assistant", message: { role: "assistant", model: "claude-opus-4-8", content: [{ type: "text", text: "done" }] } },
    ]));
    writeFileSync(join(sd, "agent-b0000000000000009.meta.json"), JSON.stringify({
      agentType: "Explore", parentAgentId: "a1111111111111111", toolUseId: "toolu_x",
    }));
    const list = await listSubagents(SESSION, KEY, { projectsRoot: root });
    const s = list.find((x) => x.agentId === "b0000000000000009")!;
    expect(s.agentType).toBe("Explore");
    expect(s.parentAgentId).toBe("a1111111111111111");
    expect(s.toolUseId).toBe("toolu_x");
    expect(s.model).toBe("claude-opus-4-8");
    expect(s.startedAt).toBe(Date.parse("2026-07-21T10:00:00.000Z"));
  });
});
