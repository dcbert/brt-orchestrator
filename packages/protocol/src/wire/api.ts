import { AgentName, MachineAgent } from "../runs/agents.ts";
import { TypedTask } from "../runs/typed-task.ts";
import { z } from "zod";
import { EventEnvelope } from "./events.ts";
import { applyProjectsUpdate, OTHER_PROJECT, Project, PROJECT_ID_PATTERN, PROJECT_LIMITS, projectOf, ProjectUpdate, projectsUpdateError } from "../projects/projects.ts";
import { applyPresetsUpdate, defaultPresetsError, MAX_COST_LIMIT_USD, PresetId, presetsUpdateError, PresetUpdate, RunPreset, VERIFY_PRESET, withoutDeletedDefaults } from "../projects/presets.ts";
import { FORGE_PROJECT_PATTERN, ForgeName, Id, Limits, PickedRepos, MAX_LOOKUP_REPO, MachineDoctor, Preflight, RepoAlias, RepoTrees, RunBranchName, RunKind, RunMode, RunState, TicketKey, TicketRef, Timestamp, Usage, WorkspaceName } from "../models.ts";
import { LOCAL_COPY_START, REMOTE_BRANCH_START } from "./commands.ts";
import { ChangeType, DecisionAnswer, EvaluationDecision, GateCache, GateNet, Stage } from "../runs/pipeline.ts";
import { EvaluationMemory, MEMORY_LIMITS, MemorySettings } from "../memory/memory.ts";
import { ADVICE_LIMITS, ADVICE_RULE_IDS, AdviceSettings } from "../advice/advice.ts";
import { AutoDeliveryActor, AutoDeliveryMode, AutoDeliveryPersonName, UserIdText, AutoDeliverySettings, DeliveryLook, type AutomaticDelivery } from "../delivery/auto-delivery.ts";
import { RunBaseMerge } from "../delivery/base-merge.ts";
import { ChangeFacts, ChecksUnknown, LookReason } from "../runs/change-watch.ts";
import { RunDeliveryStopped, RunLateDelivery } from "../delivery/earlier-delivery.ts";
import { RUN_REPO_MERGE_STATES, RunMerge, RunRepoMerge, repoOnDefault } from "../delivery/merge.ts";
import { REVERT_STATES, RunRevert } from "../delivery/revert.ts";

export const MachineLabels = z.array(z.string().regex(/^[\w.:-]{1,40}$/)).max(20);

// One change request (a pull request or a merge request) of a workspace run.
export const RunChangeRequest = z.object({
  // Alias of workflow.env.
  repo: RepoAlias,
  // The project on the forge; the `repo` of the pr.status command that reads this change request.
  project: z.string().regex(FORGE_PROJECT_PATTERN),
  // The host of the forge for this repo (PreparedRepo.forge_host), to show. The runner finds the host by itself
  // when it reads the state. Absent: the default host of the forge.
  forge_host: z.string().optional(),
  url: z.string(),
  // true: an earlier delivery of the run opened it, and the repo is not part of the change that was approved last.
  // Nothing closes it; a human does.
  no_longer_changed: z.literal(true).optional(),
  // The four fields below mean what pr_state, pr_checks, pr_checked_at and pr_not_found_since mean on the run.
  state: z.enum(["open", "merged", "closed"]).optional(),
  checks: z.enum(["none", "pending", "passing", "failing"]).optional(),
  checked_at: Timestamp.optional(),
  not_found_since: Timestamp.optional(),
  // As in the pr.status answer that gave `state`: whether it targets, or was merged into, the base branch of the run.
  on_base: z.literal(true).optional(),
  other_base: z.string().max(100).optional(),
  // Set instead of `checks` when the last read did not get them.
  checks_unknown: ChecksUnknown.optional(),
  // As pr_facts and pr_look of the run.
  facts: ChangeFacts.optional(),
  look: z.array(LookReason).optional(),
  // What the automatic merge did with this repo. With several deliveries in the run, the one that says most.
  merge: RunRepoMerge.optional(),
  // As Run.revert, for this repo. Only for a repo that brt merged; the run itself keeps its state.
  revert: RunRevert.optional(),
});
export type RunChangeRequest = z.infer<typeof RunChangeRequest>;

export const RunClaim = z.object({ user: UserIdText, name: AutoDeliveryPersonName, at: Timestamp });
export type RunClaim = z.infer<typeof RunClaim>;

export const Run = z.object({
  id: Id,
  kind: RunKind,
  // The alias of the repo of the run. Workspace runs: only a label (the repo whose tracker has the issue for a
  // ticket named by a number, else the name of the workspace); placement, limits and delivery read `workspace`.
  repo: z.string(),
  // Set for a workspace run: a ticket run that may change every repo of the workspace of this name.
  workspace: WorkspaceName.optional(),
  // Workspace runs: the alias of every clone, from workspace.prepared. The repo limits count the run for each of them.
  // Absent until the run is prepared.
  workspace_repos: z.array(RepoAlias).optional(),
  // Workspace runs: the repos the person picked when starting the run. Only these are cloned. Absent: every repo of
  // the workspace (also for runs stored before this field).
  picked_repos: PickedRepos.optional(),
  // The id of the project the run was started for, written once at creation (projectToStore) and never changed. Absent:
  // the run's project is derived at each read (projectOf), also for runs stored before this field.
  project: z.string().optional(),
  prompt: z.string().optional(),
  ticket: TicketRef.optional(),
  // Ticket runs without a ticket: the task a person typed (credentials replaced). The change is kept as a file, never
  // delivered. Absent for every other run.
  task: TypedTask.optional(),
  // Ticket runs: extra text from the human who started the run, given to the implement and review sessions.
  instructions: z.string().optional(),
  // Ticket runs: the person agreed that the run may start from the local copy of the default branch when origin cannot
  // be fetched. Absent: prepare stops in needs_attention in that case.
  allow_unfetched_base: z.literal(true).optional(),
  // "verify": a verify-only run (RunMode). Absent: a full run.
  mode: RunMode.optional(),
  // Ticket runs: a person approves a plan before the agent writes code. Written once. Absent: off.
  plan: z.literal(true).optional(),
  // Verify-only ticket runs: the gates run once on the base (the baseline). Absent: no gate runs.
  verify_gates: z.literal(true).optional(),
  // Ticket runs: a copy of the values of the preset the run was created with, written once. The run follows this copy
  // (runPreset), never the saved preset. Absent: "Full", also for runs stored before this field.
  preset: RunPreset.optional(),
  // A follow-up run: the id of the delivered run it goes on with, and the run branch of that run, which this run takes
  // too unless the person picks another name. The server writes both once at creation; the branch comes from its own
  // record of the delivered run.
  follow_up_of: Id.optional(),
  follow_up_branch: z.string().optional(),
  // null while the run waits in the queue for a machine.
  machine_id: Id.nullable(),
  session_id: Id.nullable(),
  // Terminal runs: the folder of the session as the runner reported it (the full path inside one of its repos, else
  // only the folder name). Absent for other runs and for terminal runs stored before it existed.
  cwd: z.string().max(4096).optional(),
  // Terminal runs: the earlier run of the same session, when the session went on after its end.
  continues_run_id: Id.optional(),
  state: RunState,
  // Labels a machine must have to take this run.
  labels: z.array(z.string()).default([]),
  // Why a queued run has no machine yet, in words for the user.
  queued_reason: z.string().optional(),
  // The machine the run was pinned to when it was created. Absent when the scheduler chooses, and for runs stored
  // before this field existed. It stays set after the run is placed.
  pinned_machine_id: Id.optional(),
  model: z.string().optional(),
  // The coding agent of the run, written once at creation. Absent: Claude.
  agent: AgentName.optional(),
  // Prompt runs: the total of the session. Ticket runs: the sum over all sessions of the run.
  usage: Usage.optional(),
  limits: Limits.optional(),
  // How many tool calls the policy refused in the run. Absent while there is none.
  denied_count: z.number().int().positive().optional(),
  // A captured patch of the run has an added line with the shape of a credential (EvidencePack.credentials).
  credential_found: z.literal(true).optional(),
  // The fields below are set only for ticket runs.
  stage: Stage.optional(),
  ticket_title: z.string().optional(),
  change_type: ChangeType.optional(),
  // The request named change_type, so the runner got it. Absent: change_type is read from the branch or the ticket.
  change_type_chosen: z.literal(true).optional(),
  branch: z.string().optional(),
  // Fix rounds used so far (0 to MAX_FIX_ROUNDS).
  fix_rounds: z.number().int().nonnegative().optional(),
  // Verdict of the last gate round. Absent before the first one.
  gates_passed: z.boolean().optional(),
  // What the required gates of the last round that did not find a new failure really checked (CheckScope), also when new
  // work came after it. "none": no required gate judged the change, so nobody may say that the check passed. Absent: all
  // of them did, the round failed, or an older server stored the run and it ended before the upgrade.
  gates_checked: z.enum(["part", "none", "unknown"]).optional(),
  // The last round failed only because the change is over the size limit: no required gate found a new failure.
  only_too_large: z.literal(true).optional(),
  // Why the run needs attention, in words for the user.
  attention_reason: z.string().optional(),
  // Ticket runs: set while the run needs attention because the orchestrator stopped it at its cost limit.
  cost_limit_reached: z.literal(true).optional(),
  // Ticket runs: set while the run needs attention because the default branch could not be fetched. The person can
  // continue it from the machine's local copy (the decision use_local_copy).
  base_not_fetched: z.literal(true).optional(),
  // Ticket runs: set while the run needs attention because the run branch is already on origin. The person continues
  // that branch (use_remote_branch), gives another name (use_other_branch) or discards the run.
  remote_branch_found: z.literal(true).optional(),
  // Ticket runs: set while the run is to evaluate because the session changed nothing and ended its turn with a
  // valid report. The person decides whether nothing needs to change.
  nothing_to_change: z.literal(true).optional(),
  // The forge of the run, from workspace.prepared. Absent: GitHub (also for runs stored before this field).
  // changeRequestWords names its PR ("MR" on GitLab).
  forge: ForgeName.optional(),
  pr_url: z.string().optional(),
  // State of the delivered PR on the forge, read by the runner from time to time. Absent until first read.
  pr_state: z.enum(["open", "merged", "closed"]).optional(),
  // Summary of the checks of the PR head: none (no check exists), pending, passing, failing.
  pr_checks: z.enum(["none", "pending", "passing", "failing"]).optional(),
  // Set instead of pr_checks when the last read did not get them.
  pr_checks_unknown: ChecksUnknown.optional(),
  pr_checked_at: Timestamp.optional(),
  // Set while the forge answers that no pull request has the branch: the time of the first such answer. pr_state
  // and pr_checks keep the last values read before. Cleared when a pull request is found again.
  pr_not_found_since: Timestamp.optional(),
  // More of the last read of the open PR of a delivered run. Absent: the runner did not send any (an older one).
  pr_facts: ChangeFacts.optional(),
  // Why the open PR of a delivered run needs a look. Absent: no reason. The state of the run stays delivered.
  pr_look: z.array(LookReason).optional(),
  // Workspace runs, instead of the pr fields above: one entry per repo that has a change request. After a
  // partial delivery it lists the repos that are delivered.
  change_requests: z.array(RunChangeRequest).optional(),
  // The automatic merge of an earlier delivery of this run, kept after new work started: that change is (merged) or may
  // be (unknown) on the default branch already. With several, the one that says most.
  earlier_merge: RunMerge.optional(),
  // The delivery in progress (state delivering or merging) was started by a decision of the server, not by a person.
  automatic_delivery: z.literal(true).optional(),
  // "auto": the run was delivered and merged without a person. Absent otherwise.
  delivered_by: z.literal("auto").optional(),
  merge: RunMerge.optional(),
  // The base branch moved during an automatic delivery, and brt merged the new base into the run branch (or does now).
  base_merge: RunBaseMerge.optional(),
  delivery_stopped: RunDeliveryStopped.optional(),
  late_delivery: RunLateDelivery.optional(),
  // Only for a run of which brt merged a change (hasAutomaticMerge): a person marked the delivery as looked at (delivery.reviewed). It approves nothing.
  looked_at: DeliveryLook.optional(),
  // A person asked to take the automatic merge back (cleanMerge). The state of the run stays.
  revert: RunRevert.optional(),
  // Order in the queue: a higher number is placed first; equal numbers by age. Only matters while queued.
  priority: z.number().int().min(-100).max(100).default(0),
  // Who started the run, from the login of the request. Absent: not recorded.
  started_by: AutoDeliveryActor.optional(),
  // "mcp": an MCP token started the run, so a session may have written its text. "schedule": a schedule started it, so
  // no person looked at the ticket first. Such a run is never delivered without a person. Absent: started another way.
  started_through: z.enum(["mcp", "schedule"]).optional(),
  // With "schedule": which one, with its name of that time.
  schedule: z.object({ id: Id, name: z.string(), forge: z.string().optional() }).optional(),
  // The user who is looking at a run that waits for a person. A sign and not a lock: nothing reads it to allow or refuse.
  claimed_by: RunClaim.optional(),
  created_at: Timestamp,
  // When the run left the queue: the time of the event that moved it from queued to a live state on its machine.
  // Absent while queued and for runs stored before this field existed.
  started_at: Timestamp.optional(),
  // While the run waits for a person (needs_attention, needs_input, to_evaluate): the server's time of the
  // run.state_changed event that moved it into its current state. A usage update or a PR read does not change it.
  // Absent in any other state, and for runs stored before this field: then readers use updated_at.
  waits_since: Timestamp.optional(),
  // How long the run has worked: the sum of its finished stretches in preparing, running and delivering. The queue, a
  // wait for a person and the wait of an automatic merge do not count. Absent before started_at, and for runs that
  // started before this field existed.
  worked_ms: z.number().int().nonnegative().optional(),
  // While the run works: the start of the present stretch, which worked_ms does not hold yet.
  works_since: Timestamp.optional(),
  updated_at: Timestamp,
});
export type Run = z.infer<typeof Run>;

// The merge of a run on one repo that brt made and that is proven to be the delivered change: of the last delivery, else of
// an earlier one. Without delivered_by the runner said so only after the run had been stopped.
export const cleanMerge = (run: Pick<Run, "workspace" | "merge" | "earlier_merge">): RunMerge | undefined =>
  run.workspace !== undefined ? undefined : [run.merge, run.earlier_merge].find((merge) => merge?.state === "merged" && merge.code === undefined);

// Whether the revert of the run, or of that repo of a workspace run, takes back the merge of an earlier change than the one
// the run has now.
export function revertsEarlier(run: Pick<Run, "workspace" | "merge" | "earlier_merge" | "revert" | "change_requests">, repo?: string): boolean {
  if (run.workspace === undefined) return run.revert !== undefined && run.earlier_merge?.commit === run.revert.merge_commit;
  const cr = run.change_requests?.find((entry) => entry.repo === repo);
  return cr?.merge?.earlier === true && cr.merge.commit === cr.revert?.merge_commit;
}

// The repos of a workspace run that brt merged without a person, also when it did not merge all.
export const mergedRepos = (run: Pick<Run, "change_requests">): string[] => (run.change_requests ?? []).filter((cr) => cr.merge?.state === "merged").map((cr) => cr.repo);

// The merge that brt made of a change of this repo, for the list of its automatic deliveries: of the change the run has
// now, else of an earlier one, each with its own change request. Also when it went into another branch or is not as
// expected (repoOnDefault), but never one of which nobody knows whether brt made it.
export function brtMergeOf(run: Pick<Run, "repo" | "workspace" | "merge" | "earlier_merge" | "change_requests" | "pr_url">, repo: string): { merge: RunMerge | RunRepoMerge; earlier: boolean; pr_url: string | undefined } | undefined {
  if (run.workspace !== undefined) {
    const cr = run.change_requests?.find((entry) => entry.repo === repo);
    if (cr?.merge?.state !== "merged") return undefined;
    const earlier = cr.merge.earlier === true;
    return { merge: cr.merge, earlier, pr_url: earlier ? cr.merge.pr_url : cr.url };
  }
  if (run.repo !== repo) return undefined;
  if (run.merge?.state === "merged") return { merge: run.merge, earlier: false, pr_url: run.pr_url };
  return run.earlier_merge?.state === "merged" ? { merge: run.earlier_merge, earlier: true, pr_url: run.earlier_merge.pr_url } : undefined;
}

// Whether brt merged a change of the run without a person, so a person can mark it as looked at.
export const hasAutomaticMerge = (run: Pick<Run, "repo" | "delivered_by" | "workspace" | "merge" | "earlier_merge" | "change_requests" | "pr_url">): boolean =>
  run.delivered_by === "auto" || (run.workspace === undefined ? brtMergeOf(run, run.repo) !== undefined : mergedRepos(run).length > 0);

// One entry of that list, without the size.
export function automaticDeliveryOf(run: Run, repo: string): AutomaticDelivery {
  const out: AutomaticDelivery = { run_id: run.id };
  const of = brtMergeOf(run, repo);
  if (run.ticket !== undefined) out.ticket = run.ticket;
  if (run.ticket_title !== undefined) out.ticket_title = run.ticket_title;
  if (run.forge !== undefined) out.forge = run.forge;
  const url = of === undefined ? run.pr_url : of.pr_url;
  if (url !== undefined) out.pr_url = url;
  if (of?.merge.at !== undefined) out.merged_at = of.merge.at;
  if (run.looked_at !== undefined) out.looked_at = run.looked_at;
  if (run.delivered_by === undefined) out.state = run.state;
  if (of?.earlier === true) out.earlier = true;
  if (run.workspace !== undefined) {
    out.workspace = run.workspace;
    out.repos = (run.change_requests ?? []).flatMap(({ repo, merge }) => (merge === undefined ? [] : [{ repo, state: merge.state, on_default: repoOnDefault(merge), ...(merge.other_base === undefined ? {} : { other_base: merge.other_base }) }]));
  } else if (of !== undefined) {
    const on_default = repoOnDefault({ ...of.merge, state: "merged" });
    if (on_default !== "yes") out.on_default = on_default;
    if (of.merge.other_base !== undefined) out.other_base = of.merge.other_base;
  }
  return out;
}

// Whether the run is in the list of the automatic deliveries of this repo.
export const inDeliveriesOf = (run: Run, repo: string): boolean => (run.workspace === undefined && run.delivered_by === "auto" ? run.repo === repo : brtMergeOf(run, repo) !== undefined);

// The conditions under which the server answers 409, kept here so the web offers the same actions.
export const canChangePriority = (run: Pick<Run, "state" | "machine_id" | "kind">): boolean =>
  run.kind !== "terminal" && run.state === "queued" && run.machine_id === null;

export const stopRefusal = (run: Pick<Run, "state" | "automatic_delivery">, machineOnline: boolean): string | null => {
  if (run.state !== "delivering" || !machineOnline) return null;
  return run.automatic_delivery === true
    ? "The run is being delivered. Stop it when it waits for the merge, or stop all automatic deliveries now: then a person decides about its merge, also after you start them again."
    : "The run is being delivered. Wait for the result.";
};

// The cost estimate of the run so far. Ticket runs: the sum over all their sessions.
export const runCost = (run: Pick<Run, "usage">): number => run.usage?.cost_usd_estimate ?? 0;

// The orchestrator stopped the run because its cost went over the limit, and the run still waits for the human.
export const stoppedByCostLimit = (run: Pick<Run, "kind" | "state" | "cost_limit_reached">): boolean =>
  run.kind === "ticket" && run.state === "needs_attention" && run.cost_limit_reached === true;

const IMPLEMENT_STARTING = "The implement session is starting. Wait until it works, then interrupt it, or wait until the run needs you.";

// Only a ticket run that does no work at the moment can change its cost limit: a session keeps the limit it started
// with. In `preparing` the implement session may already be asked to start once the stage is past the baseline.
export const costLimitRefusal = (run: Pick<Run, "kind" | "state" | "stage" | "workspace">): string | null => {
  if (run.kind === "terminal") return "A session started in a terminal is read-only.";
  if (run.kind !== "ticket") return "Only a ticket run can change its cost limit.";
  if (run.workspace !== undefined) return "A workspace run cannot change its cost limit yet.";
  switch (run.state) {
    case "queued":
    case "needs_input":
    case "needs_attention":
    case "to_evaluate":
      return null;
    case "preparing":
      return run.stage === undefined || run.stage === "prepare" || run.stage === "baseline" ? null : IMPLEMENT_STARTING;
    case "running":
      return "The run is working. Interrupt it first, or wait until it needs you.";
    case "delivering":
      return "The run is being delivered. Wait for the result.";
    case "merging":
      return "The run is being merged. Wait for the result, or stop the merge.";
    default:
      return `run is ${run.state}`;
  }
};

// Refused while a turn of the implement session is open, for example right after the cost limit interrupted it.
export const SESSION_STILL_WORKING = "The session is still working.";

export const LOW_COST_LIMIT_NOTE = "Under $1 a run may stop before its review.";

// The limit the New run form fills in, until a person sets another one in Settings. About three times the dearest run
// on one repo that was measured. The server never applies it: a request without a limit has none.
export const DEFAULT_COST_LIMIT_USD = 10;

// null: the default is switched off.
export const newRunCostLimit = (settings: { new_run_cost_limit_usd?: number | null | undefined }): number | null =>
  settings.new_run_cost_limit_usd === undefined ? DEFAULT_COST_LIMIT_USD : settings.new_run_cost_limit_usd;

// A run that could not raise its limit gets no default: a stop would end its work.
export const takesDefaultCostLimit = (run: Pick<Run, "kind" | "workspace">): boolean => costLimitRefusal({ kind: run.kind, workspace: run.workspace, state: "queued", stage: undefined }) === null;

// `spent`: runCost of the run. `current`: its limit now, which may be above the cap for an older run.
export const costLimitValueError = (spent: number, maxCostUsd: number, current?: number): string | null => {
  if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0) return "The limit must be a number above 0.";
  const cap = Math.max(MAX_COST_LIMIT_USD, current ?? 0);
  if (maxCostUsd > cap) return `The limit can be at most $${cap}.`;
  return maxCostUsd <= spent ? `The new limit must be more than the $${spent.toFixed(2)} the run has already spent.` : null;
};

export type RunnerAction = "interrupt" | "message" | "evaluate";

// A run with a machine id that the caller does not know is offline. The order of the checks is the order of the server.
// `machineName` is the host name the people see; the text falls back to the machine id.
export const runnerRefusal = (
  run: Pick<Run, "kind" | "machine_id" | "session_id" | "state" | "stage">,
  action: RunnerAction,
  machineOnline: boolean,
  machineName?: string,
): string | null => {
  if (run.machine_id === null) return "run has no machine yet";
  const noSession = run.session_id === null ? "run has no session yet" : null;
  const offline = machineOnline ? null : `machine ${machineName || run.machine_id} is offline`;
  if (action === "evaluate") return offline;
  // A person waits at the implement step without a session: the session failed to start, and a message starts another one.
  const mayStart = run.state === "needs_attention" && run.stage === "implement";
  if (action === "message" && run.kind === "ticket") return offline ?? (mayStart ? null : noSession);
  if (action === "interrupt" && (run.state === "delivering" || run.state === "merging")) return `run is ${run.state}; no session works that could be interrupted`;
  return noSession ?? offline;
};

export const MAX_PREFLIGHT_RUN_ERROR = 500;

// A preflight that a person asked for. Running while `finished_at` is absent. When it ended with a new preflight,
// `changed` says whether its checks differ from the preflight before it; with `error` it ended without one.
// `wait_ms`: how long from the moment the server sent this until it takes the next request, so a browser need not
// trust its own clock. Absent or 0: now.
export const PreflightRun = z.object({
  started_at: Timestamp,
  finished_at: Timestamp.optional(),
  changed: z.boolean().optional(),
  error: z.string().max(MAX_PREFLIGHT_RUN_ERROR).optional(),
  wait_ms: z.number().int().nonnegative().optional(),
});
export type PreflightRun = z.infer<typeof PreflightRun>;

// A runner that answers the preflight.run frame says this capability in its hello.
export const PREFLIGHT_RUN = "preflight_run";
// The least time between the starts of two preflights a person asks for on one machine. A preflight takes a few
// seconds (one git ls-remote per repo, one tracker call); this keeps repeated clicks from loading the worker.
export const PREFLIGHT_RUN_GAP_MS = 30_000;

type PreflightRunMachine = Pick<Machine, "id" | "hostname" | "online" | "enabled" | "draining" | "capabilities" | "preflight_run">;

// The host name comes from the runner, with no length limit: texts that name a machine cut it.
export function shortMachineName(machine: Pick<Machine, "id" | "hostname">): string {
  const name = machine.hostname || machine.id;
  return name.length > 60 ? `${name.slice(0, 59)}…` : name;
}

// Every `preflight_run.error` goes through this, so none is longer than the schema allows.
export const preflightRunError = (text: string): string => (text.length > MAX_PREFLIGHT_RUN_ERROR ? `${text.slice(0, MAX_PREFLIGHT_RUN_ERROR - 1)}…` : text);

// How long until the gap after the last start ends, by the clock of the one who calls it.
export const preflightRunWaitMs = (run: PreflightRun | undefined, nowMs: number): number =>
  run === undefined ? 0 : Math.max(0, Date.parse(run.started_at) + PREFLIGHT_RUN_GAP_MS - nowMs);

// Why POST /api/machines/:id/preflight is refused now, or null. 429 only for the gap, with the seconds to wait.
// waitMs: the wait the server announced (the browser passes it); absent: counted from `started_at` with nowMs.
export function preflightRunRefusal(machine: PreflightRunMachine, nowMs: number, waitMs?: number): { status: 409 | 429; message: string; retry_after_s?: number } | null {
  const name = shortMachineName(machine);
  if (!machine.enabled) return { status: 409, message: `Machine ${name} is disabled. Enable it to run its preflight.` };
  if (!machine.online) return { status: 409, message: `Machine ${name} is offline. Its runner runs the preflight when it connects.` };
  if (machine.draining) return { status: 409, message: `Machine ${name} is draining. Resume it to run its preflight now.` };
  if (!machine.capabilities.includes(PREFLIGHT_RUN)) {
    return { status: 409, message: `The runner of machine ${name} cannot run the preflight on demand. Upgrade the runner. Until then it runs the preflight at its start and every BRT_PREFLIGHT_INTERVAL_MIN minutes.` };
  }
  const run = machine.preflight_run;
  if (run !== undefined && run.finished_at === undefined) return { status: 409, message: `The preflight of machine ${name} is running. Its result shows here when it ends.` };
  const wait = Math.min(waitMs ?? preflightRunWaitMs(run, nowMs), PREFLIGHT_RUN_GAP_MS);
  if (wait > 0) {
    const seconds = Math.ceil(wait / 1000);
    return { status: 429, message: `The preflight of machine ${name} ran less than ${PREFLIGHT_RUN_GAP_MS / 1000} s ago. Run it again in ${seconds} s.`, retry_after_s: seconds };
  }
  return null;
}

// How the server last held back a machine that sent more events than it takes, since the server started. Over once
// `ended_at` is set. "disconnected": the machine is refused until `until`. No event is lost in either state.
export const MachineTraffic = z.object({
  state: z.enum(["slowed", "disconnected"]),
  since: Timestamp,
  until: Timestamp.optional(),
  ended_at: Timestamp.optional(),
  reason: z.string().max(500),
});
export type MachineTraffic = z.infer<typeof MachineTraffic>;

export const Machine = z.object({
  id: Id,
  hostname: z.string(),
  // Labels set at enrolment plus the labels the runner reports.
  labels: z.array(z.string()),
  repos: z.array(z.string()),
  capacity: z.number().int().positive(),
  online: z.boolean(),
  // A disabled machine cannot connect. A draining machine finishes its runs and takes no new one.
  enabled: z.boolean(),
  draining: z.boolean(),
  last_seen: Timestamp.nullable(),
  runner_version: z.string(),
  claude_code_version: z.string().optional(),
  // From the runner's hello. Absent: an older runner, which has Claude only.
  agents: z.array(MachineAgent).optional(),
  // Set by the user: use at most this many slots of the machine. The smaller of this and `capacity` counts.
  slot_limit: z.number().int().positive().optional(),
  // From the runner's hello. A ticket run is placed only on a machine with "ticket".
  capabilities: z.array(z.string()).default([]),
  // From the runner's hello: the name of the workspace folder of the worker. A workspace run is placed only on a
  // machine with the capability "workspace" and this name.
  workspace: WorkspaceName.optional(),
  // From the runner's hello: the REPOS aliases of that workspace, the repos a workspace run can pick. Absent: an older
  // runner; `repos` stands for them.
  workspace_repos: z.array(RepoAlias).optional(),
  // The repos that REPOS names local/...: only typed tasks and prompt runs work on them. Absent: none.
  local_repos: z.array(RepoAlias).optional(),
  // From the runner's hello. Absent: nothing confines the code a run executes there.
  sandbox: z
    .object({
      gates: z.boolean(),
      sessions: z.boolean(),
      dedicated_user: z.boolean(),
      gate_net: GateNet.optional(),
      gate_net_fallback: z.boolean().optional(),
      gate_cache: GateCache.optional(),
      // What the owner of the worker opened for gate commands besides the public internet. Absent: nothing, or an older runner.
      gate_allow: z.array(z.string()).optional(),
    })
    .optional(),
  // The last preflight the runner reported. Absent: none yet, or an older runner.
  preflight: Preflight.optional(),
  // The last preflight a person asked for (POST /api/machines/:id/preflight) since the server started. Absent: none.
  preflight_run: PreflightRun.optional(),
  // What the runner's gates doctor found per repo. Absent: an older runner.
  doctor: MachineDoctor.optional(),
  // Absent: the server never held the machine back since it started, or an older server.
  traffic: MachineTraffic.optional(),
  active_runs: z.array(Id),
});
export type Machine = z.infer<typeof Machine>;

export const LoginRequest = z.object({ token: z.string().min(1).max(500) });
export type LoginRequest = z.infer<typeof LoginRequest>;

// `required` is false only when the server was started with login turned off.
// `user` is there only when the login belongs to a user, not for the shared login.
export const SessionInfo = z.object({ required: z.boolean(), authenticated: z.boolean(), user: z.object({ id: z.string(), name: z.string() }).optional() });
export type SessionInfo = z.infer<typeof SessionInfo>;

// cursor is the server's own total order over all stored events; it only grows.
export const StoredEvent = z.object({
  cursor: z.number().int().positive(),
  envelope: EventEnvelope,
});
export type StoredEvent = z.infer<typeof StoredEvent>;

// The id of a project in a request; whether it names a project that holds the target is checked by projectToStore.
const ProjectId = z.string().regex(PROJECT_ID_PATTERN, "a project id is 1 to 40 of a-z, 0-9 and -");

const CreateRunBase = {
  repo: z.string().min(1),
  // The project the run is for. Absent: the one project that holds the target, else none (projectOf decides).
  project: ProjectId.optional(),
  priority: z.number().int().min(-100).max(100).default(0),
  // Pin the run to one machine. Without it the scheduler chooses.
  machine_id: Id.optional(),
  labels: MachineLabels.default([]),
  model: z.string().optional(),
  // Absent: the default agent of the settings (agentForRun).
  agent: AgentName.optional(),
  // Only new runs have the cap: stored runs and templates keep any positive value.
  limits: Limits.extend({ max_cost_usd: z.number().positive().max(MAX_COST_LIMIT_USD).optional() }).default({}),
  // The person wants no limit: the preset's limit is not applied either. A limit in `limits` still counts.
  no_cost_limit: z.literal(true).optional(),
};

// Characters, after trimming. Longer instructions belong in the issue.
export const MAX_INSTRUCTIONS_LENGTH = 4000;

// The server sends ticket.comment again at each reconnect of the machine of a delivered run without a
// ticket.commented, while the run changed (Run.updated_at) less than this many days ago.
export const TICKET_COMMENT_RETRY_DAYS = 14;

// A runner that knows ticket.comment with retry says this capability in its hello.
export const TICKET_COMMENT_RETRY = "ticket_comment_retry";
// The runner knows the field merge of ticket.comment.
export const TICKET_COMMENT_MERGE = "ticket_comment_merge";

// A runner that answers the ticket.lookup frame says this capability in its hello.
export const TICKET_LOOKUP = "ticket_lookup";

// A runner that answers the ticket.list frame says this capability in its hello.
export const TICKET_LIST = "ticket_list";
// The same frame, answered with ticket keys (a Jira tracker). A name of its own: a server that does not know keys
// would read the numbers as issue numbers.
export const TICKET_LIST_KEYS = "ticket_list_keys";

// A runner that gives its sessions the memory tools says this capability in its hello.
export const MEMORY = "memory";

// POST /api/tickets/lookup: the title of a ticket before the run is created. The target fields are those of
// CreateRunRequest for a ticket run.
export const TicketLookupRequest = z
  .object({
    repo: z.string().min(1).max(MAX_LOOKUP_REPO).optional(),
    workspace: WorkspaceName.optional(),
    ticket_number: z.number().int().positive().optional(),
    ticket_key: TicketKey.optional(),
  })
  .refine((r) => (r.ticket_number === undefined) !== (r.ticket_key === undefined), "give ticket_number or ticket_key, not both")
  .refine((r) => r.repo !== undefined || r.workspace !== undefined, "give repo or workspace")
  .refine(
    (r) => r.workspace === undefined || (r.repo !== undefined) === (r.ticket_number !== undefined),
    "with workspace, give repo with ticket_number (the repo that has the issue) and no repo with ticket_key",
  )
  .refine((r) => r.workspace === undefined || r.repo === undefined || RepoAlias.safeParse(r.repo).success, "with workspace, repo is an alias without a slash");
export type TicketLookupRequest = z.infer<typeof TicketLookupRequest>;

// found: the title (and link) of the ticket. not_found: the tracker has no such ticket. unavailable: no online machine
// can read it (none has the target and a runner that knows the lookup), so the run can still be started. failed: the
// machine could not read the tracker or did not answer in time. `machine_id` is the machine that answered.
export const TicketLookupResult = z.discriminatedUnion("status", [
  // body_chars, body_list: facts about the text of the ticket. An older runner sends none.
  z.object({ status: z.literal("found"), title: z.string(), url: z.string().optional(), body_chars: z.number().int().nonnegative().optional(), body_list: z.boolean().optional(), machine_id: Id }),
  z.object({ status: z.literal("not_found"), message: z.string(), machine_id: Id }),
  z.object({ status: z.literal("unavailable"), message: z.string() }),
  z.object({ status: z.literal("failed"), message: z.string(), machine_id: Id.optional() }),
]);
export type TicketLookupResult = z.infer<typeof TicketLookupResult>;

// Why a human cannot ask for the ticket comment again, or null. `comment` is the ticket_comment of the evidence pack;
// `machine` is undefined when the run's machine was removed. A comment that may exist is never asked for again.
export const commentRetryRefusal = (
  run: Pick<Run, "kind" | "state" | "ticket" | "machine_id">,
  comment: { ok: boolean; not_written?: boolean | undefined } | undefined,
  machine: Pick<Machine, "online" | "hostname" | "capabilities"> | undefined,
): string | null => {
  if (run.kind !== "ticket") return "Only a ticket run comments on its ticket.";
  if (run.state !== "delivered") return `run is ${run.state}`;
  if (run.ticket?.key === undefined) return "A GitHub issue gets no comment: the pull request names it.";
  if (comment === undefined) return "The comment is pending. The server asks the runner again when its machine reconnects.";
  if (comment.ok) return "The comment is already written.";
  if (comment.not_written !== true) return "The comment may or may not have been written, so BRT does not write it again. Check the ticket.";
  if (run.machine_id === null || machine === undefined) return "The machine of the run was removed.";
  if (!machine.online) return `machine ${machine.hostname || run.machine_id} is offline`;
  if (!machine.capabilities.includes(TICKET_COMMENT_RETRY)) return `The runner of machine ${machine.hostname || run.machine_id} cannot comment again. Upgrade the runner.`;
  return null;
};

// Why a human cannot continue the run from the machine's local copy of the default branch, or null. `machine` is
// undefined when the run's machine was removed.
export const localCopyRefusal = (
  run: Pick<Run, "kind" | "state" | "base_not_fetched" | "machine_id">,
  machine: Pick<Machine, "online" | "hostname" | "capabilities"> | undefined,
): string | null => {
  if (run.kind !== "ticket" || run.state !== "needs_attention" || run.base_not_fetched !== true) {
    return "Only a ticket run stopped because its default branch could not be fetched can continue from the local copy.";
  }
  if (run.machine_id === null || machine === undefined) return "The machine of the run was removed.";
  if (!machine.online) return `machine ${machine.hostname || run.machine_id} is offline`;
  if (!machine.capabilities.includes(LOCAL_COPY_START)) return `The runner of machine ${machine.hostname || run.machine_id} cannot start the run again. Upgrade the runner.`;
  return null;
};

// Why a human cannot choose how a run whose branch is already on origin goes on, or null. `machine` is undefined when
// the run's machine was removed.
export const remoteBranchRefusal = (
  run: Pick<Run, "kind" | "state" | "remote_branch_found" | "machine_id">,
  machine: Pick<Machine, "online" | "hostname" | "capabilities"> | undefined,
): string | null => {
  if (run.kind !== "ticket" || run.state !== "needs_attention" || run.remote_branch_found !== true) {
    return "Only a ticket run stopped because its branch is already on origin can continue that branch or take another name.";
  }
  if (run.machine_id === null || machine === undefined) return "The machine of the run was removed.";
  if (!machine.online) return `machine ${machine.hostname || run.machine_id} is offline`;
  if (!machine.capabilities.includes(REMOTE_BRANCH_START)) return `The runner of machine ${machine.hostname || run.machine_id} cannot start the run again. Upgrade the runner.`;
  return null;
};

export const CreateRunRequest = z.discriminatedUnion("kind", [
  z.object({
    ...CreateRunBase,
    kind: z.literal("prompt"),
    prompt: z.string().min(1),
    mode: RunMode.optional(),
    // Refused and not ignored: the person would think that the run follows it.
    preset: z.undefined("a preset is only for a ticket run").optional(),
    plan: z.literal(false, "a plan step is only for a ticket run").optional(),
  }),
  z
    .object({
      ...CreateRunBase,
      kind: z.literal("ticket"),
      // Required unless `workspace` is given. With `workspace` it is an alias of one path segment.
      repo: z.string().min(1).optional(),
      // The target is the whole workspace of this name: the run may change every repo of it and delivers one change
      // request per changed repo. With ticket_number, `repo` is also needed and names the repo whose tracker has the
      // issue; with ticket_key, `repo` is not given.
      workspace: WorkspaceName.optional(),
      // With `workspace` only: the run clones, changes and delivers only these repos (aliases of REPOS). Absent: every
      // repo of the workspace.
      picked_repos: PickedRepos.optional(),
      // Exactly one of ticket_number and ticket_key. The issue number in the repo's tracker (GitHub).
      ticket_number: z.number().int().positive().optional(),
      // A key such as PROJ-123, for a tracker that names tickets by key. The worker's tracker must read keys.
      ticket_key: TicketKey.optional(),
      // Instead of a ticket: a task typed by the person. No tracker and no forge is called, nothing is pushed, and the
      // approved change is downloaded as a patch file.
      task: TypedTask.optional(),
      change_type: ChangeType.optional(),
      // Empty or blank text is the same as none. It is not copied into the PR.
      instructions: z.string().trim().max(MAX_INSTRUCTIONS_LENGTH).optional(),
      // Agree that the run starts from the local copy of the default branch when origin cannot be fetched.
      allow_unfetched_base: z.literal(true).optional(),
      // "verify": a read-only session, no fix round, no review, no delivery.
      mode: RunMode.optional(),
      // With mode "verify" only: run the gates once on the base. A workspace run takes no baseline, so not with `workspace`.
      verify_gates: z.literal(true).optional(),
      // true: the run waits for a person to approve a plan before any code is written (plan step).
      plan: z.boolean().optional(),
      // The id of a built-in or saved preset. Absent: "Full". "verify" is the same as mode "verify".
      preset: PresetId.optional(),
      // A follow-up run: the id of a delivered run on the same repo and ticket (followUpRequestRefusal).
      follow_up_of: Id.optional(),
      // Refused: the server takes the branch from the delivered run, and the runner makes any other name.
      branch: z.never({ error: "a request cannot name the branch of a run" }).optional(),
    })
    .refine((r) => r.follow_up_of === undefined || (r.mode !== "verify" && r.preset !== VERIFY_PRESET.id), "a verify-only run delivers nothing, so it cannot be a follow-up run")
    .refine((r) => r.follow_up_of === undefined || (r.instructions !== undefined && r.instructions !== ""), "a follow-up run needs instructions: write what it must do")
    .refine((r) => [r.ticket_number, r.ticket_key, r.task].filter((given) => given !== undefined).length === 1, "give ticket_number, ticket_key or task, exactly one")
    .refine((r) => r.task === undefined || r.workspace === undefined, "a typed task runs on one repo, not on a whole workspace")
    .refine((r) => r.task === undefined || r.follow_up_of === undefined, "a follow-up run is on the ticket of the delivered run, not on a typed task")
    .refine((r) => r.preset === undefined || r.mode === undefined || (r.preset === VERIFY_PRESET.id) === (r.mode === "verify"), "preset and mode do not fit: mode verify goes with the preset verify only")
    .refine((r) => r.plan !== true || (r.mode !== "verify" && r.preset !== VERIFY_PRESET.id), "a verify-only run writes no code, so it has no plan step")
    .refine((r) => r.verify_gates === undefined || r.mode === "verify" || r.preset === VERIFY_PRESET.id, "verify_gates is only for a run with mode verify")
    .refine((r) => r.verify_gates === undefined || r.workspace === undefined, "verify_gates is not supported for a run on a whole workspace")
    .refine((r) => r.repo !== undefined || r.workspace !== undefined, "give repo, or workspace for a run on the whole workspace")
    .refine(
      (r) => r.workspace === undefined || r.task !== undefined || (r.repo !== undefined) === (r.ticket_number !== undefined),
      "with workspace, give repo with ticket_number (the repo that has the issue) and no repo with ticket_key",
    )
    .refine((r) => r.workspace === undefined || r.repo === undefined || RepoAlias.safeParse(r.repo).success, "with workspace, repo is an alias without a slash")
    .refine((r) => r.picked_repos === undefined || r.workspace !== undefined, "picked_repos is only for a run on a whole workspace"),
]);
export type CreateRunRequest = z.infer<typeof CreateRunRequest>;

export const EnrolMachineRequest = z.object({
  id: Id.regex(/^[\w.-]{1,60}$/),
  labels: MachineLabels.default([]),
});
export type EnrolMachineRequest = z.infer<typeof EnrolMachineRequest>;

// The token is shown once. The server keeps only a hash of it.
export const MachineToken = z.object({ machine: Machine, token: z.string() });
export type MachineToken = z.infer<typeof MachineToken>;

export const UpdateMachineRequest = z.object({
  enabled: z.boolean().optional(),
  draining: z.boolean().optional(),
  labels: MachineLabels.optional(),
  // null removes the limit.
  slot_limit: z.number().int().positive().nullable().optional(),
});
export type UpdateMachineRequest = z.infer<typeof UpdateMachineRequest>;

export const UpdateRunRequest = z.object({ priority: z.number().int().min(-100).max(100) });
export type UpdateRunRequest = z.infer<typeof UpdateRunRequest>;

// POST /api/runs/:id/claim. take_over: the id of the user who has the claim now, as the person saw it.
export const ClaimRunRequest = z.object({ take_over: UserIdText.optional() });
export type ClaimRunRequest = z.infer<typeof ClaimRunRequest>;

// The cap is checked against the run (costLimitValueError): an older run may have a higher limit.
export const CostLimitRequest = z.object({ max_cost_usd: z.number().positive() });
export type CostLimitRequest = z.infer<typeof CostLimitRequest>;

// A saved set of values for the new-run form.
export const RunTemplate = z.object({
  id: Id,
  name: z.string().min(1).max(80),
  kind: RunKind,
  // With `workspace`: the repo whose tracker has the issue, or the workspace name again for a ticket named by a key.
  repo: z.string().min(1),
  // Ticket runs only: the target is the whole workspace of this name.
  workspace: WorkspaceName.optional(),
  // With `workspace` only: the repos the run takes (CreateRunRequest.picked_repos). Absent: every repo.
  picked_repos: PickedRepos.optional(),
  labels: MachineLabels.default([]),
  model: z.string().optional(),
  // Absent: the template says nothing, so the default agent counts.
  agent: AgentName.optional(),
  limits: Limits.default({}),
  // What the form held, when not a limit of its own (that one is in `limits`). "default": the default limit. "none": the
  // person removed the limit, that of a preset too. Absent: the template says nothing, so it gets no default.
  cost_limit: z.enum(["default", "none"]).optional(),
  // Ticket runs: "Approve a plan first" as the person set it. Absent: the template says nothing, so the preset decides.
  plan: z.boolean().optional(),
  priority: z.number().int().min(-100).max(100).default(0),
  // Prompt runs only.
  prompt: z.string().optional(),
  // Ticket runs only.
  change_type: ChangeType.optional(),
  instructions: z.string().optional(),
  // The project chosen for a target that is in several projects (CreateRunRequest.project). Absent: the form's default.
  project: z.string().optional(),
  // Ticket runs only: the preset the person chose (CreateRunRequest.preset). Absent: the form's default.
  preset: z.string().optional(),
});
export type RunTemplate = z.infer<typeof RunTemplate>;

const HttpUrl = z.url().regex(/^https?:\/\//i);

export const Settings = z.object({
  // Made by the server: it grows by one on every save. Send it back on PUT to have a save refused (409) when another
  // tab or user saved in between. A PUT without it is not checked (scripts, an older page). Absent from an older server.
  version: z.number().int().nonnegative().optional(),
  // Per repo alias: at most this many runs that hold a slot at the same time, over all machines.
  repo_limits: z.record(z.string(), z.number().int().positive()).default({}),
  // The server sends a RunNotification here with POST when a run starts to wait for the human
  // (to_evaluate, needs_attention) or ends (delivered, failed). The server only ever shows it masked.
  webhook_url: HttpUrl.optional(),
  // Send a RunNotification of type run.change_request too, when a delivered change request starts to need a look.
  // Absent: off.
  change_request_notice: z.boolean().optional(),
  // Public address of this UI, used for the link in a notification. Example: http://orchestrator:7400
  public_url: HttpUrl.optional(),
  templates: z.array(RunTemplate).max(50).default([]),
  // Shared memory, switched on per repo alias and per workspace name. Absent: off everywhere.
  memory: MemorySettings.optional(),
  // Automatic delivery. Read only here: it changes only through /api/auto-delivery, never through PUT /api/settings.
  auto_delivery: AutoDeliverySettings.optional(),
  // In the order of the UI. Absent: no project, every run is in "Other" (projectOf).
  projects: z.array(Project).optional(),
  // The switches of the suggestions advisor. Absent: every rule is on.
  advice: AdviceSettings.optional(),
  // The saved presets, in the order of the UI; the built-in ones (BUILTIN_PRESETS) are not listed. Absent: none.
  presets: z.array(RunPreset).optional(),
  // Read with newRunCostLimit.
  new_run_cost_limit_usd: z.number().positive().nullable().optional(),
  // The agent of a new run that names none. Absent: Claude.
  default_agent: AgentName.optional(),
});
export type Settings = z.infer<typeof Settings>;

const hasUserInfo = (url: string): boolean => {
  try {
    const u = new URL(url);
    return u.username !== "" || u.password !== "";
  } catch {
    return false;
  }
};

// Limits of a save. A value that is already stored passes whatever its size, so settings from before the limits still
// load and can still be saved; see settingsUpdateError.
export const SETTINGS_LIMITS = { repo: 200, model: 100, prompt: 20_000, instructions: MAX_INSTRUCTIONS_LENGTH, url: 2000, repoLimits: 500, repoLimit: 1000 } as const;

export const RunTemplateUpdate = RunTemplate.extend({
  kind: RunKind.exclude(["terminal"], "a template is for a prompt or a ticket run; a terminal run is started in a terminal"),
  project: ProjectId.optional(),
  // null removes it; absent keeps the stored one (a page or script that does not know it). The same for cost_limit and plan.
  preset: PresetId.nullable().optional(),
  cost_limit: RunTemplate.shape.cost_limit.unwrap().nullable().optional(),
  plan: z.boolean().nullable().optional(),
});

// Body of PUT /api/settings. webhook_url: absent or the masked value keeps the stored URL, "" removes it.
export const SettingsUpdate = Settings.extend({
  webhook_url: z
    .union([
      HttpUrl.max(SETTINGS_LIMITS.url).refine((url) => !hasUserInfo(url), "a webhook URL with a user name or password is not supported; put the secret in the path or the query"),
      z.literal(""),
    ])
    .optional(),
  templates: z.array(RunTemplateUpdate).max(50).default([]),
  // Accepted and ignored, so a page that sends back what it read still saves.
  auto_delivery: z.unknown().optional(),
  // Absent keeps the stored projects; [] deletes them all.
  projects: z.array(ProjectUpdate).optional(),
  // Absent keeps the stored presets; [] deletes them all.
  presets: z.array(PresetUpdate).optional(),
  // Absent keeps the stored value; null switches the default off.
  new_run_cost_limit_usd: z.number().positive().max(MAX_COST_LIMIT_USD).nullable().optional(),
  // Absent keeps the stored value; "claude" goes back to the default.
  default_agent: AgentName.optional(),
});
export type SettingsUpdate = z.infer<typeof SettingsUpdate>;

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

// The webhook URL often carries a secret in its path, query or subdomain, so reads keep only the scheme, the last
// two labels of the host and the port. An IP address or a one-label host (localhost) has no such part and stays whole.
export function maskWebhookUrl(url: string): string {
  const u = new URL(url);
  const labels = u.hostname.split(".");
  const host = u.hostname.startsWith("[") || IPV4.test(u.hostname) || labels.length <= 2 ? u.hostname : `****.${labels.slice(-2).join(".")}`;
  return `${u.protocol}//${host}${u.port === "" ? "" : `:${u.port}`}/****`;
}

// Any URL whose path is /**** (one trailing slash allowed) counts as masked, whatever its host.
export function isMaskedWebhookUrl(url: string): boolean {
  try {
    const path = new URL(url).pathname;
    return path === "/****" || path === "/****/";
  } catch {
    return false;
  }
}

// Longest `reason` in a RunNotification; a longer one is cut.
export const NOTIFICATION_REASON_MAX = 300;

export function maskSettings(settings: Settings): Settings {
  return settings.webhook_url === undefined ? settings : { ...settings, webhook_url: maskWebhookUrl(settings.webhook_url) };
}

export const settingsVersion = (settings: Settings): number => settings.version ?? 0;

// A change based on an older version would undo the other save, also a webhook URL that the masked value hides.
export const isStaleSettingsUpdate = (stored: Settings, update: SettingsUpdate): boolean =>
  update.version !== undefined && update.version !== settingsVersion(stored);

const sorted = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(sorted).join(",")}]`
    : value !== null && typeof value === "object"
      ? `{${Object.entries(value)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${JSON.stringify(k)}:${sorted(v)}`)
          .join(",")}}`
      : JSON.stringify(value);

const tooLong = (text: string | undefined, max: number): boolean => text !== undefined && text.length > max;
const cut = (text: string): string => (text.length > 40 ? `${text.slice(0, 40)}…` : text);

// The length limits of a save, in words for the user. Only new or changed values are checked. `usedProjectIds`: the id
// of every stored project, deleted or not; a new project with one of them is refused.
export function settingsUpdateError(stored: Settings, update: SettingsUpdate, usedProjectIds?: ReadonlySet<string>): string | null {
  const L = SETTINGS_LIMITS;
  const keys = Object.keys(update.repo_limits);
  if (keys.length > L.repoLimits && keys.length > Object.keys(stored.repo_limits).length) return `At most ${L.repoLimits} repos can have a limit.`;
  for (const [repo, limit] of Object.entries(update.repo_limits)) {
    if (stored.repo_limits[repo] === limit) continue;
    if (tooLong(repo, L.repo)) return `The repo name “${cut(repo)}” is longer than ${L.repo} characters.`;
    if (limit > L.repoLimit) return `The limit for ${cut(repo)} is more than ${L.repoLimit}.`;
  }
  if (update.public_url !== stored.public_url && tooLong(update.public_url, L.url)) return `The public URL is longer than ${L.url} characters.`;
  if (update.memory !== undefined) {
    const switches = Object.keys(update.memory.repos).length + Object.keys(update.memory.workspaces).length;
    if (switches > MEMORY_LIMITS.switches) return `At most ${MEMORY_LIMITS.switches} repos and workspaces can have a memory switch.`;
  }
  // The save keeps the stored rules that the update does not name (applySettingsUpdate).
  const others = (rules: object = {}) => Object.keys(rules).filter((id) => !ADVICE_RULE_IDS.includes(id));
  const kept = others(stored.advice?.rules);
  const rules = new Set([...kept, ...others(update.advice?.rules)]).size;
  if (rules > ADVICE_LIMITS.switches && rules > kept.length) return `At most ${ADVICE_LIMITS.switches} rules that this server does not know can have a switch for suggestions.`;
  const before = new Map(stored.templates.map((t) => [t.id, sorted(t)]));
  const storedCost = new Map(stored.templates.map((t) => [t.id, t.limits.max_cost_usd]));
  for (const t of update.templates) {
    if (before.get(t.id) === sorted(t)) continue;
    const cost = t.limits.max_cost_usd;
    const costError = cost === undefined ? null : costLimitValueError(0, cost, storedCost.get(t.id));
    if (costError !== null) return `The template “${t.name}”: ${costError}`;
    const field = tooLong(t.prompt, L.prompt)
      ? `prompt is longer than ${L.prompt} characters`
      : t.instructions !== undefined && t.kind !== "ticket"
        ? "instructions are only for a ticket template"
        : t.preset != null && t.kind !== "ticket"
          ? "preset is only for a ticket template"
        : t.workspace !== undefined && t.kind !== "ticket"
          ? "workspace is only for a ticket template"
        : t.picked_repos !== undefined && t.workspace === undefined
          ? "picked repos are only for a template on a whole workspace"
        : tooLong(t.instructions?.trim(), L.instructions)
        ? `instructions are longer than ${L.instructions} characters`
        : tooLong(t.repo, L.repo)
          ? `repo name is longer than ${L.repo} characters`
          : tooLong(t.model, L.model)
            ? `model name is longer than ${L.model} characters`
            : null;
    if (field !== null) return `The template “${t.name}”: its ${field}.`;
  }
  const presets = update.presets === undefined ? undefined : applyPresetsUpdate(stored.presets, update.presets);
  return projectsUpdateError(stored.projects, update.projects, usedProjectIds, update.version) ?? presetsUpdateError(stored.presets, presets, update.version) ?? defaultPresetsError(stored.projects, update.projects, presets ?? stored.presets);
}

// The stored template is the one with the same id, whatever its name and place are now.
function applyTemplatesUpdate(stored: readonly RunTemplate[], update: SettingsUpdate["templates"]): RunTemplate[] {
  return update.map(({ preset, cost_limit, plan, ...t }) => {
    const old = stored.find((s) => s.id === t.id);
    const kept = preset === undefined && t.kind === "ticket" ? old?.preset : (preset ?? undefined);
    const cost = t.limits.max_cost_usd !== undefined ? undefined : cost_limit === undefined ? old?.cost_limit : (cost_limit ?? undefined);
    const planned = plan === undefined ? old?.plan : (plan ?? undefined);
    return { ...t, ...(kept === undefined ? {} : { preset: kept }), ...(cost === undefined ? {} : { cost_limit: cost }), ...(planned === undefined ? {} : { plan: planned }) };
  });
}

export function applySettingsUpdate(stored: Settings, update: SettingsUpdate): Settings {
  const { webhook_url, auto_delivery, projects, presets, templates, ...rest } = update;
  void auto_delivery;
  const next: Settings = { ...rest, templates: applyTemplatesUpdate(stored.templates, templates), version: settingsVersion(stored) + 1 };
  if (projects !== undefined) next.projects = applyProjectsUpdate(stored.projects, projects);
  if (stored.auto_delivery !== undefined) next.auto_delivery = stored.auto_delivery;
  const kept = webhook_url === undefined || isMaskedWebhookUrl(webhook_url) ? stored.webhook_url : webhook_url === "" ? undefined : webhook_url;
  if (kept !== undefined) next.webhook_url = kept;
  // A page or script that does not know memory must not switch it off.
  if (next.memory === undefined && stored.memory !== undefined) next.memory = stored.memory;
  // The same for the suggestions, also for one rule that an older page does not know.
  if (stored.advice !== undefined) next.advice = next.advice === undefined ? stored.advice : { ...next.advice, rules: { ...stored.advice.rules, ...next.advice.rules } };
  if (next.change_request_notice === undefined && stored.change_request_notice !== undefined) next.change_request_notice = stored.change_request_notice;
  if (next.new_run_cost_limit_usd === undefined && stored.new_run_cost_limit_usd !== undefined) next.new_run_cost_limit_usd = stored.new_run_cost_limit_usd;
  if (next.default_agent === undefined && stored.default_agent !== undefined) next.default_agent = stored.default_agent;
  if (next.projects === undefined && stored.projects !== undefined) next.projects = stored.projects;
  const saved = presets === undefined ? stored.presets : applyPresetsUpdate(stored.presets, presets);
  if (saved !== undefined) next.presets = saved;
  if (next.projects !== undefined) next.projects = withoutDeletedDefaults(next.projects, stored.presets, next.presets);
  return next;
}

const NotifiedRevert = z.object({ state: z.enum(REVERT_STATES), merged_by: z.enum(["brt", "forge", "not_known"]).optional(), pr_url: z.string().optional() });

const notifiedRevert = ({ state, merged_by, pr_url }: RunRevert): z.infer<typeof NotifiedRevert> => ({ state, ...(merged_by === undefined ? {} : { merged_by }), ...(pr_url === undefined ? {} : { pr_url }) });

// What the webhook receives about a run: a fixed list of fields, never the prompt or other run text.
export const NotifiedRun = z.object({
  id: Id,
  kind: RunKind,
  repo: z.string(),
  state: RunState,
  // Ticket runs only: the title of the ticket.
  title: z.string().optional(),
  ticket: TicketRef.optional(),
  pr_url: z.string().optional(),
  // The forge of the run, when known; absent means GitHub. "gitlab": pr_url is a merge request.
  forge: ForgeName.optional(),
  // Workspace runs: the name of the workspace, and instead of pr_url one link per change request of the run.
  workspace: WorkspaceName.optional(),
  // merge: what the automatic merge did with the repo. revert: as `revert` below, for the repo.
  change_requests: z.array(z.object({ repo: RepoAlias, url: z.string(), no_longer_changed: z.literal(true).optional(), merge: z.enum(RUN_REPO_MERGE_STATES).optional(), revert: NotifiedRevert.optional() })).optional(),
  // "auto": delivered and merged without a person.
  delivered_by: z.literal("auto").optional(),
  // An automatic delivery (merged or not) on a repo where no required check of the forge is known.
  no_independent_check: z.literal(true).optional(),
  // A person asked to take the automatic delivery back. pr_url: the change request of the revert.
  revert: NotifiedRevert.optional(),
  updated_at: Timestamp,
});
export type NotifiedRun = z.infer<typeof NotifiedRun>;

export function notifiedRun(run: Run): NotifiedRun {
  const out: NotifiedRun = { id: run.id, kind: run.kind, repo: run.repo, state: run.state, updated_at: run.updated_at };
  if (run.ticket_title !== undefined) out.title = run.ticket_title;
  if (run.ticket !== undefined) out.ticket = { number: run.ticket.number, ...(run.ticket.repo !== undefined ? { repo: run.ticket.repo } : {}) };
  if (run.pr_url !== undefined) out.pr_url = run.pr_url;
  if (run.forge !== undefined) out.forge = run.forge;
  if (run.workspace !== undefined) out.workspace = run.workspace;
  if (run.delivered_by !== undefined) out.delivered_by = run.delivered_by;
  if (run.merge?.no_independent_check === true) out.no_independent_check = true;
  if (run.revert !== undefined) out.revert = notifiedRevert(run.revert);
  if (run.change_requests !== undefined) {
    out.change_requests = run.change_requests.map((cr) => ({
      repo: cr.repo,
      url: cr.url,
      ...(cr.no_longer_changed ? { no_longer_changed: true as const } : {}),
      ...(cr.merge === undefined ? {} : { merge: cr.merge.state }),
      ...(cr.revert === undefined ? {} : { revert: notifiedRevert(cr.revert) }),
    }));
  }
  return out;
}

const nameLength = (name: string): number => Array.from(name).length;

export const NotifiedProject = z.object({ id: z.string(), name: z.string().refine((name) => nameLength(name) <= PROJECT_LIMITS.name) });
export type NotifiedProject = z.infer<typeof NotifiedProject>;

// The project of the run for the webhook: projectOf with the projects of the moment it is sent, so a renamed project
// goes out with its new name and a deleted one is derived again. Undefined for "Other".
export function notifiedProject(run: Run, projects: readonly Project[] | undefined): NotifiedProject | undefined {
  const project = projectOf(run, projects);
  if (project === OTHER_PROJECT) return undefined;
  const name = nameLength(project.name) > PROJECT_LIMITS.name ? `${Array.from(project.name).slice(0, PROJECT_LIMITS.name - 1).join("")}…` : project.name;
  return { id: project.id, name };
}

export const RunNotification = z.object({
  // run.revert: the state of the run did not change; the revert of its automatic delivery ended or needs a person.
  // run.change_request: its open change request started to need a look; `reason` says why in fixed words.
  type: z.enum(["run.state", "run.revert", "run.change_request"]),
  run: NotifiedRun,
  // The project of the run, so one receiver can route by project. Absent for a run in "Other" and when no project
  // is defined. Not in `run`: Run.project is the stored id only.
  project: NotifiedProject.optional(),
  // Why the run is in this state, when the server knows it: the attention reason or why the session ended. It can
  // quote an error of the runner, git, the forge or a setup command.
  reason: z.string().max(NOTIFICATION_REASON_MAX).optional(),
  // Link to the run in the UI, when `public_url` is set.
  url: z.string().optional(),
});
export type RunNotification = z.infer<typeof RunNotification>;

export const EvaluateRequest = z.object({
  decision: EvaluationDecision,
  // use_local_copy: only for a run with base_not_fetched (see localCopyRefusal).
  // use_remote_branch and use_other_branch: only for a run with remote_branch_found (see remoteBranchRefusal).
  // Required for request_changes: it is sent to the implement session.
  text: z.string().optional(),
  // approve only: deliver although the gates did not pass. Recorded in the evaluation event.
  override: z.boolean().default(false),
  // approve only, required there: the tree of the evidence the human looked at. 409 when the run has a
  // newer captured tree, so an old browser tab cannot approve a change it never showed.
  tree: z.string().optional(),
  // approve of a workspace run, required there instead of `tree`: the tree of every changed repo, as the evidence
  // pack lists them (`trees`). 409 unless they are exactly the trees of the last capture.
  trees: RepoTrees.optional(),
  // approve only: the entries (`fix` of blockers_sent_to_fix) whose blockers the person saw and confirmed. 409 unless
  // it names every one of the run (disputeRefusal), also with override and when a failed delivery is tried again.
  confirmed_disputes: z.array(z.number().int().positive()).max(1000).optional(),
  // use_other_branch only, required there: the new name of the run branch.
  branch: RunBranchName.optional(),
  // request_changes and discard with a text only: keep the text as a memory node of the repo or workspace (see
  // RememberRequest). Checked only after the decision is recorded, so a problem here never refuses the decision.
  remember: z.unknown().optional(),
});
export type EvaluateRequest = z.infer<typeof EvaluateRequest>;

// POST /api/runs/:id/answers. report and entry as in DecisionEntry; decision is the text that the person saw.
export const AnswerDecisionsRequest = z.object({
  report: z.number().int().positive(),
  answers: z
    .array(
      z.object({
        entry: z.number().int().nonnegative(),
        decision: z.string(),
        answer: DecisionAnswer,
        // change only, required there: it is sent to the implement session.
        text: z.string().optional(),
      }),
    )
    .min(1)
    .max(100),
});
export type AnswerDecisionsRequest = z.infer<typeof AnswerDecisionsRequest>;

// Answer of POST /api/runs/:id/evaluate: the run, and `memory` only when the request had `remember`.
export const EvaluateAnswer = Run.extend({ memory: EvaluationMemory.optional() });
export type EvaluateAnswer = z.infer<typeof EvaluateAnswer>;

export const SendMessageRequest = z.object({ text: z.string().min(1) });
export type SendMessageRequest = z.infer<typeof SendMessageRequest>;

// code: for a refusal the page acts on. project_guard: the save would take a repo or workspace that is switched on out of
// a project; it needs the routes of /api/projects.
export const ApiError = z.object({ error: z.string(), code: z.string().optional() });
export type ApiError = z.infer<typeof ApiError>;

/**
 * HTTP API of the orchestrator. Bodies are JSON. Errors are `ApiError` with a 4xx or 5xx status.
 *
 *   GET    /api/health                      -> { ok: true, protocol: PROTOCOL_VERSION }   no database access
 *
 *   GET    /api/machines                    -> Machine[]
 *   POST   /api/machines   EnrolMachineRequest -> 201 MachineToken   409 when the id exists
 *   PATCH  /api/machines/:id  UpdateMachineRequest -> Machine
 *   POST   /api/machines/:id/token          -> MachineToken     a new token; the old one stops working
 *   POST   /api/machines/:id/preflight      -> 202 Machine      runs the preflight now; 409 or 429 per preflightRunRefusal
 *   DELETE /api/machines/:id                -> 204              409 while it is online or has runs that are not final
 *
 *   GET  /api/runs                          -> Run[]            newest first
 *   POST /api/runs            CreateRunRequest -> 201 Run       409 when machine_id is unknown or disabled
 *
 * A new run is `queued` with no machine. The scheduler gives it, oldest first, to a machine that is online,
 * enabled, not draining, has the repo and every label of the run, and has a free slot. Until then
 * `queued_reason` says what the run waits for.
 *   GET  /api/runs/:id                      -> Run
 *   GET  /api/runs/:id/events?after=<cursor> -> StoredEvent[]   ascending cursor
 *   GET  /api/runs/:id/stats                -> RunStats         numbers per stage and per tool, from the stored events
 *   POST /api/runs/:id/messages  SendMessageRequest -> 202 {}
 *   POST /api/runs/:id/interrupt            -> 202 {}
 *   POST /api/runs/:id/stop                 -> 202 {}
 *
 * The three POST routes under /api/runs/:id answer 202 when the command is sent to the runner, before the
 * runner confirms it. messages and interrupt answer 409 when the run has no session yet. All three answer 409
 * when the run is in a final state or its machine is offline. stop also works for a queued run (it is
 * discarded at once) and for a preparing run. A command that fails later appears as a `log` event of the run.
 *
 * Management:
 *   PATCH /api/runs/:id  UpdateRunRequest   -> Run              priority; 409 unless the run is queued
 *   POST  /api/runs/:id/cost-limit  CostLimitRequest -> Run     ticket runs; 409 per costLimitRefusal and
 *                                                               costLimitValueError. Stores cost_limit.changed.
 *                                                               A run that is stoppedByCostLimit goes back to
 *                                                               work in a new implement session.
 *   GET   /api/settings                     -> Settings
 *   PUT   /api/settings  SettingsUpdate     -> Settings         replaces all settings; 409 when `version` is
 *                                                               not the stored one (another save came first)
 *   GET   /api/advice                       -> AdviceLog        suggestions advisor (advice.ts): dismissed ones, counts
 *   GET   /api/advice/runs?RunDigestQuery   -> RunDigests       the last DIGEST_RUNS finished runs of ADVICE_DAYS days
 *   GET   /api/advice/fetch-failures        -> FetchFailures    of the last FETCH_FAILURE_DAYS days
 *   POST  /api/advice/log  RecordAdviceRequest -> 204
 *   POST  /api/advice/show-again  AdviceKey -> 204
 *   GET   /api/events?after=<cursor>&limit=<n> -> StoredEvent[] events of all runs, ascending cursor;
 *                                                               limit 1 to 2000, default 500.
 *                                                               Optional `since` and `until` (ISO times,
 *                                                               inclusive) keep the events whose envelope ts
 *                                                               is in the window; 400 for a bad time or since
 *                                                               after until. `carry=state` (needs since) adds
 *                                                               the older state, stage, gate, title and prompt
 *                                                               events of every run with an event in the window.
 *
 * Shared memory (schemas in memory.ts). Every route names its scope with ?repo=<alias> or ?workspace=<name>:
 *   GET    /api/memory/scopes               -> MemoryScopes     repos and workspaces with a switch, a node or a log line
 *   GET    /api/memory/nodes                -> MemoryNodeList   filters kind, status, q, path; limit, offset;
 *                                                               hidden=1 with memory off: ids and kinds, no text
 *   POST   /api/memory/nodes  CreateMemoryNodeRequest -> 201 MemoryNodeAnswer   409 when memory is off there
 *   GET    /api/memory/nodes/:id            -> MemoryNodeAnswer
 *   PATCH  /api/memory/nodes/:id  UpdateMemoryNodeRequest -> MemoryNodeAnswer
 *   POST   /api/memory/nodes/:id/retire  RetireMemoryNodeRequest -> MemoryNodeAnswer
 *   POST   /api/memory/nodes/:id/restore    -> MemoryNodeAnswer
 *   DELETE /api/memory/nodes/:id            -> 204
 *   GET    /api/memory/log                  -> MemoryLogPage    newest first; node, before, limit
 *
 * Automatic delivery (schemas in auto-delivery.ts). Read only by the decision in shadow mode: nothing acts on it. Writes need the login cookie
 * of a person (401 with an Authorization header, also with BRT_AUTH=off); PUT /api/settings never changes it:
 *   GET  /api/auto-delivery                 -> AutoDeliveryState
 *   PUT  /api/auto-delivery/repos/:alias/enabled  SetAutoDeliveryEnabledRequest -> AutoDeliveryState
 *   PUT  /api/auto-delivery/workspaces/:name/enabled  SetAutoDeliveryEnabledRequest -> AutoDeliveryState
 *   PUT  /api/auto-delivery/repos/:alias/condition  SetAutoDeliveryConditionRequest -> AutoDeliveryState
 *   POST /api/auto-delivery/stop  StopAutoDeliveryRequest -> AutoDeliveryState
 *   POST /api/auto-delivery/release  ReleaseAutoDeliveryRequest -> AutoDeliveryState
 *   GET  /api/auto-delivery/projects/:id/binding  -> ProjectBindingCandidate
 *   PUT  /api/auto-delivery/projects/:id/enabled  SetProjectDeliveryEnabledRequest -> AutoDeliveryState
 *   GET  /api/auto-delivery/log             -> SettingsLogPage  newest first; repo, workspace, project or scope; before, limit
 *   POST /api/projects/:id/members/remove  RemoveProjectMemberRequest -> Settings
 *   DELETE /api/projects/:id  DeleteProjectRequest -> Settings
 *                                           the changes PUT /api/settings refuses (409, code project_guard)
 *
 * The scheduler places queued runs by priority (higher first), then by age. A run is placed only when the
 * machine has a free slot (the smaller of its capacity and its `slot_limit`), the project of the run (projectOf) has
 * fewer runs holding a slot than its `slot_limit`, and the repo has fewer runs holding a slot than its entry in
 * `repo_limits`. `queued_reason` names the limit a run waits for, the project limit first. A workspace run
 * counts for every repo of its workspace (the repos its machine reports), and waits while any of them is at its limit.
 * For a delivered run with an open PR the server asks the runner for the PR state every few minutes
 * (`pr.status`) and keeps `pr_state` and `pr_checks` on the run. A workspace run gets one `pr.status` per entry of
 * `change_requests` and keeps `state` and `checks` on that entry. When no pull request has the branch it sets
 * `pr_not_found_since` and asks less often, up to once per hour.
 *
 * Ticket runs:
 *   GET  /api/runs/:id/evidence             -> EvidencePack     built from the stored events
 *   POST /api/runs/:id/evaluate  EvaluateRequest -> 202 Run
 *   POST /api/runs/:id/answers   AnswerDecisionsRequest -> 202 Run
 *
 * evaluate is accepted in `to_evaluate` and `needs_attention`.
 *   approve          409 unless the gates passed or `override` is true; the run goes to `delivering`, then
 *                    `delivered` with `pr_url`, or back to `needs_attention` when the delivery failed
 *                    (approve again retries it). 409 too when review blockers went to a fix round or
 *                    to a person, or a review that decided nothing had some, and `confirmed_disputes` does not name that entry
 *   request_changes  400 without text; the text goes to the implement session, then gates and review again
 *   discard          stops the run
 * answers      the same states; 409 when `report` is not the latest report, an entry differs from the stored one or has
 *              an answer already; 400 for a change without a text. Only accepts: the answers are stored and no session
 *              starts. With a change: one implement round gets all changes together, as after request_changes.
 *
 * A message sent with /messages to a ticket run goes to the implement session; when its turn ends the
 * gates run again. Runs in `to_evaluate` and `needs_attention` do not hold a slot of their machine.
 * Prompt runs have no evidence and no evaluation (404 and 409).
 *
 * Login:
 *   GET  /api/session                       -> SessionInfo      always open
 *   POST /api/login   LoginRequest          -> 204 + cookie     the token of a user or the shared token;
 *                                                               401 wrong token; 429 after too many tries
 *   POST /api/logout                        -> 204              the cookie stops working
 *   GET  /api/health                        -> open, for health checks
 *   GET  /metrics                           -> Prometheus text  needs the login cookie or
 *                                                               `Authorization: Bearer <metrics token>`
 * Every other /api route and the feed upgrade answer 401 without a valid login cookie. The runner hub is
 * not part of this: a runner proves itself with its machine token.
 *
 * Terminal runs (kind "terminal") are read-only: messages, interrupt, stop, evaluate and PATCH answer 409.
 * They are created by a runner (`terminal.session` frame), never with POST /api/runs (400). They hold no
 * slot, have no limits, and go from `running` to `ended` when the session ends or its machine reports
 * nothing about it for a long time.
 *
 * Every /api request and the feed upgrade answer 403 when the Host is not an allowed name or the Origin is
 * another site. A POST with a body needs content-type application/json (415 otherwise).
 *
 * WebSocket endpoints:
 *   /api/feed   browser feed, frames below
 *   /hub        runner hub, `Authorization: Bearer <token>`, frames in frames.ts. The token belongs to one
 *               machine: `hello.machine_id` must be that machine, and events are accepted only for its runs.
 */
export const API_PREFIX = "/api";
export const FEED_PATH = "/api/feed";
export const HUB_PATH = "/hub";

const Subscribe = z.object({
  type: z.literal("subscribe"),
  run_id: Id,
  // The server first replays stored events of the run with cursor > after, then sends new ones.
  after: z.number().int().nonnegative().default(0),
});

const Unsubscribe = z.object({
  type: z.literal("unsubscribe"),
  run_id: Id,
});

export const FeedClientFrame = z.discriminatedUnion("type", [Subscribe, Unsubscribe]);
export type FeedClientFrame = z.infer<typeof FeedClientFrame>;

// After connect the server sends one `run` frame per run and one `machine` frame per machine,
// one `settings` frame, then a `ready` frame, then a new `run`, `machine` or `settings` frame on every change.
// A `machine_removed` frame follows when a machine is deleted.
const FeedRun = z.object({ type: z.literal("run"), run: Run });
const FeedMachine = z.object({
  type: z.literal("machine"),
  machine: Machine,
  // true: the preflight did not change and `machine.preflight` is left out; keep the one you have. A frame of the
  // snapshot after connect always carries the preflight.
  preflight_unchanged: z.literal(true).optional(),
});
const FeedMachineRemoved = z.object({ type: z.literal("machine_removed"), id: Id });
// auto_delivery_mode: see AutoDeliveryState.mode. Absent: an older server, which only records decisions.
const FeedSettings = z.object({ type: z.literal("settings"), settings: Settings, auto_delivery_mode: AutoDeliveryMode.optional() });
// web_build: the build of the page that the server serves now. A page of another build offers a reload. Absent: an older
// server, or one without a built page.
const FeedReady = z.object({ type: z.literal("ready"), web_build: z.string().optional() });
const FeedEvent = z.object({ type: z.literal("event"), event: StoredEvent });
// Ends the stored events that a subscribe asked for: what the client has of this run is complete.
const FeedSubscribed = z.object({ type: z.literal("subscribed"), run_id: Id });
const FeedError = z.object({ type: z.literal("error"), error: z.string() });

// States in which a run works and can report an activity.
export const ACTIVITY_RUN_STATES: ReadonlySet<RunState> = new Set<RunState>(["preparing", "running", "delivering"]);
export const ACTIVITY_TOOL_MAX = 64;
export const ACTIVITY_TARGET_MAX = 80;
// The last tool call of a working run, sent to every feed client, at most once per run every 2 s; the last
// one of a burst is always sent. The snapshot after connect carries the known ones after the `run` frames.
// Memory only: nothing is stored, and it ends when the run leaves the working states.
const FeedActivity = z.object({
  type: z.literal("activity"),
  run_id: Id,
  at: Timestamp,
  // The tool name of the last tool.started of the run.
  tool: z.string().max(ACTIVITY_TOOL_MAX),
  // Only for a tool that names one file: the file name without its folder.
  target: z.string().max(ACTIVITY_TARGET_MAX).optional(),
  // When the call ended (tool.finished or policy.denied). Absent: it is still open.
  ended_at: Timestamp.optional(),
  // true: the turn or the session ended before the call reported its end, so its end is not known.
  end_unknown: z.literal(true).optional(),
  // true: the call happened earlier than it reached the server (a backlog of the runner): show it, it is not news.
  late: z.literal(true).optional(),
});
export type FeedActivity = z.infer<typeof FeedActivity>;

// Cut by code points, so a surrogate pair is never split, and never past `max` UTF-16 units.
export function cutText(text: string, max: number): string {
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

// The client reads an activity frame leniently: a newer server may send longer values or more fields.
export function readFeedActivity(json: unknown): FeedActivity | null {
  if (typeof json !== "object" || json === null) return null;
  const raw = json as Record<string, unknown>;
  const cut = (v: unknown, max: number) => (typeof v === "string" ? cutText(v, max) : v);
  const parsed = FeedActivity.safeParse({
    type: raw.type,
    run_id: raw.run_id,
    at: raw.at,
    tool: cut(raw.tool, ACTIVITY_TOOL_MAX),
    ...(raw.target !== undefined ? { target: cut(raw.target, ACTIVITY_TARGET_MAX) } : {}),
    ...(raw.ended_at !== undefined ? { ended_at: raw.ended_at } : {}),
    ...(raw.end_unknown === true ? { end_unknown: true } : {}),
    ...(raw.late === true ? { late: true } : {}),
  });
  return parsed.success ? parsed.data : null;
}

export const FeedServerFrame = z.discriminatedUnion("type", [FeedRun, FeedMachine, FeedMachineRemoved, FeedSettings, FeedReady, FeedEvent, FeedSubscribed, FeedError, FeedActivity]);
export type FeedServerFrame = z.infer<typeof FeedServerFrame>;
