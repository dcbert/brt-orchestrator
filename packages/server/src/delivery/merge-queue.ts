import type { EventEnvelope, Run } from "@brt/protocol";
import { MERGE_WAIT_MS, mergeTargets, type AutomaticInputs } from "./automatic.ts";
import { repoReverts, revertFacts, revertView } from "./revert.ts";
import { turnUsedMs, type Facts } from "../runs/facts.ts";

// One merge at a time for each forge project: a forge can refuse two merges of one repo at the same moment. Nothing is
// stored for the queue itself; the turns are read from the facts of the runs, so a restart finds the same order.

// How long a run keeps its turn during its recheck while its machine is not heard.
export const HOLD_OFFLINE_MS = 5 * 60_000;
// How long a command of a run that stopped waiting for it can still be at work on the forge.
export const STOPPED_OPEN_MS = 2 * 60_000;

export type MergeTurn = {
  run_id: string;
  revert: boolean;
  // A merge command is sent and has no answer.
  open: boolean;
  // The run had its turn and the base had moved: it keeps the turn while the new base is taken in and checked.
  holds: boolean;
  // A merge command was sent: the run waits for the checks of the forge between its commands.
  started: boolean;
  since: string;
  // Can be given the turn: the machine is connected, or `holds` and it is gone for a short time only.
  online: boolean;
  // The project paths of the merge command, as the forge names them; not the aliases of the repos.
  projects: readonly string[];
};

// The run whose merge of one of these projects comes first, or undefined: the turn of this one.
export type Ahead = (projects: readonly string[]) => string | undefined;

// A revert takes back what is wrong on the default branch, so it goes before a delivery. Then the run that keeps its
// turn, then the one that already waits for the forge, then the oldest.
const before = (a: MergeTurn, b: MergeTurn): number =>
  Number(b.revert) - Number(a.revert) || Number(b.holds) - Number(a.holds) || Number(b.started) - Number(a.started) || a.since.localeCompare(b.since) || a.run_id.localeCompare(b.run_id);

export function aheadOf(mine: MergeTurn, others: readonly MergeTurn[]): string | undefined {
  const own = new Set(mine.projects.map((project) => project.toLowerCase()));
  const same = others.filter((other) => other.run_id !== mine.run_id && other.projects.some((project) => own.has(project.toLowerCase())));
  // A sent command can be at work on the forge, also when its machine is offline. It ends with its answer or with the
  // time limit of its run, never later.
  const sent = same.find((other) => other.open);
  if (sent !== undefined) return sent.run_id;
  // A run that waits for another project is not passed over: newer runs could then keep a workspace run waiting for ever.
  return same.filter((other) => other.online && before(other, mine) < 0).sort(before)[0]?.run_id;
}

export type QueuePort = {
  now_ms: number;
  facts(run: Run): Facts;
  events(runId: string): EventEnvelope[];
  automatic(run: Run): AutomaticInputs | undefined;
  online(machineId: string): boolean;
  // The last time the server heard the machine, or its own start.
  heard_ms(machineId: string): number;
};

const within = (port: QueuePort, from: string | undefined, ms: number): boolean => from !== undefined && port.now_ms - Date.parse(from) < ms;

const connected = (run: Run, port: QueuePort): boolean => run.machine_id !== null && port.online(run.machine_id);

const holderOnline = (run: Run, port: QueuePort): boolean => connected(run, port) || (run.machine_id !== null && port.now_ms - port.heard_ms(run.machine_id) < HOLD_OFFLINE_MS);

/**
 * What a delivery has of its turn. holds: it had one, the base moved, no person stopped it, and the time of the turn is
 * not over. After that time it holds nobody up: it also loses the place of a run that waits for the forge.
 */
export function turnStanding(facts: Facts, nowMs: number): { holds: boolean; started: boolean } {
  const moved = facts.base_merge !== undefined && facts.turn_since !== undefined;
  const over = moved && turnUsedMs(facts, nowMs) >= MERGE_WAIT_MS;
  return { holds: moved && !over && !facts.stop_requested, started: (facts.merge?.requests ?? 0) > 0 && !over };
}

function deliveryTurn(run: Run, port: QueuePort): MergeTurn | undefined {
  const facts = port.facts(run);
  const merge = facts.merge;
  if (merge === undefined) return undefined;
  const open = merge.request !== undefined && merge.answer === undefined;
  let projects = open ? merge.request?.repos : undefined;
  if (projects === undefined) {
    const inputs = port.automatic(run);
    const built = inputs === undefined ? undefined : mergeTargets(run, facts, inputs);
    if (built === undefined || "problem" in built) return undefined;
    projects = built.targets;
  }
  const standing = turnStanding(facts, port.now_ms);
  const online = standing.holds ? holderOnline(run, port) : connected(run, port);
  return { run_id: run.id, revert: false, open, ...standing, since: merge.since, online, projects: projects.map((target) => target.repo) };
}

// A run between its merge command and the next one: it takes the new base in, checks it and delivers again.
function recheckTurn(run: Run, port: QueuePort): MergeTurn | undefined {
  if (run.base_merge?.now === undefined && !(run.state === "delivering" && run.automatic_delivery === true)) return undefined;
  const facts = port.facts(run);
  const project = facts.base_merge?.request.repo;
  // A run in its recheck waits for nobody, so the time of its turn runs.
  if (project === undefined || !turnStanding({ ...facts, turn_paused_at: undefined }, port.now_ms).holds) return undefined;
  return { run_id: run.id, revert: false, open: false, holds: true, started: true, since: facts.turn_since as string, online: holderOnline(run, port), projects: [project] };
}

// A person or a stop ended the wait of the run, and its last command has no answer yet.
function stoppedTurn(run: Run, port: QueuePort): MergeTurn | undefined {
  if (run.merge?.state !== "unknown" && run.earlier_merge?.state !== "unknown") return undefined;
  const facts = port.facts(run);
  const merge = facts.merge ?? facts.earlier_merges.at(-1);
  if (merge?.request === undefined || merge.answer !== undefined || !within(port, merge.ended_at, STOPPED_OPEN_MS)) return undefined;
  return { run_id: run.id, revert: false, open: true, holds: false, started: true, since: merge.since, online: connected(run, port), projects: merge.request.repos.map((target) => target.repo) };
}

// A revert counts from the moment a person asked for it, unless a person is to merge it.
function revertTurns(run: Run, port: QueuePort): MergeTurn[] {
  const repos = repoReverts(run).filter((repo) => {
    const view = revertView(run, repo);
    return !("problem" in view) && (view.revert?.state === "making" || view.revert?.state === "waiting" || view.revert?.state === "unknown");
  });
  if (repos.length === 0) return [];
  const events = port.events(run.id);
  const online = connected(run, port);
  return repos.flatMap((repo): MergeTurn[] => {
    const revert = revertFacts(events, repo);
    // After lost events the server only asks, which merges nothing.
    if (revert === undefined || revert.lost || revert.request.held !== undefined) return [];
    const open = revert.merge !== undefined && revert.merge.answer === undefined;
    // The runner answered and could not say what became of it: the server does nothing more for it.
    const view = revertView(run, repo);
    if (!open && revert.held === undefined && !("problem" in view) && view.revert?.state === "unknown") return [];
    // Stopped: as a stopped delivery, only its unanswered command counts, and not for long.
    if (revert.held !== undefined && !(open && within(port, revert.held_at, STOPPED_OPEN_MS))) return [];
    return [{ run_id: run.id, revert: true, open, holds: false, started: revert.merge !== undefined, since: revert.requested_at, online, projects: [revert.request.project.path] }];
  });
}

/**
 * Whether what `ahead` merged since `since`, a delivery or a revert, went into one of these forge projects, and into the
 * base branch of its run.
 */
export function mergedInto(projects: readonly string[], ahead: Run, since: string, port: Pick<QueuePort, "facts" | "events">): boolean {
  const own = new Set(projects.map((project) => project.toLowerCase()));
  const after = (at: string | undefined): boolean => at !== undefined && at >= since;
  const shares = (paths: readonly string[]): boolean => paths.some((path) => own.has(path.toLowerCase()));
  if (ahead.merge?.state === "merged" && ahead.merge.other_base === undefined && after(ahead.merge.at)) {
    if (shares(port.facts(ahead).merge?.request?.repos.map((target) => target.repo) ?? [])) return true;
  }
  return repoReverts(ahead).some((repo) => {
    const view = revertView(ahead, repo);
    if ("problem" in view || view.revert?.state !== "merged" || !after(view.revert.merged_at)) return false;
    const project = revertFacts(port.events(ahead.id), repo)?.request.project.path;
    return project !== undefined && shares([project]);
  });
}

// The turns of every run that merges, waits to merge or still counts for another reason.
export function mergeTurns(runs: readonly Run[], port: QueuePort): MergeTurn[] {
  return runs.flatMap((run): MergeTurn[] => {
    const delivery = run.state === "merging" ? deliveryTurn(run, port) : (recheckTurn(run, port) ?? stoppedTurn(run, port));
    return [...(delivery === undefined ? [] : [delivery]), ...revertTurns(run, port)];
  });
}
