// wf.json is 80-100KB plain JSON rewritten WHOLE at completion; a mid-write read
// yields truncated JSON. Keep the last successfully-parsed value rather than
// throwing/evicting. Separate from jsonl-cache (whose 8-entry LRU is shared with
// multi-MB transcripts) to avoid eviction storms.
import { readFileSync, statSync } from "node:fs";

interface Entry {
  mtimeMs: number;
  size: number;
  value: unknown;
}
const cache = new Map<string, Entry>();

export function readWfJsonCached<T = unknown>(path: string): T | null {
  let st: { mtimeMs: number; size: number };
  try {
    st = statSync(path);
  } catch {
    cache.delete(path);
    return null;
  }
  const hit = cache.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value as T;
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value as T;
  } catch {
    return (hit?.value as T) ?? null; // keep-last-good on parse failure
  }
}

export function _clearWfJsonCache(): void {
  cache.clear();
}
