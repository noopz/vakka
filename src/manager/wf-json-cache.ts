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
// Bounded: each wf.json is 80-100KB of raw JSON (scripts + results included), so
// an unbounded map grows without limit across a long-lived web process. Map
// iteration order = insertion order → evict the oldest. mtime+size validated on
// read, so a bounded cap never serves stale data. delete+set on hit refreshes
// recency so the actively-polled runs survive eviction.
const MAX_ENTRIES = 32;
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
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    cache.delete(path);
    cache.set(path, hit); // refresh recency
    return hit.value as T;
  }
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    cache.delete(path);
    cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, value });
    if (cache.size > MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return value as T;
  } catch {
    return (hit?.value as T) ?? null; // keep-last-good on parse failure
  }
}

export function _clearWfJsonCache(): void {
  cache.clear();
}
