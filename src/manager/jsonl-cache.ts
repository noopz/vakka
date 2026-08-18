// mtime+size-keyed cache of parsed jsonl records per transcript file.
//
// The transcript route (2s poll) and background-tasks route (4s poll) each
// re-read and re-JSON.parsed the ENTIRE parent jsonl synchronously on every
// tick — on a multi-MB transcript that's full-file parses dozens of times a
// minute per open tab, on the single-threaded web process, ~99% of which
// recomputed an unchanged result. Same pattern as subagent-reader's
// summaryCache / external-transcripts' previewCache, applied to whole-file
// record arrays.
//
// Consumers MUST NOT mutate the returned array (it's shared across requests).
import { readFileSync, statSync } from "node:fs";
import { parseJsonLines } from "../shared/jsonl.js";

interface Entry {
  mtimeMs: number;
  size: number;
  records: any[];
}

// Bounded: parsed record arrays for big transcripts are memory-heavy; only the
// handful of files under active polling benefit from caching. Map iteration
// order = insertion order → cheap LRU-ish eviction of the oldest entry.
// 8 thrashed once agent-graph (parent jsonl) + subagent summaries + transcripts
// began sharing this cache; 64 fits the working set. Entries are mtime+size
// validated on every read, so a larger cap can never serve stale data.
const MAX_ENTRIES = 64;
const cache = new Map<string, Entry>();

export function readJsonlRecordsCached(filePath: string): any[] | null {
  let st: { mtimeMs: number; size: number };
  try {
    st = statSync(filePath);
  } catch {
    cache.delete(filePath);
    return null; // file gone
  }
  const hit = cache.get(filePath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    // refresh recency (delete+set moves to the back of insertion order)
    cache.delete(filePath);
    cache.set(filePath, hit);
    return hit.records;
  }
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  const records = parseJsonLines(text);
  cache.delete(filePath);
  cache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, records });
  if (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return records;
}

// Test seam.
export function _clearJsonlCache(): void {
  cache.clear();
}
