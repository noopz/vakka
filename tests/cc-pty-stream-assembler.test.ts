import { describe, expect, test } from "bun:test";
import { SseParser } from "../src/agent/sse-parser.js";
import { StreamAssembler, isSubagentRequest } from "../src/agent/cc-pty-preload.js";
import { normalizeSdkEnvelope } from "../src/manager/message-normalizer.js";

// A realistic raw Anthropic /v1/messages SSE stream for one assistant turn that
// emits text "Hello world". This is the shape the preload's fetch tap reads.
const SSE = [
  'event: message_start',
  'data: {"type":"message_start","message":{"id":"msg_1","role":"assistant","model":"claude-opus-4-8","usage":{"input_tokens":10,"output_tokens":1}}}',
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" world"}}',
  '',
  'event: content_block_stop',
  'data: {"type":"content_block_stop","index":0}',
  '',
  'event: message_delta',
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
  '',
  'event: message_stop',
  'data: {"type":"message_stop"}',
  '',
  '',
].join("\n");

function runStream(raw: string) {
  const parser = new SseParser();
  const asm = new StreamAssembler();
  const envelopes: any[] = [];
  for (const evt of parser.push(raw)) {
    for (const env of asm.push(evt)) envelopes.push(env);
  }
  return envelopes;
}

describe("StreamAssembler", () => {
  test("emits stream_event envelopes whose text_deltas reconstruct the full text (live streaming)", () => {
    const envs = runStream(SSE);
    const streamEvents = envs.filter((e) => e.type === "stream_event");
    expect(streamEvents.length).toBeGreaterThan(0);
    const text = streamEvents
      .filter((e) => e.event?.type === "content_block_delta" && e.event?.delta?.type === "text_delta")
      .map((e) => e.event.delta.text)
      .join("");
    expect(text).toBe("Hello world");
  });

  test("assembled usage reflects the FINAL message_delta tokens, not the message_start stub", () => {
    // message_start has output_tokens:1 (stub); message_delta has the real 2.
    const assistant = runStream(SSE).find((e) => e.type === "assistant");
    expect(assistant.message.usage.output_tokens).toBe(2);
    expect(assistant.message.usage.input_tokens).toBe(10); // preserved from message_start
  });

  test("emits exactly one assembled assistant envelope at message_stop", () => {
    const envs = runStream(SSE);
    const assistants = envs.filter((e) => e.type === "assistant");
    expect(assistants.length).toBe(1);
    expect(assistants[0].message.content).toEqual([{ type: "text", text: "Hello world" }]);
    expect(assistants[0].message.id).toBe("msg_1");
    expect(assistants[0].message.role).toBe("assistant");
  });

  test("the assembled assistant envelope produces an assistant chat row via the REAL normalizer", () => {
    const envs = runStream(SSE);
    const assistant = envs.find((e) => e.type === "assistant");
    const ctx = { sessionId: "s", idFallback: () => "id1", timestamp: 0, nameMap: new Map(), summaryMap: new Map() };
    const rows = normalizeSdkEnvelope({ subtopic: "output", data: assistant } as any, ctx as any);
    expect(rows.length).toBe(1);
    expect(rows[0].kind).toBe("assistant");
    expect((rows[0] as any).text).toBe("Hello world");
  });

  test("emits a result envelope at turn end (stop_reason end_turn) to clear streaming/busy", () => {
    const envs = runStream(SSE); // SSE fixture ends with stop_reason:"end_turn"
    const result = envs.find((e) => e.type === "result");
    expect(result).toBeDefined();
    expect(result.subtype).toBe("success");
    // and it comes AFTER the assembled assistant
    const idxA = envs.findIndex((e) => e.type === "assistant");
    const idxR = envs.findIndex((e) => e.type === "result");
    expect(idxR).toBeGreaterThan(idxA);
  });

  test("emits result for OTHER terminal stops (max_tokens) so busy can't stick", () => {
    const maxTok = SSE.replace('"stop_reason":"end_turn"', '"stop_reason":"max_tokens"');
    const envs = runStream(maxTok);
    const result = envs.find((e) => e.type === "result");
    expect(result).toBeDefined();
    expect(result.subtype).toBe("max_tokens");
  });

  test("does NOT emit result on pause_turn (server-side continuation)", () => {
    const paused = SSE.replace('"stop_reason":"end_turn"', '"stop_reason":"pause_turn"');
    const envs = runStream(paused);
    expect(envs.find((e) => e.type === "result")).toBeUndefined();
  });

  test("does NOT emit result when stop_reason is tool_use (turn continues after the tool)", () => {
    const toolTurn = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"m3","role":"assistant","model":"x"}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu","name":"Bash"}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
      '',
    ].join("\n");
    const envs = runStream(toolTurn);
    expect(envs.find((e) => e.type === "assistant")).toBeDefined();
    expect(envs.find((e) => e.type === "result")).toBeUndefined();
  });

  test("includes normal tool_use (Bash) in the assembled message but excludes AskUserQuestion/ExitPlanMode (those are cards)", () => {
    const toolSse = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"m2","role":"assistant","model":"x"}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_bash","name":"Bash"}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"command\\":\\"ls\\"}"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_q","name":"AskUserQuestion"}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"questions\\":[]}"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":1}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
      '',
    ].join("\n");
    const assistant = runStream(toolSse).find((e) => e.type === "assistant");
    const names = assistant.message.content.filter((b: any) => b.type === "tool_use").map((b: any) => b.name);
    expect(names).toContain("Bash");
    expect(names).not.toContain("AskUserQuestion");
    // Bash input was parsed from the streamed partial_json
    const bash = assistant.message.content.find((b: any) => b.name === "Bash");
    expect(bash.input).toEqual({ command: "ls" });
  });
});

describe("isSubagentRequest (A2 stream discrimination)", () => {
  // These billing-header system blocks are verbatim from a live capture: a real
  // Task-subagent turn vs the main conversation turn on the same process.
  const mainSystem = [
    { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.207.e2e; cc_entrypoint=sdk-cli;" },
    { type: "text", text: "You are a Claude agent, built on Anthropic's Claude Agent SDK." },
  ];
  const subagentSystem = [
    {
      type: "text",
      text: "x-anthropic-billing-header: cc_version=2.1.207.611; cc_entrypoint=sdk-cli; cc_is_subagent=true;",
    },
    { type: "text", text: "You are a Claude agent, built on Anthropic's Claude Agent SDK." },
  ];

  test("subagent request (cc_is_subagent=true) → true", () => {
    expect(isSubagentRequest(JSON.stringify({ system: subagentSystem }))).toBe(true);
    // also accepts an already-parsed object
    expect(isSubagentRequest({ system: subagentSystem })).toBe(true);
  });

  test("main conversation request → false", () => {
    expect(isSubagentRequest(JSON.stringify({ system: mainSystem }))).toBe(false);
  });

  test("fail-safe: unparseable / missing / string system → false (never drop the main stream)", () => {
    expect(isSubagentRequest("{not json")).toBe(false);
    expect(isSubagentRequest(JSON.stringify({ messages: [] }))).toBe(false);
    expect(isSubagentRequest(JSON.stringify({ system: "plain string system prompt" }))).toBe(false);
    expect(isSubagentRequest(null)).toBe(false);
  });
});
