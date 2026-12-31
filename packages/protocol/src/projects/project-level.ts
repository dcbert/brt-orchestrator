import type { AutoDeliveryProject, DecisionProjectLevel, DecisionReason } from "../delivery/auto-delivery.ts";
import { OTHER_PROJECT, projectOf, type Project } from "./projects.ts";

// The project level of automatic delivery. It can only make a result stricter: it adds reasons and takes none away.

export type DecisionProject = Pick<Project, "id" | "name" | "repos" | "workspaces">;

export type ProjectLevelInput = {
  run: { repo: string; workspace?: string | undefined; project?: string | undefined };
  // The aliases of the repos the delivery would change.
  repos: readonly string[];
  // The projects of now. null: they cannot be read for sure.
  projects: readonly DecisionProject[] | null;
  // AutoDeliverySettings.projects, by project id.
  entries: Readonly<Record<string, AutoDeliveryProject>>;
};

type Member = { level: "repo" | "workspace"; name: string };

const holds = (project: DecisionProject, m: Member): boolean => (m.level === "repo" ? project.repos : project.workspaces).includes(m.name);

export function projectLevels({ run, repos, projects, entries }: ProjectLevelInput): { reasons: DecisionReason[]; levels: DecisionProjectLevel[] } {
  // A caller without types that leaves the projects out must not read as "in no project".
  if (!Array.isArray(projects)) return { reasons: [{ code: "projects_unreadable" }], levels: [] };
  const list: readonly DecisionProject[] = projects;
  const stored = run.project === undefined ? undefined : list.find((p) => p.id === run.project);
  if (run.project !== undefined && stored === undefined) return { reasons: [{ code: "project_missing", project: String(run.project) }], levels: [] };

  const touched: Member[] = repos.map((name) => ({ level: "repo", name }));
  if (run.workspace !== undefined) touched.push({ level: "workspace", name: run.workspace });
  const holding = list.filter((p) => touched.some((m) => holds(p, m)));

  let own = stored;
  if (run.workspace !== undefined) {
    const derived = projectOf(run, list);
    own = derived === OTHER_PROJECT ? undefined : derived;
    const outside = repos.filter((repo) => (own === undefined ? list.some((p) => p.repos.includes(repo)) : !own.repos.includes(repo)));
    if (outside.length > 0) {
      return { reasons: outside.map((repo) => ({ code: "repos_outside_project", repo, ...(own === undefined ? {} : { project: own.id, project_name: own.name }) })), levels: [] };
    }
  }
  const applying = stored !== undefined ? [stored] : own === undefined ? holding : [own, ...holding.filter((p) => p !== own)];

  const reasons: DecisionReason[] = [];
  const levels = applying.map((project): DecisionProjectLevel => {
    // The project of the run must hold everything the delivery touches; another one answers for its own members.
    const members = project === own ? touched : touched.filter((m) => holds(project, m));
    const entry = Object.hasOwn(entries, project.id) ? entries[project.id] : undefined;
    const binding = entry?.binding;
    const bound = members.filter((m) => holds(project, m) && binding !== undefined && (m.level === "repo" ? binding.repos : binding.workspaces).includes(m.name));
    const at = { project: project.id, project_name: project.name };
    if (entry === undefined) reasons.push({ code: "project_level_not_set", ...at });
    else if (!entry.enabled) reasons.push({ code: "project_level_off", ...at });
    else if (binding === undefined) reasons.push({ code: "project_level_not_bound", ...at });
    else for (const m of members) if (!bound.includes(m)) reasons.push({ code: "not_bound_member", ...at, level: m.level, name: m.name });
    const row: DecisionProjectLevel = {
      id: project.id,
      name: project.name,
      stored: entry !== undefined,
      enabled: entry?.enabled === true,
      bound: binding !== undefined && bound.length === members.length,
      allowed: false,
      members: { repos: bound.filter((m) => m.level === "repo").map((m) => m.name), workspaces: bound.filter((m) => m.level === "workspace").map((m) => m.name) },
    };
    row.allowed = row.enabled && row.bound;
    if (entry !== undefined) Object.assign(row, { changed_at: entry.changed_at, changed_by: entry.changed_by });
    return row;
  });
  return { reasons, levels };
}

// A member that leaves a project, or a project that is deleted, while the member's own level is on.
export type LooseningRemoval = { project: Pick<Project, "id" | "name">; deleted: boolean; member: Member };

const REMOVALS_SHOWN = 5;

// The answer of a save that would remove the control of a project without a confirmation.
export function looseningText(removals: readonly LooseningRemoval[]): string {
  const sentences = removals.slice(0, REMOVALS_SHOWN).map(({ project, deleted, member }) => {
    const what = member.level === "repo" ? member.name : `the workspace ${member.name}`;
    const change = deleted ? `Deleting the project ${project.name}` : `Removing ${what} from the project ${project.name}`;
    return `${change} can make delivery less strict, because automatic delivery is on for ${what}.`;
  });
  const more = removals.length - sentences.length;
  const how = removals.every((r) => r.deleted) ? "Delete it" : removals.length === 1 ? "Remove it" : "Do each of them";
  return `${sentences.join(" ")}${more > 0 ? ` And ${more} more.` : ""} ${how} in Settings, Projects, with a confirmation.`;
}
