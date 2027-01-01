import {
  AGENT_TITLES,
  agentProblem,
  DEFAULT_AGENT,
  planPlacements,
  effectiveSlots,
  fitsRun,
  hasAllLabels,
  hasCapabilities,
  NEEDS_KEY,
  needsKey,
  holdsSlot as stateHoldsSlot,
  isAvailable,
  limitedRepos,
  countsBlind,
  LIMIT_WAIT_THEN,
  projectIdOf,
  projectLimitReason,
  projectLoads,
  projectSlotLimits,
  type AgentName,
  type BlindRun,
  type Machine,
  type PlacementMachine,
  type PlacementRun,
  type Project,
  type QueuedPlacement,
  type Run,
  type RunKind,
} from "@brt/protocol";

// The order the scheduler serves queued runs: higher priority first, then oldest.
export const byQueueOrder = (a: Run, b: Run) =>
  (b.priority ?? 0) - (a.priority ?? 0) || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);

// What a queued run sees when it is placed: every run except the queued runs that are not ahead of it, itself included.
export const runsAheadOf = (run: Run, runs: Iterable<Run>): Run[] =>
  [...runs].filter((r) => r.state !== "queued" || r.machine_id !== null || byQueueOrder(r, run) < 0);

// Position of each queued run among the queued runs, 1 = served first.
export function queuePositions(runs: Iterable<Run>): { positions: ReadonlyMap<string, number>; total: number } {
  const queued = [...runs].filter((r) => r.state === "queued").sort(byQueueOrder);
  return { positions: new Map(queued.map((r, i) => [r.id, i + 1])), total: queued.length };
}

// A machine enrolled but not connected since the server started carries placeholders instead of facts.
export const neverConnected = (m: Machine) => m.last_seen === null && !m.online;
export const machineName = (m: Machine) => m.hostname || m.id;
// Names for a list of machines. Machines that share a host name get their id after it, so they can be told apart.
export function machineNames(machines: readonly Machine[]): Map<string, string> {
  const count = new Map<string, number>();
  for (const m of machines) count.set(machineName(m), (count.get(machineName(m)) ?? 0) + 1);
  return new Map(machines.map((m) => [m.id, (count.get(machineName(m)) ?? 0) > 1 && m.id !== machineName(m) ? `${machineName(m)} (${m.id})` : machineName(m)]));
}
// The smaller of the runner's capacity and the user's slot limit.
export { effectiveSlots };

export const hasLabels = (m: Machine, labels: readonly string[]) => hasAllLabels(m, labels);
export const takesWork = (m: Machine) => isAvailable(m);
export const doesTicketRuns = (m: Machine) => m.capabilities.includes("ticket");
// A ticket named by a key (PROJ-123) needs a runner whose tracker reads keys.
const doesRunsOf = (m: Machine, req: PlacementRequest) => hasCapabilities(runOf(req), m);
const whatRuns = (req: PlacementRequest) =>
  req.plan === true ? "runs with a plan step (a newer runner)" : req.followUp === true ? "follow-up runs (a newer runner)" : req.kind === "prompt" ? "verify-only prompt runs (a newer runner)" : req.typed === true ? "typed tasks (a newer runner)" : req.ticketKey ? "ticket runs with a ticket key (a Jira worker, BRT_TRACKER=jira)" : "ticket runs";

export type ReposOf = (m: Machine) => readonly string[];
const ownRepos: ReposOf = (m) => m.repos;

// The server decides with the same rule (packages/protocol). A terminal session is started by a person, not by the
// scheduler: it never holds a slot or counts for a limit.
const holdsSlot = (r: Run) => r.kind !== "terminal" && stateHoldsSlot(r.state);

// Runs that hold a slot of the machine: every run assigned to it that is working. The server counts the
// same way; its `active_runs` can be older than the run frames, so a run this page knows to wait is dropped.
export function runsHolding(m: Machine, runs: Iterable<Run>): string[] {
  const ids = new Set(m.active_runs);
  for (const r of runs) {
    if (r.machine_id !== m.id) continue;
    if (holdsSlot(r)) ids.add(r.id);
    else ids.delete(r.id);
  }
  return [...ids];
}

// "Slots in use", the one meaning for the Fleet page and the status line: the slots of the machines that are online
// and enabled (a draining machine still runs its work) and the runs that hold one of them.
export interface FleetSlots {
  used: number;
  capacity: number;
  // The online, enabled machines whose slots count.
  counted: Machine[];
  draining: number;
}

export function fleetSlots(machines: readonly Machine[], runs: Iterable<Run>): FleetSlots {
  const all = [...runs];
  const counted = machines.filter((m) => m.online && m.enabled);
  return {
    used: counted.reduce((n, m) => n + runsHolding(m, all).length, 0),
    capacity: counted.reduce((n, m) => n + effectiveSlots(m), 0),
    counted,
    draining: counted.filter((m) => m.draining).length,
  };
}

export interface FleetView {
  repos?: ReposOf;
  runs?: Iterable<Run>;
  // Settings.repo_limits: at most this many runs of a repo hold a slot at the same time.
  repoLimits?: Readonly<Record<string, number>>;
  // Settings.projects: the slot limit of each project, and the project of each run (projectIdOf).
  projects?: readonly Project[] | undefined;
}

// Placed workspace runs that hold a slot and count for every repo with a limit because their repos are not known.
export function blindRuns(runs: Iterable<Run>, machines: readonly Machine[], repos: ReposOf = ownRepos): BlindRun[] {
  const byId = new Map(machines.map((m) => [m.id, m]));
  const out: BlindRun[] = [];
  for (const r of runs) {
    if (r.machine_id === null || !holdsSlot(r)) continue;
    const m = byId.get(r.machine_id);
    if (countsBlind(r, { repos: m === undefined ? null : repos(m) })) out.push({ run_id: r.id, machine_id: r.machine_id, online: m?.online ?? false });
  }
  return out;
}

// The same words as the server: the workspace runs that count for a repo limit only because their repos are not known.
function blindNote(blind: readonly BlindRun[]): string {
  if (blind.length === 0) return "";
  const named = blind.map((b) => `${b.run_id} on ${b.online ? "machine" : "offline machine"} ${b.machine_id}`).join(" and ");
  return blind.length === 1
    ? `; workspace run ${named} counts for it because its repos are not known`
    : `; workspace runs ${named} count for it because their repos are not known`;
}

// Runs that hold a slot and count for each repo limit, over all machines. A workspace run counts for every repo of
// its workspace, as on the server (see limitedRepos).
export function repoLoads(runs: Iterable<Run>, machines: readonly Machine[], limits: Readonly<Record<string, number>>, repos: ReposOf = ownRepos): Map<string, number> {
  const byId = new Map(machines.map((m) => [m.id, m]));
  const counts = new Map<string, number>();
  for (const r of runs) {
    if (r.machine_id === null || !holdsSlot(r)) continue;
    const m = byId.get(r.machine_id);
    for (const repo of limitedRepos(r, { repos: m === undefined ? null : repos(m) }, limits)) counts.set(repo, (counts.get(repo) ?? 0) + 1);
  }
  return counts;
}

const loadOf = (m: Machine, view: FleetView) => (view.runs ? runsHolding(m, view.runs).length : m.active_runs.length);
export const freeSlots = (m: Machine, view: FleetView = {}) => Math.max(0, effectiveSlots(m) - loadOf(m, view));

// Machines that could ever take a run of this repo and labels, if they were online and free.
export const candidatesFor = (machines: readonly Machine[], repo: string, labels: readonly string[], repos: ReposOf = ownRepos, kind?: Run["kind"]) =>
  machines.filter((m) => m.enabled && repos(m).includes(repo) && hasLabels(m, labels) && (kind !== "ticket" || doesTicketRuns(m)));

// Queued runs that only this machine can serve. The contract does not say which queued run is pinned to a
// machine (machine_id is null while a run waits), so a pinned run is counted only when it fits nowhere else.
export function queuedOnlyFor(machine: Machine, machines: readonly Machine[], runs: Iterable<Run>, repos: ReposOf = ownRepos): number {
  let n = 0;
  for (const run of runs) {
    if (run.state !== "queued") continue;
    const candidates = candidatesFor(machines, run.repo, run.labels, repos, run.kind).filter((m) => hasCapabilities(queuedOf(run), m) && agentProblem(run.agent ?? DEFAULT_AGENT, m) === null);
    if (candidates.length === 1 && candidates[0]?.id === machine.id) n += 1;
  }
  return n;
}

export interface PlacementRequest {
  repo: string;
  labels: readonly string[];
  machineId?: string | undefined;
  kind?: RunKind | undefined;
  // The ticket is named by a key, such as PROJ-123.
  ticketKey?: boolean | undefined;
  // A ticket run with a typed task.
  typed?: boolean | undefined;
  workspace?: string | undefined;
  // A workspace run that clones only these repos.
  pickedRepos?: readonly string[] | undefined;
  // A verify-only run: a prompt run then needs a runner that starts it read-only.
  verify?: boolean | undefined;
  // A follow-up run of a delivered run.
  followUp?: boolean | undefined;
  // A run where a person approves a plan first.
  plan?: boolean | undefined;
  // The coding agent of the run. Absent: Claude.
  agent?: AgentName | undefined;
  // Higher first. Absent counts as 0. The new run is behind the queued runs of the same priority.
  priority?: number | undefined;
  // The id of the project the run will have (projectIdOf of the run as the server stores it).
  project?: string | undefined;
}

export const queuedOf = (r: Run): PlacementRun => ({
  kind: r.kind,
  ticket_key: r.ticket?.key !== undefined,
  typed: r.task !== undefined,
  workspace: r.workspace,
  picked_repos: r.picked_repos,
  mode: r.mode,
  follow_up: r.follow_up_of !== undefined,
  plan: r.plan,
  agent: r.agent,
  repo: r.repo,
  labels: r.labels,
  pinned: r.pinned_machine_id ?? null,
});

const runOf = (req: PlacementRequest): PlacementRun => ({
  kind: req.kind,
  ticket_key: req.ticketKey,
  typed: req.typed,
  workspace: req.workspace,
  picked_repos: req.pickedRepos,
  mode: req.verify === true ? "verify" : undefined,
  follow_up: req.followUp,
  plan: req.plan,
  agent: req.agent,
  repo: req.repo,
  labels: req.labels,
  pinned: req.machineId ?? null,
  project: req.project,
});

// The machines that could take the run now or when a slot is free: online, taking work, with its target, labels and
// capabilities, as the placement plan checks them.
export function machinesFor(req: PlacementRequest, machines: readonly Machine[], repos: ReposOf = ownRepos): Machine[] {
  const run = runOf(req);
  return machines.filter((m) => isAvailable(m) && fitsRun(run, { ...m, repos: neverConnected(m) ? null : repos(m) }));
}

export type Placement =
  | { kind: "start"; machine: Machine }
  // fits: some machine has the repo and labels, so the run starts by itself once one is free.
  // then: when it starts, when the usual words for `fits` do not say it.
  | { kind: "wait"; reason: string; fits: boolean; then?: string }
  // The server refuses the request.
  | { kind: "refused"; reason: string };

const list = (items: readonly string[]) => items.join(", ");
const slots = (n: number) => `${n} slot${n === 1 ? "" : "s"}`;

// More runs than slots happens after a limit was lowered.
const busyText = (used: number, capacity: number): string =>
  used > capacity ? `all ${slots(capacity)} are full, ${used - capacity} run${used - capacity === 1 ? "" : "s"} over the limit` : `${used} of ${slots(capacity)} used`;

const fullText = (m: Machine, name: string) =>
  effectiveSlots(m) < m.capacity
    ? `${name} is at its limit of ${slots(effectiveSlots(m))} (set by a person; the runner offers ${m.capacity})`
    : `all ${slots(m.capacity)} of ${name} are in use`;

// What the scheduler would most likely do with this run now. It mirrors the rule in the API contract; the
// server decides, and other runs can take the slot first. Known difference: a queued run stored before
// pinned_machine_id existed looks unpinned here.
export function predictPlacement(req: PlacementRequest, machines: readonly Machine[], view: FleetView = {}): Placement {
  const repos = view.repos ?? ownRepos;
  const agent = req.agent ?? DEFAULT_AGENT;
  const pinned = req.machineId ? machines.find((x) => x.id === req.machineId) : undefined;
  if (req.machineId) {
    if (!pinned) return { kind: "refused", reason: "this machine is not enrolled" };
    if (!pinned.enabled) return { kind: "refused", reason: `${machineName(pinned)} is disabled` };
  }
  const known: PlacementMachine[] = machines.map((m) => ({ ...m, repos: neverConnected(m) ? null : repos(m) }));
  const load = new Map(machines.map((m) => [m.id, loadOf(m, view)]));
  const repoCounts = repoLoads(view.runs ?? [], machines, view.repoLimits ?? {}, repos);
  const ahead: QueuedPlacement[] = [];
  for (const r of view.runs ?? []) {
    if (r.machine_id === null && r.state === "queued") ahead.push({ ...queuedOf(r), id: r.id, priority: r.priority, created_at: r.created_at, project: projectIdOf(r, view.projects) });
  }
  const NEW = "\u0000new";
  const newRun = { ...runOf(req), id: NEW, priority: req.priority, created_at: "\uffff" };
  const repoState = { limits: view.repoLimits ?? {}, load: repoCounts };
  const projectState = { limits: projectSlotLimits(view.projects), load: projectLoads(view.runs ?? [], view.projects) };
  const plan = planPlacements([...ahead, newRun], known, load, repoState, projectState);
  const placed = plan.assignments.find((a) => a.runId === NEW);
  const chosen = placed && machines.find((x) => x.id === placed.machineId);
  if (chosen) return { kind: "start", machine: chosen };
  const waiting = plan.waiting.get(NEW);
  if (ahead.length > 0 && planPlacements([newRun], known, load, repoState, projectState).assignments.length > 0) {
    return { kind: "wait", fits: true, reason: `${ahead.length === 1 ? "a queued run" : "queued runs"} ahead of this one will take the free slot` };
  }
  if (waiting?.kind === "project_limit") {
    const name = view.projects?.find((p) => p.id === waiting.project)?.name ?? waiting.project;
    return { kind: "wait", fits: true, reason: projectLimitReason(name, waiting.limit), then: LIMIT_WAIT_THEN.project };
  }
  if (waiting?.kind === "repo_limit") {
    const where = req.workspace === undefined ? `the repo ${waiting.repo}` : `the repo ${waiting.repo} of the workspace ${req.workspace}`;
    const blind = blindNote(blindRuns(view.runs ?? [], machines, repos));
    return { kind: "wait", fits: true, reason: `${where} is at its limit of ${waiting.limit} run${waiting.limit === 1 ? "" : "s"}${blind}`, then: LIMIT_WAIT_THEN.repo };
  }
  if (req.workspace !== undefined) {
    const fitting = known.filter((m) => m.enabled && fitsRun(runOf(req), m));
    const jira = fitting.length > 0 ? undefined : machines.find((m) => m.enabled && m.workspace === req.workspace && needsKey(runOf(req), m));
    if (jira !== undefined) return { kind: "wait", fits: false, reason: `no machine with the workspace ${req.workspace} reads issue numbers; ${machineName(jira)} is ${NEEDS_KEY}` };
    if (fitting.length === 0) return { kind: "wait", fits: false, reason: `no enabled machine that can do workspace runs has the workspace ${req.workspace}${req.ticketKey ? "" : ` and the repo ${req.repo}`}${req.pickedRepos ? ` and the picked repos ${list(req.pickedRepos)}` : ""}${req.labels.length ? ` and the labels ${list(req.labels)}` : ""}` };
    const ids = new Set(fitting.map((m) => m.id));
    const working = machines.filter((m) => ids.has(m.id) && takesWork(m));
    if (working.length === 0) return { kind: "wait", fits: true, reason: `every machine with the workspace ${req.workspace} is offline or draining` };
    const used = working.reduce((n, m) => n + loadOf(m, view), 0);
    const capacity = working.reduce((n, m) => n + effectiveSlots(m), 0);
    if (used >= capacity) return { kind: "wait", fits: true, reason: `all machines with the workspace ${req.workspace} are busy (${busyText(used, capacity)})` };
    return { kind: "wait", fits: true, reason: `no machine with the workspace ${req.workspace} can take the run now` };
  }
  if (req.machineId) {
    const m = pinned as Machine;
    const name = machineName(m);
    if (neverConnected(m)) return { kind: "wait", fits: true, reason: `${name} has never connected; the run starts when it connects and has the repo` };
    if (!repos(m).includes(req.repo)) return { kind: "wait", fits: false, reason: `${name} does not have the repo ${req.repo}` };
    if (req.kind === "ticket" && !doesTicketRuns(m)) return { kind: "wait", fits: false, reason: `${name} cannot do ticket runs; it runs prompt runs only` };
    if (needsKey(runOf(req), m)) return { kind: "wait", fits: false, reason: `${name} is ${NEEDS_KEY}` };
    if (!doesRunsOf(m, req)) return { kind: "wait", fits: false, reason: `${name} cannot do ${whatRuns(req)}` };
    const missing = req.labels.filter((l) => !m.labels.includes(l));
    if (missing.length > 0) return { kind: "wait", fits: false, reason: `${name} does not have the label${missing.length === 1 ? "" : "s"} ${list(missing)}` };
    const problem = agentProblem(agent, m);
    if (problem !== null) return { kind: "wait", fits: false, reason: `${name} cannot use ${AGENT_TITLES[agent]}: ${problem}`, then: `The run stays in the queue until ${name} has ${AGENT_TITLES[agent]} ready. ` };
    if (!m.online) return { kind: "wait", fits: true, reason: `${name} is offline; the run starts when it connects` };
    if (m.draining) return { kind: "wait", fits: true, reason: `${name} is draining; the run starts when it is resumed` };
    return { kind: "wait", fits: true, reason: fullText(m, name) };
  }

  const anyWithRepo = machines.filter((m) => m.enabled && repos(m).includes(req.repo));
  if (anyWithRepo.length === 0) return { kind: "wait", fits: false, reason: `no enabled machine has the repo ${req.repo}` };
  const withRepo = anyWithRepo.filter((m) => doesRunsOf(m, req));
  const jira = withRepo.length > 0 ? undefined : anyWithRepo.find((m) => needsKey(runOf(req), m));
  if (jira !== undefined) return { kind: "wait", fits: false, reason: `no machine with the repo ${req.repo} reads issue numbers; ${machineName(jira)} is ${NEEDS_KEY}` };
  if (withRepo.length === 0) return { kind: "wait", fits: false, reason: `no machine that can do ${whatRuns(req)} has the repo ${req.repo}` };
  const labelled = withRepo.filter((m) => hasLabels(m, req.labels));
  if (labelled.length === 0) return { kind: "wait", fits: false, reason: `no machine with the repo has the labels ${list(req.labels)}` };
  const candidates = labelled.filter((m) => agentProblem(agent, m) === null);
  if (candidates.length === 0) return { kind: "wait", fits: false, reason: `no machine with the repo ${req.repo} can use ${AGENT_TITLES[agent]}`, then: `The run stays in the queue until a machine with the repo has ${AGENT_TITLES[agent]} ready. ` };
  const working = candidates.filter(takesWork);
  if (working.length === 0) {
    const offline = candidates.filter((m) => !m.online).length;
    const what = offline === candidates.length ? "offline" : offline === 0 ? "draining" : "offline or draining";
    const subject = candidates.length === 1 ? `the only machine with the repo${req.labels.length ? " and labels" : ""} is` : `every machine with the repo${req.labels.length ? " and labels" : ""} is`;
    return { kind: "wait", fits: true, reason: `${subject} ${what}` };
  }
  const free = working.filter((m) => freeSlots(m, view) > 0);
  if (free.length === 0) {
    const used = working.reduce((n, m) => n + loadOf(m, view), 0);
    const capacity = working.reduce((n, m) => n + effectiveSlots(m), 0);
    const only = working.length === 1 ? working[0] : undefined;
    if (only && effectiveSlots(only) < only.capacity) return { kind: "wait", fits: true, reason: fullText(only, machineName(only)) };
    return { kind: "wait", fits: true, reason: `all machines with the repo are busy (${busyText(used, capacity)})` };
  }
  return { kind: "wait", fits: true, reason: "no machine is free" };
}

// A machine's repos, or the ones it reported earlier in this page session when it now reports none.
export const reposWithMemory =
  (known: Readonly<Record<string, readonly string[]>>): ReposOf =>
  (m) =>
    m.repos.length > 0 ? m.repos : (known[m.id] ?? []);

export const sortMachines = (machines: Iterable<Machine>): Machine[] =>
  [...machines].sort((a, b) => Number(b.online) - Number(a.online) || machineName(a).localeCompare(machineName(b)) || a.id.localeCompare(b.id));
