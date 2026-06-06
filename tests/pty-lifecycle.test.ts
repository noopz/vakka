import { describe, expect, test } from "bun:test";
import { initDatabase } from "../src/db/schema.js";
import { upsertProject, createSession, updateSessionPid } from "../src/db/queries.js";
import { reconcileOnStartup } from "../src/manager/reconcile.js";

describe("pty-spawned reconcile", () => {
  test("alive pty-spawned session is NOT put in pending-hello (skipped like rc)", () => {
    const db = initDatabase(":memory:");
    upsertProject(db, { path: "/tmp/p", name: "p" });
    createSession(db, { id: "s1", project_path: "/tmp/p", model: "opus", control_mode: "pty-spawned" });
    updateSessionPid(db, "s1", process.pid); // our own pid → alive
    const { pending } = reconcileOnStartup(db);
    expect(pending.find((s) => s.id === "s1")).toBeUndefined();
  });
});
