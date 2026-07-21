import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWfJsonCached, _clearWfJsonCache } from "../src/manager/wf-json-cache.js";

describe("readWfJsonCached", () => {
  test("parses valid json; serves last-good on a mid-write truncated read", () => {
    _clearWfJsonCache();
    const dir = mkdtempSync(join(tmpdir(), "vakka-wfc-"));
    const f = join(dir, "wf.json");
    writeFileSync(f, JSON.stringify({ status: "completed", agentCount: 3 }));
    expect(readWfJsonCached<{ status: string }>(f)?.status).toBe("completed");
    // truncated (mid-write) → JSON.parse throws → keep-last-good
    writeFileSync(f, '{"status":"comple');
    expect(readWfJsonCached<{ status: string }>(f)?.status).toBe("completed");
    rmSync(dir, { recursive: true, force: true });
  });

  test("missing file → null", () => {
    _clearWfJsonCache();
    expect(readWfJsonCached("/no/such.json")).toBeNull();
  });
});
