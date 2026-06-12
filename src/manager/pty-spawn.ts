import type { Database } from "bun:sqlite";
import { mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { MqttClient } from "mqtt";
import {
  copyMessages,
  createSession,
  getActiveSessions,
  getSession,
  updateSessionPid,
  updateSessionStatus,
} from "../db/queries.js";
import { logger } from "../shared/logger.js";
import { answerToKeys } from "../agent/pty-answer-keys.js";
import { clearContextDriveState, clearFetchTapUsage } from "./context-driver.js";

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

  const proc = Bun.spawn(cmd, {
    cwd: config.projectPath,
    env,
    terminal: {
      cols: config.cols ?? 120,
      rows: config.rows ?? 40,
      name: "xterm-256color",
      data(_t: unknown, chunk: Uint8Array | string) {
        try {
          // Best-effort decode for the debug log only; the real consumer gets
          // the raw chunk via onData and decodes with StreamDecoder.
          const s = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
          writeSync(logFd, s);
        } catch {
          // swallow — log fd may have closed
        }
        onData(chunk);
      },
    },
  } as Parameters<typeof Bun.spawn>[1]);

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
}
const ptyState = new Map<string, PtyState>();
const ptyDecoder = new TextDecoder();

export function recordPtyData(sessionId: string, chunk: Uint8Array | string): void {
  const text = typeof chunk === "string" ? chunk : ptyDecoder.decode(chunk);
  const prev = ptyState.get(sessionId);
  let buf = (prev?.buf ?? "") + text;
  if (buf.length > PTY_BUF_CAP) buf = buf.slice(buf.length - PTY_BUF_CAP);
  ptyState.set(sessionId, { buf, lastDataAt: Date.now() });
}

export function getPtyState(sessionId: string): { buf: string; lastDataAt: number } | undefined {
  return ptyState.get(sessionId);
}

export interface SpawnPtyDeps {
  db: Database;
  publishResponse: (commandId: string, payload: Record<string, unknown>) => void;
  publishPtyOut: (sessionId: string, chunk: Uint8Array | string) => void;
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

  const handle = spawnPtyClaude(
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
  ptyRegistry.set(sessionId, handle);
  updateSessionPid(deps.db, sessionId, handle.pid);

  handle.exited.finally(() => {
    ptyRegistry.delete(sessionId);
    ptyState.delete(sessionId);
    clearFetchTapUsage(sessionId);
    clearContextDriveState(sessionId);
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
