import { useEffect, useRef, useState } from "react";
import { useFeed } from "../../feed/react.tsx";
import { cn } from "../../lib/utils.ts";
import { giveLight, LIGHT_EVERY_MS, LIGHT_MS, takeLight, useQuiet } from "../../motion.ts";
import { activityParts } from "./activity-text.ts";

const useLiveFeed = () => useFeed((s) => s.status === "live" && s.ready);

// One line, always one line high, so a row keeps its height when the first activity arrives. When room is short the time
// goes first (it wraps out of the line), then the file name is cut. Read as part of the row; it is not a live region.
export function ActivityLine({ runId, now, className, testId }: { runId: string; now: number; className?: string; testId?: string }) {
  const activity = useFeed((s) => s.activity[runId]);
  const live = useLiveFeed();
  const parts = activityParts(activity, now, !live);
  return (
    <span className={cn("flex h-5 min-w-0 items-center overflow-hidden text-body whitespace-nowrap text-muted", className)} data-testid={testId}>
      <span className="sr-only">Last activity: </span>
      <span className="flex h-5 min-w-0 flex-wrap overflow-hidden">
        <span className="flex max-w-full min-w-0">
          <span className="shrink-0 whitespace-pre">{parts.target !== undefined ? `${parts.lead} ` : parts.lead}</span>
          {parts.target !== undefined && <span className="min-w-0 truncate">{parts.target}</span>}
        </span>
        {parts.tail !== undefined && <span className="shrink-0 whitespace-pre">{parts.tail}</span>}
      </span>
    </span>
  );
}

// True while the stage light passes. It passes once for each activity heard live, at most once every LIGHT_EVERY_MS
// (a burst gives one more pass at the end of the wait), only while `on`, the feed is live and nothing asks for quiet.
export function useStageLight(runId: string, on: boolean): boolean {
  const heard = useFeed((s) => s.activity[runId]?.heard ?? 0);
  const live = useLiveFeed();
  const quiet = useQuiet();
  const allowed = on && live && !quiet;
  const [lit, setLit] = useState(false);
  const state = useRef({ allowed, handled: heard, startedAt: -Infinity, wait: null as ReturnType<typeof setTimeout> | null, end: null as ReturnType<typeof setTimeout> | null, holding: false });
  state.current.allowed = allowed;

  const stop = () => {
    const s = state.current;
    if (s.wait !== null) clearTimeout(s.wait);
    if (s.end !== null) clearTimeout(s.end);
    s.wait = null;
    s.end = null;
    if (s.holding) giveLight();
    s.holding = false;
    setLit(false);
  };

  useEffect(() => {
    const s = state.current;
    if (heard <= s.handled) return;
    s.handled = heard;
    if (!s.allowed || s.wait !== null) return;
    const pass = () => {
      s.wait = null;
      if (!s.allowed || !takeLight()) return;
      s.holding = true;
      s.startedAt = Date.now();
      setLit(true);
      s.end = setTimeout(() => {
        s.end = null;
        s.holding = false;
        giveLight();
        setLit(false);
      }, LIGHT_MS);
    };
    s.wait = setTimeout(pass, Math.max(0, s.startedAt + LIGHT_EVERY_MS - Date.now()));
  }, [heard]);

  useEffect(() => {
    if (!allowed) stop();
  }, [allowed]);

  useEffect(() => {
    const hide = () => {
      if (document.visibilityState === "hidden") stop();
    };
    document.addEventListener("visibilitychange", hide);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      stop();
    };
  }, []);

  return lit && allowed;
}
