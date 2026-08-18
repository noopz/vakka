import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awaitPtySdkSessionId } from "../src/manager/pty-spawn.js";

let dir: string;
const never = new Promise<number>(() => {});

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "vakka-manifests-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("awaitPtySdkSessionId", () => {
  test("resolves the manifest sessionId for the matching pid", async () => {
    writeFileSync(
      join(dir, "1234.json"),
      JSON.stringify({ pid: 1234, cwd: "/x", sessionId: "aaaa1111-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
    );
    const id = await awaitPtySdkSessionId(1234, never, { sessionsDir: dir, timeoutMs: 2000, pollMs: 20 });
    expect(id).toBe("aaaa1111-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  });

  test("ignores a stale manifest whose embedded pid mismatches (PID-reuse guard)", async () => {
    // file named 5678.json but body claims a different pid → never matches
    writeFileSync(join(dir, "5678.json"), JSON.stringify({ pid: 9999, cwd: "/x", sessionId: "bbbb..." }));
    const id = await awaitPtySdkSessionId(5678, never, { sessionsDir: dir, timeoutMs: 300, pollMs: 20 });
    expect(id).toBeNull();
  });

  test("waits for sessionId to appear (manifest written without it first)", async () => {
    writeFileSync(join(dir, "4242.json"), JSON.stringify({ pid: 4242, cwd: "/x" }));
    setTimeout(() => {
      writeFileSync(
        join(dir, "4242.json"),
        JSON.stringify({ pid: 4242, cwd: "/x", sessionId: "cccc1111-cccc-4ccc-8ccc-cccccccccccc" }),
      );
    }, 80);
    const id = await awaitPtySdkSessionId(4242, never, { sessionsDir: dir, timeoutMs: 2000, pollMs: 20 });
    expect(id).toBe("cccc1111-cccc-4ccc-8ccc-cccccccccccc");
  });

  test("rejects a same-pid manifest older than the spawn (mtime guard, PID wraparound)", async () => {
    writeFileSync(
      join(dir, "3131.json"),
      JSON.stringify({ pid: 3131, cwd: "/x", sessionId: "dddd1111-dddd-4ddd-8ddd-dddddddddddd" }),
    );
    // minMtimeMs in the future → the just-written manifest is "stale" relative to
    // the spawn, so it must be skipped (this is the reused-PID stale-manifest case).
    const id = await awaitPtySdkSessionId(3131, never, {
      sessionsDir: dir,
      timeoutMs: 200,
      pollMs: 20,
      minMtimeMs: Date.now() + 60_000,
    });
    expect(id).toBeNull();
  });

  test("accepts a manifest written at/after the spawn time (mtime guard)", async () => {
    writeFileSync(
      join(dir, "3232.json"),
      JSON.stringify({ pid: 3232, cwd: "/x", sessionId: "eeee1111-eeee-4eee-8eee-eeeeeeeeeeee" }),
    );
    const id = await awaitPtySdkSessionId(3232, never, {
      sessionsDir: dir,
      timeoutMs: 2000,
      pollMs: 20,
      minMtimeMs: Date.now() - 60_000,
    });
    expect(id).toBe("eeee1111-eeee-4eee-8eee-eeeeeeeeeeee");
  });

  test("returns null when the process exits before a manifest shows up", async () => {
    const exited = Promise.resolve(1);
    const id = await awaitPtySdkSessionId(7777, exited, { sessionsDir: dir, timeoutMs: 2000, pollMs: 20 });
    expect(id).toBeNull();
  });

  test("returns null on timeout", async () => {
    const id = await awaitPtySdkSessionId(8888, never, { sessionsDir: dir, timeoutMs: 100, pollMs: 20 });
    expect(id).toBeNull();
  });
});
