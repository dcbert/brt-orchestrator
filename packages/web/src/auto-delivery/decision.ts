import { DECISION_CHECKS, isAutomaticDecision, type DecisionCheck, type DecisionCheckId, type DecisionReason, type DeliveryDecision, type DiffFile, type EvidencePack, type PersonActionKind, type WarningKind } from "@brt/protocol";
import { isolate } from "./text.ts";

// The recorded decision, for "Why this run waits for you".

export const CHECK_LABEL: Readonly<Record<DecisionCheckId, string>> = {
  setting: "Setting on and bound",
  run: "A ticket run, changed after any action of a person",
  runner: "Runner online and able to merge",
  gates_green: "No required gate failed",
  real_gates: "Real gates of the repo",
  no_open_warnings: "No open warnings",
  size: "Size within the limit",
  protected_paths: "Protected paths untouched",
};

// Checks that rest on facts only a runner reports: the server cannot check them itself.
export const RUNNER_CLAIMED: ReadonlySet<DecisionCheckId> = new Set(["gates_green", "real_gates", "size", "protected_paths"]);

export const checkLabel = (id: string): string => (Object.hasOwn(CHECK_LABEL, id) ? CHECK_LABEL[id as DecisionCheckId] : `Other check (${isolate(id, 60)})`);

export const WARNING_WORDS: Readonly<Record<WarningKind, string>> = {
  blocker_finding: "a blocker finding of the review",
  major_finding: "a major finding of the review",
  disputed_blocker: "a blocker of an earlier review that may still be open",
  no_review: "no valid review",
  open_decision: "a decision made without you",
  no_gates: "no gates configured",
  repo_no_gates: "a repo without gates",
  baseline_broken: "a gate broken on the base commit",
  constraint_failed: "a failed constraint",
  check_incomplete: "a required gate in which no test passed, or a repo without a required gate",
  fewer_tests_passed: "a required gate in which fewer tests passed than before",
  environment_changed: "a changed Python environment of the gates",
  change_got_smaller: "a change that was too large and got smaller since",
  changed_during_gates: "files changed while the gates ran",
  touched_during_gates: "files touched while the gates ran",
  unreadable_change: "a file not in the patch in full",
  binary_file: "a binary file",
  gitattributes_changed: ".gitattributes changed",
  ignored_paths: "ignore rules that hide paths",
  repo_setup_error: "setup failed in a repo",
  repo_sandbox_opened: "the repo's gates.json entry opens the gate sandbox",
  issue_not_picked: "the issue's repo is not picked",
  report_problems: "report problems",
  unfetched_base: "started from the local copy",
  remote_branch: "the branch is already on the remote",
  branch_choice: "a branch choice of a person",
  other_branch: "the run is on another branch than it should be",
  sandbox_opened: "the gate sandbox was opened for the run",
  gate_sandbox_off: "gates ran without the gate sandbox",
  gate_sandbox_unreported: "a round did not report the gate sandbox",
  gate_net_fallback: "the gate network fell back from the proxy",
  gate_net_host: "the gates use the host network",
  gate_cache_shared: "the gates share a cache",
  gate_allow_opened: "the worker opens targets to the gates",
  policy_denials: "policy denials",
  events_lost: "lost events of the run",
  credential_in_change: "a credential in a changed line",
};

const warningWords = (kind: string | undefined): string =>
  kind !== undefined && Object.hasOwn(WARNING_WORDS, kind) ? WARNING_WORDS[kind as WarningKind] : `other warning (${isolate(kind ?? "no kind given", 60)})`;

const MACHINE_DETAIL: Readonly<Record<string, string>> = {
  no_machines: "no machine is bound to it",
  no_machine: "the run has no machine the server knows",
  not_listed: "the run's machine is not bound to it",
  enrolled_again: "the run's machine was enrolled again after it was bound",
  shared_token: "the run's machine connects with the shared runner token",
};

const ACTION_WORDS: Readonly<Record<PersonActionKind, string>> = {
  approve: "an approval",
  request_changes: "a request for changes",
  discard: "a discard",
  use_local_copy: "continue from the local copy",
  use_remote_branch: "continue the branch on the remote",
  use_other_branch: "another branch name",
  message: "a message",
  cost_limit: "a changed cost limit",
  implement_again: "new work after a message, a request or a raised cost limit",
  interrupted: "an interrupted turn",
  stop: "a stop",
  push_branch: "a push of the run branch",
  decision_answer: "an answer to an open decision",
};

const FORGE_ACT_WORDS: Readonly<Record<string, string>> = {
  closed: "was closed",
  merged: "was merged",
  not_open: "was not open any more",
  draft: "was set back to draft",
  base_branch_differs: "got another base branch",
  auto_merge_on: "was set to merge by itself",
  head_moved: "got a commit that BRT did not make",
  branch_deleted: "lost its branch",
  other: "was changed",
};

const PATH_DETAIL: Readonly<Record<string, string>> = {
  empty: "an empty path",
  too_long: "too long",
  odd_character: "a control, format or private-use character",
  not_normalized: "not in a normal Unicode form",
  not_relative: "not relative to the repo",
  quoted: "a quoted name",
  empty_folder: "an empty folder name",
  dot_folder: "a . or .. folder",
  trailing_dot_or_space: "a name that ends with a dot or a space",
};

const PRESET_WORDS: Readonly<Record<string, string>> = {
  review_off: "has no review",
  review_instructions: "gives the reviewer instructions",
  unreadable: "cannot be read",
};

const fromTable = (table: Readonly<Record<string, string>>, key: string | undefined): string =>
  key !== undefined && Object.hasOwn(table, key) ? (table[key] as string) : `other (${isolate(key ?? "none", 60)})`;

export type ReasonContext = { fileName: (repo: string | undefined, index: number) => string | undefined };

const fileText = (r: DecisionReason, ctx: ReasonContext): string => {
  if (r.file === undefined) return "a file";
  const name = ctx.fileName(r.repo, r.file);
  return name === undefined ? `file ${r.file + 1} of the change` : isolate(name, 120);
};
const levelText = (r: DecisionReason) => (r.name === undefined ? (r.level ?? "level") : `${r.level ?? "level"} ${isolate(r.name, 100)}`);
const projectText = (r: DecisionReason) => `the project ${isolate(r.project_name ?? r.project ?? "?", 60)}`;
const what = (r: DecisionReason) => (r.detail === "files" ? "file" : "line");

// Every reason code the decision code writes, with its sentence. The keys are the type, so a code the page does not
// know cannot be written here by mistake, and a test compares them with the codes of the decision code.
export const REASON_TEXT = {
  setting_unreadable: () => "The stored setting cannot be read, so every level counts as off.",
  stopped: () => "All automatic delivery is stopped (the stop switch in Settings).",
  stopped_by_server: () => "The server runs with BRT_AUTO_DELIVERY=off: only its operator can start automatic delivery again.",
  stop_unreadable: () => "The stored stop switch cannot be read, so it counts as stopped.",
  login_off: () => "The server runs without login (BRT_AUTH=off), so every level counts as off.",
  no_level: () => "No level of the setting applies to this kind of run.",
  level_not_set: (r) => `Automatic delivery is not set for ${levelText(r)}: a person approves.`,
  level_off: (r) => `Automatic delivery is off for ${levelText(r)}.`,
  level_not_bound: (r) => `${levelText(r)} is switched on, but not bound to a forge project and machines. Switch it on again in Settings.`,
  machine_not_bound: (r) => `Not bound for ${levelText(r)}: ${fromTable(MACHINE_DETAIL, r.detail)}.`,
  project_unknown: (r) => `The forge project of ${levelText(r)} for this run cannot be read for sure (the runner's report).`,
  project_differs: (r) => `The forge project of this run is not the one bound to ${levelText(r)} (the runner's report).`,
  projects_unreadable: () => "The stored projects cannot be read, so every project counts as not allowing it.",
  project_missing: () => "The project this run was started for was deleted: a person approves.",
  repos_outside_project: (r) => (r.project === undefined ? "Changed by a workspace run, and in a project the workspace is not in: a person approves." : `Outside ${projectText(r)} of this workspace run: a person approves.`),
  project_level_not_set: (r) => `Automatic delivery is not set for ${projectText(r)}: a person approves.`,
  project_level_off: (r) => `Automatic delivery is off for ${projectText(r)}.`,
  project_level_not_bound: (r) => `Automatic delivery is on for ${projectText(r)}, but its members were never confirmed. Switch it on again in Settings.`,
  not_bound_member: (r) => `${levelText(r)} is not a member of ${projectText(r)} that a person confirmed when switching the project on.`,
  not_ticket_run: () => "Only a ticket run could qualify for delivery without a person.",
  preset: (r) => `The preset of the run ${fromTable(PRESET_WORDS, r.detail)}: a person approves.`,
  verify_only: () => "A verify-only run delivers nothing.",
  plan_step: (r) => (r.detail === "without" ? "This run started with a plan step and a person went on without a plan: a person approves the change." : "A person approved a plan, not this change."),
  local_copy: () => "The run started from the local copy of the default branch.",
  started_through_mcp: () => "A Claude Code session started this run through MCP: a person approves it.",
  started_by_schedule: () => "A schedule started this run: a person approves it.",
  person_acted: () => "A person acted on this run after it started: an evaluation, a message or a raised cost limit (rules of a decision before version 3).",
  acted_after_capture: (r) => `A person acted on this run (${fromTable(ACTION_WORDS, r.detail)}) after the gate round of this change started. Only a change made after your last action can qualify.`,
  person_stepped_in: (r) => `A person had to step in (${fromTable(ACTION_WORDS, r.detail)}): a person approves this run, also after later rounds.`,
  request_open: () => "A request for changes is not yet answered by a new gate round.",
  branch_pushed: () => "A person had the run branch pushed before the approval: a person approves this run.",
  person_approved: () => "A person already approved this run once: a person decides its delivery for the rest of the run.",
  discarded: () => "A person discarded this run.",
  stopped_by_person: () => "A person stopped this run: a person decides its delivery for the rest of the run.",
  branch_chosen: () => "A person chose how to go on when the run branch was already on the remote.",
  action_unknown: () => "The run has a person action of a kind this decision code does not know.",
  action_order_unknown: () => "The order of a person's action and the capture of this change cannot be proven.",
  acted_on_forge: (r) => `A change request of the run branch ${fromTable(FORGE_ACT_WORDS, r.detail)} on the forge: a person decides about every later delivery of this run.`,
  delivery_unknown: () => "The result of an earlier delivery of this run is not known, and BRT may not know its change request: a person decides about every later delivery.",
  runner_offline: () => "The machine of the run is offline.",
  runner_cannot_merge: () => "The runner of the machine does not say that it can merge: it is older than the merge step. Update it.",
  runner_cannot_check: () => "The runner of the machine does not say that it checks a change request before it delivers: it is too old. Update it.",
  method_rebase: () => "The merge method of the repo is rebase, and the runner does not merge that way yet: a person approves.",
  gitlab_not_verified: () => "The repo is on GitLab, and merging there is not verified yet: a person approves.",
  forge_unsupported: () => "The runner cannot merge on the forge of the repo: a person approves.",
  gates_not_passed: () => "The gates did not pass on this change.",
  no_tree: () => "No tree of the change was captured.",
  no_gate_round: () => "No gate round ran.",
  gates_not_configured: () => "No gates are configured.",
  no_real_gate: () => "No required gate of the repo's own passed in this round and on the base commit.",
  baseline_broken: (r) => `The gate ${isolate(r.gate_id ?? "", 80)} is broken on the base commit.`,
  skips_unknown: (r) => `The gate ${isolate(r.gate_id ?? "", 80)} may have skipped every test: the worker is older and does not say. Update it.`,
  gate_error: (r) => `The gate ${isolate(r.gate_id ?? "", 80)} ended with an error.`,
  gate_set_changed: () => "The gates of this round are not the gates of the first round.",
  gates_hash_missing: () => "The hash of the worker's gates file is missing for the first or the last round.",
  gates_hash_changed: () => "The worker's gates file changed between the first and the last round.",
  warning: (r) => `Open warning: ${warningWords(r.kind)}.`,
  no_diff: () => "No change was captured.",
  limit_unreadable: (r) => `The ${what(r)} limit cannot be read.`,
  size_unreadable: (r) => `The ${what(r)} count of the change cannot be read.`,
  too_many_lines: (r) => `Size: ${r.value ?? "?"} changed lines, limit ${r.limit ?? "?"}.`,
  too_many_files: (r) => `Size: ${r.value ?? "?"} files, limit ${r.limit ?? "?"}.`,
  diff_cut: () => "The patch was cut, so not every file can be checked.",
  protected_path_invalid: (r) => `The protected path ${isolate(r.glob ?? "", 120)} of the setting is not valid.`,
  rename_without_old_path: (r, ctx) => `${fileText(r, ctx)} was renamed, and its old path is not known.`,
  protected_path: (r, ctx) => `${fileText(r, ctx)} matches the protected path ${isolate(r.glob ?? "", 120)}.`,
  path_not_judged: (r, ctx) => `${fileText(r, ctx)} cannot be judged: ${fromTable(PATH_DETAIL, r.detail)}.`,
  stopped_since_base_merge: () => "Automatic delivery was stopped, or switched off for the repo, the machine or a project of the run, after the base branch moved: a person approves, also when it was started again.",
  merged_before: () => "A repo of an earlier automatic delivery of this run is merged, or may be: a person decides from then on.",
  repo_dropped: () => "It was delivered before and is not part of the change any more: a person approves.",
  same_project: () => "Another repo of this run has the same project path on the forge, so the two cannot be told apart: a person approves.",
  projects_changed: () => "The projects of the run changed after the first decision of this delivery.",
  method_changed: () => "The merge method of the repo changed after the first decision of this delivery.",
  merge_changed_files: (r, ctx) => `${fileText(r, ctx)} was not part of the change before the new base was merged into the run branch.`,
  symlink: (r, ctx) => `${fileText(r, ctx)} is a symbolic link.`,
  submodule: (r, ctx) => `${fileText(r, ctx)} is a submodule.`,
} satisfies Record<string, (r: DecisionReason, ctx: ReasonContext) => string>;

export type ReasonCode = keyof typeof REASON_TEXT;

export function reasonText(r: DecisionReason, ctx: ReasonContext): string {
  const text = Object.hasOwn(REASON_TEXT, r.code) ? REASON_TEXT[r.code as ReasonCode](r, ctx) : `Other reason (${isolate(r.code, 60)}).`;
  return r.repo === undefined ? text : `Repo ${isolate(r.repo, 100)}: ${text}`;
}

export function packFileName(pack: EvidencePack): ReasonContext["fileName"] {
  return (repo, index) => {
    const files: readonly DiffFile[] | undefined = repo === undefined ? pack.diff?.files : pack.repos?.find((r) => r.repo === repo)?.diff?.files;
    return files?.[index]?.path;
  };
}

export type DecisionView =
  | { kind: "error"; error: string }
  // shadow: the server only recorded it. Otherwise a check right before the delivery stopped a run that still waits.
  | { kind: "would_qualify"; shadow: boolean; checks: DecisionCheck[] }
  | { kind: "person"; checks: DecisionCheck[]; stops: number };

// The result is read only through isAutomaticDecision. Failed checks come first, each in the order of the decision.
export function decisionView(decision: DeliveryDecision): DecisionView {
  if (decision.error !== undefined) return { kind: "error", error: decision.error };
  const order = (c: DecisionCheck) => {
    const i = (DECISION_CHECKS as readonly string[]).indexOf(c.id);
    return i < 0 ? DECISION_CHECKS.length : i;
  };
  const checks = [...decision.checks].sort((a, b) => Number(a.ok) - Number(b.ok) || order(a) - order(b));
  if (isAutomaticDecision(decision)) return { kind: "would_qualify", shadow: decision.shadow, checks };
  return { kind: "person", checks, stops: checks.filter((c) => !c.ok).length };
}
