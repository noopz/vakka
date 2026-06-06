import { openSync, writeSync } from "node:fs";
import { logger } from "../shared/logger.js";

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
