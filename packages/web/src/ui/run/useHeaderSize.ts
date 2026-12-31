import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type UIEvent } from "react";
import { useMediaQuery } from "../shared/useMediaQuery.ts";

// How long after a wheel, a touch, a key or a press a scroll still counts as the person's.
const BY_PERSON_MS = 600;
// A phone has no room for both: there a view that opens at its end, as a transcript does, counts as scrolled.
const PHONE = "(max-width: 639px)";
const OPENS_MS = 2000;
const SCROLL_KEYS: ReadonlySet<string> = new Set(["PageDown", "PageUp", "ArrowDown", "ArrowUp", "Home", "End", " "]);

// A table or a block of code scrolls inside the box of its view.
function insideAnother(box: HTMLElement, view: HTMLElement): boolean {
  for (let el = box.parentElement; el !== null && el !== view; el = el.parentElement) if (/auto|scroll/.test(getComputedStyle(el).overflowY)) return true;
  return false;
}

/**
 * The size of the header of a run: one row where a person evaluates and where a person scrolled down, whole at the top of
 * a view and on request. Only a scroll of the person changes it, and the text stays at its place on the screen.
 */
export function useHeaderSize(view: string, small: boolean) {
  const header = useRef<HTMLElement>(null);
  const [state, setState] = useState({ view, scrolled: false, asked: null as boolean | null });
  const now = state.view === view ? state : { view, scrolled: false, asked: null };
  if (now !== state) setState(now);
  const foldable = small || now.scrolled;
  const compact = foldable && !now.asked;

  const scroller = useRef<HTMLElement | null>(null);
  const height = useRef<number | null>(null);
  const change = useCallback((next: Partial<typeof state>) => {
    height.current = header.current?.offsetHeight ?? null;
    setState((prev) => ({ ...prev, ...next }));
  }, []);
  useLayoutEffect(() => {
    const before = height.current;
    height.current = null;
    if (before === null || !header.current || !scroller.current?.isConnected) return;
    scroller.current.scrollTop += header.current.offsetHeight - before;
  }, [compact]);

  const phone = useMediaQuery(PHONE, false);
  const opened = useRef(0);
  useLayoutEffect(() => {
    opened.current = performance.now();
  }, [view]);
  const at = useRef(Number.NEGATIVE_INFINITY);
  const moved = useCallback(() => (at.current = performance.now()), []);
  const onScroll = (e: UIEvent<HTMLElement>) => {
    const box = e.target as HTMLElement;
    if (insideAnother(box, e.currentTarget)) return;
    const deep = box.scrollTop > (header.current?.offsetHeight ?? 0);
    if (performance.now() - at.current > BY_PERSON_MS) {
      if (phone && !small && !now.scrolled && deep && performance.now() - opened.current < OPENS_MS) setState({ view, scrolled: true, asked: null });
      return;
    }
    moved();
    scroller.current = box;
    if (small) return;
    if (!now.scrolled && deep) change({ scrolled: true });
    else if (now.scrolled && box.scrollTop <= 0) change({ scrolled: false, asked: null });
  };
  const watch = {
    onScrollCapture: onScroll,
    onWheelCapture: moved,
    onTouchMoveCapture: moved,
    onPointerDownCapture: moved,
    onKeyDownCapture: (e: KeyboardEvent) => {
      if (SCROLL_KEYS.has(e.key) && !(e.target as HTMLElement).closest("textarea, input, [contenteditable]")) moved();
    },
  };
  return { header, compact, toggle: foldable ? () => change({ asked: !now.asked }) : null, watch };
}
