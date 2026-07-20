// Background-agent / background-bash task tree for the snoop view.
//
// CC flushes the parent transcript per-turn, but Task subagents and background
// bash write their own artifacts incrementally — so this panel is the live
// window into a long multi-agent turn. Status comes from authoritative
// <task-notification> records; expanding a row lazily fetches the subagent's
// full transcript or the bash task's stdout.
import { useSignal } from "@preact/signals";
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

  const toggle = async () => {
    expanded.value = !expanded.value;
    if (!expanded.value) return;
    if (task.kind === "subagent" && rows.value === null && task.agentId) {
      loading.value = true;
      try {
        rows.value = await fetchSubagentTranscript(sdkId, task.agentId, projectPath);
      } catch {
        rows.value = [];
      } finally {
        loading.value = false;
      }
    } else if (task.kind === "bash" && bashOut.value === null) {
      loading.value = true;
      try {
        bashOut.value = await fetchBashTaskOutput(sdkId, task.taskId, projectPath);
      } catch {
        bashOut.value = "";
      } finally {
        loading.value = false;
      }
    }
  };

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
