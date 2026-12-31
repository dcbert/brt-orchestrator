import { useCallback, useEffect, useState } from "react";
import { isFiltered, NO_FILTER, parseFilter, sameFilter, withFilter, type RunFilter } from "../../fleet/filters.ts";
import { replaceHash } from "../../route.ts";

let sticky: RunFilter = NO_FILTER;

// The run list filter lives in the hash query, so a link restores it. Links inside the app do not carry it;
// when the hash loses it while a filter is set, it is put back.
export function useRunFilter(): [RunFilter, (next: RunFilter) => void] {
  const [filter, setFilterState] = useState(() => parseFilter(window.location.hash));

  useEffect(() => {
    const sync = () => {
      const current = parseFilter(window.location.hash);
      if (isFiltered(current)) sticky = current;
      else if (isFiltered(sticky)) {
        replaceHash(withFilter(window.location.hash, sticky));
        return;
      }
      setFilterState((f) => (sameFilter(f, current) ? f : current));
    };
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  const setFilter = useCallback((next: RunFilter) => {
    sticky = next;
    replaceHash(withFilter(window.location.hash, next));
  }, []);

  return [filter, setFilter];
}

export function forgetRunFilter() {
  sticky = NO_FILTER;
}
