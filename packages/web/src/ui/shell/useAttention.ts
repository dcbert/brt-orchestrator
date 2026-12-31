import { useEffect } from "react";
import { countNeedsYou } from "../../board/model.ts";
import { useFeed, useFeedStore } from "../../feed/react.tsx";
import { browserPermission, decideNotes, documentTitle, notifyEnabled, NOTIFY_LOOK_KEY, NOTIFY_MINE_KEY, type Seen } from "../../notify.ts";
import { mutedProjects } from "../../projects/mute.ts";
import { navigate, runHref } from "../../route.ts";
import { useAuth } from "../shared/useAuth.ts";

// Every run that needs the person, whatever project is in focus, as the notifications: a tab in the background must
// not hide a run of another project.
export function useDocumentTitle() {
  const count = useFeed((s) => countNeedsYou(Object.values(s.runs)));
  useEffect(() => {
    document.title = documentTitle(count);
  }, [count]);
}

export type ShowNote = (title: string, body: string, runId: string) => void;

const showBrowserNote: ShowNote = (title, body, runId) => {
  const note = new Notification(title, { body, tag: `brt-${runId}` });
  note.onclick = () => {
    window.focus();
    navigate(runHref(runId));
    note.close();
  };
};

// Listens to the store directly, so a run change costs no render.
export function useBrowserNotifications(show: ShowNote = showBrowserNote) {
  const store = useFeedStore();
  // The shared login is no user, so the choice does nothing there.
  const me = useAuth().user?.id;
  useEffect(() => {
    let seen: Seen | null = null;
    const check = () => {
      const s = store.getState();
      const allowed = notifyEnabled() && browserPermission() === "granted";
      const projects = s.settings?.projects ?? [];
      const result = decideNotes({ seen, runs: s.runs, ready: s.ready, snapshots: s.snapshots, allowed, looksAllowed: notifyEnabled(NOTIFY_LOOK_KEY), projects, muted: mutedProjects(projects), onlyOf: notifyEnabled(NOTIFY_MINE_KEY) ? me : undefined });
      seen = result.seen;
      for (const n of result.notes) show(n.title, n.body, n.runId);
    };
    check();
    return store.subscribe(check);
  }, [store, show, me]);
}
