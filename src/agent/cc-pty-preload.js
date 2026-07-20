// pty-spawned adapter preload. Runs INSIDE the compiled claude binary
// (BUN_OPTIONS=--preload). Taps globalThis.fetch, tees the /v1/messages SSE,
// and forwards each event to the manager's PID-keyed ingest endpoint, which
// republishes onto the normal `output` MQTT topic. Host-agnostic: matches any
// `/v1/messages` URL (enterprise gateway is gateway.internal.example, NOT
// api.anthropic.com — spike S6).
import { SseParser } from "./sse-parser.js";
import { StreamDecoder } from "./stream-decode.js";

// Reassemble a streamed tool_use block from SSE events. onEvent returns the
// completed {id, name, input} when a tool_use block ends, else null. Tracks
// multiple concurrent blocks by their `index`.
export class ToolUseAccumulator {
  constructor() {
    this._blocks = new Map();
  } // index -> {id,name,jsonParts:[]}
  onEvent(evt) {
    const d = evt?.data;
    if (!d) return null;
    if (d.type === "content_block_start" && d.content_block?.type === "tool_use") {
      this._blocks.set(d.index, {
        id: d.content_block.id,
        name: d.content_block.name,
        jsonParts: [],
      });
      return null;
    }
    if (d.type === "content_block_delta" && d.delta?.type === "input_json_delta") {
      const b = this._blocks.get(d.index);
      if (b) b.jsonParts.push(d.delta.partial_json || "");
      return null;
    }
    if (d.type === "content_block_stop") {
      const b = this._blocks.get(d.index);
      this._blocks.delete(d.index);
      if (!b) return null;
      let input = {};
      try {
        input = JSON.parse(b.jsonParts.join(""));
      } catch {
        /* partial/empty */
      }
      return { id: b.id, name: b.name, input };
    }
    return null;
  }
}

// Classify a completed tool_use into a card envelope (subtopic + payload), or
// null. The payload matches what normalizePermission() consumes on the
// `permission` subtopic: { tool, input, toolUseId }. normalizePermission then
// dispatches AskUserQuestion → kind:"question" and ExitPlanMode →
// kind:"plan_proposal" rows. Posting the SDK tool_use input verbatim means the
// existing normalizer extracts questions/plan correctly and records toolUseId
// (needed to match the answer back in Task 13).
export function toolUseToCardEnvelope(tu) {
  if (!tu) return null;
  if (tu.name === "AskUserQuestion" || tu.name === "ExitPlanMode") {
    return {
      subtopic: "permission",
      payload: { tool: tu.name, input: tu.input ?? {}, toolUseId: tu.id },
    };
  }
  return null; // permission-gated tools (Bash/Edit) handled in a later iteration
}

// Assemble raw Anthropic /v1/messages SSE events into the SAME envelope shapes
// the SDK wrapper publishes on the `output` topic, so vakka's existing
// normalizer + frontend streaming branch consume them unchanged:
//   - per delta: `{ type:"stream_event", event:<raw SSE event>, uuid }`
//     (the frontend's stream_event branch appends text_delta chunks live)
//   - at message_stop: ONE `{ type:"assistant", message:{ id, role, model,
//     content:[...], usage } }` envelope → normalizeOutput emits the durable
//     assistant chat row.
// Tool_use blocks are reassembled (input_json_delta → parsed input) and
// included in the assembled message's content, EXCEPT AskUserQuestion /
// ExitPlanMode, which are surfaced as cards via toolUseToCardEnvelope instead.
// `push(evt)` returns an array of 0..N envelopes to forward.
const CARD_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);
export class StreamAssembler {
  constructor() {
    this._reset();
  }
  _reset() {
    this._msg = null; // { id, role, model, usage }
    this._blocks = new Map(); // index -> {type, text, toolId, toolName, jsonParts:[]}
    this._stopReason = null; // "end_turn" | "tool_use" | … (from message_delta)
  }
  push(evt) {
    const d = evt?.data;
    if (!d) return [];
    const out = [];
    switch (d.type) {
      case "message_start": {
        const m = d.message || {};
        this._reset();
        this._msg = { id: m.id, role: m.role || "assistant", model: m.model, usage: m.usage };
        break;
      }
      case "content_block_start": {
        const cb = d.content_block || {};
        if (cb.type === "tool_use") {
          this._blocks.set(d.index, { type: "tool_use", toolId: cb.id, toolName: cb.name, jsonParts: [] });
        } else {
          this._blocks.set(d.index, { type: "text", text: "" });
        }
        break;
      }
      case "content_block_delta": {
        const b = this._blocks.get(d.index);
        if (b) {
          if (d.delta?.type === "text_delta") b.text += d.delta.text || "";
          else if (d.delta?.type === "input_json_delta") b.jsonParts.push(d.delta.partial_json || "");
        }
        // Forward EVERY delta as a stream_event so the UI streams token-by-token.
        out.push({ type: "stream_event", event: d, uuid: this._msg?.id || "streaming" });
        break;
      }
      case "message_delta": {
        // Final usage (true output_tokens) lands here, NOT in message_start
        // (which carries a stub output_tokens:1). Merge so the assembled
        // assistant row reports accurate token/cost accounting. The terminal
        // stop_reason also lands here — capture it to detect true turn end.
        if (d.usage && this._msg) this._msg.usage = { ...this._msg.usage, ...d.usage };
        if (d.delta?.stop_reason) this._stopReason = d.delta.stop_reason;
        break;
      }
      case "message_stop": {
        out.push(this._assemble());
        // Signal turn end on ANY terminal stop. On "tool_use" (local tool
        // round-trip pending) and "pause_turn" (server-side continuation) the
        // turn continues, so we must NOT clear busy — that would drop the
        // thinking indicator mid-turn. Everything else (end_turn, max_tokens,
        // stop_sequence, refusal, future reasons) is terminal: without a
        // `result` the frontend's busy/Stop state would stick forever, since
        // pty mode has no status envelope to rescue it.
        if (this._stopReason && this._stopReason !== "tool_use" && this._stopReason !== "pause_turn") {
          out.push({
            type: "result",
            subtype: this._stopReason === "end_turn" ? "success" : this._stopReason,
          });
        }
        this._reset();
        break;
      }
      // content_block_stop, ping → no-op for assembly; nothing to forward.
      default:
        break;
    }
    return out;
  }
  _assemble() {
    const content = [];
    // Emit blocks in index order.
    for (const idx of [...this._blocks.keys()].sort((a, b) => a - b)) {
      const b = this._blocks.get(idx);
      if (b.type === "text") {
        if (b.text) content.push({ type: "text", text: b.text });
      } else if (b.type === "tool_use") {
        if (CARD_TOOLS.has(b.toolName)) continue; // surfaced as a card, not a tool row
        let input = {};
        try {
          input = JSON.parse(b.jsonParts.join(""));
        } catch {
          /* partial/empty */
        }
        content.push({ type: "tool_use", id: b.toolId, name: b.toolName, input });
      }
    }
    const m = this._msg || {};
    return {
      type: "assistant",
      message: {
        id: m.id,
        role: m.role || "assistant",
        model: m.model,
        content,
        ...(m.usage ? { usage: m.usage } : {}),
      },
    };
  }
}

// Extract tool_result envelopes from an OUTGOING /v1/messages request body.
// The real CLI runs tools (Bash/Edit/…) locally, then sends their results back
// to the model as user-turn `tool_result` blocks in the NEXT request — they
// never appear in a response stream. We mirror those into the SDK-wrapper
// `{ type:"user", message:{ content:[tool_result] } }` shape so normalizeOutput
// resolves the running tool_use row. Deduped by tool_use_id across requests
// (the body carries full history every turn). Card tools (AskUserQuestion/
// ExitPlanMode) are excluded — their resolution is the card answer, not a row.
// `cardIds` = tool_use_ids already surfaced as cards; `seen` = ids already
// emitted (mutated). Returns 0..N `{type:"user"}` envelopes.
// NOTE: `seen` grows one entry per tool_use over the session, and each request
// re-scans full history — both bounded by a single session's tool count, fine
// in practice. `seen` is per-process, so it doesn't survive a preload restart
// mid-session (would re-emit already-seen results; harmless — normalizer dedups
// the resulting row by tool_use_id).
export function extractToolResultEnvelopes(body, cardIds, seen) {
  let obj = body;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return [];
    }
  }
  const messages = obj?.messages;
  if (!Array.isArray(messages)) return [];
  const out = [];
  for (const m of messages) {
    if (m?.role !== "user" || !Array.isArray(m.content)) continue;
    for (const block of m.content) {
      if (block?.type !== "tool_result") continue;
      const id = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
      if (!id || seen.has(id) || cardIds.has(id)) continue;
      seen.add(id);
      out.push({ type: "user", message: { role: "user", content: [block] } });
    }
  }
  return out;
}

const DISABLED = process.env.VAKKA_DISABLE_PTY_PRELOAD === "1";
const isClaude =
  typeof process.execPath === "string" && process.execPath.includes("/claude/versions/");
// Posts to the manager's PID-keyed ingest server (default 127.0.0.1:4317).
const INGEST = (process.env.VAKKA_PTY_INGEST_URL || "http://127.0.0.1:4317").replace(/\/+$/, "");
const PID = process.pid;

// A subagent (Task tool) runs IN-PROCESS through this same tapped globalThis.fetch.
// Its /v1/messages requests carry `cc_is_subagent=true` in the billing-header
// system block; the main conversation's requests do not (verified live: main
// turns lack it, subagent turns have it, the non-streaming guard/classifier call
// lacks it and produces no SSE anyway). We must NOT mirror subagent streams into
// the main chat, nor emit a turn-end `result` for them — that would clear the
// frontend's busy/Stop state mid-parent-turn. Fail SAFE: if the body can't be
// parsed or the marker is absent, treat it as the main stream so we never drop it.
export function isSubagentRequest(body) {
  let obj = body;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return false;
    }
  }
  const sys = obj?.system;
  const hay = Array.isArray(sys)
    ? sys.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n")
    : typeof sys === "string"
      ? sys
      : "";
  return /cc_is_subagent=true/.test(hay);
}

if (!DISABLED && isClaude) {
  const origFetch = globalThis.fetch;
  const isMessagesUrl = (u) => typeof u === "string" && u.includes("/v1/messages");
  const inputToUrl = (input) =>
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input instanceof Request
          ? input.url
          : String(input?.url ?? input);

  // Failures are swallowed — the tap is passive; a down ingest server must never affect claude's real fetch.
  const post = (path, body) => {
    try {
      origFetch
        .call(globalThis, `${INGEST}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
        .catch(() => {});
    } catch {}
  };

  // Session-scoped state for tool_result mirroring (see extractToolResultEnvelopes):
  // `cardToolIds` = tool_use_ids surfaced as cards (excluded from tool_result rows);
  // `seenResultIds` = tool_use_ids already mirrored (request bodies carry full history).
  const cardToolIds = new Set();
  const seenResultIds = new Set();

  // Read an outgoing request body as text without disturbing claude's own copy.
  const readRequestBody = async (input, init) => {
    try {
      if (init && typeof init.body === "string") return init.body;
      if (input instanceof Request) return await input.clone().text();
    } catch {}
    return null;
  };

  globalThis.fetch = async function ptyTapFetch(input, init) {
    const url = inputToUrl(input);
    const match = isMessagesUrl(url);
    // Tap the OUTGOING request for tool_results the CLI computed locally and is
    // sending back to the model (Bash/Edit output etc.). These never appear in
    // a response stream, so without this the tool_use row spins forever.
    // Subagent (Task) streams run through this same fetch — don't mirror them
    // into the main chat, and don't tap their tool_results either.
    let isSub = false;
    if (match) {
      const reqBody = await readRequestBody(input, init);
      if (reqBody) {
        isSub = isSubagentRequest(reqBody);
        if (!isSub) {
          for (const env of extractToolResultEnvelopes(reqBody, cardToolIds, seenResultIds)) {
            post(`/pty-ingest/${PID}/output`, env);
          }
        }
      }
    }
    const res = await origFetch.call(this, input, init);
    if (match && !isSub && res.body) {
      try {
        const clone = res.clone();
        (async () => {
          const reader = clone.body.getReader();
          const dec = new StreamDecoder();
          const parser = new SseParser();
          const asm = new StreamAssembler();
          const acc = new ToolUseAccumulator();
          const emit = (text) => {
            for (const evt of parser.push(text)) {
              // Assemble raw SSE → SDK-wrapper envelope shapes the pipeline
              // understands (stream_event deltas + one assistant at message_stop).
              for (const out of asm.push(evt)) {
                post(`/pty-ingest/${PID}/output`, out);
              }
              // Card detection (AskUserQuestion / ExitPlanMode) is independent.
              const card = toolUseToCardEnvelope(acc.onEvent(evt));
              if (card) {
                if (card.payload?.toolUseId) cardToolIds.add(card.payload.toolUseId);
                post(`/pty-ingest/${PID}/${card.subtopic}`, card.payload);
              }
            }
          };
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) {
                emit(dec.decode()); // flush any incomplete trailing UTF-8
                break;
              }
              emit(dec.decode(value));
            }
          } finally {
            try {
              reader.releaseLock();
            } catch {}
            // Stream ended without a message_stop (network drop, abort,
            // gateway error mid-message): _msg is still set. Emit a result so
            // the frontend's busy/Stop state doesn't stick forever — there is
            // no other turn-end signal in pty mode.
            if (asm._msg) {
              post(`/pty-ingest/${PID}/output`, { type: "result", subtype: "aborted" });
            }
          }
        })().catch(() => {});
      } catch {}
    }
    return res;
  };
}
