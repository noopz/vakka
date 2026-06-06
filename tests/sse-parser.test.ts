import { describe, expect, test } from "bun:test";
import { SseParser } from "../src/agent/sse-parser.js";

describe("SseParser", () => {
  test("parses a single complete event", () => {
    const p = new SseParser();
    const out = p.push('event: message_start\ndata: {"type":"message_start"}\n\n');
    expect(out).toEqual([{ event: "message_start", data: { type: "message_start" } }]);
  });

  test("buffers an event split across chunks", () => {
    const p = new SseParser();
    expect(p.push('event: content_block_delta\ndata: {"type":"text_')).toEqual([]);
    const out = p.push('delta","text":"hi"}\n\n');
    expect(out).toEqual([
      { event: "content_block_delta", data: { type: "text_delta", text: "hi" } },
    ]);
  });

  test("parses multiple events in one chunk", () => {
    const p = new SseParser();
    const out = p.push('event: a\ndata: {"n":1}\n\nevent: b\ndata: {"n":2}\n\n');
    expect(out.map((e) => e.event)).toEqual(["a", "b"]);
  });

  test("ignores non-JSON data lines without throwing (e.g. bedrock error body)", () => {
    const p = new SseParser();
    const out = p.push('{"error":{"message":"bedrock error"}}\n\n');
    // No `event:`/`data:` framing → treated as raw; returned with event:null and raw string
    expect(out).toEqual([{ event: null, data: null, raw: '{"error":{"message":"bedrock error"}}' }]);
  });

  test("event with no data line yields data:null (e.g. message_stop)", () => {
    const p = new SseParser();
    const out = p.push("event: message_stop\n\n");
    expect(out).toEqual([{ event: "message_stop", data: null }]);
  });
});
