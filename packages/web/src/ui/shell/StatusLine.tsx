import { useLayoutEffect, useRef, useState } from "react";
import { Mark } from "../../components/app/mark.tsx";
import { useFeed, useFeedStore } from "../../feed/react.tsx";
import type { FeedState } from "../../feed/store.ts";
import { cost } from "../../format.ts";
import { cn } from "../../lib/utils.ts";
import { ALL_PROJECTS, focusScope } from "../../projects/focus.ts";
import { NEEDS_YOU_HREF } from "../../route.ts";
import { sameLine, statusLine, type LinePart } from "../../status/line.ts";
import { Count } from "../shared/Count.tsx";
import { useCountTo } from "../shared/useCountTo.ts";
import { useProjectFocus, type ProjectFocus } from "./useProjectFocus.ts";

export const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

// What the whole system does now, in one line at the top of the runs panel. It is not a live region: it can change many
// times a minute, and "needs you" already has the document title and the notifications (useAttention.ts).
export function StatusLine() {
  const everConnected = useFeed((s) => s.everConnected);
  const hasSnapshot = useFeed((s) => s.snapshots > 0);
  const fresh = useFeed((s) => s.status === "live" && s.ready);
  const parts = useLineParts(useProjectFocus());
  const staleSince = useStaleSince(fresh);
  if (!everConnected || !hasSnapshot) return null;
  return (
    <section
      aria-label="System status"
      data-slot="status-line"
      data-stale={fresh ? undefined : ""}
      className="flex flex-wrap items-center gap-x-4 gap-y-1 text-body text-muted tabular-nums"
    >
      {!fresh && <span data-part="stale">Reconnecting. As of {clock(staleSince ?? Date.now())}:</span>}
      {parts.map((part) => (
        <span key={part.id} data-part={part.id} className="flex">
          {part.id === "cost" ? <CostPart usd={part.usd} atLeast={part.atLeast} open={part.open} /> : <TextPart part={part} plain={!fresh} />}
        </span>
      ))}
    </section>
  );
}

// The marks go while the feed is down: the counts are as of then, and nothing may look as if it happens now.
function TextPart({ part, plain }: { part: Exclude<LinePart, { id: "cost" }>; plain: boolean }) {
  const mark = plain ? null : part.id === "working" ? "works" : part.id === "needs" ? "need" : null;
  const content = (
    <>
      {mark && <Mark kind={mark} />}
      {part.text}
    </>
  );
  if (!part.href) return content;
  return (
    <a href={part.href} className={cn("inline-flex items-center gap-1.5 rounded-sm text-fg underline decoration-line-strong underline-offset-3 hover:decoration-ink", part.id === "needs" && !plain && "font-semibold")}>
      {content}
    </a>
  );
}

// "~" and "est." stay next to the figure, also while it counts: the sum of estimates is an estimate.
function CostPart({ usd, atLeast, open }: { usd: number; atLeast: boolean; open: boolean }) {
  const counted = useCountTo(usd, cost);
  return (
    <span>
      {atLeast && "at least "}~<Count counted={counted} /> est. in working runs
      {open && ", open turns not counted yet"}
    </span>
  );
}

// The parts change only when a count or a figure of the line changes: a run frame that moves no count, an
// `activity` frame or a heartbeat gives the same array, so the line does not render.
function useLineParts(focus: ProjectFocus): LinePart[] {
  const cache = useRef<{ runs: FeedState["runs"]; machines: FeedState["machines"]; focus: ProjectFocus; parts: LinePart[] } | null>(null);
  return useFeed((s) => {
    const last = cache.current;
    if (last && last.runs === s.runs && last.machines === s.machines && last.focus === focus) return last.parts;
    const all = Object.values(s.runs);
    const scoped = focus.focus === ALL_PROJECTS ? null : focusScope(all, focus.projects, focus.focus);
    const next = statusLine(all, Object.values(s.machines), scoped ? { runs: scoped.runs, needsElsewhere: scoped.needsElsewhere, elsewhereHref: NEEDS_YOU_HREF } : undefined);
    const parts = last && sameLine(last.parts, next) ? last.parts : next;
    cache.current = { runs: s.runs, machines: s.machines, focus, parts };
    return parts;
  });
}

// When the feed stopped being live: the last frame received. null while it is live.
export function useStaleSince(fresh: boolean): number | null {
  const store = useFeedStore();
  const [since, setSince] = useState<number | null>(() => (fresh ? null : (store.lastFrameAt() ?? Date.now())));
  useLayoutEffect(() => setSince((s) => (fresh ? null : (s ?? store.lastFrameAt() ?? Date.now()))), [fresh, store]);
  return since;
}
