// Read a Workflow run's on-disk artifacts. See
// internal design notes §3-§4.
//
// Layout (mirrors subagent-reader's projectsRoot seam):
//   <projectsRoot>/<key>/<session>/workflows/scripts/<name>-<runId>.js  (plan)
//   <projectsRoot>/<key>/<session>/workflows/<runId>.json               (post-hoc)
//   <projectsRoot>/<key>/<session>/subagents/workflows/<runId>/journal.jsonl (live)
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { WorkflowPhase } from "../shared/agent-graph-types.js";
import { parseJsonLines } from "../shared/jsonl.js";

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
export function readWorkflowPlan(
  session: string,
  key: string,
  runId: string,
  o: Opts = {},
): WorkflowPhase[] | null {
  let text: string;
  try {
    const dir = scriptsDir(o, key, session);
    const file = readdirSync(dir).find((n) => n.endsWith(`-${runId}.js`));
    if (!file) return null;
    text = readFileSync(join(dir, file), "utf8");
  } catch {
    return null;
  }
  const arr = sliceBalanced(text, "phases:");
  if (!arr) return null;
  const phases: WorkflowPhase[] = [];
  for (const obj of splitTopLevelObjects(arr)) {
    const title = strField(obj, "title");
    if (title == null) continue;
    phases.push({ index: phases.length, title, detail: strField(obj, "detail") ?? "" });
  }
  return phases.length ? phases : null;
}

// Return the text inside the [...] that follows `key`, respecting quotes/nesting.
function sliceBalanced(text: string, key: string): string | null {
  const at = text.indexOf(key);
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

export interface JournalState {
  started: Set<string>;
  finished: Set<string>;
}

// Tail the live workflow journal, folding started/result lines into per-agent
// sets. Degrades to empty sets on a missing/unreadable file (no throw).
export function readWorkflowJournal(
  session: string,
  key: string,
  runId: string,
  o: Opts = {},
): JournalState {
  const started = new Set<string>();
  const finished = new Set<string>();
  let text: string;
  try {
    text = readFileSync(
      join(root(o), key, session, "subagents", "workflows", runId, "journal.jsonl"),
      "utf8",
    );
  } catch {
    return { started, finished };
  }
  for (const r of parseJsonLines(text) as Array<{ type?: string; agentId?: string }>) {
    if (!r?.agentId) continue;
    if (r.type === "started") started.add(r.agentId);
    else if (r.type === "result") finished.add(r.agentId);
  }
  return { started, finished };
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
