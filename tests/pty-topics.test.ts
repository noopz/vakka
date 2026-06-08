import { describe, expect, test } from "bun:test";
import { topics, managerTopics } from "../src/shared/mqtt.js";

describe("pty topics", () => {
  test("per-session pty topics", () => {
    const t = topics("sess1");
    expect(t.ptyIn).toBe("vakka/sessions/sess1/pty-in");
    expect(t.ptyOut).toBe("vakka/sessions/sess1/pty-out");
    expect(t.ptyResize).toBe("vakka/sessions/sess1/pty-resize");
  });
  test("manager wildcards include pty-in and pty-resize", () => {
    expect(managerTopics.ptyIn).toBe("vakka/sessions/+/pty-in");
    expect(managerTopics.ptyResize).toBe("vakka/sessions/+/pty-resize");
  });
  test("commands topic (per-session; produced by manager, forwarded by WS — not a managerTopics wildcard)", () => {
    expect(topics("s1").commands).toBe("vakka/sessions/s1/commands");
  });
});
