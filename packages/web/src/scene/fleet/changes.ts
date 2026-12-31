import { hasNoPlan } from "@brt/protocol";
import type { Machine, Run, RunKind, RunState } from "@brt/protocol";
import { needsYou, runTitle, waitsSince } from "../../board/model.ts";
import { machineNames } from "../../fleet/queue.ts";

// What a line of "Recent changes" says: the run left the queue for a machine, or it went into one of these states.
export type ChangeKind = "placed" | "needs_attention" | "needs_input" | "to_evaluate" | "delivered" | "failed" | "discarded";

export type RunChange = {
  id: number;
  runId: string;
  // In ms since the epoch, by the clock of the server.
  at: number;
  title: string;
  repo: string | null;
  what: ChangeKind;
  machine: string | null;
  // With needs_input: there is no plan to approve.
  noPlan?: true;
};

export type ReplayChanges = { at: number; changes: RunChange[] };

export const MAX_CHANGES = 50;

// `waitsSince`: when the run began to wait, where it is known.
type Place = { state: RunState; machineId: string | null; waitsSince?: string | undefined };

const LISTED: ReadonlySet<RunState> = new Set(["needs_attention", "needs_input", "to_evaluate", "delivered", "failed", "discarded"]);
const isListed = (state: RunState): state is Exclude<ChangeKind, "placed"> => LISTED.has(state);

// The one change between two moments of a run; undefined: the run is new. The last state wins over the machine.
// A terminal session is never placed and needs no decision, so it has no line.
export function changeOf(before: Place | undefined, after: Place & { kind: RunKind }): ChangeKind | null {
  if (after.kind === "terminal") return null;
  if (isListed(after.state)) {
    // The same state again after work in between is a new wait.
    const again = before?.waitsSince !== undefined && after.waitsSince !== undefined && before.waitsSince !== after.waitsSince;
    return before?.state === after.state && !again ? null : after.state;
  }
  // A queued run can have a machine already: the runner can still refuse it, and then it goes back.
  if (after.state === "queued" || after.machineId === null) return null;
  return before === undefined || before.state === "queued" || before.machineId !== after.machineId ? "placed" : null;
}

const placeOf = (run: Run) => ({ kind: run.kind, state: run.state, machineId: run.machine_id, waitsSince: needsYou(run.state) ? run.waits_since : undefined });

// `updated_at` moves with every report of a run, so it is only the last choice. The server sets started_at once: a run
// that went back to the queue started again when its present stretch of work began.
function timeOf(before: Run | undefined, run: Run, what: ChangeKind): string {
  if (needsYou(run.state)) return waitsSince(run);
  if (what !== "placed") return run.updated_at;
  return (before?.started_at === undefined ? run.started_at : run.works_since) ?? run.updated_at;
}

/**
 * The line for one run between two of its records on one connection; undefined: the run is new. The caller never
 * compares across a snapshot: what happened in the gap cannot be put in order.
 */
export function runChange(before: Run | undefined, run: Run, machines: Readonly<Record<string, Machine>>): Omit<RunChange, "id"> | null {
  const what = changeOf(before && placeOf(before), placeOf(run));
  if (what === null) return null;
  return {
    runId: run.id,
    at: Date.parse(timeOf(before, run, what)),
    title: runTitle(run),
    repo: run.repo,
    what,
    ...(hasNoPlan(run) ? { noPlan: true as const } : {}),
    machine: run.machine_id === null ? null : (machineNames(Object.values(machines)).get(run.machine_id) ?? run.machine_id),
  };
}
