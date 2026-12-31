import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { FeedState, FeedStore } from "./store.ts";

const FeedContext = createContext<FeedStore | null>(null);

export function FeedProvider({ store, children }: { store: FeedStore; children: ReactNode }) {
  return <FeedContext.Provider value={store}>{children}</FeedContext.Provider>;
}

export function useFeedStore(): FeedStore {
  const store = useContext(FeedContext);
  if (!store) throw new Error("FeedProvider is missing");
  return store;
}

export function useFeed<T>(select: (state: FeedState) => T): T {
  const store = useFeedStore();
  return useSyncExternalStore(store.subscribe, () => select(store.getState()));
}

export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}
