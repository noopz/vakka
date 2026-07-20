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

// A finished subagent's jsonl never changes again, but the live poll re-lists
// every file every few seconds. Cache summaries by file path + mtime so a busy
// session that has accumulated dozens of (mostly done) subagents only re-reads
// the handful that actually changed — the rest are a cheap stat() + cache hit.
// Mirrors external-transcripts' previewCache.
const summaryCache = new Map<string, { mtimeMs: number; summary: SubagentSummary }>();

function summarize(agentId: string, mtimeMs: number, records: any[]): SubagentSummary {
  return {
    agentId,
    taskPrompt: firstUserText(records),
    finalReport: lastAssistantText(records),
    toolUseCount: countToolUses(records),
    mtimeMs,
    endsWithText: endsWithText(records),
  };
}

export async function listSubagents(
  sessionId: string,
  projectKey: string,
  opts: Opts = {},
): Promise<SubagentSummary[]> {
  const root = opts.projectsRoot ?? join(homedir(), ".claude/projects");
  const dir = subagentsDir(root, projectKey, sessionId);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: SubagentSummary[] = [];
  for (const name of names) {
    const m = AGENT_FILE_RE.exec(name);
    if (!m) continue;
    const full = join(dir, name);
    try {
      const st = await stat(full);
      const cached = summaryCache.get(full);
      if (cached && cached.mtimeMs === st.mtimeMs) {
        out.push(cached.summary);
        continue;
      }
      const text = await readFile(full, "utf8");
      const summary = summarize(m[1], st.mtimeMs, parseJsonLines(text));
      summaryCache.set(full, { mtimeMs: st.mtimeMs, summary });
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
  const full = join(dir, `agent-${agentId}.jsonl`);
  let text: string;
  try {
    text = await readFile(full, "utf8");
  } catch {
    return [];
  }
  return decodeTranscript(parseJsonLines(text), `${sessionId}:${agentId}`);
}
