import type { Database } from "bun:sqlite";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MqttClient } from "mqtt";
import {
  copyMessages,
  createSession,
  getActiveSessions,
  getSession,
  updateSessionPid,
  updateSessionSdkId,
  updateSessionStatus,
} from "../db/queries.js";
import { logger } from "../shared/logger.js";
import { answerToKeys } from "../agent/pty-answer-keys.js";
import { clearContextDriveState, clearFetchTapUsage } from "./context-driver.js";
import { clearPtyLock } from "./pty-lock.js";

// The only subtopics the pty preload is allowed to publish to. Prevents a
// local process from POSTing to sensitive topics (input/kill/status/etc.).
const PTY_INGEST_SUBTOPICS = new Set(["output", "permission", "question"]);

export interface PtyClaudeConfig {
  projectPath: string;
  preloadPath: string;
  resumeSessionId?: string;
  forkSession?: boolean;
}

// Pure arg/env builder — unit tested without spawning.
export function buildPtyClaudeArgs(config: PtyClaudeConfig): {
  cmd: string[];
  env: Record<string, string>;
} {
  const cmd = [
    "claude",
    ...(config.resumeSessionId ? ["--resume", config.resumeSessionId] : []),
    ...(config.forkSession ? ["--fork-session"] : []),
  ];
  const env = {
    ...process.env,
    BUN_OPTIONS: `--preload ${config.preloadPath}`,
    TERM: "xterm-256color",
  } as Record<string, string>;
  // Strip inherited parent-session identity. If the manager is itself launched
  // from inside a Claude Code session (or any parent `claude`), process.env
  // carries CLAUDE_CODE_SESSION_ID / CLAUDE_CODE_CHILD_SESSION=1 / entrypoint
  // markers. A spawned claude that sees these treats itself as a CHILD/subagent
  // session: it does NOT write its own ~/.claude/sessions/<pid>.json manifest,
  // so awaitPtySdkSessionId never resolves and sdk_session_id (→ resume,
  // background-tasks, the live agent-graph) is dead. We spawn a top-level
  // interactive session, so drop the leaked markers. Auth-related CLAUDE_CODE_*
  // (exec path, key-helper TTL) are deliberately preserved.
  for (const k of [
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDECODE",
  ]) {
    delete env[k];
  }
  return { cmd, env };
}

export interface PtyHandle {
  pid: number;
  exited: Promise<number>;
  writeInput: (s: string) => void;
  resize: (cols: number, rows: number) => void;
}

// Spawn the real interactive `claude` in a Bun PTY (no --remote-control).
// `onData` receives raw output chunks (caller decodes via StreamDecoder).
export function spawnPtyClaude(
  config: PtyClaudeConfig & { logPath: string; cols?: number; rows?: number },
  onData: (chunk: Uint8Array | string) => void,
): PtyHandle {
  const { cmd, env } = buildPtyClaudeArgs(config);
  const logFd = openSync(config.logPath, "w");

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(cmd, {
      cwd: config.projectPath,
      env,
      terminal: {
        cols: config.cols ?? 120,
        rows: config.rows ?? 40,
        name: "xterm-256color",
        data(_t: unknown, chunk: Uint8Array | string) {
          try {
            // Raw bytes straight to the debug log — writeSync takes Uint8Array
            // and string directly, so no per-chunk decode/allocation on this
            // hot path (the real consumers decode for themselves).
            writeSync(logFd, chunk as Uint8Array);
          } catch {
            // swallow — log fd may have closed
          }
          onData(chunk);
        },
      },
    } as Parameters<typeof Bun.spawn>[1]);
  } catch (err) {
    // Synchronous spawn failure (claude not on PATH, PTY alloc failure) — close
    // the just-opened log fd before rethrowing so it doesn't leak (the exit
    // handler that would close it never gets attached).
    try {
      closeSync(logFd);
    } catch {
      /* already closed */
    }
    throw err;
  }

  // Close the per-session log fd when claude exits — it was leaked for the
  // life of the manager before (EMFILE trend on long-running managers).
  (proc.exited as Promise<number>).finally(() => {
    try {
      closeSync(logFd);
    } catch {
      /* already closed */
    }
  });

  const pid = proc.pid;
  logger.info(
    "pty-spawn",
    `Spawned pty-claude PID ${pid} cwd=${config.projectPath} (log: ${config.logPath})`,
  );

  const term = (
    proc as { terminal?: { write: (s: string) => void; resize?: (c: number, r: number) => void } }
  ).terminal;
  return {
    pid,
    exited: proc.exited as Promise<number>,
    writeInput: (s: string) => {
      try {
        term?.write(s);
      } catch {
        /* dead */
      }
    },
    resize: (cols: number, rows: number) => {
      try {
        term?.resize?.(cols, rows);
      } catch {
        /* dead */
      }
    },
  };
}

// Repo root for the pty log path + preload path. (VAKKA_ROOT env wins, else
// import.meta.dir minus /src/manager — same form spawner.ts uses.)
const PTY_VAKKA_ROOT = process.env.VAKKA_ROOT ?? import.meta.dir.replace("/src/manager", "");

// Registry of live PTY handles by vakka session id, so the mqtt-handler can
// write keystrokes/resizes to the owned PTY (Task 8).
export const ptyRegistry = new Map<string, PtyHandle>();

// Per-session rolling output buffer + last-data timestamp. The /context driver
// snapshots `buf` (to slice out the captured render between inject and dismiss)
// and reads `lastDataAt` to detect idle/quiet. Date.now() is fine here — this
// runs in the manager process, not a workflow script.
const PTY_BUF_CAP = 64 * 1024; // keep only the last ~64KB to avoid unbounded growth
interface PtyState {
  buf: string;
  lastDataAt: number;
  // Per-session STREAMING decoder: a multibyte char split across chunk
  // boundaries must carry over (decode with {stream:true}), or it becomes
  // U+FFFD in the buffer and breaks the /context render parse (e.g. the "❯"
  // prompt marker is 3 bytes). One decoder per session — a shared one would
  // mix partial-sequence state between concurrently streaming sessions.
  decoder: TextDecoder;
}
const ptyState = new Map<string, PtyState>();

export function recordPtyData(sessionId: string, chunk: Uint8Array | string): void {
  let state = ptyState.get(sessionId);
  if (!state) {
    state = { buf: "", lastDataAt: 0, decoder: new TextDecoder() };
    ptyState.set(sessionId, state);
  }
  const text =
    typeof chunk === "string" ? chunk : state.decoder.decode(chunk, { stream: true });
  let buf = state.buf + text;
  if (buf.length > PTY_BUF_CAP) buf = buf.slice(buf.length - PTY_BUF_CAP);
  state.buf = buf;
  state.lastDataAt = Date.now();
}

export function getPtyState(sessionId: string): { buf: string; lastDataAt: number } | undefined {
  return ptyState.get(sessionId);
}

export interface SpawnPtyDeps {
  db: Database;
  publishResponse: (commandId: string, payload: Record<string, unknown>) => void;
  publishPtyOut: (sessionId: string, chunk: Uint8Array | string) => void;
}

// Resolve the CLI's SDK session id (the jsonl uuid) for a spawned pty claude.
//
// The preload taps /v1/messages and never sees a system/init envelope (that's
// an SDK-wrapper shape), so without this the session row keeps a NULL
// sdk_session_id — which silently breaks resume (handleResume's guard) AND the
// background-tasks/queued-messages panel (chat-view gates its poll on it).
// CC writes ~/.claude/sessions/<pid>.json shortly after startup carrying
// `sessionId`; poll it like rc-attached's awaitManifestForPid does, with the
// same embedded-pid match to guard against a stale manifest from a reused PID.
export async function awaitPtySdkSessionId(
  pid: number,
  exited: Promise<unknown>,
  opts: { sessionsDir?: string; timeoutMs?: number; pollMs?: number; minMtimeMs?: number } = {},
): Promise<string | null> {
  const sessionsDir = opts.sessionsDir ?? join(homedir(), ".claude", "sessions");
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const pollMs = opts.pollMs ?? 250;
  // Reject a manifest older than the spawn: on OS PID wraparound onto a pid that
  // previously ran claude, a stale ~/.claude/sessions/<pid>.json passes the
  // embedded-pid check (same pid) and we'd record the PREVIOUS conversation's
  // sessionId — later resume then resumes the wrong conversation. Require the
  // manifest to have been (re)written at/after spawn; the real CLI overwrites it
  // shortly after start, so this only skips the stale one during that window.
  const minMtimeMs = opts.minMtimeMs ?? 0;
  const manifestPath = join(sessionsDir, `${pid}.json`);
  const deadline = Date.now() + timeoutMs;
  let exitedFlag = false;
  exited.then(
    () => {
      exitedFlag = true;
    },
    () => {
      exitedFlag = true;
    },
  );

  while (Date.now() < deadline) {
    if (exitedFlag) return null;
    try {
      if (statSync(manifestPath).mtimeMs >= minMtimeMs) {
        const data = JSON.parse(readFileSync(manifestPath, "utf-8")) as Record<string, unknown>;
        if (data.pid === pid && typeof data.sessionId === "string" && data.sessionId) {
          return data.sessionId;
        }
      }
    } catch {
      // manifest not written yet (or not yet fresh) — keep polling
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return null;
}

export function handleSpawnPtyClaude(
  commandId: string,
  projectPath: string,
  model: string,
  data: Record<string, unknown>,
  deps: SpawnPtyDeps,
): void {
  const sessionId = crypto.randomUUID();
  const startTimeMs = Date.now();
  createSession(deps.db, {
    id: sessionId,
    project_path: projectPath,
    model,
    forked_from_sdk_id: data.forkedFromSdkId as string | undefined,
    control_mode: "pty-spawned",
    start_time_ms: startTimeMs,
  });

  // For resumed sessions, copy the prior conversation's messages so the chat
  // view has display continuity. CC has the real transcript via resume/fork;
  // these rows are pure UI state.
  const resumedFromVakkaId = data.resumedFromVakkaId as string | undefined;
  if (resumedFromVakkaId) {
    try {
      const copied = copyMessages(deps.db, resumedFromVakkaId, sessionId);
      logger.info(
        "pty-spawn",
        `Copied ${copied} messages from ${resumedFromVakkaId.slice(0, 8)} → ${sessionId.slice(0, 8)}`,
      );
    } catch (err) {
      logger.warn("pty-spawn", `Failed to copy messages from ${resumedFromVakkaId}`, err);
    }
  }

  const logDir = join(PTY_VAKKA_ROOT, "logs", "agents");
  mkdirSync(logDir, { recursive: true });
  const logPath = join(logDir, `pty-${startTimeMs}.log`);
  const preloadPath = join(PTY_VAKKA_ROOT, "src", "agent", "cc-pty-preload.js");

  // The first PTY output chunk means claude is up and rendering — flip the
  // session live. pty-spawned has no SDK `status` message to ride (the wrapper/
  // RC paths do), so without this a working session sits on "starting" forever.
  // Guarded to touch the DB once and only while still "starting".
  let flippedLive = false;

  let handle: PtyHandle;
  try {
    handle = spawnPtyClaude(
    {
      projectPath,
      preloadPath,
      logPath,
      resumeSessionId: data.resumeSessionId as string | undefined,
      forkSession: data.forkSession === true,
    },
    (chunk) => {
      // Record into the per-session rolling buffer so the /context driver can
      // snapshot output + detect idle, then forward unchanged to MQTT.
      recordPtyData(sessionId, chunk);
      if (!flippedLive) {
        flippedLive = true;
        try {
          const s = getSession(deps.db, sessionId);
          if (s && s.status === "starting") {
            updateSessionStatus(deps.db, sessionId, "running");
          }
        } catch {
          /* db may be closed during shutdown */
        }
      }
      deps.publishPtyOut(sessionId, chunk);
    },
    );
  } catch (err) {
    // Spawn failed outright — mark the session failed and tell the caller,
    // otherwise the session row sits on "starting" forever and the spawn
    // command never gets a response (the requester 504s waiting).
    logger.error("pty-spawn", `Failed to spawn pty-claude for ${projectPath}`, err);
    try {
      updateSessionStatus(deps.db, sessionId, "failed");
    } catch {
      /* db may be closed during shutdown */
    }
    deps.publishResponse(commandId, {
      ok: false,
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  ptyRegistry.set(sessionId, handle);
  updateSessionPid(deps.db, sessionId, handle.pid);

  // Resolve the CLI's SDK session id from its ~/.claude/sessions manifest
  // (fire-and-forget; the preload never emits an init envelope to carry it).
  // Without this, resume + the background-tasks panel are dead for pty rows.
  void awaitPtySdkSessionId(handle.pid, handle.exited, { minMtimeMs: startTimeMs }).then((sdkId) => {
    if (!sdkId) return;
    try {
      updateSessionSdkId(deps.db, sessionId, sdkId);
      logger.info("pty-spawn", `[${sessionId.slice(0, 8)}] sdk_session_id=${sdkId} (manifest)`);
    } catch {
      /* db may be closed during shutdown */
    }
  });

  handle.exited.finally(() => {
    ptyRegistry.delete(sessionId);
    ptyState.delete(sessionId);
    clearFetchTapUsage(sessionId);
    clearContextDriveState(sessionId);
    clearPtyLock(sessionId);
    try {
      const s = getSession(deps.db, sessionId);
      // Only transition if still marked live — don't stomp an already-reaped/failed row.
      if (
        s &&
        (s.status === "running" ||
          s.status === "starting" ||
          s.status === "waiting_permission" ||
          s.status === "waiting_input")
      ) {
        updateSessionStatus(deps.db, sessionId, "completed");
      }
    } catch {
      /* db may be closed during shutdown */
    }
  });

  deps.publishResponse(commandId, { ok: true, sessionId, pid: handle.pid });
  logger.info(
    "pty-spawn",
    `pty-spawned session ${sessionId} for ${projectPath} (PID ${handle.pid})`,
  );
}

// Translate a stored prompt card + the user's response into the PTY keystroke
// string that satisfies claude's native prompt. Returns null if it can't map
// (caller then does nothing — claude stays waiting, user can use the terminal
// escape hatch). `card` = { kind, payload } from getPromptCardByToolUseId.
// `response` = the MQTT *_response data ({answer?, decision?}).
export function cardAnswerToKeystrokes(
  card: { kind: string; payload: Record<string, unknown> },
  response: { answer?: unknown; decision?: unknown },
): string | null {
  if (card.kind === "question") {
    const questions = Array.isArray(card.payload.questions) ? card.payload.questions : [];
    if (questions.length > 1) {
      // v1 limitation: multi-question AskUserQuestion is not driven via keystroke
      // injection (we'd only answer the first). Return null so the answer isn't
      // partially injected; the user can complete it via the terminal escape hatch.
      // TODO(pty multi-question): map answers for all questions if CC ever emits >1.
      return null;
    }
    const q = questions[0] as { options?: unknown } | undefined;
    const options = Array.isArray(q?.options)
      ? q.options.map((o) => String((o as { label?: unknown } | null)?.label ?? o))
      : [];
    const ans = response.answer;
    // multi-select: answer is an array of labels
    if (Array.isArray(ans)) {
      const chosenIndexes = ans
        .map((label) => options.indexOf(String(label)))
        .filter((i) => i >= 0);
      if (chosenIndexes.length === 0) return null;
      return answerToKeys({ kind: "multiselect", options, chosenIndexes }).join("");
    }
    const label = ans == null ? "" : String(ans);
    const idx = options.indexOf(label);
    if (idx >= 0) return answerToKeys({ kind: "select", options, chosenIndex: idx }).join("");
    // free-text "Other" answer not among options
    if (label) return answerToKeys({ kind: "text", text: label }).join("");
    return null;
  }
  if (card.kind === "plan_proposal") {
    const decision = response.decision;
    const accept = decision === "allow" || decision === "allow_always";
    return answerToKeys({ kind: "plan", accept }).join("");
  }
  if (card.kind === "permission_request") {
    const decision = response.decision;
    const allow = decision === "allow" || decision === "allow_always";
    return answerToKeys({ kind: "permission", allow }).join("");
  }
  return null;
}

// Resolve a claude OS PID to the vakka session id (pty-spawned sessions only).
export function resolvePidToSession(db: Database, pid: number): string | null {
  // O(n) over active sessions; fine for typical session counts — push to SQL if it grows.
  for (const s of getActiveSessions(db)) {
    if (s.pid === pid && s.control_mode === "pty-spawned") return s.id;
  }
  return null;
}

export interface PtyIngestServer {
  stop: () => void;
}

// Localhost HTTP sink the cc-pty-preload posts streamed events to. The preload
// knows only its OS PID; we resolve PID→sessionId and republish the body onto
// the normal per-session MQTT subtopic, so the existing mqtt-handler →
// normalizer → chat_messages pipeline ingests it unchanged.
// Trust boundary: localhost-only bind + PID-match (resolvePidToSession) is the
// sole gate; the subtopic allowlist below blocks publishing to sensitive topics.
export function startPtyIngestServer(
  db: Database,
  mqttClient: MqttClient,
  port = 4317,
): PtyIngestServer {
  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    async fetch(req) {
      const m = new URL(req.url).pathname.match(/^\/pty-ingest\/(\d+)\/([a-z_]+)$/);
      if (!m || req.method !== "POST") return new Response("not found", { status: 404 });
      const pid = Number(m[1]);
      const subtopic = m[2]; // "output" | "permission" | "question"
      if (!PTY_INGEST_SUBTOPICS.has(subtopic)) {
        return new Response("forbidden subtopic", { status: 403 });
      }
      const sessionId = resolvePidToSession(db, pid);
      if (!sessionId) return new Response("no session", { status: 404 });
      const bodyText = await req.text();
      if (process.env.VAKKA_INGEST_DEBUG === "1") {
        try {
          const d = JSON.parse(bodyText);
          let k = d?.type ?? "?";
          if (d?.type === "stream_event") k = `stream_event:${d.event?.type ?? "?"}${d.event?.delta?.type ? "/" + d.event.delta.type : ""}`;
          logger.info("pty-spawn", `[ingest-debug ${sessionId.slice(0, 8)}] ${subtopic} ← ${k}`);
        } catch {
          logger.info("pty-spawn", `[ingest-debug] ${subtopic} ← (non-JSON ${bodyText.length}b)`);
        }
      }
      mqttClient.publish(`vakka/sessions/${sessionId}/${subtopic}`, bodyText);
      return new Response("ok");
    },
    error() {
      return new Response("ingest error", { status: 500 });
    },
  });
  logger.info("pty-spawn", `PTY ingest server listening on 127.0.0.1:${port}`);
  return {
    stop: () => {
      try {
        server.stop(true);
      } catch {
        /* already stopped */
      }
    },
  };
}
