import type { StoredEvent } from "@brt/protocol";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { FleetState, KnownMachine } from "./model.ts";
import { buildReplayIndex, countAt, loadEvents, newest, replayStateAt, fetchEventsPage, type FetchPage, type ReplayIndex } from "./replay.ts";

export const SPEEDS = [1, 10, 60, 600] as const;
export type Speed = (typeof SPEEDS)[number];

export const RANGES = [
  { id: "1h", label: "1 h", ms: 60 * 60_000 },
  { id: "6h", label: "6 h", ms: 6 * 60 * 60_000 },
  { id: "24h", label: "24 h", ms: 24 * 60 * 60_000 },
  { id: "all", label: "All", ms: Number.POSITIVE_INFINITY },
] as const;
export type RangeId = (typeof RANGES)[number]["id"];

// The history stays in memory for the page session; entering replay again loads only newer events.
// `since` is the start of the loaded window in ms; null means the whole history. A wider range loads again.
const cache: { events: StoredEvent[]; index: ReplayIndex | null; fetchPage: FetchPage | null; since: number | null } = { events: [], index: null, fetchPage: null, since: null };

const rangeMs = (id: RangeId): number => RANGES.find((r) => r.id === id)?.ms ?? Number.POSITIVE_INFINITY;

export const covers = (loaded: number | null, wanted: number | null): boolean => loaded === null || (wanted !== null && loaded <= wanted);

// A quiet stretch never makes the viewer wait more than this much wall time for the next event.
const MAX_IDLE_MS = 1500;

export type Replay = {
  mode: "live" | "replay";
  loading: number | null;
  error: string | null;
  index: ReplayIndex | null;
  t: number;
  playing: boolean;
  // Grows with each jump to another moment, so what is before and after one is not taken for a stretch of time.
  jumps: number;
  speed: Speed;
  range: RangeId;
  window: [number, number];
  state: FleetState | null;
  enter(): void;
  leave(): void;
  seek(t: number, fromInput?: boolean): void;
  setPlaying(p: boolean): void;
  setSpeed(s: Speed): void;
  setRange(r: RangeId): void;
};

export function useReplay(fetchPage: FetchPage = fetchEventsPage, machines: readonly KnownMachine[] = []): Replay {
  if (cache.fetchPage !== fetchPage) {
    cache.fetchPage = fetchPage;
    cache.events = [];
    cache.index = null;
    cache.since = null;
  }
  const [mode, setMode] = useState<"live" | "replay">("live");
  const [loading, setLoading] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [index, setIndex] = useState<ReplayIndex | null>(cache.index);
  // The moment the replay was opened. A range counts back from here, not from the newest stored event.
  const [anchor, setAnchor] = useState(0);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [jumps, setJumps] = useState(0);
  const [speed, setSpeed] = useState<Speed>(60);
  const [range, setRange] = useState<RangeId>("6h");
  const abort = useRef<AbortController | null>(null);
  const rangeRef = useRef<RangeId>(range);
  rangeRef.current = range;

  const load = useCallback((rangeId: RangeId) => {
    setMode("replay");
    setError(null);
    abort.current?.abort();
    const ctrl = new AbortController();
    abort.current = ctrl;
    const ms = rangeMs(rangeId);
    const now = Date.now();
    const wanted = Number.isFinite(ms) ? now - ms : null;
    const reload = cache.index !== null && !covers(cache.since, wanted);
    if (reload || cache.index === null) {
      cache.events = [];
      cache.index = null;
      cache.since = wanted;
    }
    const after = cache.events.at(-1)?.cursor ?? 0;
    const had = cache.events.length;
    setLoading(had);
    loadEvents(after, (n) => setLoading(had + n), ctrl.signal, fetchPage, undefined, cache.since ?? undefined)
      .then((fresh) => {
        if (ctrl.signal.aborted) return;
        if (fresh.length > 0 || cache.index === null) {
          cache.events = newest(cache.events.concat(fresh));
          cache.index = buildReplayIndex(cache.events);
        }
        setIndex(cache.index);
        setAnchor(now);
        setJumps((n) => n + 1);
        setT(Number.isFinite(ms) ? now : (cache.index?.end ?? 0));
        setLoading(null);
      })
      .catch((e: unknown) => {
        if (ctrl.signal.aborted) return;
        setLoading(null);
        setError(e instanceof Error ? e.message : String(e));
      });
  }, [fetchPage]);

  const changeRange = useCallback(
    (next: RangeId) => {
      setRange(next);
      setJumps((n) => n + 1);
      rangeRef.current = next;
      if (mode !== "replay") return;
      const ms = rangeMs(next);
      if (cache.index === null || !covers(cache.since, Number.isFinite(ms) ? Date.now() - ms : null)) load(next);
    },
    [mode, load],
  );

  const enter = useCallback(() => load(rangeRef.current), [load]);

  const leave = useCallback(() => {
    abort.current?.abort();
    abort.current = null;
    setMode("live");
    setPlaying(false);
    setLoading(null);
    setError(null);
  }, []);

  useEffect(() => () => abort.current?.abort(), []);

  const win: [number, number] = useMemo(() => {
    if (!index) return [0, 0];
    const ms = rangeMs(range);
    return Number.isFinite(ms) ? [anchor - ms, anchor] : [index.start, index.end];
  }, [index, range, anchor]);

  const seek = useCallback(
    (next: number, fromInput = false) => {
      if (fromInput) {
        const hook = window.__brtFleetDebug;
        if (hook) hook.scrubInput = performance.now();
      }
      setJumps((n) => n + 1);
      setT(Math.min(win[1], Math.max(win[0], next)));
    },
    [win],
  );

  useEffect(() => {
    if (!playing || !index) return;
    let last = performance.now();
    let current = t < win[0] || t >= win[1] ? win[0] : t;
    if (current !== t) {
      setJumps((n) => n + 1);
      setT(current);
    }
    let id = requestAnimationFrame(function tick(now) {
      const elapsed = now - last;
      last = now;
      const i = countAt(index, current);
      const nextTime = index.times[i];
      let from = current;
      if (nextTime !== undefined && (nextTime - current) / speed > MAX_IDLE_MS) from = nextTime - MAX_IDLE_MS * speed;
      current = Math.min(win[1], from + elapsed * speed);
      setT(current);
      if (current >= win[1]) {
        setPlaying(false);
        return;
      }
      id = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(id);
    // t is read once when playback starts; the loop owns it after that.
  }, [playing, index, speed, win]);

  // The state only changes when an event is crossed, or when the activity window moves by a second.
  const memo = useRef<{ index: ReplayIndex | null; machines: readonly KnownMachine[]; count: number; second: number; state: FleetState | null }>({
    index: null,
    machines,
    count: -1,
    second: -1,
    state: null,
  });
  let state: FleetState | null = null;
  if (mode === "replay" && index) {
    const count = countAt(index, t);
    const second = Math.floor(t / 1000);
    const m = memo.current;
    if (m.index !== index || m.machines !== machines || m.count !== count || m.second !== second) {
      memo.current = { index, machines, count, second, state: replayStateAt(index, t, machines) };
    }
    state = memo.current.state;
  }

  return { mode, loading, error, index, t, playing, jumps, speed, range, window: win, state, enter, leave, seek, setPlaying, setSpeed, setRange: changeRange };
}

const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const day = (t: number) => new Date(t).toLocaleDateString([], { month: "short", day: "numeric" });

export function ScrubberBar({ replay, colors }: { replay: Replay; colors: { needs: string; delivered: string } }) {
  const { mode, index, t, window: win } = replay;
  const track = useRef<HTMLDivElement>(null);
  const span = Math.max(1, win[1] - win[0]);
  const frac = index ? Math.min(1, Math.max(0, (t - win[0]) / span)) : 1;
  const ticks = useMemo(() => (index ? index.ticks.filter((k) => k.time >= win[0] && k.time <= win[1]) : []), [index, win]);

  const fromPointer = (e: PointerEvent<HTMLDivElement>) => {
    const rect = track.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    replay.seek(win[0] + ((e.clientX - rect.left) / rect.width) * span, true);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? span / 10 : span / 100;
    if (e.key === "ArrowLeft") replay.seek(t - step, true);
    else if (e.key === "ArrowRight") replay.seek(t + step, true);
    else if (e.key === "Home") replay.seek(win[0], true);
    else if (e.key === "End") replay.seek(win[1], true);
    else return;
    e.preventDefault();
  };

  const rangeGroup = (
    <div className="brt-fleet-seg" role="group" aria-label="Range">
      {RANGES.map((r) => (
        <button key={r.id} type="button" aria-pressed={replay.range === r.id} onClick={() => replay.setRange(r.id)}>
          {r.label}
        </button>
      ))}
    </div>
  );

  return (
    <div className="brt-fleet-scrubber" data-mode={mode}>
      <div className="brt-fleet-modes" role="group" aria-label="Time">
        <button type="button" aria-pressed={mode === "live"} onClick={replay.leave}>
          <i className="brt-fleet-live-dot" aria-hidden="true" />
          Live
        </button>
        <button type="button" aria-pressed={mode === "replay"} onClick={() => (mode === "replay" ? undefined : replay.enter())}>
          Replay
        </button>
      </div>
      {mode === "live" ? (
        <span className="brt-fleet-scrub-hint">Replay shows the fleet at any past moment, from the stored events.</span>
      ) : replay.loading !== null ? (
        <span className="brt-fleet-scrub-hint" role="status">
          Loading the history… {replay.loading.toLocaleString()} events
        </span>
      ) : replay.error !== null ? (
        <span className="brt-fleet-scrub-hint brt-fleet-scrub-error" role="alert">
          {replay.error}{" "}
          <button type="button" onClick={replay.enter}>
            Try again
          </button>
        </span>
      ) : !index || index.events.length === 0 ? (
        <>
          <span className="brt-fleet-scrub-hint">
            {replay.range === "all" ? "No stored events yet." : `No events in the last ${RANGES.find((r) => r.id === replay.range)?.label ?? ""}. Choose a wider range.`}
          </span>
          {rangeGroup}
        </>
      ) : (
        <>
          <button
            type="button"
            className="brt-fleet-play"
            onClick={() => {
              if (!replay.playing && t >= win[1]) replay.seek(win[0]);
              replay.setPlaying(!replay.playing);
            }}
            aria-label={replay.playing ? "Pause" : "Play"}
          >
            {replay.playing ? (
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <rect x="2" y="1.5" width="3" height="9" fill="currentColor" />
                <rect x="7" y="1.5" width="3" height="9" fill="currentColor" />
              </svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M2.5 1.5 L10.5 6 L2.5 10.5 Z" fill="currentColor" />
              </svg>
            )}
          </button>
          <div className="brt-fleet-seg" role="group" aria-label="Speed">
            {SPEEDS.map((s) => (
              <button key={s} type="button" aria-pressed={replay.speed === s} onClick={() => replay.setSpeed(s)}>
                {s}x
              </button>
            ))}
          </div>
          <div
            ref={track}
            className="brt-fleet-track"
            role="slider"
            tabIndex={0}
            aria-label="Moment shown"
            aria-valuemin={win[0]}
            aria-valuemax={win[1]}
            aria-valuenow={Math.round(t)}
            aria-valuetext={`${day(t)} ${clock(t)}`}
            onKeyDown={onKey}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              replay.setPlaying(false);
              fromPointer(e);
            }}
            onPointerMove={(e) => {
              if (e.currentTarget.hasPointerCapture(e.pointerId)) fromPointer(e);
            }}
          >
            <div className="brt-fleet-track-line" />
            <div className="brt-fleet-track-fill" style={{ width: `${frac * 100}%` }} />
            {ticks.map((k, i) => (
              <i
                key={`${k.runId}-${k.time}-${i}`}
                className="brt-fleet-tick"
                data-kind={k.kind}
                style={{ left: `${((k.time - win[0]) / span) * 100}%`, background: k.kind === "needs" ? colors.needs : colors.delivered }}
              />
            ))}
            <div className="brt-fleet-thumb" style={{ left: `${frac * 100}%` }} />
          </div>
          <span className="brt-fleet-time" data-testid="replay-time">
            {day(t)} {clock(t)}
          </span>
          {rangeGroup}
        </>
      )}
    </div>
  );
}
