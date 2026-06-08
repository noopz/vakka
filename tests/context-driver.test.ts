import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { contextPublishDecision } from "../src/manager/context-driver.js";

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
