import { useCallback, useEffect, useRef, useState } from "react";

// Whether the run list goes on below its visible part: the list then shows a line at its bottom edge. The list and
// its content are observed, so a row that grows (a queued reason appears) updates it too.
export function useMoreBelow(rows: number) {
  const ref = useRef<HTMLElement>(null);
  const [more, setMore] = useState(false);
  const update = useCallback(() => {
    const el = ref.current;
    if (el) setMore(el.scrollHeight - el.scrollTop - el.clientHeight > 1);
  }, []);
  useEffect(() => {
    update();
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [update, rows]);
  return { ref, more, update };
}
