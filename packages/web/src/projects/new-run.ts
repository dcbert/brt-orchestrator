import { OTHER_PROJECT, projectOf, projectsHolding, type Project, type ProjectTarget } from "@brt/protocol";

// The value of "no project" in the project select. A project id never has this control character.
export const NO_PROJECT = "\u0001none";

export interface ProjectChoice {
  // The projects that hold the target, in Settings order.
  holders: Project[];
  // The project the run is for: the person's choice when it holds the target, else the focused project when it holds
  // it, else the default. null while the person's choice does not hold the target (the form says so and waits).
  value: string | null;
  // The person's choice (select or template) when it does not hold the target any more.
  stale: string | null;
  // The target is in several projects, or the person's choice does not hold it, or the form asked already for this
  // target (the select does not vanish under the person's hand): the form asks.
  ask: boolean;
  // The select offers "No project (Other)": the run without a choice would be in Other.
  offersNone: boolean;
  // What the request sends as `project`: only an answer to the select. One holder: the server stores it by itself.
  send: string | undefined;
}

// The default of a run started without a choice is projectOf; the form shows the focused project first because the
// person works in it.
export function projectChoice(projects: readonly Project[], target: ProjectTarget, focus: string, chosen: string | null, asked = false): ProjectChoice {
  const holders = projectsHolding(target, projects);
  const holds = (id: string) => holders.some((p) => p.id === id);
  // A run started without a choice gets this: only its workspace or its repo decide, never a picked repo.
  const derived = projectOf({ repo: target.repo, workspace: target.workspace }, holders);
  const none = derived === OTHER_PROJECT;
  // "No project" is a choice only where the form offers it; elsewhere it is no choice, not a stale one.
  const picked = chosen === NO_PROJECT && !none ? null : chosen;
  const chosenValid = picked !== null && (picked === NO_PROJECT || holds(picked));
  const stale = picked !== null && !chosenValid ? picked : null;
  const fallback = holds(focus) ? focus : none ? NO_PROJECT : derived.id;
  const value = chosenValid ? picked : stale !== null ? null : fallback;
  // A picked repo in a project: the person may start the run for that project, or leave it in Other.
  const ask = holders.length > 1 || (holders.length > 0 && none) || stale !== null || (asked && projects.length > 0);
  return { holders, value, stale, ask, offersNone: none, send: ask && value !== null && value !== NO_PROJECT ? value : undefined };
}

// The repos and workspaces of the focused project come first in the target select.
export function focusFirst(names: readonly string[], members: readonly string[] | undefined): { first: string[]; rest: string[] } {
  if (members === undefined) return { first: [], rest: [...names] };
  return { first: names.filter((n) => members.includes(n)), rest: names.filter((n) => !members.includes(n)) };
}
