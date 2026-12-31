import { useEffect, useState } from "react";
import { announce, onAnnounce, saidOfRuns, type RunsBefore } from "../../announce.ts";
import { useFeedStore } from "../../feed/react.tsx";
import { inMutedProject, notifyEnabled, NOTIFY_MINE_KEY } from "../../notify.ts";
import { startedOrClaimed } from "../../people/model.ts";
import { planOf, planOpen, planStage } from "../../plan/model.ts";
import { mutedProjects } from "../../projects/mute.ts";
import { useAuth } from "../shared/useAuth.ts";

const KEPT_MS = 10_000;

// The one place that tells a screen reader what happened. It is there before its first text, because a region that
// comes together with its text is often not read. Each text is a new element, so the same words are read again.
export function Announcer({ open }: { open: string | null }) {
  const store = useFeedStore();
  const me = useAuth().user?.id;
  const [texts, setTexts] = useState<readonly { id: number; text: string }[]>([]);

  useEffect(() => {
    let id = 0;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const off = onAnnounce((text) => {
      const entry = { id: ++id, text };
      setTexts((now) => [...now, entry]);
      const timer = setTimeout(() => {
        timers.delete(timer);
        setTexts((now) => now.filter((t) => t !== entry));
      }, KEPT_MS);
      timers.add(timer);
    });
    return () => {
      off();
      for (const timer of timers) clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    let before: RunsBefore | null = null;
    const check = () => {
      const s = store.getState();
      const projects = s.settings?.projects ?? [];
      const muted = mutedProjects(projects);
      const onlyOf = notifyEnabled(NOTIFY_MINE_KEY) ? me : undefined;
      const result = saidOfRuns({
        before,
        runs: s.runs,
        ready: s.ready,
        snapshots: s.snapshots,
        open,
        // The plan of the open run has its own sentences (usePlanChange.ts).
        silent: (run) => (run.id === open ? planOpen(planStage(run, planOf(s.events[run.id] ?? []), s.replayed[run.id])) : inMutedProject(run, projects, muted) || (onlyOf !== undefined && !startedOrClaimed(run, onlyOf))),
      });
      before = result.before;
      for (const text of result.said) announce(text);
    };
    check();
    return store.subscribe(check);
  }, [store, open, me]);

  return (
    // aria-live is written out too: an open dialog hides the rest of the page from a screen reader, but not such an element.
    // Not translated: a translated text would be a second change here, and a screen reader would read it twice.
    <div translate="no" lang="en" role="status" aria-live="polite" aria-atomic="false" className="sr-only" data-testid="announcer">
      {texts.map((t) => (
        <p key={t.id}>{t.text}</p>
      ))}
    </div>
  );
}
