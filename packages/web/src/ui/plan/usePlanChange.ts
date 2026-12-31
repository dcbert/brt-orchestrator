import type { PlanState, Run } from "@brt/protocol";
import { useEffect, useRef, useState } from "react";
import type { PlanStage } from "../../plan/model.ts";

// The stages in which the page shows the plan step before a decision: what follows one of them is a change to tell.
const TOLD_FROM: ReadonlySet<PlanStage> = new Set(["planning", "decide", "cost", "stuck"]);

function words(run: Run, state: PlanState, stage: PlanStage): string {
  const number = state.proposal?.number ?? 1;
  switch (stage) {
    case "decide":
      return state.proposal?.plan === undefined ? "There is no plan to read." : number > 1 ? `Plan ${number} is there.` : "The plan is there.";
    case "planning":
      return state.previous === undefined ? "The agent writes the plan." : "The agent writes a new plan.";
    case "decided":
      return state.decided?.decision === "approve" ? "The plan is approved." : "The run goes without a plan.";
    case "over":
      return run.state === "discarded" ? "The run was stopped." : "The run ended.";
    case "stuck":
      return "The run stopped before a plan was approved.";
    case "cost":
      return "The run stopped at its cost limit.";
    default:
      return "";
  }
}

// When the plan step shows something else: one sentence to announce, and the focus on its heading when the element that
// had it is gone.
export function usePlanChange(run: Run, state: PlanState, stage: PlanStage, shown: boolean): string {
  const [said, setSaid] = useState("");
  const last = useRef<{ stage: PlanStage; view: string } | null>(null);
  const view = `${stage}:${stage === "decide" ? (state.proposal?.number ?? 0) : ""}`;
  useEffect(() => {
    if (stage === "loading") return;
    const before = last.current;
    last.current = { stage, view };
    if (before === null || before.view === view || !TOLD_FROM.has(before.stage)) return;
    setSaid(words(run, state, stage));
    if (!shown) return;
    // After a dialog that closes has given the focus back.
    setTimeout(() => {
      if (document.activeElement === null || document.activeElement === document.body) document.querySelector<HTMLElement>("[data-plan-heading]")?.focus();
    }, 0);
  }, [view]);
  return said;
}
