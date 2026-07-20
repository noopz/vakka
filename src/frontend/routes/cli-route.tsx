// /cli/:sdkId — slug-less CLI snoop chat view. CLI sessions whose cwd isn't a
// registered project (or that we open ephemerally via "view once") have no
// slug to route through, so they get their own slug-less URL keyed on the SDK
// session id.
//
// Unlike a Vakka-owned session, an external CLI session has NO rows in the
// Vakka DB — it only ever wrote to its on-disk jsonl. So a bare ChatView
// (which fetches /messages from the DB) renders empty. We must resolve the
// jsonl transcript candidate ourselves and pin `previewSession`, exactly the
// way chat-route's ensurePreview does for a cold-loaded /p/:slug/s/:id URL.
// PreviewView then renders the jsonl read-only and live-tails it when the
// candidate is live.
import { useEffect } from "preact/hooks";
import { ChatView } from "../views/chat-view.js";
import {
  currentSessionId,
  previewSession,
  previewLookupSettled,
  liveView,
  projects,
  projectSessions,
} from "../signals/index.js";
import { fetchProjectSessions } from "../services/api.js";
import type { ProjectSession } from "../services/api.js";
import { samePath } from "../../shared/paths.js";

export function CliRoute({ sdkId }: { sdkId: string }) {
  if (currentSessionId.value !== sdkId) {
    currentSessionId.value = sdkId;
  }

  useEffect(() => {
    // Already resolved a preview for this id? leave it.
    if (previewSession.value?.candidate.sdk_session_id === sdkId) {
      previewLookupSettled.value = sdkId;
      return;
    }
    // Different id pinned from a prior route — drop it so PreviewView doesn't
    // render the stale transcript over this one.
    if (previewSession.value && previewSession.value.candidate.sdk_session_id !== sdkId) {
      previewSession.value = null;
    }
    if (previewLookupSettled.value !== sdkId) {
      previewLookupSettled.value = null;
    }

    const matches = (r: ProjectSession) => r.sdk_session_id === sdkId;

    let cancelled = false;
    const resolve = async () => {
      // 1) Already-loaded buckets (project-home / sidebar may have fetched
      //    this cwd's listing already).
      for (const [bucketKey, list] of projectSessions.value.entries()) {
        const hit = list.find(matches);
        if (hit) {
          previewSession.value = { candidate: hit, project_path: bucketKey };
          previewLookupSettled.value = sdkId;
          return;
        }
      }

      // 2) Build the set of cwds worth fetching. The live-view feed is the
      //    authoritative source for an external CLI session's working dir —
      //    find the row owning this sdk id and take its project_path (when the
      //    cwd is a registered project) or its raw cwd (subdirectory / ad-hoc).
      //    Fall back to every known project path so a just-idled session whose
      //    process already exited still resolves.
      // Dedupe case-insensitively (shared/paths samePath): macOS paths like
      // /Users/x/Git/foo vs /Users/x/git/foo are the same dir, and fetching
      // both wastes a request / can double-cache the same bucket.
      const cwds: string[] = [];
      const addCwd = (c: string | null | undefined) => {
        if (c && !cwds.some((x) => samePath(x, c))) cwds.push(c);
      };
      const liveRow = liveView.value.find((r) => r.sdk_session_id === sdkId);
      if (liveRow) {
        addCwd(liveRow.project_path);
        addCwd(liveRow.cwd);
      }
      for (const p of projects.value) addCwd(p.path);

      for (const cwd of cwds) {
        try {
          const fetched = await fetchProjectSessions(cwd);
          if (cancelled) return;
          const next = new Map(projectSessions.value);
          next.set(cwd, fetched);
          projectSessions.value = next;
          const hit = fetched.find(matches);
          if (hit) {
            previewSession.value = { candidate: hit, project_path: cwd };
            previewLookupSettled.value = sdkId;
            return;
          }
        } catch {
          /* try next cwd */
        }
      }

      if (!cancelled) {
        // Couldn't resolve — settle so ChatView surfaces the stale hint
        // instead of an indefinite empty state.
        previewLookupSettled.value = sdkId;
      }
    };
    resolve();
    return () => {
      cancelled = true;
    };
  }, [sdkId]);

  useEffect(
    () => () => {
      currentSessionId.value = null;
      previewSession.value = null;
    },
    [],
  );

  return <ChatView />;
}
