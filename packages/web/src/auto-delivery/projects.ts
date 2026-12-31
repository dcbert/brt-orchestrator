import { projectLevels, type AutoDeliverySettings, type LooseningRemoval, type Project } from "@brt/protocol";
import { entryOf, names, type Target } from "./model.ts";

// The project level of automatic delivery, for the pages. The server decides; here it is only shown.

const membersOf = (p: Pick<Project, "repos" | "workspaces">): Target[] => [...p.repos.map((name) => ({ scope: "repo" as const, name })), ...p.workspaces.map((name) => ({ scope: "workspace" as const, name }))];
const holds = (p: Pick<Project, "repos" | "workspaces">, t: Target): boolean => (t.scope === "repo" ? p.repos : p.workspaces).includes(t.name);

export const projectEntryOf = (settings: AutoDeliverySettings | undefined, id: string) => (settings?.projects !== undefined && Object.hasOwn(settings.projects, id) ? settings.projects[id] : undefined);

export const memberText = (t: Target): string => (t.scope === "repo" ? t.name : `the workspace ${t.name}`);
export const membersText = (list: readonly Target[]): string => names(list.map(memberText));

// Whether the project lets a delivery of this member through by itself: on, and the member confirmed by a person.
export function projectAllows(settings: AutoDeliverySettings | undefined, id: string, t: Target): boolean {
  const entry = projectEntryOf(settings, id);
  return entry?.enabled === true && entry.binding !== undefined && holds(entry.binding, t);
}

// Members that joined after a person switched the project on.
export function unboundMembers(settings: AutoDeliverySettings | undefined, project: Project): Target[] {
  return projectEntryOf(settings, project.id)?.enabled === true ? membersOf(project).filter((t) => !projectAllows(settings, project.id, t)) : [];
}

// Members whose own switch is on while the project does not let them through.
export function heldMembers(settings: AutoDeliverySettings | undefined, project: Project): Target[] {
  return membersOf(project).filter((t) => entryOf(settings, t)?.enabled === true && !projectAllows(settings, project.id, t));
}

// The projects that hold the target and do not let it through.
export const holdingBack = (settings: AutoDeliverySettings | undefined, projects: readonly Project[], t: Target): Project[] => projects.filter((p) => holds(p, t) && !projectAllows(settings, p.id, t));

// The other projects that let some of these members through: a run started for one of them follows it, not this project.
export function elsewhereText(settings: AutoDeliverySettings | undefined, projects: readonly Project[], id: string, held: readonly Target[]): string {
  return projects
    .filter((p) => p.id !== id)
    .map((p) => ({ name: p.name, through: held.filter((t) => holds(p, t) && projectAllows(settings, p.id, t)) }))
    .filter(({ through }) => through.length > 0)
    .map(({ name, through }) => ` Runs of ${membersText(through)} started for the project ${name} follow that project, which is on.`)
    .join("");
}

export function heldText(settings: AutoDeliverySettings | undefined, project: Project, held: readonly Target[], projects: readonly Project[]): string {
  const name = project.name === "" ? "this project" : `the project ${project.name}`;
  const until = projectEntryOf(settings, project.id)?.enabled === true ? "someone confirms the members of the project again" : "the project's own switch is on too";
  return `Automatic delivery is on for ${membersText(held)}. Runs started for ${name}, or for no project, wait for a person until ${until}.${elsewhereText(settings, projects, project.id, held)}`;
}

// What a save would take out of a stored project while the member's own switch is on: the server refuses it (409,
// project_guard) and wants the confirmation of a person.
export function looseningRemovals(settings: AutoDeliverySettings | undefined, stored: readonly Project[], next: readonly Project[]): LooseningRemoval[] {
  return stored.flatMap((p) => {
    const after = next.find((x) => x.id === p.id);
    return membersOf(p)
      .filter((t) => entryOf(settings, t)?.enabled === true && (after === undefined || !holds(after, t)))
      .map((t) => ({ project: { id: p.id, name: p.name }, deleted: after === undefined, member: { level: t.scope, name: t.name } }));
  });
}

// The change a person confirms with one dialog: one member, or a whole project.
export type GuardedChange = { project: { id: string; name: string }; member: Target | null; on: Target[] };

export function guardedChanges(removals: readonly LooseningRemoval[]): GuardedChange[] {
  const out: GuardedChange[] = [];
  for (const { project, deleted, member } of removals) {
    const target: Target = { scope: member.level, name: member.name };
    const known = deleted ? out.find((c) => c.member === null && c.project.id === project.id) : undefined;
    if (known !== undefined) known.on.push(target);
    else out.push({ project, member: deleted ? null : target, on: [target] });
  }
  return out;
}

// The project list after a confirmed change.
export const withoutGuarded = (projects: readonly Project[], { project, member }: GuardedChange): Project[] =>
  member === null
    ? projects.filter((p) => p.id !== project.id)
    : projects.map((p) => (p.id !== project.id ? p : member.scope === "repo" ? { ...p, repos: p.repos.filter((r) => r !== member.name) } : { ...p, workspaces: p.workspaces.filter((w) => w !== member.name) }));

// Why the projects make a person approve a new run, or null. project: the one the run is started for, when it is chosen.
export function projectsHoldRun(settings: AutoDeliverySettings | undefined, projects: readonly Project[], levels: readonly Target[], project: string | undefined): string | null {
  const repos = levels.filter((t) => t.scope === "repo").map((t) => t.name);
  const workspace = levels.find((t) => t.scope === "workspace")?.name;
  const { reasons, levels: asked } = projectLevels({ run: { repo: repos[0] ?? "", workspace, project }, repos, projects, entries: settings?.projects ?? {} });
  if (reasons.length === 0) return null;
  const outside = reasons.flatMap((r) => (r.code === "repos_outside_project" && r.repo !== undefined ? [r.repo] : []));
  if (outside.length > 0) return `${outside.length === 1 ? "repo" : "repos"} ${names(outside)} ${outside.length === 1 ? "is" : "are"} outside the project of the workspace`;
  const stop = asked.filter((l) => !l.allowed).map((l) => l.name);
  return stop.length === 0 ? "the project of the run cannot be read" : `${stop.length === 1 ? "project" : "projects"} ${names(stop)} ${stop.length === 1 ? "requires" : "require"} a person`;
}
