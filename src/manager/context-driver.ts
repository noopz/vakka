import { parseContext } from "../agent/context-parser.js";
import { withPtyLock } from "./pty-lock.js";
import { logger } from "../shared/logger.js";
import type { MQTTContextMessage } from "../shared/types.js";
import type { SlashCommand } from "../shared/slash-commands.js";

export interface FetchTapUsage {
  input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  model?: string;
}

const MODEL_MAX: Record<string, number> = {
  "claude-opus-4-8": 200000,
};
const maxFor = (model?: string) => (model && MODEL_MAX[model]) || 200000;

// Pure decision: given the captured /context render and the last-known fetch-tap
// usage, decide what context + commands to publish. Falls back to a token gauge
// from usage when the render can't be parsed (ok:false).
export function contextPublishDecision(
  captured: string,
  usage: FetchTapUsage | null,
): { context: MQTTContextMessage | null; commands: SlashCommand[]; usedFallback: boolean } {
  const r = parseContext(captured);
  if (r.ok && r.value) {
    return { context: r.value.context, commands: r.value.commands, usedFallback: false };
  }
  if (usage) {
    const total =
      (usage.input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0);
    const max = maxFor(usage.model);
    const ctx: MQTTContextMessage = {
      totalTokens: total,
      maxTokens: max,
      percentage: max ? Math.round((total / max) * 100) : 0,
      model: usage.model ?? "",
      categories: [],
      mcpTools: [],
      agents: [],
    };
    return { context: ctx, commands: [], usedFallback: true };
  }
  return { context: null, commands: [], usedFallback: false };
}

// ── B2: last fetch-tap usage per session ───────────────────────────────────
// The cc-pty-preload's StreamAssembler emits an assembled `assistant` envelope
// carrying `message.usage` (input_tokens, cache_read_input_tokens,
// cache_creation_input_tokens) and `message.model`. The mqtt-handler `output`
// branch records the most recent one here so the /context fallback gauge has a
// token figure even when the render can't be parsed.
const lastUsage = new Map<string, FetchTapUsage>();

// Defensively extract usage from any output envelope that carries a
// `usage.input_tokens`. Returns null if the envelope has no usable usage.
export function recordFetchTapUsage(sessionId: string, data: unknown): void {
  const d = data as { message?: { usage?: unknown; model?: unknown } } | null | undefined;
  const usage = d?.message?.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage.input_tokens !== "number") return;
  lastUsage.set(sessionId, {
    input_tokens: usage.input_tokens,
    cache_read_input_tokens:
      typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0,
    cache_creation_input_tokens:
      typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : 0,
    model: typeof d?.message?.model === "string" ? d.message.model : undefined,
  });
}

export function getLastUsage(sessionId: string): FetchTapUsage | undefined {
  return lastUsage.get(sessionId);
}

export function clearFetchTapUsage(sessionId: string): void {
  lastUsage.delete(sessionId);
}

// ── B3: live drive sequence ─────────────────────────────────────────────────
const IDLE_MS = 700; // session must be quiet this long before we drive
const SETTLE_MS = 800; // render is "done" once output is quiet this long
const DRIVE_TIMEOUT_MS = 12000; // hard cap on the render-completion poll. Must
// exceed the worst-case /context render (~7s observed) so the deadline never
// preempts renderComplete and captures a partial render.
const COOLDOWN_MS = 10000; // don't re-drive /context more than once per this window
const READY_TIMEOUT_MS = 15000; // wait this long for the PTY to come up + go idle
const KEYSTROKE_GAP_MS = 25; // gap between typed chars so Ink's slash-autocomplete engages

// In-flight guard so two context_requests can't drive the same PTY concurrently.
const inFlight = new Set<string>();
// Last successful drive time per session — debounces rapid context_requests
// (e.g. session re-mounts) so we don't spam /context into the PTY.
const lastDrivenAt = new Map<string, number>();
// Cache of the last published result per session, so a request that arrives
// during the cooldown (or while a drive is in flight) is answered instantly
// from cache rather than bailing silently — the caller never hangs, and the
// PTY is still driven at most once per COOLDOWN_MS.
const lastResult = new Map<
  string,
  { context: MQTTContextMessage | null; commands: SlashCommand[] }
>();

// Clear debounce/in-flight/cache state for a session (call on session exit).
export function clearContextDriveState(sessionId: string): void {
  inFlight.delete(sessionId);
  lastDrivenAt.delete(sessionId);
  lastResult.delete(sessionId);
}

// Re-publish the cached result for a session, if any. Returns true if served.
function serveCached(sessionId: string, deps: DriveContextDeps): boolean {
  const cached = lastResult.get(sessionId);
  if (!cached) return false;
  const t = deps.topicFor(sessionId);
  if (cached.context) deps.publish(t.context, JSON.stringify(cached.context));
  deps.publish(t.commands, JSON.stringify(cached.commands));
  return true;
}

export interface DriveContextDeps {
  writeInput: (s: string) => void;
  getPtyState: (sessionId: string) => { buf: string; lastDataAt: number } | undefined;
  getLastUsage: (sessionId: string) => FetchTapUsage | undefined;
  publish: (topic: string, payload: string) => void;
  topicFor: (sessionId: string) => { context: string; commands: string };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Extract the output appended since `before`, robust to the rolling buffer
// trimming its front. If `after` still starts with `before`, the new content is
// the suffix. If `before` was trimmed away (after is shorter or no longer
// prefixed), fall back to the longest overlap: find where `before`'s tail still
// lives in `after` and take everything past it; if none, return all of `after`.
export function captureSince(before: string, after: string): string {
  if (before === "") return after;
  if (after.startsWith(before)) return after.slice(before.length);
  // before's front was trimmed. Use a tail of `before` as an anchor — the
  // FIRST occurrence: the anchor is the pre-drive idle prompt box, and claude
  // can redraw a byte-identical prompt box at the END of the new render;
  // lastIndexOf would anchor on that redraw and discard the whole capture.
  const anchor = before.slice(-256);
  const idx = after.indexOf(anchor);
  if (idx >= 0) return after.slice(idx + anchor.length);
  return after; // no overlap (heavy trim) — whole final buffer is the best guess
}

// Drive `/context` in the owned PTY, capture + dismiss the render, parse it, and
// publish the rich context + slash-command list (with a token-gauge fallback
// when parsing fails). Idle-gated so we never drive mid-turn. Never throws into
// the caller.
export async function driveContext(sessionId: string, deps: DriveContextDeps): Promise<void> {
  if (inFlight.has(sessionId)) {
    // A drive is already running — serve the cache so the caller isn't left
    // hanging; the in-flight drive will publish fresh data when it finishes.
    const served = serveCached(sessionId, deps);
    logger.info(
      "context-driver",
      `[${sessionId.slice(0, 8)}] in-flight → ${served ? "served cache" : "no cache yet"}`,
    );
    return;
  }
  // Debounce: don't re-drive within the cooldown — serve the cached result
  // instead (so we never spam /context into the PTY, but every request answers).
  const prev = lastDrivenAt.get(sessionId);
  if (prev !== undefined && Date.now() - prev < COOLDOWN_MS) {
    const served = serveCached(sessionId, deps);
    logger.info(
      "context-driver",
      `[${sessionId.slice(0, 8)}] cooldown (${Date.now() - prev}ms ago) → ${served ? "served cache" : "no cache yet"}`,
    );
    return;
  }
  // Mark in-flight NOW (before the await loop) so concurrent requests don't
  // stack up while we wait for the PTY to come up.
  inFlight.add(sessionId);
  try {
    // Wait for the PTY to be READY: state exists (first output arrived) AND it
    // has been idle for IDLE_MS (claude isn't mid-boot-render or mid-turn).
    // This handles the common case where context_request fires within ~20ms of
    // spawn — before any pty output exists — and would otherwise bail.
    const readyDeadline = Date.now() + READY_TIMEOUT_MS;
    let st0 = deps.getPtyState(sessionId);
    while (Date.now() < readyDeadline) {
      st0 = deps.getPtyState(sessionId);
      if (st0 && Date.now() - st0.lastDataAt > IDLE_MS) break;
      await sleep(150);
    }
    if (!st0) {
      logger.info("context-driver", `[${sessionId.slice(0, 8)}] skip: pty never produced output within ${READY_TIMEOUT_MS}ms`);
      return;
    }
    if (Date.now() - st0.lastDataAt <= IDLE_MS) {
      logger.info("context-driver", `[${sessionId.slice(0, 8)}] skip: pty still not idle after ${READY_TIMEOUT_MS}ms`);
      return;
    }
    // Hold the per-session PTY write lock for the entire keystroke→Esc window:
    // a chat paste or card answer landing mid-"/context" typing (or while the
    // panel is rendering, before the Esc) interleaves keystrokes and submits a
    // corrupted prompt to the model. The idle re-check, cooldown mark, and buffer
    // snapshot all live INSIDE the lock: the readiness wait above is lock-free
    // (so it can't block chat for up to READY_TIMEOUT_MS), which means another
    // writer can land between that wait and lock acquisition — re-verify idle and
    // snapshot fresh here so the capture can't include another writer's bytes.
    let captured = "";
    let drove = false;
    await withPtyLock(sessionId, async () => {
      const st1 = deps.getPtyState(sessionId);
      if (!st1 || Date.now() - st1.lastDataAt <= IDLE_MS) {
        logger.info(
          "context-driver",
          `[${sessionId.slice(0, 8)}] skip: pty not idle at lock acquire (concurrent write)`,
        );
        return;
      }
      // Commit to driving: mark the cooldown (only now, so a request that timed
      // out waiting for readiness doesn't burn it) and snapshot the buffer
      // CONTENT (not length — the rolling buffer trims its front past
      // PTY_BUF_CAP, so a saved length would point at the wrong offset after a
      // trim; diffing by content survives trims).
      const driveStart = Date.now();
      lastDrivenAt.set(sessionId, driveStart);
      const before = st1.buf;
      drove = true;
      logger.info("context-driver", `[${sessionId.slice(0, 8)}] driving /context`);

      // Type the command CHARACTER-BY-CHARACTER, then send Enter SEPARATELY.
      // A single glued write of "/context\r" is NOT recognized as a slash command
      // by claude's Ink input — it gets submitted as a chat prompt instead (the
      // `/`-autocomplete only engages when chars arrive as discrete keystrokes).
      // Proven: glued → 0-byte render; char-by-char + separate Enter → full render.
      for (const ch of "/context") {
        deps.writeInput(ch);
        await sleep(KEYSTROKE_GAP_MS);
      }
      await sleep(250); // let the autocomplete menu settle before submitting
      deps.writeInput("\r");

      // Wait for the render to COMPLETE. /context streams in waves with pauses
      // >SETTLE_MS between sections (gauge → categories → MCP → skills → built-in),
      // so a naive "quiet for SETTLE_MS" check fires mid-render and captures a
      // partial. Instead, wait until the captured region shows the end-of-render
      // signal: the input prompt box has re-appeared AFTER substantial content.
      // Fall back to the hard timeout. The end marker is a separator line followed
      // by the `❯` prompt, which only re-renders once the whole panel is drawn.
      const deadline = Date.now() + DRIVE_TIMEOUT_MS;
      await sleep(SETTLE_MS);
      const renderComplete = (cap: string): boolean => {
        // The command tree ends at Built-in's last items; the panel then redraws
        // the prompt. Require BOTH the built-in command group (deepest section)
        // AND a trailing prompt line, so we don't stop before the tree finishes.
        // biome-ignore lint/suspicious/noControlCharactersInRegex: matching the ANSI ESC (\x1b) control byte is the point — stripping terminal escape sequences.
        const plain = cap.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
        return /Built-in/.test(plain) && /❯/.test(plain.slice(plain.lastIndexOf("Built-in")));
      };
      while (Date.now() < deadline) {
        const st = deps.getPtyState(sessionId);
        captured = st ? captureSince(before, st.buf) : "";
        const quiet = st && Date.now() - st.lastDataAt > SETTLE_MS;
        // Done when the render is structurally complete, OR it's been quiet for a
        // good while (covers renders with no Built-in group, e.g. odd configs).
        if (renderComplete(captured)) break;
        // Fallback for renders with no Built-in group (e.g. all commands disabled):
        // break once output has been quiet a while past the drive start. Uses the
        // local driveStart (not a map lookup) so session-exit mid-drive can't NaN.
        if (quiet && Date.now() - driveStart > 3000) break;
        await sleep(120);
      }

      const stFinal = deps.getPtyState(sessionId);
      captured = stFinal ? captureSince(before, stFinal.buf) : captured;

      // Dismiss the render so the session stays usable (Esc).
      deps.writeInput("\x1b");
    });

    if (!drove) {
      // Skipped under the lock (a concurrent write made the pty busy) — serve the
      // last good cache so the caller still gets an answer, and don't overwrite it
      // with an empty/fallback result.
      serveCached(sessionId, deps);
      return;
    }

    const { context, commands, usedFallback } = contextPublishDecision(
      captured,
      deps.getLastUsage(sessionId) ?? null,
    );
    // Cache for cooldown/in-flight requests. Don't overwrite a good cached
    // result with an empty one (e.g. a transient parse miss) — keep the last
    // useful payload so the panel doesn't blank out on a flaky drive.
    const prevCached = lastResult.get(sessionId);
    if (context || commands.length > 0 || !prevCached) {
      lastResult.set(sessionId, { context, commands });
    }
    // Publish from the CACHE (the preserved good result), not the raw fresh
    // result — so a flaky empty drive doesn't blank the UI's command list when
    // we deliberately kept the prior good cache. MQTT state stays consistent
    // with what serveCached would replay.
    const toPublish = lastResult.get(sessionId) ?? { context, commands };
    const t = deps.topicFor(sessionId);
    if (toPublish.context) deps.publish(t.context, JSON.stringify(toPublish.context));
    deps.publish(t.commands, JSON.stringify(toPublish.commands));
    logger.info(
      "context-driver",
      `[${sessionId.slice(0, 8)}] /context driven → ${commands.length} command(s)${
        usedFallback ? " (fallback gauge)" : ""
      }${context ? "" : " (no context — served cache)"}`,
    );
  } catch (err) {
    logger.warn("context-driver", `[${sessionId.slice(0, 8)}] driveContext failed`, err);
  } finally {
    inFlight.delete(sessionId);
  }
}
