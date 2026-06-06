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

const DISABLED = process.env.VAKKA_DISABLE_PTY_PRELOAD === "1";
const isClaude =
  typeof process.execPath === "string" && process.execPath.includes("/claude/versions/");
// Default port is a placeholder; Task 10 owns the real ingest server.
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
          const emit = (text) => {
            for (const evt of parser.push(text)) {
              const msg = sseEventToOutputMessage(evt);
              if (msg) post(`/pty-ingest/${PID}/output`, msg);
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
