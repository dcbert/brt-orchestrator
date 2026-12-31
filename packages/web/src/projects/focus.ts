import { OTHER_PROJECT, projectIdOf, type Project, type Run } from "@brt/protocol";
import { needsYou } from "../board/model.ts";

// The project in focus: a project id, "all" or "other". With no project in Settings the focus is always "all" and
// nothing of it shows.
export const ALL_PROJECTS = "all";
export const PROJECT_KEY = "brt.project";
const PARAM = "project";

function split(hash: string): { path: string; query: URLSearchParams } {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const i = raw.indexOf("?");
  return { path: (i < 0 ? raw : raw.slice(0, i)) || "/", query: new URLSearchParams(i < 0 ? "" : raw.slice(i + 1)) };
}

// The same hash without the focus.
export function withoutProject(hash: string): string {
  const { path, query } = split(hash);
  query.delete(PARAM);
  const rest = query.toString();
  return `#${path}${rest ? `?${rest}` : ""}`;
}

export const projectParam = (hash: string): string | null => split(hash).query.get(PARAM) || null;

// The same hash with the focus replaced; the other query parameters (run filter, tab, node, section) stay.
export function withProject(hash: string, focus: string): string {
  const { path, query } = split(hash);
  query.delete(PARAM);
  query.set(PARAM, focus);
  return `#${path}?${query.toString()}`;
}

export const knownFocus = (focus: string, projects: readonly Pick<Project, "id">[]): boolean =>
  focus === ALL_PROJECTS || focus === OTHER_PROJECT || projects.some((p) => p.id === focus);

export interface FocusSync {
  focus: string;
  // The hash to write into the current history entry, or null when it already names a known focus.
  replace: string | null;
  // A focus that names no project now (a deep link, or a remembered project that was deleted).
  missing: string | null;
}

// What the hash means. A hash without `project=` (a link inside the app drops it) keeps the current focus; the page
// writes it into the entry, so Back and Forward always find the focus of each entry.
export function syncFocus(hash: string, projects: readonly Pick<Project, "id">[], current: string | null): FocusSync {
  if (projects.length === 0) return { focus: ALL_PROJECTS, replace: null, missing: null };
  const named = projectParam(hash);
  const wanted = named ?? current;
  if (wanted === null) return { focus: ALL_PROJECTS, replace: withProject(hash, ALL_PROJECTS), missing: null };
  if (knownFocus(wanted, projects)) return { focus: wanted, replace: named === null ? withProject(hash, wanted) : null, missing: null };
  return { focus: ALL_PROJECTS, replace: withProject(hash, ALL_PROJECTS), missing: wanted };
}

export const inFocus = (run: Run, projects: readonly Project[], focus: string): boolean => focus === ALL_PROJECTS || projectIdOf(run, projects) === focus;

export interface FocusScope {
  // The runs the sidebar, the Board, the status line and the document title count.
  runs: Run[];
  // Runs that wait for a person in the other projects (and "Other"); 0 with "All projects".
  needsElsewhere: number;
  // "needs you" per project id and "other", for the switcher.
  needsBy: ReadonlyMap<string, number>;
  // Runs per project id and "other".
  runsBy: ReadonlyMap<string, number>;
}

// The one selector of the focus: every count of the shell comes from here, so the counts of all projects plus
// "Other" add up to the counts without a focus.
export function focusScope(all: Iterable<Run>, projects: readonly Project[], focus: string): FocusScope {
  const runs: Run[] = [];
  const needsBy = new Map<string, number>();
  const runsBy = new Map<string, number>();
  let needsElsewhere = 0;
  for (const run of all) {
    const id = projects.length === 0 ? OTHER_PROJECT : projectIdOf(run, projects);
    runsBy.set(id, (runsBy.get(id) ?? 0) + 1);
    const needs = needsYou(run.state);
    if (needs) needsBy.set(id, (needsBy.get(id) ?? 0) + 1);
    if (focus === ALL_PROJECTS || id === focus) runs.push(run);
    else if (needs) needsElsewhere += 1;
  }
  return { runs, needsElsewhere, needsBy, runsBy };
}

export function storedFocus(): string | null {
  try {
    return localStorage.getItem(PROJECT_KEY);
  } catch {
    return null;
  }
}

export function forgetFocus() {
  try {
    localStorage.removeItem(PROJECT_KEY);
  } catch {
    // Storage can be blocked.
  }
}

export function rememberFocus(focus: string) {
  try {
    localStorage.setItem(PROJECT_KEY, focus);
  } catch {
    // Storage can be blocked; the focus then lasts for this page only.
  }
}
