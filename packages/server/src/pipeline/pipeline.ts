import {
  type AgentName,
  DEFAULT_AGENT,
  PLAN_APPROVED_LINE,
  DECISION_VERSION,
  redactTokens,
  disputeRefusal,
  deliveryCommandId,
  autoDeliveryDecision,
  changeRequestWords,
  isAutomaticDecision,
  BASE_NOT_FETCHED,
  COMMAND_SEEN,
  REMOTE_BRANCH_FOUND,
  RUN_EXISTS_ERROR,
  ReviewReport,
  SessionReport,
  costLimitRefusal,
  costLimitValueError,
  isVerifyOnly,
  repoOnDefault,
  runPreset,
  SESSION_STILL_WORKING,
  splitTicketKey,
  type AnswerDecisionsRequest,
  type PlanDecisionRequest,
  foldPlan,
  PLAN_LIMITS,
  hasVisibleText,
  MIN_SESSION_USD,
  NO_PLAN_REASON,
  type Command,
  type DiffFile,
  type EvaluateRequest,
  type PushBranchRequest,
  type Event,
  type Finding,
  type GateResult,
  type GateVerdict,
  type EventEnvelope,
  type EventType,
  type Preset,
  gateKey,
  noBaselineReason,
  checkScope,
  nothingPassed,
  onlyTooLarge,
  tooLarge,
  CHANGE_CUT_GATE,
  CHANGE_SIZE_GATE,
  sameGate,
  sameRepoTrees,
  type RoundRepo,
  type RemoteBranch,
  remoteBranchPushText,
  type Run,
  type RunChangeRequest,
  type Stage,
} from "@brt/protocol";
import type { Ahead } from "../delivery/merge-queue.ts";
import { mergedBefore, repoMergeOf } from "../delivery/workspace-merge.ts";
import { posix } from "node:path";
import { z } from "zod";
import { automaticHold, crOf, earlierMerge, lateAnswer, mergeChange, mergeNote, mergeStep, mergeStopped, notOpenLater, notOpenWord, outcomeOf, runMerge, stoppedByOwnMerge, type AutomaticInputs, type MergeClock } from "../delivery/automatic.ts";
import { deliveredElsewhere, earlierDelivery, repoEarlierDelivery, earlierHold, firstStopReason, lateDelivery, lockedWords, runDeliveryStopped, stopChange, type StoppedDelivery } from "../runs/earlier-delivery.ts";
import { PUSH_AT_WORK, checkPush, nextPushId, pushCommand, pushWaiting } from "../runs/branch-push.ts";
import { UNCHECKED_APPROVE_REFUSAL, baseMergeReason, baseMergeStep, baseMergeStopped, baseMergeWaitOver, baselineProblem, mergedReviewProblem, mergedRoundProblem, openBaseMerge, readBaseMerge, runBaseMerge } from "../delivery/base-merge.ts";
import { isJson, lastJsonBlock, lastJsonBlockAt } from "./json-block.ts";

export { lastJsonBlock };
import { planAnswers, planOfAnswer, planProblem, planWaiting, proposedEvent, type PlanProposal } from "./plan.ts";
import { constraintRows, promptConstraints, type CapturedFiles } from "./constraints.ts";
import { UNCAPTURED_NOTE, evidenceFromFacts, prBody, underSubject, workspacePrBody } from "../runs/evidence.ts";
import {
  branchesWithoutChangeRequest,
  costStopReason,
  baselineMissing,
  currentBase,
  decisionBaseMerge,
  mergedBase,
  uncheckedMerge,
  mayHoldBlocker,
  unusedReviews,
  gatesPassed,
  hasCapture,
  lastCaptureTrees,
  nextDelivery,
  deliveredTrees,
  deliveryUnknown,
  inCloneOrder,
  implementTurnOpen,
  overBudget,
  implementWorkedInStage,
  personFacts,
  roundSetupError,
  stageTurnsDone,
  sumUsage,
  constraintRunRepos,
  memoryRunRepos,
  sentBranch,
  type EventOf,
  type Facts,
  type ReviewText,
  type RoundFacts,
} from "../runs/facts.ts";
import { equalEntries, unanswered } from "../runs/kept-answers.ts";
import { enoughUsd, headroom, spentOf, unreported } from "../runs/run-money.ts";
import {
  fixPrompt,
  followUpPrompt,
  planAgainPrompt,
  planPrompt,
  reportOf,
  type ApprovedPlan,
  implementPrompt,
  requestChangesPrompt,
  reviewBlockersPrompt,
  reviewPrompt,
  answerLine,
  withPersonWords,
  continuePrompt,
  verifyContinuePrompt,
  verifyFollowUpPrompt,
  verifyPrompt,
  type ExistingBranch,
  costLimitRaisedPrompt,
  type DiffProblem,
  type IssueText,
  type ReviewRepo,
  type WorkspaceRepo,
} from "../runs/prompts.ts";
import { STOPPED_BY_USER, isTerminal, reduceRun, type RunInput, type StateChange } from "../runs/run-state.ts";
import { changeTypeOf, commitText, deliveryText, type CommitText } from "../runs/titles.ts";
import { subjectOf } from "../runs/task.ts";
import { testCountProblem } from "../runs/test-count.ts";
import { webUrl } from "../runs/urls.ts";

export const MAX_DIFF_LINES = 5000;
// The two checks the orchestrator adds to every gate round. ":" cannot appear in a gate id of gates.json.
export const EMPTY_DIFF_GATE = "brt:empty-diff";
export const DIFF_SIZE_GATE = CHANGE_SIZE_GATE;
// Failed when the runner sent no diff.captured for the round: the change could not be checked at all.
export const DIFF_CAPTURE_GATE = "brt:diff-capture";
// Failed when the patch was cut: the human cannot see the whole change.
export const DIFF_TRUNCATED_GATE = CHANGE_CUT_GATE;
// Workspace runs: failed for a repo whose setup failed in the round, or whose base copy could not be made.
export const SETUP_GATE = "brt:setup";

// Without an id the orchestrator gives the command a random one.
export type OutCommand = { id?: string; command: Command };
// The command a stage waits for. `command` is null when it cannot be rebuilt from the stored events. `events`: to store
// before the command is sent (memory.served, or the log line of a memory error).
// asked: the instruction of a session.send without the words of the person, for a new session that has to take it over.
export type Pending = { id: string; command: Command | null; events?: Event[]; asked?: string };

// The memory notes of a prompt (memory.ts). `only`: the ids recorded when the command was first built; a command sent
// again gets those and no other. `repos`: memoryRunRepos. It never throws: an error comes back as `error` and the prompt has no notes.
export type MemoryRequest = { stage: "implement" | "review"; issue: IssueText; only?: readonly string[] };
export type MemoryAnswer = { slice?: { block: string; node_ids: string[]; chars: number; left_out?: number }; error?: string };
export type MemoryProvider = (run: Run, repos: readonly string[], request: MemoryRequest) => MemoryAnswer;
// What the pure pipeline may ask the server for. Without `memory` every prompt is the prompt of a repo with memory off.
// `delivery`: what the automatic delivery decision needs besides the stored facts of the run.
// `constraints`: the checks to fix for a run, undefined when there are none. It never throws. `noteTitle`: the title of a node now.
// `repos` of both: constraintRunRepos.
export type ConstraintsProvider = (run: Run, repos: readonly string[] | undefined) => EventOf<"constraints.fixed"> | undefined;
export type PipelineContext = { memory?: MemoryProvider | undefined; constraints?: ConstraintsProvider | undefined; noteTitle?: ((run: Run, repos: readonly string[], id: string) => string | undefined) | undefined; delivery?: ((run: Run) => AutomaticInputs) | undefined; resumes?: ((run: Run) => boolean | undefined) | undefined };

// Without inputs the setting counts as off and the runner as unknown.
const NO_DELIVERY_INPUTS: AutomaticInputs = { policy: { settings: undefined, login_required: false, place: { machine: undefined, projects: [] }, projects: null }, runner: { online: false, can_merge: false } };

// undefined: they cannot be read now.
function deliveryInputs(run: Run, ctx: PipelineContext): AutomaticInputs | undefined {
  try {
    return ctx.delivery?.(run);
  } catch {
    return undefined;
  }
}

// Whether the server may act on a decision.
const acts = (inputs: AutomaticInputs | undefined): boolean => inputs?.acting === true;

/**
 * The delivery.decided of a run that arrived at evaluate after a review without blockers. Never throws: when the
 * decision cannot be computed, the event says "a person approves" with the kind of the error.
 */
export function deliveryDecided(run: Run, facts: Facts, ctx: PipelineContext = {}): EventOf<"delivery.decided"> {
  let shadow = true;
  try {
    const inputs = ctx.delivery?.(run) ?? NO_DELIVERY_INPUTS;
    shadow = !acts(inputs);
    const decision = autoDeliveryDecision({ run, pack: evidenceFromFacts(run, facts), person_acted: facts.person_acted, person: personFacts(run, facts), now_ms: Date.now(), ...inputs, acted_on_forge: facts.acted_on_forge, delivery_unknown: deliveryUnknown(facts), base_merge: decisionBaseMerge(facts, inputs.settings_line), merged_before: mergedBefore(facts) });
    if (inputs.settings_line !== undefined) decision.settings_line = inputs.settings_line;
    return { type: "delivery.decided", ...decision, shadow };
  } catch (error) {
    return { type: "delivery.decided", mode: "person", shadow, version: DECISION_VERSION, checks: [], error: error instanceof Error ? error.name : "unknown" };
  }
}

export type PipelineStep = {
  events: Event[];
  commands: OutCommand[];
  change: StateChange | null;
  // discard: the orchestrator stops the run as the Stop button does.
  stop: boolean;
};

export type PipelineInput =
  | RunInput
  | { kind: "message"; text: string }
  // workspace_delivery false: the runner of the run's machine cannot deliver a workspace run.
  | { kind: "evaluate"; request: EvaluateRequest; workspace_delivery?: boolean }
  | { kind: "push_branch"; request: PushBranchRequest }
  | { kind: "answers"; request: AnswerDecisionsRequest }
  // A person decides about the plan of a run with a plan step.
  | { kind: "plan"; request: PlanDecisionRequest }
  | { kind: "cost_limit"; max_cost_usd: number }
  // Stored before the orchestrator sends run.stop.
  | { kind: "stop" }
  // The runner is connected and says that it has no delivery of the run at work.
  | { kind: "delivery_lost" }
  // After a restart or a reconnect: look at the stored facts only.
  | { kind: "resume" };

export class PipelineRefusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Commands of the pipeline have ids built from the run, the stage and its round. A command sent again after a
 * restart or a reconnect has the same id, and the runner answers a repeated id with its first result.
 */
export const commandId = {
  start: (runId: string) => `${runId}:run.start`,
  // run.start again after the human agreed to the local copy: the runner answers the first id with its refusal.
  startLocalCopy: (runId: string) => `${runId}:run.start:local-copy`,
  // The n-th planning session of the run.
  plan: (runId: string, n: number) => `${runId}:plan:${n}`,
  // run.start again after the n-th decision that starts the run again (the remote branch, another branch name).
  startAgain: (runId: string, n: number) => `${runId}:run.start:${n}`,
  gates: (runId: string, round: number) => `${runId}:gates:${round}`,
  // The baseline on the new base, after the n-th base merge.
  gatesNewBase: (runId: string, n: number) => `${runId}:gates:0:base:${n}`,
  implement: (runId: string, round: number) => `${runId}:implement:${round}`,
  fix: (runId: string, gateRound: number) => `${runId}:fix:${gateRound}`,
  reviewFix: (runId: string, review: number) => `${runId}:review-fix:${review}`,
  review: (runId: string, review: number) => `${runId}:review:${review}`,
  reviewEnd: (runId: string, review: number) => `${runId}:review-end:${review}`,
  // The n-th stop of the run at its cost limit, for one session.
  costStop: (runId: string, n: number, sessionId: string) => `${runId}:cost-stop:${n}:${sessionId}`,
  sessionEnd: (runId: string, sessionId: string) => `${runId}:session-end:${sessionId}`,
  deliver: deliveryCommandId,
  comment: (runId: string) => `${runId}:ticket-comment`,
  // attempt: the number of ticket.commented events of the run when the human asked again.
  commentRetry: (runId: string, attempt: number) => `${runId}:ticket-comment:retry:${attempt}`,
};

// The comment after a delivery, for a ticket named by a key only: a GitHub issue is named by the PR body, and
// GitHub links the two. The orchestrator sends it, since it depends on what the machine can do.
export function commentCommand(run: Run): (OutCommand & { command: Extract<Command, { type: "ticket.comment" }> }) | null {
  if (run.kind !== "ticket" || run.state !== "delivered" || run.ticket?.key === undefined) return null;
  const command: Extract<Command, { type: "ticket.comment" }> = { type: "ticket.comment", run_id: run.id };
  if (run.delivered_by !== undefined) command.merge = "auto";
  // A person approved after an automatic merge step. It merged, may have merged, or a person merged since: only a run
  // without such a step may say that nothing was merged.
  else {
    const tried = [run.merge?.state, run.earlier_merge?.state].filter((state) => state !== undefined);
    const by = run.merge?.merged_by;
    if (tried.length > 0) command.merge = by === "not_known" || tried.some((state) => state === "merged" || state === "unknown" || state === "partial") ? "unknown" : "none";
    if (by === "forge") command.merged_by = by;
  }
  if (run.workspace !== undefined && command.merge !== undefined) {
    command.repos = (run.change_requests ?? []).flatMap(({ repo, merge }) => (merge === undefined ? [] : [{ repo, merge: merge.state === "merged" && merge.code === undefined && merge.earlier === undefined ? ("auto" as const) : merge.state === "merged" || merge.state === "not_known" || merge.merged_by === "not_known" || merge.other_change === true ? ("unknown" as const) : ("none" as const), ...(merge.change_request === "merged" && repoOnDefault(merge) === "yes" && merge.merged_by === "forge" ? { merged_by: "forge" as const } : {}) }]));
  }
  return { id: commandId.comment(run.id), command };
}

// Gate verdicts

function judgeGate(result: GateResult, baseline: GateResult | undefined): GateVerdict {
  const verdict = (v: GateVerdict["verdict"], newFailures: string[] = [], fixed: string[] = []): GateVerdict => ({
    gate_id: result.gate_id,
    required: result.required,
    verdict: v,
    new_failures: newFailures,
    fixed,
  });
  // With fewer tests than the baseline, a name missing from the failing list may be a test that did not run.
  const dropped = result.tests_total !== undefined && baseline?.tests_total !== undefined && result.tests_total < baseline.tests_total;
  const before = dropped ? [] : (baseline?.failing_tests ?? []);
  const old = new Set(baseline?.failing_tests ?? []);
  if (result.status === "error") return verdict("failed");
  if (testCountProblem(result, baseline) !== undefined) return verdict("failed");
  // A gate that could not run on the base (status error) says nothing about it, so it excuses no failure.
  const broken = baseline?.status === "failed";
  const now = result.failing_tests ?? (result.tests_total === undefined ? undefined : []);
  if (result.status === "passed") return verdict("passed", [], now === undefined ? [] : before);
  if (now !== undefined && now.length > 0) {
    const fresh = now.filter((name) => !old.has(name));
    const fixed = before.filter((name) => !now.includes(name));
    // Where no test passes on either side, a new name is no sign that the change broke something, and no fix can show it.
    if (broken && nothingPassed(result) && nothingPassed(baseline)) return verdict("baseline_broken", fresh, fixed);
    // Old failures explain a non-zero exit only when the baseline exited non-zero too.
    const passes = fresh.length === 0 && broken;
    return verdict(passes ? "passed" : "failed", fresh, fixed);
  }
  if (now !== undefined) {
    // A junit gate that failed without naming a test: the cause is not a test, unless the baseline failed the same way.
    const baselineSame = broken && (baseline?.failing_tests ?? []).length === 0;
    return verdict(baselineSame ? "baseline_broken" : "failed");
  }
  if (broken) return verdict("baseline_broken");
  return verdict("failed");
}

// For the reason of a run that stops at a person: which of the failed gates nothing on the base commit can excuse.
function uncomparedText(verdicts: readonly GateVerdict[], baseline: readonly GateResult[]): string {
  const gates = new Map<string, string[]>();
  for (const v of verdicts) {
    const why = v.required && v.verdict === "failed" ? noBaselineReason(v, baseline) : undefined;
    if (why !== undefined) gates.set(why, [...(gates.get(why) ?? []), gateKey(v)]);
  }
  return [...gates].map(([why, names]) => `. There is nothing to compare with, because a gate ${why}: ${names.join(", ")}`).join("");
}

const changedLines = (files: readonly DiffFile[]): number => files.reduce((sum, f) => sum + f.added + f.removed, 0);

const ownCheck = (gate_id: string, failed: boolean): GateVerdict => ({
  gate_id,
  required: true,
  verdict: failed ? "failed" : "passed",
  new_failures: [],
  fixed: [],
});

export function judgeRound(
  results: readonly GateResult[],
  baseline: readonly GateResult[],
  diff: EventOf<"diff.captured"> | undefined,
  constraints?: EventOf<"constraints.fixed"> | undefined,
): { passed: boolean; verdicts: GateVerdict[] } {
  const verdicts = results.map((r) => judgeGate(r, baseline.find((b) => b.gate_id === r.gate_id)));
  const files = diff?.files ?? [];
  const check = ownCheck;
  if (diff === undefined) verdicts.push(check(DIFF_CAPTURE_GATE, true));
  else {
    verdicts.push(
      check(EMPTY_DIFF_GATE, files.length === 0),
      check(DIFF_SIZE_GATE, changedLines(files) > MAX_DIFF_LINES),
      check(DIFF_TRUNCATED_GATE, diff.truncated),
    );
  }
  verdicts.push(...constraintRows(constraints, [{ repo: undefined, files: diff?.files }]));
  return { passed: !verdicts.some((v) => v.required && v.verdict === "failed"), verdicts };
}

// Workspace runs: the diff.captured of a repo of the round with the tree the round lists for it.
const capturedDiff = (round: RoundFacts, entry: RoundRepo): EventOf<"diff.captured"> | undefined =>
  entry.tree === undefined ? undefined : round.diffs.find((d) => d.repo === entry.repo && d.tree === entry.tree);

/**
 * A gate round of a workspace run. Each gate of a changed repo is judged as in a single-repo run, against the round 0
 * result of the same repo and gate. A repo that could not be captured, or whose setup failed, gets a failed row. The
 * empty and size checks are about all repos together. `setup`: the setup.finished events of the round.
 */
export function judgeWorkspaceRound(
  round: RoundFacts,
  baseline: readonly GateResult[],
  setup: readonly EventOf<"setup.finished">[],
  constraints?: EventOf<"constraints.fixed"> | undefined,
): { passed: boolean; verdicts: GateVerdict[] } {
  const entries = round.finished?.repos;
  if (entries === undefined) return { passed: false, verdicts: [ownCheck(DIFF_CAPTURE_GATE, true)] };
  const verdicts: GateVerdict[] = [];
  const files: DiffFile[] = [];
  const captured: CapturedFiles = [];
  for (const entry of entries) {
    const row = (gate_id: string, failed: boolean): GateVerdict => ({ repo: entry.repo, ...ownCheck(gate_id, failed) });
    const diff = capturedDiff(round, entry);
    if (entry.capture_error !== undefined || diff === undefined) {
      captured.push({ repo: entry.repo, files: undefined });
      verdicts.push(row(DIFF_CAPTURE_GATE, true));
      continue;
    }
    files.push(...diff.files);
    captured.push({ repo: entry.repo, files: diff.files });
    for (const result of round.results.filter((r) => r.repo === entry.repo)) {
      verdicts.push({ repo: entry.repo, ...judgeGate(result, baseline.find((b) => sameGate(b, result))) });
    }
    if (roundSetupError(entry, setup, round.results) !== undefined) verdicts.push(row(SETUP_GATE, true));
    verdicts.push(row(DIFF_TRUNCATED_GATE, diff.truncated));
  }
  verdicts.push(ownCheck(EMPTY_DIFF_GATE, entries.length === 0), ownCheck(DIFF_SIZE_GATE, changedLines(files) > MAX_DIFF_LINES), ...constraintRows(constraints, captured));
  return { passed: !verdicts.some((v) => v.required && v.verdict === "failed"), verdicts };
}

// Workspace runs: why a judged round needs a person and not a fix round. A change that was not captured cannot be
// judged, and a failed setup is not something the session can fix.
function workspaceRoundStop(n: number, round: RoundFacts, setup: readonly EventOf<"setup.finished">[]): string | undefined {
  const finished = round.finished;
  if (finished?.repos === undefined) {
    const why = finished?.capture_error;
    return why === undefined ? `the runner could not capture the change of gate round ${n}, so the round could not be checked` : `gate round ${n} could not be checked: ${why}`;
  }
  const uncaptured = finished.repos.flatMap((entry) => {
    if (entry.capture_error !== undefined) return [`repo ${entry.repo}: ${entry.capture_error}`];
    return capturedDiff(round, entry) === undefined ? [`repo ${entry.repo}: the runner sent no diff of its change`] : [];
  });
  if (uncaptured.length > 0) return `gate round ${n} could not be checked: ${uncaptured.join("; ")}`;
  const setupErrors = finished.repos.flatMap((entry) => {
    const error = roundSetupError(entry, setup, round.results);
    return error === undefined ? [] : [`repo ${entry.repo}: ${error}`];
  });
  if (setupErrors.length > 0) return `the setup of gate round ${n} failed, so the gates of a repo did not run: ${setupErrors.join("; ")}`;
  return undefined;
}

// An empty change after a turn of the implement session that ended well, with a valid report, is an answer: nothing
// needs to change. The person reads the report and decides, instead of a fix round that asks for a change.
function nothingToChange(verdicts: readonly GateVerdict[], facts: Facts): boolean {
  const empty = verdicts.some((v) => v.gate_id === EMPTY_DIFF_GATE && v.verdict === "failed");
  const turn = facts.implement_turn;
  return empty && turn?.counted === true && turn.outcome === "success" && facts.report !== undefined && facts.report_problem === undefined;
}

// The judged change stays the one that is delivered, also when a session worked after the round.
const tooLargeOnly = (facts: Facts): boolean => onlyTooLarge(facts.rounds.get(facts.gate_round)?.verdict);

const notPassedRefusal = (facts: Facts): string =>
  `${tooLargeOnly(facts) ? "the change is over the size limit" : "the gates did not pass"}; approve with override to deliver anyway`;

const roundTrees = (round: RoundFacts | undefined): { repo: string; tree: string }[] | undefined => {
  if (round?.finished?.repos === undefined) return round?.diff?.tree === undefined ? undefined : [{ repo: "", tree: round.diff.tree }];
  const trees = round.finished.repos.flatMap(({ repo, tree }) => (tree === undefined ? [] : [{ repo, tree }]));
  return trees.length === round.finished.repos.length ? trees : undefined;
};

// The fix round before this gate round left the change as it was, so another one with the same words would too.
function fixChangedNothing(facts: Facts, n: number): boolean {
  if (facts.last_ended?.stage !== "fix") return false;
  const now = roundTrees(facts.rounds.get(n));
  const before = roundTrees(facts.rounds.get(n - 1));
  return now !== undefined && before !== undefined && sameRepoTrees(before, now);
}

// Why the size of the last checked change waits for a person. undefined: it is not too large.
export function sizeQuestion(facts: Facts, verdicts = facts.verdict?.verdicts): string | undefined {
  if (verdicts === undefined || !tooLarge({ verdicts })) return undefined;
  const round = facts.rounds.get(facts.gate_round);
  const files = round?.finished?.repos === undefined ? (round?.diff?.files ?? []) : round.diffs.flatMap((d) => d.files);
  const number = (n: number) => n.toLocaleString("en-US");
  const lines = changedLines(files);
  const why = lines > MAX_DIFF_LINES ? `more than the limit of ${number(MAX_DIFF_LINES)} lines` : "too large to show in full";
  return `large change: ${number(lines)} changed lines in ${number(files.length)} file${files.length === 1 ? "" : "s"}, ${why}. Decide whether this size is right: approve it anyway, or request changes`;
}

const CHECKED_WORDS = { all: "The required gates of the repo passed", part: "Only a part of the required gates could check it", none: "No required gate checked it", unknown: "No required gate found a new failure, but an older worker does not say whether tests were skipped" } as const;

function largeReason(large: string, verdicts: readonly GateVerdict[], round: RoundFacts | undefined, review: string): string {
  const repos = (round?.finished?.repos ?? []).map((entry) => entry.repo);
  return `${large}. ${CHECKED_WORDS[checkScope({ verdicts: [...verdicts], results: round?.results }, repos)]}. ${review}`;
}

export const NOTHING_TO_CHANGE_REASON = "the change is empty and the session ended its turn with a report: decide whether nothing needs to change";
export const EMPTY_CHANGE_REFUSAL = "The change is empty, so there is nothing to deliver. Discard the run to accept that nothing needs to change, or request changes.";

// Reports

/**
 * The parts of a message that must stay when notes are taken out of it, so that the report read from the stored text is the
 * one the agent sent: the last json block when it is valid JSON. Of one that is not, only the fences stay, so an earlier
 * block does not become the report.
 */
export function reportParts(text: string): [number, number][] {
  const at = lastJsonBlockAt(text);
  if (at === undefined) return [];
  return isJson(text.slice(...at.json)) ? [[at.open[0], at.close[1]]] : [at.open, at.close];
}

export function parseBlock<S extends z.ZodType>(schema: S, text: string | undefined): { value?: z.infer<S>; problem?: string } {
  if (text === undefined) return { problem: "the turn ended without a message of the main agent" };
  const block = lastJsonBlock(text);
  if (block === undefined) return { problem: "the last message has no fenced json block" };
  let json: unknown;
  try {
    json = JSON.parse(block);
  } catch {
    return { problem: "the json block of the last message is not valid JSON" };
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) return { problem: `the json block does not have the expected shape: ${z.prettifyError(parsed.error)}` };
  return { value: parsed.data };
}

// Commands

const throughMcp = (run: Run): { through_mcp?: true } => (run.started_through === "mcp" ? { through_mcp: true } : {});

const issueOf = (run: Run, facts: Facts): IssueText | undefined => {
  const t = subjectOf(run, facts);
  return t === undefined ? undefined : { repo: t.repo, number: t.number, key: t.key, title: t.title, body: t.body, url: t.url, ...throughMcp(run) };
};

// The runner must have read the ticket the run names, else everything after works on another ticket.
function wrongTicket(run: Run, fetched: NonNullable<Facts["ticket"]>): string | null {
  const want = run.ticket;
  if (want === undefined) return null;
  const got = fetched.key ?? `#${fetched.number}`;
  if (want.key !== undefined) {
    const parts = splitTicketKey(want.key);
    const same = fetched.key === want.key && parts !== null && fetched.ticket_key === parts.project && fetched.number === parts.number;
    return same ? null : `the runner read ticket ${got} (${fetched.ticket_key}-${fetched.number}), not ${want.key}`;
  }
  return fetched.key === undefined && fetched.number === want.number ? null : `the runner read ticket ${got}, not #${want.number}`;
}

// A runner that cloned other repos than the picked ones did not do what the run asked: the gates and the delivery
// would reach repos the person left out.
function pickedMismatch(run: Run, prepared: readonly { repo: string }[]): string | null {
  if (run.picked_repos === undefined) return null;
  const got = prepared.map((r) => r.repo);
  const want = new Set(run.picked_repos);
  if (got.length === want.size && got.every((repo) => want.has(repo))) return null;
  return `the runner prepared the repos ${got.join(", ") || "(none)"}, not the picked repos ${run.picked_repos.join(", ")}`;
}

type StartFacts = Pick<Facts, "local_copy" | "branch_choice" | "start_decisions">;

export function startCommand(run: Run, facts: StartFacts): OutCommand & { id: string } {
  if (run.ticket === undefined && run.task === undefined) throw new Error(`ticket run ${run.id} has no ticket`);
  const command: Extract<Command, { type: "run.start"; kind: "ticket" }> = { type: "run.start", kind: "ticket", run_id: run.id, repo: run.repo, limits: run.limits ?? {} };
  if (run.task !== undefined) command.task = run.task;
  else command.ticket = run.ticket;
  if (run.model !== undefined) command.model = run.model;
  Object.assign(command, agentField(run));
  if (run.change_type !== undefined) command.change_type = run.change_type;
  if (run.workspace !== undefined) command.workspace = run.workspace;
  if (run.workspace !== undefined && run.picked_repos !== undefined) command.picked_repos = run.picked_repos;
  if (run.allow_unfetched_base === true || facts.local_copy) command.allow_unfetched_base = true;
  // A verify-only run delivers nothing, so the branch on origin does not matter to it.
  if (run.workspace === undefined && run.task === undefined && !isVerifyOnly(run)) {
    if (facts.branch_choice?.from_remote === true) command.from_remote_branch = true;
    else command.ask_remote_branch = true;
    const branch = sentBranch(run, facts);
    if (branch !== undefined) command.branch = branch;
  }
  const n = facts.start_decisions;
  const id = n === 0 ? commandId.start(run.id) : n === 1 && facts.local_copy ? commandId.startLocalCopy(run.id) : commandId.startAgain(run.id, n);
  return { id, command };
}

// Round 0: on the base of the run, or on the new base alone after a base merge.
function baselineCommand(run: Run, facts: Facts): Pending {
  const n = mergedBase(facts)?.request.attempt;
  return n === undefined ? gatesCommand(run, 0) : { id: commandId.gatesNewBase(run.id, n), command: { type: "gates.run", run_id: run.id, round: 0, base_merge: n } };
}

function mergeBaseCommand(run: Run, request: EventOf<"base_merge.requested">): Pending {
  const { command_id, repo, branch, commit_sha, from_base_sha, base_sha } = request;
  return { id: command_id, command: { type: "run.merge_base", run_id: run.id, command_id, repo, branch, commit_sha, from_base_sha, base_sha } };
}

const gatesCommand = (run: Run, round: number): Pending & OutCommand => ({
  id: commandId.gates(run.id, round),
  command: { type: "gates.run", run_id: run.id, round },
});

// For a run.start or a session.start.
export const agentField = (run: Run): { agent?: AgentName } => (run.agent === undefined || run.agent === DEFAULT_AGENT ? {} : { agent: run.agent });

function sessionStart(run: Run, id: string, stage: Stage, prompt: string, readOnly: boolean, model = run.model): Pending {
  const command: Command = { type: "session.start", run_id: run.id, stage, prompt, read_only: readOnly, limits: run.limits ?? {}, ...agentField(run) };
  if (model !== undefined) command.model = model;
  return { id, command };
}

// Workspace runs: every clone with its path below the run workspace, for the prompts.
function workspaceRepos(facts: Facts): WorkspaceRepo[] | undefined {
  const prepared = facts.workspace;
  if (prepared?.repos === undefined) return undefined;
  return prepared.repos.map((repo) => ({ repo: repo.repo, project: repo.project, path: posix.relative(prepared.path, repo.path) || "." }));
}

// The clones whose branch was already on origin when the run was prepared.
function existingBranches(facts: Facts): ExistingBranch[] | undefined {
  const prepared = facts.workspace;
  if (prepared === undefined) return undefined;
  const found = (check: RemoteBranch | undefined): check is RemoteBranch => check?.found === true;
  const entry = (check: RemoteBranch, base_ref: string): ExistingBranch => ({
    base_ref,
    sha: check.sha,
    change_request_url: check.change_request_url,
    readable: check.fetched === true,
    push: remoteBranchPushText(check, prepared.forge),
    continued: check.continued,
  });
  if (prepared.repos === undefined) return found(prepared.remote_branch) ? [entry(prepared.remote_branch, prepared.base_ref)] : undefined;
  const list = prepared.repos.flatMap((repo) =>
    found(repo.remote_branch) ? [{ ...entry(repo.remote_branch, repo.base_ref), repo: repo.repo, path: posix.relative(prepared.path, repo.path) || "." }] : [],
  );
  return list.length > 0 ? list : undefined;
}

// The notes for the prompt of a stage. A first build records what it served; `resend` builds the same command again
// after a restart, from the recorded ids only, and records nothing.
function memoryFor(run: Run, facts: Facts, ctx: PipelineContext, resend: boolean, stage: "implement" | "review", round: number | undefined, issue: IssueText): { block?: string; events: Event[] } {
  if (ctx.memory === undefined) return { events: [] };
  const request: MemoryRequest = { stage, issue };
  if (resend) request.only = facts.memory_served.findLast((e) => e.stage === stage && e.round === round && e.via === "prompt")?.node_ids ?? [];
  const answer = ctx.memory(run, memoryRunRepos(run, facts), request);
  if (answer.error !== undefined) {
    return { events: resend ? [] : [{ type: "log", level: "warn", message: `memory: no notes in the ${stage} prompt: ${answer.error}` }] };
  }
  const slice = answer.slice;
  if (slice === undefined) return { events: [] };
  const served: EventOf<"memory.served"> = { type: "memory.served", stage, via: "prompt", node_ids: slice.node_ids, chars: slice.chars };
  if (round !== undefined) served.round = round;
  if (slice.left_out !== undefined && slice.left_out > 0) served.left_out = slice.left_out;
  return { block: slice.block, events: resend ? [] : [served] };
}

function implementStart(run: Run, facts: Facts, ctx: PipelineContext = {}, resend = false): Pending {
  const issue = issueOf(run, facts);
  const branch = facts.workspace?.branch;
  const id = commandId.implement(run.id, 1);
  if (issue === undefined || branch === undefined) return { id, command: null };
  if (isVerifyOnly(run)) {
    return sessionStart(run, id, "implement", verifyPrompt({ issue, branch, instructions: run.instructions, repos: workspaceRepos(facts), existing: existingBranches(facts) }), true);
  }
  const memory = memoryFor(run, facts, ctx, resend, "implement", undefined, issue);
  const prompt = implementPrompt({ issue, branch, instructions: run.instructions, repos: workspaceRepos(facts), existing: existingBranches(facts), memory: memory.block, preset: runPreset(run).implement_instructions, plan: approvedPlan(run, facts) });
  const start = fromPlanning(run, facts, sessionStart(run, id, "implement", prompt, false), facts.plan_session, prompt, ctx);
  return { ...start, events: memory.events };
}

// The build goes on from the conversation of the planning session, where the runner can: it has read the code already.
function fromPlanning(run: Run, facts: Facts, pending: Pending, sessionId: string | null, asked: string, ctx: PipelineContext): Pending {
  const command = pending.command;
  if (sessionId === null || command?.type !== "session.start" || ctx.resumes?.(run) === false) return pending;
  return { ...pending, command: { ...command, resume: { session_id: sessionId, prompt: asked } } };
}

// What the implement prompts say of the plan step.
function approvedPlan(run: Run, facts: Facts): ApprovedPlan | undefined {
  const { decided, proposal, corrections } = facts.plan;
  if (run.plan !== true || decided === undefined) return undefined;
  return { plan: decided.decision === "approve" ? proposal?.plan : undefined, answers: decided.answers ?? [], asked: corrections };
}

// The planning session of the last plan.requested: read-only, and in the prepare stage, which stays open until a person
// decided.
function planStart(run: Run, facts: Facts, ctx: PipelineContext): Pending | null {
  const request = facts.plan.request;
  if (request === undefined) return null;
  const issue = issueOf(run, facts);
  const branch = facts.workspace?.branch;
  if (issue === undefined || branch === undefined) return { id: request.command_id, command: null };
  const asked = facts.plan.corrections;
  const prompt = planPrompt({ issue, branch, instructions: run.instructions, preset: runPreset(run).implement_instructions, repos: workspaceRepos(facts), existing: existingBranches(facts), previous: facts.plan.previous?.plan, asked, problem: request.problem });
  const pending = sessionStart(run, request.command_id, "prepare", prompt, true);
  if (pending.command?.type === "session.start") pending.command.plan = true;
  const changed = facts.plan.previous === undefined || request.attempt > 1 ? undefined : asked.at(-1);
  return fromPlanning(run, facts, pending, facts.plan_resume, planAgainPrompt({ asked: changed, problem: request.problem }), ctx);
}

// The open plan stage waits for its session: asked for, and no plan or answer yet.
const planAtWork = (run: Run, facts: Facts): boolean => planWaiting(run, facts.plan) && facts.plan.request !== undefined && facts.plan.proposal === undefined;

// Workspace runs: the repos of the last capture, each with the files of its change.
function reviewRepos(facts: Facts): ReviewRepo[] | undefined {
  const repos = workspaceRepos(facts);
  const last = facts.last_capture;
  if (repos === undefined) return undefined;
  const round = last === undefined ? undefined : facts.rounds.get(last.round);
  return (last?.repos ?? []).flatMap((entry) => {
    const repo = repos.find((r) => r.repo === entry.repo);
    const diff = round?.diffs.find((d) => d.repo === entry.repo && d.tree === entry.tree);
    return repo === undefined || diff === undefined ? [] : [{ ...repo, base_sha: diff.base_sha, files: diff.files }];
  });
}

function reviewStart(run: Run, facts: Facts, review: number, ctx: PipelineContext = {}, resend = false): Pending {
  const issue = issueOf(run, facts);
  const base = currentBase(facts);
  const id = commandId.review(run.id, review);
  if (issue === undefined || base === undefined) return { id, command: null };
  const memory = memoryFor(run, facts, ctx, resend, "review", review, issue);
  const preset = runPreset(run);
  const prompt = reviewPrompt({ issue, baseSha: base, instructions: run.instructions, requests: facts.person_requests, repos: reviewRepos(facts), memory: memory.block, preset: preset.review_instructions, plan: approvedPlan(run, facts) });
  // The models of a preset are models of Claude.
  const model = agentField(run).agent === undefined ? preset.review_model : undefined;
  return { ...sessionStart(run, id, "review", prompt, true, model), events: memory.events };
}

// A new implement session gets the notes the first implement session was served, those still active, and records nothing.
export const NO_RESUME_TEXT = "the runner of this machine cannot go on with an earlier conversation: the new session starts without it, with the full instruction";

function newImplementSession(run: Run, facts: Facts, id: string, given: string, ctx: PipelineContext = {}): Pending {
  const asked = reportOf(given, approvedPlan(run, facts), facts.person_requests);
  const instruction = withPersonWords(asked, facts.person_requests);
  const issue = issueOf(run, facts);
  const workspace = facts.workspace;
  if (issue === undefined || workspace?.branch === undefined) return { id, command: null };
  // A runner that goes on with the conversation reads only the new words: the conversation has the earlier ones. It may
  // not have the choices that the person accepted, since an accept alone sends nothing: all from the first answer on goes
  // with it, in the stored order.
  const answered = new Set(facts.answers.map((a) => a.line));
  const from = facts.person_requests.findIndex((word) => answered.has(word));
  const earlier = facts.implement_session;
  const goingOn = (pending: Pending): Pending => {
    const command = pending.command;
    if (earlier === null || command?.type !== "session.start") return pending;
    if (ctx.resumes?.(run) === false) return { ...pending, events: [{ type: "log", level: "warn", message: NO_RESUME_TEXT }] };
    return { ...pending, command: { ...command, resume: { session_id: earlier, prompt: from < 0 ? asked : withPersonWords(asked, facts.person_requests.slice(from)) } } };
  };
  if (isVerifyOnly(run)) {
    const verify = verifyContinuePrompt({ issue, branch: workspace.branch, summary: facts.report?.summary, instruction, instructions: run.instructions, repos: workspaceRepos(facts) });
    return goingOn(sessionStart(run, id, "implement", verify, true));
  }
  const prompt = continuePrompt({
    issue,
    branch: workspace.branch,
    baseSha: currentBase(facts) ?? workspace.base_sha,
    summary: facts.report?.summary,
    openDecisions: unanswered(facts),
    instruction,
    instructions: run.instructions,
    repos: workspaceRepos(facts),
    existing: existingBranches(facts),
    memory: memoryFor(run, facts, ctx, true, "implement", undefined, issue).block,
    preset: runPreset(run).implement_instructions,
    plan: approvedPlan(run, facts),
  });
  return goingOn(sessionStart(run, id, "implement", prompt, false));
}

// The implement session gets the text. When it has ended (a runner restart ends it), a new one takes over.
function toImplement(run: Run, facts: Facts, id: string, instruction: string, ctx: PipelineContext = {}): Pending {
  const session = facts.implement_session;
  if (session !== null && facts.live.has(session)) {
    // The repeat of the command that started this session must not replace it. After a retry, its start had the
    // instruction, and a send with the first id would give it twice.
    const startedBy = facts.session_command.get(session);
    if (startedBy === id) return implementSend(run, facts, id, session, instruction);
    if (startedBy === retryId(id)) return { id, command: null };
    // At work on the instruction of this stage, so this is a repeat. A server that did not store what the session was
    // given may have sent it to a session that a new computation would replace.
    if (facts.stage_prompts > 0 && implementTurnOpen(facts)) return implementSend(run, facts, id, session, instruction);
  }
  if (session !== null && facts.live.has(session) && !facts.old_budget.has(session) && !mayOverspend(run, facts, session)) return implementSend(run, facts, id, session, instruction);
  return newImplementSession(run, facts, id, instruction, ctx);
}

function implementSend(run: Run, facts: Facts, id: string, session: string, given: string): Pending {
  const instruction = reportOf(given, approvedPlan(run, facts), facts.person_requests);
  return {
    id,
    command: { type: "session.send", run_id: run.id, session_id: session, text: withPersonWords(instruction, facts.person_requests), source: "orchestrator" },
    asked: instruction,
  };
}

// The facts with what the person says in this step, whose events are not stored yet.
const withSaid = (facts: Facts, ...words: string[]): Facts => ({ ...facts, person_requests: [...facts.person_requests, ...words] });

// What the person writes to a run that waits for them: a follow-up question in a verify-only run.
const askText = (run: Run, text: string, full: (text: string) => string): string => (isVerifyOnly(run) ? verifyFollowUpPrompt(text) : full(text));

const COST_LIMIT_RAISED_QUESTION = "The run stopped because it reached its cost limit. The human raised the limit. Finish your check and report what you found.";
const costLimitRaisedText = (run: Run): string => (isVerifyOnly(run) ? verifyFollowUpPrompt(COST_LIMIT_RAISED_QUESTION) : costLimitRaisedPrompt());

export const noReviewReason = (preset: Pick<Preset, "name">): string => `no review: preset ${preset.name}`;
export const VERIFY_SKIPS_BASELINE = "a verify-only run without gates runs no gate";
export const VERIFY_DONE_REASON = "a verify-only run ends with the report of its session: read it, then close the run";
export const VERIFY_APPROVE_REFUSAL = "A verify-only run delivers nothing. Close it, or ask a follow-up question with request changes.";

// The id of the new implement session started when the runner refused a session.send of the pipeline.
export const retryId = (id: string): string => `${id}:session`;

// `files`: every file of the round's change, over all repos in a workspace run.
function diffProblem(verdicts: readonly GateVerdict[], files: readonly DiffFile[]): DiffProblem | undefined {
  const failed = (v: GateVerdict, id: string): boolean => v.gate_id === id && v.verdict === "failed";
  if (verdicts.some((v) => failed(v, EMPTY_DIFF_GATE))) return { kind: "empty" };
  // Only a fix stage that an older server began has nothing else to say.
  if (!onlyTooLarge({ verdicts: [...verdicts] })) return undefined;
  if (verdicts.some((v) => failed(v, DIFF_SIZE_GATE))) return { kind: "too_large", lines: changedLines(files), limit: MAX_DIFF_LINES };
  const cut = verdicts.filter((v) => failed(v, DIFF_TRUNCATED_GATE));
  if (cut.length === 0) return undefined;
  const repos = cut.flatMap((v) => (v.repo === undefined ? [] : [v.repo]));
  return repos.length === 0 ? { kind: "truncated" } : { kind: "truncated", repos };
}

function fixCommand(run: Run, facts: Facts, round: number, verdicts: readonly GateVerdict[], ctx: PipelineContext = {}): Pending {
  const gates = facts.rounds.get(round);
  const results = gates?.results ?? [];
  const baseline = facts.rounds.get(0)?.results ?? [];
  const counts = new Map(results.flatMap((r) => {
    const problem = testCountProblem(r, baseline.find((b) => sameGate(b, r)));
    return problem === undefined ? [] : [[gateKey(r), problem] as const];
  }));
  const files = run.workspace === undefined ? (gates?.diff?.files ?? []) : (gates?.diffs ?? []).flatMap((d) => d.files);
  const constraints = promptConstraints(verdicts, facts.constraints, (id) => ctx.noteTitle?.(run, constraintRunRepos(run, facts) ?? [], id));
  const prompt = fixPrompt({ round, verdicts, results, baseline, diff: diffProblem(verdicts, files), test_counts: counts, repos: workspaceRepos(facts), constraints });
  return toImplement(run, facts, commandId.fix(run.id, round), prompt, ctx);
}

const reviewFixCommand = (run: Run, facts: Facts, blockers: readonly Finding[], review: number, ctx: PipelineContext = {}): Pending =>
  toImplement(run, facts, commandId.reviewFix(run.id, review), reviewBlockersPrompt(blockers), ctx);

const titleFields = ({ title, full }: CommitText) => ({ commit_title: title, ...(full === undefined ? {} : { commit_body: full }), pr_title: title });

// The tree is the one the human approved, never the latest capture.
function deliverCommand(run: Run, facts: Facts, attempt: number, approval: EventOf<"evaluation.recorded"> | undefined): Pending {
  const id = commandId.deliver(run.id, attempt);
  const as_it_is = asItIs(facts, facts.acted_on_forge);
  const text = deliveryText(run, facts, as_it_is);
  const tree = approval?.decision === "approve" ? approval.tree : undefined;
  if (text === undefined || approval === undefined || tree === undefined) return { id, command: null };
  if (run.task !== undefined) {
    const lines = [...(text.full === undefined ? [] : [text.full]), ...(facts.plan.decided?.decision === "approve" ? [PLAN_APPROVED_LINE] : [])];
    return { id, command: { type: "run.keep", run_id: run.id, tree, commit_title: text.title, ...(lines.length === 0 ? {} : { commit_body: lines.join("\n\n") }) } };
  }
  const body = prBody({ ...evidenceFromFacts(run, facts), tree }, run, approval.override, undefined, approval.confirmed_disputes);
  // Without new work since, an approval ends the run with the change request as it is.
  const closed = (facts.acted_on_forge === "closed" || facts.acted_on_forge === "merged") && facts.merge === undefined ? facts.opened?.pr_url : undefined;
  return { id, command: { type: "run.deliver", run_id: run.id, tree, ...titleFields(text), pr_body: underSubject(text.full, body), ...(closed === undefined ? {} : { closed_url: closed }), ...(as_it_is ? { as_it_is: true } : {}) } };
}

// The merge step found this change request ended or with another commit, and no new work came since: the person who approves
// has read it. After any other act the runner looks again, and finds the delivered commit there.
const READ_BY_PERSON: ReadonlySet<string> = new Set(["closed", "merged", "not_open", "branch_deleted", "head_moved"]);
const asItIs = (facts: Facts, act: string | undefined): boolean => facts.merge !== undefined && act !== undefined && READ_BY_PERSON.has(act);

// An approval that ends the run although somebody else's commit is on a run branch.
function deliveredReason(run: Run, facts: Facts): string | undefined {
  const moved = facts.merge !== undefined && (facts.acted_on_forge === "head_moved" || [...facts.repo_acts.values()].includes("head_moved"));
  if (!moved || facts.stage?.automatic === true) return undefined;
  const { long } = changeRequestWords(run.forge);
  return `BRT pushed nothing now: the last time it looked, a ${long} of the run had a commit that BRT did not make, so the delivered commit was not the last one there`;
}

// The tree is the decided one. No evaluation is recorded and none is read.
function automaticDeliverCommand(run: Run, facts: Facts, attempt: number): Pending {
  const id = commandId.deliver(run.id, attempt);
  const text = deliveryText(run, facts);
  const decision = facts.decision;
  if (text === undefined || decision === undefined || !isAutomaticDecision(decision)) return { id, command: null };
  if (run.workspace !== undefined) {
    const trees = inCloneOrder(facts, decision.trees ?? []);
    const pack = evidenceFromFacts(run, facts);
    const repos = trees.map(({ repo, tree }) => {
      const earlier = repoEarlierDelivery(facts, repo);
      return { repo, tree, pr_body: underSubject(text.full, workspacePrBody(pack, run, false, repo, tree, decision)), ...(earlier === undefined ? {} : { earlier }) };
    });
    return { id, command: repos.length === 0 ? null : { type: "workspace.deliver", run_id: run.id, ...titleFields(text), repos, automatic: true } };
  }
  const tree = decision.tree;
  if (tree === undefined) return { id, command: null };
  const body = prBody({ ...evidenceFromFacts(run, facts), tree }, run, false, decision);
  const earlier = earlierDelivery(facts);
  return { id, command: { type: "run.deliver", run_id: run.id, tree, ...titleFields(text), pr_body: underSubject(text.full, body), automatic: true, ...(earlier === undefined ? {} : { earlier }) } };
}

// A command that went out before the server lost events of the run.
function resultOnly(pending: Pending, facts: Facts): Pending {
  const { command } = pending;
  if (facts.lost_events === 0 || (command?.type !== "run.deliver" && command?.type !== "workspace.deliver")) return pending;
  return { ...pending, command: { ...command, result_only: true } };
}

// Workspace runs: the trees the human approved, each with its own description, in the order of the clones.
function workspaceDeliverCommand(run: Run, facts: Facts, attempt: number, approval: EventOf<"evaluation.recorded"> | undefined): Pending {
  const id = commandId.deliver(run.id, attempt);
  const trees = approval?.decision === "approve" ? approval.trees : undefined;
  const text = deliveryText(run, facts, trees?.every(({ repo }) => asItIs(facts, facts.repo_acts.get(repo))) === true);
  if (text === undefined || approval === undefined || trees === undefined || trees.length === 0) return { id, command: null };
  const pack = evidenceFromFacts(run, facts);
  const repos = inCloneOrder(facts, trees).map(({ repo, tree }) => {
    // As in deliverCommand. A repo that is merged keeps its change request: the same change cannot be opened again.
    const closed = facts.repo_acts.get(repo) === "closed" && facts.merge === undefined ? facts.repo_opened.get(repo)?.pr_url : undefined;
    return { repo, tree, pr_body: underSubject(text.full, workspacePrBody(pack, run, approval.override, repo, tree, undefined, approval.confirmed_disputes)), ...(closed === undefined ? {} : { closed_url: closed }), ...(asItIs(facts, facts.repo_acts.get(repo)) ? { as_it_is: true as const } : {}) };
  });
  return { id, command: { type: "workspace.deliver", run_id: run.id, ...titleFields(text), repos } };
}

// The report of a review that decided nothing, as an event.
function unusedReview({ review, text, blocker_named }: ReviewText): EventOf<"review.parsed"> {
  const parsed = parseBlock(ReviewReport, text ?? "");
  // A report without a blocker does not answer a later message that names one.
  const { value, problem }: { value?: ReviewReport; problem?: string } =
    blocker_named && blockersOf(parsed.value).length === 0 ? { problem: parsed.problem ?? "a message after the report names a blocker" } : parsed;
  return { type: "review.parsed", unused_review: review, blockers: blockersOf(value), ...(value === undefined ? {} : { review: value }), ...(problem === undefined ? {} : { problem }) };
}

const blockersOf = (report: ReviewReport | undefined): Finding[] => report?.findings.filter((f) => f.severity === "blocker") ?? [];

export { MIN_SESSION_USD };

const usdText = (value: number): string => `$${value.toFixed(2)}`;

const unknownCost = (facts: Facts): string => (facts.blocked_sessions.size > 0 ? "sessions whose cost is not known" : "sessions that ended without a report of their cost");

// Why no session starts although less than the limit was reported.
function tooLittle(max: number, facts: Facts): string {
  const unknown = unreported(max, facts);
  const why = unknown > 0 ? `: ${usdText(spentOf(facts))} was spent, and up to ${usdText(unknown)} more by ${unknownCost(facts)}` : "";
  return `less than ${usdText(MIN_SESSION_USD)} is left of the cost limit of ${usdText(max)}${why}`;
}

// What to advise: a session can do little with the smallest amount that is allowed.
const enough = (max: number, facts: Facts): string => usdText(enoughUsd(max, facts));

// What a session that starts or goes on now may spend: the run limit without what was spent and without what a session
// at work may still spend. undefined: too little is left for one. The first session of a run always gets all of it.
export function moneyLeft(max: number, facts: Facts, except: ReadonlySet<string | undefined> = new Set()): number | undefined {
  const spent = spentOf(facts) + unreported(max, facts);
  let left = max - spent;
  for (const sid of facts.live) if (!except.has(sid) && (facts.open_turns.get(sid) ?? 0) > 0) left -= headroom(max, facts, sid);
  if (spent > 0 && left < MIN_SESSION_USD - 1e-9) return undefined;
  return Math.round(left * 1e6) / 1e6;
}

// Another session spent since this one started: its own budget is now more than the run has left.
function mayOverspend(run: Run, facts: Facts, sid: string): boolean {
  const max = run.limits?.max_cost_usd;
  return max !== undefined && headroom(max, facts, sid) > Math.max(0, max - spentOf(facts) - unreported(max, facts)) + 0.005;
}

function withBudget(pending: Pending, left: number): Pending {
  const command = pending.command;
  return command?.type === "session.start" ? { ...pending, command: { ...command, limits: { ...command.limits, max_cost_usd: left } } } : pending;
}

function overCostLimit(run: Run, facts: Facts): number | undefined {
  const max = run.limits?.max_cost_usd;
  if (max === undefined) return undefined;
  return spentOf(facts) > max ? max : undefined;
}

function refuseNewWork(run: Run, facts: Facts): void {
  const limit = run.limits?.max_cost_usd;
  const max = overCostLimit(run, facts);
  if (max !== undefined) throw new PipelineRefusal(409, `The cost limit of $${max.toFixed(2)} is reached. Evaluate the run or discard it.`);
  if (limit !== undefined && moneyLeft(limit, facts) === undefined) {
    const why = tooLittle(limit, facts);
    throw new PipelineRefusal(409, `${why.charAt(0).toUpperCase()}${why.slice(1)}. Raise the limit to ${enough(limit, facts)} or more, or evaluate the run or discard it.`);
  }
  if (implementTurnOpen(facts)) throw new PipelineRefusal(409, "The session is still working.");
}

/**
 * The command the open stage of a ticket run waits for. After a restart or a reconnect the orchestrator sends it
 * again with the same id; a command result counts only when its id is this one. With `ctx` its prompt gets the
 * memory notes recorded when it was first built.
 */
export function pendingCommand(run: Run, facts: Facts, ctx: PipelineContext = {}): Pending | null {
  const pending = stageCommand(run, facts, ctx);
  const max = run.limits?.max_cost_usd;
  if (pending === null || max === undefined) return pending;
  // 0 would be no limit at all to Claude Code.
  const left = moneyLeft(max, facts) ?? Math.max(0.01, max - spentOf(facts));
  // The runner may have the first send: the same command never gives more than that one did.
  return withBudget(pending, Math.min(left, facts.start_budgets.get(pending.id) ?? Infinity));
}

function stageCommand(run: Run, facts: Facts, ctx: PipelineContext): Pending | null {
  if (run.kind !== "ticket" || isTerminal(run.state) || run.machine_id === null) return null;
  const stage = facts.stage;
  if (stage === undefined || (stage.stage === "prepare" && stage.open)) {
    if (facts.plan.request !== undefined) return planAtWork(run, facts) && (run.state === "preparing" || run.state === "running") ? planStart(run, facts, ctx) : null;
    return run.state === "queued" || run.state === "preparing" ? startCommand(run, facts) : null;
  }
  if (!stage.open) {
    const merge = openBaseMerge(run, facts);
    return merge === undefined ? null : mergeBaseCommand(run, merge);
  }
  switch (stage.stage) {
    case "baseline":
      if (facts.rounds.get(0)?.finished !== undefined) return null;
      return baselineCommand(run, facts);
    case "gates": {
      const round = stage.round ?? facts.gate_round;
      return facts.rounds.get(round)?.finished === undefined ? gatesCommand(run, round) : null;
    }
    case "implement": {
      const round = stage.round ?? 1;
      if (round <= 1) return facts.implement_session === null ? implementStart(run, facts, ctx, true) : null;
      const id = commandId.implement(run.id, round);
      if (stage.request_text !== undefined) return toImplement(run, facts, id, askText(run, stage.request_text, requestChangesPrompt), ctx);
      if (stage.message !== undefined) return toImplement(run, facts, id, askText(run, stage.message, followUpPrompt), ctx);
      return stage.after_cost_limit ? toImplement(run, facts, id, costLimitRaisedText(run), ctx) : { id, command: null };
    }
    case "fix": {
      if (stage.after_review) return reviewFixCommand(run, facts, facts.blockers, facts.review_starts, ctx);
      const verdicts = facts.rounds.get(facts.gate_round)?.verdict?.verdicts ?? [];
      return fixCommand(run, facts, facts.gate_round, verdicts, ctx);
    }
    case "review":
      return reviewStart(run, facts, facts.review_starts, ctx, true);
    case "deliver": {
      if (facts.stage_delivery !== undefined) return null;
      if (stage.automatic) return resultOnly(automaticDeliverCommand(run, facts, facts.deliver_attempts), facts);
      const approval = facts.evaluations.findLast((e) => e.decision === "approve");
      if (run.workspace !== undefined) return workspaceDeliverCommand(run, facts, facts.deliver_attempts, approval);
      return deliverCommand(run, facts, facts.deliver_attempts, approval);
    }
    default:
      return null;
  }
}

// A new implement session takes the place of every one before it: only one may work on the clone and spend money.
const replacedBy = (facts: Facts, command: Command): string[] => (command.type === "session.start" && command.stage === "implement" ? [...facts.implement_sessions].filter((sid) => facts.live.has(sid)) : []);

// Sent again before a session.start that is sent again: the first end may be as lost as the first start.
export const endsBefore = (run: Run, facts: Facts, command: Command): (OutCommand & { id: string })[] =>
  replacedBy(facts, command).map((sid) => ({ id: commandId.sessionEnd(run.id, sid), command: { type: "session.end", run_id: run.id, session_id: sid } }));

/**
 * Pure. Commands that no stage waits for and that had no effect yet, to send again with their first id. An interrupt at
 * the cost limit cannot meet a newer turn: while the stopped turn of the implement session is open, the server takes no
 * message and no new limit, and a review session has one turn.
 */
export function unfinishedCommands(run: Run, facts: Facts): (OutCommand & { id: string })[] {
  if (run.kind !== "ticket" || isTerminal(run.state)) return [];
  const out: (OutCommand & { id: string })[] = [];
  const live = [...facts.live];
  if (run.state === "needs_attention" && facts.cost_stopped) {
    for (const sid of live.filter((s) => (facts.open_turns.get(s) ?? 0) > 0)) out.push({ id: commandId.costStop(run.id, facts.cost_stops, sid), command: { type: "session.interrupt", run_id: run.id, session_id: sid } });
  }
  const pushing = pushWaiting(facts);
  const text = commitText(run, facts);
  if (pushing !== undefined && text !== undefined) out.push(pushCommand(run, text, pushing));
  const reviewing = facts.stage?.stage === "review" && facts.stage.open;
  for (const sid of live) {
    const planned = facts.plan_sessions.has(sid) && !(sid === facts.plan_session && planAtWork(run, facts));
    // With an open turn a planning session waits for its interrupt, so that its cost is reported.
    const replaced = facts.old_budget.has(sid) || (facts.implement_sessions.has(sid) && sid !== facts.implement_session) || (planned && (facts.open_turns.get(sid) ?? 0) === 0);
    const id = sid === facts.review_session && !reviewing ? commandId.reviewEnd(run.id, facts.review_starts) : replaced ? commandId.sessionEnd(run.id, sid) : undefined;
    if (id !== undefined) out.push({ id, command: { type: "session.end", run_id: run.id, session_id: sid } });
  }
  return out;
}

// Steps

// limit_stop: a session could not start for lack of money; it replaces the change of the step.
type Draft = PipelineStep & { open: { stage: Stage; round: number | undefined } | undefined; ended: Set<string>; ctx: PipelineContext; run: Run; facts: Facts; limit_stop?: StateChange };

const draft = (run: Run, facts: Facts, ctx: PipelineContext = {}): Draft => ({
  run,
  facts,
  events: [],
  commands: [],
  change: null,
  stop: false,
  open: facts.stage?.open === true ? { stage: facts.stage.stage, round: facts.stage.round } : undefined,
  ended: new Set(),
  ctx,
});

const done = (d: Draft): PipelineStep => ({ events: d.events, commands: d.commands, change: d.limit_stop ?? d.change, stop: d.stop });

function startStage(d: Draft, stage: Stage, round?: number, afterCostLimit = false, decideDelivery = false, message?: string): void {
  const event: EventOf<"stage.started"> = { type: "stage.started", stage };
  if (round !== undefined) event.round = round;
  if (afterCostLimit) event.after_cost_limit = true;
  if (decideDelivery) event.decide_delivery = true;
  if (message !== undefined) event.message = message;
  d.events.push(event);
  d.open = { stage, round };
}

function startDeliver(d: Draft, automatic: boolean, { command }: Pending): void {
  const title = command !== null && "commit_title" in command ? { title: command.commit_title } : {};
  d.events.push({ type: "stage.started", stage: "deliver", ...(automatic ? { automatic: true as const } : {}), ...title });
  d.open = { stage: "deliver", round: undefined };
}

function endStage(d: Draft, outcome: EventOf<"stage.ended">["outcome"], reason?: string): void {
  if (d.open === undefined) return;
  const event: EventOf<"stage.ended"> = { type: "stage.ended", stage: d.open.stage, outcome };
  if (d.open.round !== undefined) event.round = d.open.round;
  if (reason !== undefined) event.reason = reason;
  d.events.push(event);
  d.open = undefined;
}

function push(d: Draft, pending: Pending): void {
  d.events.push(...(pending.events ?? []));
  let { command } = pending;
  if (command === null) return;
  const max = d.run.limits?.max_cost_usd;
  const replaced = replacedBy(d.facts, command);
  if (max !== undefined && (command.type === "session.start" || command.type === "session.send")) {
    const left = moneyLeft(max, d.facts, new Set([...d.ended, ...replaced, command.type === "session.send" ? command.session_id : undefined]));
    if (left === undefined) {
      attention(d, d.run, d.facts, spentOf(d.facts) >= max ? costStopReason(max) : tooLittle(max, d.facts), "cost_limit");
      if (d.change !== null) d.limit_stop = d.change;
      return;
    }
    command = withBudget(pending, left).command as typeof command;
    if (command.type === "session.start") d.events.push({ type: "session.requested", command_id: pending.id, stage: command.stage, max_cost_usd: command.limits.max_cost_usd ?? left });
  }
  for (const sid of replaced) endSession(d, d.run, sid);
  d.commands.push({ id: pending.id, command });
}

function endSession(d: Draft, run: Run, sessionId: string, id = commandId.sessionEnd(run.id, sessionId)): void {
  if (d.ended.has(sessionId)) return;
  d.ended.add(sessionId);
  d.commands.push({ id, command: { type: "session.end", run_id: run.id, session_id: sessionId } });
}

function endReviewSession(d: Draft, run: Run, facts: Facts): void {
  const sid = facts.review_session;
  if (sid !== null && facts.live.has(sid)) endSession(d, run, sid, commandId.reviewEnd(run.id, facts.review_starts));
}

function attention(d: Draft, run: Run, facts: Facts, reason: string, cause?: StateChange["cause"]): void {
  endStage(d, "failed", reason);
  endReviewSession(d, run, facts);
  d.change = cause === undefined ? { state: "needs_attention", reason } : { state: "needs_attention", reason, cause };
}

// A run that becomes final keeps no session alive on its machine.
function finish(d: Draft, run: Run, facts: Facts, change: StateChange): void {
  endStage(d, change.state === "delivered" ? "passed" : "failed", change.reason);
  d.change = change;
  // run.stop already ends every session of a discarded run.
  if (change.state === "discarded") return;
  for (const sid of facts.live) endSession(d, run, sid);
}

function startGates(d: Draft, run: Run, facts: Facts, round: number): void {
  // Only before the first round after a change: a round of the run is never judged by a check that an earlier one lacked.
  const constraints = facts.gate_round === 0 && facts.constraints === undefined ? d.ctx.constraints?.(run, constraintRunRepos(run, facts)) : undefined;
  if (constraints !== undefined) d.events.push(constraints);
  startStage(d, "gates", round);
  push(d, gatesCommand(run, round));
}

function startNewBaseline(d: Draft, run: Run, facts: Facts): void {
  startStage(d, "baseline", 0);
  push(d, baselineCommand(run, facts));
}

const PLAN_WAITS_REASON = "Plan to approve: read the plan before the agent writes code";

function endPlanSessions(d: Draft, run: Run, facts: Facts): void {
  for (const sid of facts.plan_sessions) if (facts.live.has(sid)) endSession(d, run, sid);
}

function askPlan(d: Draft, run: Run, facts: Facts, number: number, attempt = 1, problem?: string): void {
  const event: EventOf<"plan.requested"> = { type: "plan.requested", command_id: commandId.plan(run.id, facts.plan.requests + 1), number, attempt };
  if (problem !== undefined) event.problem = problem;
  d.events.push(event);
  endPlanSessions(d, run, facts);
  const asked: Facts = { ...facts, plan: foldPlan(facts.plan, event), plan_resume: facts.plan_session ?? facts.plan_resume, plan_session: null };
  d.facts = asked;
  const pending = planStart(run, asked, d.ctx);
  if (pending !== null) push(d, pending);
}

// The planning is over, with a plan or without one: no session works until a person decided.
function proposePlan(d: Draft, run: Run, facts: Facts, proposal: PlanProposal): void {
  const request = facts.plan.request;
  if (request === undefined) return;
  d.events.push(proposedEvent(request.number, proposal));
  endPlanSessions(d, run, facts);
  d.change = { state: "needs_input", reason: proposal.plan === undefined ? NO_PLAN_REASON : PLAN_WAITS_REASON };
}

// Failed or stopped planning can leave a run to a person, who still cannot approve or continue code that no plan covers.
function refuseUnplanned(run: Run, facts: Facts): void {
  if (planWaiting(run, facts.plan)) throw new PipelineRefusal(409, "No person approved a plan of this run. Stop the run or discard it, and start a new one.");
}

function onPlanTurn(d: Draft, run: Run, facts: Facts, turn: Facts["turns"][number]): void {
  const request = facts.plan.request;
  if (request === undefined) return;
  if (turn.outcome === "budget_exceeded" && run.limits?.max_cost_usd !== undefined) {
    attention(d, run, facts, turn.refused ?? costStopReason(run.limits.max_cost_usd), "cost_limit");
    return;
  }
  if (turn.outcome !== "success") {
    proposePlan(d, run, facts, planProblem(turn.outcome === "interrupted" ? "interrupted by the user" : (turn.problem ?? `the turn of the planning session ended with outcome ${turn.outcome}`), turn.text));
    return;
  }
  const proposal = planOfAnswer(turn.text, facts.workspace?.repos?.map((r) => r.repo));
  if (proposal.problem !== undefined && request.attempt < PLAN_LIMITS.attempts) askPlan(d, run, facts, request.number, request.attempt + 1, proposal.problem);
  else proposePlan(d, run, facts, proposal);
}

const PLAN_DECIDED_REFUSAL = "This plan was already decided.";
const NEWER_PLAN_REFUSAL = "There is a newer plan. Reload the run.";

function onPlan(d: Draft, run: Run, facts: Facts, request: PlanDecisionRequest): void {
  const { plan } = facts;
  if (run.plan !== true) throw new PipelineRefusal(409, "this run has no plan step");
  if (plan.decided !== undefined) throw new PipelineRefusal(409, PLAN_DECIDED_REFUSAL);
  const newest = plan.proposal?.number ?? plan.request?.number;
  if (newest !== undefined && request.number < newest) throw new PipelineRefusal(409, NEWER_PLAN_REFUSAL);
  const proposal = plan.proposal;
  if (proposal === undefined || request.number !== proposal.number) throw new PipelineRefusal(409, "no plan with this number waits for a decision");
  if (request.hash !== proposal.hash) throw new PipelineRefusal(409, "The plan is not the one you looked at. Reload the run.");
  if (run.state !== "needs_input") throw new PipelineRefusal(409, `run is ${run.state}; its plan can be decided while it waits for that`);
  const event: EventOf<"plan.decided"> = { type: "plan.decided", number: proposal.number, hash: proposal.hash, decision: request.decision };
  const text = hasVisibleText(request.text ?? "") ? (request.text ?? "").trim() : "";
  if (request.decision === "approve") {
    if (proposal.plan === undefined) throw new PipelineRefusal(409, "There is no plan to approve. Ask for a new one, go on without a plan, or stop the run.");
    const resolved = planAnswers(proposal.plan, request.answers ?? []);
    if ("refusal" in resolved) throw new PipelineRefusal(400, resolved.refusal);
    event.answers = resolved.answers;
  }
  if (request.decision === "change") {
    if (text === "" && proposal.plan !== undefined) throw new PipelineRefusal(400, "change needs a text: say what must be different");
    if (text !== "") event.text = redactTokens(text);
  }
  // The next session needs money, also the one that writes the code after the baseline.
  const limit = run.limits?.max_cost_usd;
  if (limit !== undefined && (overCostLimit(run, facts) !== undefined || moneyLeft(limit, facts) === undefined)) {
    const why = tooLittle(limit, facts);
    const way = costLimitRefusal(run) === null ? `Raise the limit to ${enough(limit, facts)} or more, or stop the run.` : "This run cannot raise its limit: stop it and start a new one with a higher limit.";
    throw new PipelineRefusal(409, `${why.charAt(0).toUpperCase()}${why.slice(1)}. ${way}`);
  }
  d.events.push(event);
  const decided: Facts = { ...facts, plan: foldPlan(plan, event) };
  d.facts = decided;
  if (request.decision === "change") {
    d.change = { state: "running" };
    askPlan(d, run, decided, proposal.number + 1);
    return;
  }
  endPlanSessions(d, run, decided);
  d.change = { state: "preparing" };
  endPrepare(d, run, decided, d.ctx);
}

// The clones are ready, and a plan was decided where the run asks for one.
function endPrepare(d: Draft, run: Run, facts: Facts, ctx: PipelineContext): void {
  endStage(d, "passed");
  startStage(d, "baseline", 0);
  if (isVerifyOnly(run) && run.verify_gates !== true) {
    endStage(d, "skipped", VERIFY_SKIPS_BASELINE);
    startStage(d, "implement", facts.implement_rounds + 1);
    push(d, implementStart(run, facts, ctx));
  } else if (run.workspace !== undefined) {
    // The baseline of each repo runs in the first gate round that changes it.
    endStage(d, "skipped", "a workspace run takes the baseline of a repo in the first gate round that changes it");
    startStage(d, "implement", facts.implement_rounds + 1);
    push(d, implementStart(run, facts, ctx));
  } else push(d, gatesCommand(run, 0));
}

// The human or request_changes sends the implement session back to work; gates and review follow its turn.
function resumeImplement(d: Draft, run: Run, facts: Facts, text: string, message?: string): void {
  // No session works while the branch goes out, as at a delivery.
  if (pushWaiting(facts) !== undefined) throw new PipelineRefusal(409, PUSH_AT_WORK);
  endStage(d, "skipped");
  const round = facts.implement_rounds + 1;
  startStage(d, "implement", round, false, false, message);
  push(d, toImplement(run, facts, commandId.implement(run.id, round), text, d.ctx));
  d.change = { state: "running" };
}

// A run that waits for the human can go back to work once it has had an implement session, or one that failed to start; a
// new one starts if needed.
function hadImplementSession(facts: Facts, failedCounts = true): void {
  if (facts.implement_session === null && !(failedCounts && facts.failed_start !== undefined)) throw new PipelineRefusal(409, "run has no session yet");
}

// Runner events that are only shown: neither the facts nor a step of a run reads them. A type that is not here, also one
// added later, counts as important.
const SHOWN_ONLY: ReadonlySet<EventType> = new Set(["log", "tool.started", "tool.finished", "agent.started", "agent.ended", "gate.started"]);

// true: losing this runner event changes no step of its run.
export function onlyShown(envelope: EventEnvelope, facts: Facts): boolean {
  const { event, agent_id, session_id } = envelope;
  if (event.type !== "message.assistant") return SHOWN_ONLY.has(event.type);
  if (agent_id !== null || session_id === null) return true;
  // The report of a turn is read from its last message. Losing a message can change it only when that message or the
  // one stored before it holds a json block.
  return lastJsonBlock(event.text) === undefined && lastJsonBlock(facts.turn_text.get(session_id) ?? "") === undefined;
}

function onEvent(d: Draft, run: Run, facts: Facts, input: Extract<RunInput, { kind: "event" }>): void {
  const envelope = input.envelope;
  const event = envelope.event;
  const sid = envelope.session_id;
  if (run.state === "queued" && event.type !== "session.ended") d.change = { state: "preparing" };
  switch (event.type) {
    case "session.started":
      if (run.state === "queued" || run.state === "preparing") d.change = { state: "running" };
      return;
    case "turn.ended": {
      if (sid === null || sid !== facts.implement_session || facts.turns.at(-1)?.counted !== true) return;
      const problem = facts.turns.at(-1)?.problem;
      const parsed = problem === undefined ? parseBlock(SessionReport, facts.turns.at(-1)?.text) : { problem };
      const report: EventOf<"report.parsed"> = { type: "report.parsed" };
      if (parsed.value !== undefined) report.report = parsed.value;
      if (parsed.problem !== undefined) report.problem = parsed.problem;
      d.events.push(report);
      return;
    }
    case "session.ended":
      // A ticket run outlives its sessions: only run.stop, a lost run or the delivery make it final. The result of
      // run.stop follows the session.ended events it causes.
      if (input.stopping !== true) onLostSession(d, run, facts);
      return;
    case "usage.updated": {
      if (run.state !== "running") return;
      const max = overCostLimit(run, facts);
      if (max === undefined) return;
      if (sid !== null && facts.live.has(sid)) d.commands.push({ id: commandId.costStop(run.id, facts.cost_stops + 1, sid), command: { type: "session.interrupt", run_id: run.id, session_id: sid } });
      attention(d, run, facts, costStopReason(max), "cost_limit");
      return;
    }
    default:
      return;
  }
}

// The open stage waits for a session that ended, so nothing would move the run on.
function onLostSession(d: Draft, run: Run, facts: Facts): void {
  const stage = d.open?.stage;
  const failed = facts.failed_start;
  const atWork = run.state === "running" || (run.state === "preparing" && failed !== undefined);
  if (stage === "prepare" && atWork && planAtWork(run, facts) && !facts.stop_requested) {
    const lost = failed ?? facts.lost_sessions.get(facts.plan_session ?? "");
    if (lost !== undefined) proposePlan(d, run, facts, planProblem(`the planning session ended: ${lost.reason ?? "no reason given"}`));
    return;
  }
  const name = stage === "review" ? "review" : stage === "implement" || stage === "fix" ? "implement" : undefined;
  if (name === undefined || !atWork) return;
  if (failed !== undefined) {
    attention(d, run, facts, `the ${name} session could not start: ${failed.reason ?? "no reason given"}`);
    return;
  }
  const lost = facts.lost_sessions.get((name === "review" ? facts.review_session : facts.implement_session) ?? "");
  if (lost === undefined) return;
  if (facts.lost_turns.has((name === "review" ? facts.review_session : facts.implement_session) ?? "")) {
    attention(d, run, facts, `the server lost the end of the turn of the ${name} session, probably because its database was restored from a backup. Look at the change of the run, then request changes to go on`);
    return;
  }
  attention(d, run, facts, `the ${name} session ended${lost.outcome === "error" ? " with an error" : ""}: ${lost.reason ?? "no reason given"}`);
}

const withMergeNote = (run: Run, facts: Facts, reason: string): string => {
  const note = mergeNote(run, facts);
  return note === undefined ? reason : `${reason}; ${note}`;
};

function onResult(d: Draft, run: Run, facts: Facts, input: Extract<RunInput, { kind: "command_result" }>, ctx: PipelineContext): void {
  if (input.command === "run.stop") {
    if (input.ok) finish(d, run, facts, { state: "discarded", reason: withMergeNote(run, facts, STOPPED_BY_USER) });
    else onLostSession(d, run, facts);
    return;
  }
  if (input.command === "change_request.merge") {
    const merge = facts.merge;
    if (input.ok || run.state !== "merging" || merge?.answer !== undefined || merge?.request?.command_id !== input.command_id) return;
    d.change = mergeStopped(run, facts, `the runner did not finish the merge command: ${input.error ?? "no reason given"}`);
    return;
  }
  if (input.command === "run.push_branch") {
    const waiting = pushWaiting(facts);
    if (!input.ok && input.code !== COMMAND_SEEN && waiting !== undefined && waiting.command_id === input.command_id) {
      d.events.push({ type: "branch.pushed", command_id: waiting.command_id, ok: false, repos: [], error: input.error ?? "no reason given" });
    }
    return;
  }
  const pending = pendingCommand(run, facts);
  const id = input.command_id;
  if (id === undefined || pending === null || (id !== pending.id && id !== retryId(pending.id))) return;
  const error = input.error ?? "no reason given";
  if (!input.ok && pending.command?.type === "session.start" && pending.command.plan === true) {
    proposePlan(d, run, facts, planProblem(`the planning session could not start: ${error}`));
    return;
  }
  if (!input.ok && input.code !== COMMAND_SEEN && id === pending.id && pending.command?.type === "session.send") {
    // The runner no longer has the implement session; a new one gets the same instruction.
    const retry = newImplementSession(run, facts, retryId(pending.id), pending.asked ?? pending.command.text, ctx);
    if (retry.command !== null) {
      push(d, retry);
      return;
    }
  }
  if (input.command === "run.start") {
    const setup = facts.setup.find((s) => !s.ok);
    if (setup !== undefined) {
      attention(d, run, facts, `the setup command \`${setup.cmd}\` failed with exit code ${setup.exit_code ?? "none"}`);
      return;
    }
    if (!input.ok && input.code === BASE_NOT_FETCHED) {
      attention(d, run, facts, error, "base_not_fetched");
      return;
    }
    if (!input.ok && input.code === REMOTE_BRANCH_FOUND) {
      attention(d, run, facts, error, "remote_branch_found");
      return;
    }
    if (!input.ok) {
      // The runner answers so when run.start comes again after the runner itself restarted during the prepare stage.
      const restarted = error.includes(RUN_EXISTS_ERROR);
      const reason = restarted ? `the runner restarted while it prepared the run (${error})` : (input.error ?? "the runner rejected run.start");
      finish(d, run, facts, { state: "failed", reason });
      return;
    }
    if (subjectOf(run, facts) === undefined || facts.workspace?.branch === undefined) {
      attention(d, run, facts, "the runner did not report the ticket and the branch of the run");
      return;
    }
    if (run.workspace !== undefined && facts.workspace.repos === undefined) {
      attention(d, run, facts, "the runner did not report the repos of the workspace run");
      return;
    }
    const notPicked = run.workspace === undefined ? null : pickedMismatch(run, facts.workspace.repos ?? []);
    if (notPicked !== null) {
      attention(d, run, facts, notPicked);
      return;
    }
    const wrong = run.task !== undefined || facts.ticket === undefined ? null : wrongTicket(run, facts.ticket);
    if (wrong !== null) {
      finish(d, run, facts, { state: "failed", reason: wrong });
      return;
    }
    if (run.state === "queued") d.change = { state: "preparing" };
    if (planWaiting(run, facts.plan)) {
      askPlan(d, run, facts, 1);
      return;
    }
    endPrepare(d, run, facts, ctx);
    return;
  }
  if (!input.ok) attention(d, run, facts, error === WORKSPACE_DELIVER_UNSUPPORTED ? error : `the runner refused ${input.command}: ${error}`);
}

// A raised limit ends the sessions that started under the old one. A run the limit stopped goes back to work.
function onCostLimit(d: Draft, run: Run, facts: Facts, max: number): void {
  const spent = spentOf(facts);
  const from = run.limits?.max_cost_usd;
  const refusal = costLimitRefusal(run) ?? costLimitValueError(spent, max, from);
  if (refusal !== null) throw new PipelineRefusal(409, refusal);
  if (from === max) return;
  // An ended session cannot be told to stop its turn, and a new one would work on the same clone.
  if (implementTurnOpen(facts)) throw new PipelineRefusal(409, SESSION_STILL_WORKING);
  const stopped = run.state === "needs_attention" && facts.cost_stopped;
  const planning = planWaiting(run, facts.plan) && facts.plan.request !== undefined;
  if (planning && facts.plan_session !== null && (facts.open_turns.get(facts.plan_session) ?? 0) > 0 && facts.live.has(facts.plan_session)) throw new PipelineRefusal(409, SESSION_STILL_WORKING);
  if (stopped && !planning) {
    refuseUnplanned(run, facts);
    hadImplementSession(facts, false);
  }
  const event: EventOf<"cost_limit.changed"> = { type: "cost_limit.changed", to: max, spent };
  if (from !== undefined) event.from = from;
  d.events.push(event);
  const ended = overBudget(facts, max, from);
  for (const sid of ended) endSession(d, run, sid);
  if (!stopped) return;
  const raised: Run = { ...run, limits: { ...run.limits, max_cost_usd: max } };
  d.run = raised;
  // As the stored events will say it: the sessions that started keep the budget of the old limit.
  facts = { ...facts, session_budget: new Map([...facts.session_others.keys()].map((sid) => [sid, facts.session_budget.has(sid) ? facts.session_budget.get(sid) : from])) };
  d.facts = facts;
  const unknown = unreported(max, facts);
  if (max - spent - unknown < MIN_SESSION_USD - 1e-9) {
    const why = unknown > 0 ? `, and ${unknownCost(facts)} may have spent up to ${usdText(unknown)}` : "";
    throw new PipelineRefusal(409, `Set ${enough(max, facts)} or more: a session needs ${usdText(MIN_SESSION_USD)} to go on${why}.`);
  }
  // Back to planning, never to code: no person has approved a plan yet.
  if (planning) {
    startStage(d, "prepare", undefined, true);
    if (facts.plan.proposal !== undefined) d.change = { state: "needs_input", reason: facts.plan.proposal.plan === undefined ? NO_PLAN_REASON : PLAN_WAITS_REASON };
    else {
      d.change = { state: "running" };
      askPlan(d, raised, facts, facts.plan.request?.number ?? 1);
    }
    return;
  }
  const round = facts.implement_rounds + 1;
  const id = commandId.implement(run.id, round);
  const session = facts.implement_session;
  const usable = session !== null && facts.live.has(session) && !facts.old_budget.has(session) && !ended.includes(session) && !mayOverspend(raised, facts, session);
  endStage(d, "skipped");
  startStage(d, "implement", round, true);
  const text = costLimitRaisedText(run);
  push(d, usable ? implementSend(run, facts, id, session, text) : newImplementSession(raised, facts, id, text, d.ctx));
  d.change = { state: "running" };
}

function onMessage(d: Draft, run: Run, facts: Facts, text: string): void {
  if (run.state === "running") throw new PipelineRefusal(409, "The run is working. Interrupt it first, or wait until it needs you.");
  if (run.state === "needs_input") throw new PipelineRefusal(409, "A plan waits for a decision: approve it, ask for a new one, or stop the run.");
  if (run.state === "to_evaluate" || run.state === "needs_attention") {
    refuseUnplanned(run, facts);
    hadImplementSession(facts);
    refuseNewWork(run, facts);
    resumeImplement(d, run, withSaid(facts, text), askText(run, text, followUpPrompt), text);
    return;
  }
  throw new PipelineRefusal(409, run.state === "queued" || run.state === "preparing" ? "run has no session yet" : `run is ${run.state}`);
}

const NEWER_REPORT = "The run has a newer report than the one you looked at. Reload the evaluation.";

function onAnswers(d: Draft, run: Run, facts: Facts, request: AnswerDecisionsRequest): void {
  if (run.state !== "to_evaluate" && run.state !== "needs_attention") {
    throw new PipelineRefusal(409, `run is ${run.state}; its open decisions can be answered in to_evaluate or needs_attention`);
  }
  if (facts.report === undefined || request.report !== facts.report_count) throw new PipelineRefusal(409, NEWER_REPORT);
  const taken = new Set(facts.answers.filter((a) => a.report === request.report).map((a) => a.entry));
  const events = request.answers.map((given): EventOf<"decision.answered"> => {
    if (facts.report?.open_decisions[given.entry] !== given.decision) throw new PipelineRefusal(409, NEWER_REPORT);
    if (taken.has(given.entry)) throw new PipelineRefusal(409, "This decision has an answer already.");
    taken.add(given.entry);
    const event: EventOf<"decision.answered"> = { type: "decision.answered", report: request.report, entry: given.entry, decision: given.decision, answer: given.answer };
    if (given.answer !== "change") return event;
    const text = given.text?.trim() ?? "";
    if (text === "") throw new PipelineRefusal(400, "a change needs a text");
    return { ...event, text };
  });
  const changes = events.filter((e) => e.answer === "change");
  if (changes.length === 0) {
    d.events.push(...events);
    return;
  }
  refuseUnplanned(run, facts);
  hadImplementSession(facts);
  refuseNewWork(run, facts);
  d.events.push(...events);
  const lines = events.map((e) => ({ ...e, at: "", line: answerLine(e, equalEntries(facts, e)) }));
  const answered: Facts = { ...withSaid(facts, ...lines.map((e) => e.line)), answers: [...facts.answers, ...lines] };
  resumeImplement(d, run, answered, askText(run, lines.filter((e) => e.answer === "change").map((e) => e.line).join("\n\n"), requestChangesPrompt));
}

function onEvaluate(d: Draft, run: Run, facts: Facts, request: EvaluateRequest, workspaceDelivery: boolean): void {
  const text = request.text?.trim() ?? "";
  if (request.decision === "request_changes" && text === "") throw new PipelineRefusal(400, "request_changes needs a text");
  if (run.state !== "to_evaluate" && run.state !== "needs_attention") {
    throw new PipelineRefusal(409, `run is ${run.state}; it can be evaluated in to_evaluate or needs_attention`);
  }
  const record: EventOf<"evaluation.recorded"> = { type: "evaluation.recorded", decision: request.decision, override: false };
  if (text !== "") record.text = text;

  if (request.decision === "discard") {
    d.events.push(record);
    d.stop = true;
    return;
  }
  if (request.decision === "use_local_copy") {
    if (run.state !== "needs_attention" || !facts.base_stopped || facts.local_copy) throw new PipelineRefusal(409, LOCAL_COPY_REFUSAL);
    d.events.push(record);
    // The run waits on its machine as before its first run.start, so a refusal at capacity sends it back to the queue.
    startStage(d, "prepare");
    push(d, startCommand(run, { ...facts, local_copy: true, start_decisions: facts.start_decisions + 1 }));
    d.change = { state: "queued" };
    return;
  }
  if (request.decision === "use_remote_branch" || request.decision === "use_other_branch") {
    if (run.state !== "needs_attention" || !facts.remote_stopped) throw new PipelineRefusal(409, REMOTE_BRANCH_REFUSAL);
    let choice: NonNullable<Facts["branch_choice"]>;
    if (request.decision === "use_other_branch") {
      if (request.branch === undefined) throw new PipelineRefusal(400, "use_other_branch needs a branch");
      choice = { from_remote: false, branch: request.branch };
      record.branch = request.branch;
    } else choice = { ...facts.branch_choice, from_remote: true };
    d.events.push(record);
    startStage(d, "prepare");
    push(d, startCommand(run, { ...facts, branch_choice: choice, start_decisions: facts.start_decisions + 1 }));
    d.change = { state: "queued" };
    return;
  }
  refuseUnplanned(run, facts);
  if (request.decision === "request_changes") {
    hadImplementSession(facts);
    refuseNewWork(run, facts);
    d.events.push(record);
    resumeImplement(d, run, withSaid(facts, text), askText(run, text, requestChangesPrompt));
    return;
  }
  if (isVerifyOnly(run)) throw new PipelineRefusal(409, VERIFY_APPROVE_REFUSAL);
  if (run.workspace !== undefined) {
    approveWorkspace(d, run, facts, request, record, workspaceDelivery);
    return;
  }
  if (request.tree === undefined || request.tree === "") throw new PipelineRefusal(400, "approve needs the tree of the evidence you looked at");
  if (implementTurnOpen(facts)) throw new PipelineRefusal(409, "The session is still working.");
  if (uncheckedMerge(facts)) throw new PipelineRefusal(409, UNCHECKED_APPROVE_REFUSAL);
  if (facts.capture?.tree === undefined) throw new PipelineRefusal(409, "There is no captured change to deliver. Let the gates run once.");
  if (facts.capture.files.length === 0) throw new PipelineRefusal(409, EMPTY_CHANGE_REFUSAL);
  if (request.tree !== facts.capture.tree) throw new PipelineRefusal(409, "The run has a newer change than the one you looked at. Reload the evaluation.");
  const passed = gatesPassed(facts) === true;
  if (!passed && !request.override) throw new PipelineRefusal(409, notPassedRefusal(facts));
  record.override = !passed;
  confirmDisputes(facts, request, record);
  record.tree = request.tree;
  const attempt = nextDelivery(facts);
  const deliver = deliverCommand(run, facts, attempt, record);
  if (deliver.command === null) throw new PipelineRefusal(409, "the run has no ticket yet, so there is nothing to deliver");
  d.events.push(record);
  endStage(d, "passed");
  startDeliver(d, false, deliver);
  push(d, deliver);
  d.change = { state: "delivering" };
}

// The run stays as it is: only the branch goes out.
function onPushBranch(d: Draft, run: Run, facts: Facts, request: PushBranchRequest): void {
  refuseUnplanned(run, facts);
  const checked = checkPush(run, facts, request);
  if ("refusal" in checked) throw new PipelineRefusal(checked.status, checked.refusal);
  const title = commitText(run, facts);
  if (title === undefined) throw new PipelineRefusal(409, "the run has no ticket yet, so there is nothing to push");
  const event: EventOf<"branch.push_requested"> = { type: "branch.push_requested", command_id: nextPushId(run, facts), round: checked.round, trees: checked.trees };
  d.events.push(event);
  push(d, pushCommand(run, title, event));
}

export const UNREAD_REVIEW_REFUSAL = "The server has not read the report of an earlier review of this run yet. It does that when the machine of the run connects. Then reload the evaluation.";

// The approved tree does not show that an earlier review had a blocker, so the request names those entries.
function confirmDisputes(facts: Facts, request: EvaluateRequest, record: EventOf<"evaluation.recorded">): void {
  if (unusedReviews(facts, false).length > 0) throw new PipelineRefusal(409, UNREAD_REVIEW_REFUSAL);
  const refusal = disputeRefusal(facts.blockers_sent_to_fix, request.confirmed_disputes);
  if (refusal !== null) throw new PipelineRefusal(409, refusal);
  if (facts.blockers_sent_to_fix.length > 0) record.confirmed_disputes = facts.blockers_sent_to_fix.map((sent) => sent.fix);
}

const REMOTE_BRANCH_REFUSAL = "Only a ticket run stopped because its branch is already on origin can continue that branch or take another name.";
const LOCAL_COPY_REFUSAL = "Only a ticket run stopped because its default branch could not be fetched can continue from the local copy.";

// The server checks the capability "workspace" of the machine's live connection right before it sends workspace.deliver.
export const WORKSPACE_DELIVER_UNSUPPORTED = "the runner of this machine cannot deliver a workspace run";

// Workspace runs: the approval names the tree of every repo of the last capture, and nothing else.
function approveWorkspace(d: Draft, run: Run, facts: Facts, request: EvaluateRequest, record: EventOf<"evaluation.recorded">, canDeliver: boolean): void {
  if (request.trees === undefined) throw new PipelineRefusal(400, "approve of a workspace run needs the trees of the evidence you looked at");
  if (implementTurnOpen(facts)) throw new PipelineRefusal(409, "The session is still working.");
  const last = facts.last_capture?.repos;
  if (last === undefined) throw new PipelineRefusal(409, "There is no captured change to deliver. Let the gates run once.");
  const uncaptured = last.filter((entry) => entry.capture_error !== undefined).map((entry) => entry.repo);
  if (uncaptured.length > 0) {
    throw new PipelineRefusal(409, `The last gate round could not capture the change of ${uncaptured.map((r) => `repo ${r}`).join(" and ")}, so the run cannot be approved, also not with override. Request changes or discard.`);
  }
  const trees = lastCaptureTrees(facts);
  if (trees.length === 0) throw new PipelineRefusal(409, "No repo is changed in the last gate round, so there is nothing to deliver.");
  if (!sameRepoTrees(request.trees, trees)) throw new PipelineRefusal(409, "The run has a newer change than the one you looked at. Reload the evaluation.");
  const passed = gatesPassed(facts) === true;
  if (!passed && !request.override) throw new PipelineRefusal(409, notPassedRefusal(facts));
  record.override = !passed;
  confirmDisputes(facts, request, record);
  record.trees = trees;
  const deliver = workspaceDeliverCommand(run, facts, nextDelivery(facts), record);
  if (deliver.command === null) throw new PipelineRefusal(409, "the run has no ticket yet, so there is nothing to deliver");
  d.events.push(record);
  endStage(d, "passed");
  startDeliver(d, false, deliver);
  if (!canDeliver) {
    attention(d, run, facts, WORKSPACE_DELIVER_UNSUPPORTED);
    return;
  }
  push(d, deliver);
  d.change = { state: "delivering" };
}

// Workspace runs: why the delivery is not done, with the repos that are delivered and the ones that failed.
function workspaceDeliveryReason(facts: Facts, whole: EventOf<"delivery.finished">): string {
  const error = whole.error ?? "no error given";
  const approve = facts.automatic_trees === undefined ? "Approve again" : "Approve";
  if (whole.failed_at === "commit_msg") return `delivery failed at the step commit_msg, so no repo was committed: ${error}`;
  if (whole.failed_at === "links") return `every repo has its change request, but the links between them could not be written: ${error}`;
  if (whole.failed_at === "ready") return `${error}${/[.!?]$/.test(error) ? "" : "."} ${approve} to mark them ready, or mark them ready by hand.`;
  const left = branchesWithoutChangeRequest(facts);
  const branches =
    left.length === 0 ? "" : ` The branch ${whole.branch} was pushed to ${left.map((r) => `repo ${r}`).join(", ")}, which is no longer part of the change and has no change request; nothing deletes it.`;
  const results = deliveredTrees(facts).flatMap(({ repo }) => {
    const result = facts.stage_repo_deliveries.get(repo);
    return result === undefined ? [] : [{ repo, result }];
  });
  const failed = results.filter(({ result }) => !result.ok).map(({ repo, result }) => `repo ${repo} at the step ${result.failed_step ?? "unknown"}: ${result.error ?? "no error given"}`);
  const delivered = results.filter(({ result }) => result.ok).map(({ repo, result }) => `repo ${repo}${result.draft === true ? " (as a draft)" : ""}`);
  if (whole.failed_at === "before_push") {
    const earlier = delivered.length === 0 ? "" : ` Delivered earlier: ${delivered.join(", ")}.`;
    return `${error}${/[.!?]$/.test(error) ? "" : "."} No repo is pushed while one of them cannot be.${earlier} Fix that repo, then ${approve.toLowerCase()}.${branches}`;
  }
  if (failed.length === 0) return `delivery failed${whole.failed_at === undefined ? "" : ` (${whole.failed_at})`}: ${error}${/[.!?]$/.test(error) ? "" : "."}${branches}`;
  const done = delivered.length === 0 ? "No repo is delivered." : `Delivered: ${delivered.join(", ")}.`;
  return `the delivery failed for ${failed.join("; ")}. ${done} ${approve} to deliver what is missing.${branches}`;
}

/**
 * Pure. Reacts to one input of a ticket run. `facts` already contain the input event when it is a runner event.
 * Throws PipelineRefusal for a human action that is not allowed now.
 */
export function stepPipeline(run: Run, facts: Facts, input: PipelineInput, ctx: PipelineContext = {}): PipelineStep {
  const d = draft(run, facts, ctx);
  if (input.kind === "session_lost" || input.kind === "stopped_in_queue" || input.kind === "abandoned") {
    d.change = reduceRun(run, input, run.updated_at).change;
    if (d.change?.reason !== undefined) d.change = { ...d.change, reason: withMergeNote(run, facts, d.change.reason) };
    return done(d);
  }
  if (isTerminal(run.state)) {
    if (input.kind === "message" || input.kind === "evaluate" || input.kind === "answers" || input.kind === "cost_limit" || input.kind === "plan") throw new PipelineRefusal(409, `run is ${run.state}`);
    return done(d);
  }
  switch (input.kind) {
    case "event":
      if (input.envelope.origin === "runner") onEvent(d, run, facts, input);
      break;
    case "command_result":
      onResult(d, run, facts, input, ctx);
      break;
    case "message":
      onMessage(d, run, facts, input.text);
      break;
    case "evaluate":
      onEvaluate(d, run, facts, input.request, input.workspace_delivery !== false);
      break;
    case "push_branch":
      onPushBranch(d, run, facts, input.request);
      break;
    case "answers":
      onAnswers(d, run, facts, input.request);
      break;
    case "plan":
      onPlan(d, run, facts, input.request);
      break;
    case "cost_limit":
      onCostLimit(d, run, facts, input.max_cost_usd);
      break;
    case "stop":
      d.events.push({ type: "run.stop_requested" });
      if (run.state !== "merging") break;
      // Now, not when the runner answers run.stop: an answer that never comes must not lead to a merge.
      d.change = mergeStopped(run, facts, "a person stopped the run");
      break;
    case "delivery_lost":
      attention(d, run, facts, `the machine is connected, but it does not work on the delivery any more and sent no result. ${mayBeDelivered(run)}`, facts.stage?.automatic === true ? "merge_refused" : undefined);
      break;
    case "resume":
      repairDelivery(d, run, facts);
      // A turn that is stored as done moves the run on without its session.
      if (d.change === null && isEmptyStep(advanceStage(run, facts, ctx))) onLostSession(d, run, facts);
      break;
  }
  return done(d);
}

/** Pure. The step of the server for this run fails each time: a person's turn, with the reason. */
export function failStep(run: Run, facts: Facts, reason: string): PipelineStep {
  const d = draft(run, facts, {});
  // No step follows this one.
  d.events.push(...unusedReviews(facts, false).map(unusedReview));
  attention(d, run, facts, withMergeNote(run, facts, run.state === "delivering" ? `${reason}. ${mayBeDelivered(run)}` : reason));
  return done(d);
}

const mayBeDelivered = (run: Run): string => (run.task !== undefined ? "Nothing is pushed for a typed task, so you can approve again" : `The branch may already be pushed and a ${changeRequestWords(run.forge).long} may be open`);

// A server that stored the events of a step without the state of the run left a delivery the run does not follow.
function repairDelivery(d: Draft, run: Run, facts: Facts): void {
  const stage = facts.stage;
  if (stage?.stage !== "deliver") return;
  if (stage.open) {
    // checkAutomaticDelivery does this for an automatic one, after its checks.
    if (!stage.automatic && run.state !== "delivering") d.change = { state: "delivering" };
    return;
  }
  if (run.state !== "delivering") return;
  if (facts.stage_delivery !== undefined) settleDelivery(d, run, facts, facts.stage_delivery);
  else attention(d, run, facts, facts.last_ended?.reason ?? "the delivery ended without a result");
}

function settleStop(d: Draft, run: Run, facts: Facts, stop: StoppedDelivery): void {
  const change = stopChange(run, facts, crOf(run, facts), stop, stoppedByOwnMerge(facts));
  if (change.state === "delivered") finish(d, run, facts, change);
  else attention(d, run, facts, change.reason, change.cause);
}

function settleDelivery(d: Draft, run: Run, facts: Facts, delivery: EventOf<"delivery.finished">): void {
  if (delivery.stopped !== undefined && facts.stage_earlier !== undefined && facts.delivery_stop !== undefined) settleStop(d, run, facts, facts.delivery_stop);
  else if (delivery.stopped !== undefined && facts.stage?.automatic === true) attention(d, run, facts, firstStopReason(run, facts, delivery.error), "merge_refused");
  else if (delivery.ok && facts.stage?.automatic === true && deliveredElsewhere(facts)) {
    const { long } = changeRequestWords(run.forge);
    if (run.workspace !== undefined) attention(d, run, facts, `not merged automatically: the runner did not deliver every repo to the ${long} of the earlier delivery. BRT merges none`, "merge_refused");
    else attention(d, run, facts, `not merged automatically: the runner delivered to ${crOf(run, facts)}, and not to the ${long} of the earlier delivery, ${webUrl(facts.stage_earlier?.pr_url) ?? "which has no known link"}. BRT merges neither`, "merge_refused");
  } else if (delivery.ok && facts.stage?.automatic === true) {
    endStage(d, "passed");
    d.change = { state: "merging" };
  } else if (run.task !== undefined) {
    if (delivery.ok && delivery.kept !== undefined) finish(d, run, facts, { state: "delivered" });
    else attention(d, run, facts, `the change was not kept: ${delivery.error ?? (delivery.ok ? "the runner reported no file" : "no error given")}`);
  } else if (delivery.ok) {
    const reason = deliveredReason(run, facts);
    finish(d, run, facts, { state: "delivered", ...(reason === undefined ? {} : { reason }) });
  }
  else if (delivery.last_attempt !== undefined) attention(d, run, facts, `not delivered: ${delivery.error ?? "the runner refused the delivery command"}`);
  else if (run.workspace !== undefined) attention(d, run, facts, workspaceDeliveryReason(facts, delivery), [...facts.stage_repo_deliveries.values()].some((repo) => repo.stopped !== undefined) ? "merge_refused" : undefined);
  else attention(d, run, facts, `delivery failed at the step ${delivery.failed_step ?? "unknown"}: ${delivery.error ?? "no error given"}`);
}

// The runner found the base branch at another commit than the base of the delivered change.
function onBaseMoved(d: Draft, run: Run, facts: Facts, ctx: PipelineContext, movedTo: string | undefined): void {
  const step = baseMergeStep(run, facts, deliveryInputs(run, ctx), movedTo);
  if (step.kind === "leave") d.change = step.change;
  if (step.kind !== "send") return;
  d.events.push(step.request);
  push(d, mergeBaseCommand(run, step.request));
  d.change = { state: "running", reason: "the base branch moved: BRT merges the new base into the run branch and runs every check again. Nothing is merged into the base branch" };
}

function onBaseMergeAnswer(d: Draft, run: Run, facts: Facts, ctx: PipelineContext): void {
  const read = readBaseMerge(run, facts, deliveryInputs(run, ctx));
  if (read === undefined || facts.base_merge === undefined) return;
  if (read.kind === "again") onBaseMoved(d, run, facts, ctx, read.movedTo);
  else if (read.kind === "stopped") settleStop(d, run, facts, read.stop);
  else if (read.kind === "person") attention(d, run, facts, read.reason, "merge_refused");
  else startNewBaseline(d, run, facts);
}

function onMergeAnswer(d: Draft, run: Run, facts: Facts, ctx: PipelineContext): void {
  const outcome = facts.merge === undefined ? undefined : outcomeOf(facts.merge);
  if (outcome?.state === "refused" && outcome.code === "base_moved" && run.workspace === undefined) {
    onBaseMoved(d, run, facts, ctx, facts.merge?.answer?.repos[0]?.base_sha_now);
    return;
  }
  const change = outcome === undefined ? null : mergeChange(run, facts, outcome);
  if (change === null) return;
  if (change.state === "delivered") finish(d, run, facts, change);
  else d.change = change;
}

// An automatic delivery after its decision, or the person's turn. The state stays `running` until here, so a run that
// delivers itself never says that it waits for a person, and one that waits never starts to deliver later.
function actOnDecision(d: Draft, run: Run, facts: Facts, ctx: PipelineContext): void {
  if (facts.decision === undefined || facts.decision.shadow || !isAutomaticDecision(facts.decision)) {
    const locked = lockedWords(facts);
    d.change = { state: "to_evaluate", ...(locked === undefined ? {} : { reason: `not delivered automatically: ${locked}` }) };
    return;
  }
  const inputs = deliveryInputs(run, ctx);
  const hold = automaticHold(run, facts, inputs) ?? earlierHold(run, facts);
  const deliver = hold === null ? automaticDeliverCommand(run, facts, nextDelivery(facts)) : undefined;
  if (deliver?.command == null) {
    d.change = { state: "to_evaluate", reason: `not delivered automatically: ${hold ?? "the delivery command could not be built"}` };
    return;
  }
  endStage(d, "passed");
  startDeliver(d, true, deliver);
  push(d, deliver);
  d.change = { state: "delivering" };
}

/**
 * Before the command of an open automatic delivery is sent again after a restart or a reconnect: the step that hands
 * the run to a person when the server may not go on, or that moves a run to `delivering` that is not there yet. null:
 * go on. The same for the command of a base merge that has no answer yet.
 */
export function checkAutomaticDelivery(run: Run, facts: Facts, ctx: PipelineContext): PipelineStep | null {
  if (facts.stage?.open !== true && openBaseMerge(run, facts) !== undefined) {
    // It works in the run workspace only, and the next decision counts the lost events.
    const stop = automaticHold(run, facts, deliveryInputs(run, ctx), false, true);
    if (stop === null) return null;
    const leave = draft(run, facts, ctx);
    attention(leave, run, facts, baseMergeStopped(stop), "merge_refused");
    return done(leave);
  }
  if (facts.stage?.automatic !== true || !facts.stage.open) return null;
  const inputs = deliveryInputs(run, ctx);
  const hold = automaticHold(run, facts, inputs, false, inputs?.result_only === true) ?? earlierHold(run, facts);
  const d = draft(run, facts, ctx);
  if (hold === null) {
    if (run.state === "delivering") return null;
    d.change = { state: "delivering" };
    return done(d);
  }
  attention(d, run, facts, `the automatic delivery is stopped: ${hold}. ${mayBeDelivered(run)}`, "merge_refused");
  return done(d);
}

/**
 * Pure. What the server does now for a run in `merging`: nothing, one merge command (its event is stored first), or
 * the person's turn. Also the person's turn for a run that waited too long for the answer to a base merge.
 */
export function stepMerge(run: Run, facts: Facts, ctx: PipelineContext, clock: MergeClock, repeat: boolean, ahead?: Ahead): PipelineStep {
  const d = draft(run, facts, ctx);
  const over = baseMergeWaitOver(run, facts, deliveryInputs(run, ctx), clock.now_ms);
  if (over !== null) attention(d, run, facts, over, "merge_refused");
  if (run.state !== "merging") return done(d);
  const step = mergeStep(run, facts, deliveryInputs(run, ctx), clock, repeat, ahead);
  if (step.kind === "leave") d.change = step.change;
  if (step.kind === "queue" && facts.merge?.queued?.behind !== step.behind) d.events.push({ type: "merge.queued", kind: "delivery", behind: step.behind });
  if (step.kind === "send") {
    if (!step.repeated) d.events.push(step.request);
    d.commands.push({ id: step.request.command_id, command: { type: "change_request.merge", run_id: run.id, command_id: step.request.command_id, kind: step.request.kind, repos: step.request.repos, ...(step.result_only ? { result_only: true as const } : {}) } });
  }
  return done(d);
}

/**
 * Pure. Moves the open stage on when the stored facts show it is complete. The orchestrator calls it after every
 * step until it returns nothing, so an event stored before a restart is acted on after it.
 */
export function advancePipeline(run: Run, facts: Facts, ctx: PipelineContext = {}): PipelineStep {
  // First: the decision about the delivery and a merge step must know what an earlier review found.
  const unused = isTerminal(run.state) ? [] : unusedReviews(facts, run.state === "running");
  if (unused.length === 0) return advanceStage(run, facts, ctx);
  return { events: unused.map(unusedReview), commands: [], change: null, stop: false };
}

function advanceStage(run: Run, facts: Facts, ctx: PipelineContext): PipelineStep {
  const d = draft(run, facts, ctx);
  if (run.state === "merging") {
    onMergeAnswer(d, run, facts, ctx);
    return done(d);
  }
  const preset = runPreset(run);
  const open = d.open;
  if (open === undefined && run.state === "running") onBaseMergeAnswer(d, run, facts, ctx);
  if (open === undefined || isTerminal(run.state)) return done(d);
  switch (open.stage) {
    case "prepare": {
      if (run.state !== "running" || !planAtWork(run, facts) || facts.stop_requested) break;
      const turn = facts.turns.find((t) => t.session_id === facts.plan_session && t.counted);
      if (turn !== undefined) onPlanTurn(d, run, facts, turn);
      break;
    }
    case "baseline": {
      if (run.state === "running" && mergedBase(facts) !== undefined) {
        if (facts.rounds.get(0)?.finished === undefined) break;
        const problem = baselineProblem(facts);
        if (problem !== undefined) {
          attention(d, run, facts, problem);
          break;
        }
        endStage(d, "passed");
        startGates(d, run, facts, facts.gate_round + 1);
        break;
      }
      if (run.state !== "queued" && run.state !== "preparing") break;
      if (facts.rounds.get(0)?.finished === undefined) break;
      endStage(d, "passed");
      startStage(d, "implement", facts.implement_rounds + 1);
      push(d, implementStart(run, facts, ctx));
      break;
    }
    case "implement":
    case "fix": {
      if (run.state !== "running" || !stageTurnsDone(facts) || implementTurnOpen(facts)) break;
      const turn = facts.stage_turn;
      if (turn === undefined) break;
      if (turn.outcome === "success" && isVerifyOnly(run)) {
        endStage(d, "passed");
        startStage(d, "evaluate");
        d.change = { state: "to_evaluate", reason: VERIFY_DONE_REASON };
      } else if (turn.outcome === "success") {
        endStage(d, "passed");
        if (baselineMissing(facts)) startNewBaseline(d, run, facts);
        else startGates(d, run, facts, facts.gate_round + 1);
      } else if (turn.outcome === "budget_exceeded" && run.limits?.max_cost_usd !== undefined) {
        attention(d, run, facts, turn.refused ?? costStopReason(run.limits.max_cost_usd), "cost_limit");
      } else {
        const reason = turn.outcome === "interrupted" ? "interrupted by the user" : (turn.problem ?? `the turn of the implement session ended with outcome ${turn.outcome}`);
        attention(d, run, facts, reason);
      }
      break;
    }
    case "gates": {
      if (run.state !== "running" || implementTurnOpen(facts)) break;
      const n = open.round ?? facts.gate_round;
      const round = facts.rounds.get(n);
      if (round?.finished === undefined) break;
      if (implementWorkedInStage(facts)) {
        endStage(d, "skipped", "the implement session worked while the gates ran");
        startGates(d, run, facts, n + 1);
        break;
      }
      const baseline = facts.rounds.get(0)?.results ?? [];
      const setup = facts.setup.filter((s) => s.round === n);
      const workspace = run.workspace !== undefined;
      const judged = workspace ? judgeWorkspaceRound(round, baseline, setup, facts.constraints) : judgeRound(round.results, baseline, round.diff, facts.constraints);
      const verdict: EventOf<"gates.verdict"> = { type: "gates.verdict", round: n, passed: judged.passed, verdicts: judged.verdicts };
      if (workspace) verdict.trees = (round.finished.repos ?? []).flatMap((entry) => (entry.tree === undefined ? [] : [{ repo: entry.repo, tree: entry.tree }]));
      else if (round.diff?.tree !== undefined) verdict.tree = round.diff.tree;
      d.events.push(verdict);
      const failed = judged.verdicts.filter((v) => v.required && v.verdict === "failed").map(gateKey);
      const mergedProblem = mergedRoundProblem(facts, round, failed);
      if (mergedProblem !== undefined) {
        attention(d, run, facts, mergedProblem);
        break;
      }
      // Asked of the person after the review: a session that is told to make a change smaller leaves work out.
      const large = onlyTooLarge(judged) ? sizeQuestion(facts, judged.verdicts) : undefined;
      if (judged.passed || large !== undefined) {
        endStage(d, large === undefined ? "passed" : "failed", large);
        if (!preset.review && large !== undefined) {
          attention(d, run, facts, largeReason(large, judged.verdicts, round, noReviewReason(preset)));
          break;
        }
        if (!preset.review) {
          // Without decide_delivery: a change that no reviewer read waits for a person.
          startStage(d, "evaluate");
          d.change = { state: "to_evaluate", reason: noReviewReason(preset) };
          break;
        }
        const review = facts.review_starts + 1;
        startStage(d, "review", review);
        push(d, reviewStart(run, facts, review, ctx));
        break;
      }
      if (workspace) {
        const stop = workspaceRoundStop(n, round, setup);
        if (stop !== undefined) {
          attention(d, run, facts, stop);
          break;
        }
      } else if (round.diff === undefined) {
        const why = round.finished.capture_error;
        attention(d, run, facts, why === undefined ? `the runner could not capture the change of gate round ${n}, so the round could not be checked` : `gate round ${n} could not be checked: ${why}`);
        break;
      }
      if (nothingToChange(judged.verdicts, facts)) {
        endStage(d, "failed", NOTHING_TO_CHANGE_REASON);
        startStage(d, "evaluate");
        d.change = { state: "to_evaluate", reason: NOTHING_TO_CHANGE_REASON };
        break;
      }
      if (fixChangedNothing(facts, n)) {
        const before = facts.verdict?.round === n - 1 && (facts.verdict.passed || onlyTooLarge(facts.verdict));
        const why = before ? `the last fix round changed nothing, and gates that did not fail in round ${n - 1} fail now on the same change` : "the gates still fail, and the last fix round changed nothing";
        attention(d, run, facts, `${why}: ${failed.join(", ")}${uncomparedText(judged.verdicts, baseline)}`);
        break;
      }
      if (facts.fix_rounds >= preset.fix_rounds) {
        attention(d, run, facts, `the gates still fail after ${preset.fix_rounds} fix round${preset.fix_rounds === 1 ? "" : "s"}: ${failed.join(", ")}${uncomparedText(judged.verdicts, baseline)}`);
        break;
      }
      endStage(d, "failed", `failed: ${failed.join(", ")}`);
      startStage(d, "fix", facts.fix_rounds + 1);
      push(d, fixCommand(run, facts, n, judged.verdicts, ctx));
      break;
    }
    case "review": {
      if (run.state !== "running" || implementTurnOpen(facts)) break;
      const sid = facts.review_session;
      const turn = sid === null ? undefined : facts.turns.find((t) => t.session_id === sid && t.counted);
      if (turn === undefined) break;
      if (implementWorkedInStage(facts)) {
        d.events.push(...unusedReviews(facts, false).map(unusedReview));
        endReviewSession(d, run, facts);
        endStage(d, "skipped", "the implement session worked during the review");
        startGates(d, run, facts, facts.gate_round + 1);
        break;
      }
      const parsed: { value?: ReviewReport; problem?: string } =
        turn.outcome === "success" ? parseBlock(ReviewReport, turn.text) : { problem: turn.problem ?? `the review turn ended with outcome ${turn.outcome}` };
      const blockers = blockersOf(parsed.value);
      // The person is told only that there is no valid report, not what the review had found.
      const said = facts.review_reports.get(turn.session_id);
      if (parsed.problem !== undefined && said !== undefined && mayHoldBlocker(said)) d.events.push(unusedReview(said));
      const event: EventOf<"review.parsed"> = { type: "review.parsed", blockers };
      if (parsed.value !== undefined) event.review = parsed.value;
      if (parsed.problem !== undefined) event.problem = parsed.problem;
      d.events.push(event);
      endReviewSession(d, run, facts);
      const mergedReview = mergedReviewProblem(facts, blockers.length);
      const large = sizeQuestion(facts);
      const alsoLarge = large === undefined ? "" : `. Also a ${large}`;
      if (parsed.problem !== undefined) {
        attention(d, run, facts, `${turn.problem ?? `the review gave no valid report: ${parsed.problem}`}${alsoLarge}`);
      } else if (blockers.length === 0 && large !== undefined) {
        endStage(d, "passed");
        d.change = { state: "needs_attention", reason: largeReason(large, facts.verdict?.verdicts ?? [], facts.rounds.get(facts.gate_round), "The review found no blocker") };
      } else if (blockers.length === 0) {
        endStage(d, "passed");
        // A typed task is never delivered, so there is nothing to decide about a delivery and the run waits at once,
        // also on a server that acts on decisions.
        const decides = run.task === undefined;
        startStage(d, "evaluate", undefined, false, decides);
        if (!decides || !acts(deliveryInputs(run, ctx))) d.change = { state: "to_evaluate" };
      } else if (mergedReview !== undefined) {
        attention(d, run, facts, mergedReview);
      } else if (facts.review_fixes < preset.review_rounds) {
        endStage(d, "failed", `the reviewer found ${blockers.length} blocker(s)`);
        startStage(d, "fix");
        push(d, reviewFixCommand(run, facts, blockers, facts.review_starts, ctx));
      } else {
        attention(d, run, facts, `the reviewer still found ${blockers.length} blocker(s) after ${preset.review_rounds} round(s) of fixes${alsoLarge}`);
      }
      break;
    }
    case "evaluate": {
      if (!facts.decision_due) break;
      // to_evaluate: only the event. The run waits for a person whatever the result.
      if ((run.state === "to_evaluate" || run.state === "running") && !facts.decided_in_stage) d.events.push(deliveryDecided(run, facts, ctx));
      else if (run.state === "running") actOnDecision(d, run, facts, ctx);
      break;
    }
    case "deliver": {
      if (run.state !== "delivering") break;
      if (facts.stage_delivery !== undefined) settleDelivery(d, run, facts, facts.stage_delivery);
      break;
    }
    default:
      break;
  }
  return done(d);
}

export const isEmptyStep = (step: PipelineStep): boolean =>
  step.events.length === 0 && step.commands.length === 0 && step.change === null && !step.stop;

type ProjectedKey = "limits" | "cost_limit_reached" | "base_not_fetched" | "remote_branch_found" | "allow_unfetched_base" | "nothing_to_change" | "usage" | "stage" | "ticket_title" | "change_type" | "branch" | "fix_rounds" | "gates_passed" | "gates_checked" | "only_too_large" | "attention_reason" | "forge" | "pr_url" | "change_requests" | "denied_count" | "workspace_repos" | "automatic_delivery" | "delivered_by" | "merge" | "earlier_merge" | "base_merge" | "delivery_stopped" | "late_delivery" | "credential_found";

// Workspace runs: every change request of the run, in the order of the clones. A repo that is not in the trees delivered
// last is marked no_longer_changed. The state that a pr.status answer stored on an entry stays.
function changeRequests(run: Run, facts: Facts): RunChangeRequest[] | undefined {
  const delivered = new Set(deliveredTrees(facts).map((t) => t.repo));
  const again = facts.stage?.stage === "deliver" && facts.stage.open && forgeWordEnded(run, facts);
  const list = (facts.workspace?.repos ?? []).flatMap((repo): RunChangeRequest[] => {
    const url = webUrl(facts.change_requests.get(repo.repo));
    if (url === undefined) return [];
    const known = run.change_requests?.find((cr) => cr.repo === repo.repo && cr.url === url);
    const entry: RunChangeRequest = { ...known, repo: repo.repo, project: repo.project, url };
    delete entry.no_longer_changed;
    // Merged stays merged.
    if (again && delivered.has(repo.repo) && entry.state !== "merged") {
      delete entry.state;
      delete entry.checks;
      delete entry.checks_unknown;
      delete entry.checked_at;
      delete entry.not_found_since;
      delete entry.on_base;
      delete entry.other_base;
      delete entry.facts;
      delete entry.look;
    }
    if (repo.forge_host !== undefined) entry.forge_host = repo.forge_host;
    if (!delivered.has(repo.repo)) entry.no_longer_changed = true;
    delete entry.merge;
    const merge = repoMergeOf(facts, repo.repo, run.state === "merging");
    if (merge !== undefined) entry.merge = merge;
    // A revert belongs to the repo of the run, also when a later delivery opened another change request there.
    const revert = run.change_requests?.find((cr) => cr.repo === repo.repo)?.revert;
    if (revert !== undefined) entry.revert = revert;
    return [entry];
  });
  return list.length === 0 ? undefined : list;
}

// After new work the reason of the run is about that work.
function lateDeliveryReason(facts: Facts): string | undefined {
  const late = facts.stage?.stage === "deliver" ? lateDelivery(facts) : undefined;
  if (late === undefined || late.links.length === 0) return late?.text;
  return `${late.text}. Look at ${late.links.map(({ repo, url }) => (repo === undefined ? url : `${repo}: ${url}`)).join(", ")}`;
}

function attentionReason(run: Run, facts: Facts): string | undefined {
  const note = facts.uncaptured_work && hasCapture(facts) ? UNCAPTURED_NOTE : undefined;
  if (run.state === "needs_attention") return [baseMergeReason(facts), lateDeliveryReason(facts), lateAnswer(run, facts), notOpenLater(run, facts), note].filter((p) => p !== undefined).join(". ") || undefined;
  if (run.state === "delivering") return note;
  if (run.state === "needs_input" && facts.plan.proposal !== undefined && facts.plan.proposal.plan === undefined) return NO_PLAN_REASON;
  return undefined;
}

// New work and a new delivery end what the forge said of a change request: it was said of an older head.
const forgeWordEnded = (run: Run, facts: Facts): boolean => run.state !== "delivered" && (facts.merge === undefined || facts.stage?.open === true);

// What the forge says of the change request (pr_*) comes from pr.status answers and is kept from the run. The answer that
// ended the merge step says it too, and counts once: a later pr.status may correct it.
function projectForgeWord(run: Run, next: Run, facts: Facts): void {
  if (forgeWordEnded(run, facts)) {
    delete next.pr_state;
    delete next.pr_checks;
    delete next.pr_checks_unknown;
    delete next.pr_checked_at;
    delete next.pr_not_found_since;
    delete next.pr_facts;
    delete next.pr_look;
    return;
  }
  const said = notOpenWord(facts);
  if (said === undefined || run.merge?.code === "not_open") return;
  next.pr_state = said;
  next.pr_checked_at = new Date().toISOString();
}

// Absent for a check that covers all, so the runs of most repos look as before.
function gatesChecked(facts: Facts): Run["gates_checked"] {
  if (facts.verdict === undefined || !(facts.verdict.passed || onlyTooLarge(facts.verdict))) return undefined;
  const scope = checkScope({ verdicts: facts.verdict.verdicts, results: facts.rounds.get(facts.verdict.round)?.results }, facts.verdict.trees?.map((t) => t.repo));
  return scope === "all" ? undefined : scope;
}

// The ticket fields of a run, computed from its facts. The orchestrator stores the result so lists stay cheap.
export function projectRun(run: Run, facts: Facts): Run {
  if (run.kind !== "ticket") return run;
  const merge = runMerge(run, facts);
  const values: Record<ProjectedKey, unknown> = {
    limits: facts.cost_limit === undefined ? run.limits : { ...run.limits, max_cost_usd: facts.cost_limit },
    cost_limit_reached: run.state === "needs_attention" && facts.cost_stopped ? true : undefined,
    base_not_fetched: run.state === "needs_attention" && facts.base_stopped ? true : undefined,
    remote_branch_found: run.state === "needs_attention" && facts.remote_stopped ? true : undefined,
    allow_unfetched_base: run.allow_unfetched_base === true || facts.local_copy ? true : undefined,
    nothing_to_change: run.state === "to_evaluate" && facts.last_ended?.reason === NOTHING_TO_CHANGE_REASON ? true : undefined,
    usage: sumUsage(facts.usage.values()),
    denied_count: facts.denials.length > 0 ? facts.denials.length : undefined,
    stage: facts.stage?.stage,
    ticket_title: subjectOf(run, facts)?.title,
    change_type: changeTypeOf(run, facts),
    branch: facts.workspace?.branch,
    fix_rounds: facts.stage === undefined ? undefined : facts.fix_rounds,
    gates_passed: gatesPassed(facts),
    gates_checked: gatesChecked(facts),
    only_too_large: gatesPassed(facts) === false && tooLargeOnly(facts) ? true : undefined,
    attention_reason: attentionReason(run, facts),
    forge: facts.workspace?.forge,
    pr_url: run.task === undefined && facts.delivery?.ok === true ? webUrl(facts.delivery.pr_url) : undefined,
    change_requests: run.workspace === undefined ? undefined : changeRequests(run, facts),
    workspace_repos: run.workspace === undefined ? undefined : facts.workspace?.repos?.map((r) => r.repo),
    automatic_delivery: run.state === "merging" || (run.state === "delivering" && facts.stage?.automatic === true) ? true : undefined,
    // A merge that was not as expected ends in needs_attention, so a delivered run with one was approved by a person.
    // Neither does a run whose merge became known late: it was stopped, and a person decided about it since.
    delivered_by: run.state === "delivered" && merge?.state === "merged" && merge.code === undefined && facts.merge?.late_at === undefined ? "auto" : undefined,
    merge,
    earlier_merge: earlierMerge(run, facts),
    base_merge: runBaseMerge(run, facts),
    late_delivery: lateDelivery(facts),
    delivery_stopped: runDeliveryStopped(facts, stoppedByOwnMerge(facts)),
    credential_found: facts.credential_scans.length > 0 ? true : undefined,
  };
  const kept = Object.entries(run).filter(([key]) => !(key in values));
  const set = Object.entries(values).filter(([, value]) => value !== undefined);
  const next = Object.fromEntries([...kept, ...set]) as Run;
  const session = facts.implement_session ?? facts.plan_session;
  if (session !== null) next.session_id = session;
  if (run.workspace === undefined) projectForgeWord(run, next, facts);
  return next;
}
