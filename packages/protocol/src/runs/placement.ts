import { agentProblem, DEFAULT_AGENT, type AgentName, type MachineAgent } from "./agents.ts";
import { REMOTE_BRANCH_START } from "../wire/commands.ts";
import { TYPED_TASK } from "./typed-task.ts";
import { PLAN_STEP, PLAN_WORKSPACE } from "./plan-step.ts";
import type { RunKind, RunMode, RunState } from "../models.ts";
import { OTHER_PROJECT, projectIdOf, type ProjectRunFields } from "../projects/projects.ts";

// The placement rule of the scheduler. The server places runs with it and the browser guesses with it, so the two
// cannot drift. Words for the user are not here: each side words its own reasons.

export type PlacementRun = {
  // A ticket run needs the capability "ticket". A terminal run is never placed.
  kind?: RunKind | undefined;
  // A ticket named by a key (PROJ-123) also needs the capability "ticket_key". A runner that says it reads no issue
  // numbers, so one named by a number needs a machine without it.
  ticket_key?: boolean | undefined;
  // A ticket run with a typed task needs the capability "typed_task".
  typed?: boolean | undefined;
  // A workspace run needs the capability "workspace" and a machine with this workspace name.
  workspace?: string | undefined;
  // A workspace run that is prepared: the aliases of its clones.
  workspace_repos?: readonly string[] | undefined;
  // A workspace run with picked repos: the machine must have each, and only these are cloned.
  picked_repos?: readonly string[] | undefined;
  // A verify-only prompt run needs the capability "read_only_prompt".
  mode?: RunMode | undefined;
  // A follow-up run needs the capability "remote_branch_start": an older runner ignores the branch it is given.
  follow_up?: boolean | undefined;
  // A run with a plan step needs the capability "plan_step".
  plan?: boolean | undefined;
  // Absent: Claude.
  agent?: AgentName | undefined;
  repo: string;
  labels: readonly string[];
  // The machine the run is pinned to, or null when the scheduler chooses.
  pinned: string | null;
  // Only these machines may take the run. Absent: every machine that fits.
  allowed?: readonly string[] | undefined;
  // The id of its project (projectIdOf at planning time). Absent or "other": no project limit.
  project?: string | undefined;
};

export type PlacementMachine = {
  id: string;
  online: boolean;
  enabled: boolean;
  draining: boolean;
  // null: the machine has not said which repos it has.
  repos: readonly string[] | null;
  labels: readonly string[];
  capacity: number;
  // Set by the user. The smaller of this and capacity counts.
  slot_limit?: number | null | undefined;
  capabilities?: readonly string[] | undefined;
  workspace?: string | undefined;
  agents?: readonly MachineAgent[] | undefined;
};

export type RepoLimits = {
  // Per repo: at most this many runs that hold a slot, over all machines.
  limits: Readonly<Record<string, number>>;
  // Per repo: the runs on a machine that hold a slot now.
  load: ReadonlyMap<string, number>;
};

export type ProjectLimits = {
  // Per project id: at most this many runs that hold a slot, over all machines (Project.slot_limit).
  limits: Readonly<Record<string, number>>;
  // Per project id: the runs on a machine that hold a slot now.
  load: ReadonlyMap<string, number>;
};

export const NO_PROJECT_LIMITS: ProjectLimits = { limits: {}, load: new Map() };

// A placed workspace run that counts for every repo with a limit because its repos are not known (see limitedRepos).
// Only used to name it in a reason; it does not change what is counted.
export type BlindRun = { run_id: string; machine_id: string; online: boolean };

// A run that waits for the human (to_evaluate, needs_attention) or for the forge (merging) holds no slot of its machine.
export const holdsSlot = (state: RunState): boolean =>
  state === "queued" || state === "preparing" || state === "running" || state === "delivering";

// What a runner knows of a run on its machine. It counts a slot by the same rule as holdsSlot: a run at work holds
// one (its workspace is being prepared, a turn is in progress, gates or a delivery run); a run whose session only
// waits for the human holds none.
export type RunnerWork = { preparing: boolean; turn_open: boolean; chain_busy: boolean };

export const workHoldsSlot = (work: RunnerWork): boolean => work.preparing || work.turn_open || work.chain_busy;

export const effectiveSlots = (m: Pick<PlacementMachine, "capacity" | "slot_limit">): number =>
  m.slot_limit == null ? m.capacity : Math.min(m.capacity, m.slot_limit);

// A machine that takes new work: connected, enabled and not draining.
export const isAvailable = (m: Pick<PlacementMachine, "online" | "enabled" | "draining">): boolean => m.online && m.enabled && !m.draining;

export const hasAllLabels = (m: Pick<PlacementMachine, "labels">, labels: readonly string[]): boolean => labels.every((label) => m.labels.includes(label));

// A runner that clones only the picked repos of a workspace run says this capability.
export const WORKSPACE_PICK = "workspace_pick";
// A runner that starts the session of a prompt run read-only (run.start read_only) says this capability.
export const READ_ONLY_PROMPT = "read_only_prompt";

type CapabilityRun = Pick<PlacementRun, "kind" | "ticket_key" | "typed" | "workspace"> & { picked_repos?: readonly string[] | undefined; mode?: RunMode | undefined; follow_up?: boolean | undefined; plan?: boolean | undefined };

export const requiredCapabilities = (run: CapabilityRun): string[] =>
  run.plan === true ? [...kindCapabilities(run), PLAN_STEP, ...(run.workspace === undefined ? [] : [PLAN_WORKSPACE])] : kindCapabilities(run);

const kindCapabilities = (run: CapabilityRun): string[] => {
  if (run.kind === "prompt" && run.mode === "verify") return [READ_ONLY_PROMPT];
  if (run.kind !== "ticket") return [];
  const caps = run.ticket_key === true ? ["ticket", "ticket_key"] : ["ticket"];
  if (run.typed === true) return [...caps, TYPED_TASK];
  if (run.workspace === undefined) return run.follow_up === true ? [...caps, REMOTE_BRANCH_START] : caps;
  return run.picked_repos === undefined ? [...caps, "workspace"] : [...caps, "workspace", WORKSPACE_PICK];
};

// The tracker of this machine names tickets by key (Jira) and reads no issue number.
export const readsKeys = (m: Pick<PlacementMachine, "capabilities">): boolean => (m.capabilities ?? []).includes("ticket_key");

// The ticket of the run is an issue number. A typed task has no ticket.
export const namesNumber = (run: Pick<PlacementRun, "kind" | "ticket_key" | "typed">): boolean => run.kind === "ticket" && run.ticket_key !== true && run.typed !== true;

export const NEEDS_KEY = "a Jira worker, so start the run with the ticket key, such as PROJ-123";

export const hasCapabilities = (run: CapabilityRun, m: Pick<PlacementMachine, "capabilities">): boolean =>
  requiredCapabilities(run).every((c) => (m.capabilities ?? []).includes(c)) && !(namesNumber(run) && readsKeys(m));

// This machine could take the run if its ticket were named by a key.
export const needsKey = (run: CapabilityRun, m: Pick<PlacementMachine, "capabilities">): boolean =>
  namesNumber(run) && readsKeys(m) && hasCapabilities({ ...run, ticket_key: true }, m);

// A machine has the target of a run: its repo, or for a workspace run the same workspace (and the repo of an issue
// number, and every picked repo).
export const hasTarget = (run: Pick<PlacementRun, "repo" | "ticket_key" | "workspace" | "picked_repos">, m: Pick<PlacementMachine, "repos" | "workspace">): boolean => {
  const repos = m.repos;
  if (repos === null) return false;
  if (run.workspace === undefined) return repos.includes(run.repo);
  if (m.workspace !== run.workspace) return false;
  if (run.picked_repos !== undefined && !run.picked_repos.every((repo) => repos.includes(repo))) return false;
  return run.ticket_key === true || repos.includes(run.repo);
};

// The repos whose limit a run counts for, on this machine. A workspace run does not know at its start which repos it
// will change, so it counts for every repo of its workspace: its clones once it is prepared, else its picked repos, else
// the repos that the machine reports. When neither is known (a server restart before its machine reconnects) it counts for every repo
// that has a limit, so that no limit is passed.
export const limitedRepos = (
  run: Pick<PlacementRun, "repo" | "workspace" | "workspace_repos" | "picked_repos">,
  m: Pick<PlacementMachine, "repos"> | undefined,
  limits: Readonly<Record<string, number>>,
): readonly string[] => {
  if (run.workspace === undefined) return [run.repo];
  if (run.workspace_repos !== undefined) return run.workspace_repos;
  if (run.picked_repos !== undefined) return run.picked_repos;
  if (m?.repos != null && m.repos.length > 0) return m.repos;
  return Object.keys(limits);
};

// limitedRepos counts this run for every repo with a limit, because neither the run nor its machine names its repos.
export const countsBlind = (run: Pick<PlacementRun, "workspace" | "workspace_repos" | "picked_repos">, m: Pick<PlacementMachine, "repos"> | undefined): boolean =>
  run.workspace !== undefined && run.workspace_repos === undefined && run.picked_repos === undefined && !(m?.repos != null && m.repos.length > 0);

// The first repo of the run on this machine that is at its limit, if any.
export function repoAtLimit(run: Pick<PlacementRun, "repo" | "workspace" | "workspace_repos" | "picked_repos">, m: Pick<PlacementMachine, "repos"> | undefined, repos: RepoLimits): { repo: string; limit: number } | null {
  for (const repo of limitedRepos(run, m, repos.limits)) {
    const limit = Object.hasOwn(repos.limits, repo) ? repos.limits[repo] : undefined;
    if (limit !== undefined && (repos.load.get(repo) ?? 0) >= limit) return { repo, limit };
  }
  return null;
}

export function projectAtLimit(run: Pick<PlacementRun, "project">, projects: ProjectLimits): { project: string; limit: number } | null {
  const id = run.project;
  if (id === undefined || id === OTHER_PROJECT || !Object.hasOwn(projects.limits, id)) return null;
  const limit = projects.limits[id];
  return limit !== undefined && (projects.load.get(id) ?? 0) >= limit ? { project: id, limit } : null;
}

// Per project id, the runs that hold a slot: placed, at work, not a terminal session (a person starts that one, so it
// never counts for a limit). The same runs count for the machines' slots and for repo_limits. A workspace run counts
// once, for its one project.
export function projectLoads(
  runs: Iterable<ProjectRunFields & { kind?: RunKind | undefined; state: RunState; machine_id: string | null }>,
  projects: Parameters<typeof projectIdOf>[1],
): Map<string, number> {
  const load = new Map<string, number>();
  if ((projects ?? []).length === 0) return load;
  for (const run of runs) {
    if (run.kind === "terminal" || run.machine_id === null || !holdsSlot(run.state)) continue;
    const id = projectIdOf(run, projects);
    if (id !== OTHER_PROJECT) load.set(id, (load.get(id) ?? 0) + 1);
  }
  return load;
}

// Could this machine take the run if it had a free slot: target, capabilities and labels.
export const fitsRun = (run: PlacementRun, m: PlacementMachine): boolean => hasTarget(run, m) && hasCapabilities(run, m) && hasAllLabels(m, run.labels) && agentProblem(run.agent ?? DEFAULT_AGENT, m) === null;

// When a run that waits for a limit starts, in words for the user (the New run form).
export const LIMIT_WAIT_THEN = {
  project: "The run joins the queue and starts by itself when a run of its project ends or the limit of the project is raised. ",
  repo: "The run joins the queue and starts by itself when a run that counts for that repo ends or the limit of the repo is raised. ",
} as const;

export type PlacementChoice =
  | { kind: "machine"; machine: PlacementMachine }
  | { kind: "project_limit"; project: string; limit: number }
  | { kind: "repo_limit"; repo: string; limit: number }
  | { kind: "none" };

// Where the run goes now: the project limit first, then the repo limit, then the free machine with the lowest share of its slots in use
// (ties: the smaller id). A workspace run has its repos only per machine, so its limits are checked on each free
// machine that fits. `load` counts, per machine, the runs that hold a slot.
export function choosePlacement(
  run: PlacementRun,
  machines: readonly PlacementMachine[],
  load: ReadonlyMap<string, number>,
  repos: RepoLimits,
  projects: ProjectLimits = NO_PROJECT_LIMITS,
): PlacementChoice {
  const project = projectAtLimit(run, projects);
  if (project !== null) return { kind: "project_limit", ...project };
  if (run.workspace === undefined) {
    const full = repoAtLimit(run, undefined, repos);
    if (full !== null) return { kind: "repo_limit", ...full };
  }
  const candidates = machines.filter((m) => (run.pinned === null || m.id === run.pinned) && (run.allowed === undefined || run.allowed.includes(m.id)));
  let best: PlacementMachine | null = null;
  let limited: { repo: string; limit: number } | null = null;
  for (const m of candidates) {
    if (!isAvailable(m) || !fitsRun(run, m)) continue;
    const mLoad = load.get(m.id) ?? 0;
    if (mLoad >= effectiveSlots(m)) continue;
    if (run.workspace !== undefined) {
      const full = repoAtLimit(run, m, repos);
      if (full !== null) {
        limited ??= full;
        continue;
      }
    }
    if (best === null) {
      best = m;
      continue;
    }
    const ratio = mLoad / effectiveSlots(m);
    const bestRatio = (load.get(best.id) ?? 0) / effectiveSlots(best);
    if (ratio < bestRatio || (ratio === bestRatio && m.id < best.id)) best = m;
  }
  if (best !== null) return { kind: "machine", machine: best };
  return limited === null ? { kind: "none" } : { kind: "repo_limit", ...limited };
}

export type QueuedPlacement = PlacementRun & {
  id: string;
  // Higher first. Absent counts as 0.
  priority?: number | undefined;
  created_at: string;
};

export type PlacementPlan = {
  assignments: { runId: string; machineId: string }[];
  // The runs that stay in the queue, with why the rule did not place them.
  waiting: Map<string, Exclude<PlacementChoice, { kind: "machine" }>>;
};

// Pure. Highest priority first, then oldest; ties in input order. A run that cannot be placed does not hold back
// the runs after it that can. `load` counts, per machine, the runs assigned to it that hold a slot (see holdsSlot).
export function planPlacements(
  queued: readonly QueuedPlacement[],
  machines: readonly PlacementMachine[],
  load: ReadonlyMap<string, number>,
  repos: RepoLimits,
  projects: ProjectLimits = NO_PROJECT_LIMITS,
): PlacementPlan {
  const used = new Map(load);
  const repoUsed = new Map(repos.load);
  const projectUsed = new Map(projects.load);
  const plan: PlacementPlan = { assignments: [], waiting: new Map() };
  const order = [...queued].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.created_at.localeCompare(b.created_at));
  for (const run of order) {
    if (run.kind === "terminal") continue;
    const choice = choosePlacement(run, machines, used, { limits: repos.limits, load: repoUsed }, { limits: projects.limits, load: projectUsed });
    if (choice.kind !== "machine") {
      plan.waiting.set(run.id, choice);
      continue;
    }
    plan.assignments.push({ runId: run.id, machineId: choice.machine.id });
    used.set(choice.machine.id, (used.get(choice.machine.id) ?? 0) + 1);
    for (const repo of limitedRepos(run, choice.machine, repos.limits)) repoUsed.set(repo, (repoUsed.get(repo) ?? 0) + 1);
    if (run.project !== undefined) projectUsed.set(run.project, (projectUsed.get(run.project) ?? 0) + 1);
  }
  return plan;
}
