import { describe, expect, test } from "bun:test";
import { StreamDecoder } from "../src/agent/stream-decode.js";

describe("StreamDecoder", () => {
  test("decodes a multibyte char split across two chunks", () => {
    const d = new StreamDecoder();
    // "▛" is U+259B → 3 UTF-8 bytes: E2 96 9B. Split after the first byte.
    const bytes = new Uint8Array([0xe2, 0x96, 0x9b]);
    const first = d.decode(bytes.slice(0, 1));
    const rest = d.decode(bytes.slice(1));
    expect(first + rest).toBe("▛");
  });

  test("naive per-chunk decode would corrupt (control test)", () => {
    const bytes = new Uint8Array([0xe2, 0x96, 0x9b]);
    const naive = new TextDecoder().decode(bytes.slice(0, 1)) + new TextDecoder().decode(bytes.slice(1));
    expect(naive).not.toBe("▛"); // demonstrates why StreamDecoder exists
  });

  test("passes through plain strings unchanged", () => {
    const d = new StreamDecoder();
    expect(d.decode("hello")).toBe("hello");
  });

  test("decodes a 3-byte char split after the SECOND byte", () => {
    const d = new StreamDecoder();
    const bytes = new Uint8Array([0xe2, 0x96, 0x9b]); // "▛"
    const first = d.decode(bytes.slice(0, 2));
    const rest = d.decode(bytes.slice(2));
    expect(first + rest).toBe("▛");
  });

  test("decodes a 4-byte emoji split mid-sequence", () => {
    const d = new StreamDecoder();
    const bytes = new Uint8Array([0xf0, 0x9f, 0x8e, 0x89]); // "🎉" U+1F389
    const a = d.decode(bytes.slice(0, 2));
    const b = d.decode(bytes.slice(2));
    expect(a + b).toBe("🎉");
  });

  test("decode() with no args flushes a buffered incomplete sequence", () => {
    const d = new StreamDecoder();
    const out = d.decode(new Uint8Array([0xe2, 0x96])); // first 2 of 3 bytes of "▛"
    const flushed = d.decode(); // flush — emits replacement char for the incomplete tail
    expect(out).toBe(""); // nothing emitted yet (incomplete)
    expect(flushed.length).toBeGreaterThan(0); // flush emits the replacement char
  });
});
