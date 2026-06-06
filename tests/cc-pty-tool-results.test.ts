import { describe, expect, test } from "bun:test";
import { extractToolResultEnvelopes } from "../src/agent/cc-pty-preload.js";
import { normalizeSdkEnvelope } from "../src/manager/message-normalizer.js";

// A realistic outgoing /v1/messages REQUEST body after the CLI ran a Bash tool
// locally: the conversation history now includes a user turn carrying the
// tool_result for the prior assistant tool_use.
const reqBody = {
  model: "claude-opus-4-8",
  messages: [
    { role: "user", content: "list files" },
    { role: "assistant", content: [{ type: "tool_use", id: "tu_bash", name: "Bash", input: { command: "ls" } }] },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tu_bash", content: "a.txt\nb.txt", is_error: false }],
    },
  ],
};

describe("extractToolResultEnvelopes", () => {
  test("emits a user/tool_result envelope for a newly-seen non-card tool_use", () => {
    const seen = new Set<string>();
    const cards = new Set<string>();
    const envs = extractToolResultEnvelopes(reqBody, cards, seen);
    expect(envs.length).toBe(1);
    expect(envs[0].type).toBe("user");
    const block = envs[0].message.content[0];
    expect(block.type).toBe("tool_result");
    expect(block.tool_use_id).toBe("tu_bash");
    expect(seen.has("tu_bash")).toBe(true);
  });

  test("dedups: a second pass over the same body emits nothing", () => {
    const seen = new Set<string>();
    const cards = new Set<string>();
    expect(extractToolResultEnvelopes(reqBody, cards, seen).length).toBe(1);
    expect(extractToolResultEnvelopes(reqBody, cards, seen).length).toBe(0);
  });

  test("excludes tool_results whose tool_use_id is a card (AskUserQuestion/ExitPlanMode)", () => {
    const seen = new Set<string>();
    const cards = new Set<string>(["tu_bash"]);
    expect(extractToolResultEnvelopes(reqBody, cards, seen).length).toBe(0);
  });

  test("accepts a JSON string body (some fetch clients pass init.body as a string)", () => {
    const seen = new Set<string>();
    const cards = new Set<string>();
    expect(extractToolResultEnvelopes(JSON.stringify(reqBody), cards, seen).length).toBe(1);
  });

  test("malformed / non-messages body → []", () => {
    expect(extractToolResultEnvelopes("not json", new Set(), new Set())).toEqual([]);
    expect(extractToolResultEnvelopes({ foo: 1 }, new Set(), new Set())).toEqual([]);
  });

  test("the emitted envelope produces a tool_result chat row via the REAL normalizer", () => {
    const seen = new Set<string>();
    const env = extractToolResultEnvelopes(reqBody, new Set(), seen)[0];
    // Seed nameMap as handleEnvelope does from the prior tool_use row.
    const ctx = {
      sessionId: "s",
      idFallback: () => "id1",
      timestamp: 0,
      nameMap: new Map([["tu_bash", "Bash"]]),
      summaryMap: new Map(),
    };
    const rows = normalizeSdkEnvelope({ subtopic: "output", data: env } as any, ctx as any);
    expect(rows.length).toBe(1);
    expect(rows[0].kind).toBe("tool_result");
    expect((rows[0] as any).toolUseId).toBe("tu_bash");
    expect((rows[0] as any).toolName).toBe("Bash");
    expect((rows[0] as any).output).toContain("a.txt");
  });
});
