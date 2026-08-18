// Right-side inspector for the Agents view. Given the selected graph node it
// renders a header (title · agentType · model · status · tokens/tools/elapsed +
// a live staleness line from `lastActivityMs`), a body that depends on the
// node's kind, and — honestly — controls ONLY for the session-root node.
//
// Body by kind:
//   agent    → the subagent transcript (the same drill-in the background-tasks
//              panel uses: fetchSubagentTranscript + MessageBlock/ToolResultBlock
//              + tool-input pairing), refetched ~3s while the node is running.
//   bash     → the bash task's stdout tail (fetchBashTaskOutput).
//   workflow /
//   session /
//   phase    → the node's summary text; no transcript.
//
// Controls are deliberately honest (spec §6): subagents run in-process, so
// there is no per-agent stop — interrupting stops the whole session from the
// root. Only a `session` node gets Interrupt/Kill; everything else is
// observe-only with a note saying so.
import { useSignal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { Clickable } from "./clickable.js";
import { MessageBlock } from "./message-block.js";
import { ToolResultBlock } from "./tool-result-block.js";
import {
  fetchSubagentTranscript,
  fetchBashTaskOutput,
  interruptSession,
  killSession,
  requestStopTask,
} from "../services/api.js";
import { statusClass } from "./agent-status.js";
import { buildToolInputMap } from "../utils/tool-pairing.js";
import type { AgentGraphNode } from "../../shared/agent-graph-types.js";
import type { NormalizedMessage } from "../../shared/message-types.js";

export interface Staleness {
  text: string;
  stale: boolean;
}

// Pure staleness label from an mtime + a reference `now` (both epoch ms).
// <=30s reads "last activity Ns ago"; >30s flips to the amber "no activity for
// Ns". Null mtime → no line. A future mtime clamps to 0s (never negative).
export function stalenessLabel(
  lastActivityMs: number | null,
  now: number,
): Staleness | null {
  if (lastActivityMs == null) return null;
  const seconds = Math.round(Math.max(0, now - lastActivityMs) / 1000);
  if (seconds > 30) return { text: `no activity for ${seconds}s`, stale: true };
  return { text: `last activity ${seconds}s ago`, stale: false };
}

function fmtTokens(t: number | null): string | null {
  if (t == null) return null;
  return t >= 1000 ? `${(t / 1000).toFixed(1)}k tok` : `${t} tok`;
}

function fmtElapsed(ms: number | null): string | null {
  if (ms == null) return null;
  return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`;
}

const OBSERVE_ONLY_NOTE =
  "Observe-only — subagents run in-process; there's no per-agent stop " +
  "(interrupting stops the whole session from the root).";

// Transcript / stdout body. Keyed by node id at the call-site so its signals
// reset when the selection changes. A running node keeps writing its artifact,
// so we poll every 3s while open and re-run on the status→terminal flip to
// capture the final output; `cancelled` guards a late resolve after unmount.
function TranscriptBody({
  node,
  sdkId,
  projectPath,
}: {
  node: AgentGraphNode;
  sdkId: string;
  projectPath: string;
}) {
  const loading = useSignal(false);
  const rows = useSignal<NormalizedMessage[] | null>(null);
  const bashOut = useSignal<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async (showSpinner: boolean) => {
      if (showSpinner) loading.value = true;
      try {
        if (node.kind === "agent") {
          const r = await fetchSubagentTranscript(sdkId, node.id, projectPath);
          if (!cancelled) rows.value = r;
        } else if (node.kind === "bash") {
          const o = await fetchBashTaskOutput(sdkId, node.id, projectPath);
          if (!cancelled) bashOut.value = o;
        }
      } catch {
        if (!cancelled) {
          if (rows.value === null) rows.value = [];
          if (bashOut.value === null) bashOut.value = "";
        }
      } finally {
        if (!cancelled && showSpinner) loading.value = false;
      }
    };
    const first =
      node.kind === "agent" ? rows.value === null : bashOut.value === null;
    void load(first);
    if (node.status !== "running")
      return () => {
        cancelled = true;
      };
    const iv = setInterval(() => void load(false), 3000);
    return () => {
      cancelled = true;
      clearInterval(iv);
    };
    // rows/bashOut/loading are stable useSignal refs — not deps.
  }, [node.id, node.kind, node.status, sdkId, projectPath]);

  if (node.kind === "bash") {
    return (
      <div class="agent-insp-body">
        {loading.value && bashOut.value === null && (
          <div class="agent-insp-loading">Loading…</div>
        )}
        {bashOut.value !== null && (
          <pre class="bgtask-bash-output">{bashOut.value || "(no output)"}</pre>
        )}
      </div>
    );
  }

  // agent transcript — same tool_use→toolInput pairing the main views do so an
  // Edit/Bash inside the subagent transcript shows its diff/command body.
  const toolInputs = buildToolInputMap(rows.value);
  return (
    <div class="agent-insp-body">
      {loading.value && rows.value === null && (
        <div class="agent-insp-loading">Loading…</div>
      )}
      {rows.value?.length === 0 && (
        <div class="agent-insp-note">No transcript yet.</div>
      )}
      {rows.value?.map((m) => {
        if (m.kind === "user")
          return <MessageBlock key={m.id} kind="user" content={m.text} />;
        if (m.kind === "assistant")
          return <MessageBlock key={m.id} kind="assistant" content={m.text} />;
        if (m.kind === "tool_result") {
          if (m.toolName === "AskUserQuestion" || m.toolName === "ExitPlanMode")
            return null;
          return (
            <ToolResultBlock
              key={m.id}
              toolName={m.toolName}
              toolSummary={m.toolSummary}
              toolInput={toolInputs.get(m.toolUseId) ?? null}
              output={m.output}
              isError={m.isError}
            />
          );
        }
        return null;
      })}
    </div>
  );
}

export function AgentInspector({
  node,
  sdkId,
  projectPath,
}: {
  node: AgentGraphNode;
  sdkId: string;
  projectPath: string;
}) {
  // Live clock so the staleness line ticks without a data refresh.
  const now = useSignal(Date.now());
  useEffect(() => {
    const iv = setInterval(() => {
      now.value = Date.now();
    }, 1000);
    return () => clearInterval(iv);
  }, []);

  const busy = useSignal(false);
  const acted = useSignal<string | null>(null);

  const stale = stalenessLabel(node.lastActivityMs, now.value);
  const tokens = fmtTokens(node.tokens);
  const elapsed = fmtElapsed(node.durationMs);
  const isSession = node.kind === "session";
  const isBash = node.kind === "bash";
  // A finished node has no work left to stop, so the button is inert there.
  const terminal = ["done", "failed", "interrupted", "stale"].includes(
    statusClass(node.status),
  );

  const runControl = (
    label: string,
    fn: (id: string) => Promise<{ delivered?: boolean }>,
  ) => {
    if (busy.value) return;
    busy.value = true;
    acted.value = null;
    fn(sdkId)
      .then((r) => {
        // `delivered:false` means nothing live received the command (unknown id,
        // or a completed/dead session) — don't flash success when nothing acted.
        acted.value =
          r && r.delivered === false
            ? "not delivered — session not live"
            : `${label} sent`;
      })
      .catch(() => {
        acted.value = `${label} failed`;
      })
      .finally(() => {
        busy.value = false;
      });
  };

  // Best-effort, model-mediated stop for a background bash task. We deliver an
  // instruction the agent MAY honor via its TaskStop tool — we never claim the
  // task actually stopped. node.id is the task id the graph is keyed on.
  const requestStop = () => {
    if (busy.value) return;
    busy.value = true;
    acted.value = null;
    requestStopTask(sdkId, node.id)
      .then((r) => {
        // `delivered:false` means there was no live agent to receive the
        // instruction (session is reconnecting/dead) — don't imply it might
        // stop when nothing was even asked.
        acted.value = r.delivered
          ? "requested — the agent may stop it"
          : "not delivered — no live agent to ask";
      })
      .catch(() => {
        acted.value = "request failed to send";
      })
      .finally(() => {
        busy.value = false;
      });
  };

  return (
    <div class="agent-insp">
      <div class="agent-insp-head">
        <div class="agent-insp-titlerow">
          <span class={`agent-kind ${node.kind}`}>{node.kind}</span>
          <span class="agent-insp-title">{node.title}</span>
        </div>
        <div class="agent-insp-meta">
          {node.agentType && (
            <span class="agent-insp-tag">{node.agentType}</span>
          )}
          {node.model && <span class="agent-insp-tag">{node.model}</span>}
          <span class={`agent-insp-status ${node.status}`}>{node.status}</span>
        </div>
        <div class="agent-insp-metrics">
          {tokens && <span>{tokens}</span>}
          {node.toolUses != null && <span>{node.toolUses} tools</span>}
          {elapsed && <span>{elapsed}</span>}
        </div>
        {stale && (
          <div class={`agent-insp-stale${stale.stale ? " warn" : ""}`}>
            {stale.text}
          </div>
        )}
      </div>

      {isSession ? (
        <div class="agent-insp-controls">
          <Clickable
            as="button"
            class="btn btn-danger btn-small"
            disabled={busy.value}
            onClick={() => runControl("Interrupt", interruptSession)}
          >
            Interrupt
          </Clickable>
          <Clickable
            as="button"
            class="btn btn-danger btn-small"
            disabled={busy.value}
            onClick={() => runControl("Kill", killSession)}
          >
            Kill
          </Clickable>
          {acted.value && (
            <span class="agent-insp-acted">{acted.value}</span>
          )}
        </div>
      ) : isBash ? (
        <div class="agent-insp-controls">
          <Clickable
            as="button"
            class="btn btn-danger btn-small"
            disabled={busy.value || terminal}
            title="Best-effort — asks the agent to stop this task via its TaskStop tool. It may not comply."
            onClick={requestStop}
          >
            Request stop (best-effort)
          </Clickable>
          {terminal && (
            <span class="agent-insp-acted">task finished — nothing to stop</span>
          )}
          {acted.value && (
            <span class="agent-insp-acted">{acted.value}</span>
          )}
        </div>
      ) : (
        <div class="agent-insp-observe">{OBSERVE_ONLY_NOTE}</div>
      )}

      {node.kind === "agent" || node.kind === "bash" ? (
        <TranscriptBody
          key={node.id}
          node={node}
          sdkId={sdkId}
          projectPath={projectPath}
        />
      ) : (
        <div class="agent-insp-body">
          {node.summary ? (
            <div class="agent-insp-summary">{node.summary}</div>
          ) : (
            <div class="agent-insp-note">
              No transcript for a {node.kind} node.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
