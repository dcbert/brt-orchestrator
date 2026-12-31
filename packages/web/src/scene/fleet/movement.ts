import { changeOf } from "./changes.ts";
import type { FleetCluster, FleetState } from "./model.ts";

// The three movements that mean something. Everything else is set at its new place at once.
export type MovementKind = "start" | "wait" | "deliver";
export type Movement = { runId: string; kind: MovementKind };

export const MAX_TRAVELS = 5;
export const TRAVEL_MS = 1600;

// Where a run is drawn, so a run that stays there keeps its travel and any other change ends it.
export const placeOf = (c: FleetCluster): string => `${c.queueIndex !== null ? "queue" : c.outside ? "waits" : "slot"}:${c.queueIndex !== null ? "" : c.machineId}`;

/**
 * Which runs travel between two states that follow each other without a gap, oldest change first. It uses the rule of
 * the list "Recent changes", so every movement has its line. A run that was not drawn where the movement begins (it
 * moved twice between the two states, or it is new) does not travel: the way it went is not known.
 */
export function movementsBetween(before: FleetState, after: FleetState): Movement[] {
  const drawn = new Map(before.clusters.map((c) => [c.runId, c]));
  const out: (Movement & { at: number })[] = [];
  for (const c of after.clusters) {
    const old = drawn.get(c.runId);
    if (!old) continue;
    const what = changeOf(old, c);
    if (what === "placed" && old.queueIndex !== null) out.push({ runId: c.runId, kind: "start", at: c.changedAt });
    else if ((what === "to_evaluate" || what === "needs_attention") && placeOf(old) === `slot:${c.machineId}`) out.push({ runId: c.runId, kind: "wait", at: c.changedAt });
  }
  for (const d of after.exit.runs) {
    const old = drawn.get(d.runId);
    if (old && old.queueIndex === null) out.push({ runId: d.runId, kind: "deliver", at: d.at });
  }
  return out.sort((a, b) => a.at - b.at || a.runId.localeCompare(b.runId)).map(({ runId, kind }) => ({ runId, kind }));
}

// Slow at both ends.
export const ease = (t: number): number => t * t * (3 - 2 * t);
