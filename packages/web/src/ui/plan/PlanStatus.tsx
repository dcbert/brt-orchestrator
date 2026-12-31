import type { PlanState, Run } from "@brt/protocol";
import { useId } from "react";
import { useFeed } from "../../feed/react.tsx";
import { useMachineName } from "../../fleet/useMachineName.ts";
import { byPerson } from "../../people/model.ts";
import type { PlanStage } from "../../plan/model.ts";
import { visible, visibleDeep } from "../evaluate/shown.tsx";
import { CostLimitForm } from "../run/CostLimit.tsx";
import { StopRefusal, StopRun } from "../run/RunActions.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { IsolatedText } from "../../components/app/untrusted.tsx";
import { KeptText } from "./KeptText.tsx";
import { PLAN_HEADING, PlanAnswers, PlanChanges, PlanPart } from "./PlanContent.tsx";

const NOT_CHECKED = "The agent wrote the plan. Nothing in it was checked.";

export const who = (actor: Parameters<typeof byPerson>[0]): string => {
  const by = byPerson(actor);
  return by.startsWith("by ") ? ` ${by}` : `, ${by}`;
};

// What the plan step says when nothing waits for a decision about a plan: the plan is written, was decided, or the run
// ended at it.
export function PlanStatus({ run, state, stage }: { run: Run; state: PlanState; stage: PlanStage }) {
  const away = useFeed((s) => (run.machine_id ? s.machines[run.machine_id]?.online === false : false));
  const machine = useMachineName(run.machine_id) ?? run.machine_id;
  const stopReason = useId();
  if (stage === "none" || stage === "decide") return null;
  const plan = state.proposal?.plan === undefined ? undefined : visibleDeep(state.proposal.plan);
  const { decided } = state;
  const awayLine = (text: string) =>
    away && (
      <MarkedLine kind="need">
        The worker {machine} is away. {text}
      </MarkedLine>
    );
  return (
    <section className="space-y-5 text-body text-fg" data-testid="plan-status">
      <KeptText runId={run.id} waiting={undefined} latest={state.proposal?.number ?? 0} decided={stage === "decided"} />
      {stage === "loading" && (
        <p className="flex items-center gap-2 text-muted">
          <SpinnerIcon size={13} />
          Loading the plan…
        </p>
      )}
      {stage === "planning" && (
        <div className="space-y-2">
          <h2 {...PLAN_HEADING}>{state.previous === undefined ? "The agent writes the plan" : "The agent writes a new plan"}</h2>
          <p>It only reads. The run asks for a person when the plan is there.</p>
          {(state.request?.attempt ?? 1) > 1 && <p>The first answer was not a plan that can be used, so BRT asks once more.</p>}
          {awayLine("The plan is written when it is back.")}
        </div>
      )}
      {stage === "cost" && (
        <div className="space-y-3">
          <h2 {...PLAN_HEADING}>Stopped at its cost limit before a plan was approved</h2>
          {run.workspace === undefined ? (
            <>
              <p>No code is written. Raise the limit and the agent writes the plan again, or stop the run.</p>
              <CostLimitForm run={run} submitLabel="Raise and continue" />
            </>
          ) : (
            <>
              <p>No code is written. A run over several repositories cannot raise its cost limit: stop it, and start a new one with a higher limit.</p>
              <div>
                <StopRun run={run} label="Stop this run" reasonId={stopReason} />
                <div>
                  <StopRefusal run={run} id={stopReason} />
                </div>
              </div>
            </>
          )}
        </div>
      )}
      {stage === "stuck" && (
        <div className="space-y-3">
          <h2 {...PLAN_HEADING}>The run stopped before a plan was approved</h2>
          <p>No plan covers this run, so it cannot write or deliver code. Stop it, and start a new run for the same task.</p>
          {run.attention_reason !== undefined && (
            <p className="text-muted">
              Why it stopped: <IsolatedText value={run.attention_reason} />
            </p>
          )}
          <div>
            <StopRun run={run} label="Stop this run" reasonId={stopReason} />
            <div>
              <StopRefusal run={run} id={stopReason} />
            </div>
          </div>
        </div>
      )}
      {stage === "over" && (
        <div className="space-y-2">
          <h2 {...PLAN_HEADING}>{run.state === "discarded" ? "The run was stopped at the plan" : "The run ended before a plan was approved"}</h2>
          <p>No code was written and nothing was pushed.{plan !== undefined && " The plan stays here to read."}</p>
        </div>
      )}
      {stage === "decided" && decided !== undefined && (
        <div className="space-y-2">
          <h2 {...PLAN_HEADING}>{decided.decision === "approve" ? (decided.number > 1 ? `The approved plan ${decided.number}` : "The approved plan") : "This run goes without a plan"}</h2>
          <p>
            {decided.decision === "approve" ? "Approved" : "Decided"}
            {who(decided.by)}.{decided.decision === "approve" && ` ${NOT_CHECKED}`}
          </p>
          {(run.state === "preparing" || run.state === "running" || run.state === "queued") && (
            <p>{decided.decision === "approve" ? "The agent gets this plan and the answers for the code." : "The agent writes the code."} The run waits for a person again when the change is ready.</p>
          )}
          {awayLine("The decision is stored; the run goes on when it is back.")}
        </div>
      )}
      {plan !== undefined && decided?.decision !== "without" && (
        <>
          {stage !== "decided" && <p className="text-muted">{NOT_CHECKED}</p>}
          <PlanChanges plan={plan} />
          {decided?.answers !== undefined && decided.answers.length > 0 && (
            <PlanPart title="The answers">
              <PlanAnswers answers={visibleDeep(decided.answers)} />
            </PlanPart>
          )}
        </>
      )}
      {stage === "planning" && state.corrections.length > 0 && (
        <PlanPart title="Corrections asked for">
          <ul className="space-y-2">
            {state.corrections.map((text, i) => (
              <li key={i} className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                <bdi>{visible(text)}</bdi>
              </li>
            ))}
          </ul>
        </PlanPart>
      )}
    </section>
  );
}
