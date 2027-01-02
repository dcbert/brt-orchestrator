import { KeptChange } from "../runs/typed-task.ts";
import { z } from "zod";
import { RepoRemote } from "../delivery/forge-project.ts";
import { FORGE_PROJECT_PATTERN, ForgeName, Id, PROTOCOL_VERSION, RepoAlias, RepoTrees, RunKind, RunState, TicketKey, Timestamp, Usage, WorkspaceName } from "../models.ts";
import { AutoDeliveryActor, DeliveryDecision, DeliveryLookNote } from "../delivery/auto-delivery.ts";
import { FixedConstraint } from "../runs/constraints.ts";
import { MEMORY_LIMITS, MemoryNodeId } from "../memory/memory.ts";
import { MERGE_LIMITS, MergeCommandId, MergeKind, MergeRepoResult, MergeState, MergeTarget } from "../delivery/merge.ts";
import { PushedRepo, PushedTree, TryCommands } from "../delivery/branch-push.ts";
import { RevertFinished, RevertHeld, RevertRequested } from "../delivery/revert.ts";
import { Plan, PlanAnswer, PlanDecision } from "../runs/plan-step.ts";
import { DeliveryStop } from "../delivery/earlier-delivery.ts";
import { BaseMergeCarry, BaseMergeResult, BaseMergeTarget } from "../delivery/base-merge.ts";
import { AgentContext, DecisionAnswer, DiffFile, EnvironmentNote, EvaluationDecision, Finding, GateCache, GateNet, GateResult, GateVerdict, RemoteBranch, ReviewReport, SandboxOpened, SessionReport, Stage } from "../runs/pipeline.ts";

const SessionStarted = z.object({
  type: z.literal("session.started"),
  model: z.string(),
  cwd: z.string(),
  permission_mode: z.string(),
  claude_code_version: z.string().optional(),
  // The agent of this session and its version. Absent: Claude, whose version is claude_code_version.
  // Free text, because a newer runner can have an agent that this reader does not know, and the event must be stored.
  agent: z.string().min(1).max(40).optional(),
  agent_version: z.string().optional(),
  // true: the owner of the worker said that the model of this session costs nothing.
  free_model: z.boolean().optional(),
  // The stage this session works for. Absent in prompt runs.
  stage: Stage.optional(),
  // true: the session cannot write files (review).
  read_only: z.boolean().optional(),
});

// The server is about to send session.start in a run with a cost limit: what the session is given, and the command that
// the next session.started of this stage answers. The command itself is not stored.
const SessionRequested = z.object({
  type: z.literal("session.requested"),
  command_id: Id,
  stage: Stage,
  max_cost_usd: z.number().nonnegative(),
});

const TurnOutcome = z.enum(["success", "error", "interrupted", "max_turns", "budget_exceeded"]);

// One per result of Claude Code. The session stays usable for a follow-up message.
const TurnEnded = z.object({
  type: z.literal("turn.ended"),
  outcome: TurnOutcome,
  summary: z.string().optional(),
  // Set by the runner, never from text of the agent: why the turn could not run and what a person does about it.
  problem: z.string().optional(),
  usage: Usage.optional(),
  num_turns: z.number().int().nonnegative().optional(),
  duration_ms: z.number().int().nonnegative().optional(),
});

// The session accepts no more messages: the run was stopped, or the session failed for good.
// closed: the orchestrator ended this session with session.end and the run goes on.
const SessionEnded = z.object({
  type: z.literal("session.ended"),
  outcome: z.enum(["stopped", "error", "closed"]),
  reason: z.string().optional(),
});

// The envelope agent_id of agent.started and agent.ended is the id of the subagent that starts or ends.
const AgentStarted = z.object({
  type: z.literal("agent.started"),
  agent_type: z.string(),
  // null: the parent is the main agent of the session.
  parent_agent_id: Id.nullable(),
  tool_use_id: Id.optional(),
  description: z.string().optional(),
  prompt: z.string().optional(),
});

const AgentEnded = z.object({
  type: z.literal("agent.ended"),
  outcome: z.enum(["completed", "failed", "stopped"]),
  last_message: z.string().optional(),
  // Totals of this subagent alone, when Claude Code reports them.
  usage: Usage.optional(),
  tool_uses: z.number().int().nonnegative().optional(),
  duration_ms: z.number().int().nonnegative().optional(),
  // Size of the subagent's context at its last model call. Not a sum of the tokens it used.
  context_tokens: z.number().int().nonnegative().optional(),
});

const MessageUser = z.object({
  type: z.literal("message.user"),
  text: z.string(),
  source: z.enum(["human", "orchestrator"]),
});

const MessageAssistant = z.object({
  type: z.literal("message.assistant"),
  text: z.string(),
});

const ToolStarted = z.object({
  type: z.literal("tool.started"),
  tool_use_id: Id,
  name: z.string(),
  input: z.unknown(),
});

const ToolFinished = z.object({
  type: z.literal("tool.finished"),
  tool_use_id: Id,
  is_error: z.boolean(),
  output: z.string(),
  truncated: z.boolean().default(false),
});

// The runner refused a tool call. The matching tool.finished, if any, carries the same tool_use_id.
const PolicyDenied = z.object({
  type: z.literal("policy.denied"),
  tool_use_id: Id.optional(),
  name: z.string(),
  reason: z.string(),
});

// Running total of the session, subagents included. turn.ended.usage is the part of one turn.
const UsageUpdated = z.object({
  type: z.literal("usage.updated"),
  usage: Usage,
});

// One clone of a workspace run.
export const PreparedRepo = z.object({
  // Alias of workflow.env. Every `repo` of the later events of the run is one of these.
  repo: RepoAlias,
  // The project on the forge, from REPOS of workflow.env.
  project: z.string().regex(FORGE_PROJECT_PATTERN),
  // The host of the forge for this repo: FORGE_HOST of workflow.env, else the host of the origin URL of the repo.
  // Absent: the default host of the forge.
  forge_host: z.string().optional(),
  // The clone, inside the `path` of the event.
  path: z.string(),
  base_ref: z.string(),
  base_sha: z.string(),
  // false when the remote could not be reached and the base is the local copy of the branch.
  fetched: z.boolean(),
  // Set when `fetched` is false: the git error of the fetch of the base, with logins removed.
  fetch_error: z.string().optional(),
  // What the entry of this repo in gates.json changed in the gate sandbox, for its commands in the clone and in the
  // base copy. Absent: nothing. The sandbox_opened of the event itself is absent in a workspace run.
  sandbox_opened: SandboxOpened.optional(),
  // Ticket runs: the branch of the run on the origin of this repo. Absent: a runner older than the check.
  remote_branch: RemoteBranch.optional(),
  // As workspace.prepared.repo_remote, for this repo. Absent: a runner older than this field; then the project of the
  // repo is unknown, and a person approves the run.
  repo_remote: RepoRemote.optional(),
});
export type PreparedRepo = z.infer<typeof PreparedRepo>;


// The run has its own copy of the repo. Sessions may write inside `path` and nowhere else.
// Workspace runs: one event for the whole run. `path` is the folder that holds all the clones (sessions start there and
// may write inside the clones only), `repo` is the name of the workspace, `base_ref` and `base_sha` are empty,
// `fetched` is true only when every repo was fetched, and `branch` is the branch of every clone.
const WorkspacePrepared = z.object({
  type: z.literal("workspace.prepared"),
  path: z.string(),
  repo: z.string(),
  base_ref: z.string(),
  base_sha: z.string(),
  // false when the remote could not be reached and the base is the local copy of the branch.
  fetched: z.boolean(),
  // Set when `fetched` is false (single-repo runs; a workspace run has it per repo): the git error of the fetch.
  fetch_error: z.string().optional(),
  // Ticket runs: the local branch the runner created at the base commit.
  branch: z.string().optional(),
  // Ticket runs: what the repo's entry in gates.json changed in the gate sandbox. Absent: nothing.
  sandbox_opened: SandboxOpened.optional(),
  // Ticket runs: the forge the run was prepared with (FORGE of workflow.env). Absent: GitHub, also for runners
  // older than this field.
  forge: ForgeName.optional(),
  // Ticket runs on one repo: where the repo is on the forge, as the runner read it while it prepared the clone (the
  // origin the delivery pushes to). The server compares it with the binding of the automatic delivery setting.
  // Absent: a runner older than this field; then the project is unknown.
  repo_remote: RepoRemote.optional(),
  // Ticket runs on one repo: the branch of the run on origin, as prepare found it. Workspace runs have it per repo.
  // Absent: a runner older than the check.
  remote_branch: RemoteBranch.optional(),
  // Workspace runs only: the name of the workspace and every clone of the run, in the order of workflow.env.
  workspace: WorkspaceName.optional(),
  repos: z.array(PreparedRepo).min(1).optional(),
  // The instruction files, skills and agent definitions the sessions of the run get. Absent: a runner older than
  // this field.
  agent_context: AgentContext.optional(),
  // Ticket runs: setup and start of gates.json, to show on the evaluation. Absent: none, or an older runner.
  try_commands: z.array(TryCommands).optional(),
  // Typed tasks on a repo without an origin: the folder of the repo on the worker, so the person can copy it to apply
  // the change to. Absent: the repo has an address.
  local_source: z.string().max(1000).optional(),
  // YYYY-MM-DD of the base commit. Set for a run that starts from the worker's copy of the branch without a fetch.
  base_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

// Above what GitHub, GitLab and Jira allow.
export const MAX_TICKET_TITLE = 1000;

// Runner: the issue of a ticket run, read from the forge before the workspace is prepared.
const TicketFetched = z.object({
  type: z.literal("ticket.fetched"),
  // owner/name on the forge.
  repo: z.string(),
  number: z.number().int().positive(),
  // Cut and not refused: the event of a long title, also a stored one, stays readable.
  title: z.string().transform((title) => title.slice(0, MAX_TICKET_TITLE)),
  body: z.string(),
  labels: z.array(z.string()).default([]),
  url: z.string().optional(),
  // KEY of the ticket code, from the kit's workflow.env (GH in GH-12). For a ticket named by a key it is the
  // project part of the key, and number is its number.
  ticket_key: z.string().default("GH"),
  // Set only when the run's ticket is named by a key, such as PROJ-123. Absent: a GitHub issue number.
  key: TicketKey.optional(),
});

// Runner: one setup command of gates.json finished.
// Workspace runs: setup runs when a repo first changes, so the event names the repo and the gate round it ran in.
const SetupFinished = z.object({
  type: z.literal("setup.finished"),
  repo: RepoAlias.optional(),
  round: z.number().int().positive().optional(),
  // true: it ran in the clean copy of the base commit, for the baseline. Absent: in the clone of the run.
  baseline: z.literal(true).optional(),
  cmd: z.string(),
  ok: z.boolean(),
  exit_code: z.number().int().nullable(),
  duration_ms: z.number().int().nonnegative(),
  output_tail: z.string(),
  // In the gate sandbox: how the step reached the network (setup always has it) and the tool caches.
  gate_net: GateNet.optional(),
  gate_net_fallback: z.boolean().optional(),
  gate_cache: GateCache.optional(),
  gate_allow: z.array(z.string()).optional(),
});

const GateStarted = z.object({
  type: z.literal("gate.started"),
  // Workspace runs: the alias of the repo. Absent: the one repo of the run.
  repo: RepoAlias.optional(),
  gate_id: z.string(),
  round: z.number().int().nonnegative(),
});

const GateFinished = z.object({ type: z.literal("gate.finished"), ...GateResult.shape });

// One repo of a gate round of a workspace run.
export const RoundRepo = z.object({
  repo: RepoAlias,
  // The tree of the diff.captured of this repo and round. Absent only with capture_error.
  tree: z.string().optional(),
  // false: the repo has no entry in gates.json, or an entry with setup commands and no gate.
  configured: z.boolean(),
  changed_during: z.array(z.string()).optional(),
  // The change of this repo could not be captured; no gate ran for it.
  capture_error: z.string().optional(),
  // Set when folders that the baseline gates had made were removed from the clone after its capture: what is hidden
  // since then. It takes the place of `ignored` and `ignored_incomplete` of the diff.captured of this repo.
  ignored_now: z.object({ ignored: z.array(z.string()), ignored_incomplete: z.literal(true).optional() }).optional(),
  // As gates.finished.environments, for this repo.
  environments: z.array(EnvironmentNote).optional(),
  // The base copy for the baseline of this repo could not be made, so no setup and no gate of it ran in this round.
  base_copy_error: z.string().optional(),
  // As gates.finished.gates_hash, for this repo's entry.
  gates_hash: z.string().optional(),
  // As the fields of gates.finished with the same names, for the gates of this repo in this round, its baseline
  // included. Absent: a runner older than these fields, or no gate of the repo ran.
  sandbox_opened: SandboxOpened.optional(),
  gate_sandbox: z.boolean().optional(),
  gate_net: GateNet.optional(),
  gate_net_fallback: z.boolean().optional(),
  gate_cache: GateCache.optional(),
  gate_allow: z.array(z.string()).optional(),
});
export type RoundRepo = z.infer<typeof RoundRepo>;

// Runner: every gate of the round has a gate.finished. Sent also when the repo has no gates.
// Workspace runs: one event closes the round for all repos. `repos` lists every repo that changed (one diff.captured
// each) or could not be captured; it is empty when no repo changed. `configured` is true when at least one of them
// has gates, and `changed_during` is absent.
const GatesFinished = z.object({
  type: z.literal("gates.finished"),
  round: z.number().int().nonnegative(),
  // false: the repo has no entry in gates.json.
  configured: z.boolean(),
  // Round above 0: paths whose content differs from the captured tree after the gates ran (files a gate
  // wrote, for example). They are not part of what is delivered.
  changed_during: z.array(z.string()).optional(),
  // One-repo runs: the Python environments that the gates made in the clone and that changed after the gates of an
  // earlier round, or that could not be compared. Those that did not change are in no list, also not in
  // diff.captured.ignored. Absent: none, or a runner older than this field.
  environments: z.array(EnvironmentNote).optional(),
  repos: z.array(RoundRepo).optional(),
  // Round above 0 of a one-repo run: why the change of the round was not captured, so the round cannot be judged. A
  // refused round (the clone was changed where a guard looks) names the changed paths, never their content.
  capture_error: z.string().optional(),
  // Workspace runs: repos that had no change at the capture of the round and differ from their base commit after
  // the gates ran (a gate of another repo wrote there). They are not in `repos` and nothing of them is delivered.
  touched: z.array(RepoAlias).optional(),
  // Workspace runs: repos whose captured tree equals their base commit while ignore rules that the base does not have
  // hide paths (as in diff.captured.ignored). They have no diff.captured and are not in `repos`.
  unchanged_ignored: z.array(z.object({ repo: RepoAlias, ignored: z.array(z.string()), ignored_incomplete: z.literal(true).optional() })).optional(),
  // One-repo runs: what the repo's entry in gates.json changed in the gate sandbox for the gates of this round, as the
  // sandbox bound it for the gates that ran (folders that passed the check and exist). Empty lists: nothing changed,
  // or no gate sandbox ran (see gate_sandbox). Absent: a runner older than this field or a round in which no gate
  // ran; workspace.prepared then tells.
  sandbox_opened: SandboxOpened.optional(),
  // One-repo runs, set with sandbox_opened: false when the gates of this round ran without the gate sandbox, so with
  // the whole home folder and the network.
  gate_sandbox: z.boolean().optional(),
  // One-repo runs, with gate_sandbox true: how the gates of this round reached the network and the tool caches.
  gate_net: GateNet.optional(),
  gate_net_fallback: z.boolean().optional(),
  gate_cache: GateCache.optional(),
  gate_allow: z.array(z.string()).optional(),
  // One-repo runs: sha256 of the repo's entry in gates.json as the round used it. Absent: no entry, or a runner older
  // than this field.
  gates_hash: z.string().optional(),
});

// Runner: the change of the run against the base commit, taken before each gate round after the baseline.
// New files are included (the runner stages everything first).
// Workspace runs: one event per changed repo, with `repo`; a repo without a change has none.
const DiffCaptured = z.object({
  type: z.literal("diff.captured"),
  repo: RepoAlias.optional(),
  round: z.number().int().nonnegative(),
  base_sha: z.string(),
  files: z.array(DiffFile),
  patch: z.string(),
  // true when the patch was cut at the size limit. `files` is always complete.
  truncated: z.boolean(),
  // Git tree id of the captured change. The gates of the round judge this tree, the human sees its diff,
  // and run.deliver commits exactly this tree. Always set by a runner of this version.
  tree: z.string().optional(),
  // Paths that git ignores now and the ignore rules of the base commit would not: a new rule hides them from the
  // diff, while the gates see them. A folder ends with "/". At most 200; absent when there is none.
  ignored: z.array(z.string()).optional(),
  // true: there are more such paths than `ignored` lists, or the runner could not list them all.
  ignored_incomplete: z.literal(true).optional(),
});

// Runner: result of run.deliver.
// Workspace runs (workspace.deliver): one event with `repo` per repo of the command, then one without `repo` for the
// delivery as a whole. That last one is ok only when every repo has its change request and the change requests link
// to each other; it carries no commit_sha and no pr_url. When the commit message is refused, no repo is touched:
// only the event without `repo` is sent, with failed_step commit_msg.
const DeliveryFinished = z.object({
  type: z.literal("delivery.finished"),
  repo: RepoAlias.optional(),
  ok: z.boolean(),
  branch: z.string(),
  commit_sha: z.string().optional(),
  pr_url: z.string().optional(),
  // Which step failed: commit_msg (the kit hook refused the message), commit, push, pr.
  failed_step: z.enum(["commit_msg", "commit", "push", "pr"]).optional(),
  error: z.string().optional(),
  // Only on the event without `repo` of a failed workspace delivery: what is missing. commit_msg: the kit hook
  // refused the message, nothing was committed; repos: at least one repo failed (its own event says where); links:
  // the change requests exist but do not all list each other; before_push: a repo failed before the push (its commit
  // or the check before the push), so no repo was pushed by this try; ready: every repo is pushed and has its change
  // request, but some are still drafts. The list can grow, so it is a plain string: a reader must treat a value it
  // does not know as a failed delivery and show the text.
  failed_at: z.string().max(40).optional(),
  // Only on the event of one repo of a workspace delivery: true while its change request is a draft. The runner opens
  // the change requests of a workspace run as drafts and marks them ready once every repo is pushed.
  draft: z.boolean().optional(),
  // Only with ok false, for an automatic delivery: what the forge said of the change request. In a workspace delivery on
  // the event of the repo it is about; the other repos are stopped too.
  stopped: DeliveryStop.optional(),
  // The delivery command this is the result of: a result that comes again counts for no other one. Absent: an older
  // runner.
  command_id: Id.optional(),
  // Only with ok, after run.keep: the change is committed in the run clone and written as a patch file. Nothing was
  // pushed, so there is no pr_url.
  kept: KeptChange.optional(),
  // Only with ok false: the runner did nothing, because it has already seen this delivery command of the run (this number)
  // for another change, or a later one. The server counts on above it.
  last_attempt: z.number().int().nonnegative().max(100_000_000).optional(),
});

// Runner: result of ticket.comment, the one comment on the ticket after a delivery. ok false does not change the
// delivery: the run stays delivered.
const TicketCommented = z.object({
  type: z.literal("ticket.commented"),
  ok: z.boolean(),
  // TRACKER of workflow.env when the run was prepared (github when the run record names none).
  tracker: z.string(),
  // How the tracker names the ticket, such as PROJ-123.
  ticket: z.string(),
  // The change request links the comment carries.
  pr_urls: z.array(z.string()).default([]),
  // Link of the comment, when the tracker reports one.
  url: z.string().optional(),
  error: z.string().optional(),
  // Only with ok false: true when the sender knows that no request reached the tracker (twg is not installed or not
  // logged in, the runner refused the command, the run record has no link to write). Absent: the comment may exist.
  not_written: z.boolean().optional(),
});

// Runner: result of change_request.merge, one per command. `repos` has one entry per repo of the command, in its order.
// state: see MERGE_STATES (also refused when some repos were merged before a refusal: their entries say so). The
// runner's claim: the server counts it only for a run in the state merging, as the answer to its last merge.requested.
// command_id: the one of the command, when the command carried it.
const MergeFinished = z.object({
  type: z.literal("merge.finished"),
  command_id: MergeCommandId.optional(),
  kind: MergeKind,
  state: MergeState,
  repos: z.array(MergeRepoResult).min(1).max(MERGE_LIMITS.repos),
  // With the code command_seen: the attempt of the last merge command that the runner knows.
  last_attempt: z.number().int().nonnegative().max(100_000_000).optional(),
});

// Runner: result of run.merge_base, one per command. ok: the base commit is merged into the delivered commit, in the run
// workspace only: nothing is pushed and nothing is merged into the base branch. The runner's claim: the server counts
// only the first answer to the last base_merge.requested of the run.
const BaseMerged = z.object({ type: z.literal("base.merged"), ...BaseMergeResult.shape });

// The events below have origin "orchestrator".

// Who made the server write the event, from the login of the request. Absent: the server itself, or a run stored before
// this field. No stage and no decision reads it, and no runner writes an event that has it (EVENT_WRITERS).
const EventPerson = AutoDeliveryActor;

// Runner: result of run.push_branch, one per command. ok: every repo is pushed. The server writes it with ok false
// when the runner refused the command.
const BranchPushed = z.object({
  type: z.literal("branch.pushed"),
  command_id: Id,
  ok: z.boolean(),
  repos: z.array(PushedRepo).default([]),
  error: z.string().optional(),
  // The highest push number the runner has seen, when it refuses a lower one: a server restored from a backup counts from there.
  last_attempt: z.number().int().nonnegative().max(100_000_000).optional(),
});

// A person asked for the run branch to be pushed before the approval, to try the change. It is an action of a person:
// no delivery of the run is automatic after it. `trees`: what gate round `round` captured.
const BranchPushRequested = z.object({
  type: z.literal("branch.push_requested"),
  command_id: Id,
  round: z.number().int().positive(),
  trees: z.array(PushedTree).min(1),
  by: EventPerson.optional(),
});

const StageStarted = z.object({
  type: z.literal("stage.started"),
  stage: Stage,
  // Fix and gate rounds count from 1.
  round: z.number().int().nonnegative().optional(),
  // implement only: a person raised the cost limit of a run the limit had stopped, and this stage goes on in a new
  // implement session.
  after_cost_limit: z.literal(true).optional(),
  // implement only: the message of a person that started this stage, so that the command can be sent again. The text of
  // request_changes is in evaluation.recorded.
  message: z.string().optional(),
  // evaluate only: the run arrived after a review without blockers, so a delivery.decided follows. Absent on runs
  // stored before it: they get no decision.
  decide_delivery: z.literal(true).optional(),
  // deliver only: the server started the delivery after a decision with the result automatic. No person approved it.
  automatic: z.literal(true).optional(),
  // deliver only: the title of the commit and of the change request in the command. Absent: an older server.
  title: z.string().optional(),
  // Only with `message`: who sent it.
  by: EventPerson.optional(),
});

// The orchestrator is about to send change_request.merge with this id and these targets. Stored before each send of a
// new command; the same command sent again (a restart, a lost answer) stores none.
const MergeRequested = z.object({
  type: z.literal("merge.requested"),
  command_id: MergeCommandId,
  kind: MergeKind,
  // Counts from 1 for each time the run entered merging.
  attempt: z.number().int().positive(),
  repos: z.array(MergeTarget).min(1).max(MERGE_LIMITS.repos),
});

// One merge at a time for each forge project: the merge of this run waits until that of the run `behind` has its
// result. Stored when the wait begins, and again when it waits for another run. repo: the revert of one repo of a
// workspace run.
const MergeQueued = z.object({
  type: z.literal("merge.queued"),
  kind: MergeKind,
  behind: z.string().max(200),
  repo: RepoAlias.optional(),
});

// The base branch moved during an automatic delivery, and the orchestrator is about to send run.merge_base with this id
// and this target. Sent again (a restart, a lost answer), the command has the same id and stores none.
const BaseMergeRequested = z.object({
  type: z.literal("base_merge.requested"),
  command_id: MergeCommandId,
  // Counts from 1 for the run.
  attempt: z.number().int().positive(),
  ...BaseMergeTarget.shape,
  carry: BaseMergeCarry,
});

// A person pressed Stop on a ticket or prompt run whose machine is online. Stored before run.stop is sent, so the stop still counts
// for the automatic delivery when the command never reaches the runner or the server restarts.
// taken_back: a person sent a message to the prompt run after the stop, so the stop counts no more.
const RunStopRequested = z.object({ type: z.literal("run.stop_requested"), taken_back: z.literal(true).optional(), by: EventPerson.optional() });

const StageEnded = z.object({
  type: z.literal("stage.ended"),
  stage: Stage,
  round: z.number().int().nonnegative().optional(),
  outcome: z.enum(["passed", "failed", "skipped"]),
  reason: z.string().optional(),
});

// The orchestrator's decision for a gate round, computed from gate.finished events and the baseline.
const GatesVerdict = z.object({
  type: z.literal("gates.verdict"),
  round: z.number().int().positive(),
  passed: z.boolean(),
  verdicts: z.array(GateVerdict),
  // The tree of diff.captured that this verdict is about.
  tree: z.string().optional(),
  // Workspace runs, instead of `tree`: the tree of every repo that changed in the round.
  trees: RepoTrees.optional(),
});

// Parsed from the last message of the implement session. `problem` is set when no valid block was found.
const ReportParsed = z.object({
  type: z.literal("report.parsed"),
  report: SessionReport.optional(),
  problem: z.string().optional(),
});

const ReviewParsed = z.object({
  type: z.literal("review.parsed"),
  review: ReviewReport.optional(),
  blockers: z.array(Finding).default([]),
  problem: z.string().optional(),
  // The number of a review that decided nothing: its stage was skipped or stopped, or its turn did not end well. Its
  // report is stored so that a blocker in it, or a report that cannot be read, asks a person.
  unused_review: z.number().int().positive().optional(),
});

const EvaluationRecorded = z.object({
  type: z.literal("evaluation.recorded"),
  decision: EvaluationDecision,
  text: z.string().optional(),
  // true: the human approved although the gates did not pass.
  override: z.boolean().default(false),
  // approve: the tree the human approved. run.deliver carries this tree and no other.
  tree: z.string().optional(),
  // approve of a workspace run, instead of `tree`: the approved tree of every changed repo. workspace.deliver
  // carries these trees and no other.
  trees: RepoTrees.optional(),
  // approve: the entries of blockers_sent_to_fix (`fix`) that the person confirmed: every one of the run then.
  confirmed_disputes: z.array(z.number().int().positive()).optional(),
  // use_other_branch: the name the person gave to the run branch.
  branch: z.string().optional(),
  by: EventPerson.optional(),
});

// A person answered one open decision of a report of the run (DecisionEntry has what report and entry count).
const DecisionAnswered = z.object({
  type: z.literal("decision.answered"),
  report: z.number().int().positive(),
  entry: z.number().int().nonnegative(),
  // The text of the entry as the report had it.
  decision: z.string(),
  answer: DecisionAnswer,
  // change only, required there.
  text: z.string().optional(),
  by: EventPerson.optional(),
});

// The plan step. The server is about to send session.start with `plan` under this id. number: the plan it asks for,
// from 1. attempt 2: the answer of the first session could not be used, and `problem` says why.
const PlanRequested = z.object({
  type: z.literal("plan.requested"),
  command_id: Id,
  number: z.number().int().positive(),
  attempt: z.number().int().positive(),
  problem: z.string().optional(),
});

// The plan that waits for a person, or why there is none (problem, with the answer as plain text). Credentials are
// replaced. hash: of this content; a decision names it.
const PlanProposed = z.object({
  type: z.literal("plan.proposed"),
  number: z.number().int().positive(),
  hash: z.string(),
  plan: Plan.optional(),
  problem: z.string().optional(),
  text: z.string().optional(),
});

// A person decided about plan `number`. answers: with approve, one per question of the plan. text: with change.
const PlanDecided = z.object({
  type: z.literal("plan.decided"),
  number: z.number().int().positive(),
  hash: z.string(),
  decision: PlanDecision,
  answers: z.array(PlanAnswer).optional(),
  text: z.string().optional(),
  by: EventPerson.optional(),
});

const RunStateChanged = z.object({
  type: z.literal("run.state_changed"),
  state: RunState,
  reason: z.string().optional(),
  // needs_attention only: what stopped the run, when the orchestrator stopped it for a limit, or base_not_fetched and
  // remote_branch_found when the runner refused run.start with that code. merge_refused: an automatic delivery ended
  // without a merge by the server's step. merge_unconfirmed: the change request is merged in a way the server did not
  // expect, or may be merged.
  cause: z.enum(["cost_limit", "base_not_fetched", "remote_branch_found", "merge_refused", "merge_unconfirmed"]).optional(),
  // Only when the request of a person changed the state at once, such as a stop in the queue.
  by: EventPerson.optional(),
});

// A person changed the cost limit of a ticket run. `from` is absent when the run had no limit.
const CostLimitChanged = z.object({
  type: z.literal("cost_limit.changed"),
  from: z.number().positive().optional(),
  to: z.number().positive(),
  // The cost estimate of the run at that moment.
  spent: z.number().nonnegative(),
  by: EventPerson.optional(),
});

// The orchestrator gave memory nodes to a session: in its prompt, or as the answer to a memory.query (the envelope then
// names the session). Only the ids: the text of a node that is deleted later must not stay in the event store. chars:
// the length of the block in the prompt, or of the nodes in the answer.
const MemoryServed = z.object({
  type: z.literal("memory.served"),
  stage: Stage,
  // review: the number of the review; absent for the other stages.
  round: z.number().int().positive().optional(),
  // tool: a memory.query. node_ids is empty when it found nothing.
  via: z.enum(["prompt", "tool"]),
  // tool, search only: the words the agent searched for, without credentials.
  query: z.string().max(MEMORY_LIMITS.toolQuery).optional(),
  node_ids: z.array(MemoryNodeId),
  chars: z.number().int().nonnegative(),
  // Notes that could have gone in but did not fit the node or character limit. Absent: none.
  left_out: z.number().int().positive().optional(),
});

// The orchestrator fixed the constraint checks of the run, just before its first gate round after a change. Every later
// round uses the same ones. Written only when there is a check, when a check of another repo could be missed (repos), or
// when they could not be read. No words of a node.
const ConstraintsFixed = z.object({
  type: z.literal("constraints.fixed"),
  constraints: z.array(FixedConstraint),
  // Workspace runs: the repos whose checks were read. null: the server does not know the repos of the run. Absent: no
  // repo outside of them has a check, so none can be missed.
  repos: z.array(RepoAlias).nullable().optional(),
  // Set when the checks could not be read: the kind of the error. Each round then has the failed row brt:constraint:unread.
  error: z.string().optional(),
});

// The orchestrator decided whether the run could be delivered without a person, once per arrival at evaluate after a
// review without blockers (stage.started with decide_delivery). shadow true: recorded only; nothing acts on it. shadow
// false: the server ran with BRT_AUTO_DELIVERY=on, and a decision with the result automatic starts the delivery.
const DeliveryDecided = DeliveryDecision.extend({ type: z.literal("delivery.decided") });

// A person marked an automatic delivery as looked at: at most one per run, after the run ended. It is a record only: it
// approves nothing and changes no state. The time is the one of the envelope.
const DeliveryReviewed = z.object({ type: z.literal("delivery.reviewed"), actor: AutoDeliveryActor, note: DeliveryLookNote.optional() });

// The server's count of the events of one type it refused from the runner of the run. Read only with origin
// orchestrator: a runner can write a log too.
export const RefusedCount = z.object({
  type: z.string(),
  count: z.number().int().positive(),
  first_seq: z.number().int().nonnegative(),
  last_seq: z.number().int().nonnegative(),
  first_at: Timestamp,
  last_at: Timestamp,
});
export type RefusedCount = z.infer<typeof RefusedCount>;

// Runner events of the run that the server does not have and the runner cannot send again. Read only with origin
// orchestrator. sessions: the sessions of which the end (ended) or the end of the last turn is among them.
export const LostEvents = z.object({
  count: z.number().int().positive(),
  first_seq: z.number().int().nonnegative(),
  last_seq: z.number().int().nonnegative(),
  sessions: z.array(z.object({ session_id: Id, ended: z.boolean() })).optional(),
});
export type LostEvents = z.infer<typeof LostEvents>;

const Log = z.object({
  type: z.literal("log"),
  level: z.enum(["info", "warn", "error"]),
  message: z.string(),
  refused: RefusedCount.optional(),
  lost: LostEvents.optional(),
  // Workspace runs, from the server only: a machine takes the run. workspace_repos: the aliases that its runner had
  // reported for the workspace (hello.workspace_repos) at that moment. Absent: it had reported none.
  placed: z.object({ workspace_repos: z.array(RepoAlias).optional() }).optional(),
});

export const Event = z.discriminatedUnion("type", [
  SessionStarted,
  SessionRequested,
  SessionEnded,
  TurnEnded,
  AgentStarted,
  AgentEnded,
  MessageUser,
  MessageAssistant,
  ToolStarted,
  ToolFinished,
  UsageUpdated,
  PolicyDenied,
  WorkspacePrepared,
  TicketFetched,
  SetupFinished,
  GateStarted,
  GateFinished,
  GatesFinished,
  DiffCaptured,
  DeliveryFinished,
  BranchPushed,
  BranchPushRequested,
  TicketCommented,
  MergeFinished,
  RevertFinished,
  BaseMerged,
  StageStarted,
  StageEnded,
  GatesVerdict,
  ReportParsed,
  ReviewParsed,
  EvaluationRecorded,
  DecisionAnswered,
  RunStateChanged,
  CostLimitChanged,
  MemoryServed,
  ConstraintsFixed,
  DeliveryDecided,
  DeliveryReviewed,
  MergeRequested,
  MergeQueued,
  RevertRequested,
  RevertHeld,
  BaseMergeRequested,
  RunStopRequested,
  PlanRequested,
  PlanProposed,
  PlanDecided,
  Log,
]);
export type Event = z.infer<typeof Event>;
export type EventType = Event["type"];

export type EventWriter = "runner" | "orchestrator" | "both";

// Who may write each event type, as the code produces them. A runner is less trusted than the server: the server
// refuses from a runner every type it may not write, and facts read these types only with origin orchestrator.
export const EVENT_WRITERS = {
  "session.started": "runner",
  "session.ended": "runner",
  "session.requested": "orchestrator",
  "turn.ended": "runner",
  "agent.started": "runner",
  "agent.ended": "runner",
  "message.user": "runner",
  "message.assistant": "runner",
  "tool.started": "runner",
  "tool.finished": "runner",
  "usage.updated": "runner",
  "policy.denied": "runner",
  "workspace.prepared": "runner",
  "ticket.fetched": "runner",
  "setup.finished": "runner",
  "gate.started": "runner",
  "gate.finished": "runner",
  "gates.finished": "runner",
  "diff.captured": "runner",
  "delivery.finished": "runner",
  // The server records a push that the runner refused.
  "branch.pushed": "both",
  "branch.push_requested": "orchestrator",
  // The server records a comment that the runner refused or could not be asked for.
  "ticket.commented": "both",
  "merge.finished": "runner",
  "revert.finished": "runner",
  "base.merged": "runner",
  "stage.started": "orchestrator",
  "stage.ended": "orchestrator",
  "gates.verdict": "orchestrator",
  "report.parsed": "orchestrator",
  "review.parsed": "orchestrator",
  "evaluation.recorded": "orchestrator",
  "decision.answered": "orchestrator",
  "run.state_changed": "orchestrator",
  "cost_limit.changed": "orchestrator",
  "memory.served": "orchestrator",
  "constraints.fixed": "orchestrator",
  "delivery.decided": "orchestrator",
  "delivery.reviewed": "orchestrator",
  "merge.requested": "orchestrator",
  "merge.queued": "orchestrator",
  "revert.requested": "orchestrator",
  "revert.held": "orchestrator",
  "base_merge.requested": "orchestrator",
  "run.stop_requested": "orchestrator",
  "plan.requested": "orchestrator",
  "plan.proposed": "orchestrator",
  "plan.decided": "orchestrator",
  "log": "both",
} as const satisfies Record<EventType, EventWriter>;

export const ORCHESTRATOR_EVENT_TYPES: readonly EventType[] = (Object.keys(EVENT_WRITERS) as EventType[]).filter((type) => EVENT_WRITERS[type] === "orchestrator");

// An unknown type is refused: a new event type is the orchestrator's until it is listed for the runner.
export function runnerMayWrite(type: string): boolean {
  const writer: EventWriter | undefined = Object.hasOwn(EVENT_WRITERS, type) ? EVENT_WRITERS[type as EventType] : undefined;
  return writer === "runner" || writer === "both";
}

// The envelope may count as a fact: its type is one its origin may write.
export function originMayWrite(envelope: Pick<EventEnvelope, "origin" | "event">): boolean {
  return envelope.origin === "orchestrator" || runnerMayWrite(envelope.event.type);
}

export const EventEnvelope = z.object({
  v: z.literal(PROTOCOL_VERSION),
  origin: z.enum(["runner", "orchestrator"]),
  machine_id: Id.nullable(),
  run_id: Id,
  session_id: Id.nullable(),
  // null: the event belongs to the main agent of the session, or to no agent.
  agent_id: Id.nullable(),
  // The kind of the run. Absent in events stored before it existed; a reader then takes a "term-" run id for a terminal run.
  run_kind: RunKind.optional(),
  // Monotonic per (run_id, origin), starting at 0. The receiver uses it to drop duplicates after a replay.
  seq: z.number().int().nonnegative(),
  ts: Timestamp,
  event: Event,
});
export type EventEnvelope = z.infer<typeof EventEnvelope>;
