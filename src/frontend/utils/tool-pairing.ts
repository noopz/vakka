// Pair tool_result rows with their originating tool_use's input, in O(n).
//
// Three renderers show tool results (ChatView, PreviewView, the subagent
// drill-in in BackgroundTasksPanel). Two of them previously did a linear
// `.find` per result INSIDE the row map (O(n²) per render, re-run on every
// poll tick) and the third forgot the pairing entirely — so expanding an
// Edit/Bash inside a subagent transcript showed no diff/command. One helper,
// one behavior.
import type { NormalizedMessage } from "../../shared/message-types.js";

export function buildToolInputMap(
  rows: readonly NormalizedMessage[] | null | undefined,
): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  if (rows) {
    for (const m of rows) {
      if (m.kind === "tool_use") map.set(m.toolUseId, m.toolInput);
    }
  }
  return map;
}
