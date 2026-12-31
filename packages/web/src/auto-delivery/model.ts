import type { AutoDeliveryActor, AutoDeliveryMode, AutoDeliveryRepo, AutoDeliverySettings, AutoDeliveryWorkspace, Project } from "@brt/protocol";
import { holdingBack, projectsHoldRun } from "./projects.ts";

// What the pages say about automatic delivery, by what the server does (BRT_AUTO_DELIVERY). In shadow mode nothing
// delivers or merges without a person, so no text may claim it, past or future.
export interface ModeWords {
  title: string;
  detail: string;
  short: string;
  // Two or three words for the mark of the shell.
  word: string;
  // The section's first lines.
  lead: string;
  // Before a person switches a repo or a workspace on.
  effect: Record<Target["scope"], string>;
  // Before a person ends the stop.
  release: string;
  methodNote: string;
  // The end of the New run line when every level is on.
  runNote: string;
}

const SHADOW: ModeWords = {
  title: "Shadow mode: the server records what it would decide. Every run still waits for you.",
  detail: "Switching a repo on today changes only what is recorded. The Evaluate page of a run shows what would have happened.",
  short: "Shadow mode: every run waits for you.",
  word: "Shadow mode",
  lead: "The server only records whether a run would qualify for delivery without a person, and every run waits for you. Off by default. Any person who can open this page can switch it.",
  effect: {
    repo: "Now, in shadow mode, nothing changes for a run: the server only records what it would decide, and every run waits for you. Once the operator ends shadow mode (BRT_AUTO_DELIVERY=on), a change of this repo that passes every check is merged without a person, and a merge may start a deployment of this repo.",
    workspace: "The server only records what it would decide. Every workspace run waits for you. Once the operator ends shadow mode (BRT_AUTO_DELIVERY=on), a workspace run is merged without a person when the workspace and every changed repo are on and every check passes in each repo. The repos are merged one after the other: if one fails, those before it stay merged.",
  },
  release: "Shadow mode stays: every run still waits for you.",
  methodNote: "Nothing merges in shadow mode, so nothing uses it yet.",
  runNote: "Shadow mode: every run waits for you. The server records whether this run would qualify.",
};

const ACTING: ModeWords = {
  title: "The server merges without a person: a run that passes every check is delivered and merged.",
  detail: "Only for the repos switched on below. A workspace run needs its workspace and every changed repo on. Every other run waits for you.",
  short: "Runs that pass every check are merged without a person.",
  word: "Merges without a person",
  lead: "A ticket run of a repo that is switched on is delivered and merged without a person when every check passes. Every other run waits for you. Off by default. Any person who can open this page can switch it.",
  effect: {
    repo: "From now on, a change of this repo that passes every check is merged without a person, and a merge may start a deployment of this repo. A merge cannot be taken back.",
    workspace: "From now on, a workspace run is merged without a person when every changed repo is on too and every check passes in each repo. The repos are merged one after the other: if one fails, those before it stay merged, and the run waits for you.",
  },
  release: "The next run that passes every check is merged without a person.",
  methodNote: "The next automatic merge uses it. With rebase a person approves: the runner does not merge that way yet.",
  runNote: "This run is merged without a person when every check passes.",
};

export const modeWords = (mode: AutoDeliveryMode | undefined): ModeWords => (mode === "on" ? ACTING : SHADOW);

// The first lines of the Settings section. A stop or a server without login beats the mode: then nothing merges.
export function sectionWords(settings: AutoDeliverySettings | undefined, loginRequired: boolean, mode: AutoDeliveryMode | undefined): Pick<ModeWords, "lead" | "title" | "detail"> {
  const stopped = stopState(settings).kind !== "running";
  if ((mode !== "on" && mode !== "off") || (mode === "on" && !stopped && loginRequired)) return modeWords(mode);
  return {
    title: stopped || mode === "off" ? "Automatic delivery is stopped. Every run waits for you." : "Nothing counts as on, because the server runs without login. Every run waits for you.",
    detail: "The switches below keep their state. The server merges nothing now.",
    lead: "A setting per repo and workspace. While it is stopped, or without login, the server merges nothing. Off by default. Any person who can open this page can switch it.",
  };
}

export const RESULT_PERSON = "A person approves";
export const RESULT_WOULD_QUALIFY = "Would qualify for automatic delivery. Shadow mode: it was not delivered. It waits for you.";
export const RESULT_HELD = "Every check passed, but a check right before the delivery stopped it. It was not delivered. The transcript has the reason.";
// The transcript line of a stored delivery.decided. shadow: as stored in the event.
export function decisionRecordedText(wouldQualify: boolean, shadow: boolean): string {
  if (shadow) return wouldQualify ? RESULT_WOULD_QUALIFY : "The server recorded its delivery decision: a person approves. Shadow mode: it only records what it would decide, and the run waits for you.";
  return wouldQualify ? "The server decided: every check passed, so the change can be delivered without a person." : "The server decided: a person approves.";
}
// A repo whose stored merge method the server changed because the default changed, until a person sets it.
export const mergeMethodMovedText = (from: string, to: string): string => `Merge method changed by the server from ${from} to ${to}: the default changed. Open the conditions to check it.`;
export const userHint = (user: { id: string; name: string }): string => `The log names you as ${user.name} (user ${user.id}), from your login.`;
export const NAME_HINT = "Kept in the log next to a short id of your login. Nobody checks this name: it is what you type.";
// Whether the default branch is protected is the claim of the runner of a bound machine (auto-delivery/protection.ts).
export const PROTECTION_EXPLAIN =
  "Whether the default branch is protected with a required check on the forge is what the runner of a bound machine reads through its forge login, when a person switches the repo on or presses Check now; the page shows that answer with its age. Without such a check, the runner's word is the only check before a merge.";
// A workspace row: each repo row shows the protection of its own default branch.
export const PROTECTION_WORKSPACE = "The protection of each repo's default branch shows in that repo's row. A repo whose row is not on is not known.";

export type Target = { scope: "repo" | "workspace"; name: string };
export type Entry = AutoDeliveryRepo | AutoDeliveryWorkspace;

export const EMPTY_SETTINGS: AutoDeliverySettings = { repos: {}, workspaces: {} };

export function entryOf(settings: AutoDeliverySettings | undefined, target: Target): Entry | undefined {
  const list = target.scope === "repo" ? settings?.repos : settings?.workspaces;
  return list !== undefined && Object.hasOwn(list, target.name) ? list[target.name] : undefined;
}

// What the decision counts as on: switched on, bound, with a machine left, and the login on.
export type EntryState =
  | { kind: "off" }
  | { kind: "on"; entry: Entry }
  | { kind: "unbound"; entry: Entry }
  | { kind: "no_machines"; entry: Entry }
  | { kind: "no_login"; entry: Entry };

export function entryState(entry: Entry | undefined, loginRequired: boolean): EntryState {
  if (entry === undefined || !entry.enabled) return { kind: "off" };
  if (!loginRequired) return { kind: "no_login", entry };
  if (entry.binding === undefined) return { kind: "unbound", entry };
  if (entry.binding.machines.length === 0) return { kind: "no_machines", entry };
  return { kind: "on", entry };
}

export type StopState = { kind: "running" } | { kind: "person"; at: string; by: AutoDeliveryActor } | { kind: "server"; at: string } | { kind: "unreadable" };

export function stopState(settings: AutoDeliverySettings | undefined): StopState {
  const stop = settings?.stopped;
  if (stop === undefined) return { kind: "running" };
  if (stop.unreadable === true) return { kind: "unreadable" };
  if ("env" in stop.by) return { kind: "server", at: stop.at };
  return { kind: "person", at: stop.at, by: stop.by };
}

export type MarkState =
  | { kind: "none" }
  // held: every repo that is on is in projects, and none of them lets it through, so nothing merges.
  | { kind: "on"; repos: number; workspaces: number; projects?: number; held?: true }
  | { kind: "inactive"; repos: number; workspaces: number; projects?: number; why: string }
  | { kind: "stopped"; byServer: boolean };

const INACTIVE_WHY: Readonly<Record<Exclude<EntryState["kind"], "on" | "off">, string>> = {
  unbound: "not bound",
  no_machines: "no machine bound",
  no_login: "no login",
};

// The mark of the shell: absent while nothing is switched on and nothing is stopped. An entry that is switched on but
// does not count today still gets the mark, in a quieter form, so the stop is offered wherever anything is on.
export function markState(settings: AutoDeliverySettings | undefined, loginRequired: boolean, projects: readonly Project[] = []): MarkState {
  const stop = stopState(settings);
  if (stop.kind !== "running") return { kind: "stopped", byServer: stop.kind === "server" };
  const states = (list: Record<string, Entry> | undefined) => Object.values(list ?? {}).map((e) => entryState(e, loginRequired));
  const repos = states(settings?.repos);
  const workspaces = states(settings?.workspaces);
  const on = (list: EntryState[]) => list.filter((e) => e.kind === "on").length;
  const projectsOn = Object.values(settings?.projects ?? {}).filter((p) => p.enabled).length;
  const more = projectsOn > 0 ? { projects: projectsOn } : {};
  if (loginRequired && on(repos) + on(workspaces) + projectsOn > 0) {
    const names = Object.entries(settings?.repos ?? {}).flatMap(([name, e]) => (entryState(e, loginRequired).kind === "on" ? [name] : []));
    // A run of a repo in several projects can be started for the one that lets it through.
    const held = names.length > 0 && names.every((name) => {
      const holding = projects.filter((p) => p.repos.includes(name));
      return holding.length > 0 && holdingBack(settings, projects, { scope: "repo", name }).length === holding.length;
    });
    return { kind: "on", repos: on(repos), workspaces: on(workspaces), ...more, ...(held ? { held } : {}) };
  }
  const stored = (list: EntryState[]) => list.filter((e) => e.kind !== "off");
  const inactive = [...stored(repos), ...stored(workspaces)];
  if (inactive.length === 0) return projectsOn > 0 ? { kind: "inactive", repos: 0, workspaces: 0, ...more, why: INACTIVE_WHY.no_login } : { kind: "none" };
  const why = [...new Set(inactive.map((e) => INACTIVE_WHY[e.kind as keyof typeof INACTIVE_WHY]))].join(", ");
  return { kind: "inactive", repos: stored(repos).length, workspaces: stored(workspaces).length, ...more, why };
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export type Counted = Extract<MarkState, { kind: "on" | "inactive" }>;

const onFor = (mark: Counted): string =>
  names([mark.repos > 0 ? count(mark.repos, "repo", "repos") : "", mark.workspaces > 0 ? count(mark.workspaces, "workspace", "workspaces") : "", mark.projects !== undefined ? count(mark.projects, "project", "projects") : ""].filter((p) => p !== ""));

export function markText(mark: MarkState): string {
  if (mark.kind === "stopped") return mark.byServer ? "Automatic delivery stopped by the server" : "Automatic delivery stopped";
  if (mark.kind === "none") return "";
  if (mark.kind === "inactive") return `Automatic delivery is on for ${onFor(mark)} (not active: ${mark.why})`;
  return `Automatic delivery: on for ${onFor(mark)}`;
}

// Whether a merge without a person can happen now. A workspace run needs its repos on as well. With every repo held
// by its projects a workspace run might still follow a project of its own, so that counts as possible.
export function mayMerge(mark: MarkState, mode: AutoDeliveryMode | undefined): boolean {
  return mode === "on" && mark.kind === "on" && mark.repos > 0 && (mark.held !== true || mark.workspaces > 0);
}

// The strip of every page is for what a person has to know at once: the server acts and something is switched on, the
// stop is set, or the state is not known. It does not ask mayMerge: a wrong guess there would hide "Stop all".
export function inShell(mark: MarkState, mode: AutoDeliveryMode | undefined, stale: boolean): boolean {
  return mark.kind !== "none" && (stale || mark.kind === "stopped" || mode === "on");
}

export function quietText(mark: Counted, mode: AutoDeliveryMode | undefined): string {
  if (mark.kind === "inactive") return `Automatic delivery is on for ${onFor(mark)}, but not active (${mark.why}): every run waits for you.`;
  return mode === "on" ? `Automatic delivery is on for ${onFor(mark)}, but every run waits for you.` : `Automatic delivery is on for ${onFor(mark)} in shadow mode: every run waits for you.`;
}

export const UNKNOWN_STATE = "Automatic delivery: the state is not known while the page reconnects.";

export function markWords(mark: MarkState, mode: AutoDeliveryMode | undefined): { word: string; short: string } {
  if (mode === "on" && !(mayMerge(mark, mode) && mark.kind === "on" && mark.held !== true)) return { word: "Every run waits for you", short: "Every run waits for you." };
  return modeWords(mode);
}

export const names = (list: readonly string[]) => (list.length <= 1 ? (list[0] ?? "") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`);

const levelWords = (targets: readonly Target[]): string => {
  const repos = targets.filter((t) => t.scope === "repo").map((t) => t.name);
  const spaces = targets.filter((t) => t.scope === "workspace").map((t) => t.name);
  return [repos.length > 0 ? `${repos.length === 1 ? "repo" : "repos"} ${names(repos)}` : "", spaces.length > 0 ? `workspace ${names(spaces)}` : ""].filter((p) => p !== "").join(" and ");
};

// The one line of the New run summary for a ticket run: built from every level that applies to the target. null while
// nothing is on anywhere and nothing is stopped, so the summary stays quiet.
export function runSummary(settings: AutoDeliverySettings | undefined, loginRequired: boolean, levels: readonly Target[], mode?: AutoDeliveryMode, projects: readonly Project[] = [], project?: string): string | null {
  const mark = markState(settings, loginRequired);
  if (mark.kind === "none") return null;
  if (mark.kind === "stopped") return "Automatic delivery is stopped. A person approves this run.";
  if (mark.kind === "inactive") return "A person approves this run.";
  if (levels.length === 0) return "A person approves this run.";
  const on = levels.filter((t) => entryState(entryOf(settings, t), loginRequired).kind === "on");
  const off = levels.filter((t) => !on.includes(t));
  if (on.length === 0) return "A person approves this run.";
  if (off.length > 0) return `On for ${levelWords(on)}, but ${levelWords(off)} ${off.length === 1 ? "requires" : "require"} a person. A person approves this run.`;
  const held = projectsHoldRun(settings, projects, levels, project);
  if (held !== null) return `On for ${levelWords(on)}, but ${held}. A person approves this run.`;
  for (const target of mode === "on" ? on : []) {
    const entry = target.scope === "repo" ? settings?.repos[target.name] : undefined;
    if (entry === undefined) continue;
    if (entry.merge_method === "rebase") {
      const whose = levels.length === 1 ? "its merge method" : `the merge method of ${target.name}`;
      return `On for ${levelWords(on)}, but ${whose} is rebase. A person approves this run.`;
    }
    if (entry.binding?.project.forge !== "github") return `On for ${levelWords(on)}, but the server merges only on GitHub now. A person approves this run.`;
  }
  return `On for ${levelWords(on)}. ${modeWords(mode).runNote}`;
}

