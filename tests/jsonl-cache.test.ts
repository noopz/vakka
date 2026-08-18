import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJsonlRecordsCached, _clearJsonlCache } from "../src/manager/jsonl-cache.js";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "vakka-jsonl-cache-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => _clearJsonlCache());

function write(name: string, lines: object[]): string {
  const p = join(dir, name);
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return p;
}

describe("readJsonlRecordsCached", () => {
  test("parses records and serves the SAME array on an unchanged file (cache hit)", () => {
    const p = write("a.jsonl", [{ type: "user" }, { type: "assistant" }]);
    const first = readJsonlRecordsCached(p);
    const second = readJsonlRecordsCached(p);
    expect(first).toHaveLength(2);
    expect(second).toBe(first); // identity = cache hit, no re-parse
  });

  test("invalidates when the file changes (mtime/size)", () => {
    const p = write("b.jsonl", [{ n: 1 }]);
    const first = readJsonlRecordsCached(p);
    expect(first).toHaveLength(1);
    write("b.jsonl", [{ n: 1 }, { n: 2 }, { n: 3 }]);
    // force mtime forward — fs mtime resolution can be coarse
    const future = new Date(Date.now() + 5000);
    utimesSync(p, future, future);
    const second = readJsonlRecordsCached(p);
    expect(second).toHaveLength(3);
    expect(second).not.toBe(first);
  });

  test("returns null for a missing file (and drops any stale entry)", () => {
    const p = write("c.jsonl", [{ n: 1 }]);
    expect(readJsonlRecordsCached(p)).toHaveLength(1);
    rmSync(p);
    expect(readJsonlRecordsCached(p)).toBeNull();
  });

  test("skips malformed lines (shared parseJsonLines policy)", () => {
    const p = join(dir, "d.jsonl");
    writeFileSync(p, '{"ok":1}\nnot-json\n{"ok":2}\n{"partial":');
    const records = readJsonlRecordsCached(p);
    expect(records).toHaveLength(2);
  });

  test("evicts the oldest entry past the cap (bounded memory)", () => {
    // cap is 64 — fill 65 files, then re-read the first: it must re-parse
    // (identity changes) because it was evicted.
    const N = 65;
    const paths: string[] = [];
    for (let i = 0; i < N; i++) paths.push(write(`evict-${i}.jsonl`, [{ i }]));
    const firstBefore = readJsonlRecordsCached(paths[0]);
    for (let i = 1; i < N; i++) readJsonlRecordsCached(paths[i]);
    const firstAfter = readJsonlRecordsCached(paths[0]);
    expect(firstAfter).toHaveLength(1);
    expect(firstAfter).not.toBe(firstBefore); // evicted → fresh parse
  });
});
