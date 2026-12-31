import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useFeed } from "../../feed/react.tsx";
import { useQuiet } from "../../motion.ts";

export const COUNT_MS = 600;

export interface Counted {
  // The text to show now. Equals `final` except during a count.
  shown: string | null;
  final: string | null;
  counting: boolean;
}

// When `value` rises on a live feed, the shown figure goes from the old value to the new one in COUNT_MS, then stops.
// It changes at once on the first paint, in a snapshot after a reconnect, when the value falls, when the tab is
// hidden, and when nothing may move. `format` is the same function as for the final figure, so a step is never
// more exact than the figure.
export function useCountTo(value: number | undefined, format: (n: number) => string | null): Counted {
  const quiet = useQuiet();
  const live = useFeed((s) => s.status === "live" && s.ready);
  const snapshots = useFeed((s) => s.snapshots);
  const [step, setStep] = useState<number | null>(null);
  const prev = useRef({ value, snapshots });
  const frame = useRef<number | null>(null);

  const cancel = () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  };

  useLayoutEffect(() => {
    const before = prev.current;
    prev.current = { value, snapshots };
    if (value === before.value) return;
    cancel();
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    if (value === undefined || before.value === undefined || value < before.value || quiet || !live || snapshots !== before.snapshots || hidden || typeof requestAnimationFrame !== "function") {
      setStep(null);
      return;
    }
    const from = step ?? before.value;
    const to = value;
    let start: number | null = null;
    const tick = (t: number) => {
      start ??= t;
      const k = Math.min(1, (t - start) / COUNT_MS);
      if (k >= 1) {
        frame.current = null;
        setStep(null);
        return;
      }
      setStep(from + (to - from) * (1 - (1 - k) ** 3));
      frame.current = requestAnimationFrame(tick);
    };
    setStep(from);
    frame.current = requestAnimationFrame(tick);
  }, [value, snapshots, quiet, live]);

  useEffect(() => {
    if (quiet) {
      cancel();
      setStep(null);
    }
  }, [quiet]);

  useEffect(() => cancel, []);

  const final = value === undefined ? null : format(value);
  if (step === null || value === undefined) return { shown: final, final, counting: false };
  return { shown: format(step), final, counting: true };
}
