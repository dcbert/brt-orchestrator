import { changeRequestWords, type Run } from "@brt/protocol";
import type { ReactNode } from "react";
import { mergeHistory } from "../../auto-delivery/merge.ts";
import { Mark, type MarkKind } from "../../components/app/mark.tsx";
import { stationsOf } from "../../line/model.ts";
import { FollowUpAction } from "../run/FollowUp.tsx";
import { NextRun } from "../run/NextRun.tsx";

// The run left the hands of the person: the last station shows what came of it.
const HAS_RESULT: ReadonlySet<Run["state"]> = new Set(["delivering", "merging", "delivered", "discarded", "failed"]);
export const hasResult = (run: Pick<Run, "state">): boolean => HAS_RESULT.has(run.state);

const approvedHere = (run: Run): boolean => stationsOf(run).at(-1)?.state === "approved";

export function resultText(run: Run): string {
  const words = changeRequestWords(run.forge);
  const one = `the ${words.long}${run.workspace === undefined ? "" : "s"}`;
  switch (run.state) {
    case "delivering":
      if (run.task !== undefined) return "Approved. Keeping the change";
      if (run.automatic_delivery === true) return "Delivering the change automatically";
      return run.merge !== undefined && run.delivery_stopped === undefined ? "Approved. Ending the run" : `Approved. Opening ${one}`;
    case "merging":
      return "Waiting for the merge";
    case "delivered":
      if (run.task !== undefined) return "Approved and kept";
      if (run.delivered_by === "auto") return "Delivered automatically";
      if (run.merge?.merged_by === "forge") return "Merged on the forge";
      // A merge step that BRT asked for has its own words under the title.
      if (!approvedHere(run) || mergeHistory(run) !== null) return "Delivered";
      if (run.pr_state === "merged") return "Approved and merged";
      if (run.pr_state === "closed") return `Approved, and the ${words.long} was closed`;
      return run.pr_state === "open" ? `Approved. The ${words.long} is open` : "Approved and delivered";
    case "discarded":
      return "Discarded";
    default:
      return "Failed";
  }
}

const MARK: Partial<Record<Run["state"], MarkKind>> = { delivering: "works", merging: "works", failed: "failed" };

export function ResultTitle({ run }: { run: Run }) {
  const end = run.state === "delivered" ? stationsOf(run).at(-1)?.state : MARK[run.state];
  return (
    <span className="flex items-start gap-3">
      {end !== undefined && end !== "past" && <Mark kind={end} className="mt-1 size-4.5" />}
      <span className="min-w-0">{resultText(run)}</span>
    </span>
  );
}

export function resultLine(run: Run): string {
  const words = changeRequestWords(run.forge);
  if (run.task !== undefined && (run.state === "delivered" || run.state === "delivering")) return run.state === "delivered" ? "Kept" : "Being kept";
  if (run.state === "delivered") return run.pr_state === undefined || mergeHistory(run) !== null ? "Delivered" : `${words.title} ${run.pr_state}`;
  return run.state === "discarded" ? (mergeHistory(run) === null && run.late_delivery === undefined ? "Nothing was delivered" : "Discarded") : run.state === "failed" ? "The run failed" : run.state === "merging" ? "Waits for the merge" : "Being delivered";
}

// The page of a result: what came of the change, then the way on.
export function Result({ run, children }: { run: Run; children: ReactNode }) {
  return (
    <div className="space-y-5" data-testid="result">
      {children}
      <NextRun after={run.id} />
      {run.state === "delivered" && <FollowUpAction run={run} />}
    </div>
  );
}
