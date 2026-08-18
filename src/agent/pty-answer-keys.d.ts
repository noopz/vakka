// Type declarations for pty-answer-keys.js — the version-coupled mapping from a
// structured card answer to the PTY keystroke sequence for claude's native
// Ink prompt. Kept as .js (auto-heal regenerates it), so a sibling .d.ts gives
// the .ts importers (pty-spawn.ts) types under strict mode.

export type CardAnswer =
  | { kind: "select"; options: string[]; chosenIndex: number }
  | { kind: "multiselect"; options: string[]; chosenIndexes: number[] }
  | { kind: "text"; text: string }
  | { kind: "plan"; accept: boolean }
  | { kind: "permission"; allow: boolean };

export function answerToKeys(answer: CardAnswer): string[];
