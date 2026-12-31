import { useEffect, useLayoutEffect, useRef, useState } from "react";

const BY_PERSON = ["pointerdown", "wheel", "touchmove", "keydown"] as const;

// Keeps a scroll box pinned to the bottom while new content arrives, until the user scrolls up.
export function useFollowScroll(content: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  // A view that opens still changes its size (the header folds, long texts get their height). Until the person does
  // something, that is not a scroll of theirs, and the end stays in view.
  const touched = useRef(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el && following) el.scrollTop = el.scrollHeight;
  }, [content, following]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const sizes = new ResizeObserver(() => {
      el.scrollTop = el.scrollHeight;
    });
    const act = () => {
      touched.current = true;
      sizes.disconnect();
    };
    touched.current = false;
    for (const type of BY_PERSON) window.addEventListener(type, act, { capture: true, passive: true });
    for (const box of [el, ...el.children]) sizes.observe(box);
    return () => {
      sizes.disconnect();
      for (const type of BY_PERSON) window.removeEventListener(type, act, true);
    };
  }, []);

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    if (!atBottom && !touched.current) return;
    if (atBottom !== following) setFollowing(atBottom);
  };

  return { ref, following, follow: () => setFollowing(true), onScroll };
}
