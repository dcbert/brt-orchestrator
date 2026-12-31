import { z } from "zod";
import { ForgeProject } from "./forge-project.ts";
import { ForgeName, Id, RepoAlias, RepoTrees, RunState, TicketRef, Timestamp, WorkspaceName } from "../models.ts";
import { ProtectionClaim, ProtectionReason, ProtectionState } from "./protection.ts";

// Automatic delivery: a setting per repo, per workspace and per project that a person switches, with a change log and a stop
// switch. The decision (delivery-decision.ts) reads it. Only a server with BRT_AUTO_DELIVERY=on acts on the result;
// otherwise (shadow mode) the result is recorded and every run still waits for a person.

export const AUTO_DELIVERY_LIMITS = {
  // The server's own size check (`brt:diff-size`) refuses a change above this many lines; a higher limit means nothing.
  maxChangedLines: 5_000,
  maxFiles: 1_000,
  protectedPaths: 50,
  protectedPath: 200,
  name: 60,
  // Repos, and as many workspaces, with a stored entry.
  scopes: 500,
  // Machines bound to one entry.
  boundMachines: 50,
  logPageDefault: 50,
  logPageMax: 200,
  // The note of a person who looked at an automatic delivery.
  lookNote: 300,
  // Entries of GET /api/auto-delivery/repos/:alias/deliveries.
  deliveries: 10,
} as const;

export const AUTO_DELIVERY_DEFAULTS = { max_changed_lines: 400, max_files: 15, protected_paths: [] as string[], merge_method: "merge" } as const;

// The default of older versions. A stored repo entry that held it without a person's logged choice
// was moved to the new default by the server, with a log line of the actor ORCHESTRATOR_ACTOR.
export const OLD_DEFAULT_MERGE_METHOD = "squash";

// Always protected, whatever a repo's own list says: the files that define the forge's checks, the kit and the rules
// of the agents. `**` as a whole segment is any number of folders, also none.
export const BUILTIN_PROTECTED_PATHS: readonly string[] = [
  ".github/**",
  ".gitlab-ci.yml",
  ".gitlab/**",
  ".circleci/**",
  "agent-docs/**",
  "**/.claude/**",
  "**/AGENTS.md",
  "**/CLAUDE.md",
  "**/CODEOWNERS",
  ".gitmodules",
  "**/.gitattributes",
];

export const AUTO_DELIVERY_RELEASE_CONFIRM = "start";
export const AUTO_DELIVERY_UNREADABLE_STOP = "unreadable";

// C0 and C1 controls and the bidirectional overrides.
const hasControl = (text: string): boolean =>
  [...text].some((ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return c <= 0x1f || (c >= 0x7f && c <= 0x9f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
  });

// A name the person types in the confirmation. The server does not verify it; clients show it as plain text.
// NFKC, then no control, format (Cf), line or paragraph separator character.
export const AutoDeliveryPersonName = z
  .string()
  .transform((text) => text.normalize("NFKC").trim())
  .pipe(
    z
      .string()
      .min(1, "the name is empty")
      .max(AUTO_DELIVERY_LIMITS.name, `the name is longer than ${AUTO_DELIVERY_LIMITS.name} characters`)
      .refine((text) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text), "the name has a control or an invisible character"),
  );

export const UserIdText = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);

// login: 8 hex characters made from the hash of the browser login; "no-login" with BRT_AUTH=off; "unknown" when a
// stored value cannot be read; "orchestrator" for a change the server made itself (only in the log, never a person).
// user: the id of the user the login belonged to; then `name` is the name of that user. Absent: the shared login, no
// login, or an older server, and `name` is what somebody typed, which nobody checked.
export const AutoDeliveryActor = z.object({
  login: z.string().regex(/^(?:[0-9a-f]{8}|no-login|unknown|orchestrator)$/),
  name: AutoDeliveryPersonName.optional(),
  user: UserIdText.optional(),
});
export type AutoDeliveryActor = z.infer<typeof AutoDeliveryActor>;
export const ORCHESTRATOR_ACTOR = { login: "orchestrator" } as const satisfies AutoDeliveryActor;

export const MergeMethod = z.enum(["squash", "merge", "rebase"]);
export type MergeMethod = z.infer<typeof MergeMethod>;

// Patterns are matched against the whole repo-relative path. `*` and `?` stay inside one folder name; `**` as a whole
// segment is any number of folders. So `*.md` is only the top folder; `**/*.md` is every folder.
export function protectedPathProblem(glob: string): string | null {
  if (glob === "") return "a protected path is empty";
  if (glob.length > AUTO_DELIVERY_LIMITS.protectedPath) return `a protected path is longer than ${AUTO_DELIVERY_LIMITS.protectedPath} characters`;
  if (hasControl(glob)) return "a protected path has a control character";
  if (glob.trim() !== glob) return `the protected path “${glob}” starts or ends with a space`;
  if (glob.startsWith("/") || glob.startsWith("~") || /^[A-Za-z]:/.test(glob) || glob.includes("\\")) {
    return `the protected path “${glob}” must be relative to the repo, with / between folders`;
  }
  if (/[[\]{}]/.test(glob) || glob.startsWith("!")) return `the protected path “${glob}” uses [ ] { } or !, which are not supported: use *, ? and **`;
  const segments = glob.split("/");
  if (segments.includes("")) return `the protected path “${glob}” has an empty folder name: a folder is written as “folder/**”`;
  if (segments.some((s) => s === "." || s === "..")) return `the protected path “${glob}” has a . or .. folder`;
  if (segments.some((s) => s.includes("**") && s !== "**")) return `the protected path “${glob}” uses ** inside a name: ** stands alone between two /`;
  if (segments.every((s) => s === "*" || s === "**")) return `the protected path “${glob}” matches every file: name the folders or files to protect`;
  return null;
}

export const ProtectedPath = z.string().superRefine((glob, ctx) => {
  const problem = protectedPathProblem(glob);
  if (problem !== null) ctx.addIssue({ code: "custom", message: problem });
});

export const ProtectedPaths = z
  .array(ProtectedPath)
  .max(AUTO_DELIVERY_LIMITS.protectedPaths, `at most ${AUTO_DELIVERY_LIMITS.protectedPaths} protected paths`)
  .superRefine((paths, ctx) => {
    const twice = paths.find((path, i) => paths.indexOf(path) !== i);
    if (twice !== undefined) ctx.addIssue({ code: "custom", message: `the protected path “${twice}” is listed twice` });
    const builtin = paths.find((path) => BUILTIN_PROTECTED_PATHS.includes(path));
    if (builtin !== undefined) ctx.addIssue({ code: "custom", message: `the protected path “${builtin}” is in the built-in list already` });
  });

export const MaxChangedLines = z
  .number()
  .int()
  .min(1)
  .max(AUTO_DELIVERY_LIMITS.maxChangedLines, `the line limit is above ${AUTO_DELIVERY_LIMITS.maxChangedLines}, the size the server refuses anyway (brt:diff-size)`);
export const MaxFiles = z.number().int().min(1).max(AUTO_DELIVERY_LIMITS.maxFiles, `the file limit is above ${AUTO_DELIVERY_LIMITS.maxFiles}`);

// A machine as it was enrolled when a person bound it. A machine enrolled again with the same id (deleted, then added)
// has another enrolled_at, so it is another machine.
export const BoundMachine = z.strictObject({ id: Id, enrolled_at: Timestamp });
export type BoundMachine = z.infer<typeof BoundMachine>;

const BoundMachines = z
  .array(BoundMachine)
  .max(AUTO_DELIVERY_LIMITS.boundMachines)
  .refine((machines) => new Set(machines.map((m) => m.id)).size === machines.length, "a machine is listed twice");

// What a person saw and confirmed when switching a repo on: its forge project and the machines that reported it.
// Without a binding, or with no machine, the entry counts as off. A run counts only on a bound machine with this project.
export const RepoBinding = z.strictObject({ project: ForgeProject, machines: BoundMachines });
export type RepoBinding = z.infer<typeof RepoBinding>;
export const WorkspaceBinding = z.strictObject({ machines: BoundMachines });
export type WorkspaceBinding = z.infer<typeof WorkspaceBinding>;

export const AutoDeliveryRepo = z.object({
  enabled: z.boolean(),
  max_changed_lines: MaxChangedLines,
  max_files: MaxFiles,
  protected_paths: ProtectedPaths,
  merge_method: MergeMethod,
  changed_at: Timestamp,
  changed_by: AutoDeliveryActor,
  // Absent: stored before bindings existed, switched off, or changed by an older server since. Counts as off.
  binding: RepoBinding.optional(),
  // The server changed merge_method (the default changed) and no person has set it since: `from` is the old value.
  merge_method_changed_by_server: z.object({ at: Timestamp, from: MergeMethod, reason: z.string() }).optional(),
  // The last protection claim of each bound machine that was asked (protection.ts). Only claims of machines bound now,
  // as enrolled then, about the bound project are listed. Absent: none was read.
  protection: z.array(ProtectionClaim).max(AUTO_DELIVERY_LIMITS.boundMachines).optional(),
});
export type AutoDeliveryRepo = z.infer<typeof AutoDeliveryRepo>;

export const AutoDeliveryWorkspace = z.object({ enabled: z.boolean(), changed_at: Timestamp, changed_by: AutoDeliveryActor, binding: WorkspaceBinding.optional() });
export type AutoDeliveryWorkspace = z.infer<typeof AutoDeliveryWorkspace>;

// What a person saw and confirmed when switching a project on: its members then. A repo or workspace that joined later,
// or left and came back, is not bound until a person switches the project on again.
export const ProjectBinding = z.strictObject({ repos: z.array(z.string()), workspaces: z.array(z.string()) });
export type ProjectBinding = z.infer<typeof ProjectBinding>;

export const AutoDeliveryProject = z.object({ enabled: z.boolean(), changed_at: Timestamp, changed_by: AutoDeliveryActor, binding: ProjectBinding.optional() });
export type AutoDeliveryProject = z.infer<typeof AutoDeliveryProject>;

// by.env: BRT_AUTO_DELIVERY=off on the server; only the operator releases it, by removing the variable.
// unreadable: the stored stop cannot be read. It still stops; release it with if_stopped_at "unreadable".
export const AutoDeliveryStop = z.object({
  at: Timestamp,
  by: z.union([AutoDeliveryActor, z.object({ env: z.literal("BRT_AUTO_DELIVERY") })]),
  unreadable: z.literal(true).optional(),
});
export type AutoDeliveryStop = z.infer<typeof AutoDeliveryStop>;

// Settings.auto_delivery. Absent, or a repo, workspace or project that is not listed: a person approves.
export const AutoDeliverySettings = z.object({
  stopped: AutoDeliveryStop.optional(),
  repos: z.record(RepoAlias, AutoDeliveryRepo).default({}),
  workspaces: z.record(WorkspaceName, AutoDeliveryWorkspace).default({}),
  // By project id, only of projects that exist. A project that is not listed does not allow automatic delivery.
  projects: z.record(z.string(), AutoDeliveryProject).optional(),
});
export type AutoDeliverySettings = z.infer<typeof AutoDeliverySettings>;

export const AutoDeliveryMode = z.enum(["shadow", "on", "off"]);
export type AutoDeliveryMode = z.infer<typeof AutoDeliveryMode>;

// GET /api/auto-delivery.
export const AutoDeliveryState = z.object({
  auto_delivery: AutoDeliverySettings,
  builtin_protected_paths: z.array(z.string()),
  // false: BRT_AUTH=off. Then nothing can be switched on, released or loosened.
  login_required: z.boolean(),
  // BRT_AUTO_DELIVERY of the server: shadow (the default) records decisions, on delivers and merges, off stops. Absent:
  // an older server, which only records.
  mode: AutoDeliveryMode.optional(),
});
export type AutoDeliveryState = z.infer<typeof AutoDeliveryState>;

// POST /api/auto-delivery/repos/:alias/protection: the claims the runners gave now. stored: they were stored with the
// entry (it is on and bound); false: the repo is not on yet, so the one claim is only shown, in the confirmation of
// switching on, and stored if the person switches on soon after with that machine bound.
export const ProtectionCheckResult = z.object({
  stored: z.boolean(),
  claims: z.array(ProtectionClaim),
  state: AutoDeliveryState,
});
export type ProtectionCheckResult = z.infer<typeof ProtectionCheckResult>;

// One machine in the answer of GET .../binding. bindable false: it is left out of the binding, for `reason`:
// shared_token (it connects with the shared BRT_RUNNER_TOKEN, which any runner can hold), project_unknown (its report
// of the repo cannot be read for sure), project_differs (it reports another project than the others),
// origin_pushes_elsewhere (git of that worker pushes origin to another address than it fetches from).
export const BindingCandidateMachine = z.object({
  id: Id,
  hostname: z.string(),
  enrolled_at: Timestamp,
  bindable: z.boolean(),
  reason: z.enum(["shared_token", "project_unknown", "project_differs", "origin_pushes_elsewhere"]).optional(),
  project: ForgeProject.optional(),
});
export type BindingCandidateMachine = z.infer<typeof BindingCandidateMachine>;

// GET /api/auto-delivery/{repos,workspaces}/:name/binding: what switching on now would bind. `bind` is what the
// switch-on request must carry back unchanged; null when nothing can be bound (then `problem` says why).
export const BindingCandidate = z.object({
  scope: z.enum(["repo", "workspace"]),
  name: z.string(),
  machines: z.array(BindingCandidateMachine),
  bind: z.object({ project: ForgeProject.optional(), machines: z.array(BoundMachine) }).nullable(),
  problem: z.string().optional(),
});
export type BindingCandidate = z.infer<typeof BindingCandidate>;

// if_changed_at: the `changed_at` you read, or null when the repo or workspace had no entry. Needed to switch on,
// never to switch off.
export const SetAutoDeliveryEnabledRequest = z.strictObject({
  enabled: z.boolean(),
  // The repo alias or workspace name typed again. Needed to switch on.
  confirm: z.string().max(200).optional(),
  name: AutoDeliveryPersonName.optional(),
  if_changed_at: Timestamp.nullable().optional(),
  // The `bind` of GET .../binding, sent back as it was read. Needed to switch on; refused (409) when what would be
  // bound now differs, so a person never binds what they did not see.
  bind: z.strictObject({ project: ForgeProject.optional(), machines: z.array(BoundMachine).max(AUTO_DELIVERY_LIMITS.boundMachines) }).optional(),
});
export type SetAutoDeliveryEnabledRequest = z.infer<typeof SetAutoDeliveryEnabledRequest>;

// GET /api/auto-delivery/projects/:id/binding: the members that switching on now would bind. null: the project is empty.
export const ProjectBindingCandidate = z.object({ scope: z.literal("project"), id: z.string(), name: z.string(), bind: ProjectBinding.nullable(), problem: z.string().optional() });
export type ProjectBindingCandidate = z.infer<typeof ProjectBindingCandidate>;

// PUT /api/auto-delivery/projects/:id/enabled. As SetAutoDeliveryEnabledRequest; confirm is the name of the project.
export const SetProjectDeliveryEnabledRequest = SetAutoDeliveryEnabledRequest.extend({ bind: ProjectBinding.optional() });
export type SetProjectDeliveryEnabledRequest = z.infer<typeof SetProjectDeliveryEnabledRequest>;

// POST /api/projects/:id/members/remove. confirm: the repo alias or workspace name typed again. version: the version of
// the settings the person read, so nobody confirms a project that another save changed.
export const RemoveProjectMemberRequest = z
  .strictObject({ repo: z.string().optional(), workspace: z.string().optional(), confirm: z.string().max(200), name: AutoDeliveryPersonName, version: z.number().int().nonnegative() })
  .refine((body) => (body.repo === undefined) !== (body.workspace === undefined), "give exactly one of repo and workspace");
export type RemoveProjectMemberRequest = z.infer<typeof RemoveProjectMemberRequest>;

// DELETE /api/projects/:id. confirm: the name of the project typed again.
export const DeleteProjectRequest = z.strictObject({ confirm: z.string().max(200), name: AutoDeliveryPersonName, version: z.number().int().nonnegative() });
export type DeleteProjectRequest = z.infer<typeof DeleteProjectRequest>;

const CONDITION_FIELDS = ["max_changed_lines", "max_files", "protected_paths", "merge_method"] as const;
export type AutoDeliveryCondition = (typeof CONDITION_FIELDS)[number];

// Exactly one condition per request, so each request is one change and one log line.
export const SetAutoDeliveryConditionRequest = z
  .strictObject({
    max_changed_lines: MaxChangedLines.optional(),
    max_files: MaxFiles.optional(),
    protected_paths: ProtectedPaths.optional(),
    merge_method: MergeMethod.optional(),
    // The repo alias typed again. Needed, with name, for a change that loosens (isLooserCondition).
    confirm: z.string().max(200).optional(),
    name: AutoDeliveryPersonName.optional(),
    if_changed_at: Timestamp.nullable(),
  })
  .refine((body) => CONDITION_FIELDS.filter((field) => body[field] !== undefined).length === 1, "give exactly one of max_changed_lines, max_files, protected_paths, merge_method");
export type SetAutoDeliveryConditionRequest = z.infer<typeof SetAutoDeliveryConditionRequest>;

export const conditionOf = (body: SetAutoDeliveryConditionRequest): AutoDeliveryCondition =>
  CONDITION_FIELDS.find((field) => body[field] !== undefined) as AutoDeliveryCondition;

// A higher limit, another merge method, or a path list that is not the old list plus new paths.
export function isLooserCondition(field: AutoDeliveryCondition, old: unknown, value: unknown): boolean {
  if (field === "max_changed_lines" || field === "max_files") return (value as number) > (old as number);
  if (field === "merge_method") return value !== old;
  const next = new Set(value as string[]);
  return (old as string[]).some((path) => !next.has(path));
}

// POST /api/auto-delivery/{repos,workspaces}/:name/machines: add one machine to a bound entry. As deliberate as
// switching on: the name typed again, a name, the version read, and the machine as GET .../binding listed it.
export const AddBoundMachineRequest = z.strictObject({
  machine: BoundMachine,
  confirm: z.string().max(200),
  name: AutoDeliveryPersonName,
  if_changed_at: Timestamp,
});
export type AddBoundMachineRequest = z.infer<typeof AddBoundMachineRequest>;

export const StopAutoDeliveryRequest = z.strictObject({ name: AutoDeliveryPersonName.optional() });
export type StopAutoDeliveryRequest = z.infer<typeof StopAutoDeliveryRequest>;

export const ReleaseAutoDeliveryRequest = z.strictObject({
  confirm: z.literal(AUTO_DELIVERY_RELEASE_CONFIRM, `type “${AUTO_DELIVERY_RELEASE_CONFIRM}” to start automatic delivery again`),
  name: AutoDeliveryPersonName,
  // The `stopped.at` you read.
  if_stopped_at: z.union([Timestamp, z.literal(AUTO_DELIVERY_UNREADABLE_STOP)]),
});
export type ReleaseAutoDeliveryRequest = z.infer<typeof ReleaseAutoDeliveryRequest>;

export const SettingsLogScope = z.enum(["repo", "workspace", "stop", "project"]);
export type SettingsLogScope = z.infer<typeof SettingsLogScope>;

// binding: old and new value are the binding ({ project?, machines } or null).
// members (scope project): one member that left with a confirmation, { repo } or { workspace }; new_value is null.
// deleted (scope project): old_value is the project ({ name, repos, workspaces }), new_value null.
// protection: the claim of one machine that the server stored; old_value is that machine's claim before, or null.
export const SettingsLogField = z.enum(["enabled", ...CONDITION_FIELDS, "stopped", "binding", "protection", "members", "deleted"]);
export type SettingsLogField = z.infer<typeof SettingsLogField>;

// One line of the append-only change log. old_value is null for a repo or workspace that had no entry.
export const SettingsLogEntry = z.object({
  seq: z.number().int().positive(),
  at: Timestamp,
  actor: AutoDeliveryActor,
  scope: SettingsLogScope,
  // The repo alias, the workspace name or the project id; absent for the stop switch.
  name: z.string().optional(),
  field: SettingsLogField,
  old_value: z.unknown(),
  new_value: z.unknown(),
  // Why the server changed a value itself (actor "orchestrator"). Absent on a person's change.
  reason: z.string().optional(),
});
export type SettingsLogEntry = z.infer<typeof SettingsLogEntry>;

export const SettingsLogPage = z.object({
  entries: z.array(SettingsLogEntry),
  next_before: z.number().int().positive().nullable(),
});
export type SettingsLogPage = z.infer<typeof SettingsLogPage>;

// The stored result of autoDeliveryDecision (the event delivery.decided). Raise DECISION_VERSION when a check changes
// its meaning, so an audit can tell which rules gave a stored result.
// 2: the setting check compares the stored binding with the run's machine and forge project.
// 3: a person's action stops only when it is not before the gate round of the decided tree; an approve,
// a discard and an open request for changes still stop.
// 4: a person who pressed Stop decides for the rest of the run. The runner check also stops on a merge the runner refuses: the method rebase, and a forge that is not GitHub.
// 5: the projects of the run are a level too.
// 6: after a base merge the decision keeps the limits, the merge method, the projects and the stop state of the decision
// the delivery began with, and a changed file that the delivered change did not touch stops (protected_paths).
// 7: a run whose change request somebody changed, closed or merged on the forge is never automatic again
// (acted_on_forge), and the runner must be able to check that (runner_cannot_check).
// 8: a workspace run can be automatic. Two of its repos with one project path, a repo of an earlier delivery that is not
// changed any more, and a repo that may be merged already stop it, and the gate sandbox is judged per repo.
// 9: a run with an earlier delivery whose result is not known is never automatic (delivery_unknown).
// 10: a run of which the server lost events is never automatic: one of them could have stopped it (events_lost).
// 11: a run in which a fix round after a review left the tree the same, or may have, is never automatic
// (disputed_blocker).
// 12: the same for every run in which a review blocker went to a fix round, whatever that round changed.
// 13: the same for a review with a blocker, or with a report that cannot be read, that decided nothing because the review was
// skipped, stopped or lost, or gave no valid report; and for a review with a blocker that went to a person, who sent the run on.
// 14: a run whose preset has no review, or instructions for the review, or cannot be read is never automatic (preset).
// 15: a run that was prepared on another branch than the server sent, or than the ticket gives, is never automatic
// (other_branch).
// 16: a run in which a person asked for changes, sent a message or answered an open decision is never automatic
// (person_stepped_in).
// 17: a run that an MCP token started is never automatic (started_through_mcp).
// 18: a run whose branch a person had pushed before the approval is never automatic (branch_pushed).
// 19: a run that a schedule started is never automatic (started_by_schedule).
// 20: a run of which a captured patch has a credential in an added line is never automatic (credential_in_change).
// 21: a run whose change was too large in an earlier gate round and got smaller since is never automatic
// (change_got_smaller): work can be missing. A required gate in which every test was skipped (check_incomplete), or of which nobody knows it, stops.
// 22: a run is never automatic when clearly fewer tests of a required gate passed than on the base commit
// (fewer_tests_passed), or when a Python environment of the gates changed between the gate rounds or could not be compared
// (environment_changed).
export const DECISION_VERSION = 22;

// What the server records as a person's action on a run. implement_again: an implement stage after the first, which
// only a message, a request for changes or a raise of the cost limit starts. interrupted: a turn that ended so.
export const PERSON_ACTION_KINDS = [
  "approve",
  "request_changes",
  "discard",
  "use_local_copy",
  "use_remote_branch",
  "use_other_branch",
  "message",
  "cost_limit",
  "implement_again",
  "interrupted",
  "stop",
  "decision_answer",
  "push_branch",
] as const;
export type PersonActionKind = (typeof PERSON_ACTION_KINDS)[number];

// `at` and the capture positions: the place of the event in the run's stored events, in the order the server stored
// them; never a clock. A kind is a string here, so an older reader still parses a kind added later.
const Position = z.number().int().nonnegative();
const ActionKindWord = z.string().regex(/^[a-z_]{1,60}$/);
export const DecisionPersonActions = z.object({
  count: z.number().int().nonnegative(),
  kinds: z.array(z.object({ kind: ActionKindWord, count: z.number().int().positive() })),
  last: z.object({ kind: ActionKindWord, at: Position }).optional(),
  // The gate round of the decided tree: where its stage started and where its capture was stored.
  capture: z.object({ round: z.number().int().nonnegative(), started_at: Position, captured_at: Position }).optional(),
});
export type DecisionPersonActions = z.infer<typeof DecisionPersonActions>;

export const DECISION_CHECKS = ["setting", "run", "runner", "gates_green", "real_gates", "no_open_warnings", "size", "protected_paths"] as const;
export const DecisionCheckId = z.enum(DECISION_CHECKS);
export type DecisionCheckId = z.infer<typeof DecisionCheckId>;

// Why a check failed. `code` is a fixed word of the decision code; the other fields are values from stored facts,
// never text an agent wrote: a protected file is named by its index in the diff file list, not by its path.
export const DecisionReason = z.object({
  code: z.string().regex(/^[a-z_]{1,60}$/),
  repo: RepoAlias.optional(),
  level: z.enum(["repo", "workspace"]).optional(),
  name: z.string().optional(),
  // The project a reason of the project level is about: its id, and its name when decided.
  project: z.string().optional(),
  project_name: z.string().optional(),
  value: z.number().optional(),
  limit: z.number().optional(),
  file: z.number().int().nonnegative().optional(),
  glob: z.string().optional(),
  gate_id: z.string().optional(),
  // no_open_warnings: the warning kind (evidenceWarnings).
  kind: z.string().optional(),
  // A fixed word that says more, for example why a path cannot be judged.
  detail: z.string().regex(/^[a-z_]{1,60}$/).optional(),
});
export type DecisionReason = z.infer<typeof DecisionReason>;

// notes: facts that do not stop, listed so a person sees them. Each list keeps its first DECISION_REASONS_KEPT
// entries; *_left_out counts the rest.
export const DecisionCheck = z.object({
  id: DecisionCheckId,
  ok: z.boolean(),
  reasons: z.array(DecisionReason),
  reasons_left_out: z.number().int().positive().optional(),
  notes: z.array(DecisionReason).optional(),
  notes_left_out: z.number().int().positive().optional(),
});
export type DecisionCheck = z.infer<typeof DecisionCheck>;

// One level that applies to the run. allowed: stored, enabled and bound, for this level alone. It is never the result:
// other levels and checks can still stop the run, so read the result only with isAutomaticDecision. bound: the entry
// has a binding, the run's machine is one of its machines as enrolled then, and (repo) the run's forge project is
// its project. bound_project and bound_machines: the stored binding, as host/path and machine ids.
export const DecisionLevel = z.object({
  level: z.enum(["repo", "workspace"]),
  name: z.string(),
  stored: z.boolean(),
  enabled: z.boolean(),
  bound: z.boolean(),
  allowed: z.boolean(),
  changed_at: Timestamp.optional(),
  changed_by: AutoDeliveryActor.optional(),
  bound_project: z.string().optional(),
  bound_machines: z.array(z.string()).optional(),
});
export type DecisionLevel = z.infer<typeof DecisionLevel>;

// One project whose level applied to the run. bound: every repo and workspace of the delivery that the project answers
// for is a member now and was one when a person switched the project on; members lists those that are.
export const DecisionProjectLevel = z.object({
  id: z.string(),
  name: z.string(),
  stored: z.boolean(),
  enabled: z.boolean(),
  bound: z.boolean(),
  allowed: z.boolean(),
  members: z.object({ repos: z.array(z.string()), workspaces: z.array(z.string()) }),
  changed_at: Timestamp.optional(),
  changed_by: AutoDeliveryActor.optional(),
});
export type DecisionProjectLevel = z.infer<typeof DecisionProjectLevel>;

// The conditions of one repo as the decision used them, and what it measured. repo absent: the one repo of the run. A
// number is absent when it was not a whole number from 0 up; the size check stopped on it.
export const DecisionLimits = z.object({
  repo: RepoAlias.optional(),
  max_changed_lines: z.number().int().nonnegative().optional(),
  max_files: z.number().int().nonnegative().optional(),
  protected_paths: z.array(z.string()),
  merge_method: MergeMethod,
  changed_lines: z.number().int().nonnegative().optional(),
  files: z.number().int().nonnegative().optional(),
});
export type DecisionLimits = z.infer<typeof DecisionLimits>;

export const DecisionPolicy = z.object({
  levels: z.array(DecisionLevel),
  // The projects that had to allow the run too. Absent: the run is in no project, a reason names why no project could
  // be asked, or the decision is older than version 5.
  project_level: z.array(DecisionProjectLevel).optional(),
  // by env: BRT_AUTO_DELIVERY=off; unreadable: a stored stop that cannot be read, which still stops.
  stopped: z.object({ at: Timestamp, by: z.enum(["person", "env", "unreadable"]) }).optional(),
  login_required: z.boolean(),
  // false: Settings.auto_delivery could not be read, so every level counts as off.
  setting_readable: z.boolean(),
  limits: z.array(DecisionLimits),
  builtin_protected_paths: z.array(z.string()),
  // The run's own facts the binding is compared with: its machine, and the forge project of each repo (host/path)
  // that could be read. Absent in a decision of version 1.
  place: z.object({ machine_id: z.string().optional(), projects: z.array(z.object({ repo: z.string(), project: z.string() })) }).optional(),
});
export type DecisionPolicy = z.infer<typeof DecisionPolicy>;

export const DeliveryDecision = z.object({
  // auto: every check is ok. person: a person approves.
  mode: z.enum(["auto", "person"]),
  shadow: z.boolean(),
  version: z.number().int().positive(),
  // The eight checks in DECISION_CHECKS order. Empty only with `error`.
  checks: z.array(DecisionCheck),
  policy: DecisionPolicy.optional(),
  runner: z.object({ online: z.boolean(), can_merge: z.boolean(), can_check_change_request: z.boolean().optional() }).optional(),
  person_acted: z.boolean().optional(),
  // Version 3 on: the person actions the decision saw, and the gate round it compared them with.
  person_actions: DecisionPersonActions.optional(),
  // Whether the default branch is protected on the forge with a required check: the stored claim of the runners of
  // the bound machines (protection.ts), the strict one when they differ, "unknown" without one. Only shown; it changes
  // no check.
  forge_protection: z.enum(["unknown", "protected", "unprotected"]).optional(),
  // The claim behind forge_protection, per repo of the delivery: when the server received it, from which machines,
  // and whether they differ. Absent for a repo without a claim, and in decisions stored before it.
  forge_protection_claims: z
    .array(
      z.object({
        repo: RepoAlias.optional(),
        state: ProtectionState,
        read_at: Timestamp,
        machines: z.array(Id),
        differ: z.boolean(),
        required_checks: z.number().int().nonnegative(),
        reason: ProtectionReason.optional(),
      }),
    )
    .optional(),
  // The gate round and the tree (one repo) or trees (workspace) the decision is about.
  round: z.number().int().nonnegative().optional(),
  tree: z.string().optional(),
  trees: RepoTrees.optional(),
  // The last line of the settings log, when decided, that stopped automatic delivery, switched the repo or a project of
  // the run off, removed the machine from its binding, took the repo out of a project or deleted one (0: none).
  // A later one ends the automatic delivery of the run, also when it was started again since.
  settings_line: z.number().int().nonnegative().optional(),
  // The decision code failed; mode is person. Only the kind of the error, never a message.
  error: z.string().optional(),
});
export type DeliveryDecision = z.infer<typeof DeliveryDecision>;

export const DeliveryLookNote = z
  .string()
  .transform((text) => text.trim())
  .pipe(
    z
      .string()
      .min(1, "the note is empty")
      .max(AUTO_DELIVERY_LIMITS.lookNote, `the note is longer than ${AUTO_DELIVERY_LIMITS.lookNote} characters`)
      .refine((text) => !/[^\P{Cc}\n\t]/u.test(text), "the note has a control character"),
  );

// The mark "looked at" of an automatic delivery: when, who (as in the settings log) and an optional note.
export const DeliveryLook = z.object({ at: Timestamp, actor: AutoDeliveryActor, note: DeliveryLookNote.optional() });
export type DeliveryLook = z.infer<typeof DeliveryLook>;

// POST /api/runs/:id/looked-at.
export const LookedAtRequest = z.strictObject({ name: AutoDeliveryPersonName.optional(), note: DeliveryLookNote.optional() });
export type LookedAtRequest = z.infer<typeof LookedAtRequest>;

// One run of which brt merged a change without a person. changed_lines and files: as its decision measured them.
// Whether the change of a repo is on the default branch, as far as the server knows (repoOnDefault in merge.ts).
export const RepoOnDefault = z.enum(["yes", "no", "unknown"]);
export type RepoOnDefault = z.infer<typeof RepoOnDefault>;

export const AutomaticDelivery = z.object({
  run_id: Id,
  ticket: TicketRef.optional(),
  ticket_title: z.string().optional(),
  forge: ForgeName.optional(),
  pr_url: z.string().optional(),
  merged_at: Timestamp.optional(),
  changed_lines: z.number().int().nonnegative().optional(),
  files: z.number().int().nonnegative().optional(),
  looked_at: DeliveryLook.optional(),
  // Only without delivered_by "auto": the state of the run now. discarded: it was stopped.
  state: RunState.optional(),
  // The merge is about an earlier change than the one the run has now.
  earlier: z.literal(true).optional(),
  // A run on one repo whose merge is not known to be on the default branch.
  on_default: RepoOnDefault.optional(),
  other_base: z.string().max(100).optional(),
  // A workspace run: its workspace, and every repo of its delivery with what the merge did. The other fields are about
  // the repo of the list.
  workspace: WorkspaceName.optional(),
  repos: z.array(z.object({ repo: RepoAlias, state: z.string(), on_default: RepoOnDefault, other_base: z.string().max(100).optional() })).optional(),
});
export type AutomaticDelivery = z.infer<typeof AutomaticDelivery>;

// GET /api/auto-delivery/repos/:alias/deliveries: the last ones, newest merge first. not_looked_at counts all of the repo.
export const AutomaticDeliveries = z.object({
  deliveries: z.array(AutomaticDelivery).max(AUTO_DELIVERY_LIMITS.deliveries),
  not_looked_at: z.number().int().nonnegative(),
});
export type AutomaticDeliveries = z.infer<typeof AutomaticDeliveries>;
