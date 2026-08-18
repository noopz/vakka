import { describe, expect, test } from "bun:test";
import { withPtyLock, clearPtyLock } from "../src/manager/pty-lock.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("withPtyLock", () => {
  test("serializes sections on the same session (no interleaving)", async () => {
    const order: string[] = [];
    const a = withPtyLock("s1", async () => {
      order.push("a-start");
      await sleep(40);
      order.push("a-end");
    });
    const b = withPtyLock("s1", async () => {
      order.push("b-start");
      await sleep(5);
      order.push("b-end");
    });
    await Promise.all([a, b]);
    expect(order).toEqual(["a-start", "a-end", "b-start", "b-end"]);
    clearPtyLock("s1");
  });

  test("different sessions run concurrently", async () => {
    const order: string[] = [];
    const a = withPtyLock("sA", async () => {
      order.push("a-start");
      await sleep(40);
      order.push("a-end");
    });
    const b = withPtyLock("sB", async () => {
      order.push("b-start");
      await sleep(5);
      order.push("b-end");
    });
    await Promise.all([a, b]);
    // b (different session) finishes inside a's window
    expect(order).toEqual(["a-start", "b-start", "b-end", "a-end"]);
    clearPtyLock("sA");
    clearPtyLock("sB");
  });

  test("a rejecting section does not wedge the queue", async () => {
    const order: string[] = [];
    const a = withPtyLock("s2", async () => {
      order.push("a");
      throw new Error("boom");
    });
    const b = withPtyLock("s2", async () => {
      order.push("b");
    });
    await expect(a).rejects.toThrow("boom");
    await b;
    expect(order).toEqual(["a", "b"]);
    clearPtyLock("s2");
  });

  test("returns the section's value", async () => {
    const v = await withPtyLock("s3", async () => 42);
    expect(v).toBe(42);
    clearPtyLock("s3");
  });
});
