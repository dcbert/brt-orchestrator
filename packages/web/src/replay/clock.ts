import { isUnknownEvent, type FeedEvent } from "../feed/feed-event.ts";

export const SPEEDS = [1, 4, 16, 60] as const;
export type Speed = (typeof SPEEDS)[number];

export type Timeline = {
  // Parallel arrays in cursor order. times never decrease, so a time maps to a cursor by binary search.
  times: readonly number[];
  cursors: readonly number[];
  start: number;
  end: number;
  turnEnds: readonly number[];
};

export const EMPTY_TIMELINE: Timeline = { times: [], cursors: [], start: 0, end: 0, turnEnds: [] };

/**
 * Event time is the envelope `ts`. Runner and orchestrator clocks can disagree a little, so a time that
 * goes back is raised to the time before it: cursor order wins.
 */
export function buildTimeline(events: readonly FeedEvent[]): Timeline {
  if (events.length === 0) return EMPTY_TIMELINE;
  const sorted = [...events].sort((a, b) => a.cursor - b.cursor);
  const times: number[] = [];
  const cursors: number[] = [];
  const turnEnds: number[] = [];
  let last = Number.NEGATIVE_INFINITY;
  for (const e of sorted) {
    const parsed = Date.parse(e.envelope.ts);
    const t = Number.isFinite(parsed) ? Math.max(parsed, last) : last;
    if (!Number.isFinite(t)) continue;
    last = t;
    times.push(t);
    cursors.push(e.cursor);
    if (!isUnknownEvent(e) && e.envelope.event.type === "turn.ended" && e.envelope.agent_id === null) turnEnds.push(t);
  }
  if (times.length === 0) return EMPTY_TIMELINE;
  return { times, cursors, start: times[0] ?? 0, end: times.at(-1) ?? 0, turnEnds };
}

// Index of the last entry with value <= x, or -1.
function lastAtOrBefore(values: readonly number[], x: number): number {
  let lo = 0;
  let hi = values.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((values[mid] ?? 0) <= x) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

// The cursor to build the view with at time t: the newest event that happened at or before t, 0 for none.
export function cursorAt(timeline: Timeline, t: number): number {
  const i = lastAtOrBefore(timeline.times, t);
  return i < 0 ? 0 : (timeline.cursors[i] ?? 0);
}

export function timeOfCursor(timeline: Timeline, cursor: number): number {
  const i = lastAtOrBefore(timeline.cursors, cursor);
  return i < 0 ? timeline.start : (timeline.times[i] ?? timeline.start);
}

/**
 * Moves the replay clock forward by `elapsedMs` of wall time at `speed`. A quiet stretch never makes the
 * viewer wait more than `maxIdleMs` of wall time for the next event: the clock jumps over the rest.
 * The result never passes the end of the timeline.
 */
export function advance(timeline: Timeline, t: number, elapsedMs: number, speed: number, maxIdleMs = 1500): number {
  const i = lastAtOrBefore(timeline.times, t);
  const nextTime = timeline.times[i + 1];
  let from = t;
  if (nextTime !== undefined) {
    const idleWall = (nextTime - t) / speed;
    if (idleWall > maxIdleMs) from = nextTime - maxIdleMs * speed;
  }
  return Math.min(timeline.end, from + elapsedMs * speed);
}

// Position of t on the bar, 0..1. A timeline of one instant is all at the end.
export function fraction(timeline: Timeline, t: number): number {
  const span = timeline.end - timeline.start;
  if (span <= 0) return 1;
  return Math.min(1, Math.max(0, (t - timeline.start) / span));
}
