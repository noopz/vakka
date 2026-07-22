// Live agent-graph watcher (runs in the WEB process). For each session it owns
// an fs.watch on the session dir PLUS a slow safety poll, and on any change it
// rebuilds the graph via readAgentGraph and emits it through onGraph. No
// monkey-patching — just filesystem observation.
//
// Belt-and-braces by design: fs.watch (recursive) gives low-latency change
// notification but is unreliable across platforms and for not-yet-existent
// subdirs, so a periodic poll (pollMs) guarantees eventual convergence. Emits
// are de-duplicated by a cheap structural hash so a churning session doesn't
// spam onGraph. Watchers are ref-counted per session: attach is idempotent and
// only the last detach tears the entry (and its fs handles + timers) down.
import { type FSWatcher, watch } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentGraph } from "../shared/agent-graph-types.js";
import { topics } from "../shared/mqtt.js";
import { readAgentGraph } from "./agent-graph.js";

export interface AttachOpts {
  /** Override `~/.claude/projects` for testing. */
  projectsRoot?: string;
  /**
   * Getter (NOT a frozen Set) evaluated on every rebuild. A Set captured at
   * attach time goes stale the instant a session dies — its nodes would stream
   * "running" forever. Re-reading the live set each rebuild keeps liveness honest.
   */
  liveSessionIds: () => Set<string>;
  /** Coalesce a burst of fs events into one rebuild (default 150ms). */
  debounceMs?: number;
  /** Safety-poll interval that catches changes fs.watch may miss (default 10s). */
  pollMs?: number;
  onGraph: (g: AgentGraph) => void;
}

interface Entry {
  refs: number;
  watchers: FSWatcher[];
  poll: ReturnType<typeof setInterval>;
  debounce: ReturnType<typeof setTimeout> | null;
  lastHash: string;
  // Monotonic rebuild token — a rebuild that finishes after a newer one started
  // must not emit its (older) graph over the newer one (poll vs debounce race).
  buildSeq: number;
  opts: AttachOpts;
  key: string;
  session: string;
}

const reg = new Map<string, Entry>();
const k = (session: string, key: string): string => `${key}:${session}`;

export function attachWatcher(session: string, key: string, opts: AttachOpts): void {
  const id = k(session, key);
  const existing = reg.get(id);
  if (existing) {
    existing.refs++; // idempotent — a second subscriber just bumps the ref count
    return;
  }
  const root = opts.projectsRoot ?? join(homedir(), ".claude/projects");
  const sessionDir = join(root, key, session);
  const entry: Entry = {
    refs: 1,
    watchers: [],
    poll: setInterval(() => {
      void rebuild(id);
    }, opts.pollMs ?? 10_000),
    debounce: null,
    lastHash: "",
    buildSeq: 0,
    opts,
    key,
    session,
  };
  reg.set(id, entry);
  // fs.watch on a not-yet-existent dir throws ENOENT — swallow it and lean on
  // the poll (which will also (re)establish nothing; recursive watch on the
  // session root covers subagents/ + workflows/ once they appear).
  try {
    entry.watchers.push(
      watch(sessionDir, { recursive: true }, () => {
        schedule(id);
      }),
    );
  } catch {
    // dir absent (ENOENT) — the safety poll covers it
  }
  void rebuild(id); // initial snapshot
}

function schedule(id: string): void {
  const e = reg.get(id);
  if (!e) return;
  if (e.debounce) clearTimeout(e.debounce);
  e.debounce = setTimeout(() => {
    void rebuild(id);
  }, e.opts.debounceMs ?? 150);
}

async function rebuild(id: string): Promise<void> {
  const e = reg.get(id);
  if (!e) return;
  const seq = ++e.buildSeq;
  try {
    const g = await readAgentGraph(e.session, e.key, {
      projectsRoot: e.opts.projectsRoot,
      liveSessionIds: e.opts.liveSessionIds(),
    });
    // A detach could have landed while readAgentGraph awaited — don't emit
    // (or mutate) a torn-down entry.
    if (reg.get(id) !== e) return;
    // A newer rebuild started (and possibly already emitted) while this one
    // awaited — dropping this stale result keeps emits monotonic.
    if (e.buildSeq !== seq) return;
    // Fold run status/phase/iterations AND per-node phaseIndex+tokens into the
    // dedup hash: the post-hoc wf.json snapshot lands run status/phases/tokens
    // with NO node status or mtime change, so a node-only hash would suppress it.
    const runHash = g.runs
      .map((r) => `${r.runId}:${r.status}:${r.currentPhaseIndex}:${JSON.stringify(r.iterations)}`)
      .join(",");
    const nodeHash = g.nodes
      .map((n) => n.id + n.status + n.lastActivityMs + n.phaseIndex + n.tokens)
      .join(",");
    const hash = `${g.nodes.length}:${nodeHash}|${runHash}`;
    if (hash === e.lastHash) return; // no material change → skip the emit
    e.lastHash = hash;
    // buildAgentGraph stamps updatedAt=0; only the GET route stamped it before,
    // so pushed (live) graphs carried a bogus 0. Stamp on emit.
    g.updatedAt = Date.now();
    e.opts.onGraph(g);
  } catch {
    // transient read error — the next poll retries
  }
}

export function detachWatcher(session: string, key: string): void {
  const id = k(session, key);
  const e = reg.get(id);
  if (!e) return;
  if (--e.refs > 0) return; // other subscribers still attached
  for (const w of e.watchers) {
    try {
      w.close();
    } catch {
      // already closed
    }
  }
  clearInterval(e.poll);
  if (e.debounce) clearTimeout(e.debounce);
  reg.delete(id);
}

// Test seam: number of live watcher entries.
export function _watcherCount(): number {
  return reg.size;
}

// Minimal publish surface — a real MqttClient satisfies this structurally, and a
// test can hand in a tiny fake that just records calls.
export interface AgentGraphPublisher {
  publish(topic: string, message: string): void;
}

// Web-process adapter: attach a watcher whose every rebuilt graph is published to
// the session's agent-graph MQTT topic (JSON), where websocket.ts fans it out to
// subscribed WS clients. `topicSessionId` keys the topic (the id clients
// subscribe with — the DB session id); `session`+`key` locate the on-disk
// artifacts (the sdk session id + project key). They coincide for pty/external
// sessions but differ for sdk-wrapper sessions, hence the split. Ref-counted via
// attachWatcher; tear down with the plain detachWatcher(session, key).
export function attachPublishingWatcher(
  publisher: AgentGraphPublisher,
  topicSessionId: string,
  session: string,
  key: string,
  opts: Omit<AttachOpts, "onGraph">,
): void {
  const topic = topics(topicSessionId).agentGraph;
  attachWatcher(session, key, {
    ...opts,
    onGraph: (g) => {
      publisher.publish(topic, JSON.stringify(g));
    },
  });
}
