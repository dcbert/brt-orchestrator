import type { CreateRunRequest, Run } from "../wire/api.ts";
import { runBranchProblem } from "../models.ts";
import { VERIFY_PRESET } from "../projects/presets.ts";
import { TYPED_FOLLOW_UP_REFUSAL } from "./typed-task.ts";

// A follow-up run is a new run that goes on with the change request of a delivered one (CreateRunRequest.follow_up_of).

// Why no follow-up run can start from this run, or null. The web offers the button under the same condition.
export function followUpRefusal(run: Pick<Run, "kind" | "state" | "workspace" | "branch" | "task">): string | null {
  if (run.kind !== "ticket") return "Only a delivered ticket run can have a follow-up run.";
  if (run.task !== undefined) return TYPED_FOLLOW_UP_REFUSAL;
  if (run.workspace !== undefined) return "A run on a whole workspace cannot have a follow-up run.";
  if (run.state !== "delivered") return `Only a delivered run can have a follow-up run; this one is ${run.state}.`;
  if (run.branch === undefined) return "The branch of the delivered run is not known.";
  // The name came from a runner.
  const problem = runBranchProblem(run.branch);
  return problem === null ? null : `The branch of the delivered run cannot be used again: ${problem}.`;
}

type TicketRequest = Extract<CreateRunRequest, { kind: "ticket" }>;

// The same for a request: it must also be about the repo and the ticket of the delivered run.
export function followUpRequestRefusal(delivered: Pick<Run, "kind" | "state" | "workspace" | "branch" | "repo" | "ticket" | "task">, request: Pick<TicketRequest, "repo" | "workspace" | "ticket_number" | "ticket_key" | "mode" | "preset">): string | null {
  const refusal = followUpRefusal(delivered);
  if (refusal !== null) return refusal;
  if (request.mode === "verify" || request.preset === VERIFY_PRESET.id) return "A follow-up run cannot be verify-only.";
  if (request.workspace !== undefined || request.repo !== delivered.repo) return `A follow-up run is on the repo of the delivered run, ${delivered.repo}.`;
  const same = delivered.ticket !== undefined && delivered.ticket.key === request.ticket_key && delivered.ticket.number === request.ticket_number;
  return same ? null : "A follow-up run is on the ticket of the delivered run.";
}
