import { AgentName } from "../runs/agents.ts";
import { z } from "zod";
import { FORGE_PROJECT_PATTERN, Id, Limits, PickedRepos, RepoAlias, RepoTree, RunBranchName, TicketRef, WorkspaceName } from "../models.ts";
import { MERGE_LIMITS, MergeCommandId, MergeKind, MergeTarget } from "../delivery/merge.ts";
import { BaseMergeTarget } from "../delivery/base-merge.ts";
import { PushedTree } from "../delivery/branch-push.ts";
import { EarlierDelivery } from "../delivery/earlier-delivery.ts";
import { ChangeType, Stage } from "../runs/pipeline.ts";
import { ChangeRequestRevert } from "../delivery/revert.ts";
import { TypedTask } from "../runs/typed-task.ts";

// The runner refuses a run.start of a run it already has with this text after the run id. The server reads it.
export const RUN_EXISTS_ERROR = "already exists on this machine";
export const runExistsError = (runId: string): string => `run ${runId} ${RUN_EXISTS_ERROR}`;

// The `code` of a command.result that refuses run.start because every slot of the machine is held. The runner does
// not keep this answer, so the same command id can be sent again; the server puts the run back in the queue.
export const AT_CAPACITY = "at_capacity";

// The `code` of a command.result that refuses run.start because the coding agent of the run is missing or not ready on
// the machine, for example without a login. Not kept, and back to the queue, as AT_CAPACITY. The server gives the machine
// no run of this agent until its next hello.
export const AGENT_NOT_READY = "agent_not_ready";

// The `code` of a command.result that refuses a command because the runner is shutting down, or that ends a run.start of
// a ticket run whose preparation the shutdown cut. The runner does not keep this answer, so the same command id can be
// sent again after the restart. It says only that this command did not finish now, never that an earlier send of it did
// nothing.
export const SHUTTING_DOWN = "shutting_down";

// The runner has seen the id of this command before, for other work or for work whose end it has sent already, so it did
// nothing now. The server was probably restored from a backup. The `code` of a command.result for a session command, and
// of a repo in merge.finished and of base.merged.
export const COMMAND_SEEN = "command_seen";

// The `code` of a command.result that refuses run.start of a ticket run because the default branch could not be
// fetched from origin (the fetch failed, or the branch is not on the remote). The server puts the run in
// needs_attention with the error text as the reason.
export const BASE_NOT_FETCHED = "base_not_fetched";
// The end of that error text. The server also reads it to know such a stop in runs stored before the cause existed.
export const BASE_NOT_FETCHED_HINT = 'The run did not start. Fix the remote and start the run again, or start it with "Use the local copy if origin cannot be fetched" to work from this machine\'s local copy.';

// A runner that takes a second run.start of a run whose first run.start it refused with BASE_NOT_FETCHED says this
// capability in its hello.
export const LOCAL_COPY_START = "local_copy_start";

// The `code` of a command.result that refuses run.start of a ticket run with ask_remote_branch because the run branch
// is already on origin. The runner removed the run directory and started no session. The server puts the run in
// needs_attention with the error text as the reason, and the person chooses how the run goes on.
export const REMOTE_BRANCH_FOUND = "remote_branch_found";
// A runner that knows ask_remote_branch, from_remote_branch and branch of run.start, and takes a second run.start of a
// run whose first one it refused with REMOTE_BRANCH_FOUND, says this capability in its hello.
export const REMOTE_BRANCH_START = "remote_branch_start";

const RunStartBase = {
  type: z.literal("run.start"),
  run_id: Id,
  // Alias of the repo in the worker's workflow.env REPOS list.
  repo: z.string().min(1),
  model: z.string().optional(),
  // Absent: Claude. Another agent is sent only to a machine that lists it in `agents` of its hello.
  agent: AgentName.optional(),
  limits: Limits.default({}),
};

const RunStartPrompt = z.object({
  ...RunStartBase,
  kind: z.literal("prompt"),
  prompt: z.string().min(1),
  // true: a verify-only run. The session gets no file tools that write. Sent only to a runner with the capability
  // "read_only_prompt" (READ_ONLY_PROMPT): an older runner would ignore it.
  read_only: z.literal(true).optional(),
});

const RunStartTicket = z.object({
  ...RunStartBase,
  kind: z.literal("ticket"),
  // Exactly one of ticket and task. task: a person typed it, so no tracker and no forge is called, nothing is fetched,
  // and the run ends with run.keep. Sent only to a runner with the capability "typed_task".
  ticket: TicketRef.optional(),
  task: TypedTask.optional(),
  // Without it the runner chooses: ticketChangeType.
  change_type: ChangeType.optional(),
  // Set for a workspace run: the runner clones every repo of its workspace of this name, and `repo` above is
  // only the repo whose tracker has the issue (a ticket named by a number) or the workspace name again (a key).
  // Sent only to a runner with the capability "workspace".
  workspace: WorkspaceName.optional(),
  // With `workspace` only: clone only these repos of REPOS. Absent: every repo. Sent only to a runner with the
  // capability "workspace_pick"; the runner refuses a name that is not an alias of its REPOS.
  picked_repos: PickedRepos.optional(),
  // true: a person agreed that the run starts from the machine's local copy of the default branch when origin cannot
  // be fetched. Absent: prepare stops with the code BASE_NOT_FETCHED instead. A runner older than this field ignores it.
  allow_unfetched_base: z.literal(true).optional(),
  // true: when the run branch is already on origin, prepare stops with the code REMOTE_BRANCH_FOUND before the setup.
  // Ignored for a workspace run. A runner older than this field ignores it and starts from the base.
  ask_remote_branch: z.literal(true).optional(),
  // true: a person chose to continue the run branch that is on origin: the local branch starts at origin/<branch>,
  // so the push of the delivery moves that branch forward. Not for a workspace run.
  from_remote_branch: z.literal(true).optional(),
  // A person chose this name for the run branch instead of the one made from the ticket. Not for a workspace run.
  branch: RunBranchName.optional(),
}).refine((c) => (c.ticket === undefined) !== (c.task === undefined), "a ticket run has a ticket or a typed task, not both");

/**
 * run.start of a ticket run does the prepare stage only and starts no session: ticket.fetched, clone,
 * branch `<prefix>/<KEY>-<n>` at the base commit (`<prefix>/PROJ-123` for a ticket named by a key; a runner
 * without the capability "ticket_key" never gets one), workspace.prepared, then the setup commands of
 * gates.json (setup.finished each). The command result is ok when all of that worked.
 * run.start of a prompt run prepares the workspace and starts its one session, as before.
 */

export const RESUME_SESSION = "resume_session";

// Start one more session in the workspace of a run. The runner answers with session.started.
const SessionStart = z.object({
  type: z.literal("session.start"),
  run_id: Id,
  stage: Stage,
  prompt: z.string().min(1),
  // true: file tools are denied; used for the review.
  read_only: z.boolean().default(false),
  // The planning session of a run with a plan step. Always read_only.
  plan: z.literal(true).optional(),
  model: z.string().optional(),
  // As in run.start.
  agent: AgentName.optional(),
  limits: Limits.default({}),
  // The session may ask the server for memory nodes with memory.query. Sent only to a runner with the capability
  // "memory" (MEMORY), for a ticket run that has memory on.
  memory: z.object({ tools: z.literal(true) }).optional(),
  // Go on with the conversation of this ended implement session, under a new session id, with resume.prompt instead of
  // prompt. Sent only to a runner with the capability "resume_session" (RESUME_SESSION); a runner that cannot load the
  // conversation starts with prompt and says so in a log event.
  resume: z.object({ session_id: Id, prompt: z.string().min(1) }).optional(),
});

// End one session and keep the run: session.ended with outcome "closed".
const SessionEnd = z.object({
  type: z.literal("session.end"),
  run_id: Id,
  session_id: Id,
});

/**
 * Run the gates of the repo in the run workspace. Round 0 is the baseline. For a round above 0 the runner
 * first stages every change and emits diff.captured. Then gate.started and gate.finished per gate, in the
 * order of gates.json, and gates.finished at the end. The command result is ok as soon as the round is
 * accepted; the outcome is in the events.
 * base_merge, only with round 0 and only to a runner with the capability "base_merge": the baseline runs once more, on
 * the new base commit alone, after this many base merges of the run. It runs in a clean copy, not in the clone.
 */
const GatesRun = z.object({
  type: z.literal("gates.run"),
  run_id: Id,
  round: z.number().int().nonnegative(),
  base_merge: z.number().int().positive().optional(),
});

// The run already says that this change request is closed or merged, or that its branch is deleted: an approval of the same
// tree ends the run with it as it is. Without this the runner looks, and opens another one for a closed one.
const AsItIs = z.literal(true).optional();

/**
 * The server lost events of the run, and one of them could have stopped the automatic step. The runner then answers with
 * the result it has for this command, or with what the forge says is merged, and pushes, opens and merges nothing. Work
 * of the command that is still running goes on. Sent only to a runner with this capability.
 */
export const RESULT_ONLY = "result_only";
const ResultOnly = z.literal(true).optional();

/**
 * Only sent after a human approved the run. The runner checks the commit message with the kit's commit-msg
 * hook, commits every change on the run's branch, pushes the branch (never with force) and opens the PR.
 * It answers with delivery.finished. Sending it again after a failure continues from the failed step.
 * The commit is exactly `tree` (from diff.captured) on top of the base commit: the runner never stages
 * the workspace again for a delivery, so nothing written after the capture can be delivered. A delivery
 * with another tree than an earlier try starts again from the commit step.
 * earlier: only for an automatic delivery after an earlier one of the run, and only to a runner with the capability
 * CHANGE_REQUEST_CHECK. The delivery goes to that change request or stops (delivery.finished `stopped`).
 * automatic: no person approved it, also only to such a runner. A change request that an earlier try of it opened, and that
 * is closed or merged since, stops it too.
 * closed_url: only for an approval after new work: somebody closed or merged this change request, so a runner that delivered the same
 * tree to it before opens another one. An older runner ignores it and answers with the closed one.
 */
const RunDeliver = z.object({
  type: z.literal("run.deliver"),
  run_id: Id,
  tree: z.string().min(1),
  commit_title: z.string().min(1),
  commit_body: z.string().optional(),
  pr_title: z.string().min(1),
  pr_body: z.string(),
  earlier: EarlierDelivery.optional(),
  automatic: z.literal(true).optional(),
  closed_url: z.string().max(500).optional(),
  as_it_is: AsItIs,
  result_only: ResultOnly,
});

/**
 * run.deliver for a workspace run, sent only to a runner with the capability "workspace". Every repo of `repos`
 * gets the same commit title on the same branch name, its own tree (from its diff.captured) and its own body.
 * The runner commits each tree on the base commit of its repo, pushes each branch (never with force), opens one
 * change request per repo and adds the links of the other change requests to each description. It answers with one
 * delivery.finished per repo and one for the whole delivery. Sending it again does only what is missing and never
 * opens a second change request for a branch. The runner resolves each alias through its run record only, and
 * refuses a tree it did not capture for that repo. A change request of the run whose repo is not in `repos` is named
 * in the descriptions and never touched.
 */
const WorkspaceDeliver = z.object({
  type: z.literal("workspace.deliver"),
  run_id: Id,
  commit_title: z.string().min(1),
  commit_body: z.string().optional(),
  pr_title: z.string().min(1),
  repos: z
    // earlier and closed_url: as in run.deliver, for the change request of this repo.
    .array(RepoTree.extend({ pr_body: z.string(), earlier: EarlierDelivery.optional(), closed_url: z.string().max(500).optional(), as_it_is: AsItIs }))
    .min(1)
    .refine((repos) => new Set(repos.map((r) => r.repo)).size === repos.length, "a repo is listed twice"),
  // No person approved it. Before each step on the forge the runner reads the change requests of the run, and does nothing
  // more in any repo when a person closed, merged or changed one. Sent only to a runner with the
  // capabilities "workspace_merge" and CHANGE_REQUEST_CHECK.
  automatic: z.literal(true).optional(),
  result_only: ResultOnly,
});

/**
 * A person asked for the run branch on the remote before the approval (repo rule 6 (d)). Sent only to a runner with the
 * capability "push_branch". For every entry of `trees` the runner commits exactly that tree and pushes it to the run
 * branch, never with force, and opens no change request. It pushes nothing while the branch of a repo has an open change
 * request. It answers with branch.pushed. The id of the command has a number that grows with each request of the run.
 */
const RunPushBranch = z.object({
  type: z.literal("run.push_branch"),
  run_id: Id,
  commit_title: z.string().min(1),
  // An older runner makes the commit with the title only.
  commit_body: z.string().min(1).optional(),
  trees: z.array(PushedTree).min(1),
});

export const TicketCommentMerge = z.enum(["auto", "unknown", "none"]);
export type TicketCommentMerge = z.infer<typeof TicketCommentMerge>;

/**
 * Sent once, after delivery.finished with ok, for a run whose ticket is named by a key. The runner writes one
 * comment on the ticket with the tracker the run was prepared with. The text is built by the runner's code from
 * fixed parts and the change request link it delivered; no session takes part. The runner answers with
 * ticket.commented, also when the comment failed; sent again, it repeats the first ticket.commented with ok.
 * With retry, sent only after a human asked for it and only to a runner with the capability "ticket_comment_retry":
 * when the stored result failed with not_written, the runner writes the comment again; any other stored result is
 * repeated as before. An older runner ignores the field and repeats its result, so it never writes twice.
 * merge: absent when brt never tried to merge. auto: brt merged the change and no person approved it. unknown: a change
 * of the run is or may be merged. none: brt tried and merged nothing, but a person may have merged since. Sent only to a runner with the capability
 * "ticket_comment_merge": an older one would write that nothing was merged.
 * merged_by: beside merge none, when the delivered commit was merged on the forge and not by brt. A runner that does not know the field writes the text of merge.
 * repos, for a workspace run with merge, only to a runner with the capability "workspace_merge": the same per repo. A repo
 * that is not listed was never part of an automatic merge.
 */
const TicketComment = z.object({
  type: z.literal("ticket.comment"),
  run_id: Id,
  retry: z.literal(true).optional(),
  merge: TicketCommentMerge.optional(),
  merged_by: z.literal("forge").optional(),
  repos: z.array(z.object({ repo: RepoAlias, merge: TicketCommentMerge, merged_by: z.literal("forge").optional() })).optional(),
});

// Only sent after a human approved a run with a typed task. The runner commits exactly `tree` on top of the base commit
// on the run branch of its own clone and writes the commit as a patch file. It pushes nothing and calls no forge. It
// answers with delivery.finished with `kept`. Sending it again gives the same answer.
const RunKeep = z.object({
  type: z.literal("run.keep"),
  run_id: Id,
  tree: z.string().min(1),
  commit_title: z.string().min(1),
  // Added below the title in the message of the commit, and so in the patch file.
  commit_body: z.string().min(1).optional(),
});

const RunStart = z.discriminatedUnion("kind", [RunStartPrompt, RunStartTicket]);

const SessionSend = z.object({
  type: z.literal("session.send"),
  run_id: Id,
  session_id: Id,
  text: z.string().min(1),
  // Who wrote the text; human when absent. The runner copies it into message.user.
  source: z.enum(["human", "orchestrator"]).optional(),
});

const SessionInterrupt = z.object({
  type: z.literal("session.interrupt"),
  run_id: Id,
  session_id: Id,
});

const RunStop = z.object({
  type: z.literal("run.stop"),
  run_id: Id,
});

// Read the state of the PR of a delivered run through the forge of the run. It needs no workspace. The runner answers with a
// `pr.status` frame (frames.ts), not with events: the run is final and its event history stays closed.
// A workspace run gets one command per change request, each with the project of its repo (RunChangeRequest.project).
const PrStatus = z.object({
  type: z.literal("pr.status"),
  run_id: Id,
  // The project on the forge (FORGE_PROJECT_PATTERN).
  repo: z.string().regex(FORGE_PROJECT_PATTERN),
  // Never starts with "-": gh would read it as an option. The runner's branches are `<type>/<key>-<n>`.
  branch: z.string().min(1).regex(/^[^-]/),
  // true: read ChangeFacts too when the pull request is open, which takes more calls to the forge. Only for the change
  // request of a delivered run, and for one run when several have the same one.
  facts: z.literal(true).optional(),
});

/**
 * Merge the delivered change requests of a run through the forge (repo rule 6 (b), and (c) for `kind: revert`). Sent
 * only to a runner with the capability "merge" (MERGE). One entry per repo, in the order to merge; a run on one repo
 * has one. The runner resolves each entry through its run record only: the project, the branch, the base commit and
 * the delivered commit must be those of its own last delivery of the run (for revert: of the revert it pushed), or it
 * refuses. Then it reads every repo from the forge (m1 to m5, the changed files) and merges only when every repo can
 * be merged, in the given order, and stops at the first refusal. The command result is ok when the command is accepted;
 * the outcome is one merge.finished. Sent again, a repo already merged answers merged and is not touched.
 */
const ChangeRequestMerge = z.object({
  type: z.literal("change_request.merge"),
  run_id: Id,
  // Echoed in merge.finished: the server counts only the answer that carries the id of the command it sent.
  command_id: MergeCommandId.optional(),
  kind: MergeKind,
  repos: z
    .array(MergeTarget)
    .min(1)
    .max(MERGE_LIMITS.repos)
    .refine((repos) => new Set(repos.map((r) => r.repo.toLowerCase())).size === repos.length, "a repo is listed twice"),
  result_only: ResultOnly,
});

/**
 * Merge the base commit into the delivered commit, inside the run workspace (repo rule 6). Sent only to a runner with
 * the capability "base_merge", for a run on one repo, when the base branch moved during an automatic delivery. The
 * runner fetches the base branch, which must be at base_sha, makes one commit with the parents commit_sha and base_sha,
 * and checks its tree out in the clone. It pushes nothing and moves no ref outside the clone. No session takes part and
 * no conflict is resolved. The command result is ok when the command is accepted; the outcome is one base.merged. Sent
 * again, a base merge already done answers its first result.
 */
const RunMergeBase = z.object({
  type: z.literal("run.merge_base"),
  run_id: Id,
  // Echoed in base.merged: the server counts only the answer that carries the id of the command it sent.
  command_id: MergeCommandId,
  ...BaseMergeTarget.shape,
});

export const Command = z.union([RunPushBranch, RunStart, SessionSend, SessionInterrupt, RunStop, SessionStart, SessionEnd, GatesRun, RunDeliver, WorkspaceDeliver, TicketComment, PrStatus, ChangeRequestMerge, RunMergeBase, ChangeRequestRevert, RunKeep]);
export type Command = z.infer<typeof Command>;
export type CommandType = Command["type"];
