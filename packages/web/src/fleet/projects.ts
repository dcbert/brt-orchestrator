import { OTHER_PROJECT, projectIdOf, projectLoads, type Machine, type Project, type Run } from "@brt/protocol";
import { limitState } from "../projects/model.ts";
import { fleetSlots, runsHolding } from "./queue.ts";

// A run a machine reports that this page has not received yet: its project is not known. Not a valid project id.
export const NOT_KNOWN = "(not known)";

export interface ProjectShare {
  // A project id, OTHER_PROJECT or NOT_KNOWN.
  id: string;
  // null for "Other" and for a run that is not known.
  project: Project | null;
  count: number;
}

// The slots held by these runs, per project of now: most slots first; on a tie Settings order, then "Other", then the
// runs that are not known. Ids are not merged: a run that two machines still list counts twice, as in fleetSlots.
export function sharesOf(ids: Iterable<string>, runs: Iterable<Run>, projects: readonly Project[]): ProjectShare[] {
  const byId = new Map<string, Run>();
  for (const r of runs) byId.set(r.id, r);
  const counts = new Map<string, number>();
  for (const id of ids) {
    const run = byId.get(id);
    const key = run === undefined ? NOT_KNOWN : projectIdOf(run, projects);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const rank = (id: string) => (id === NOT_KNOWN ? projects.length + 1 : id === OTHER_PROJECT ? projects.length : projects.findIndex((p) => p.id === id));
  return [...counts]
    .map(([id, count]) => ({ id, count, project: projects.find((p) => p.id === id) ?? null }))
    .sort((a, b) => b.count - a.count || rank(a.id) - rank(b.id));
}

// "Slots in use" of the Fleet page and the status line, per project. Empty without projects.
export function slotsByProject(machines: readonly Machine[], runs: readonly Run[], projects: readonly Project[]): ProjectShare[] {
  if (projects.length === 0) return [];
  const { counted } = fleetSlots(machines, runs);
  return sharesOf(
    counted.flatMap((m) => runsHolding(m, runs)),
    runs,
    projects,
  );
}

// The runs that hold a slot of one machine, per project. Empty without projects.
export function machineProjects(machine: Machine, runs: readonly Run[], projects: readonly Project[]): ProjectShare[] {
  if (projects.length === 0) return [];
  return sharesOf(runsHolding(machine, runs), runs, projects);
}

// "Slots by project" shows more than one share that is a project or "Other"; a run not known yet is too short-lived to
// show the line by itself.
export const showsSlotsByProject = (shares: readonly ProjectShare[]): boolean => shares.filter((s) => s.id !== NOT_KNOWN).length > 1;

export interface ProjectAtLimit {
  project: Project;
  limit: number;
  working: number;
  // Of `working`: runs on machines whose slots "Slots in use" does not count (offline, disabled, or not known).
  elsewhere: number;
  state: "at" | "over";
}

// Projects that reached their slot limit, counted as the scheduler counts them (projectLoads, every machine), in
// Settings order.
export function projectsAtLimit(runs: readonly Run[], projects: readonly Project[], machines: readonly Machine[]): ProjectAtLimit[] {
  const load = projectLoads(runs, projects);
  const counted = new Set(fleetSlots(machines, runs).counted.map((m) => m.id));
  const away = projectLoads(
    runs.filter((r) => r.machine_id !== null && !counted.has(r.machine_id)),
    projects,
  );
  const out: ProjectAtLimit[] = [];
  for (const project of projects) {
    if (project.slot_limit === undefined) continue;
    const working = load.get(project.id) ?? 0;
    const state = limitState(working, project.slot_limit);
    if (state !== "under") out.push({ project, limit: project.slot_limit, working, elsewhere: away.get(project.id) ?? 0, state });
  }
  return out;
}

// The words after the project name in the limit line of the Fleet page.
export function limitText(item: Pick<ProjectAtLimit, "limit" | "working" | "elsewhere" | "state">): string {
  const main = item.state === "at" ? `at its limit of ${item.limit} run${item.limit === 1 ? "" : "s"}` : `over its limit: ${item.working} working, limit ${item.limit}`;
  if (item.elsewhere === 0) return main;
  return `${main} (${item.elsewhere} on ${item.elsewhere === 1 ? "a machine that is" : "machines that are"} offline or disabled)`;
}
