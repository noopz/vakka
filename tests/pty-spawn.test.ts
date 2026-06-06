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
});
