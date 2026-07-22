// Read a Workflow run's on-disk artifacts. See
// internal design notes §3-§4.
//
// Layout (mirrors subagent-reader's projectsRoot seam):
//   <projectsRoot>/<key>/<session>/workflows/scripts/<name>-<runId>.js  (plan)
//   <projectsRoot>/<key>/<session>/workflows/<runId>.json               (post-hoc)
//   <projectsRoot>/<key>/<session>/subagents/workflows/<runId>/journal.jsonl (live)
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { WorkflowPhase } from "../shared/agent-graph-types.js";
import { parseJsonLines } from "../shared/jsonl.js";
import { readWfJsonCached } from "./wf-json-cache.js";

interface Opts {
  projectsRoot?: string;
}
const root = (o: Opts) => o.projectsRoot ?? join(homedir(), ".claude/projects");

function scriptsDir(o: Opts, key: string, session: string): string {
  return join(root(o), key, session, "workflows", "scripts");
}

// Slice out the `phases: [ ... ]` array literal from meta and pull each
// { title, detail } via quote-aware bracket matching. NEVER eval — scripts are
// model-generated; a plain regex dies on an apostrophe or a nested `[`.
// A workflow script is written once and never changes; the live rebuild poll
// re-parsed it (readdir + readFile + balanced scan) every tick. Cache by the
// script file's mtime so an unchanged plan is a cheap stat() + hit.
const planCache = new Map<string, { mtimeMs: number; plan: WorkflowPhase[] | null }>();

export function readWorkflowPlan(
  session: string,
  key: string,
  runId: string,
  o: Opts = {},
): WorkflowPhase[] | null {
  let filePath: string;
  let mtimeMs: number;
  try {
    const dir = scriptsDir(o, key, session);
    const file = readdirSync(dir).find((n) => n.endsWith(`-${runId}.js`));
    if (!file) return null;
    filePath = join(dir, file);
    mtimeMs = statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
  const cached = planCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs) return cached.plan;

  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  // Anchor the `phases:` scan on the `meta` object so a "phases:" substring
  // inside an EARLIER string literal (e.g. prose in a description) can't be
  // mistaken for the plan array. Fall back to offset 0 if no meta anchor.
  const metaMatch = /export\s+const\s+meta\b/.exec(text) ?? /\bmeta\s*[:=]/.exec(text);
  const arr = sliceBalanced(text, "phases:", metaMatch ? metaMatch.index : 0);
  let plan: WorkflowPhase[] | null = null;
  if (arr) {
    const phases: WorkflowPhase[] = [];
    for (const obj of splitTopLevelObjects(arr)) {
      const title = strField(obj, "title");
      if (title == null) continue;
      phases.push({ index: phases.length, title, detail: strField(obj, "detail") ?? "" });
    }
    plan = phases.length ? phases : null;
  }
  planCache.set(filePath, { mtimeMs, plan });
  return plan;
}

// Test seam.
export function _clearWorkflowPlanCache(): void {
  planCache.clear();
}

// Return the text inside the [...] that follows `key` at or after `from`,
// respecting quotes/nesting.
function sliceBalanced(text: string, key: string, from = 0): string | null {
  const at = text.indexOf(key, from);
  if (at < 0) return null;
  const open = text.indexOf("[", at);
  if (open < 0) return null;
  let depth = 0;
  let q: string | null = null;
  let esc = false;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (q) {
      if (c === "\\") esc = true;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      q = c;
      continue;
    }
    if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return null;
}

// Split a `[...]` body into top-level `{...}` object substrings (quote/nest aware).
function splitTopLevelObjects(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let q: string | null = null;
  let esc = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (q) {
      if (c === "\\") esc = true;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      q = c;
      continue;
    }
    if (c === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (c === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        out.push(body.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return out;
}

export interface JournalEvent {
  type: "started" | "result";
  agentId: string;
}
export interface JournalState {
  started: Set<string>;
  finished: Set<string>;
  // Ordered start/result events, preserved in on-disk (append) order. The
  // monotonic phase pointer (spec §3) needs this ordering — folding into sets
  // alone loses the burst boundaries the rule keys on.
  events: JournalEvent[];
}

// Tail the live workflow journal. journal.jsonl is written in append order, so
// `events` preserves that; `started`/`finished` are convenience folds.
// Degrades to empty on a missing/unreadable file (no throw).
export function readWorkflowJournal(
  session: string,
  key: string,
  runId: string,
  o: Opts = {},
): JournalState {
  const started = new Set<string>();
  const finished = new Set<string>();
  const events: JournalEvent[] = [];
  let text: string;
  try {
    text = readFileSync(
      join(root(o), key, session, "subagents", "workflows", runId, "journal.jsonl"),
      "utf8",
    );
  } catch {
    return { started, finished, events };
  }
  for (const r of parseJsonLines(text) as Array<{ type?: string; agentId?: string }>) {
    if (!r?.agentId) continue;
    if (r.type === "started") {
      started.add(r.agentId);
      events.push({ type: "started", agentId: r.agentId });
    } else if (r.type === "result") {
      finished.add(r.agentId);
      events.push({ type: "result", agentId: r.agentId });
    }
  }
  return { started, finished, events };
}

export interface WorkflowAgentRow {
  agentId: string;
  phaseIndex: number | null;
  model: string | null;
  state: string | null;
  tokens: number | null;
  toolCalls: number | null;
  durationMs: number | null;
  label: string | null;
}
export interface WorkflowSnapshot {
  status: string | null;
  phases: WorkflowPhase[];
  agents: WorkflowAgentRow[];
}

// Post-hoc read of workflows/<runId>.json (keep-last-good cached). Pulls only the
// workflow_agent rows out of workflowProgress and the phases array; degrades to
// null when the file is absent.
export function readWorkflowSnapshot(
  session: string,
  key: string,
  runId: string,
  o: Opts = {},
): WorkflowSnapshot | null {
  const path = join(root(o), key, session, "workflows", `${runId}.json`);
  const raw = readWfJsonCached<any>(path);
  if (!raw) return null;
  const progress: any[] = Array.isArray(raw.workflowProgress) ? raw.workflowProgress : [];
  const agents: WorkflowAgentRow[] = progress
    .filter((e) => e?.type === "workflow_agent" && typeof e.agentId === "string")
    .map((e) => ({
      agentId: e.agentId,
      phaseIndex: typeof e.phaseIndex === "number" ? e.phaseIndex : null,
      model: typeof e.model === "string" ? e.model : null,
      state: typeof e.state === "string" ? e.state : null,
      tokens: typeof e.tokens === "number" ? e.tokens : null,
      toolCalls: typeof e.toolCalls === "number" ? e.toolCalls : null,
      durationMs: typeof e.durationMs === "number" ? e.durationMs : null,
      label: typeof e.label === "string" ? e.label : null,
    }));
  const phases: WorkflowPhase[] = Array.isArray(raw.phases)
    ? raw.phases.map((p: any, i: number) => ({
        index: i,
        title: String(p?.title ?? `Phase ${i + 1}`),
        detail: String(p?.detail ?? ""),
      }))
    : [];
  return { status: typeof raw.status === "string" ? raw.status : null, phases, agents };
}

// Extract a single/double/backtick-quoted string value for `field` in an object literal.
function strField(obj: string, field: string): string | null {
  const re = new RegExp(`${field}\\s*:\\s*(['"\`])`);
  const m = re.exec(obj);
  if (!m) return null;
  const q = m[1];
  let out = "";
  let esc = false;
  for (let i = m.index + m[0].length; i < obj.length; i++) {
    const c = obj[i];
    if (esc) {
      out += c;
      esc = false;
      continue;
    }
    if (c === "\\") {
      esc = true;
      continue;
    }
    if (c === q) return out;
    out += c;
  }
  return null;
}
