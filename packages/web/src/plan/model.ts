import { emptyPlanState, foldPlan, MIN_SESSION_USD, runCost, type PlanState, type Run } from "@brt/protocol";
import { isUnknownEvent, type FeedEvent } from "../feed/feed-event.ts";

export function planOf(events: readonly FeedEvent[]): PlanState {
  let state = emptyPlanState();
  for (const e of events) if (!isUnknownEvent(e)) state = foldPlan(state, e.envelope.event);
  return state;
}

// Where the plan page of a run stands. "none": the page of the run is as without a plan step.
// "stuck": the run stopped to a person before a plan was approved, so it cannot go on.
export type PlanStage = "loading" | "planning" | "decide" | "cost" | "stuck" | "decided" | "over" | "none";

// replayed: see the feed store. Until the events are complete, a missing decision says nothing.
export function planStage(run: Pick<Run, "plan" | "state" | "cost_limit_reached" | "base_not_fetched" | "remote_branch_found">, plan: PlanState, replayed: "current" | "stale" | undefined): PlanStage {
  if (run.plan !== true) return "none";
  if (plan.decided !== undefined) return "decided";
  if (run.state === "needs_input") return plan.proposal === undefined || replayed === undefined ? "loading" : "decide";
  const ended = run.state === "discarded" || run.state === "failed";
  if (run.state === "needs_attention") {
    // Where the run starts is decided on the last station, as for every run.
    if (run.base_not_fetched === true || run.remote_branch_found === true) return "none";
    if (replayed !== "current") return "loading";
    return run.cost_limit_reached === true && plan.request !== undefined ? "cost" : "stuck";
  }
  if (replayed === undefined) return ended ? "loading" : "none";
  // Before the first request the run is as every other: it can wait for a machine.
  if (plan.request === undefined) return "none";
  return ended ? "over" : "planning";
}

// No plan has been approved yet, so the run has nothing to evaluate and its page is the plan.
export const planOpen = (stage: PlanStage): boolean => stage !== "none" && stage !== "decided";

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

// The words of the main button say what is approved.
export function approveLabel(questions: number, own: number): string {
  if (questions === 0) return "Approve the plan";
  const rest = questions - own;
  if (own === 0) return `Approve with ${plural(rest, "suggestion")}`;
  return rest === 0 ? `Approve with ${plural(own, "answer")}` : `Approve with ${plural(own, "answer")} and ${plural(rest, "suggestion")}`;
}

export function tooLittleLeft(run: Run): boolean {
  const limit = run.limits?.max_cost_usd;
  const spent = runCost(run);
  return limit !== undefined && spent > 0 && limit - spent < MIN_SESSION_USD - 1e-9;
}

// The default of a worker (BRT_WORKSPACE_TTL_DAYS); the server is not told another value.
export const WORKSPACE_DAYS = 7;
