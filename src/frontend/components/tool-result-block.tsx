import { useSignal } from "@preact/signals";
import { Clickable } from "./clickable.js";
import { parseAnsi, stripAnsi } from "../utils/ansi.js";

interface ToolResultBlockProps {
  toolName: string;
  output: string;
  isError: boolean;
  toolSummary?: string;
  toolInput?: Record<string, unknown> | null;
}

// Map named ANSI colors → vakka palette tokens (themed, not raw terminal).
const ANSI_FG: Record<string, string> = {
  black: "var(--fg-3)",
  red: "var(--danger)",
  green: "var(--running)",
  yellow: "var(--amber)",
  blue: "var(--blue)",
  magenta: "var(--violet-soft)",
  cyan: "var(--cli)",
  white: "var(--fg-0)",
  brightblack: "var(--fg-2)",
  brightred: "var(--danger)",
  brightgreen: "var(--running)",
  brightyellow: "var(--amber)",
  brightblue: "var(--blue)",
  brightmagenta: "var(--violet-soft)",
  brightcyan: "var(--cli)",
  brightwhite: "var(--fg-0)",
};

// Render ANSI-coded text as themed, escaped span segments. Preact escapes the
// text of each <span>, so no HTML injection is possible from tool output.
function AnsiText({ text }: { text: string }) {
  const segs = parseAnsi(text);
  return (
    <>
      {segs.map((s, i) => {
        const style: Record<string, string> = {};
        if (s.fg && ANSI_FG[s.fg]) style.color = ANSI_FG[s.fg];
        if (s.bold) style.fontWeight = "700";
        if (s.dim) style.opacity = "0.6";
        return Object.keys(style).length > 0 ? (
          <span key={i} style={style}>
            {s.text}
          </span>
        ) : (
          <span key={i}>{s.text}</span>
        );
      })}
    </>
  );
}

export function ToolResultBlock({
  toolName,
  output,
  isError,
  toolSummary,
  toolInput,
}: ToolResultBlockProps) {
  const expanded = useSignal(false);
  const lines = output.split("\n");
  const firstLine = lines[0] ?? "";
  const summary = toolSummary?.trim() ?? "";
  // Collapsed preview is plain text — strip any ANSI so the headline stays clean.
  const headline = summary || stripAnsi(firstLine).slice(0, 120);
  const truncatedHeadline = headline.length > 140 ? headline.slice(0, 140) : headline;
  const hasMore =
    output.trim().length > 0 ||
    lines.length > 1 ||
    firstLine.length > 120 ||
    headline.length > 140 ||
    !!toolInput;

  return (
    <div class={`tool-result ${isError ? "tool-result-error" : ""}`}>
      <Clickable
        class="tool-result-header"
        onClick={() => {
          if (hasMore) expanded.value = !expanded.value;
        }}
        disabled={!hasMore}
      >
        <span class="tool-result-icon">{isError ? "✗" : "✓"}</span>
        <span class="tool-result-name">{toolName}</span>
        <span class="tool-result-preview">
          {truncatedHeadline}
          {hasMore && !expanded.value ? "…" : ""}
        </span>
        {hasMore && <span class="tool-result-toggle">{expanded.value ? "▾" : "▸"}</span>}
      </Clickable>
      {expanded.value && (
        <div class="tool-result-body">
          {toolInput && <ToolInputView toolName={toolName} input={toolInput} />}
          {output.trim().length > 0 && (
            <pre class="tool-result-output">
              <AnsiText text={output} />
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

function ToolInputView({ toolName, input }: { toolName: string; input: Record<string, unknown> }) {
  // Edit / MultiEdit: show old_string → new_string as a unified-ish diff.
  if (
    toolName === "Edit" &&
    typeof input.old_string === "string" &&
    typeof input.new_string === "string"
  ) {
    return <DiffView oldStr={input.old_string} newStr={input.new_string} />;
  }
  if (toolName === "MultiEdit" && Array.isArray((input as any).edits)) {
    const edits = (input as any).edits as Array<{ old_string: string; new_string: string }>;
    return (
      <div class="tool-input-multi">
        {edits.map((e, i) => (
          <div key={i} class="tool-input-multi-edit">
            <div class="tool-input-multi-label">edit {i + 1}</div>
            <DiffView oldStr={e.old_string ?? ""} newStr={e.new_string ?? ""} />
          </div>
        ))}
      </div>
    );
  }
  // Write: show the file contents.
  if (toolName === "Write" && typeof input.content === "string") {
    return <pre class="tool-input-content">{input.content}</pre>;
  }
  // Bash: show the command.
  if (toolName === "Bash" && typeof input.command === "string") {
    return <pre class="tool-input-command">$ {input.command}</pre>;
  }
  // Fallback: pretty-print JSON.
  return <pre class="tool-input-json">{JSON.stringify(input, null, 2)}</pre>;
}

function DiffView({ oldStr, newStr }: { oldStr: string; newStr: string }) {
  return (
    <pre class="tool-input-diff">
      {oldStr.split("\n").map((l, i) => (
        <div key={`o-${i}`} class="diff-line diff-removed">
          - {l}
        </div>
      ))}
      {newStr.split("\n").map((l, i) => (
        <div key={`n-${i}`} class="diff-line diff-added">
          + {l}
        </div>
      ))}
    </pre>
  );
}
