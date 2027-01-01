import {
  AGENT_TITLES,
  agentProblem,
  DEFAULT_AGENT,
  type AgentName,
  planPlacements,
  effectiveSlots,
  hasAllLabels,
  hasCapabilities,
  NEEDS_KEY,
  needsKey,
  hasTarget,
  holdsSlot,
  countsBlind,
  isAvailable,
  limitedRepos,
  NO_PROJECT_LIMITS,
  projectLimitReason,
  type BlindRun,
  type PlacementMachine,
  type ProjectLimits,
  type RepoLimits,
  type RunKind,
  type RunMode,
} from "@brt/protocol";

export { countsBlind, effectiveSlots, holdsSlot, limitedRepos };
export type { BlindRun };
export type { RepoLimits };

// ProjectLimits with the name of each project, for the reason.
export type NamedProjectLimits = ProjectLimits & { names: ReadonlyMap<string, string> };

export type QueuedRun = {
  id: string;
  // A ticket run needs a runner with the capability "ticket". A terminal run is never placed.
  kind?: RunKind;
  // A ticket named by a key (PROJ-123) also needs the capability "ticket_key": a runner says it only when its tracker
  // reads keys (older runners never say it).
  ticket_key?: boolean;
  // A ticket run with a typed task needs a runner with the capability "typed_task".
  typed?: boolean;
  // A workspace run: placed only on a machine with the capability "workspace" and this workspace name. `repo` is then
  // a label; a machine must have it only when the ticket is an issue number (the repo whose tracker has the issue).
  workspace?: string;
  // A workspace run that clones only these repos: a machine must have each, and a runner that can clone only them.
  picked_repos?: readonly string[];
  // A verify-only prompt run needs a runner with the capability "read_only_prompt".
  mode?: RunMode;
  // A follow-up run needs a runner with the capability "remote_branch_start".
  follow_up?: boolean;
  // A run with a plan step needs a runner with the capability "plan_step".
  plan?: boolean;
  // Absent: Claude.
  agent?: AgentName;
  repo: string;
  labels: readonly string[];
  // The machine the run is pinned to, or null when the scheduler chooses.
  pinned: string | null;
  // Higher first. Absent counts as 0.
  priority?: number;
  created_at: string;
  // Only these machines may take it: they have the forge project that its ticket is of.
  allowed?: readonly string[];
  // The id of its project (projectIdOf when the scheduler plans).
  project?: string;
};

export type SchedulerMachine = PlacementMachine;

export type Plan = {
  assignments: { runId: string; machineId: string }[];
  // Why each run that stays in the queue waits, in words for the user.
  reasons: Map<string, string>;
};

const slots = (used: number, capacity: number): string => `${used} of ${capacity} slot${capacity === 1 ? "" : "s"} used`;

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

const available = isAvailable;

const canRun = hasCapabilities;

const agentOf = (run: QueuedRun): AgentName => run.agent ?? DEFAULT_AGENT;

const hasAgent = (run: QueuedRun, m: SchedulerMachine): boolean => agentProblem(agentOf(run), m) === null;

// `machines`: those that fit but for the agent.
const agentReason = (run: QueuedRun, machines: readonly SchedulerMachine[], what: string): string =>
  `no machine with ${what} can use ${AGENT_TITLES[agentOf(run)]}: ${machines.map((m) => `on ${m.id}, ${agentProblem(agentOf(run), m) ?? ""}`).join("; ")}`;

const whatRuns = (run: QueuedRun): string =>
  run.plan === true ? "runs with a plan step (a newer runner)" : run.follow_up === true ? "follow-up runs (a newer runner)" : run.typed === true ? "typed tasks (a newer runner)" : run.kind === "prompt" ? "verify-only prompt runs (a newer runner)" : run.ticket_key === true ? "ticket runs with a ticket key (a Jira worker, BRT_TRACKER=jira)" : "ticket runs";

function unreported(machines: readonly SchedulerMachine[]): string {
  const unknown = machines.filter((m) => m.repos === null).length;
  return unknown === 0 ? "" : ` (${unknown} offline machine${unknown === 1 ? " has" : "s have"} not reported their repos yet)`;
}

// Why a workspace run waits that is not held by a repo limit.
function workspaceReason(run: QueuedRun, machines: readonly SchedulerMachine[], load: ReadonlyMap<string, number>): string {
  const pool = run.pinned === null ? machines : machines.filter((m) => m.id === run.pinned);
  const fitting = pool.filter((m) => hasTarget(run, m) && canRun(run, m));
  if (fitting.length === 0) {
    const jira = pool.find((m) => hasTarget(run, m) && needsKey(run, m));
    if (jira !== undefined) return `no machine with the workspace ${run.workspace ?? ""} reads issue numbers${unreported(machines)}; ${jira.id} is ${NEEDS_KEY}`;
    return run.picked_repos === undefined
      ? `no machine that can do workspace runs has the workspace ${run.workspace ?? ""}`
      : `no machine that can do workspace runs with picked repos has the workspace ${run.workspace ?? ""} and the repos ${run.picked_repos.join(", ")}`;
  }
  const labelled = fitting.filter((m) => hasAllLabels(m, run.labels));
  if (labelled.length === 0) return `no machine with the workspace ${run.workspace ?? ""} has the labels ${run.labels.join(", ")}`;
  const able = labelled.filter((m) => hasAgent(run, m));
  if (able.length === 0) return agentReason(run, labelled, `the workspace ${run.workspace ?? ""}`);
  return `no machine with the workspace ${run.workspace ?? ""} is free: ${able.map((m) => `${m.id} is ${status(m, load.get(m.id) ?? 0)}`).join(", ")}`;
}

// Names the workspace runs that count for a repo limit only because their repos are not known (countsBlind), so the
// user can find and stop the run that holds a repo it may not touch.
function blindNote(blind: readonly BlindRun[]): string {
  if (blind.length === 0) return "";
  const runs = blind.map((b) => `${b.run_id} on ${b.online ? "machine" : "offline machine"} ${b.machine_id}`).join(" and ");
  return blind.length === 1
    ? `; workspace run ${runs} counts for it because its repos are not known`
    : `; workspace runs ${runs} count for it because their repos are not known`;
}

function status(m: SchedulerMachine, load: number): string {
  if (!m.enabled) return "disabled";
  if (!m.online) return "offline";
  if (m.draining) return "draining";
  const limit = effectiveSlots(m);
  if (limit < m.capacity) return `at its limit of ${plural(limit, "slot")} (set by a person; the runner offers ${m.capacity})`;
  return `busy (${slots(load, limit)})`;
}

function pinnedReason(run: QueuedRun, m: SchedulerMachine | undefined, load: number): string {
  if (m === undefined) return `machine ${run.pinned} is not enrolled`;
  if (!available(m)) return `machine ${m.id} is ${status(m, load)}`;
  if (m.repos === null || !m.repos.includes(run.repo)) return `machine ${m.id} does not have the repo ${run.repo}`;
  if (needsKey(run, m)) return `machine ${m.id} is ${NEEDS_KEY}`;
  if (!canRun(run, m)) return `machine ${m.id} cannot do ${whatRuns(run)}`;
  const missing = run.labels.filter((label) => !m.labels.includes(label));
  if (missing.length > 0) return `machine ${m.id} does not have the labels ${missing.join(", ")}`;
  const problem = agentProblem(agentOf(run), m);
  if (problem !== null) return `machine ${m.id} cannot use ${AGENT_TITLES[agentOf(run)]}: ${problem}`;
  return `machine ${m.id} is ${status(m, load)}`;
}

function openReason(run: QueuedRun, machines: readonly SchedulerMachine[], load: ReadonlyMap<string, number>): string {
  const withRepo = machines.filter((m) => m.repos?.includes(run.repo));
  if (withRepo.length === 0) {
    return `no enrolled machine has the repo ${run.repo}${unreported(machines)}`;
  }
  const jira = withRepo.find((m) => needsKey(run, m));
  if (jira !== undefined && !withRepo.some((m) => canRun(run, m))) return `no machine with the repo ${run.repo} reads issue numbers${unreported(machines)}; ${jira.id} is ${NEEDS_KEY}`;
  if (!withRepo.some((m) => canRun(run, m))) return `no machine that can do ${whatRuns(run)} has the repo ${run.repo}`;
  const labelled = withRepo.filter((m) => canRun(run, m) && hasAllLabels(m, run.labels));
  if (labelled.length === 0) return `no machine with the repo ${run.repo} has the labels ${run.labels.join(", ")}`;
  const target = `the repo ${run.repo}${run.labels.length > 0 ? ` and the labels ${run.labels.join(", ")}` : ""}`;
  const fitting = labelled.filter((m) => hasAgent(run, m));
  if (fitting.length === 0) return agentReason(run, labelled, target);
  const what = agentOf(run) === DEFAULT_AGENT ? target : `${target} and ${AGENT_TITLES[agentOf(run)]}`;
  const [only] = fitting;
  if (fitting.length === 1 && only !== undefined) return `machine ${only.id} is ${status(only, load.get(only.id) ?? 0)}`;
  const up = fitting.filter(available);
  if (up.length > 0) {
    const used = up.reduce((sum, m) => sum + (load.get(m.id) ?? 0), 0);
    const capacity = up.reduce((sum, m) => sum + effectiveSlots(m), 0);
    const down = fitting.filter((m) => !available(m)).map((m) => `${m.id} is ${status(m, 0)}`);
    if (down.length === 0) return `all machines with ${what} are busy (${slots(used, capacity)})`;
    return `all available machines with ${what} are busy (${slots(used, capacity)}); ${down.join(", ")}`;
  }
  return `no machine with ${what} is available: ${fitting.map((m) => `${m.id} is ${status(m, 0)}`).join(", ")}`;
}

// Pure. Highest priority first, then oldest; ties in input order. A run that cannot be placed does not hold back
// the runs after it that can.
// `load` counts, per machine, the runs assigned to it that hold a slot (see holdsSlot).
export function planRuns(
  queued: readonly QueuedRun[],
  machines: readonly SchedulerMachine[],
  load: ReadonlyMap<string, number>,
  repos: RepoLimits = { limits: {}, load: new Map() },
  blind: readonly BlindRun[] = [],
  projects: NamedProjectLimits = { ...NO_PROJECT_LIMITS, names: new Map() },
): Plan {
  const used = new Map(load);
  const byId = new Map(machines.map((m) => [m.id, m]));
  const placed = planPlacements(queued, machines, load, repos, projects);
  for (const { machineId } of placed.assignments) used.set(machineId, (used.get(machineId) ?? 0) + 1);
  const plan: Plan = { assignments: placed.assignments, reasons: new Map() };
  for (const [runId, choice] of placed.waiting) {
    const run = queued.find((r) => r.id === runId);
    if (run === undefined) continue;
    if (choice.kind === "project_limit") {
      plan.reasons.set(run.id, projectLimitReason(projects.names.get(choice.project) ?? choice.project, choice.limit));
      continue;
    }
    if (choice.kind === "repo_limit") {
      const where = run.workspace === undefined ? `the repo ${choice.repo}` : `the repo ${choice.repo} of the workspace ${run.workspace}`;
      plan.reasons.set(run.id, `${where} is at its limit of ${plural(choice.limit, "run")}${blindNote(blind)}`);
      continue;
    }
    const reason =
      run.workspace !== undefined
        ? workspaceReason(run, machines, used)
        : run.pinned === null
        ? openReason(run, run.allowed === undefined ? machines : machines.filter((m) => run.allowed?.includes(m.id)), used)
        : pinnedReason(run, byId.get(run.pinned), used.get(run.pinned) ?? 0);
    plan.reasons.set(run.id, reason);
  }
  return plan;
}
