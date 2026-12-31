import type { StoredEvent } from "@brt/protocol";
import { readableEvent } from "../../feed/feed-event.ts";
import { signalUnauthorized } from "../../auth.ts";
import { changeOf, MAX_CHANGES, type RunChange } from "./changes.ts";
import { applyEvent, cloneFold, emptyFold, foldTitle, stateFromFold, type FleetFold, type FleetState, type KnownMachine } from "./model.ts";

export type ReplayTick = { time: number; runId: string; kind: "needs" | "delivered" };

export type ReplayIndex = {
  events: readonly StoredEvent[];
  // Parallel to events. Times never decrease (see applyEvent), so a time maps to an index by binary search.
  times: Float64Array;
  cursors: Float64Array;
  // snapshots[k] is the fold after events[0 .. k * every - 1].
  snapshots: FleetFold[];
  every: number;
  start: number;
  end: number;
  ticks: ReplayTick[];
  // Every line of "Recent changes", oldest first.
  changes: RunChange[];
  // Every machine the history names.
  machines: string[];
};

export const SNAPSHOT_EVERY = 1000;

/**
 * Folds the whole history once and keeps a copy of the fold every `every` events, so the state at any
 * moment costs one copy and at most `every` events.
 */
export function buildReplayIndex(input: readonly StoredEvent[], every = SNAPSHOT_EVERY): ReplayIndex {
  const events = [...input].sort((a, b) => a.cursor - b.cursor);
  const times = new Float64Array(events.length);
  const cursors = new Float64Array(events.length);
  const snapshots: FleetFold[] = [];
  const ticks: ReplayTick[] = [];
  const changes: RunChange[] = [];
  const fold = emptyFold();
  events.forEach((e, i) => {
    if (i % every === 0) snapshots.push(cloneFold(fold));
    const known = fold.runs[e.envelope.run_id];
    const before = known?.state;
    const seen = known?.stateSeen === true;
    const place = known ? { state: known.state, machineId: known.machineId } : undefined;
    applyEvent(fold, e);
    times[i] = Number.isFinite(fold.time) ? fold.time : 0;
    const run = fold.runs[e.envelope.run_id];
    const what = run ? changeOf(place, run) : null;
    // The loaded history can start in the middle of a run: a run whose first state is at work was placed before that.
    if (run && what !== null && (what !== "placed" || seen)) {
      changes.push({ id: i, runId: run.id, at: times[i] ?? 0, title: "", repo: null, what, machine: run.machineId });
    }
    cursors[i] = e.cursor;
    const ev = e.envelope.event;
    if (ev.type === "run.state_changed" && ev.state !== before) {
      if (ev.state === "to_evaluate" || ev.state === "needs_attention") ticks.push({ time: times[i] ?? 0, runId: e.envelope.run_id, kind: "needs" });
      else if (ev.state === "delivered") ticks.push({ time: times[i] ?? 0, runId: e.envelope.run_id, kind: "delivered" });
    }
  });
  // The title and the repo of a run are known only from later events.
  for (const c of changes) {
    const run = fold.runs[c.runId];
    if (!run) continue;
    c.title = foldTitle(run);
    c.repo = run.repo;
  }
  return {
    events,
    times,
    cursors,
    snapshots,
    every,
    start: times[0] ?? 0,
    end: times[events.length - 1] ?? 0,
    ticks,
    changes,
    machines: Object.keys(fold.machines),
  };
}

// Number of events at or before time t.
export function countAt(index: ReplayIndex, t: number): number {
  let lo = 0;
  let hi = index.times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((index.times[mid] ?? 0) <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function countAtCursor(index: ReplayIndex, cursor: number): number {
  let lo = 0;
  let hi = index.cursors.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((index.cursors[mid] ?? 0) <= cursor) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function foldAt(index: ReplayIndex, count: number): FleetFold {
  const n = Math.max(0, Math.min(count, index.events.length));
  const k = Math.min(Math.floor(n / index.every), index.snapshots.length - 1);
  const base = k >= 0 ? index.snapshots[k] : undefined;
  const fold = base ? cloneFold(base) : emptyFold();
  for (let i = Math.max(0, k) * index.every; i < n; i++) {
    const e = index.events[i];
    if (e) applyEvent(fold, e);
  }
  return fold;
}

// The changes from `from` up to the shown moment, newest first, with the names of the machines.
export function changesUpTo(index: ReplayIndex, from: number, t: number, machines: readonly KnownMachine[] = []): RunChange[] {
  const names = new Map(machines.map((m) => [m.id, m.name]));
  const shown = index.changes.filter((c) => c.at >= from && c.at <= t).slice(-MAX_CHANGES);
  return shown.reverse().map((c) => ({ ...c, machine: c.machine === null ? null : (names.get(c.machine) ?? c.machine) }));
}

// The fleet as it was at time t. Activity and the window for ended runs are measured at t, not at the
// time of the last event.
export function replayStateAt(index: ReplayIndex, t: number, machines: readonly KnownMachine[] = []): FleetState {
  return stateFromFold(foldAt(index, countAt(index, t)), t, withHistory(index, machines));
}

export function replayStateAtCursor(index: ReplayIndex, cursor: number, machines: readonly KnownMachine[] = []): FleetState {
  const fold = foldAt(index, countAtCursor(index, cursor));
  return stateFromFold(fold, fold.time, withHistory(index, machines));
}

function withHistory(index: ReplayIndex, machines: readonly KnownMachine[]): KnownMachine[] {
  const known = new Set(machines.map((m) => m.id));
  return [...machines, ...index.machines.filter((id) => !known.has(id)).map((id) => ({ id, name: id }))];
}

// `since` (ms since epoch) asks only for events from that time on, plus the state events of the runs that
// have one in the window, so a run that started earlier still shows its stages.
export type FetchPage = (after: number, limit: number, signal: AbortSignal, since?: number) => Promise<unknown>;

export const PAGE_LIMIT = 2000;
// The browser keeps at most this many of the newest events, so memory does not grow with the age of the install.
export const MAX_HISTORY = 200_000;
export const newest = (events: StoredEvent[], max = MAX_HISTORY): StoredEvent[] => (events.length > max ? events.slice(events.length - max) : events);

export const fetchEventsPage: FetchPage = async (after, limit, signal, since) => {
  const window = since === undefined ? "" : `&since=${encodeURIComponent(new Date(since).toISOString())}&carry=state`;
  const res = await fetch(`/api/events?after=${after}&limit=${limit}${window}`, { signal, credentials: "same-origin" });
  if (res.status === 401) signalUnauthorized();
  if (!res.ok) throw new Error(`The server answered ${res.status} for the event history.`);
  return res.json();
};

// A light shape check: the history can hold tens of thousands of events, and the fold reads every field
// with care. Events without a cursor, a run or a type are dropped.
function looksStored(e: unknown): e is StoredEvent {
  if (typeof e !== "object" || e === null) return false;
  const s = e as { cursor?: unknown; envelope?: { run_id?: unknown; ts?: unknown; event?: { type?: unknown } } };
  return (
    typeof s.cursor === "number" &&
    typeof s.envelope?.run_id === "string" &&
    typeof s.envelope.ts === "string" &&
    typeof s.envelope.event?.type === "string"
  );
}

/**
 * Loads every stored event after `after`, page by page, until a short page. `progress` hears the count
 * after each page. Throws when a page is not a list or the cursor does not move forward.
 */
export async function loadEvents(
  after: number,
  progress: (loaded: number) => void,
  signal: AbortSignal,
  fetchPage: FetchPage = fetchEventsPage,
  max = MAX_HISTORY,
  since?: number,
): Promise<StoredEvent[]> {
  let out: StoredEvent[] = [];
  let cursor = after;
  for (;;) {
    const page = await fetchPage(cursor, PAGE_LIMIT, signal, since);
    if (!Array.isArray(page)) throw new Error("The event history is not a list.");
    let last = cursor;
    for (const e of page) {
      if (!looksStored(e)) continue;
      if (e.cursor <= last) continue;
      last = e.cursor;
      if (readableEvent(e)) out.push(e);
    }
    if (out.length > max + PAGE_LIMIT) out = newest(out, max);
    progress(out.length);
    if (page.length < PAGE_LIMIT) break;
    if (last === cursor) throw new Error("The event history did not move forward.");
    cursor = last;
  }
  return newest(out, max);
}
