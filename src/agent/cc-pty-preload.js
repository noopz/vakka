// pty-spawned adapter preload. Runs INSIDE the compiled claude binary
// (BUN_OPTIONS=--preload). Taps globalThis.fetch, tees the /v1/messages SSE,
// and forwards each event to the manager's PID-keyed ingest endpoint, which
// republishes onto the normal `output` MQTT topic. Host-agnostic: matches any
// `/v1/messages` URL (enterprise gateway is gateway.internal.example, NOT
// api.anthropic.com — spike S6).
import { SseParser } from "./sse-parser.js";
import { StreamDecoder } from "./stream-decode.js";

// Pure: returns the raw parsed SSE data (the SDK-stream envelope object) or
// null for unframed/dataless events. Filtering of non-row-producing types is
// done downstream by normalizeSdkEnvelope, not here.
export function sseEventToOutputMessage(evt) {
  if (!evt?.data) return null;
  return evt.data; // data is already the {type, ...} SDK-stream shape
}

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

const DISABLED = process.env.VAKKA_DISABLE_PTY_PRELOAD === "1";
const isClaude =
  typeof process.execPath === "string" && process.execPath.includes("/claude/versions/");
// Posts to the manager's PID-keyed ingest server (default 127.0.0.1:4317).
const INGEST = (process.env.VAKKA_PTY_INGEST_URL || "http://127.0.0.1:4317").replace(/\/+$/, "");
const PID = process.pid;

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

  globalThis.fetch = async function ptyTapFetch(input, init) {
    const url = inputToUrl(input);
    const res = await origFetch.call(this, input, init);
    if (isMessagesUrl(url) && res.body) {
      try {
        const clone = res.clone();
        (async () => {
          const reader = clone.body.getReader();
          const dec = new StreamDecoder();
          const parser = new SseParser();
          const acc = new ToolUseAccumulator();
          const emit = (text) => {
            for (const evt of parser.push(text)) {
              const msg = sseEventToOutputMessage(evt);
              if (msg) post(`/pty-ingest/${PID}/output`, msg);
              const card = toolUseToCardEnvelope(acc.onEvent(evt));
              if (card) post(`/pty-ingest/${PID}/${card.subtopic}`, card.payload);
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
          }
        })().catch(() => {});
      } catch {}
    }
    return res;
  };
}
