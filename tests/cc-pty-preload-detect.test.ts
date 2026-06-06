import { describe, expect, test } from "bun:test";
import { sseEventToOutputMessage } from "../src/agent/cc-pty-preload.js";

describe("sseEventToOutputMessage", () => {
  test("message_start → SDK-style passthrough of the event data", () => {
    const msg = sseEventToOutputMessage({ event: "message_start", data: { type: "message_start", message: { id: "msg_1", role: "assistant" } } });
    expect(msg).not.toBeNull();
    expect(msg.type).toBe("message_start");
  });
  test("content_block_delta text passes through with its delta", () => {
    const msg = sseEventToOutputMessage({ event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } } });
    expect(msg.delta.text).toBe("hi");
  });
  test("unframed bedrock error event → null (not row-producing)", () => {
    expect(sseEventToOutputMessage({ event: null, data: null, raw: '{"error":{}}' })).toBeNull();
  });
});
