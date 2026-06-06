import { describe, expect, test } from "bun:test";
import { resolvePidToSession } from "../src/manager/pty-spawn.js";
import { initDatabase } from "../src/db/schema.js";
import { upsertProject, createSession, updateSessionPid } from "../src/db/queries.js";

describe("resolvePidToSession", () => {
  test("maps a live pty-spawned PID to its session id via DB", () => {
    const db = initDatabase(":memory:");
    upsertProject(db, { path: "/tmp/p", name: "p" });
    createSession(db, {
      id: "sess-x",
      project_path: "/tmp/p",
      model: "opus",
      control_mode: "pty-spawned",
    });
    updateSessionPid(db, "sess-x", 54321);
    expect(resolvePidToSession(db, 54321)).toBe("sess-x");
  });
  test("returns null for unknown pid", () => {
    const db = initDatabase(":memory:");
    expect(resolvePidToSession(db, 99999)).toBeNull();
  });
  test("does not match a non-pty-spawned session with the same pid", () => {
    const db = initDatabase(":memory:");
    upsertProject(db, { path: "/tmp/p", name: "p" });
    createSession(db, {
      id: "wrap1",
      project_path: "/tmp/p",
      model: "opus",
      control_mode: "sdk-wrapper",
    });
    updateSessionPid(db, "wrap1", 4242);
    expect(resolvePidToSession(db, 4242)).toBeNull();
  });
});
