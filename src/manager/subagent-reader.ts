// Read Claude Code's per-session Task subagent transcripts.
//
// Layout (mirrors external-transcripts' projectsRoot seam):
//   <projectsRoot>/<projectKey>/<sessionId>/subagents/agent-<agentId>.jsonl
//
// Each subagent file is self-describing: it carries agentId + sessionId
// (= parent) + isSidechain:true, its FIRST user record is the task prompt, and
// its LAST pure-text assistant record is the final report. We summarize cheaply
// for the list and decode the full transcript lazily (reusing decodeTranscript).
import { readFile, readdir, stat } from "node:fs/promises";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { NormalizedMessage } from "../shared/message-types.js";
import type { SubagentSummary } from "../shared/background-task-types.js";
import { parseJsonLines } from "../shared/jsonl.js";
import { cleanUserText } from "./external-transcripts.js";
import { decodeTranscript } from "./transcript-decoder.js";

interface Opts {
  /** Override `~/.claude/projects` for testing. */
  projectsRoot?: string;
}

const AGENT_FILE_RE = /^agent-([0-9a-f]+)\.jsonl$/;

function subagentsDir(projectsRoot: string, projectKey: string, sessionId: string): string {
  return join(projectsRoot, projectKey, sessionId, "subagents");
}

// First user message = the Task prompt. Routed through cleanUserText (same
// cleaning the session-list previews use) so XML-ish wrappers like
// <system-reminder> don't render raw in the task tree title, and capped the
// same way (200 chars).
function firstUserText(records: any[]): string | null {
  for (const r of records) {
    if (r?.type !== "user") continue;
    const c = r.message?.content;
    if (typeof c === "string" && c.trim()) return cleanUserText(c);
    if (Array.isArray(c)) {
      const t = c
        .filter((b: any) => b?.type === "text")
        .map((b: any) => b.text)
        .join(" ")
        .trim();
      if (t) return cleanUserText(t);
    }
  }
  return null;
}

function lastAssistantText(records: any[]): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r?.type !== "assistant") continue;
    const c = r.message?.content;
    if (!Array.isArray(c)) continue;
    const t = c
      .filter((b: any) => b?.type === "text")
      .map((b: any) => b.text)
      .join(" ")
      .trim();
    if (t) return t;
  }
  return null;
}

function countToolUses(records: any[]): number {
  let n = 0;
  for (const r of records) {
    if (r?.type !== "assistant") continue;
    const c = r.message?.content;
    if (!Array.isArray(c)) continue;
    for (const b of c) if (b?.type === "tool_use") n++;
  }
  return n;
}

function endsWithText(records: any[]): boolean {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r?.type !== "user" && r?.type !== "assistant") continue;
    if (r.type !== "assistant") return false;
    const c = r.message?.content;
    return Array.isArray(c) && c.every((b: any) => b?.type === "text");
  }
  return false;
}

// First record with a parseable timestamp = the agent's start (epoch ms).
function firstTs(records: any[]): number | null {
  for (const r of records) {
    const t = r?.timestamp;
    if (typeof t === "string") {
      const n = Date.parse(t);
      if (!Number.isNaN(n)) return n;
    }
  }
  return null;
}

// Last assistant record carrying a model id — the model the agent ran on.
function lastModel(records: any[]): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const m = records[i]?.message?.model;
    if (typeof m === "string") return m;
  }
  return null;
}

// The agent-*.meta.json sidecar (written by CC alongside the jsonl) carries the
// spawn metadata the transcript itself doesn't. Absent/unparseable → all null.
function readMeta(metaPath: string): {
  agentType: string | null;
  parentAgentId: string | null;
  toolUseId: string | null;
} {
  try {
    const m = JSON.parse(readFileSync(metaPath, "utf8"));
    return {
      agentType: m?.agentType ?? null,
      parentAgentId: m?.parentAgentId ?? null,
      toolUseId: m?.toolUseId ?? null,
    };
  } catch {
    return { agentType: null, parentAgentId: null, toolUseId: null };
  }
}

// statSync(path).mtimeMs, or 0 when the file is absent (meta.json is optional).
function safeStatMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

// A finished subagent's jsonl never changes again, but the live poll re-lists
// every file every few seconds. Cache summaries by file path + mtime so a busy
// session that has accumulated dozens of (mostly done) subagents only re-reads
// the handful that actually changed — the rest are a cheap stat() + cache hit.
// A hit is valid only when BOTH the jsonl mtime AND the meta.json mtime match:
// the sidecar can land/change after the jsonl, so keying on jsonl alone would
// serve stale metadata. Mirrors external-transcripts' previewCache.
// Bounded LRU (delete+set recency like jsonl-cache): a long-lived web process
// watching many sessions would otherwise grow this map without limit. Entries
// are (jsonl mtime + meta mtime) validated on read, so a bounded cap can't serve
// stale data. finalReport is capped at store time (§4a) so a huge final report
// isn't retained in full behind the tree/inspector preview.
const SUMMARY_CACHE_MAX = 512;
const FINAL_REPORT_MAX = 500;
const summaryCache = new Map<string, { mtimeMs: number; metaMtimeMs: number; summary: SubagentSummary }>();

function summarize(
  agentId: string,
  mtimeMs: number,
  records: any[],
  meta: { agentType: string | null; parentAgentId: string | null; toolUseId: string | null },
  runId: string | null,
): SubagentSummary {
  const finalReport = lastAssistantText(records);
  return {
    agentId,
    taskPrompt: firstUserText(records),
    // Cap at store time so the cache never retains a multi-KB report — the
    // full transcript is fetched lazily via decodeSubagent.
    finalReport: finalReport == null ? null : finalReport.slice(0, FINAL_REPORT_MAX),
    toolUseCount: countToolUses(records),
    mtimeMs,
    endsWithText: endsWithText(records),
    agentType: meta.agentType,
    parentAgentId: meta.parentAgentId,
    toolUseId: meta.toolUseId,
    startedAt: firstTs(records),
    model: lastModel(records),
    runId,
  };
}

// Enumerate agent-*.jsonl files under a subagents dir, INCLUDING those a Workflow
// run stores one level deeper at subagents/workflows/<runDir>/. Without the
// workflows descent, a session whose only agents are workflow agents lists as
// empty — invisible in vakka (and the A2 fix keeps them out of the chat too).
// `workflows` is the only subdirectory CC writes under subagents/, and runs are
// exactly one level deep, so this is a bounded two-level walk, not open recursion.
// journal.jsonl and agent-*.meta.json are ignored (the regex requires agent-*.jsonl).
async function collectAgentFiles(
  dir: string,
): Promise<Array<{ agentId: string; path: string; runId: string | null }>> {
  const out: Array<{ agentId: string; path: string; runId: string | null }> = [];
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const m = AGENT_FILE_RE.exec(name);
    if (m) {
      out.push({ agentId: m[1], path: join(dir, name), runId: null });
      continue;
    }
    if (name !== "workflows") continue;
    let runs: string[];
    try {
      runs = await readdir(join(dir, name));
    } catch {
      continue;
    }
    for (const run of runs) {
      const runDir = join(dir, name, run);
      let inner: string[];
      try {
        inner = await readdir(runDir);
      } catch {
        continue; // a stray file (not a run dir) — skip
      }
      for (const f of inner) {
        const mm = AGENT_FILE_RE.exec(f);
        // The <run> dir name is the workflow runId these agents belong to.
        if (mm) out.push({ agentId: mm[1], path: join(runDir, f), runId: run });
      }
    }
  }
  return out;
}

export async function listSubagents(
  sessionId: string,
  projectKey: string,
  opts: Opts = {},
): Promise<SubagentSummary[]> {
  const root = opts.projectsRoot ?? join(homedir(), ".claude/projects");
  const dir = subagentsDir(root, projectKey, sessionId);
  const files = await collectAgentFiles(dir);
  const out: SubagentSummary[] = [];
  for (const { agentId, path: full, runId } of files) {
    try {
      const st = await stat(full);
      // The sidecar sits next to the jsonl: agent-<id>.jsonl → agent-<id>.meta.json.
      const metaPath = full.replace(/\.jsonl$/, ".meta.json");
      const metaMtimeMs = safeStatMs(metaPath);
      const cached = summaryCache.get(full);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.metaMtimeMs === metaMtimeMs) {
        summaryCache.delete(full);
        summaryCache.set(full, cached); // refresh recency
        out.push(cached.summary);
        continue;
      }
      const text = await readFile(full, "utf8");
      const summary = summarize(agentId, st.mtimeMs, parseJsonLines(text), readMeta(metaPath), runId);
      summaryCache.delete(full);
      summaryCache.set(full, { mtimeMs: st.mtimeMs, metaMtimeMs, summary });
      if (summaryCache.size > SUMMARY_CACHE_MAX) {
        const oldest = summaryCache.keys().next().value;
        if (oldest !== undefined) summaryCache.delete(oldest);
      }
      out.push(summary);
    } catch {
      // unreadable file — skip
    }
  }
  out.sort((a, b) => a.mtimeMs - b.mtimeMs);
  return out;
}

// Test seam.
export function _clearSubagentCache(): void {
  summaryCache.clear();
}

export async function decodeSubagent(
  sessionId: string,
  projectKey: string,
  agentId: string,
  opts: Opts = {},
): Promise<NormalizedMessage[]> {
  const root = opts.projectsRoot ?? join(homedir(), ".claude/projects");
  const dir = subagentsDir(root, projectKey, sessionId);
  // Fast path: top-level agent file. Fall back to the workflow run dirs so a
  // workflow-nested agent can be drilled into by id (same discovery as listing).
  let full = join(dir, `agent-${agentId}.jsonl`);
  try {
    await stat(full);
  } catch {
    const found = (await collectAgentFiles(dir)).find((f) => f.agentId === agentId);
    if (!found) return [];
    full = found.path;
  }
  let text: string;
  try {
    text = await readFile(full, "utf8");
  } catch {
    return [];
  }
  return decodeTranscript(parseJsonLines(text), `${sessionId}:${agentId}`);
}
