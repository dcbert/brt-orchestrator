import { useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";

const NEXT: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

const itemOf = (root: HTMLElement | null, key: string) => {
  for (const item of root?.querySelectorAll<HTMLElement>("[data-roving]") ?? []) if (item.dataset.roving === key) return item;
  return null;
};

// One Tab stop for a group of similar controls; the arrow keys, Home and End move inside. The stop is kept by key,
// so a list that grows or reorders does not move it. When the focused item goes away, the focus moves to the nearest
// item that is left, or to the group, never to the page.
export function useRovingFocus(keys: readonly string[]) {
  const [current, setCurrent] = useState<string | null>(null);
  const active = current !== null && keys.includes(current) ? current : (keys[0] ?? null);
  const group = useRef<HTMLElement | null>(null);
  const focused = useRef<{ key: string; index: number } | null>(null);

  useLayoutEffect(() => {
    const was = focused.current;
    if (!was || keys.includes(was.key)) return;
    focused.current = null;
    const lost = !document.activeElement || document.activeElement === document.body;
    if (!lost) return;
    const next = keys[Math.min(was.index, keys.length - 1)] ?? null;
    const target = next ? itemOf(group.current, next) : null;
    if (next && target) {
      setCurrent(next);
      target.focus();
    } else if (group.current?.isConnected) {
      group.current.tabIndex = -1;
      group.current.focus();
    }
  });

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey || keys.length === 0) return;
    const at = Math.max(0, keys.indexOf(active ?? ""));
    const step = NEXT[e.key];
    const index = step !== undefined ? (at + step + keys.length) % keys.length : e.key === "Home" ? 0 : e.key === "End" ? keys.length - 1 : -1;
    if (index < 0) return;
    e.preventDefault();
    const key = keys[index] ?? null;
    setCurrent(key);
    if (key !== null) itemOf(e.currentTarget, key)?.focus();
  };

  // A move to another control names it; an item that is removed leaves without one, and is then replaced above.
  const onBlur = (e: FocusEvent<HTMLElement>) => {
    if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) focused.current = null;
  };

  const itemProps = (key: string) => ({
    "data-roving": key,
    tabIndex: key === active ? 0 : -1,
    onFocus: () => {
      setCurrent(key);
      focused.current = { key, index: keys.indexOf(key) };
    },
  });

  const ref = (el: HTMLElement | null) => {
    group.current = el;
  };

  return { ref, onKeyDown, onBlur, itemProps };
}
