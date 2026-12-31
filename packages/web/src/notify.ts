import { hasNoPlan, changeRequestWords, lookText, OTHER_PROJECT, projectIdOf, revertText, revertsEarlier, type Project, type Run, type RunRevert, type RunState } from "@brt/protocol";
import { baseMergeText, deliveryStoppedText, mergeHistory } from "./auto-delivery/merge.ts";
import { NO_INDEPENDENT_CHECK } from "./auto-delivery/protection.ts";
import { gateWords, needsYou, notPassedWords, passedWords, runTitle } from "./board/model.ts";
import { startedOrClaimed } from "./people/model.ts";

export const NOTIFY_KEY = "brt.notify";
export const NOTIFY_LOOK_KEY = "brt.notify.change_request";
export const NOTIFY_MINE_KEY = "brt.notify.mine";

const NOTIFY_STATES: Partial<Record<RunState, string>> = {
  needs_input: "Plan to approve",
  to_evaluate: "To evaluate",
  needs_attention: "Needs attention",
  delivered: "Delivered",
  failed: "Failed",
};

export const waitWord = (run: Pick<Run, "kind" | "state">): string | undefined => (run.kind === "prompt" && run.state === "to_evaluate" ? "Answer ready" : NOTIFY_STATES[run.state]);

export interface RunNote {
  runId: string;
  title: string;
  body: string;
}

export interface Seen {
  states: ReadonlyMap<string, RunState>;
  // What was known about the revert of a run, or of one repo of it: the attempt and its state.
  reverts: ReadonlyMap<string, string>;
  // The runs, or repos of a run, whose change request needs a look.
  looks: ReadonlySet<string>;
  // The runs that the user of onlyOf claimed. The end of the wait ends the claim on the run, but what comes of it is
  // still news for that user, until the run waits again without a claim of theirs.
  claimed: ReadonlySet<string>;
  // FeedState.snapshots when the states were taken.
  snapshot: number;
}

export interface NotifyInput {
  // What the last call returned; null on the first call.
  seen: Seen | null;
  runs: Readonly<Record<string, Run>>;
  // The feed has sent its full snapshot on the current connection.
  ready: boolean;
  snapshots: number;
  // The user turned notifications on and the browser allows them.
  allowed: boolean;
  // The user also turned on the notes about change requests that need a look.
  looksAllowed?: boolean;
  // The projects of now and the ids this browser muted (mutedProjects). A muted project's runs give no note.
  projects?: readonly Project[];
  muted?: ReadonlySet<string>;
  // The id of the user who wants notes only for the runs that they started or claimed.
  onlyOf?: string | undefined;
}

// Only a change seen live gives a note. The first snapshot and the replay after a reconnect only update what
// is known, so a run that changed while the page was away is not announced late. The snapshot count catches
// a replay whose frames and `ready` reach the page in one batch.
// A muted run's change is still taken into `seen`, so unmuting later does not announce it late.
export function decideNotes({ seen, runs, ready, snapshots, allowed, looksAllowed = false, projects = [], muted, onlyOf }: NotifyInput): { seen: Seen; notes: RunNote[] } {
  const states = new Map<string, RunState>();
  const reverts = new Map<string, string>();
  const looks = new Set<string>();
  const claimed = new Set<string>();
  const notes: RunNote[] = [];
  const live = ready && seen !== null && seen.snapshot === snapshots && allowed;
  const silent = (run: Run) => (onlyOf !== undefined && !startedOrClaimed(run, onlyOf) && seen?.claimed.has(run.id) !== true) || inMutedProject(run, projects, muted);
  for (const run of Object.values(runs)) {
    states.set(run.id, run.state);
    if (onlyOf !== undefined && (run.claimed_by === undefined ? seen?.claimed.has(run.id) === true && !needsYou(run.state) : run.claimed_by.user === onlyOf)) claimed.add(run.id);
    if (run.kind === "terminal") continue;
    for (const { repo, revert } of [{ repo: undefined, revert: run.revert }, ...(run.change_requests ?? [])]) {
      if (revert === undefined) continue;
      const id = repo === undefined ? run.id : `${run.id} ${repo}`;
      const key = `${revert.attempt} ${revert.state}`;
      reverts.set(id, key);
      const before = seen?.reverts.get(id);
      if (!live || !seen.states.has(run.id) || before === key || !revertNeedsNote(revert, before) || silent(run)) continue;
      const { title, text } = revertText(revert, run.forge, revertsEarlier(run, repo));
      notes.push({ runId: run.id, title: `${title}: ${runTitle(run)}`, body: repo === undefined ? text : `Repo ${repo}: ${text}` });
    }
    for (const { repo, look } of [{ repo: undefined, look: run.pr_look }, ...(run.change_requests ?? [])]) {
      if (look === undefined || look.length === 0) continue;
      const id = repo === undefined ? run.id : `${run.id} ${repo}`;
      looks.add(id);
      if (!live || !looksAllowed || !seen.states.has(run.id) || seen.looks.has(id) || silent(run)) continue;
      const text = lookText(look, run.forge);
      notes.push({ runId: run.id, title: `Needs a look: ${runTitle(run)}`, body: repo === undefined ? text : `Repo ${repo}: ${text}` });
    }
    if (!live || seen.states.get(run.id) === run.state) continue;
    const word = waitWord(run);
    if (word && !silent(run)) notes.push({ runId: run.id, title: `${hasNoPlan(run) ? "No plan to read" : word}${run.delivered_by === "auto" ? " automatically" : ""}: ${runTitle(run)}`, body: noteBody(run) });
  }
  return { seen: { states, reverts, looks, claimed, snapshot: ready ? snapshots : -1 }, notes };
}

// The end of a revert. A merge by a person on the forge is news to nobody who made it, but it corrects an earlier "not known".
const revertNeedsNote = (revert: RunRevert, before: string | undefined): boolean => (revert.state === "failed" || revert.state === "open" || revert.state === "unknown" || (revert.state === "merged" && (revert.merged_by === "brt" || before === `${revert.attempt} unknown`)));

const isMuted = (projectId: string, muted: ReadonlySet<string>): boolean => projectId !== OTHER_PROJECT && muted.has(projectId);

export const inMutedProject = (run: Run, projects: readonly Project[], muted: ReadonlySet<string> | undefined): boolean =>
  muted !== undefined && muted.size > 0 && projects.length > 0 && isMuted(projectIdOf(run, projects), muted);

function noteBody(run: Run): string {
  const warning = run.merge?.no_independent_check === true ? ` ${NO_INDEPENDENT_CHECK}` : "";
  if (run.attention_reason && (run.state === "needs_attention" || run.state === "failed")) return warning === "" ? run.attention_reason : `${run.attention_reason.replace(/[.\s]+$/, "")}.${warning}`;
  if (run.state === "to_evaluate" && run.nothing_to_change === true) return "The session found nothing to change. Decide whether that is right.";
  if (run.state === "to_evaluate" && run.gates_passed !== undefined) return run.gates_passed ? gateWords(run, passedWords(run)) : notPassedWords(run);
  if (run.delivered_by === "auto") return [run.workspace === undefined ? "The change is merged." : "The changes of all repos are merged.", run.workspace === undefined ? "No person approved it." : "No person approved them.", baseMergeText(run), warning.trim()].filter(Boolean).join(" ");
  if (run.state === "delivered" && mergeHistory(run) !== null) return ["The run is delivered.", mergeHistory(run)?.text, deliveryStoppedText(run)].filter(Boolean).join(" ");
  if (run.state === "delivered") return run.pr_url ? `The ${changeRequestWords(run.forge).long} is open.` : "The run is delivered.";
  if (run.state === "failed") return "The run failed.";
  if (run.state === "needs_attention") return "The run needs your attention.";
  if (hasNoPlan(run)) return `${run.repo}: the agent gave no plan that can be read. Decide how the run goes on.`;
  if (run.state === "needs_input") return `${run.repo}: read the plan. No code is written before you approve it.`;
  return `${run.repo}: the run waits for you.`;
}

export const documentTitle = (needsYou: number): string => (needsYou > 0 ? `(${needsYou}) BRT Orchestrator` : "BRT Orchestrator");

export type Permission = "default" | "granted" | "denied" | "unsupported";

export function browserPermission(): Permission {
  return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
}

export function notifyEnabled(key: string = NOTIFY_KEY): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function setNotifyEnabled(on: boolean, key: string = NOTIFY_KEY) {
  try {
    if (on) localStorage.setItem(key, "1");
    else localStorage.removeItem(key);
  } catch {
    // Storage can be blocked; the toggle then lasts for this page only.
  }
}
