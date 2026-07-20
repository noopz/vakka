// Background-agent / background-bash task tree for the snoop view.
//
// CC flushes the parent transcript per-turn, but Task subagents and background
// bash write their own artifacts incrementally — so this panel is the live
// window into a long multi-agent turn. Status comes from authoritative
// <task-notification> records; expanding a row lazily fetches the subagent's
// full transcript or the bash task's stdout.
import { useSignal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { Clickable } from "./clickable.js";
import { MessageBlock } from "./message-block.js";
import { ToolResultBlock } from "./tool-result-block.js";
import { fetchSubagentTranscript, fetchBashTaskOutput } from "../services/api.js";
import { buildToolInputMap } from "../utils/tool-pairing.js";
import type { BackgroundTask } from "../../shared/background-task-types.js";
import type { NormalizedMessage } from "../../shared/message-types.js";

const STATUS_DOT: Record<BackgroundTask["status"], string> = {
  running: "running",
  completed: "done",
  failed: "failed",
  killed: "failed",
};

function fmtUsage(u: BackgroundTask["usage"]): string {
  if (!u) return "";
  const tok = u.tokens >= 1000 ? `${(u.tokens / 1000).toFixed(1)}k` : String(u.tokens);
  const dur = u.durationMs >= 1000 ? `${Math.round(u.durationMs / 1000)}s` : `${u.durationMs}ms`;
  return `${tok} tok · ${u.toolUses} tools · ${dur}`;
}

function TaskRow({
  task,
  sdkId,
  projectPath,
}: {
  task: BackgroundTask;
  sdkId: string;
  projectPath: string;
}) {
  const expanded = useSignal(false);
  const loading = useSignal(false);
  const rows = useSignal<NormalizedMessage[] | null>(null);
  const bashOut = useSignal<string | null>(null);

  const toggle = () => {
    expanded.value = !expanded.value;
  };

  // Load the drill-in content while expanded. A RUNNING task keeps writing its
  // artifact, so we poll while open (previously it fetched exactly once per row
  // lifetime, freezing a running agent's transcript at its first snapshot). The
  // effect also re-runs when task.status flips to terminal, capturing the final
  // output. The spinner shows only on first open; background refreshes update in
  // place. `cancelled` guards against a late resolve after collapse/unmount.
  useEffect(() => {
    if (!expanded.value) return;
    let cancelled = false;
    const load = async (showSpinner: boolean) => {
      if (showSpinner) loading.value = true;
      try {
        if (task.kind === "subagent" && task.agentId) {
          const r = await fetchSubagentTranscript(sdkId, task.agentId, projectPath);
          if (!cancelled) rows.value = r;
        } else if (task.kind === "bash") {
          const o = await fetchBashTaskOutput(sdkId, task.taskId, projectPath);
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
    const first = task.kind === "subagent" ? rows.value === null : bashOut.value === null;
    void load(first);
    if (task.status !== "running") return () => {
      cancelled = true;
    };
    const iv = setInterval(() => void load(false), 3000);
    return () => {
      cancelled = true;
      clearInterval(iv);
    };
    // rows/bashOut/loading are stable useSignal refs — not deps.
  }, [expanded.value, task.status, task.kind, task.agentId, task.taskId, sdkId, projectPath]);

  return (
    <div class={`bgtask bgtask-${STATUS_DOT[task.status]}`}>
      <Clickable class="bgtask-header" onClick={toggle}>
        <span class={`bgtask-dot ${STATUS_DOT[task.status]}`} />
        <span class="bgtask-kind">{task.kind === "subagent" ? "agent" : "bash"}</span>
        <span class="bgtask-title">{task.title}</span>
        {task.usage && <span class="bgtask-usage">{fmtUsage(task.usage)}</span>}
        <span class="bgtask-toggle">{expanded.value ? "▾" : "▸"}</span>
      </Clickable>
      {expanded.value && (
        <div class="bgtask-body">
          {loading.value && <div class="bgtask-loading">Loading…</div>}
          {task.summary && <div class="bgtask-summary">{task.summary}</div>}
          {task.kind === "subagent" &&
            (() => {
              // Same tool_use→toolInput pairing the main transcript views do,
              // so expanding an Edit/Bash here shows the diff/command body.
              const toolInputs = buildToolInputMap(rows.value);
              return rows.value?.map((m) => {
                if (m.kind === "user") return <MessageBlock key={m.id} kind="user" content={m.text} />;
                if (m.kind === "assistant") return <MessageBlock key={m.id} kind="assistant" content={m.text} />;
                if (m.kind === "tool_result") {
                  if (m.toolName === "AskUserQuestion" || m.toolName === "ExitPlanMode") return null;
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
              });
            })()}
          {task.kind === "bash" && bashOut.value !== null && (
            <pre class="bgtask-bash-output">{bashOut.value || "(no output)"}</pre>
          )}
        </div>
      )}
    </div>
  );
}

export function BackgroundTasksPanel({
  tasks,
  sdkId,
  projectPath,
}: {
  tasks: BackgroundTask[];
  sdkId: string;
  projectPath: string;
}) {
  const open = useSignal(true);
  if (tasks.length === 0) return null;
  const running = tasks.filter((t) => t.status === "running").length;
  return (
    <div class="bgtask-panel">
      <Clickable
        class="bgtask-panel-head"
        onClick={() => {
          open.value = !open.value;
        }}
      >
        <span class="bgtask-panel-toggle">{open.value ? "▾" : "▸"}</span>
        <span class="bgtask-panel-title">Background agents</span>
        <span class="bgtask-panel-count">
          {tasks.length}
          {running > 0 ? ` · ${running} running` : ""}
        </span>
      </Clickable>
      {open.value && (
        <div class="bgtask-panel-list">
          {tasks.map((t) => (
            <TaskRow key={`${t.kind}:${t.taskId}`} task={t} sdkId={sdkId} projectPath={projectPath} />
          ))}
        </div>
      )}
    </div>
  );
}
