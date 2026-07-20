// Per-session PTY write serialization.
//
// Three independent writers share one claude PTY: chat input (bracketed paste
// + delayed Enter), the /context driver (char-by-char slash-command typing +
// Enter + Esc), and card-answer keystrokes. Unserialized, they interleave —
// e.g. a user message pasted mid-"/context" typing becomes "/conte<text>xt"
// and gets submitted to the model as a corrupted prompt.
//
// withPtyLock chains async critical sections per session id: each section
// starts only after the previous one settles (fulfilled OR rejected), so a
// throwing writer can never wedge the queue.
const tails = new Map<string, Promise<unknown>>();

export function withPtyLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const tail = tails.get(sessionId) ?? Promise.resolve();
  const run = tail.then(fn, fn);
  tails.set(
    sessionId,
    run.catch(() => {}),
  );
  return run;
}

/** Drop the chain for a finished session so the map doesn't grow unbounded. */
export function clearPtyLock(sessionId: string): void {
  tails.delete(sessionId);
}
