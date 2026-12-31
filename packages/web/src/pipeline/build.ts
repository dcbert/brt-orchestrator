import { Stage, type RunState } from "@brt/protocol";
import { isUnknownEvent, type FeedEvent } from "../feed/feed-event.ts";

export const STAGES = Stage.options;

// stopped: the stage started and the run left it without an end, for example when it was discarded.
export type StageStatus = "passed" | "failed" | "running" | "skipped" | "stopped" | "not_reached";

export type StageAttempt = {
  // The round of the event, or the attempt number when the event has none.
  round: number;
  status: Exclude<StageStatus, "not_reached">;
  reason: string | undefined;
  startedAt: string;
  endedAt: string | undefined;
};

export type StageView = {
  stage: Stage;
  // The status of the last attempt.
  status: StageStatus;
  attempts: StageAttempt[];
  // This stage had the newest stage event of the run.
  current: boolean;
  // Gates only: the last gate round ran no gate, because none is configured. "passed" then means "not checked".
  unchecked?: boolean;
};

const FINAL: ReadonlySet<RunState> = new Set(["delivered", "discarded", "failed"]);

/**
 * The eight stages of a ticket run from its stage.started and stage.ended events. A stage can run more than
 * once (gates and fix rounds, a second review). A stage.ended without a matching start is kept as its own
 * attempt. `runState` turns a stage that is still open into "stopped" when the run is final.
 */
export function buildStageTimeline(events: readonly FeedEvent[], runState?: RunState): StageView[] {
  const byStage = new Map<Stage, StageAttempt[]>();
  let current: Stage | null = null;
  let gatesConfigured: boolean | undefined;
  const sorted = [...events].sort((a, b) => a.cursor - b.cursor);
  for (const stored of sorted) {
    if (isUnknownEvent(stored)) continue;
    const { event, ts } = stored.envelope;
    if (event.type === "gates.finished") gatesConfigured = event.configured;
    if (event.type !== "stage.started" && event.type !== "stage.ended") continue;
    const list = byStage.get(event.stage) ?? [];
    byStage.set(event.stage, list);
    current = event.stage;
    if (event.type === "stage.started") {
      list.push({ round: event.round ?? list.length + 1, status: "running", reason: undefined, startedAt: ts, endedAt: undefined });
      continue;
    }
    const open = [...list].reverse().find((a) => a.status === "running" && (event.round === undefined || a.round === event.round));
    const attempt = open ?? { round: event.round ?? list.length + 1, status: "running", reason: undefined, startedAt: ts, endedAt: undefined };
    if (!open) list.push(attempt);
    attempt.status = event.outcome;
    attempt.reason = event.reason;
    attempt.endedAt = ts;
  }
  const final = runState !== undefined && FINAL.has(runState);
  return STAGES.map((stage) => {
    const attempts = byStage.get(stage) ?? [];
    if (final) for (const a of attempts) if (a.status === "running") a.status = "stopped";
    const view: StageView = { stage, status: attempts.at(-1)?.status ?? "not_reached", attempts, current: stage === current };
    if (stage === "gates" && gatesConfigured === false) view.unchecked = true;
    return view;
  });
}

// The stages of the server in the names of the stations. Two stages of one station are told apart in brackets.
export const STAGE_LABEL: Record<Stage, string> = {
  prepare: "Prepare",
  baseline: "Prepare (base commit)",
  implement: "Build",
  gates: "Check",
  fix: "Build (fix)",
  review: "Review",
  evaluate: "You",
  deliver: "Deliver",
};

// "gates · round 2" for a stage that ran more than once or carries a round.
export function stageTitle(view: Pick<StageView, "stage" | "attempts">): string {
  const last = view.attempts.at(-1);
  const rounded = view.stage === "gates" || view.stage === "fix" || view.attempts.length > 1;
  return last && rounded ? `${STAGE_LABEL[view.stage]} · round ${last.round}` : STAGE_LABEL[view.stage];
}
