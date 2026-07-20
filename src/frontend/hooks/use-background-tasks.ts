// Shared background-task polling for the chat surfaces.
//
// PreviewView (snoop) and ChatView (owned sessions) each carried an identical
// trio of signals + a visibility-gated 4s fetchBackgroundTasks poll, and the
// copies had already drifted (interval gating, reset-on-change). One hook,
// one contract: pass the SDK session id + project path; get live-updating
// signals back. Pass `enabled: false` to mount without polling (e.g. a
// non-live preview still gets one initial fetch, no interval).
import { useEffect } from "preact/hooks";
import { useSignal } from "@preact/signals";
import { fetchBackgroundTasks } from "../services/api.js";
import type { BackgroundTask, QueuedMessage } from "../../shared/background-task-types.js";

export function useBackgroundTasks(
  sdkId: string | null,
  projectPath: string | null,
  opts: { live?: boolean; intervalMs?: number } = {},
) {
  const bgTasks = useSignal<BackgroundTask[]>([]);
  const turnInFlight = useSignal(false);
  const queuedMsgs = useSignal<QueuedMessage[]>([]);
  const live = opts.live ?? true;
  const intervalMs = opts.intervalMs ?? 4000;

  useEffect(() => {
    bgTasks.value = [];
    turnInFlight.value = false;
    queuedMsgs.value = [];
    if (!sdkId || !projectPath) return;
    let cancelled = false;
    const poll = () => {
      // Gate on the tab being actually hidden (NOT document.hasFocus(), which
      // is false whenever any other app window has focus — see the snoop-view
      // side-by-side freeze bug).
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      fetchBackgroundTasks(sdkId, projectPath)
        .then((res) => {
          if (cancelled) return;
          bgTasks.value = res.tasks;
          turnInFlight.value = res.turnInFlight;
          queuedMsgs.value = res.queued ?? [];
        })
        .catch(() => {});
    };
    poll();
    let timer: ReturnType<typeof setInterval> | null = null;
    if (live) timer = setInterval(poll, intervalMs);
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [sdkId, projectPath, live]);

  return { bgTasks, turnInFlight, queuedMsgs };
}
