import type { GraphPulse, PulseClass } from "../graph/model.ts";

// "in": child to parent (results), "out": parent to child (spawn), "flash": at the node, which has no link.
export type PulseDirection = "in" | "out" | "flash";

export type ScheduledPulse = {
  cursor: number;
  nodeId: string;
  linkId: string | null;
  kind: PulseClass;
  direction: PulseDirection;
  start: number;
};

export type PulseScheduler = {
  lastCursor: number;
  // Per link (or per node for flashes): the time until which the slot is taken.
  busyUntil: Map<string, number>;
};

export type ScheduleOptions = {
  slotMs: number;
  maxNew: number;
};

export const DEFAULT_SCHEDULE: ScheduleOptions = { slotMs: 140, maxNew: 64 };

// Start after the given cursor, so the pulses already in the window on mount are not replayed.
export function createPulseScheduler(lastCursor: number): PulseScheduler {
  return { lastCursor, busyUntil: new Map() };
}

export function pulseDirection(p: Pick<GraphPulse, "kind" | "linkId">): PulseDirection {
  if (p.linkId === null) return "flash";
  return p.kind === "spawn" ? "out" : "in";
}

export function slotKey(p: Pick<GraphPulse, "linkId" | "nodeId">): string {
  return p.linkId ?? `node:${p.nodeId}`;
}

/**
 * Returns the pulses to start now and advances the scheduler. Only pulses newer than the last one seen
 * are considered; the newest wins a link that is busy. When the graph goes back in time (replay),
 * the scheduler follows without animating.
 */
export function schedulePulses(
  state: PulseScheduler,
  pulses: readonly GraphPulse[],
  graphLastCursor: number,
  now: number,
  options: ScheduleOptions = DEFAULT_SCHEDULE,
): ScheduledPulse[] {
  if (graphLastCursor < state.lastCursor) {
    state.lastCursor = graphLastCursor;
    state.busyUntil.clear();
    return [];
  }
  for (const [key, until] of state.busyUntil) if (until <= now) state.busyUntil.delete(key);

  let newest = state.lastCursor;
  const fresh: GraphPulse[] = [];
  for (const p of pulses) {
    if (p.cursor > state.lastCursor) {
      fresh.push(p);
      if (p.cursor > newest) newest = p.cursor;
    }
  }
  state.lastCursor = newest;
  if (fresh.length === 0) return [];

  fresh.sort((a, b) => b.cursor - a.cursor);
  const out: ScheduledPulse[] = [];
  for (const p of fresh) {
    if (out.length >= options.maxNew) break;
    const key = slotKey(p);
    const until = state.busyUntil.get(key);
    if (until !== undefined && until > now) continue;
    state.busyUntil.set(key, now + options.slotMs);
    out.push({ cursor: p.cursor, nodeId: p.nodeId, linkId: p.linkId, kind: p.kind, direction: pulseDirection(p), start: now });
  }
  return out.reverse();
}
