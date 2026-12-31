import { BASE_MERGE_AT_WORK, BASE_MERGE_LIMITS, baseMergeCodeText, type Run, type RunBaseMerge } from "@brt/protocol";
import { MERGE_WAIT_MS, automaticHold, crOf, mergeTarget, projectsOf, type AutomaticInputs } from "./automatic.ts";
import { earlierHold, type StoppedDelivery } from "../runs/earlier-delivery.ts";
import { baselineFailed, uncheckedMerge, type BaseMergeFacts, type EventOf, type Facts, type RoundFacts } from "../runs/facts.ts";
import type { StateChange } from "../runs/run-state.ts";

// The base merge of an automatic delivery: the base branch moved, so the runner merges the new base commit into the run
// branch, inside the run workspace, and every check runs again. Pure, like the rest of the pipeline.

const short = (sha: string): string => sha.slice(0, 12);

export type BaseMergeStep = { kind: "wait" } | { kind: "send"; request: EventOf<"base_merge.requested"> } | { kind: "leave"; change: StateChange & { reason: string } };

const leave = (run: Run, facts: Facts, reason: string): { kind: "leave"; change: StateChange & { reason: string } } => ({
  kind: "leave",
  change: { state: "needs_attention", cause: "merge_refused", reason: `${reason}. Look at ${crOf(run, facts)}` },
});

/**
 * What the server does when the runner says that the base branch is at `movedTo` and not at the base of the delivered
 * commit: a base merge when automatic delivery may go on now, else the person's turn.
 */
export function baseMergeStep(run: Run, facts: Facts, inputs: AutomaticInputs | undefined, movedTo: string | undefined): BaseMergeStep {
  const moved = `not merged automatically: the base moved${movedTo === undefined ? "" : ` to ${short(movedTo)}`} after the run started`;
  if (movedTo === undefined) return leave(run, facts, moved);
  const hold = automaticHold(run, facts, inputs, true);
  if (hold !== null || inputs === undefined) return leave(run, facts, `${moved}, and automatic delivery may not go on: ${hold}`);
  // What the runner can do is known only while it is connected.
  if (!inputs.runner.online) return { kind: "wait" };
  if (inputs.can_merge_base !== true) return leave(run, facts, moved);
  const unchecked = earlierHold(run, facts);
  if (unchecked !== null) return leave(run, facts, `${moved}, and ${unchecked}`);
  if (facts.base_merges.length >= BASE_MERGE_LIMITS.per_run) return leave(run, facts, `${moved}: the base moved ${facts.base_merges.length + 1} times`);
  const built = mergeTarget(run, facts, inputs);
  if ("problem" in built) return leave(run, facts, `${moved}, and it cannot be merged into the run branch: ${built.problem}`);
  const { repo, branch, commit_sha, base_sha, method, limits } = built.target;
  const line = facts.decision?.settings_line;
  if (movedTo === base_sha || line === undefined || facts.decision === undefined) return leave(run, facts, moved);
  const attempt = facts.base_merges.length + 1;
  return {
    kind: "send",
    request: { type: "base_merge.requested", command_id: `${run.id}:merge-base:${attempt}`, attempt, repo, branch, commit_sha, from_base_sha: base_sha, base_sha: movedTo, carry: { limits, method, settings_line: line, projects: projectsOf(facts.decision) } },
  };
}

// The command of a base merge whose answer the run still waits for.
export function openBaseMerge(run: Run, facts: Facts): EventOf<"base_merge.requested"> | undefined {
  return run.state === "running" && facts.base_merge !== undefined && facts.base_merge.answer === undefined ? facts.base_merge.request : undefined;
}

const MAYBE_DONE = "The runner may have done it already, in the run workspace only";

export const baseMergeStopped = (hold: string): string => `the base moved, and the merge of the new base into the run branch is stopped: ${hold}. ${MAYBE_DONE}`;

/**
 * Why the run stops waiting for the answer to a base merge, or null. A late answer is safe: an ok one takes the change
 * of before out of reach of an approval, and any other one changes nothing. While the machine is connected a stop waits
 * for the answer, which says what is in the clone.
 */
export function baseMergeWaitOver(run: Run, facts: Facts, inputs: AutomaticInputs | undefined, nowMs: number): string | null {
  if (openBaseMerge(run, facts) === undefined || facts.base_merge === undefined) return null;
  const online = inputs?.runner.online === true;
  const hold = automaticHold(run, facts, inputs, true);
  if (hold !== null && !online) return baseMergeStopped(hold);
  const waited = nowMs - Date.parse(facts.base_merge.requested_at);
  // As for a merge: a clock that jumped back must not keep the run here for ever.
  if (waited > -MERGE_WAIT_MS && waited < MERGE_WAIT_MS) return null;
  return `the base moved, and the runner did not say in ${MERGE_WAIT_MS / 60_000} minutes that the new base is merged into the run branch${online ? "" : "; the machine of the run is offline"}. ${MAYBE_DONE}`;
}

// The run as it was when the runner had not answered yet.
function beforeAnswer(facts: Facts, merge: BaseMergeFacts): Facts {
  if (merge.before === undefined) return facts;
  const { baseline, ...before } = merge.before;
  const open: BaseMergeFacts = { ...merge, answer: undefined };
  const rounds = new Map([...(baseline === undefined ? [] : [[0, baseline] as const]), ...facts.rounds]);
  return { ...facts, ...before, rounds, base_merge: open, base_merges: [...facts.base_merges.slice(0, -1), open] };
}

export type BaseMergeAnswer = { kind: "stopped"; stop: StoppedDelivery } | { kind: "again"; movedTo: string | undefined } | { kind: "checks" } | { kind: "person"; reason: string };

// What the runner's answer makes of the run.
export function readBaseMerge(run: Run, facts: Facts, inputs: AutomaticInputs | undefined): BaseMergeAnswer | undefined {
  const merge = facts.base_merge;
  const answer = merge?.answer;
  if (merge === undefined || answer === undefined) return undefined;
  const { request } = merge;
  const cr = `Look at ${crOf(run, facts)}`;
  if (answer.commit_sha !== request.commit_sha || answer.from_base_sha !== request.from_base_sha || answer.base_sha !== request.base_sha) {
    return { kind: "person", reason: `the runner answered for another base merge than the server asked for. ${cr}` };
  }
  if (answer.ok) {
    if (answer.merge_commit_sha !== undefined && answer.tree !== undefined) {
      const hold = automaticHold(run, beforeAnswer(facts, merge), inputs, true, true);
      return hold === null ? { kind: "checks" } : { kind: "person", reason: `${AFTER}. Nothing was pushed, and BRT starts no check by itself: ${hold}. ${UNCHECKED_NEXT}` };
    }
    return { kind: "person", reason: `the runner did not report the commit of the base merge. ${cr}` };
  }
  if (facts.delivery_stop !== undefined) return { kind: "stopped", stop: facts.delivery_stop };
  if (answer.code === "base_moved") return { kind: "again", movedTo: answer.base_sha_now };
  return { kind: "person", reason: `${answer.code === "conflict" ? `the base moved and ${notMergedText(answer, "it")}` : `the base moved, and ${notMergedText(answer)}`}. ${cr}` };
}

function notMergedText(answer: EventOf<"base.merged">, what = "the new base into the run branch"): string {
  if (answer.code !== "conflict") return `the new base was not merged into the run branch: ${baseMergeCodeText(answer.code)}${answer.error === undefined ? "" : ` (${answer.error})`}`;
  const more = answer.paths_left_out === undefined ? "" : ` and ${answer.paths_left_out} more`;
  const paths = answer.paths === undefined || answer.paths.length === 0 ? "" : ` Files with a conflict: ${answer.paths.map((path) => JSON.stringify(path)).join(", ")}${more}.`;
  return `merging ${what} conflicts: a person decides.${paths} The change is delivered as before on its old base, and BRT merged nothing`;
}

const AFTER = "the base moved and BRT merged the new base into the run branch, in the run workspace only";

const UNCHECKED_NEXT = "The merged change is not checked, so it cannot be approved. Request changes runs the gates and the review on it, after the implement session worked on your text. Discard ends the run.";

export const UNCHECKED_APPROVE_REFUSAL = "The new base was merged into the run branch, and no check ran on that change yet, so it cannot be approved. Request changes runs the gates and the review on it, after the implement session worked on your text.";

/**
 * The reason of a waiting run as it is true now. The stored one may say that the runner is merging or may have merged:
 * once the answer is there, the answer takes that place. When the new base came in unchecked, it says so.
 */
export function baseMergeReason(facts: Facts): string | undefined {
  let reason = facts.attention_reason;
  const answer = facts.base_merges.at(-1)?.answer;
  if (reason !== undefined && answer !== undefined) {
    const now = reason.replace(`. ${MAYBE_DONE}`, "").replace(BASE_MERGE_AT_WORK, "the runner was merging the new base into the run branch at that moment");
    if (now !== reason) reason = answer.ok ? now : `${now}. The runner answered since then: ${notMergedText(answer)}`;
  }
  if (!uncheckedMerge(facts) || reason?.includes(UNCHECKED_NEXT) === true) return reason;
  const note = `The new base is merged into the run branch, in the run workspace only, and nothing was pushed. ${UNCHECKED_NEXT}`;
  return reason === undefined ? note : `${reason}. ${note}`;
}

// Why the new baseline cannot be used.
export function baselineProblem(facts: Facts): string | undefined {
  const round = facts.rounds.get(0);
  if (!baselineFailed(round)) return undefined;
  const broken = round?.results.find((result) => result.status === "error");
  return `${AFTER}, but the gates could not run on the new base: ${round?.finished?.capture_error ?? broken?.error ?? "no reason given"}. ${UNCHECKED_NEXT} A gate that gave no result on the new base then counts as failed when it fails`;
}

/**
 * Why a gate round after a base merge is a person's turn. No session repairs it: strict default. The captured tree must be
 * the one the runner made of the two commits, so nothing else can be delivered under the name of the merge.
 */
export function mergedRoundProblem(facts: Facts, round: RoundFacts, failed: readonly string[]): string | undefined {
  const answer = facts.base_merge?.answer;
  if (answer === undefined || round.diff === undefined) return undefined;
  if (round.diff.tree === undefined || round.diff.tree !== answer.tree || round.diff.base_sha !== answer.base_sha) return `${AFTER}, but the change that the gates checked is not the merged one`;
  if (failed.length > 0) return `${AFTER}, and the gates do not pass on the result: ${failed.join(", ")}`;
  return undefined;
}

export const mergedReviewProblem = (facts: Facts, blockers: number): string | undefined =>
  facts.base_merge === undefined ? undefined : `${AFTER}, and the new review found ${blockers} blocker(s)`;

export function runBaseMerge(run: Run, facts: Facts): RunBaseMerge | undefined {
  if (facts.base_merges.length === 0) return undefined;
  const out: RunBaseMerge = { count: facts.base_merges.filter((merge) => merge.answer?.ok === true).length };
  if (openBaseMerge(run, facts) !== undefined) out.now = "merging";
  else if (run.state === "running" && facts.base_merge?.answer?.ok === true) out.now = "checking";
  if (out.now === undefined && uncheckedMerge(facts)) out.unchecked = true;
  return out;
}
