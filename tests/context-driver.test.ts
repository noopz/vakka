import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { contextPublishDecision, captureSince } from "../src/manager/context-driver.js";

const FIXTURE = readFileSync(join(import.meta.dir, "fixtures", "context-render.raw"), "utf8");

describe("contextPublishDecision", () => {
  test("good render → parsed context + commands, no fallback", () => {
    const d = contextPublishDecision(FIXTURE, null);
    expect(d.context).not.toBeNull();
    expect(d.context!.maxTokens).toBe(200000);
    expect(d.commands.length).toBeGreaterThan(10);
    expect(d.usedFallback).toBe(false);
  });
  test("unparseable + usage → fallback gauge, no commands", () => {
    const d = contextPublishDecision("garbage", { input_tokens: 1000, cache_read_input_tokens: 5000, cache_creation_input_tokens: 2000, model: "claude-opus-4-8" });
    expect(d.usedFallback).toBe(true);
    expect(d.context!.totalTokens).toBe(8000);
    expect(d.context!.maxTokens).toBe(200000);
    expect(d.commands).toEqual([]);
  });
  test("unparseable + no usage → null context, no throw", () => {
    const d = contextPublishDecision("garbage", null);
    expect(d.context).toBeNull();
    expect(d.commands).toEqual([]);
  });
});

describe("captureSince (trim-robust buffer diff)", () => {
  test("simple append: after starts with before", () => {
    expect(captureSince("hello", "helloRENDER")).toBe("RENDER");
  });
  test("empty before → whole after", () => {
    expect(captureSince("", "RENDER")).toBe("RENDER");
  });
  test("front trimmed away: anchors on before's tail (the bug fix)", () => {
    // Real trim: before is long; the rolling buffer trimmed its front, so
    // `after` = (a suffix of `before`, which still contains before's tail) +
    // the new render. Length-based slicing would grab the wrong region here;
    // content-anchoring on before's tail recovers exactly the new render.
    const before = "OLD".repeat(200) + "RECOGNIZABLE_TAIL_CONTENT_THAT_SURVIVES_THE_TRIM";
    const after = before.slice(120) + "THE_CONTEXT_RENDER"; // front 120 chars trimmed
    expect(captureSince(before, after)).toBe("THE_CONTEXT_RENDER");
  });
  test("no overlap (heavy trim) → returns all of after as best guess", () => {
    expect(captureSince("completely-gone", "fresh-render-only")).toBe("fresh-render-only");
  });
});
