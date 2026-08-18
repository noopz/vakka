import { describe, expect, test } from "bun:test";
import { ToolUseAccumulator, toolUseToCardEnvelope } from "../src/agent/cc-pty-preload.js";

describe("ToolUseAccumulator", () => {
  test("reassembles a streamed AskUserQuestion tool_use", () => {
    const acc = new ToolUseAccumulator();
    acc.onEvent({ event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "AskUserQuestion" } } });
    acc.onEvent({ event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"questions":[{"question":"fav?","header":"C","multiSelect":false,"options":[{"label":"Red"},' } } });
    acc.onEvent({ event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"label":"Green"}]}]}' } } });
    const done = acc.onEvent({ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } });
    expect(done).not.toBeNull();
    expect(done.name).toBe("AskUserQuestion");
    expect(done.input.questions[0].options.map((o) => o.label)).toEqual(["Red", "Green"]);
  });

  test("non-tool_use block completes to null", () => {
    const acc = new ToolUseAccumulator();
    acc.onEvent({ event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text" } } });
    expect(acc.onEvent({ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } })).toBeNull();
  });

  test("interleaved blocks at different indexes are tracked independently", () => {
    const acc = new ToolUseAccumulator();
    acc.onEvent({ event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "a", name: "Bash" } } });
    acc.onEvent({ event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "b", name: "ExitPlanMode" } } });
    acc.onEvent({ event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"plan":"do it"}' } } });
    const doneB = acc.onEvent({ event: "content_block_stop", data: { type: "content_block_stop", index: 1 } });
    expect(doneB.name).toBe("ExitPlanMode");
    expect(doneB.input.plan).toBe("do it");
  });
});

describe("toolUseToCardEnvelope", () => {
  test("AskUserQuestion → permission subtopic with {tool,input,toolUseId} (normalizePermission shape)", () => {
    const env = toolUseToCardEnvelope({ id: "tu_1", name: "AskUserQuestion", input: { questions: [{ question: "q", options: [{ label: "A" }] }] } });
    expect(env.subtopic).toBe("permission");
    expect(env.payload.tool).toBe("AskUserQuestion");
    expect(env.payload.toolUseId).toBe("tu_1");
    expect(env.payload.input.questions[0].options[0].label).toBe("A");
  });
  test("ExitPlanMode → permission subtopic with {tool,input,toolUseId}", () => {
    const env = toolUseToCardEnvelope({ id: "tu_2", name: "ExitPlanMode", input: { plan: "the plan" } });
    expect(env.subtopic).toBe("permission");
    expect(env.payload.tool).toBe("ExitPlanMode");
    expect(env.payload.toolUseId).toBe("tu_2");
    expect(env.payload.input.plan).toBe("the plan");
  });
  test("a normal tool (Bash) → null (no card)", () => {
    expect(toolUseToCardEnvelope({ id: "x", name: "Bash", input: { command: "ls" } })).toBeNull();
  });
  test("null input → null", () => {
    expect(toolUseToCardEnvelope(null)).toBeNull();
  });
});
