import { useEffect } from "react";

const holders = new Set<object>();

export const holdsUnsentText = (): boolean => holders.size > 0;

// For a component that keeps typed text while its field can be hidden: a reload would lose text that no field shows.
// `held` ends when the server took the text or the person dropped it.
export function useUnsentText(held: boolean): void {
  useEffect(() => {
    if (!held) return;
    const holder = {};
    holders.add(holder);
    return () => void holders.delete(holder);
  }, [held]);
}
