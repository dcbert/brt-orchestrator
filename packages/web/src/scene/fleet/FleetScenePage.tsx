import type { Machine, Run } from "@brt/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { useFeed, useFeedStore } from "../../feed/react.tsx";
import { useStaleSince } from "../../ui/shell/StatusLine.tsx";
import type { FeedStore } from "../../feed/store.ts";
import FleetScene, { type FleetSceneProps } from "./FleetScene.tsx";
import { buildFleetState, isWorking, type FoldCache } from "./model.ts";

// The page follows the events of the runs at work, newest first, to show their stages in detail, their
// subagents and how busy they are. Other runs are drawn from their run record alone.
const MAX_WATCHED = 32;
const TICK_MS = 2000;

// Kept while another page is open, so a run that was discarded is found where it was.
const outsideOf = new WeakMap<FeedStore, Set<string>>();

export default function FleetScenePage({ onReplay }: Pick<FleetSceneProps, "onReplay">) {
  const store = useFeedStore();
  const machinesById = useFeed((s) => s.machines);
  const runsById = useFeed((s) => s.runs);
  const events = useFeed((s) => s.events);
  const [now, setNow] = useState(() => Date.now());
  const cache = useRef<FoldCache>(new Map());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, []);

  const runs = useMemo<Run[]>(() => Object.values(runsById), [runsById]);
  const machines = useMemo<Machine[]>(() => Object.values(machinesById), [machinesById]);

  const watchKey = useMemo(
    () =>
      runs
        .filter((r) => isWorking(r.state))
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
        .slice(0, MAX_WATCHED)
        .map((r) => r.id)
        .sort()
        .join("\n"),
    [runs],
  );

  const watched = useRef(new Set<string>());
  useEffect(() => {
    const ids = new Set(watchKey ? watchKey.split("\n") : []);
    for (const id of watched.current) if (!ids.has(id)) store.unwatchRun(id);
    for (const id of ids) if (!watched.current.has(id)) store.watchRun(id);
    watched.current = ids;
  }, [store, watchKey]);
  useEffect(
    () => () => {
      for (const id of watched.current) store.unwatchRun(id);
      watched.current = new Set();
    },
    [store],
  );

  let outside = outsideOf.get(store);
  if (!outside) {
    outside = new Set();
    outsideOf.set(store, outside);
  }

  useEffect(() => {
    for (const id of cache.current.keys()) if (!(id in runsById)) cache.current.delete(id);
  }, [runsById]);

  const live = useMemo(() => buildFleetState(machines, runs, events, now, cache.current, outside), [machines, runs, events, now, outside]);

  const snapshot = useFeed((s) => s.snapshots);
  const fresh = useFeed((s) => s.status === "live" && s.ready);
  const staleSince = useStaleSince(fresh);
  const feed = useMemo(() => ({ live: fresh, snapshot, staleSince }), [fresh, snapshot, staleSince]);

  return <FleetScene live={live} feed={feed} {...(onReplay ? { onReplay } : {})} />;
}
