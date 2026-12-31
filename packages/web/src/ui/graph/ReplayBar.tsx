import { History, Pause, Play, Radio } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { StatusBadge } from "../../components/app/status-badge.tsx";
import { Button } from "../../components/ui/button.tsx";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group.tsx";
import { duration } from "../../format.ts";
import { advance, fraction, SPEEDS, type Speed, type Timeline } from "../../replay/clock.ts";

export type ReplayState = { live: boolean; t: number; playing: boolean; speed: Speed };

export const LIVE: ReplayState = { live: true, t: 0, playing: false, speed: 4 };

export const clockTime = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

// Drives the replay clock with animation frames while playing. Reaching the newest event returns to live.
export function useReplayPlayer(timeline: Timeline, state: ReplayState, setState: (next: ReplayState) => void) {
  const latest = useRef({ timeline, state, setState });
  latest.current = { timeline, state, setState };
  const playing = !state.live && state.playing;

  useEffect(() => {
    if (!playing) return;
    let last = performance.now();
    let frame = requestAnimationFrame(function tick(now) {
      const { timeline: tl, state: s, setState: set } = latest.current;
      const t = advance(tl, s.t, now - last, s.speed);
      last = now;
      if (t >= tl.end) {
        set({ ...s, live: true, playing: false });
        return;
      }
      set({ ...s, t });
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [playing]);
}

// A range input only gives values on its steps, counted from min, so the last step can stop short of the end.
function endOfStep(timeline: Timeline, value: number, step: number): number {
  return value > timeline.end - step ? timeline.end : value;
}

// Nothing to replay before the run has events at two different times.
export const canReplay = (timeline: Timeline) => timeline.times.length > 1 && timeline.end > timeline.start;

export function ReplayBar({ timeline, state, onChange }: { timeline: Timeline; state: ReplayState; onChange(next: ReplayState): void }) {
  if (!canReplay(timeline)) return null;
  const span = timeline.end - timeline.start;
  const t = state.live ? timeline.end : state.t;
  const step = Math.max(1, Math.round(span / 1000));
  const playing = !state.live && state.playing;

  const togglePlay = () => {
    if (state.live || t >= timeline.end) onChange({ ...state, live: false, t: timeline.start, playing: true });
    else onChange({ ...state, playing: !state.playing });
  };

  return (
    <div className="flex h-12 shrink-0 items-center gap-3 border-t border-line bg-surface px-4 max-lg:h-auto max-lg:flex-wrap max-lg:py-2" role="group" aria-label="Replay" data-testid="replay-bar">
      <Button type="button" variant="outline" size="sm" onClick={togglePlay} className="w-24 text-body" aria-label={playing ? "Pause replay" : "Play replay"}>
        {playing ? <Pause /> : <Play />}
        {playing ? "Pause" : state.live ? "Replay" : "Play"}
      </Button>

      <div className="relative min-w-40 flex-1">
        <input
          type="range"
          className="brt-scrubber relative z-10 w-full cursor-pointer"
          min={timeline.start}
          max={timeline.end}
          step={step}
          value={t}
          onChange={(e) => onChange({ ...state, live: false, playing: false, t: endOfStep(timeline, Number(e.target.value), step) })}
          aria-label="Replay position"
          aria-valuetext={`${clockTime(t)}, ${duration(t - timeline.start)} after the start${state.live ? ", live" : ", not live"}`}
        />
        <div className="pointer-events-none absolute inset-x-[7px] top-1/2 h-0" aria-hidden="true">
          {timeline.turnEnds.map((at, i) => (
            <span key={i} className="absolute -top-[9px] h-[18px] w-0.5 bg-ink" style={{ left: `${fraction(timeline, at) * 100}%` }} />
          ))}
        </div>
      </div>
      {timeline.turnEnds.length > 0 && (
        <span className="flex shrink-0 items-center gap-1.5 text-body text-muted" aria-hidden="true">
          <span className="h-3 w-0.5 bg-ink" />
          turn end
        </span>
      )}

      <div className="flex shrink-0 items-center gap-2" data-testid="replay-time">
        {state.live ? (
          <>
            <StatusBadge tone="active" icon={<Radio />}>
              Live
            </StatusBadge>
            <span className="text-body whitespace-nowrap text-muted tabular-nums">latest event {clockTime(timeline.end)}</span>
          </>
        ) : (
          <>
            <span className="flex items-center gap-1.5 text-body font-medium whitespace-nowrap text-ink tabular-nums">
              <History className="size-3.5" aria-hidden="true" />
              {clockTime(t)}, not live
            </span>
            <span className="text-count whitespace-nowrap text-muted tabular-nums">
              {duration(t - timeline.start)} of {duration(span)}
            </span>
          </>
        )}
      </div>

      <ToggleGroup
        type="single"
        variant="outline"
        size="sm"
        value={String(state.speed)}
        onValueChange={(v) => {
          if (v) onChange({ ...state, speed: Number(v) as Speed });
        }}
        aria-label="Replay speed"
        className="shrink-0"
      >
        {SPEEDS.map((speed) => (
          <ToggleGroupItem key={speed} value={String(speed)} className="h-8 px-2 text-body tabular-nums" aria-label={`${speed} times speed`}>
            {speed}x
          </ToggleGroupItem>
        ))}
      </ToggleGroup>

      {!state.live && (
        <Button type="button" variant="outline" size="sm" className="text-body" onClick={() => onChange({ ...state, live: true, playing: false })}>
          Back to live
        </Button>
      )}
    </div>
  );
}

type Mark = { t: number; onLive(): void };

// The past time travels from the badge (drawn by the run view) to the line above the picture (drawn by the graph or
// the scene), so the mark sits in that line and covers no card.
const markStore = {
  mark: null as Mark | null,
  consumers: 0,
  listeners: new Set<() => void>(),
  emit() {
    for (const l of markStore.listeners) l();
  },
};

const subscribe = (l: () => void) => {
  markStore.listeners.add(l);
  return () => markStore.listeners.delete(l);
};

// consumer: the caller shows the mark, so the badge does not draw its own.
export function useReplayMark(consumer = false): Mark | null {
  const mark = useSyncExternalStore(subscribe, () => markStore.mark);
  useEffect(() => {
    if (!consumer) return;
    markStore.consumers += 1;
    markStore.emit();
    return () => {
      markStore.consumers -= 1;
      markStore.emit();
    };
  }, [consumer]);
  return mark;
}

const useMarkConsumers = () => useSyncExternalStore(subscribe, () => markStore.consumers);

// While the picture shows the past: a frame around it, and the time with "Back to live" in the line above it.
export function ReplayBadge({ t, onLive }: { t: number; onLive(): void }) {
  const live = useRef(onLive);
  live.current = onLive;
  const consumers = useMarkConsumers();
  useLayoutEffect(() => {
    markStore.mark = { t, onLive: () => live.current() };
    markStore.emit();
  }, [t]);
  useLayoutEffect(
    () => () => {
      markStore.mark = null;
      markStore.emit();
    },
    [],
  );
  return (
    <>
      <div className="pointer-events-none absolute inset-0 z-10 ring-2 ring-ink ring-inset" aria-hidden="true" data-testid="replay-frame" />
      {consumers === 0 && (
        <div
          className="absolute top-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-md border border-ink bg-pop py-1 pr-1 pl-3 text-body shadow-pop"
          data-testid="replay-badge"
        >
          <History className="size-3.5 shrink-0 text-ink" aria-hidden="true" />
          <span className="font-medium whitespace-nowrap text-ink tabular-nums">Showing {clockTime(t)}, not live</span>
          <Button type="button" variant="ghost" size="sm" className="h-7" onClick={onLive}>
            Back to live
          </Button>
        </div>
      )}
    </>
  );
}
