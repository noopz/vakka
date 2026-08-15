import { describe, expect, test } from "bun:test";
import { contextPublishDecision, captureSince, driveContext, clearContextDriveState } from "../src/manager/context-driver.js";
import { SELF_CHECK_SAMPLE } from "../src/agent/context-parser.js";

// A synthetic render that parses. (Was a captured /context dump — removed
// because a real render embeds the capturing machine's plugins and account.)
const FIXTURE = SELF_CHECK_SAMPLE;

describe("contextPublishDecision", () => {
  test("good render → parsed context + commands, no fallback", () => {
    const d = contextPublishDecision(FIXTURE, null);
    expect(d.context).not.toBeNull();
    expect(d.context!.maxTokens).toBe(200000);
    expect(d.commands.length).toBeGreaterThan(0);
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

describe("driveContext anti-spam (cooldown serves cache, never re-drives the PTY)", () => {
  // Fake PTY deps: a buffer that's already idle (lastDataAt in the past) and
  // returns the synthetic render as its content so a drive parses successfully.
  function makeDeps(writes: string[], published: Array<{ topic: string; payload: string }>) {
    return {
      writeInput: (s: string) => writes.push(s),
      // Idle (>IDLE_MS ago) and the buffer already "contains" the render so the
      // post-inject capture yields the render.
      getPtyState: (_id: string) => ({ buf: FIXTURE, lastDataAt: Date.now() - 5000 }),
      getLastUsage: (_id: string) => undefined,
      publish: (topic: string, payload: string) => published.push({ topic, payload }),
      topicFor: (id: string) => ({ context: `s/${id}/context`, commands: `s/${id}/commands` }),
    };
  }

  test("2nd request within cooldown serves cache and writes NOTHING to the PTY", async () => {
    const sid = "spam-test-session";
    clearContextDriveState(sid);
    const writes1: string[] = [];
    const pub1: Array<{ topic: string; payload: string }> = [];
    // First drive: types "/context" char-by-char + Enter → writes to PTY.
    await driveContext(sid, makeDeps(writes1, pub1));
    expect(writes1.length).toBeGreaterThan(0); // it drove (typed keystrokes)
    expect(pub1.some((p) => p.topic.endsWith("/commands"))).toBe(true); // published

    // Second drive immediately (within COOLDOWN_MS): must NOT touch the PTY,
    // but MUST still publish (served from cache) so the caller isn't left hanging.
    const writes2: string[] = [];
    const pub2: Array<{ topic: string; payload: string }> = [];
    await driveContext(sid, makeDeps(writes2, pub2));
    expect(writes2.length).toBe(0); // PTY NOT driven again — anti-spam
    expect(pub2.some((p) => p.topic.endsWith("/commands"))).toBe(true); // cache served

    clearContextDriveState(sid);
  });

  test("idle at readiness but busy at lock acquire → does NOT type /context (A4)", async () => {
    const sid = "a4-race-session";
    clearContextDriveState(sid);
    const writes: string[] = [];
    const published: Array<{ topic: string; payload: string }> = [];
    // getPtyState returns idle for the lock-free readiness wait, then busy once
    // the lock is held — simulating a chat/card write landing in between. The
    // drive must abort under the lock rather than inject /context mid-turn.
    let calls = 0;
    const deps = {
      writeInput: (s: string) => writes.push(s),
      getPtyState: (_id: string) => {
        calls += 1;
        return calls <= 2
          ? { buf: "", lastDataAt: Date.now() - 5000 } // idle during readiness
          : { buf: "", lastDataAt: Date.now() }; // busy once the lock is held
      },
      getLastUsage: (_id: string) => undefined,
      publish: (topic: string, payload: string) => published.push({ topic, payload }),
      topicFor: (id: string) => ({ context: `s/${id}/context`, commands: `s/${id}/commands` }),
    };
    await driveContext(sid, deps);
    expect(writes).toEqual([]); // never typed /context or Enter or Esc
    clearContextDriveState(sid);
  });
});
