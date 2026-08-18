import { describe, expect, test } from "bun:test";
import { buildPtyClaudeArgs } from "../src/manager/pty-spawn.js";

describe("buildPtyClaudeArgs", () => {
  test("base args: just claude, no --remote-control", () => {
    const { cmd, env } = buildPtyClaudeArgs({
      projectPath: "/p",
      preloadPath: "/x/cc-pty-preload.js",
    });
    expect(cmd).toEqual(["claude"]);
    expect(env.BUN_OPTIONS).toBe("--preload /x/cc-pty-preload.js");
    expect(env.TERM).toBe("xterm-256color");
  });
  test("resume + fork flags", () => {
    const { cmd } = buildPtyClaudeArgs({
      projectPath: "/p",
      preloadPath: "/x/p.js",
      resumeSessionId: "abc",
      forkSession: true,
    });
    expect(cmd).toEqual(["claude", "--resume", "abc", "--fork-session"]);
  });
  test("does NOT contain --remote-control", () => {
    const { cmd } = buildPtyClaudeArgs({
      projectPath: "/p",
      preloadPath: "/x/p.js",
      resumeSessionId: "abc",
    });
    expect(cmd).not.toContain("--remote-control");
  });
  test("strips leaked parent-session identity so the spawn is a top-level session", () => {
    // Simulate a manager launched from inside a Claude Code session: process.env
    // carries the parent's identity markers. If they leak into the spawned
    // claude it behaves as a child session and never writes its pid manifest
    // (→ sdk_session_id never lands → resume/background-tasks/agent-graph dead).
    const prev = { ...process.env };
    process.env.CLAUDE_CODE_SESSION_ID = "parent-abc";
    process.env.CLAUDE_CODE_CHILD_SESSION = "1";
    process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
    process.env.CLAUDECODE = "1";
    try {
      const { env } = buildPtyClaudeArgs({ projectPath: "/p", preloadPath: "/x/p.js" });
      expect(env.CLAUDE_CODE_SESSION_ID).toBeUndefined();
      expect(env.CLAUDE_CODE_CHILD_SESSION).toBeUndefined();
      expect(env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
      expect(env.CLAUDECODE).toBeUndefined();
      // The preload tap + terminal type must still be set.
      expect(env.BUN_OPTIONS).toBe("--preload /x/p.js");
    } finally {
      // Restore env (delete keys the test added that weren't there before).
      for (const k of ["CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_ENTRYPOINT", "CLAUDECODE"]) {
        if (!(k in prev)) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });
});
