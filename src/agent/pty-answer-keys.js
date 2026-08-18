// Map a structured card answer to the PTY keystroke sequence that satisfies
// claude's native Ink prompt. THE version-coupled surface — auto-heal
// regenerates this mapping when a CC version changes the widget behavior.
// Keys proven against claude 2.1.160 (spike S5b): Down=\x1b[B, confirm=\r.
// Re-verified live against claude 2.1.224.
const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";
const SPACE = " ";

export function answerToKeys(answer) {
  switch (answer.kind) {
    case "select": {
      const { options, chosenIndex } = answer;
      if (chosenIndex < 0 || chosenIndex >= options.length) {
        throw new Error(`chosenIndex ${chosenIndex} out of range for ${options.length} options`);
      }
      const keys = [];
      for (let i = 0; i < chosenIndex; i++) keys.push(DOWN);
      keys.push(ENTER);
      return keys;
    }
    case "multiselect": {
      const { options, chosenIndexes } = answer;
      const want = new Set(chosenIndexes);
      for (const idx of want) {
        if (idx < 0 || idx >= options.length) {
          throw new Error(`chosenIndex ${idx} out of range for ${options.length} options`);
        }
      }
      const keys = [];
      for (let i = 0; i < options.length; i++) {
        if (want.has(i)) keys.push(SPACE);
        if (i < options.length - 1 && hasRemaining(want, i, options.length)) keys.push(DOWN);
      }
      keys.push(ENTER);
      return keys;
    }
    case "text":
      return [answer.text, ENTER];
    case "plan":
      return answer.accept ? [ENTER] : [ESC];
    case "permission":
      // Deny CANCELS (Esc) rather than navigating to a "No" option.
      //
      // This used to be [DOWN, ENTER], written when the dialog was Yes/No. The
      // dialog grew a middle option, so on 2.1.224 that sequence lands on
      //   ❯1. Yes
      //    2. Yes, allow all edits during this session   <-- [DOWN, ENTER] hits this
      //    3. No
      // i.e. deny APPROVED the tool call AND granted a session-wide blanket
      // approval. Verified live: the file was written in the deny run.
      //
      // Counting DOWNs to reach "No" would just re-hardcode today's option
      // count and fail unsafe again the next time the dialog changes. The
      // dialog's own footer offers "Esc to cancel", which is position-
      // independent, so deny sends Esc — the same reject key the plan card
      // already uses. A deny must never submit a selection.
      return answer.allow ? [ENTER] : [ESC];
    default:
      throw new Error(`unknown answer kind: ${answer.kind}`);
  }
}

// Move down only while there is still a wanted index after position i.
function hasRemaining(want, i, optionCount) {
  for (let j = i + 1; j < optionCount; j++) if (want.has(j)) return true;
  return false;
}
