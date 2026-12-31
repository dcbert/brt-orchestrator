import { changeRequestWords, repoMergeText, repoOnDefault, type Run, type RunChangeRequest, type RunRepoMerge } from "@brt/protocol";
import { names } from "./model.ts";
import { isolate } from "./text.ts";

// The automatic merge of a workspace run per repo. Its repos can end in different ways, so no page may say one word for
// all of them.

export interface RepoState {
  repo: string;
  merge: RunRepoMerge;
  cr: RunChangeRequest | undefined;
  // Whether the change is on the default branch, as far as the server knows. reverted: a revert took it back.
  live: "yes" | "no" | "unknown" | "reverted";
  by: "brt" | "forge" | "not_known" | null;
  // The merge is about an earlier change of the repo; live and label are about the change now.
  earlier?: true;
  // It was merged, and into this branch instead (text of the forge).
  into?: string;
  label: string;
  tone: "ok" | "approved" | "active" | "attention" | "neutral";
  // Why it is not simply merged. Fixed words.
  why: string | null;
  // What a person can do with this repo now.
  next: string | null;
}

// Every repo that an automatic merge of the run was about, in the order of the merge.
export function repoStates(run: Pick<Run, "workspace" | "merge" | "earlier_merge" | "change_requests" | "forge">): RepoState[] {
  if (run.workspace === undefined) return [];
  const merges = new Map<string, RunRepoMerge>();
  for (const merge of [...(run.merge?.repos ?? []), ...(run.earlier_merge?.repos ?? [])]) if (!merges.has(merge.repo)) merges.set(merge.repo, merge);
  // The entry of the change request says most about its repo, over every delivery of the run.
  for (const cr of run.change_requests ?? []) if (cr.merge !== undefined) merges.set(cr.repo, cr.merge);
  return [...merges.values()].map((merge) => stateOf(merge, run.change_requests?.find((cr) => cr.repo === merge.repo), changeRequestWords(run.forge).long));
}

function stateOf(merge: RunRepoMerge, cr: RunChangeRequest | undefined, long: string): RepoState {
  const base = { repo: merge.repo, merge, cr };
  if (merge.earlier === true) return earlierState(base, long);
  if (merge.state === "merged") {
    if (cr?.revert?.state === "merged" && cr.revert.code === undefined) return { ...base, live: "reverted", by: "brt", label: "Merged, then reverted", tone: "neutral", why: null, next: null };
    if (merge.other_base !== undefined) return { ...base, live: "no", by: "brt", into: merge.other_base, label: "Merged into another branch", tone: "attention", why: `The ${long} pointed to ${branchName(merge.other_base)} when BRT merged it. BRT cannot revert this merge.`, next: elsewhereNext(merge.other_base) };
    if (repoOnDefault(merge) !== "yes") return { ...base, live: "unknown", by: "brt", label: "Merged, not as expected", tone: "attention", why: `${capital(repoMergeText(merge))}. BRT cannot revert this merge.`, next: "Check the default branch on the forge. Then keep the change, or revert it there by hand." };
    return { ...base, live: "yes", by: "brt", label: "Merged by BRT", tone: "approved", why: null, next: null };
  }
  if (merge.change_request === "merged" && merge.other_base !== undefined) return { ...base, live: "no", by: merge.merged_by ?? "not_known", into: merge.other_base, label: "Merged into another branch", tone: "attention", why: merge.merged_by === "forge" ? `A person merged the ${long} there. BRT did not merge it.` : "It is not known whether BRT or a person merged it.", next: elsewhereNext(merge.other_base) };
  if (merge.change_request === "merged" && merge.other_change === true) return { ...base, live: "unknown", by: null, label: "Merged on the forge, not proven", tone: "attention", why: `The ${long} is merged there, but maybe at another commit or into another branch than the delivered change.`, next: "Look at the default branch on the forge." };
  if (merge.change_request === "merged" && merge.merged_by === "not_known") return { ...base, live: "yes", by: "not_known", label: "Merged on the forge", tone: "neutral", why: "It is not known whether BRT or a person merged it. Revert it on the forge if you must.", next: null };
  if (merge.change_request === "merged") return { ...base, live: "yes", by: "forge", label: "Merged on the forge", tone: "neutral", why: `A person merged the ${long} there. BRT did not merge it, so BRT cannot revert it.`, next: null };
  if (merge.state === "waiting") return { ...base, live: "no", by: null, label: "Waits for the merge", tone: "active", why: null, next: null };
  const why = merge.state === "not_tried" ? "Another repo stopped the merge before this one was tried." : merge.state === "not_known" ? "BRT asked for the merge and got no clear answer." : merge.code === undefined ? null : `${capital(repoMergeText(merge))}.`;
  if (cr?.state === "merged") {
    const unknown = merge.state === "not_known";
    const by = unknown ? "not_known" : "forge";
    if (cr.other_base !== undefined) return { ...base, live: "no", by, into: cr.other_base, label: "Merged into another branch", tone: "attention", why: unknown ? "It is not known whether BRT or a person merged it." : `The ${long} was merged there on the forge. BRT did not merge it.`, next: elsewhereNext(cr.other_base) };
    if (cr.on_base !== true) return { ...base, live: "unknown", by, label: "Merged on the forge", tone: "attention", why: unknown ? "It is not known who merged it, and not into which branch." : "BRT did not merge it. It is not known into which branch it was merged.", next: "Look at the default branch on the forge." };
    return { ...base, live: "yes", by, label: "Merged on the forge", tone: "neutral", why: unknown ? "It is not known whether BRT or a person merged it. Revert it on the forge if you must." : `BRT did not merge it, so BRT cannot revert it.`, next: null };
  }
  if (cr?.state === "closed" || merge.change_request === "closed") return { ...base, live: "no", by: null, label: "Closed without a merge", tone: "neutral", why, next: `Its change is in no open ${long}. Open it again on the forge if you want the change.` };
  if (merge.state === "not_known" && cr?.state !== "open") return { ...base, live: "unknown", by: null, label: "Not known", tone: "attention", why, next: `Open the ${long} on the forge first: it may be merged.` };
  return { ...base, live: "no", by: null, label: merge.state === "not_tried" ? "Not tried" : "Not merged", tone: "attention", why: merge.state === "not_known" ? `${why} The ${long} was open when the forge was last read.` : why, next: `Merge the ${long} on the forge, or close it.` };
}

// brt merged an earlier change of the repo, or may have. Only the forge can say what became of the change in cr.
function earlierState(base: Pick<RepoState, "repo" | "merge" | "cr">, long: string): RepoState {
  const { merge, cr } = base;
  const reverted = cr?.revert?.state === "merged" && cr.revert.code === undefined;
  const was = merge.state !== "merged" ? (merge.merged_by === "forge" ? "An earlier change of this repo was merged on the forge, not by BRT." : "An earlier change of this repo may be merged. Check the default branch on the forge.")
    : merge.other_base !== undefined ? `BRT merged an earlier change of this repo into the branch ${branchName(merge.other_base)}, not the base branch that the run started from.`
    : merge.code !== undefined ? "BRT merged an earlier change of this repo, but not as expected. Check the default branch on the forge."
    : reverted ? "BRT merged an earlier change of this repo, and a revert took it back."
    : "BRT merged an earlier change of this repo into the default branch.";
  const by = merge.state === "merged" ? ("brt" as const) : null;
  const out = { ...base, by, earlier: true as const, why: was };
  if (cr === undefined || cr.url === merge.pr_url) return { ...out, live: "no", label: "Newer change not delivered", tone: "attention", next: `The newer change is in no ${long} yet.` };
  if (cr.state === "merged" && cr.other_base !== undefined) return { ...out, live: "no", into: cr.other_base, label: "Merged into another branch", tone: "attention", next: elsewhereNext(cr.other_base) };
  if (cr.state === "merged" && cr.on_base !== true) return { ...out, live: "unknown", label: "Merged on the forge", tone: "attention", next: `It is not known into which branch the ${long} of the newer change was merged. Look at the default branch on the forge.` };
  if (cr.state === "merged") return { ...out, live: "yes", label: "Merged on the forge", tone: "neutral", next: null };
  return { ...out, live: "no", label: "Newer change not merged", tone: "attention", next: cr.state === "closed" ? `The ${long} of the newer change was closed without a merge.` : `Merge the ${long} of the newer change on the forge, or close it.` };
}

export const branchName = (branch: string): string => `“${isolate(branch)}”`;
const elsewhereNext = (branch: string): string => `Look at the branch ${branchName(branch)} on the forge. If it is not the default branch and you want the change there, merge it by hand.`;

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

// "brt merged a and b. Not merged: c." Every repo is named once.
export function reposLine(states: readonly RepoState[]): string {
  const all = states;
  states = all.filter((s) => s.earlier === undefined);
  const of = (test: (s: RepoState) => boolean) => names(states.filter(test).map((s) => s.repo));
  const parts: [string, string][] = [
    ["BRT merged", of((s) => s.by === "brt" && s.merge.code === undefined && s.into === undefined)],
    ["BRT merged, but not as expected, and it is not known whether it is on the default branch:", of((s) => s.by === "brt" && s.live === "unknown")],
    ["Merged into another branch, not the base branch that the run started from:", names(states.flatMap((s) => (s.into === undefined ? [] : [`${s.repo} (into ${branchName(s.into)})`])))],
    ["Merged on the forge, not by BRT:", of((s) => s.by === "forge" && s.into === undefined)],
    ["Merged on the forge, not known by whom:", of((s) => s.by === "not_known" && s.into === undefined)],
    ["Not known whether merged:", of((s) => s.live === "unknown" && s.by === null)],
    ["BRT merged only an earlier change:", names(all.filter((s) => s.earlier === true && s.by === "brt").map((s) => s.repo))],
    ["An earlier change may be merged:", names(all.filter((s) => s.earlier === true && s.by === null).map((s) => s.repo))],
    ["Not merged:", of((s) => s.live === "no" && s.into === undefined)],
  ];
  const check = states.some((s) => s.live === "unknown" && s.by !== null) ? ["Check the default branch on the forge."] : [];
  return [...parts.flatMap(([words, list]) => (list === "" ? [] : [`${words} ${list}.`])), ...check].join(" ");
}

// "brt merged 2 of 3 repos, 1 into another branch".
export function mergedWords(states: readonly RepoState[]): string {
  const before = states.filter((s) => s.by === "brt" && s.earlier === true).length;
  const also = before === 0 ? "" : `, and an earlier change of ${before}`;
  const by = states.filter((s) => s.by === "brt" && s.earlier === undefined);
  const elsewhere = by.filter((s) => s.into !== undefined).length;
  const where = elsewhere === 0 ? "" : `, ${elsewhere} into another branch`;
  return `BRT merged ${by.length} of ${states.length} repos${where}${also}`;
}
// Some of the repos are merged, or may be, and some are not on the default branch, or may not be.
export const isMixed = (states: readonly RepoState[]): boolean =>
  states.some((s) => s.live === "yes" || s.live === "unknown" || s.into !== undefined) && states.some((s) => s.live === "no" || s.live === "unknown");
