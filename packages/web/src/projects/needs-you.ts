import { OTHER_PROJECT, projectIdOf, type Project, type Run } from "@brt/protocol";
import { byUrgency, CHECK_FAILED, checkFailedToo, gateWords, needsYou, needsYouWhy, notPassedWords, passedWords } from "../board/model.ts";

export interface NeedsYouGroup {
  // A project id or "other".
  id: string;
  // null for "Other".
  project: Project | null;
  runs: Run[];
}

// The runs of the Board's "Needs you" column in every project, by project in Settings order and "Other" last. The
// project of a run is the one of focusScope, so the list holds exactly the runs the shell counts.
export function needsYouGroups(all: Iterable<Run>, projects: readonly Project[]): NeedsYouGroup[] {
  const by = new Map<string, Run[]>();
  for (const run of all) {
    if (!needsYou(run.state)) continue;
    const id = projects.length === 0 ? OTHER_PROJECT : projectIdOf(run, projects);
    const list = by.get(id);
    if (list) list.push(run);
    else by.set(id, [run]);
  }
  const groups: NeedsYouGroup[] = [];
  for (const p of projects) {
    const runs = by.get(p.id);
    if (runs) groups.push({ id: p.id, project: p, runs: runs.sort(byUrgency) });
  }
  const other = by.get(OTHER_PROJECT);
  if (other) groups.push({ id: OTHER_PROJECT, project: null, runs: other.sort(byUrgency) });
  return groups;
}

export type WhyTone = "input" | "evaluate" | "passed" | "failed" | "attention";

export interface NeedsYouLine {
  tone: WhyTone;
  text: string;
  // Warnings the server added, in the short words of the Board card.
  notes: string[];
}

// The why line of the Board card, as one line of text.
export function needsYouLine(run: Run): NeedsYouLine {
  const { cause, notes } = needsYouWhy(run);
  if (run.state === "needs_input") return { tone: "input", text: cause ?? "", notes };
  if (run.state === "to_evaluate") {
    if (run.gates_passed === false) return { tone: run.only_too_large === true ? "attention" : "failed", text: notPassedWords(run), notes };
    if (run.gates_passed) return { tone: run.gates_checked === "none" ? "attention" : "passed", text: gateWords(run, `${passedWords(run)}, ready for your evaluation`), notes };
    return { tone: "evaluate", text: cause ?? "", notes };
  }
  return { tone: "attention", text: checkFailedToo(run) ? `${cause ?? ""} ${CHECK_FAILED}.` : (cause ?? ""), notes };
}

export interface ShownRow {
  run: Run;
  // false: the run no longer waits for a person; the row stays in place until the person leaves the list.
  waiting: boolean;
}

export interface ShownGroup {
  id: string;
  project: Project | null;
  rows: ShownRow[];
}

export const liveRows = (groups: readonly NeedsYouGroup[]): ShownGroup[] =>
  groups.map((g) => ({ id: g.id, project: g.project, rows: g.runs.map((run) => ({ run, waiting: true })) }));

export const hasGoneGroup = (shown: readonly ShownGroup[], projects: readonly Pick<Project, "id">[]): boolean =>
  shown.some((g) => g.id !== OTHER_PROJECT && !projects.some((p) => p.id === g.id));

export interface Steady {
  groups: ShownGroup[];
  // Runs that arrived and are held back.
  held: number;
  // Rows kept in place whose run no longer waits.
  left: number;
}

// While the pointer or the keyboard focus is in the list, no row moves: rows keep their place and get the run of now,
// a run that left stays as "no longer waits", and a run that arrived is held back and counted. A deleted project is
// not held: its group would name a project that does not exist, so the list regroups at once.
export function steadyRows(shown: readonly ShownGroup[], live: readonly NeedsYouGroup[], projects: readonly Pick<Project, "id">[]): Steady {
  if (hasGoneGroup(shown, projects)) return { groups: liveRows(live), held: 0, left: 0 };
  const now = new Map<string, Run>();
  const named = new Map<string, Project | null>();
  for (const g of live) {
    named.set(g.id, g.project);
    for (const run of g.runs) now.set(run.id, run);
  }
  const kept = new Set<string>();
  const groups = shown.map((g) => ({
    id: g.id,
    project: named.has(g.id) ? (named.get(g.id) ?? null) : g.project,
    rows: g.rows.map((row) => {
      kept.add(row.run.id);
      const run = now.get(row.run.id);
      return run ? { run, waiting: true } : { run: row.run, waiting: false };
    }),
  }));
  let held = 0;
  for (const id of now.keys()) if (!kept.has(id)) held += 1;
  const left = groups.reduce((n, g) => n + g.rows.filter((r) => !r.waiting).length, 0);
  return { groups, held, left };
}
