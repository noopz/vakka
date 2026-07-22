// Parse Claude Code's background-task registry: the <task-notification> blocks
// it flushes into the parent jsonl, and the /tmp task registry that holds
// background-bash stdout and per-subagent symlinks.
//
// Conventions (verified against a real session):
//   - task-id starting with "a" = Task subagent (registry entry is a symlink
//     into <key>/<sessionId>/subagents/agent-*.jsonl)
//   - task-id starting with "b" = background bash (registry entry is a regular
//     .output file holding stdout)
//   - the registry dir lives at <tmpRoot>/<projectKey>/<runner>/tasks/, where
//     <runner> != sessionId — so it must be discovered by resolving a symlink
//     back into this session's subagents dir.
import { readdirSync, lstatSync, statSync, readlinkSync, existsSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import type { TaskNotification, BashTask, BackgroundTaskStatus } from "../shared/background-task-types.js";

const TMP_ROOT_DEFAULT = "/private/tmp/claude-501";

interface DiscoverOpts {
  projectsRoot: string;
  tmpRoot?: string;
}

function tag(block: string, name: string): string | null {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block);
  return m ? m[1] : null;
}

function asStatus(s: string | null): BackgroundTaskStatus | null {
  if (s === "completed" || s === "failed" || s === "killed" || s === "running") return s;
  if (s === "stopped") return "killed"; // CC 2.1.207 TaskStop reports "stopped"
  return null;
}

/** Pull every <task-notification> block out of parent jsonl records. */
export function parseTaskNotifications(records: any[]): Map<string, TaskNotification> {
  const map = new Map<string, TaskNotification>();
  for (const r of records) {
    const content =
      typeof r?.content === "string"
        ? r.content
        : typeof r?.message?.content === "string"
          ? r.message.content
          : null;
    if (!content?.includes("<task-notification>")) continue;
    const blocks = content.match(/<task-notification>[\s\S]*?<\/task-notification>/g) ?? [];
    for (const block of blocks) {
      const taskId = tag(block, "task-id")?.trim();
      const status = asStatus(tag(block, "status")?.trim() ?? null);
      if (!taskId || !status) continue; // malformed → skip
      let usage: TaskNotification["usage"] = null;
      const usageBlock = tag(block, "usage");
      if (usageBlock) {
        // A MISSING sub-tag must yield null usage, not a fabricated zero —
        // Number("") is 0 (finite), so parse each tag to null when absent.
        const num = (name: string): number | null => {
          const raw = tag(usageBlock, name)?.trim();
          if (!raw) return null;
          const n = Number(raw);
          return Number.isFinite(n) ? n : null;
        };
        const tokens = num("subagent_tokens");
        const toolUses = num("tool_uses");
        const durationMs = num("duration_ms");
        if (tokens !== null && toolUses !== null && durationMs !== null) {
          usage = { tokens, toolUses, durationMs };
        }
      }
      map.set(taskId, {
        taskId,
        toolUseId: tag(block, "tool-use-id")?.trim() ?? null,
        status,
        summary: tag(block, "summary")?.trim() ?? null,
        result: tag(block, "result")?.trim() ?? null,
        usage,
      });
    }
  }
  return map;
}

// The resolved tasks dir is constant for a session's lifetime, but discovery
// is a readdir+lstat+readlink walk over every runner dir — re-run every 4s by
// the background-tasks poll and again by every bash-task fetch. Memoize per
// (session, projectKey); validate hits with one existsSync (registry cleared
// on reboot / tmp clean).
const tasksDirMemo = new Map<string, string>();

/** Find the tmp tasks dir whose a* symlinks resolve into this session's subagents dir. */
export function discoverTasksDir(
  sessionId: string,
  projectKey: string,
  opts: DiscoverOpts,
): string | null {
  const tmpRoot = opts.tmpRoot ?? TMP_ROOT_DEFAULT;
  // Key on tmpRoot too: discovery walks <tmpRoot>/<key>/*, so a different
  // tmpRoot is a different lookup — omitting it lets one tmpRoot's result
  // shadow another's (in prod tmpRoot is constant, but tests vary it).
  const memoKey = `${tmpRoot}:${projectKey}:${sessionId}`;
  const memo = tasksDirMemo.get(memoKey);
  if (memo) {
    if (existsSync(memo)) return memo;
    tasksDirMemo.delete(memoKey);
  }
  const projTmp = join(tmpRoot, projectKey);

  // Newer claude: the runner dir IS the session id, so the registry lives at
  // <tmpRoot>/<projectKey>/<sessionId>/tasks. Prefer this direct path. It also
  // fixes discovery for a session that has only background bash (b*) and no Task
  // subagent yet — the symlink walk below needs an a* symlink to correlate a
  // runner back to the session, so a bash-only session was previously invisible.
  const direct = join(projTmp, sessionId, "tasks");
  if (existsSync(direct)) {
    tasksDirMemo.set(memoKey, direct);
    return direct;
  }

  // Fallback (older claude): runner id != session id — correlate by resolving an
  // a* subagent symlink back into this session's subagents dir.
  const wantPrefix = resolve(join(opts.projectsRoot, projectKey, sessionId, "subagents"));
  let runners: string[];
  try {
    runners = readdirSync(projTmp);
  } catch {
    return null;
  }
  for (const runner of runners) {
    const tasksDir = join(projTmp, runner, "tasks");
    let entries: string[];
    try {
      entries = readdirSync(tasksDir);
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = join(tasksDir, e);
      let isLink = false;
      try {
        isLink = lstatSync(full).isSymbolicLink();
      } catch {
        continue;
      }
      if (!isLink) continue;
      try {
        const target = resolve(dirname(full), readlinkSync(full));
        if (target.startsWith(wantPrefix)) {
          tasksDirMemo.set(memoKey, tasksDir);
          return tasksDir;
        }
      } catch {
        // dangling link — ignore
      }
    }
  }
  return null;
}

/** Regular (non-symlink) b* .output files = background bash tasks. */
export function listBashTasks(tasksDir: string): BashTask[] {
  let entries: string[];
  try {
    entries = readdirSync(tasksDir);
  } catch {
    return [];
  }
  const out: BashTask[] = [];
  for (const e of entries) {
    const m = /^(b[0-9a-z]+)\.output$/.exec(e);
    if (!m) continue;
    const full = join(tasksDir, e);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue; // bash tasks are regular files
      const s = statSync(full);
      out.push({ taskId: m[1], mtimeMs: s.mtimeMs, byteSize: s.size });
    } catch {
      // skip
    }
  }
  out.sort((a, b) => a.mtimeMs - b.mtimeMs);
  return out;
}

/** Read a bash task's stdout (tail-capped). Returns null if absent. */
export function readBashOutput(tasksDir: string, taskId: string, maxBytes = 256 * 1024): string | null {
  const full = join(tasksDir, `${taskId}.output`);
  try {
    // Defense in depth: bash outputs are regular files. An a* subagent entry is a
    // symlink into the session's subagents jsonl — refuse to follow it and leak
    // agent transcript as "bash output" (the route already restricts to b* ids).
    if (lstatSync(full).isSymbolicLink()) return null;
    const buf = readFileSync(full);
    return buf.subarray(Math.max(0, buf.length - maxBytes)).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Historical fallback: once a session ends the /tmp registry is reaped, so
 * readBashOutput finds nothing — but CC persists each background-bash's stdout
 * under <session>/tool-results/<taskId>.txt (keyed by the same b* task id).
 * Read that (tail-capped) so historical/synthesized bash nodes still show output.
 */
export function readHistoricalBashOutput(
  sessionDir: string,
  taskId: string,
  maxBytes = 256 * 1024,
): string | null {
  const full = join(sessionDir, "tool-results", `${taskId}.txt`);
  try {
    if (lstatSync(full).isSymbolicLink()) return null; // don't follow a planted symlink
    const buf = readFileSync(full);
    return buf.subarray(Math.max(0, buf.length - maxBytes)).toString("utf8");
  } catch {
    return null;
  }
}
