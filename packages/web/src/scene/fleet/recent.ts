import { useSyncExternalStore } from "react";
import { useFeedStore } from "../../feed/react.tsx";
import type { FeedStore } from "../../feed/store.ts";
import { MAX_CHANGES, runChange, type RunChange } from "./changes.ts";

export type RecentLine = RunChange | { id: number; reconnectedAt: number };

export type Recent = {
  // When the list began; null before the first snapshot.
  since: number | null;
  // Newest first.
  lines: readonly RecentLine[];
  // Older lines fell off.
  cut: boolean;
};

type Collector = { subscribe(listener: () => void): () => void; get(): Recent };

const EMPTY: Recent = { since: null, lines: [], cut: false };

export function createCollector(store: FeedStore, now: () => number = Date.now): Collector {
  // `next` follows each frame; a page sees it once per flush of the store, as everything else.
  let next = EMPTY;
  let shown = EMPTY;
  let nextId = 0;
  const listeners = new Set<() => void>();

  const add = (line: RecentLine, older: readonly RecentLine[]) => {
    const lines = [line, ...older];
    next = { ...next, lines: lines.slice(0, MAX_CHANGES), cut: next.cut || lines.length > MAX_CHANGES };
  };

  const start = store.getState();
  if (start.ready && start.status === "live") next = shown = { ...EMPTY, since: now() };

  store.watchRuns({
    snapshot: () => {
      if (next.since === null) {
        next = { ...EMPTY, since: now() };
        return;
      }
      // Two reconnects with nothing between them are one gap.
      const [newest] = next.lines;
      add({ id: nextId++, reconnectedAt: now() }, newest && "reconnectedAt" in newest ? next.lines.slice(1) : next.lines);
    },
    run: (before, after, state) => {
      const change = next.since === null ? null : runChange(before, after, state.machines);
      if (change) add({ ...change, id: nextId++ }, next.lines);
    },
    reset: () => {
      next = EMPTY;
    },
  });
  store.subscribe(() => {
    if (next === shown) return;
    shown = next;
    for (const l of listeners) l();
  });
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get: () => shown,
  };
}

// One collector per feed store, from the first time the list is shown. It goes on while another page is open, so a
// person who follows a link of the list finds the list again.
const collectors = new WeakMap<FeedStore, Collector>();

export function useRecentChanges(): Recent {
  const store = useFeedStore();
  let collector = collectors.get(store);
  if (!collector) {
    collector = createCollector(store);
    collectors.set(store, collector);
  }
  return useSyncExternalStore(collector.subscribe, collector.get);
}
