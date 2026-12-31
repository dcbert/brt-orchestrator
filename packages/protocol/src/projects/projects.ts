import { z } from "zod";
import { WORKSPACE_NAME_PATTERN } from "../models.ts";

// A project: a named set of repo aliases and workspace names, set by a person in Settings. A view, never a permission.
// Not to be mixed up with a forge project (ForgeProject), the owner/repo on GitHub or GitLab.

export const PROJECT_COLOURS = ["blue", "teal", "green", "yellow", "orange", "rose", "pink", "violet"] as const;
export const ProjectColour = z.enum(PROJECT_COLOURS);
export type ProjectColour = z.infer<typeof ProjectColour>;

// slotLimit: the bounds of a repo limit (SETTINGS_LIMITS.repoLimit).
export const PROJECT_LIMITS = { projects: 50, id: 40, name: 60, repos: 500, member: 200, workspaces: 50, slotLimit: 1000 } as const;
export const PROJECT_ID_PATTERN = /^[a-z0-9-]{1,40}$/;

// The pseudo projects of the views. "other" is also what projectOf returns for a run in no project.
export const OTHER_PROJECT = "other";
export const RESERVED_PROJECT_IDS: readonly string[] = ["all", OTHER_PROJECT];
export const RESERVED_PROJECT_NAMES: readonly string[] = ["Other", "All projects"];

// As stored. The limits are checked on a save of a new or changed value only (projectsUpdateError), so a stored value
// from before a limit, or a colour of a newer server, still loads.
export const Project = z.object({
  // Made once from the name, never changed: it is in URLs and in Run.project.
  id: z.string().min(1),
  name: z.string(),
  colour: z.string(),
  // List order is the order in the UI. A repo or workspace may be in several projects.
  repos: z.array(z.string()).default([]),
  workspaces: z.array(z.string()).default([]),
  // At most this many runs of the project hold a slot at the same time, over all machines. Absent: no limit.
  slot_limit: z.number().int().positive().optional(),
  // The id of the preset that the New run form offers first for a ticket run of this project. The server never applies
  // it. Absent, or an id that names no preset now: "Full" (defaultPresetOf in presets.ts).
  default_preset: z.string().optional(),
});
export type Project = z.infer<typeof Project>;

// In a save, a name is stored as typed, without the spaces around it and in the composed form (NFC).
// slot_limit and default_preset: absent keeps the stored value (a page or script that does not know it), null removes it.
export const ProjectUpdate = Project.extend({
  name: z.string().trim().normalize("NFC"),
  slot_limit: z.number().nullable().optional(),
  default_preset: z.string().regex(PROJECT_ID_PATTERN, "a preset id is 1 to 40 of a-z, 0-9 and -").nullable().optional(),
});
export type ProjectUpdate = z.infer<typeof ProjectUpdate>;

// The projects a save stores: the list of the update, each slot_limit and default_preset as the update says or as stored.
export function applyProjectsUpdate(stored: readonly Project[] | undefined, update: readonly ProjectUpdate[]): Project[] {
  const before = new Map((stored ?? []).map((p) => [p.id, p]));
  return update.map(({ slot_limit, default_preset, ...p }) => {
    const limit = slot_limit === undefined ? before.get(p.id)?.slot_limit : (slot_limit ?? undefined);
    const preset = default_preset === undefined ? before.get(p.id)?.default_preset : (default_preset ?? undefined);
    return { ...p, ...(limit === undefined ? {} : { slot_limit: limit }), ...(preset === undefined ? {} : { default_preset: preset }) };
  });
}

// The slot limits by project id. "other" never has one.
export function projectSlotLimits(projects: readonly Pick<Project, "id" | "slot_limit">[] | undefined): Record<string, number> {
  const limits: Record<string, number> = {};
  for (const p of projects ?? []) if (p.slot_limit !== undefined && p.id !== OTHER_PROJECT) limits[p.id] = p.slot_limit;
  return limits;
}

// Why a run waits for the slot limit of its project, in words for the user. The server and the New run form both
// say it with this.
export const projectLimitReason = (name: string, limit: number): string => `the project ${cut(name)} is at its limit of ${limit} run${limit === 1 ? "" : "s"}`;

type Member = Pick<Project, "id" | "repos" | "workspaces">;
// Run.project comes with a later change; a run that has it is read here already.
export type ProjectRunFields = { repo: string; workspace?: string | undefined; project?: unknown };

// The one place that says the project of a run: the stored project when it names a project now, else the first
// project in list order that holds the run's workspace, else the first that holds its repo, else "other". Every view
// and count calls it with the projects of now.
// For automatic delivery a stored id that names no project now must give project_missing, not this derived project:
// the run was started for a project that is gone.
export function projectOf<P extends Member>(run: ProjectRunFields, projects: readonly P[] | undefined): P | typeof OTHER_PROJECT {
  const list = projects ?? [];
  if (typeof run.project === "string") {
    const stored = list.find((p) => p.id === run.project);
    if (stored !== undefined) return stored;
  }
  if (typeof run.workspace === "string" && run.workspace !== "") {
    const workspace = run.workspace;
    const holder = list.find((p) => p.workspaces.includes(workspace));
    if (holder !== undefined) return holder;
  }
  return list.find((p) => p.repos.includes(run.repo)) ?? OTHER_PROJECT;
}

export const projectIdOf = (run: ProjectRunFields, projects: readonly Member[] | undefined): string => {
  const p = projectOf(run, projects);
  return p === OTHER_PROJECT ? OTHER_PROJECT : p.id;
};

// The target of a new run: its repo (a label for a workspace run), its workspace and the repos it picked.
export type ProjectTarget = { repo: string; workspace?: string | undefined; picked_repos?: readonly string[] | undefined };

// The projects that hold the target of a new run, in list order: they hold its workspace, its repo or one of its
// picked repos. These are the projects a run may be started for.
export function projectsHolding<P extends Member>(target: ProjectTarget, projects: readonly P[] | undefined): P[] {
  const picked = target.picked_repos ?? [];
  return (projects ?? []).filter(
    (p) =>
      (target.workspace !== undefined && target.workspace !== "" && p.workspaces.includes(target.workspace)) ||
      p.repos.includes(target.repo) ||
      picked.some((repo) => p.repos.includes(repo)),
  );
}

// The projects that decide the project of a run without a choice, in the order of projectOf: those that hold its
// workspace, else those that hold its repo. Picked repos never make a project for a run nobody chose one for.
export function projectsDeciding<P extends Member>(target: ProjectTarget, projects: readonly P[] | undefined): P[] {
  const list = projects ?? [];
  const workspace = target.workspace;
  const byWorkspace = workspace !== undefined && workspace !== "" ? list.filter((p) => p.workspaces.includes(workspace)) : [];
  return byWorkspace.length > 0 ? byWorkspace : list.filter((p) => p.repos.includes(target.repo));
}

// Run.project of a new run, decided once at creation. A named project must be a project now that holds the target
// (projectsHolding). Without one, the project is stored only when the order of projectOf leaves exactly one project;
// else nothing, and projectOf gives the default at each read. `usedIds`: every stored project row, deleted or not.
export function projectToStore(
  target: ProjectTarget & { project?: string | undefined },
  projects: readonly (Member & { name?: string })[] | undefined,
  usedIds: ReadonlySet<string> = new Set(),
): { project: string | undefined } | { error: string } {
  if (target.project === undefined) {
    const deciding = projectsDeciding(target, projects);
    return { project: deciding.length === 1 ? deciding[0]?.id : undefined };
  }
  const holders = projectsHolding(target, projects);
  const id = target.project;
  if (RESERVED_PROJECT_IDS.includes(id)) return { error: `project: ${id} is not a project; leave project out for a run that is in no project.` };
  const named = (projects ?? []).find((p) => p.id === id);
  if (named === undefined) return { error: usedIds.has(id) ? `project: the project ${id} was deleted.` : `project: no project has the id ${id}.` };
  if (!holders.includes(named)) {
    const what = target.workspace !== undefined && target.workspace !== "" ? `the workspace ${cut(target.workspace)} or its repos` : `the repo ${cut(target.repo)}`;
    return { error: `project: the project “${cut(named.name ?? id)}” does not hold ${what}.` };
  }
  return { project: id };
}

// The id the form makes for a new project: the name in lower case letters and digits, then 4 random characters.
export function projectIdFrom(name: string, suffix: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, PROJECT_LIMITS.id - suffix.length - 1)
    .replace(/-+$/, "");
  return `${base === "" ? "project" : base}-${suffix}`;
}

// Control, format (bidi, zero-width) and line separator characters: a name with one can read differently than it is.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
// Names that look the same are the same: compatibility forms (fullwidth letters, NFD accents) and case do not count.
const folded = (name: string) => name.normalize("NFKC").trim().toLowerCase().normalize("NFKC");
// Characters that show as nothing or as a blank: a name of only these looks empty.
const BLANK = /[\p{White_Space}\p{Default_Ignorable_Code_Point}\u2800]/gu;
const cut = (text: string): string => {
  const chars = Array.from(text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ""));
  return chars.length > 40 ? `${chars.slice(0, 40).join("")}…` : chars.join("");
};

export const projectNameError = (name: string, others: readonly string[]): string | null => nameError("project", name, others, RESERVED_PROJECT_NAMES, PROJECT_LIMITS.name);

// Why a name that a person gives to a project or a preset is refused, or null. others: the names of the same list.
export function nameError(what: "project" | "preset", name: string, others: readonly string[], reserved: readonly string[], max: number): string | null {
  const length = Array.from(name.trim()).length;
  if (length === 0) return "it needs a name";
  if (length > max) return `its name is longer than ${max} characters`;
  if (HIDDEN.test(name)) return "its name has a control, bidi or zero-width character";
  if (name.replace(BLANK, "") === "") return "its name has no visible character";
  if (reserved.some((word) => folded(word) === folded(name))) return `the name “${name.trim()}” is reserved`;
  if (others.some((other) => folded(other) === folded(name))) return `another ${what} has the same name (upper and lower case, and letters that look the same, count as the same)`;
  return null;
}

function membersError(kind: "repos" | "workspaces", next: readonly string[], before: readonly string[]): string | null {
  const max = kind === "repos" ? PROJECT_LIMITS.repos : PROJECT_LIMITS.workspaces;
  if (next.length > max && next.length > before.length) return `its ${kind} are more than ${max}`;
  const seen = new Set<string>();
  const old = new Set(before);
  for (const member of next) {
    const dup = seen.has(member);
    seen.add(member);
    if (old.has(member) && !dup) continue;
    if (dup) return `its ${kind} list “${cut(member)}” twice`;
    if (member.trim() === "") return `its ${kind} have an empty name`;
    const error = projectMemberError(kind, member);
    if (error !== null) return `the ${kind === "repos" ? "repo" : "workspace"} name “${cut(member)}” in its ${kind} ${error}`;
  }
  return null;
}

// Why a repo alias or workspace name cannot be a member, as the end of a sentence, or null.
export function projectMemberError(kind: "repos" | "workspaces", member: string): string | null {
  if (member.length > PROJECT_LIMITS.member) return `is longer than ${PROJECT_LIMITS.member} characters`;
  if (HIDDEN.test(member)) return "has a control, bidi or zero-width character";
  if (kind === "workspaces" && !WORKSPACE_NAME_PATTERN.test(member)) return "is not a workspace name (letters, digits, _ . or -)";
  return null;
}

// The checks of Settings.projects in a save, in words for the user. Only new or changed values are checked, so stored
// projects still load and save. `usedIds`: the ids of every stored project row, deleted or not.
export function projectsUpdateError(
  stored: readonly Project[] | undefined,
  update: readonly ProjectUpdate[] | undefined,
  usedIds: ReadonlySet<string> = new Set(),
  version?: number,
): string | null {
  if (update === undefined) return null;
  // The list replaces the stored one: a script that read it long ago would delete the projects added since.
  if (version === undefined) return "projects: send the version of the settings you read (GET /api/settings) with a change of projects; a list without it could delete projects that another save added.";
  const before = stored ?? [];
  const byId = new Map(before.map((p) => [p.id, p]));
  if (update.length > PROJECT_LIMITS.projects && update.length > before.length) return `projects: at most ${PROJECT_LIMITS.projects} projects.`;
  const ids = new Set<string>();
  for (const [i, p] of update.entries()) {
    const label = p.name.trim() === "" ? `number ${i + 1}` : `“${cut(p.name.trim())}”`;
    if (ids.has(p.id)) return `projects: two projects have the id ${cut(p.id)}.`;
    ids.add(p.id);
    const old = byId.get(p.id);
    if (old === undefined) {
      if (!PROJECT_ID_PATTERN.test(p.id)) return `projects: the id of the project ${label} must be 1 to ${PROJECT_LIMITS.id} of a-z, 0-9 and -.`;
      if (RESERVED_PROJECT_IDS.includes(p.id)) return `projects: the id ${p.id} is reserved.`;
      if (usedIds.has(p.id)) return `projects: the id ${p.id} was used by a deleted project; a new project needs a new id.`;
    }
    if (old === undefined || old.name !== p.name) {
      const error = projectNameError(
        p.name,
        update.filter((_, j) => j !== i).map((q) => q.name),
      );
      if (error !== null) return `projects: the project ${label}: ${error}.`;
    }
    if ((old === undefined || old.colour !== p.colour) && !(PROJECT_COLOURS as readonly string[]).includes(p.colour)) {
      return `projects: the project ${label}: its colour must be one of ${PROJECT_COLOURS.join(", ")}.`;
    }
    const limit = p.slot_limit;
    if (limit != null && limit !== old?.slot_limit && !(Number.isInteger(limit) && limit >= 1 && limit <= PROJECT_LIMITS.slotLimit)) {
      return `projects: the project ${label}: its slot limit must be a whole number from 1 to ${PROJECT_LIMITS.slotLimit}, or none.`;
    }
    const members = membersError("repos", p.repos, old?.repos ?? []) ?? membersError("workspaces", p.workspaces, old?.workspaces ?? []);
    if (members !== null) return `projects: the project ${label}: ${members}.`;
  }
  return null;
}
