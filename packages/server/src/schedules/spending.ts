import { holdsSlot, type Run } from "@brt/protocol";
import { dayIn } from "./times.ts";

export type Cost = { at: number; total: number };

export type SpendingReader = {
  run: (id: string) => Run | undefined;
  // What the run had cost at each time it changed, newest first.
  costs: (id: string) => readonly Cost[];
  // A session of it never said what it cost.
  unknown: (run: Run) => boolean;
};

// What a run of a schedule counts against the limit of a day. Amounts are estimates of Claude Code.
// A run at work (also one that a person sent back) counts with its cost limit, or with its cost when that is higher.
// Any other run counts with what it cost since the day began; when a session did not report its cost, with all of its
// limit that was not spent before the day.
function countedOf(run: Run, today: string, zone: string, reader: SpendingReader): number {
  const total = run.usage?.cost_usd_estimate ?? 0;
  const limit = run.limits?.max_cost_usd ?? 0;
  if (holdsSlot(run.state)) return Math.max(limit, total);
  const costs = reader.costs(run.id);
  if (!costs.some((cost) => dayIn(cost.at, zone) === today)) return 0;
  const before = costs.find((cost) => dayIn(cost.at, zone) < today)?.total ?? 0;
  return Math.max(0, (reader.unknown(run) ? Math.max(limit, total) : total) - before);
}

export function spentToday(runIds: readonly string[], reader: SpendingReader, zone: string, nowMs: number): number {
  const today = dayIn(nowMs, zone);
  let sum = 0;
  for (const id of runIds) {
    const run = reader.run(id);
    if (run !== undefined) sum += countedOf(run, today, zone, reader);
  }
  return sum;
}
