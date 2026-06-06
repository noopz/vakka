// pty-spawned adapter preload. Runs INSIDE the compiled claude binary
// (BUN_OPTIONS=--preload). Taps globalThis.fetch, tees the /v1/messages SSE,
// and forwards each event to the manager's PID-keyed ingest endpoint, which
// republishes onto the normal `output` MQTT topic. Host-agnostic: matches any
// `/v1/messages` URL (enterprise gateway is gateway.internal.example, NOT
// api.anthropic.com — spike S6).
import { SseParser } from "./sse-parser.js";
import { StreamDecoder } from "./stream-decode.js";

// Pure: map one SSE event to an output message (or null if not row-producing).
// We pass SDK-shaped messages through; normalizeSdkEnvelope already understands
// the streaming envelope types it cares about and returns [] for the rest.
export function sseEventToOutputMessage(evt) {
  if (!evt?.data) return null;
  return evt.data; // data is already the {type, ...} SDK-stream shape
}

const DISABLED = process.env.VAKKA_DISABLE_PTY_PRELOAD === "1";
const isClaude =
  typeof process.execPath === "string" && process.execPath.includes("/claude/versions/");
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
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            for (const evt of parser.push(dec.decode(value))) {
              const msg = sseEventToOutputMessage(evt);
              if (msg) post(`/pty-ingest/${PID}/output`, msg);
            }
          }
        })().catch(() => {});
      } catch {}
    }
    return res;
  };
}
