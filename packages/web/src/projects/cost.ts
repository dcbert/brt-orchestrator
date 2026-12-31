import { projectIdOf, runCost, type Project, type Run } from "@brt/protocol";
import { COST_NOT_COUNTED, cost, turnOpen, usageIncomplete } from "../format.ts";

export interface WindowCost {
  runs: number;
  usd: number;
  // A run of the window has an incomplete usage or a cost that is not a number of dollars: the real sum is higher.
  atLeast: boolean;
  // A run of the window works on a turn whose cost is not in the sum yet.
  open?: true;
}

export interface PeriodCost {
  week: WindowCost;
  month: WindowCost;
}

export type CostRun = Pick<Run, "repo" | "workspace" | "project" | "usage" | "created_at" | "kind" | "state" | "stage">;

// The start of a window of `days` calendar days in local time that ends with today: local midnight `days - 1` days
// before the day of `now`. A run counts in the window of the day it was created, also when it works for days.
export function windowStart(now: number, days: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - (days - 1)).getTime();
}

const empty = (): WindowCost => ({ runs: 0, usd: 0, atLeast: false });

function add(window: WindowCost, run: CostRun): void {
  window.runs += 1;
  const usd = runCost(run);
  if (Number.isFinite(usd) && usd >= 0) window.usd += usd;
  else window.atLeast = true;
  if (usageIncomplete(run.usage)) window.atLeast = true;
  if (turnOpen(run)) window.open = true;
}

function costsBy(runs: readonly CostRun[], now: number, keyOf: (run: CostRun) => string): Map<string, PeriodCost> {
  const week = windowStart(now, 7);
  const month = windowStart(now, 30);
  const out = new Map<string, PeriodCost>();
  for (const run of runs) {
    const at = Date.parse(run.created_at);
    if (!(at >= month)) continue;
    const key = keyOf(run);
    let period = out.get(key);
    if (period === undefined) {
      period = { week: empty(), month: empty() };
      out.set(key, period);
    }
    add(period.month, run);
    if (at >= week) add(period.week, run);
  }
  return out;
}

// The cost of the last 7 and 30 days by project id, "other" included, with the project of every view (projectIdOf).
// A project with no run in the last 30 days has no entry.
export const costsByProject = (runs: readonly CostRun[], projects: readonly Project[] | undefined, now: number): Map<string, PeriodCost> =>
  costsBy(runs, now, (run) => projectIdOf(run, projects));

export const costOfAll = (runs: readonly CostRun[], now: number): PeriodCost => costsBy(runs, now, () => "all").get("all") ?? { week: empty(), month: empty() };

// `approx` is "~" on screen and "about " for screen readers.
function amount(window: WindowCost, approx: string): string {
  if (window.runs === 0) return "no runs";
  if (!Number.isFinite(window.usd)) return "cost not known";
  if (window.open && window.usd < 0.01) return COST_NOT_COUNTED;
  if (window.atLeast) return `at least ${window.usd < 0.01 ? "$0.00" : cost(window.usd)}`;
  if (window.usd < 0.01) return approx === "~" ? "<$0.01" : "less than $0.01";
  return `${approx}${cost(window.usd)}`;
}

// "~$12.00 last 7 days, ~$40.00 last 30 days", or null with no run in the last 30 days. The page says once that these
// are estimates by start day (COST_NOTE).
export function costText(period: PeriodCost | undefined, approx = "~"): string | null {
  if (period === undefined || period.month.runs === 0) return null;
  const note = period.month.open && period.month.usd >= 0.01 ? ", open turns not counted yet" : "";
  return `${amount(period.week, approx)} last 7 days, ${amount(period.month, approx)} last 30 days${note}`;
}

export const COST_NOTE = "Costs are estimates, counted by the day a run started.";
