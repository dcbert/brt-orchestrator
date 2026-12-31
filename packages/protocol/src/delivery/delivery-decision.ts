import {
  AUTO_DELIVERY_DEFAULTS,
  AutoDeliverySettings,
  BUILTIN_PROTECTED_PATHS,
  DECISION_CHECKS,
  DECISION_VERSION,
  PERSON_ACTION_KINDS,
  protectedPathProblem,
  type AutoDeliveryRepo,
  type AutoDeliveryWorkspace,
  type DecisionCheck,
  type RepoBinding,
  type DecisionCheckId,
  type DecisionLevel,
  type DecisionLimits,
  type DecisionPersonActions,
  type DecisionPolicy,
  type DecisionReason,
  type DeliveryDecision,
  type PersonActionKind,
} from "./auto-delivery.ts";
import type { BaseMergeCarry } from "./base-merge.ts";
import { nothingPassed, unknownGates } from "../runs/checked.ts";
import { evidenceWarnings, warningStops, type EvidenceWarning } from "../runs/evidence-warnings.ts";
import { ForgeProject, forgeProjectText, sameForgeProject } from "./forge-project.ts";
import { judgePath } from "../runs/globs.ts";
import type { RunKind, RunMode } from "../models.ts";
import { presetHold, runPreset } from "../projects/presets.ts";
import { projectLevels, type DecisionProject } from "../projects/project-level.ts";
import { matchPatch, splitPatch } from "../runs/patch.ts";
import { protectionSummary, stricterState, type ProtectionState } from "./protection.ts";
import type { DiffFile, EvidencePack, GateResult } from "../runs/pipeline.ts";

// Repo rule 3: whether a run may be delivered without a person is code over stored facts. This function reads typed
// facts only, never the meaning of a text, so text an agent wrote can stop it and never allow it. No clock, no I/O:
// the same input gives the same result. Any doubt is "a person approves".

export type DecisionRun = {
  kind: RunKind;
  mode?: RunMode | undefined;
  plan?: true | undefined;
  repo: string;
  workspace?: string | undefined;
  // The project the run was started for. It decides alone, also when its repo is in other projects too.
  project?: string | undefined;
  allow_unfetched_base?: true | undefined;
  ticket?: { number?: number | undefined } | undefined;
  // Run.preset as stored.
  preset?: unknown;
  started_through?: "mcp" | "schedule" | undefined;
};

export type PolicySnapshot = {
  // Settings.auto_delivery as the server holds it, with BRT_AUTO_DELIVERY=off already as the stop. undefined: nothing
  // is stored. Anything that does not parse counts as off everywhere.
  settings: unknown;
  // false: BRT_AUTH=off. Then every entry counts as off, also one switched on while the login was on.
  login_required: boolean;
  // The run's own facts that a binding is compared with.
  place: DecisionPlace;
  // The projects of now. null: they cannot be read for sure, and a person approves.
  projects: readonly DecisionProject[] | null;
};

export type DecisionPlace = {
  // The machine the run is placed on, from the server's machine table: when it was enrolled, and whether it connects
  // with a token of its own. undefined: the run has no machine, or the table has no row for it.
  machine: { id: string; enrolled_at: string; own_token: boolean } | undefined;
  // The forge project of each repo of the run, from what the runner reported while it prepared the run. A repo that is
  // not listed, or listed with a value that is not a ForgeProject, is unknown.
  projects: readonly { repo: string; project: unknown }[];
};

// Positions are places in the run's stored events, in the order the server stored them. Never a clock: a runner's
// clock is its claim, and clocks of two machines cannot be compared.
export type DecisionPerson = {
  // Every person action of the run, in stored order.
  actions: readonly { kind: string; at: unknown }[];
  // A request for changes that no implement stage took up yet.
  pending_request: boolean;
  // The gate round of the decided tree: the position of the server's stage.started of that round, and of the capture
  // the runner stored for it (diff.captured, or for a workspace run gates.finished). undefined: no capture.
  capture: { round: unknown; started_at: unknown; captured_at: unknown } | undefined;
};

export type DecisionBaseMerge = {
  carry: BaseMergeCarry;
  // Whether automatic delivery was stopped, switched off for the repo, or the machine removed since the decision the
  // delivery began with, also when it was started again. Only exactly false goes on.
  stopped_since: boolean;
  // Every path of the change as it was delivered before the base merge, both paths of a rename.
  delivered_paths: readonly string[];
};

export type DecisionInput = {
  run: DecisionRun;
  pack: EvidencePack;
  // A person acted on the run after it started: an evaluation, a message, a raised cost limit.
  person_acted: boolean;
  // undefined (a caller that does not give the positions): any person action stops, as in version 2.
  person?: DecisionPerson | undefined;
  policy: PolicySnapshot;
  // What somebody did on the forge to a change request of the run: `detail` of the reason acted_on_forge. Such a run is
  // never delivered automatically again.
  acted_on_forge?: string | undefined;
  // The result of an earlier delivery of the run never came, so a change request can exist that the server does not know.
  delivery_unknown?: boolean | undefined;
  // online: the machine of the run is connected. can_merge: its runner says the capability `merge`.
  // can_check_change_request: and `change_request_check`; undefined where no delivery follows (a revert).
  runner: { online: boolean; can_merge: boolean; can_check_change_request?: boolean | undefined };
  // Set for a change that came out of a base merge.
  base_merge?: DecisionBaseMerge | undefined;
  // Workspace runs: brt or a person merged a repo of an earlier automatic delivery of the run, or may have.
  merged_before?: boolean | undefined;
  // When the decision is taken, for the age of a protection claim. Absent: every "protected" claim counts as old.
  now_ms?: number;
};

export type DecisionResult = Omit<DeliveryDecision, "shadow">;

type Reasons = DecisionReason[];

// A stored decision keeps the first reasons of a list and the count of the rest, so a change of 5,000 protected files
// gives an event of bounded size. ok is computed from the whole list before the cut.
export const DECISION_REASONS_KEPT = 20;

function check(id: DecisionCheckId, reasons: Reasons, notes: Reasons = []): DecisionCheck {
  const result: DecisionCheck = { id, ok: reasons.length === 0, reasons: reasons.slice(0, DECISION_REASONS_KEPT) };
  if (reasons.length > DECISION_REASONS_KEPT) result.reasons_left_out = reasons.length - DECISION_REASONS_KEPT;
  if (notes.length > 0) result.notes = notes.slice(0, DECISION_REASONS_KEPT);
  if (notes.length > DECISION_REASONS_KEPT) result.notes_left_out = notes.length - DECISION_REASONS_KEPT;
  return result;
}

// Every number the decision compares must be a whole number from 0 up; anything else (NaN, Infinity, a fraction, a
// negative, a string) stops, so a comparison that is false for NaN can never let a size through.
const isCount = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const withinLimit = (value: unknown, limit: unknown): boolean => isCount(value) && isCount(limit) && value <= limit;

// The one way to read a decision as a result. A row of policy.levels says `allowed` for that level alone; the run may
// still fail any other check, so `allowed` must never be read as the result.
export const isAutomaticDecision = (decision: Pick<DeliveryDecision, "mode" | "checks">): boolean =>
  decision.mode === "auto" && DECISION_CHECKS.every((id) => decision.checks.some((c) => c.id === id)) && decision.checks.every((c) => c.ok === true);

// For a report only, never to act on: the stored mode is automatic, also when a check this version knows is missing.
export const recordedAutomatic = (decision: Pick<DeliveryDecision, "mode">): boolean => decision.mode === "auto";

const at = (repo: string | undefined): { repo?: string } => (repo === undefined ? {} : { repo });

type RepoTarget = {
  // undefined: the one repo of a one-repo run.
  repo: string | undefined;
  alias: string;
  diff: { files: DiffFile[]; patch: string; truncated: boolean } | undefined;
  gates_configured: boolean;
};

// The repos that a delivery of the run would change: the one repo, or each repo of the last capture with a tree.
function targetsOf(run: DecisionRun, pack: EvidencePack): RepoTarget[] {
  if (pack.repos === undefined) return [{ repo: undefined, alias: run.repo, diff: pack.diff, gates_configured: pack.gates_configured }];
  const delivered = new Set((pack.trees ?? []).map((t) => t.repo));
  return pack.repos.filter((r) => delivered.has(r.repo)).map((r) => ({ repo: r.repo, alias: r.repo, diff: r.diff, gates_configured: r.gates_configured }));
}

function projectOf(place: DecisionPlace, repo: string): ForgeProject | null {
  const listed = place.projects.filter((p) => p.repo === repo);
  if (listed.length !== 1) return null;
  const parsed = ForgeProject.safeParse(listed[0]?.project);
  return parsed.success ? parsed.data : null;
}

// Why a stored binding does not hold for this run; empty when it holds. Each part is checked, with no short cut.
function bindingReasons(level: "repo" | "workspace", name: string, binding: AutoDeliveryRepo["binding"] | AutoDeliveryWorkspace["binding"], place: DecisionPlace): Reasons {
  if (binding === undefined) return [{ code: "level_not_bound", level, name }];
  const reasons: Reasons = [];
  const machine = place.machine;
  const listed = machine === undefined ? undefined : binding.machines.find((m) => m.id === machine.id);
  const detail =
    binding.machines.length === 0
      ? "no_machines"
      : machine === undefined
        ? "no_machine"
        : listed === undefined
          ? "not_listed"
          : listed.enrolled_at !== machine.enrolled_at
            ? "enrolled_again"
            : !machine.own_token
              ? "shared_token"
              : null;
  if (detail !== null) reasons.push({ code: "machine_not_bound", level, name, detail });
  if (level === "repo") {
    const project = projectOf(place, name);
    if (project === null) reasons.push({ code: "project_unknown", level, name });
    else if (!sameForgeProject(project, (binding as RepoBinding).project)) reasons.push({ code: "project_differs", level, name });
  }
  return reasons;
}

function settingCheck(run: DecisionRun, targets: readonly RepoTarget[], policy: PolicySnapshot): { check: DecisionCheck; policy: Omit<DecisionPolicy, "limits">; repos: Record<string, AutoDeliveryRepo> } {
  const parsed = policy.settings === undefined ? { success: true as const, data: { repos: {}, workspaces: {} } } : AutoDeliverySettings.safeParse(policy.settings);
  const settings: AutoDeliverySettings = parsed.success ? parsed.data : { repos: {}, workspaces: {} };
  const reasons: Reasons = [];
  const recorded: Omit<DecisionPolicy, "limits"> = { levels: [], login_required: policy.login_required, setting_readable: parsed.success, builtin_protected_paths: [...BUILTIN_PROTECTED_PATHS] };
  const machineId = policy.place.machine?.id;
  recorded.place = { ...(machineId === undefined ? {} : { machine_id: machineId }), projects: targets.flatMap((t) => { const p = projectOf(policy.place, t.alias); return p === null ? [] : [{ repo: t.alias, project: forgeProjectText(p) }]; }) };
  if (!parsed.success) reasons.push({ code: "setting_unreadable" });
  const stop = settings.stopped;
  if (stop !== undefined) {
    const by = stop.unreadable === true ? "unreadable" : "env" in stop.by ? "env" : "person";
    recorded.stopped = { at: stop.at, by };
    reasons.push({ code: by === "env" ? "stopped_by_server" : by === "unreadable" ? "stop_unreadable" : "stopped" });
  }
  if (!policy.login_required) reasons.push({ code: "login_off" });
  const wanted: { level: "repo" | "workspace"; name: string }[] = targets.map((t) => ({ level: "repo", name: t.alias }));
  if (run.workspace !== undefined) wanted.push({ level: "workspace", name: run.workspace });
  if (run.kind !== "ticket" || wanted.length === 0) reasons.push({ code: "no_level" });
  const project = projectLevels({ run, repos: targets.map((t) => t.alias), projects: policy.projects, entries: settings.projects ?? {} });
  reasons.push(...project.reasons);
  if (project.levels.length > 0) recorded.project_level = project.levels.map((row) => ({ ...row, allowed: row.allowed && parsed.success }));
  for (const { level, name } of wanted) {
    const entry = level === "repo" ? (Object.hasOwn(settings.repos, name) ? settings.repos[name] : undefined) : Object.hasOwn(settings.workspaces, name) ? settings.workspaces[name] : undefined;
    const unbound = entry === undefined ? [] : bindingReasons(level, name, entry.binding, policy.place);
    const bound = entry !== undefined && unbound.length === 0;
    const row: DecisionLevel = { level, name, stored: entry !== undefined, enabled: entry?.enabled === true, bound, allowed: false };
    if (entry !== undefined) {
      row.changed_at = entry.changed_at;
      row.changed_by = entry.changed_by;
      if (entry.binding !== undefined) {
        if (level === "repo") row.bound_project = forgeProjectText((entry.binding as RepoBinding).project);
        row.bound_machines = entry.binding.machines.map((m) => m.id);
      }
    }
    row.allowed = row.stored && row.enabled && bound && parsed.success;
    recorded.levels.push(row);
    if (!row.stored) reasons.push({ code: "level_not_set", level, name });
    else if (!row.enabled) reasons.push({ code: "level_off", level, name });
    else reasons.push(...unbound);
  }
  if (run.workspace !== undefined) reasons.push(...sameProjectReasons(targets, policy.place));
  return { check: check("setting", reasons), policy: recorded, repos: settings.repos };
}

// A merge command names a repo by its project path, so two repos with one path cannot be told apart, whatever their host.
function sameProjectReasons(targets: readonly RepoTarget[], place: DecisionPlace): Reasons {
  const paths = targets.map((t) => projectOf(place, t.alias)?.path.toLowerCase());
  return targets.flatMap((t, i): Reasons => (paths[i] !== undefined && paths.indexOf(paths[i]) !== i ? [{ code: "same_project", repo: t.alias }] : []));
}

const KNOWN_ACTIONS: ReadonlySet<string> = new Set(PERSON_ACTION_KINDS);

type OrderedCapture = { round: number; started_at: number; captured_at: number };

// The capture is usable only when it is of the decided round and its stage started before the runner stored it.
function orderedCapture(person: DecisionPerson, pack: EvidencePack): OrderedCapture | null {
  const c = person.capture;
  if (c === undefined || !isCount(c.round) || !isCount(c.started_at) || !isCount(c.captured_at)) return null;
  if (c.round !== pack.latest?.round || c.started_at >= c.captured_at) return null;
  return { round: c.round, started_at: c.started_at, captured_at: c.captured_at };
}

// A person had to step in: a person approves the result, for the rest of the run, whatever ran after it.
const STEPPED_IN: ReadonlySet<string> = new Set<PersonActionKind>(["request_changes", "message", "decision_answer"]);

// Any other action does not stop by itself. The decided tree must come from a gate round whose stage the server started
// after the person's last action, so the round saw the change that followed it. An approve or a discard is a person's
// own decision on the run and stops for the rest of it; so does an action the code does not know, and an order that
// cannot be proven.
function personReasons(input: DecisionInput): Reasons {
  const person = input.person;
  if (person === undefined) return input.person_acted ? [{ code: "person_acted" }] : [];
  const reasons: Reasons = [];
  const actions = person.actions;
  const has = (kind: PersonActionKind) => actions.some((a) => a.kind === kind);
  if (has("discard")) reasons.push({ code: "discarded" });
  if (has("stop")) reasons.push({ code: "stopped_by_person" });
  if (has("approve")) reasons.push({ code: "person_approved" });
  // Code that no person approved is on the remote, and a person may have added to it.
  if (has("push_branch")) reasons.push({ code: "branch_pushed" });
  if (has("use_remote_branch") || has("use_other_branch")) reasons.push({ code: "branch_chosen" });
  if (actions.some((a) => !KNOWN_ACTIONS.has(a.kind))) reasons.push({ code: "action_unknown" });
  const stepped = actions.findLast((a) => STEPPED_IN.has(a.kind));
  if (stepped !== undefined) reasons.push({ code: "person_stepped_in", detail: stepped.kind });
  if (person.pending_request) reasons.push({ code: "request_open" });
  if (actions.length === 0) {
    if (input.person_acted) reasons.push({ code: "action_order_unknown" });
    return reasons;
  }
  const capture = orderedCapture(person, input.pack);
  if (capture === null || !actions.every((a) => isCount(a.at))) {
    reasons.push({ code: "action_order_unknown" });
    return reasons;
  }
  const after = actions.filter((a) => (a.at as number) >= capture.started_at);
  if (!person.pending_request && after.some((a) => a.kind === "request_changes")) reasons.push({ code: "request_open" });
  const last = after.at(-1);
  if (last !== undefined) reasons.push(KNOWN_ACTIONS.has(last.kind) ? { code: "acted_after_capture", detail: last.kind } : { code: "acted_after_capture" });
  return reasons;
}

function personRecord(person: DecisionPerson | undefined, pack: EvidencePack): DecisionPersonActions | undefined {
  if (person === undefined) return undefined;
  const counts = new Map<string, number>();
  for (const a of person.actions) {
    const kind = KNOWN_ACTIONS.has(a.kind) ? a.kind : "unknown";
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const record: DecisionPersonActions = { count: person.actions.length, kinds: [...counts].map(([kind, count]) => ({ kind, count })) };
  const last = person.actions.at(-1);
  if (last !== undefined && isCount(last.at)) record.last = { kind: KNOWN_ACTIONS.has(last.kind) ? last.kind : "unknown", at: last.at };
  const capture = orderedCapture(person, pack);
  if (capture !== null) record.capture = capture;
  return record;
}

function runCheck(input: DecisionInput): DecisionCheck {
  const { run, pack } = input;
  const reasons: Reasons = [];
  if (run.kind !== "ticket") reasons.push({ code: "not_ticket_run" });
  if (run.mode === "verify") reasons.push({ code: "verify_only" });
  // A person approved a plan, not this change.
  const planned = pack.plan_step?.decision === "without" ? { detail: "without" } : {};
  if (run.plan === true) reasons.push({ code: "plan_step", ...planned });
  // A session of somebody's terminal may have written what this run was told to do; for a schedule, nobody read it.
  const scheduled = run.started_through === "schedule";
  if (run.started_through !== undefined) reasons.push({ code: scheduled ? "started_by_schedule" : "started_through_mcp" });
  if (run.preset !== undefined) {
    const hold = presetHold(runPreset(run));
    if (hold !== undefined) reasons.push({ code: "preset", detail: hold });
  }
  const localCopy = input.person?.actions.some((a) => a.kind === "use_local_copy") === true;
  if (run.allow_unfetched_base === true || (pack.unfetched_bases ?? []).length > 0 || localCopy) reasons.push({ code: "local_copy" });
  if (input.acted_on_forge !== undefined) reasons.push({ code: "acted_on_forge", detail: input.acted_on_forge });
  if (input.delivery_unknown === true) reasons.push({ code: "delivery_unknown" });
  reasons.push(...personReasons(input));
  if (run.workspace !== undefined) {
    if (input.merged_before === true) reasons.push({ code: "merged_before" });
    // Its change request, or its pushed branch, holds a change that this delivery leaves out.
    for (const repo of pack.repos ?? []) if (repo.no_longer_changed === true || repo.branch_without_change_request === true) reasons.push({ code: "repo_dropped", repo: repo.repo });
  }
  return check("run", reasons);
}

// Only repos whose entry is switched on: for the others the setting check says why a person approves.
function runnerCheck(runner: DecisionInput["runner"], targets: readonly RepoTarget[], repos: Record<string, AutoDeliveryRepo>): DecisionCheck {
  const reasons: Reasons = [];
  if (!runner.online) reasons.push({ code: "runner_offline" });
  if (!runner.can_merge) reasons.push({ code: "runner_cannot_merge" });
  else if (runner.can_check_change_request === false) reasons.push({ code: "runner_cannot_check" });
  for (const target of targets) {
    const entry = Object.hasOwn(repos, target.alias) ? repos[target.alias] : undefined;
    if (entry?.enabled !== true) continue;
    const forge = entry.binding?.project.forge;
    if (forge === "gitlab") reasons.push({ code: "gitlab_not_verified", ...at(target.repo) });
    else if (forge !== undefined && forge !== "github") reasons.push({ code: "forge_unsupported", ...at(target.repo) });
    if (entry.merge_method === "rebase") reasons.push({ code: "method_rebase", ...at(target.repo) });
  }
  return check("runner", reasons);
}

function gatesGreenCheck(pack: EvidencePack): DecisionCheck {
  const reasons: Reasons = [];
  if (pack.gates_passed !== true) reasons.push({ code: "gates_not_passed" });
  if (pack.repos === undefined) {
    if (pack.tree === undefined) reasons.push({ code: "no_tree" });
  } else {
    if ((pack.trees ?? []).length === 0) reasons.push({ code: "no_tree" });
    for (const repo of pack.repos) if (repo.diff !== undefined && repo.tree === undefined) reasons.push({ code: "no_tree", repo: repo.repo });
  }
  return check("gates_green", reasons);
}

const ofRepo = <T extends { repo?: string | undefined }>(rows: readonly T[], repo: string | undefined): T[] => rows.filter((row) => row.repo === repo);

function gatesHashes(pack: EvidencePack, repo: string | undefined): { first: string | undefined; last: string | undefined } {
  if (repo === undefined) return { first: pack.baseline?.gates_hash, last: pack.latest?.gates_hash };
  const hashOf = (round: (typeof pack.rounds)[number] | undefined) => round?.repo_gates_hashes?.find((h) => h.repo === repo)?.gates_hash;
  const first = pack.rounds.find((round) => (round.repo_gates_hashes ?? []).some((h) => h.repo === repo));
  return { first: hashOf(first), last: hashOf(pack.latest) };
}

function realGatesCheck(pack: EvidencePack, targets: readonly RepoTarget[]): DecisionCheck {
  const reasons: Reasons = [];
  const latest = pack.latest;
  if (latest === undefined) reasons.push({ code: "no_gate_round" });
  for (const target of targets) {
    const repo = at(target.repo);
    if (!target.gates_configured) reasons.push({ code: "gates_not_configured", ...repo });
    const verdicts = ofRepo(latest?.verdicts ?? [], target.repo);
    const results = ofRepo(latest?.results ?? [], target.repo);
    const baseline = ofRepo(pack.baseline?.results ?? [], target.repo);
    const resultOf = (list: readonly GateResult[], id: string) => list.find((r) => r.gate_id === id);
    const real = verdicts.some(
      (v) => !v.gate_id.startsWith("brt:") && v.required && v.verdict === "passed" && resultOf(results, v.gate_id)?.status === "passed" && !nothingPassed(resultOf(results, v.gate_id)) && resultOf(baseline, v.gate_id) !== undefined,
    );
    if (latest !== undefined && !real) reasons.push({ code: "no_real_gate", ...repo });
    for (const v of verdicts) if (v.verdict === "baseline_broken") reasons.push({ code: "baseline_broken", ...repo, gate_id: v.gate_id });
    for (const v of unknownGates({ verdicts, results })) reasons.push({ code: "skips_unknown", ...repo, gate_id: v.gate_id });
    for (const r of [...baseline, ...results]) if (r.status === "error") reasons.push({ code: "gate_error", ...repo, gate_id: r.gate_id });
    const ids = (list: readonly GateResult[]) => [...new Set(list.map((r) => r.gate_id))].sort().join("\n");
    if (latest !== undefined && ids(results) !== ids(baseline)) reasons.push({ code: "gate_set_changed", ...repo });
    const hash = gatesHashes(pack, target.repo);
    if (hash.first === undefined || hash.last === undefined) reasons.push({ code: "gates_hash_missing", ...repo });
    else if (hash.first !== hash.last) reasons.push({ code: "gates_hash_changed", ...repo });
  }
  return check("real_gates", reasons);
}

function warningsCheck(pack: EvidencePack, run: DecisionRun, list: readonly EvidenceWarning[] = evidenceWarnings(pack, run)): DecisionCheck {
  const reasons: Reasons = [];
  const notes: Reasons = [];
  for (const w of list) (warningStops(w.kind) ? reasons : notes).push({ code: "warning", kind: w.kind, ...at(w.repo) });
  return check("no_open_warnings", reasons, notes);
}

// NaN when a count of a file is not a whole number from 0 up: the size check then stops.
const changedLines = (files: readonly DiffFile[]): number => files.reduce((sum, f) => (isCount(f.added) && isCount(f.removed) ? sum + f.added + f.removed : Number.NaN), 0);

const strictest = (now: number, carried: number | undefined): number => (carried === undefined ? now : isCount(now) && isCount(carried) ? Math.min(now, carried) : Number.NaN);

function limitsOf(target: RepoTarget, repos: Record<string, AutoDeliveryRepo>, carried?: BaseMergeCarry["limits"]): DecisionLimits {
  const entry = repos[target.alias];
  const files = target.diff?.files ?? [];
  const limits: DecisionLimits = {
    ...at(target.repo),
    protected_paths: [...new Set([...(entry?.protected_paths ?? AUTO_DELIVERY_DEFAULTS.protected_paths), ...(carried?.protected_paths ?? [])])],
    merge_method: entry?.merge_method ?? AUTO_DELIVERY_DEFAULTS.merge_method,
  };
  // Only whole numbers from 0 up are recorded; a field left out is a value the size check stopped on.
  const counts = {
    max_changed_lines: strictest(entry?.max_changed_lines ?? AUTO_DELIVERY_DEFAULTS.max_changed_lines, carried?.max_changed_lines),
    max_files: strictest(entry?.max_files ?? AUTO_DELIVERY_DEFAULTS.max_files, carried?.max_files),
    changed_lines: changedLines(files),
    files: Array.isArray(files) ? files.length : Number.NaN,
  };
  for (const [key, value] of Object.entries(counts) as [keyof typeof counts, unknown][]) if (isCount(value)) limits[key] = value;
  return limits;
}

function sizeCheck(targets: readonly RepoTarget[], limits: readonly DecisionLimits[]): DecisionCheck {
  const reasons: Reasons = [];
  targets.forEach((target, i) => {
    const limit = limits[i] as DecisionLimits;
    const repo = at(target.repo);
    if (target.diff === undefined) reasons.push({ code: "no_diff", ...repo });
    const sizes = [
      ["lines", limit.changed_lines, limit.max_changed_lines],
      ["files", limit.files, limit.max_files],
    ] as const;
    for (const [what, value, max] of sizes) {
      if (withinLimit(value, max)) continue;
      if (!isCount(max)) reasons.push({ code: "limit_unreadable", ...repo, detail: what });
      else if (!isCount(value)) reasons.push({ code: "size_unreadable", ...repo, detail: what });
      else reasons.push({ code: what === "lines" ? "too_many_lines" : "too_many_files", ...repo, value, limit: max });
    }
  });
  return check("size", reasons);
}

function protectedCheck(targets: readonly RepoTarget[], limits: readonly DecisionLimits[]): DecisionCheck {
  const reasons: Reasons = [];
  targets.forEach((target, i) => {
    const repo = at(target.repo);
    const diff = target.diff;
    if (diff === undefined) {
      reasons.push({ code: "no_diff", ...repo });
      return;
    }
    if (diff.truncated) reasons.push({ code: "diff_cut", ...repo });
    const own = (limits[i] as DecisionLimits).protected_paths;
    for (const glob of own) if (protectedPathProblem(glob) !== null) reasons.push({ code: "protected_path_invalid", ...repo, glob });
    const globs = [...BUILTIN_PROTECTED_PATHS, ...own.filter((glob) => protectedPathProblem(glob) === null)];
    diff.files.forEach((file, index) => {
      if (file.status === "renamed" && file.old_path === undefined) reasons.push({ code: "rename_without_old_path", ...repo, file: index });
      const paths = file.old_path !== undefined && file.old_path !== file.path ? [file.path, file.old_path] : [file.path];
      for (const path of paths) {
        const judged = judgePath(path, globs);
        if (!judged.protected) continue;
        if ("glob" in judged) reasons.push({ code: "protected_path", ...repo, file: index, glob: judged.glob });
        else reasons.push({ code: "path_not_judged", ...repo, file: index, detail: judged.unjudged });
      }
    });
    const matched = matchPatch(diff.files, splitPatch(diff.patch));
    for (const row of matched.rows) {
      const special = row.block?.special;
      if (special === undefined) continue;
      const index = row.file === null ? undefined : diff.files.indexOf(row.file);
      // Where a link or a submodule points is not in the path, so the matcher cannot judge it.
      reasons.push({ code: special === "symlink" ? "symlink" : "submodule", ...repo, ...(index === undefined || index < 0 ? {} : { file: index }) });
    }
  });
  return check("protected_paths", reasons);
}

// What the base merge adds to the checks. A file that the delivered change did not touch is not the run's own change as
// the checks before the base merge saw it, for example when the base renamed a file the run had changed.
function baseMergeReasons(input: DecisionInput, limits: readonly DecisionLimits[], projects: readonly string[]): { setting: Reasons; files: Reasons } {
  const merge = input.base_merge;
  if (merge === undefined) return { setting: [], files: [] };
  const setting: Reasons = [];
  if (merge.stopped_since !== false) setting.push({ code: "stopped_since_base_merge" });
  if (limits.some((limit) => limit.merge_method !== merge.carry.method)) setting.push({ code: "method_changed" });
  if (JSON.stringify([...projects].sort()) !== JSON.stringify([...merge.carry.projects].sort())) setting.push({ code: "projects_changed" });
  const known = new Set(merge.delivered_paths);
  const files = (input.pack.diff?.files ?? []).flatMap((file, index): Reasons => ([file.path, ...(file.old_path === undefined ? [] : [file.old_path])].every((path) => known.has(path)) ? [] : [{ code: "merge_changed_files", file: index }]));
  return { setting, files };
}

const withReasons = (base: DecisionCheck, more: Reasons): DecisionCheck => {
  if (more.length === 0) return base;
  const merged = check(base.id, [...more, ...base.reasons], base.notes ?? []);
  const leftOut = (merged.reasons_left_out ?? 0) + (base.reasons_left_out ?? 0);
  return { ...base, ...merged, ...(leftOut > 0 ? { reasons_left_out: leftOut } : {}) };
};

// The runner's claim of each repo of the delivery, as stored. It is recorded only: no check reads it, so it can never
// change the result (a repo without protection is allowed, with a warning).
function protectionRecord(targets: readonly RepoTarget[], repos: Record<string, AutoDeliveryRepo>, nowMs: number): Pick<DeliveryDecision, "forge_protection" | "forge_protection_claims"> {
  let state: ProtectionState | undefined;
  const claims: NonNullable<DeliveryDecision["forge_protection_claims"]> = [];
  for (const target of targets) {
    const summary = protectionSummary(Object.hasOwn(repos, target.alias) ? repos[target.alias] : undefined, nowMs);
    state = state === undefined ? summary.state : stricterState(state, summary.state);
    if (summary.read_at === undefined) continue;
    const row: (typeof claims)[number] = {
      ...at(target.repo),
      state: summary.state,
      read_at: summary.read_at,
      machines: summary.machines.map((m) => m.machine_id),
      differ: summary.differ,
      required_checks: summary.state === "protected" ? Math.min(...summary.claims.map((c) => c.required_checks.length)) : 0,
    };
    if (summary.deciding?.reason !== undefined) row.reason = summary.deciding.reason;
    claims.push(row);
  }
  return { forge_protection: state ?? "unknown", ...(claims.length > 0 ? { forge_protection_claims: claims } : {}) };
}

export function autoDeliveryDecision(input: DecisionInput): DecisionResult {
  const { run, pack } = input;
  const targets = targetsOf(run, pack);
  const setting = settingCheck(run, targets, input.policy);
  const limits = targets.map((target) => limitsOf(target, setting.repos, input.base_merge?.carry.limits));
  const merged = baseMergeReasons(input, limits, (setting.policy?.project_level ?? []).map((p) => p.id));
  const checks: DecisionCheck[] = [
    withReasons(setting.check, merged.setting),
    runCheck(input),
    runnerCheck(input.runner, targets, setting.repos),
    gatesGreenCheck(pack),
    realGatesCheck(pack, targets),
    warningsCheck(pack, run),
    sizeCheck(targets, limits),
    withReasons(protectedCheck(targets, limits), merged.files),
  ];
  const result: DecisionResult = {
    mode: checks.every((c) => c.ok) ? "auto" : "person",
    version: DECISION_VERSION,
    checks,
    policy: { ...setting.policy, limits },
    runner: { online: input.runner.online, can_merge: input.runner.can_merge, ...(input.runner.can_check_change_request === undefined ? {} : { can_check_change_request: input.runner.can_check_change_request }) },
    person_acted: input.person_acted,
    ...protectionRecord(targets, setting.repos, input.now_ms ?? Number.POSITIVE_INFINITY),
  };
  const person = personRecord(input.person, pack);
  if (person !== undefined) result.person_actions = person;
  if (isCount(pack.latest?.round)) result.round = pack.latest.round;
  if (pack.tree !== undefined) result.tree = pack.tree;
  if (pack.trees !== undefined) result.trees = pack.trees;
  return result;
}
