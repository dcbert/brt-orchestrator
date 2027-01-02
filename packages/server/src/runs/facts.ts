import { forgeAct, stopAct, type StoppedDelivery } from "./earlier-delivery.ts";
import { choiceText, entryKey, equalEntries, reportEntries } from "./kept-answers.ts";
import { answerLine } from "./prompts.ts";
import { BASE_NOT_FETCHED_HINT, DEFAULT_AGENT, findCredentials, type CredentialHit, isMemoryTool, GateResult, deliveryLink, emptyDeliveryClaims, foldDeliveryClaims, isAutomaticDecision, isFinalRunState, deliveryCommandId, originMayWrite, type DeliveryClaims, sameRepoTrees, type BlockersSentToFix, type DecisionInput, type DecisionPerson, type Event, type RoundRepo, type EventEnvelope, type Finding, type MergeForgeRead, type MergeMethod, type PersonActionKind, type ReviewReport, type Run, type RunState, type SessionReport, type Stage, type Usage, emptyPlanState, foldPlan, type PlanState } from "@brt/protocol";
import { forgeRead } from "./forge-read.ts";

export type EventOf<T extends Event["type"]> = Extract<Event, { type: T }>;

export type RoundFacts = {
  results: GateResult[];
  diff: EventOf<"diff.captured"> | undefined;
  // Workspace runs: the diff.captured of each repo of the round, the last one per repo. `diff` stays unset there.
  diffs: EventOf<"diff.captured">[];
  finished: EventOf<"gates.finished"> | undefined;
  verdict: EventOf<"gates.verdict"> | undefined;
};

// counted: the turn ended a prompt the session was seen to receive. A turn without one (a background agent that
// finished, for example) neither ends a stage nor carries a report. refused: why an agent other than Claude did not get
// the prompt, which is about its cost.
export type TurnFact = { session_id: string; outcome: EventOf<"turn.ended">["outcome"]; text: string | undefined; counted: boolean; problem?: string; refused?: string };

export type OpenStage = {
  stage: Stage;
  round: number | undefined;
  open: boolean;
  // fix only: true when the fix answers review blockers, false when it answers failed gates.
  after_review: boolean;
  // implement only: the text of request_changes that started this stage.
  request_text: string | undefined;
  // implement only: the message of a person that started this stage. undefined also on stages stored before it was kept.
  message: string | undefined;
  // implement only: the stage a raise of the cost limit opened.
  after_cost_limit: boolean;
  // deliver only: the server started it after a decision, no person approved it.
  automatic: boolean;
};

// read: a review.parsed was stored for it. text is only what came since. ended: a counted turn that ended well.
// blocker_named: a message after `text` names a blocker in prose.
export type ReviewText = { review: number; text: string | undefined; blocker_named: boolean; ended: boolean; read: boolean };

// A code block or the key of a finding: the text may hold a report, also one that is cut or not valid.
const mayBeReport = (text: string): boolean => /```json|"severity"/i.test(text);
const namesBlocker = (text: string): boolean => /\bblockers?\b/i.test(text);

export const mayHoldBlocker = (said: ReviewText): boolean => said.text !== undefined || (said.ended && !said.read);

// The last delivery command of the run.
export type DeliveryAttempt = {
  automatic: boolean;
  // Workspace runs: the result of each repo.
  repos: Map<string, EventOf<"delivery.finished">>;
  // The one for the whole delivery. undefined: not known (yet).
  result: EventOf<"delivery.finished"> | undefined;
  // The result came after the server had stopped to wait for it: the runner's time of it. It decides nothing.
  late_at?: string;
};

// One repo of the automatic delivery of a workspace run: as commit, tree and method of MergeFacts.
export type MergeRepoFacts = { repo: string; commit: string; pr_url: string | undefined; tree: string | undefined; method: MergeMethod; no_independent_check: boolean };

// An automatic delivery from the moment the run entered `merging`. Every time is the server's.
export type MergeFacts = {
  // The delivered commit and the decided tree when the run entered merging.
  commit: string;
  tree: string | undefined;
  // The change request of that delivery.
  pr_url: string | undefined;
  method: MergeMethod;
  since: string;
  ended_at: string | undefined;
  // The last command the server sent and the runner's answer to exactly that command.
  request: EventOf<"merge.requested"> | undefined;
  requested_at: string | undefined;
  requests: number;
  // The merge waited for another one of its forge project: behind that run now (undefined: its turn came).
  queued?: { behind: string | undefined; at: string };
  // The server's time of the first merge command.
  first_requested_at?: string;
  // The waits of the turn that were over at that command.
  paused_before?: number;
  answer: EventOf<"merge.finished"> | undefined;
  // What the answers read of the change requests, in the order of the command's targets.
  forge_reads?: (MergeForgeRead | undefined)[];
  // The answer came after the server had stopped to wait for it: the runner's time of it. Such an answer says what is
  // merged and decides nothing.
  late_at?: string;
  // A later stop of the run was explained with that answer.
  late_told?: true;
  no_independent_check: boolean;
  // Workspace runs: every repo of the delivery in the order of the clones, which is the order of the merge. commit is then
  // empty and tree undefined.
  repos?: MergeRepoFacts[];
};

/**
 * What the pipeline knows about a ticket run, folded from its stored events in order. Everything here can be
 * rebuilt from the store, so a server restart loses nothing.
 */
export type Facts = {
  ticket: EventOf<"ticket.fetched"> | undefined;
  workspace: EventOf<"workspace.prepared"> | undefined;
  setup: EventOf<"setup.finished">[];
  stage: OpenStage | undefined;
  last_ended: EventOf<"stage.ended"> | undefined;
  // Turns and the delivery seen since the last stage.started.
  turns: TurnFact[];
  stage_delivery: EventOf<"delivery.finished"> | undefined;
  attempt: DeliveryAttempt | undefined;
  // A delivery before the last one ended without a known result, and an answer to it does not count any more. Or the last
  // one of a workspace run has a result that says nothing of one of its repos.
  result_missing: boolean;
  // The last delivery attempt since new work last started; a new implement or fix stage clears it. Workspace runs:
  // the event without `repo`, for the whole delivery.
  delivery: EventOf<"delivery.finished"> | undefined;
  // What somebody did on the forge to a change request of the run, as the runner found it (forgeAct). Kept for the whole
  // run: no later delivery is automatic.
  acted_on_forge: string | undefined;
  // The last delivery that reached its change request. Not ended by new work: the change request stays open.
  opened: EventOf<"delivery.finished"> | undefined;
  // `opened` as it was when the last stage began, only for an automatic delivery.
  stage_earlier: EventOf<"delivery.finished"> | undefined;
  // The title of the last delivery command, and of the last delivery that worked.
  delivery_title: string | undefined;
  delivered_title: string | undefined;
  // The runner found the change request of the last delivery closed, merged or changed, before a base merge or before a
  // second delivery to it, and stopped. `delivery` is then that last delivery, and `merge` its merge step.
  delivery_stop: StoppedDelivery | undefined;
  // Workspace runs: the last delivery.finished of each repo, kept for the whole run, and the tree it was about.
  repo_deliveries: Map<string, EventOf<"delivery.finished">>;
  // Workspace runs, per repo: as opened and stage_earlier, and what somebody did on the forge to its change request.
  repo_opened: Map<string, EventOf<"delivery.finished">>;
  stage_repo_earlier: Map<string, EventOf<"delivery.finished">>;
  repo_acts: Map<string, string>;
  repo_delivered_trees: Map<string, string>;
  // Workspace runs: the trees of the last automatic delivery, until a person approves.
  automatic_trees: { repo: string; tree: string }[] | undefined;
  // Runs on one repo: the tree of the last delivery, decided by the server or approved by a person.
  delivered_tree: string | undefined;
  // Workspace runs: the delivery.finished of each repo since the last stage.started, so of the open delivery only.
  stage_repo_deliveries: Map<string, EventOf<"delivery.finished">>;
  // Workspace runs: repos whose run branch was pushed to their origin by any delivery of the run.
  pushed_repos: Set<string>;
  // Workspace runs: the change request link of each repo that ever had one. A change request is never closed by
  // the run, so a link stays when new work drops the repo from the change.
  change_requests: Map<string, string>;
  // Deliveries (repo, or "" for the whole run) whose last result named a link outside the run's project.
  refused_links: Set<string>;
  // What a delivery link is checked against: the runner's first claims of the prepare stage, the bound projects.
  delivery_claims: DeliveryClaims;
  // Deliveries (repo, or "" for the whole run) whose last result the run has no project to check against.
  unjudged_links: Set<string>;
  // The last comment on the ticket after a delivery.
  ticket_comment: EventOf<"ticket.commented"> | undefined;
  // Per session: prompts it received (message.user of the main agent) minus turns that ended.
  open_turns: Map<string, number>;
  // Prompts the implement session received since the last stage.started.
  stage_prompts: number;
  // Counted turns of the implement session that ended since the last stage.started.
  stage_turns_ended: number;
  // The last counted turn of the implement session that ended in this stage after a prompt of this stage.
  stage_turn: TurnFact | undefined;
  // The last turn of the implement session that ended, in any stage, counted or not.
  implement_turn: TurnFact | undefined;
  // Every diff.captured with a credential in an added line, in stored order: its patch stays in the database.
  credential_scans: { capture: EventOf<"diff.captured">; found: CredentialHit[] }[];
  // The last diff.captured of a round above 0. Single-repo runs only.
  capture: EventOf<"diff.captured"> | undefined;
  // Workspace runs: the last gates.finished of a round above 0 that has `repos` ("the last capture").
  last_capture: EventOf<"gates.finished"> | undefined;
  // The implement session got a prompt after the last capture: the workspace may differ from the captured tree.
  uncaptured_work: boolean;
  verdict: EventOf<"gates.verdict"> | undefined;
  // New work came after the last verdict, so it no longer describes what would be delivered.
  verdict_stale: boolean;
  implement_rounds: number;
  // Both counters start again with each implement stage, that is after a human message or request_changes.
  fix_rounds: number;
  review_fixes: number;
  review_starts: number;
  deliver_attempts: number;
  // The highest number that the runner said it has seen (delivery.finished.last_attempt).
  last_attempt: number;
  gate_round: number;
  rounds: Map<number, RoundFacts>;
  gates_configured: boolean | undefined;
  // The plan step (foldPlan). plan_session: the session of the last request, or null before it started. plan_resume: the
  // planning session that the request can go on from.
  plan: PlanState;
  // When a person approved the plan or went on without one.
  plan_decided_at?: string;
  plan_session: string | null;
  plan_resume: string | null;
  plan_sessions: Set<string>;
  implement_session: string | null;
  // Every implement session of the run. implement_session is the last one.
  implement_sessions: Set<string>;
  // Sessions the server or the runner ended while the run goes on (outcome closed).
  replaced_sessions: Set<string>;
  // Sessions whose reported cost misses a part of a prompted turn.
  unsound_sessions: Set<string>;
  // The sessions of an agent other than Claude, and those of them whose runner sends no more message because it does not
  // know what an earlier turn cost.
  other_agents: Set<string>;
  blocked_sessions: Set<string>;
  // Sessions with a model that costs nothing: no unknown cost is assumed for them.
  free_sessions: Set<string>;
  review_session: string | null;
  live: Set<string>;
  // The implement and review sessions that ended by themselves since the last stage.started.
  lost_sessions: Map<string, EventOf<"session.ended">>;
  // The session of the open stage failed before it had an id, so lost_sessions cannot name it.
  failed_start: EventOf<"session.ended"> | undefined;
  // Those of them of which the server only knows that the end of the last turn is among the lost events.
  lost_turns: Set<string>;
  // How many runner events the server knows to be lost, for the whole run.
  lost_events: number;
  usage: Map<string, Usage>;
  // Sessions whose last usage.updated came after their last prompt and turn end: it counts the open turn.
  usage_current: Set<string>;
  // Last main-agent text of the turn in progress, per session.
  turn_text: Map<string, string>;
  report: SessionReport | undefined;
  report_problem: string | undefined;
  report_problem_stage: Stage | undefined;
  review: ReviewReport | undefined;
  review_problem: string | undefined;
  blockers: Finding[];
  // What each review session said, by session.
  review_reports: Map<string, ReviewText>;
  // Every review that gave a report, by its number, without those that decided nothing and had no blocker.
  reviews_read: { review: number; blockers: number }[];
  // One entry per fix stage with after_review, and per review that decided nothing and had a blocker or a report that
  // cannot be read. Kept for the whole run.
  blockers_sent_to_fix: BlockersSentToFix[];
  // The blockers of the last review, until a fix round gets them or a person sends the run on.
  waiting_blockers: { review: number; blockers: Finding[] } | undefined;
  // Per entry of blockers_sent_to_fix, the captured trees that its review read. undefined: not known, or not_sent.
  trees_before_fix: ({ repo: string; tree: string }[] | undefined)[];
  // From a fix stage with after_review to the next review or implement stage, so also during fix rounds for failed gates.
  review_fix_open: boolean;
  evaluations: EventOf<"evaluation.recorded">[];
  // The memory nodes put into prompts of the run, in order.
  memory_served: EventOf<"memory.served">[];
  // The constraint checks of the run. undefined: none, also when a constraint was made after the first gate round.
  constraints: EventOf<"constraints.fixed"> | undefined;
  constraints_at: string | undefined;
  // Workspace runs: the repos that the server knew of the workspace when it placed the run, and the repos of the first
  // workspace.prepared of the prepare stage. memoryRunRepos makes the memory scope of them; nothing changes them later.
  placed_repos: string[] | undefined;
  first_prepared_repos: string[] | undefined;
  // Per session: the memory queries that were answered.
  memory_queries: Map<string, number>;
  // The tool_use_id of every call of a memory tool.
  memory_calls: Set<string>;
  pending_request: string | undefined;
  // What the person told the implementer after the run started, in stored order: each request for changes, message and
  // answer to an open decision.
  person_requests: string[];
  // How many reports the run has; `report` is the last of them.
  report_count: number;
  // said: how many entries person_requests had after the answer. key: entryKey of what the person answered.
  answers: (EventOf<"decision.answered"> & { at: string; line: string; said?: number; key?: string })[];
  // The entries of the reports that a person had when they sent the run on (entryKey), and whether there was one.
  reports_acted_on: Set<string>;
  acted_on_report: boolean;
  // The texts that stood more than once in one report: an answer to one of them does not say which one it is about.
  repeated_choices: Set<string>;
  // What the run had cost when its last implement stage started: the last round cost the rest.
  round_spent_from: number;
  answered_since_decision: boolean;
  denials: { name: string; reason: string; stage?: Stage }[];
  state: RunState | undefined;
  attention_reason: string | undefined;
  // The last cost limit a person set; undefined: the limit the run was created with.
  cost_limit: number | undefined;
  // Per session: the cost limit its session.start carried (undefined: none). Claude Code keeps it for the whole
  // session. A session missing here started under the limit the run was created with.
  session_budget: Map<string, number | undefined>;
  // Sessions whose budget is below a raised limit. The pipeline ends them and sends no more work to them.
  old_budget: Set<string>;
  // What each session.start gave, by command id, and the command id that waits for its session.started, by stage.
  start_budgets: Map<string, number>;
  awaited_starts: Map<string, string>;
  session_given: Map<string, number>;
  session_command: Map<string, string>;
  // What the other sessions of the run had cost when a session started: it got what was left after them.
  session_others: Map<string, number>;
  // The run needs attention because the orchestrator stopped it at its cost limit.
  cost_stopped: boolean;
  // How often the limit stopped the run.
  cost_stops: number;
  // The run needs attention because the runner refused run.start with the code base_not_fetched.
  base_stopped: boolean;
  // A person agreed to continue the run from the machine's local copy of the default branch.
  local_copy: boolean;
  // The run needs attention because the runner refused run.start with the code remote_branch_found.
  remote_stopped: boolean;
  // What the people chose when the run branch was on origin: continue it, and the other name they gave.
  branch_choice: { from_remote: boolean; branch?: string } | undefined;
  // The decisions that started the run again (use_local_copy, use_remote_branch, use_other_branch).
  start_decisions: number;
  // The machine of the last of those decisions: the run is never placed on another one.
  start_machine: string | null;
  // A person acted on the run after it started: an evaluation of any kind, a raised cost limit, a message (a second
  // implement stage, or a message.user of a person).
  person_acted: boolean;
  // The position of the next event among the run's stored events that the facts read, in stored order. Positions order
  // the person actions and the captures for the delivery decision; a clock never does.
  order: number;
  // Every person action with its position: the facts that set person_acted, and a turn that ended interrupted.
  person_actions: { kind: PersonActionKind; at: number }[];
  // A person pressed Stop, and no person sent the run on since.
  stop_requested: boolean;
  // Per gate round, the position of the last stage.started of its gates stage.
  gates_started_at: Map<number, number>;
  // The positions of `capture` and of `last_capture`.
  capture_at: number | undefined;
  last_capture_at: number | undefined;
  // The open stage is an evaluate stage that asks for a delivery decision (stage.started decide_delivery).
  decision_due: boolean;
  // The last delivery.decided of the run, and whether one came after the last stage.started. A person's request for
  // changes or a new implement stage ends it: the decision was about a change that is being redone.
  decision: EventOf<"delivery.decided"> | undefined;
  decided_in_stage: boolean;
  // Kept when a person approves after a merge that failed; new work moves it to earlier_merges, because the change it
  // delivered is or may be on the default branch, or a person merges it there later.
  merge: MergeFacts | undefined;
  earlier_merges: MergeFacts[];
  // Every base merge the server asked for, in order.
  base_merges: BaseMergeFacts[];
  // The base merge the change of the run came out of, or comes out of now. New work ends it: its change is another one.
  base_merge: BaseMergeFacts | undefined;
  // The first merge command since a person last started work: the run keeps its turn from then (merge-queue.ts).
  turn_since?: string | undefined;
  // Since then the run waits behind another merge, and how long it did so in all. That time is not of its turn.
  turn_paused_at?: string | undefined;
  turn_paused_ms: number;
  // How often the run entered merging, so a merge command of a later delivery never repeats an id.
  merge_attempts: number;
  // The pushes a person asked for before an approval. answered: the last one has its result, or none is expected.
  // pushed: what is on the remote per repo ("" in a run on one repo), from the last push of it that worked.
  push: { requests: number; last: EventOf<"branch.push_requested"> | undefined; answered: boolean; unknown: boolean; error: string | undefined; pushed: Map<string, { tree: string; commit_sha: string; at: string }> };
};

// One base merge of an automatic delivery.
export type BaseMergeFacts = {
  request: EventOf<"base_merge.requested">;
  answer: EventOf<"base.merged"> | undefined;
  requested_at: string;
  answered_at: string | undefined;
  // What an ok answer cleared: a stop during the base merge is judged on the change it was asked for.
  before: { baseline: RoundFacts | undefined } & Pick<Facts, "capture" | "capture_at" | "verdict_stale" | "decision" | "review" | "review_problem" | "blockers"> | undefined;
  // Every path of the change as it was delivered before this base merge, both paths of a rename.
  delivered_paths: string[];
  // The gates on the new base alone; failed: at least one could not run there.
  baseline: "ran" | "failed" | undefined;
  // A person sent the run on after it.
  sent_on: boolean;
  // The gate rounds after it, and the decision after the last work.
  rounds: { round: number; passed: boolean }[];
  decision: "auto" | "person" | undefined;
};

// The base commit the change of the run is measured against now.
export const currentBase = (facts: Facts): string | undefined => mergedBase(facts)?.answer?.base_sha ?? facts.workspace?.base_sha;

// The repos whose memory a run may read. A workspace run names its clones itself, so only those count that the person
// picked, or that the server knew of the workspace before the run began. Without such a list: none.
export function memoryRunRepos(run: Pick<Run, "repo" | "workspace" | "picked_repos">, facts: Pick<Facts, "placed_repos" | "first_prepared_repos">): string[] {
  if (run.workspace === undefined) return [run.repo];
  const allowed = run.picked_repos ?? facts.placed_repos ?? [];
  return [...new Set(facts.first_prepared_repos ?? [])].filter((repo) => allowed.includes(repo));
}

// The repos whose constraints judge a run: the whole list, also a repo that the runner did not name. A check must not be
// lost because of what a runner says. undefined: the server does not know the list.
export const constraintRunRepos = (run: Pick<Run, "repo" | "workspace" | "picked_repos">, facts: Pick<Facts, "placed_repos">): string[] | undefined =>
  run.workspace === undefined ? [run.repo] : (run.picked_repos ?? facts.placed_repos);

// How long the turn of a run lasts by now: from its first merge command, without the time behind another merge.
export const turnUsedMs = (turn: { turn_since?: string | undefined; turn_paused_at?: string | undefined; turn_paused_ms: number }, nowMs: number): number =>
  turn.turn_since === undefined ? 0 : (turn.turn_paused_at === undefined ? nowMs : Date.parse(turn.turn_paused_at)) - Date.parse(turn.turn_since) - turn.turn_paused_ms;

export const mergedBase = (facts: Facts): BaseMergeFacts | undefined => facts.base_merges.findLast((merge) => merge.answer?.ok === true);

// The gates did not run on the new base alone yet, so a gate round on the change has nothing to compare with.
export const baselineMissing = (facts: Facts): boolean => mergedBase(facts) !== undefined && facts.rounds.get(0)?.finished === undefined;

export const baselineFailed = (round: RoundFacts | undefined): boolean => round?.finished?.capture_error !== undefined || round?.results.some((result) => result.status === "error") === true;

// No gate round has captured the change since the new base came in.
export const uncheckedMerge = (facts: Facts): boolean => mergedBase(facts) !== undefined && facts.capture === undefined;

// What the delivery decision needs about the base merge the change came out of.
export function decisionBaseMerge(facts: Facts, settingsLine: number | undefined): DecisionInput["base_merge"] {
  const merge = facts.base_merge;
  if (merge?.answer?.ok !== true) return undefined;
  const { carry } = merge.request;
  return { carry, stopped_since: settingsLine !== carry.settings_line, delivered_paths: merge.delivered_paths };
}

// The branch name that the server gives the runner. undefined: the runner makes it from the ticket.
export const sentBranch = (run: Pick<Run, "follow_up_branch">, facts: Pick<Facts, "branch_choice">): string | undefined => facts.branch_choice?.branch ?? run.follow_up_branch;

export const emptyFacts = (): Facts => ({
  ticket: undefined,
  workspace: undefined,
  setup: [],
  stage: undefined,
  last_ended: undefined,
  turns: [],
  stage_delivery: undefined,
  attempt: undefined,
  result_missing: false,
  acted_on_forge: undefined,
  opened: undefined,
  stage_earlier: undefined,
  delivery_title: undefined,
  delivered_title: undefined,
  delivery_stop: undefined,
  delivery: undefined,
  repo_deliveries: new Map(),
  repo_opened: new Map(),
  stage_repo_earlier: new Map(),
  repo_acts: new Map(),
  repo_delivered_trees: new Map(),
  automatic_trees: undefined,
  delivered_tree: undefined,
  stage_repo_deliveries: new Map(),
  pushed_repos: new Set(),
  change_requests: new Map(),
  refused_links: new Set(),
  delivery_claims: emptyDeliveryClaims(),
  unjudged_links: new Set(),
  ticket_comment: undefined,
  open_turns: new Map(),
  stage_prompts: 0,
  stage_turns_ended: 0,
  stage_turn: undefined,
  implement_turn: undefined,
  capture: undefined,
  last_capture: undefined,
  uncaptured_work: false,
  verdict: undefined,
  verdict_stale: false,
  implement_rounds: 0,
  fix_rounds: 0,
  review_fixes: 0,
  review_starts: 0,
  deliver_attempts: 0,
  last_attempt: 0,
  gate_round: 0,
  rounds: new Map(),
  gates_configured: undefined,
  plan: emptyPlanState(),
  plan_session: null,
  plan_resume: null,
  plan_sessions: new Set(),
  implement_session: null,
  implement_sessions: new Set(),
  replaced_sessions: new Set(),
  unsound_sessions: new Set(),
  other_agents: new Set(),
  blocked_sessions: new Set(),
  free_sessions: new Set(),
  review_session: null,
  live: new Set(),
  lost_sessions: new Map(),
  failed_start: undefined,
  lost_turns: new Set(),
  lost_events: 0,
  usage: new Map(),
  usage_current: new Set(),
  turn_text: new Map(),
  report: undefined,
  report_problem: undefined,
  report_problem_stage: undefined,
  review: undefined,
  review_problem: undefined,
  blockers: [],
  review_reports: new Map(),
  reviews_read: [],
  blockers_sent_to_fix: [],
  credential_scans: [],
  waiting_blockers: undefined,
  trees_before_fix: [],
  review_fix_open: false,
  evaluations: [],
  memory_served: [],
  constraints: undefined,
  constraints_at: undefined,
  placed_repos: undefined,
  first_prepared_repos: undefined,
  memory_queries: new Map(),
  memory_calls: new Set(),
  pending_request: undefined,
  person_requests: [],
  report_count: 0,
  answers: [],
  reports_acted_on: new Set(),
  acted_on_report: false,
  repeated_choices: new Set(),
  round_spent_from: 0,
  answered_since_decision: false,
  denials: [],
  state: undefined,
  attention_reason: undefined,
  cost_limit: undefined,
  session_budget: new Map(),
  old_budget: new Set(),
  start_budgets: new Map(),
  awaited_starts: new Map(),
  session_given: new Map(),
  session_command: new Map(),
  session_others: new Map(),
  cost_stopped: false,
  cost_stops: 0,
  base_stopped: false,
  local_copy: false,
  remote_stopped: false,
  branch_choice: undefined,
  start_decisions: 0,
  start_machine: null,
  person_acted: false,
  order: 0,
  person_actions: [],
  stop_requested: false,
  gates_started_at: new Map(),
  capture_at: undefined,
  last_capture_at: undefined,
  decision_due: false,
  decision: undefined,
  decided_in_stage: false,
  merge: undefined,
  earlier_merges: [],
  base_merges: [],
  base_merge: undefined,
  merge_attempts: 0,
  turn_paused_ms: 0,
  push: { requests: 0, last: undefined, answered: true, unknown: false, error: undefined, pushed: new Map() },
});

function roundOf(facts: Facts, round: number): RoundFacts {
  let found = facts.rounds.get(round);
  if (found === undefined) {
    found = { results: [], diff: undefined, diffs: [], finished: undefined, verdict: undefined };
    facts.rounds.set(round, found);
  }
  return found;
}

// The number of the next delivery command.
export const nextDelivery = (facts: Facts): number => Math.max(facts.deliver_attempts, facts.last_attempt) + 1;

const deliverOpen = (facts: Facts): boolean => facts.stage?.stage === "deliver" && facts.stage.open;

// A delivery of the run ended and its result is not known: a change request may exist that the server does not know.
export const deliveryUnknown = (facts: Facts): boolean => facts.result_missing || (facts.attempt !== undefined && facts.attempt.result === undefined && !deliverOpen(facts));

function closeTurns(facts: Facts, sid: string): void {
  // A session that ended with a turn open and no usage of that turn, as after a runner crash: its tokens are lost.
  if ((facts.open_turns.get(sid) ?? 0) > 0 && !facts.usage_current.has(sid)) {
    facts.usage.set(sid, { ...(facts.usage.get(sid) ?? { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 }), incomplete: true });
  }
  facts.open_turns.delete(sid);
  facts.usage_current.delete(sid);
}

// Mutates `facts`. Events must come in stored order.
function actedOn(facts: Facts, act: string, repo: string | undefined): void {
  facts.acted_on_forge = act;
  if (repo !== undefined) facts.repo_acts.set(repo, act);
}

export function foldFacts(facts: Facts, envelope: EventEnvelope): void {
  // Also for runs stored before the server refused them: no runner version ever wrote these types.
  if (!originMayWrite(envelope)) return;
  const at = facts.order++;
  const acted = (kind: PersonActionKind): void => {
    facts.person_acted = true;
    facts.person_actions.push({ kind, at });
  };
  const event = envelope.event;
  const sid = envelope.session_id;
  foldDeliveryClaims(facts.delivery_claims, event, facts.stage?.stage === "prepare" && facts.stage.open);
  switch (event.type) {
    case "ticket.fetched":
      facts.ticket = event;
      break;
    case "workspace.prepared":
      facts.workspace = event;
      if (facts.stage?.stage === "prepare" && facts.stage.open) facts.first_prepared_repos ??= (event.repos ?? []).map((r) => r.repo);
      break;
    case "setup.finished":
      facts.setup.push(event);
      break;
    case "tool.started":
      if (isMemoryTool(event.name)) facts.memory_calls.add(event.tool_use_id);
      break;
    case "session.requested":
      facts.start_budgets.set(event.command_id, event.max_cost_usd);
      facts.awaited_starts.set(event.stage, event.command_id);
      break;
    case "session.started": {
      if (sid === null) break;
      const asked = event.stage === undefined ? undefined : facts.awaited_starts.get(event.stage);
      if (event.stage !== undefined && asked !== undefined) {
        facts.awaited_starts.delete(event.stage);
        facts.session_command.set(sid, asked);
        const given = facts.start_budgets.get(asked);
        if (given !== undefined) facts.session_given.set(sid, given);
      }
      facts.live.add(sid);
      if ((event.agent ?? DEFAULT_AGENT) !== DEFAULT_AGENT) facts.other_agents.add(sid);
      if (event.free_model === true) facts.free_sessions.add(sid);
      else facts.free_sessions.delete(sid);
      facts.failed_start = undefined;
      facts.session_others.set(sid, sumUsage([...facts.usage].flatMap(([other, usage]) => (other === sid ? [] : [usage])))?.cost_usd_estimate ?? 0);
      // A change is refused while a session.start may be on its way, so this is the limit the start carried.
      if (facts.cost_limit !== undefined) facts.session_budget.set(sid, facts.cost_limit);
      if (event.stage === "review") {
        facts.review_session = sid;
        facts.review_reports.set(sid, { review: facts.review_starts, text: undefined, blocker_named: false, ended: false, read: false });
      } else if (event.stage === "prepare") {
        facts.plan_session = sid;
        facts.plan_sessions.add(sid);
      } else {
        facts.implement_session = sid;
        facts.implement_sessions.add(sid);
      }
      break;
    }
    case "session.ended": {
      if (sid === null) {
        // Every other session that can end has an id. A stop is not an error: the start is sent again, or nothing follows.
        if (event.outcome === "error" && facts.stage?.open === true) facts.failed_start = event;
        break;
      }
      facts.live.delete(sid);
      if (event.outcome === "closed") facts.replaced_sessions.add(sid);
      // The cost of a turn that got no result is not in what the session reported.
      if ((facts.open_turns.get(sid) ?? 0) > 0) facts.unsound_sessions.add(sid);
      if (event.outcome !== "closed" && (sid === facts.implement_session || sid === facts.review_session || sid === facts.plan_session)) facts.lost_sessions.set(sid, event);
      closeTurns(facts, sid);
      break;
    }
    case "log": {
      if (envelope.origin === "orchestrator" && event.placed !== undefined && facts.first_prepared_repos === undefined) facts.placed_repos = event.placed.workspace_repos;
      const lost = envelope.origin === "orchestrator" ? event.lost : undefined;
      if (lost === undefined) break;
      facts.lost_events += lost.count;
      if (!facts.push.answered) Object.assign(facts.push, { answered: true, unknown: true });
      for (const { session_id, ended } of lost.sessions ?? []) {
        if (ended) facts.live.delete(session_id);
        const working = (facts.open_turns.get(session_id) ?? 0) > 0;
        if (working && (session_id === facts.implement_session || session_id === facts.review_session || session_id === facts.plan_session)) {
          facts.lost_sessions.set(session_id, { type: "session.ended", outcome: "error" });
          facts.lost_turns.add(session_id);
        }
        closeTurns(facts, session_id);
      }
      break;
    }
    case "message.user":
      // A runner's word can only make the decision stricter.
      if (event.source === "human") acted("message");
      if (sid === null || envelope.agent_id !== null) break;
      facts.usage_current.delete(sid);
      facts.open_turns.set(sid, (facts.open_turns.get(sid) ?? 0) + 1);
      if (sid === facts.implement_session) {
        facts.stage_prompts += 1;
        newWork(facts);
      }
      break;
    case "message.assistant": {
      if (sid === null || envelope.agent_id !== null) break;
      facts.turn_text.set(sid, event.text);
      const said = facts.review_reports.get(sid);
      if (said === undefined) break;
      if (mayBeReport(event.text) || (said.text === undefined && namesBlocker(event.text))) Object.assign(said, { text: event.text, blocker_named: false });
      else if (namesBlocker(event.text)) said.blocker_named = true;
      break;
    }
    case "turn.ended": {
      if (sid === null) break;
      if (facts.usage.get(sid)?.incomplete === true) facts.unsound_sessions.add(sid);
      const open = facts.open_turns.get(sid) ?? 0;
      const turn: TurnFact = { session_id: sid, outcome: event.outcome, text: facts.turn_text.get(sid), counted: open > 0 };
      if (event.problem !== undefined) turn.problem = event.problem;
      if (event.outcome === "budget_exceeded" && facts.other_agents.has(sid)) {
        if (event.summary !== undefined) turn.refused = event.summary;
        if (facts.usage.get(sid)?.incomplete === true) facts.blocked_sessions.add(sid);
      }
      // The Interrupt button leaves no event of its own; the cost stop interrupts too. Either only makes it stricter.
      if (event.outcome === "interrupted") facts.person_actions.push({ kind: "interrupted", at });
      facts.turns.push(turn);
      const said = facts.review_reports.get(sid);
      if (said !== undefined && turn.counted && turn.outcome === "success") said.ended = true;
      facts.turn_text.delete(sid);
      facts.usage_current.delete(sid);
      facts.open_turns.set(sid, Math.max(0, open - 1));
      if (sid === facts.implement_session) {
        facts.verdict_stale = true;
        facts.implement_turn = turn;
        if (turn.counted && facts.stage_prompts > 0) {
          facts.stage_turns_ended += 1;
          facts.stage_turn = turn;
        }
        if (!turn.counted) newWork(facts);
      }
      break;
    }
    case "usage.updated": {
      if (sid === null) break;
      // An agent can report tokens in a turn and the cost only at its end. What it cost before stays spent.
      const cost = event.usage.cost_usd_estimate ?? facts.usage.get(sid)?.cost_usd_estimate;
      facts.usage.set(sid, cost === undefined ? event.usage : { ...event.usage, cost_usd_estimate: cost });
      // Without a cost the turn is not accounted for yet.
      if (event.usage.cost_usd_estimate !== undefined || event.usage.incomplete === true) facts.usage_current.add(sid);
      break;
    }
    case "policy.denied": {
      const denial: Facts["denials"][number] = { name: event.name, reason: event.reason };
      if (facts.stage?.open === true) denial.stage = facts.stage.stage;
      facts.denials.push(denial);
      break;
    }
    case "gate.finished": {
      const result = GateResult.parse(event);
      const round = roundOf(facts, event.round);
      round.results = [...round.results.filter((r) => r.gate_id !== result.gate_id || r.repo !== result.repo), result];
      break;
    }
    case "diff.captured": {
      const round = roundOf(facts, event.round);
      if (event.repo !== undefined) round.diffs = [...round.diffs.filter((d) => d.repo !== event.repo), event];
      else round.diff = event;
      const found = findCredentials(event.patch);
      if (found.length > 0) facts.credential_scans.push({ capture: event, found });
      if (event.round > 0) {
        if (event.repo === undefined) {
          facts.capture = event;
          facts.capture_at = at;
          compareWithFix(facts);
        }
        facts.uncaptured_work = false;
        facts.verdict_stale = true;
      }
      break;
    }
    case "gates.finished":
      roundOf(facts, event.round).finished = event;
      facts.gates_configured = event.configured;
      if (event.round === 0) {
        const merge = mergedBase(facts);
        if (merge !== undefined) merge.baseline = baselineFailed(facts.rounds.get(0)) ? "failed" : "ran";
      }
      if (event.round > 0 && event.repos !== undefined) {
        facts.last_capture = event;
        facts.last_capture_at = at;
        compareWithFix(facts);
        facts.verdict_stale = true;
        // A round in which no repo changed has no diff.captured, and is a capture all the same.
        if (!implementWorkedInStage(facts)) facts.uncaptured_work = false;
      }
      break;
    case "gates.verdict":
      roundOf(facts, event.round).verdict = event;
      facts.verdict = event;
      facts.verdict_stale = false;
      mergedBase(facts)?.rounds.push({ round: event.round, passed: event.passed });
      break;
    case "delivery.finished": {
      // Only a command of the server can have a delivery: a runner's claim at another time is not one. After the end of the
      // stage only the first result that names the last command counts, as knowledge.
      const { attempt, stage } = facts;
      if (attempt === undefined) break;
      const open = deliverOpen(facts);
      if (event.command_id !== deliveryCommandId(envelope.run_id, facts.deliver_attempts) && (!open || event.command_id !== undefined)) break;
      if (!open && attempt.result !== undefined) break;
      // Else new work started since.
      const current = stage?.stage === "deliver";
      // The link is the runner's text: it counts only as a change request of the run's own project, or as an
      // unchecked claim when the server cannot check a link of this run at all.
      const { link, judged } = deliveryLink(facts.delivery_claims, event.pr_url, event.repo);
      if (judged || event.pr_url === undefined) facts.unjudged_links.delete(event.repo ?? "");
      else facts.unjudged_links.add(event.repo ?? "");
      const delivered = { ...event };
      delete delivered.pr_url;
      const kept = judged ? link : event.pr_url;
      if (kept !== undefined) delivered.pr_url = kept;
      if (judged && event.pr_url !== undefined && link === undefined) facts.refused_links.add(event.repo ?? "");
      else facts.refused_links.delete(event.repo ?? "");
      if (delivered.repo !== undefined) {
        const repo = delivered.repo;
        facts.repo_deliveries.set(repo, delivered);
        attempt.repos.set(repo, delivered);
        if (current) facts.stage_repo_deliveries.set(repo, delivered);
        const act = delivered.stopped === undefined || !attempt.automatic ? undefined : stopAct(delivered.stopped);
        if (act !== undefined) actedOn(facts, act, repo);
        if (delivered.ok) facts.repo_opened.set(repo, delivered);
        // A person approved it, so the runner looked for an open one.
        if (delivered.ok && !attempt.automatic) facts.repo_acts.delete(repo);
        const approved = deliveredTrees(facts).find((t) => t.repo === repo)?.tree;
        if (approved !== undefined) facts.repo_delivered_trees.set(repo, approved);
        else facts.repo_delivered_trees.delete(repo);
        // A failure at the change request comes after the push of the commit.
        if (delivered.ok || delivered.failed_step === "pr") facts.pushed_repos.add(repo);
        if (delivered.ok && delivered.pr_url !== undefined) facts.change_requests.set(repo, delivered.pr_url);
        notePushed(facts, delivered, approved, envelope.ts);
        break;
      }
      attempt.result = delivered;
      if (delivered.ok) facts.delivered_title = facts.delivery_title;
      if (!open || (facts.state !== undefined && isFinalRunState(facts.state))) attempt.late_at = envelope.ts;
      // Nothing was touched when the commit message was refused.
      if (delivered.failed_at !== "commit_msg" && facts.workspace?.repos !== undefined && deliveredTrees(facts).some(({ repo }) => !attempt.repos.has(repo))) facts.result_missing = true;
      if (delivered.last_attempt !== undefined) {
        // The runner knows deliveries that the server does not, as after a restore from a backup.
        facts.result_missing = true;
        facts.last_attempt = Math.max(facts.last_attempt, delivered.last_attempt);
      }
      if (current) facts.delivery = delivered;
      facts.stage_delivery = delivered;
      if (facts.workspace?.repos === undefined) notePushed(facts, delivered, facts.delivered_tree, envelope.ts);
      else if (delivered.ok) facts.push.error = undefined;
      if (delivered.stopped !== undefined && attempt.automatic) facts.acted_on_forge = stopAct(delivered.stopped) ?? facts.acted_on_forge;
      if (delivered.ok && facts.workspace?.repos === undefined) facts.opened = delivered;
      else if (delivered.stopped !== undefined && facts.stage_earlier !== undefined) {
        const commit_sha = facts.stage_earlier.commit_sha ?? "";
        facts.delivery_stop = { commit_sha, answer: delivered.stopped };
        facts.delivery = facts.stage_earlier;
        const at = facts.earlier_merges.findLastIndex((merge) => merge.commit === commit_sha);
        if (at >= 0) facts.merge = facts.earlier_merges.splice(at, 1)[0];
        if (facts.merge?.late_at !== undefined) facts.merge.late_told = true;
      }
      break;
    }
    case "branch.push_requested":
      acted("push_branch");
      Object.assign(facts.push, { requests: facts.push.requests + 1, last: event, answered: false, unknown: false, error: undefined });
      break;
    case "branch.pushed": {
      const { last } = facts.push;
      // A result that comes late still says what is on the remote.
      if (last === undefined || event.command_id !== last.command_id) break;
      if (event.last_attempt !== undefined) facts.push.requests = Math.max(facts.push.requests, event.last_attempt);
      for (const { repo, tree, ok, commit_sha } of event.repos) {
        if (!ok || commit_sha === undefined || !last.trees.some((t) => t.repo === repo && t.tree === tree)) continue;
        facts.push.pushed.set(repo ?? "", { tree, commit_sha, at: envelope.ts });
        if (repo !== undefined) facts.pushed_repos.add(repo);
      }
      facts.push.answered = true;
      facts.push.unknown = false;
      facts.push.error = event.ok ? undefined : (event.error ?? event.repos.find((r) => r.error !== undefined)?.error ?? "no reason given");
      break;
    }
    case "merge.requested":
      // The merge of a revert is no part of the delivery (revert.ts).
      if (facts.merge === undefined || event.kind !== "delivery") break;
      facts.merge.request = event;
      facts.merge.requested_at = envelope.ts;
      facts.merge.first_requested_at ??= envelope.ts;
      if (facts.merge.queued !== undefined) facts.merge.queued.behind = undefined;
      facts.turn_since ??= envelope.ts;
      if (facts.turn_paused_at !== undefined) facts.turn_paused_ms += Date.parse(envelope.ts) - Date.parse(facts.turn_paused_at);
      facts.turn_paused_at = undefined;
      facts.merge.paused_before ??= facts.turn_paused_ms;
      facts.merge.requests += 1;
      facts.merge.answer = undefined;
      break;
    case "merge.queued":
      if (facts.merge !== undefined && event.kind === "delivery") {
        facts.merge.queued = { behind: event.behind, at: envelope.ts };
        if (facts.turn_since !== undefined) facts.turn_paused_at ??= envelope.ts;
      }
      break;
    case "merge.finished": {
      // Only the first answer to the last command of a merge. New work can have come since that command.
      const merge = [...facts.earlier_merges, facts.merge].find((m) => m?.request !== undefined && m.request.command_id === event.command_id);
      if (merge?.request === undefined || merge.answer !== undefined) break;
      merge.answer = event;
      merge.request.repos.forEach((target, i) => {
        const entry = event.repos.find((read) => read.repo.toLowerCase() === target.repo.toLowerCase() && read.commit_sha === target.commit_sha);
        const read = entry === undefined ? undefined : forgeRead(entry, merge.requested_at ?? merge.since);
        if (read !== undefined) (merge.forge_reads ??= [])[i] = read ?? undefined;
      });
      facts.merge_attempts = Math.max(facts.merge_attempts, event.last_attempt ?? 0);
      if (facts.state !== "merging" || merge !== facts.merge) merge.late_at = envelope.ts;
      for (const read of event.repos) {
        const act = read.state === "refused" ? forgeAct(read) : undefined;
        if (act !== undefined) actedOn(facts, act, merge.repos?.[merge.request.repos.findIndex((target) => target.repo.toLowerCase() === read.repo.toLowerCase())]?.repo);
      }
      event.repos.forEach((read, i) => {
        if (read.rules_unreadable !== true && (read.protection === undefined || read.protection.state === "protected")) return;
        if (merge.repos === undefined && i > 0) return;
        merge.no_independent_check = true;
        const of = merge.repos?.[merge.request?.repos.findIndex((target) => target.repo.toLowerCase() === read.repo.toLowerCase()) ?? -1];
        if (of !== undefined) of.no_independent_check = true;
      });
      break;
    }
    case "base_merge.requested":
      facts.base_merge = { request: event, answer: undefined, requested_at: envelope.ts, answered_at: undefined, before: undefined, delivered_paths: (facts.capture?.files ?? []).flatMap((f) => [f.path, ...(f.old_path === undefined ? [] : [f.old_path])]), baseline: undefined, sent_on: false, rounds: [], decision: undefined };
      facts.base_merges.push(facts.base_merge);
      break;
    case "base.merged": {
      // Only the first answer to the last command. It counts in every state of the run: the clone of the runner is then
      // on the new base, whatever a person did meanwhile.
      const merge = facts.base_merges.at(-1);
      if (merge === undefined || merge.answer !== undefined || event.command_id !== merge.request.command_id) break;
      merge.answer = event;
      merge.answered_at = envelope.ts;
      if (!event.ok) {
        // The change request the base merge was for is that of the last delivery.
        if (event.stopped !== undefined && facts.delivery?.commit_sha === event.commit_sha) {
          facts.delivery_stop = { commit_sha: event.commit_sha, answer: event.stopped };
          facts.acted_on_forge = stopAct(event.stopped) ?? facts.acted_on_forge;
        }
        break;
      }
      merge.before = { baseline: facts.rounds.get(0), capture: facts.capture, capture_at: facts.capture_at, verdict_stale: facts.verdict_stale, decision: facts.decision, review: facts.review, review_problem: facts.review_problem, blockers: facts.blockers };
      // The captured change, its checks and the decision were about the old base. Until the next gate round there is
      // nothing that a person or the server could deliver.
      facts.capture = undefined;
      facts.capture_at = undefined;
      facts.rounds.delete(0);
      facts.verdict_stale = true;
      facts.decision = undefined;
      facts.review = undefined;
      facts.review_problem = undefined;
      facts.blockers = [];
      facts.review_fix_open = false;
      break;
    }
    case "ticket.commented":
      // A comment that was written stays the answer: a later failure (a replay, a repeated command) does not undo it.
      // A failure that may have written the comment stays unsure: a later sure failure does not allow a retry.
      if (event.ok || facts.ticket_comment?.ok !== true) {
        const unsure = facts.ticket_comment !== undefined && !facts.ticket_comment.ok && facts.ticket_comment.not_written !== true;
        facts.ticket_comment = { ...event };
        if (unsure) delete facts.ticket_comment.not_written;
      }
      break;
    case "plan.requested":
      facts.failed_start = undefined;
      facts.plan = foldPlan(facts.plan, event);
      // A repeated request of a session that never started keeps the one to go on from.
      facts.plan_resume = facts.plan_session ?? facts.plan_resume;
      facts.plan_session = null;
      break;
    case "plan.proposed":
      facts.plan = foldPlan(facts.plan, event);
      break;
    case "plan.decided":
      facts.plan = foldPlan(facts.plan, event);
      if (event.decision !== "change") facts.plan_decided_at = envelope.ts;
      // As an evaluation: the person sends the run on, so an earlier stop that no runner carried out is over.
      facts.stop_requested = false;
      break;
    case "stage.started": {
      const afterReview = event.stage === "fix" && facts.last_ended?.stage === "review";
      facts.stage = { stage: event.stage, round: event.round, open: true, after_review: afterReview, request_text: undefined, message: event.message, after_cost_limit: event.after_cost_limit === true, automatic: event.stage === "deliver" && event.automatic === true };
      facts.stage_earlier = facts.stage.automatic ? facts.opened : undefined;
      facts.stage_repo_earlier = new Map(facts.stage.automatic ? facts.repo_opened : []);
      if (facts.stage.automatic || event.stage === "implement" || event.stage === "fix") {
        facts.delivery_stop = undefined;
        if (facts.merge !== undefined) facts.earlier_merges.push(facts.merge);
        facts.merge = undefined;
      }
      if (facts.stage.automatic) facts.automatic_trees = facts.decision?.trees;
      if (event.stage === "deliver") facts.delivery_title = event.title;
      if (event.stage === "deliver") facts.delivered_tree = facts.stage.automatic ? facts.decision?.tree : facts.evaluations.findLast((e) => e.decision === "approve")?.tree;
      facts.turns = [];
      facts.lost_sessions = new Map();
      facts.failed_start = undefined;
      facts.lost_turns = new Set();
      facts.stage_delivery = undefined;
      facts.stage_repo_deliveries = new Map();
      facts.stage_prompts = 0;
      facts.stage_turns_ended = 0;
      facts.stage_turn = undefined;
      facts.decision_due = event.stage === "evaluate" && event.decide_delivery === true;
      facts.decided_in_stage = false;
      // Only planning starts a prepare stage with this: a person raised the limit.
      if (event.stage === "prepare" && event.after_cost_limit === true) facts.stop_requested = false;
      // The first implement stage follows the baseline; every later one was started by a person.
      if (event.stage === "implement" && facts.implement_rounds > 0) {
        acted("implement_again");
        facts.stop_requested = false;
      }
      // The page sends a message to a waiting run this way; the runner reports the prompt as the server's own. A later
      // implement stage that no raised cost limit started had a person's words too, also where the text was not stored.
      const worded = facts.implement_rounds > 0 && event.after_cost_limit !== true && !facts.person_actions.some((a) => a.kind === "request_changes" || a.kind === "message" || a.kind === "decision_answer");
      if (event.stage === "implement" && (event.message !== undefined || worded)) acted("message");
      if (event.stage === "implement") {
        facts.decision = undefined;
        facts.base_merge = undefined;
        facts.turn_since = undefined;
        facts.turn_paused_at = undefined;
        facts.turn_paused_ms = 0;
        const merge = mergedBase(facts);
        if (merge !== undefined) Object.assign(merge, { sent_on: true, decision: undefined });
      }
      if (event.stage === "implement" || event.stage === "fix") {
        facts.delivery = undefined;
        facts.verdict_stale = true;
        // A review is about the change it read; new work makes it a review of something else.
        facts.review = undefined;
        facts.review_problem = undefined;
      }
      if (event.stage === "implement" || event.stage === "review") facts.review_fix_open = false;
      if (event.stage === "implement" && facts.waiting_blockers !== undefined) {
        facts.blockers_sent_to_fix = [...facts.blockers_sent_to_fix, { fix: facts.blockers_sent_to_fix.length + 1, ...facts.waiting_blockers, later_reviews: [], not_sent: true, to_person: true }];
        facts.trees_before_fix.push(undefined);
      }
      if (event.stage === "implement" || event.stage === "fix") facts.waiting_blockers = undefined;
      if (event.stage === "implement") {
        if (facts.implement_rounds > 0 && facts.report !== undefined) {
          facts.acted_on_report = true;
          for (const entry of reportEntries(facts.report)) facts.reports_acted_on.add(entryKey(entry));
        }
        facts.round_spent_from = sumUsage(facts.usage.values())?.cost_usd_estimate ?? 0;
        facts.implement_rounds += 1;
        facts.fix_rounds = 0;
        facts.review_fixes = 0;
        facts.stage.request_text = facts.pending_request;
        if (event.message !== undefined) facts.person_requests = [...facts.person_requests, event.message];
        facts.pending_request = undefined;
      } else if (event.stage === "fix") {
        if (afterReview) {
          facts.review_fixes += 1;
          if (facts.blockers.length > 0) {
            facts.blockers_sent_to_fix.push({ fix: facts.blockers_sent_to_fix.length + 1, review: facts.review_starts, blockers: facts.blockers, later_reviews: [] });
            facts.trees_before_fix.push(facts.uncaptured_work ? undefined : capturedTrees(facts));
            facts.review_fix_open = true;
          }
        } else facts.fix_rounds += 1;
      } else if (event.stage === "review") {
        facts.review_starts += 1;
      } else if (event.stage === "gates") {
        facts.gate_round = event.round ?? facts.gate_round + 1;
        facts.gates_started_at.set(facts.gate_round, at);
        if (facts.review_fix_open) setSameTree(facts, lastFix(facts), undefined);
      } else if (event.stage === "deliver") {
        facts.deliver_attempts = nextDelivery(facts);
        facts.result_missing ||= facts.attempt !== undefined && facts.attempt.result === undefined;
        facts.attempt = { automatic: facts.stage.automatic, repos: new Map(), result: undefined };
      }
      break;
    }
    case "stage.ended":
      if (facts.stage?.stage === event.stage) facts.stage.open = false;
      facts.last_ended = event;
      break;
    case "report.parsed":
      if (event.report !== undefined) {
        facts.report = event.report;
        facts.report_count += 1;
        const texts = new Set<string>();
        for (const text of event.report.open_decisions.map(choiceText)) (texts.has(text) ? facts.repeated_choices : texts).add(text);
      }
      facts.report_problem = event.problem;
      facts.report_problem_stage = event.problem === undefined ? undefined : facts.stage?.stage;
      break;
    case "review.parsed": {
      const review = event.unused_review ?? facts.review_starts;
      // A review stage that got no valid report used nothing. An older server stored only that.
      const used = event.review !== undefined || event.unused_review !== undefined;
      for (const said of facts.review_reports.values()) if (used && said.review === review) Object.assign(said, { text: undefined, blocker_named: false, read: true });
      if (event.review !== undefined && (event.unused_review === undefined || event.blockers.length > 0)) {
        facts.reviews_read = [...facts.reviews_read, { review, blockers: event.blockers.length }].sort((a, b) => a.review - b.review);
        facts.blockers_sent_to_fix = facts.blockers_sent_to_fix.map((sent) => ({ ...sent, later_reviews: laterReviews(facts, sent.review) }));
      }
      if (event.unused_review !== undefined) {
        if (event.review !== undefined && event.blockers.length === 0) break;
        const unreadable = event.review === undefined ? { unreadable: true as const } : {};
        facts.blockers_sent_to_fix = [...facts.blockers_sent_to_fix, { fix: facts.blockers_sent_to_fix.length + 1, review, blockers: event.blockers, later_reviews: laterReviews(facts, review), not_sent: true, ...unreadable }];
        facts.trees_before_fix.push(undefined);
        break;
      }
      if (event.review !== undefined) facts.review = event.review;
      facts.review_problem = event.problem;
      facts.blockers = event.blockers;
      facts.waiting_blockers = event.blockers.length > 0 ? { review, blockers: event.blockers } : undefined;
      break;
    }
    case "evaluation.recorded":
      acted(event.decision);
      if (event.decision !== "discard") facts.stop_requested = false;
      facts.evaluations.push(event);
      if (event.decision === "approve") facts.automatic_trees = undefined;
      facts.pending_request = event.decision === "request_changes" ? event.text : undefined;
      if (facts.pending_request !== undefined) facts.person_requests = [...facts.person_requests, facts.pending_request];
      if (event.decision !== "approve") facts.decision = undefined;
      if (event.decision === "use_local_copy") facts.local_copy = true;
      if (event.decision === "use_remote_branch") facts.branch_choice = { ...facts.branch_choice, from_remote: true };
      if (event.decision === "use_other_branch" && event.branch !== undefined) facts.branch_choice = { from_remote: false, branch: event.branch };
      if (event.decision === "use_local_copy" || event.decision === "use_remote_branch" || event.decision === "use_other_branch") {
        facts.start_decisions += 1;
        facts.start_machine = envelope.machine_id;
      }
      break;
    case "decision.answered": {
      acted("decision_answer");
      facts.answered_since_decision = true;
      const line = answerLine(event, equalEntries(facts, event));
      facts.person_requests = [...facts.person_requests, line];
      const entry = event.report === facts.report_count ? reportEntries(facts.report)[event.entry] : undefined;
      facts.answers.push({ ...event, at: envelope.ts, line, said: facts.person_requests.length, ...(entry === undefined ? {} : { key: entryKey(entry) }) });
      if (event.answer === "change") facts.pending_request = facts.pending_request === undefined ? line : `${facts.pending_request}\n\n${line}`;
      break;
    }
    case "run.stop_requested":
      acted("stop");
      facts.stop_requested = true;
      break;
    case "memory.served":
      facts.memory_served.push(event);
      if (event.via === "tool" && sid !== null) facts.memory_queries.set(sid, (facts.memory_queries.get(sid) ?? 0) + 1);
      break;
    case "constraints.fixed":
      facts.constraints ??= event;
      facts.constraints_at ??= envelope.ts;
      break;
    case "delivery.decided": {
      facts.answered_since_decision = false;
      facts.decision = event;
      facts.decided_in_stage = true;
      const merge = mergedBase(facts);
      if (merge !== undefined) merge.decision = isAutomaticDecision(event) ? "auto" : "person";
      break;
    }
    case "cost_limit.changed":
      acted("cost_limit");
      for (const live of overBudget(facts, event.to, event.from)) facts.old_budget.add(live);
      // The budget each session started under, also of an ended one: it counts when its cost is not known.
      for (const started of facts.session_others.keys()) if (!facts.session_budget.has(started)) facts.session_budget.set(started, event.from);
      facts.cost_limit = event.to;
      break;
    case "run.state_changed":
      if (event.state === "merging") {
        facts.merge_attempts += 1;
        facts.merge = {
          commit: facts.delivery?.commit_sha ?? "",
          tree: facts.decision?.tree,
          pr_url: facts.delivery?.pr_url,
          method: facts.decision?.policy?.limits[0]?.merge_method ?? "merge",
          since: envelope.ts,
          ended_at: undefined,
          request: undefined,
          requested_at: undefined,
          requests: 0,
          answer: undefined,
          no_independent_check: facts.decision?.forge_protection !== "protected",
        };
        if (facts.automatic_trees !== undefined) Object.assign(facts.merge, { commit: "", tree: undefined, repos: mergeRepos(facts, facts.automatic_trees) });
      } else if (facts.merge !== undefined) facts.merge.ended_at ??= envelope.ts;
      facts.state = event.state;
      // Events stored before `cause` existed: the reason the pipeline gave for its cost stop.
      facts.cost_stopped =
        event.state === "needs_attention" && (event.cause === "cost_limit" || (event.cause === undefined && event.reason?.startsWith(COST_STOP_REASON) === true));
      if (facts.cost_stopped) facts.cost_stops += 1;
      // Events stored before `cause` existed: the runner's refusal text, before any workspace was prepared.
      facts.base_stopped =
        event.state === "needs_attention" &&
        (event.cause === "base_not_fetched" ||
          (event.cause === undefined && facts.workspace === undefined && event.reason?.startsWith("could not fetch ") === true && event.reason.endsWith(BASE_NOT_FETCHED_HINT)));
      facts.remote_stopped = event.state === "needs_attention" && event.cause === "remote_branch_found";
      facts.attention_reason = event.state === "needs_attention" ? event.reason : undefined;
      break;
    default:
      break;
  }
}

// The start of the attention reason of a run the pipeline stopped at its cost limit.
export const COST_STOP_REASON = "the cost limit of $";

export const costStopReason = (max: number): string => `${COST_STOP_REASON}${max.toFixed(2)} is reached`;

// Live sessions, not yet ended for a raise, whose own budget is below `to`. `from`: the limit before the change.
export function overBudget(facts: Facts, to: number, from: number | undefined): string[] {
  return [...facts.live].filter((sid) => {
    if (facts.old_budget.has(sid)) return false;
    const budget = facts.session_budget.has(sid) ? facts.session_budget.get(sid) : from;
    return budget !== undefined && to > budget;
  });
}

const laterReviews = (facts: Facts, review: number): Facts["reviews_read"] => facts.reviews_read.filter((read) => read.review > review);

const lastFix = (facts: Facts): number => facts.blockers_sent_to_fix.findLastIndex((sent) => sent.not_sent !== true);

/**
 * The reviews whose report no stage will read any more: all but the one that the open review stage waits for. A review
 * that ended well without a report is one too; a review that was stopped before it reported anything is not.
 */
export function unusedReviews(facts: Facts, running: boolean): ReviewText[] {
  const waiting = running && facts.stage?.stage === "review" && facts.stage.open ? facts.review_session : null;
  return [...facts.review_reports].flatMap(([sid, said]) => (sid !== waiting && mayHoldBlocker(said) ? [said] : []));
}

// undefined: a part of the last capture is not known.
function capturedTrees(facts: Facts): { repo: string; tree: string }[] | undefined {
  if (facts.last_capture !== undefined) return facts.last_capture.repos?.every((r) => r.tree !== undefined) === true ? lastCaptureTrees(facts) : undefined;
  return facts.capture?.tree === undefined ? undefined : [{ repo: "", tree: facts.capture.tree }];
}

// Every entry, for the whole run: later work can bring back the change that an earlier review blocked. Only the entry of
// the open fix round can learn that the tree changed.
function compareWithFix(facts: Facts): void {
  const now = capturedTrees(facts);
  facts.trees_before_fix.forEach((before, i) => {
    if (before === undefined) return;
    const same = now === undefined ? undefined : sameRepoTrees(before, now);
    if (same === true || (facts.review_fix_open && i === lastFix(facts))) setSameTree(facts, i, same);
  });
}

// undefined: not known, for example while a new round has captured nothing yet. true stays: later work does not show
// that the blocker was read.
function setSameTree(facts: Facts, index: number, same: boolean | undefined): void {
  facts.blockers_sent_to_fix = facts.blockers_sent_to_fix.map((entry, i) => {
    if (i !== index || entry.same_tree === true) return entry;
    const sent = { ...entry };
    delete sent.same_tree;
    return same === undefined ? sent : { ...sent, same_tree: same };
  });
}

function newWork(facts: Facts): void {
  facts.verdict_stale = true;
  if (hasCapture(facts)) facts.uncaptured_work = true;
}

export const hasCapture = (facts: Facts): boolean => facts.capture !== undefined || facts.last_capture !== undefined;

// After a push that a person asked for, a delivery says newer things about the branch.
function notePushed(facts: Facts, { repo, ok, commit_sha, failed_step }: EventOf<"delivery.finished">, tree: string | undefined, at: string): void {
  if (facts.push.last === undefined || (!ok && failed_step !== "pr")) return;
  if (commit_sha !== undefined && tree !== undefined) facts.push.pushed.set(repo ?? "", { tree, commit_sha, at });
  if (repo === undefined) facts.push.error = undefined;
}

// Workspace runs: repos that new work dropped from the change after their branch was pushed and before any change
// request was opened. Nothing deletes such a branch.
export const branchesWithoutChangeRequest = (facts: Facts): string[] => {
  const changed = new Set(lastCaptureTrees(facts).map((t) => t.repo));
  return [...facts.pushed_repos].filter((repo) => !changed.has(repo) && !facts.change_requests.has(repo));
};

// Workspace runs: the trees of the last delivery, decided by the server or approved by a person.
export const deliveredTrees = (facts: Facts): readonly { repo: string; tree: string }[] => facts.automatic_trees ?? facts.evaluations.findLast((e) => e.decision === "approve")?.trees ?? [];

function mergeRepos(facts: Facts, trees: readonly { repo: string; tree: string }[]): MergeRepoFacts[] {
  return inCloneOrder(facts, trees).map(({ repo, tree }) => ({
    repo,
    tree,
    commit: facts.stage_repo_deliveries.get(repo)?.commit_sha ?? "",
    pr_url: facts.stage_repo_deliveries.get(repo)?.pr_url,
    method: facts.decision?.policy?.limits.find((l) => l.repo === repo)?.merge_method ?? "merge",
    no_independent_check: facts.decision?.forge_protection_claims?.find((c) => c.repo === repo)?.state !== "protected",
  }));
}

export function inCloneOrder<T extends { repo: string }>(facts: Facts, list: readonly T[]): T[] {
  const order = (facts.workspace?.repos ?? []).map((repo) => repo.repo);
  return [...list].sort((a, b) => order.indexOf(a.repo) - order.indexOf(b.repo));
}

// Workspace runs: the tree of every repo of the last capture that has one.
export const lastCaptureTrees = (facts: Facts): { repo: string; tree: string }[] =>
  (facts.last_capture?.repos ?? []).flatMap((entry) => (entry.tree === undefined ? [] : [{ repo: entry.repo, tree: entry.tree }]));

export const implementTurnOpen = (facts: Facts): boolean =>
  facts.implement_session !== null && (facts.open_turns.get(facts.implement_session) ?? 0) > 0;

/**
 * undefined: no gate round was judged yet. true only when the last verdict passed, nothing new happened after it,
 * and it is about the tree of the last capture.
 */
// An implement or fix stage is complete when every prompt it sent has a counted turn that ended.
export const stageTurnsDone = (facts: Facts): boolean => facts.stage_prompts > 0 && facts.stage_turns_ended >= facts.stage_prompts;

// The implement session worked in the open stage: it got a prompt or ended a turn. In a gates or review stage
// that means the workspace may differ from what the round judges.
export const implementWorkedInStage = (facts: Facts): boolean =>
  facts.stage_prompts > 0 || facts.turns.some((t) => t.session_id === facts.implement_session);

export function gatesPassed(facts: Facts): boolean | undefined {
  const verdict = facts.verdict;
  if (verdict === undefined) return undefined;
  if (verdict.trees !== undefined) return verdict.passed && !facts.verdict_stale && facts.last_capture?.round === verdict.round && sameRepoTrees(verdict.trees, lastCaptureTrees(facts));
  return verdict.passed && !facts.verdict_stale && verdict.tree === facts.capture?.tree;
}

/**
 * Workspace runs: why a repo of a gate round got no gate, when a setup command failed, the base copy for its
 * baseline could not be made, or a captured repo with gates has no gate result. `setup` and `results` are of that round.
 */
export function roundSetupError(entry: RoundRepo, setup: readonly EventOf<"setup.finished">[], results: readonly GateResult[]): string | undefined {
  if (entry.base_copy_error !== undefined) return entry.base_copy_error;
  const failed = setup.find((s) => s.repo === entry.repo && !s.ok);
  if (failed === undefined) {
    const none = entry.configured && entry.tree !== undefined && entry.capture_error === undefined && !results.some((r) => r.repo === entry.repo);
    return none ? "no gate result of the repo arrived" : undefined;
  }
  return `the setup command \`${failed.cmd}\` failed with exit code ${failed.exit_code ?? "none"} in ${failed.baseline === true ? "the base copy" : "the clone"}`;
}

// The person actions and the capture of the decided round, as the delivery decision compares them.
export function personFacts(run: { workspace?: string | undefined }, facts: Facts): DecisionPerson {
  const workspace = run.workspace !== undefined;
  const round = workspace ? facts.last_capture?.round : facts.capture?.round;
  const capturedAt = workspace ? facts.last_capture_at : facts.capture_at;
  return {
    actions: facts.person_actions,
    pending_request: facts.pending_request !== undefined,
    capture: round === undefined ? undefined : { round, started_at: facts.gates_started_at.get(round), captured_at: capturedAt },
  };
}

export function deriveFacts(events: readonly EventEnvelope[]): Facts {
  const facts = emptyFacts();
  for (const envelope of events) foldFacts(facts, envelope);
  return facts;
}

export function sumUsage(all: Iterable<Usage>): Usage | undefined {
  let total: Usage | undefined;
  for (const usage of all) {
    const next: Usage = {
      input_tokens: (total?.input_tokens ?? 0) + usage.input_tokens,
      output_tokens: (total?.output_tokens ?? 0) + usage.output_tokens,
      cache_read_tokens: (total?.cache_read_tokens ?? 0) + usage.cache_read_tokens,
      cache_creation_tokens: (total?.cache_creation_tokens ?? 0) + usage.cache_creation_tokens,
    };
    if (total?.cost_usd_estimate !== undefined || usage.cost_usd_estimate !== undefined) {
      next.cost_usd_estimate = (total?.cost_usd_estimate ?? 0) + (usage.cost_usd_estimate ?? 0);
    }
    if (total?.incomplete === true || usage.incomplete === true) next.incomplete = true;
    total = next;
  }
  return total;
}
