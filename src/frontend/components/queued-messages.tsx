// Pending input-queue messages — things the user typed while the agent was
// mid-turn that CC has queued but not yet delivered as a real turn. Rendered as
// ghosted "queued" user bubbles at the tail of the transcript so typed input
// never silently disappears while a long turn is in flight.
import type { QueuedMessage } from "../../shared/background-task-types.js";
import { isBlurMode, redactText } from "../utils/demo-mode.js";

export function QueuedMessages({ queued }: { queued: QueuedMessage[] }) {
  if (!queued || queued.length === 0) return null;
  const demo = isBlurMode();
  return (
    <div class="queued-msgs">
      <div class="queued-msgs-label">
        <span class="queued-msgs-dot" />
        {queued.length === 1 ? "1 message queued" : `${queued.length} messages queued`} · waiting to send
      </div>
      {queued.map((m, i) => (
        <div key={`${m.enqueuedAt}-${i}`} class="queued-msg">
          {demo ? redactText(m.content) : m.content}
        </div>
      ))}
    </div>
  );
}
