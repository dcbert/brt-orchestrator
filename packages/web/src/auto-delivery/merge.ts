import { changeRequestWords, cleanMerge, revertText, revertsEarlier, type Run } from "@brt/protocol";
import { branchName, mergedWords, reposLine, repoStates } from "./repos.ts";

// What brt did to the run branch when the base branch moved. Never a merge into the base branch.
export function baseMergeText(run: Run): string | null {
  const count = run.base_merge?.count ?? 0;
  if (count === 0) return null;
  const after = run.base_merge?.unchecked === true ? " No check ran on the result yet." : run.automatic_delivery === true || run.delivered_by === "auto" ? " The gates, the review and the decision ran again after that." : "";
  return `The base branch moved during the delivery: BRT merged the new base into the run branch ${count} ${count === 1 ? "time" : "times"}.${after}`;
}

// The runner stopped a second delivery because of what a person did to the change request: which commit counts.
export function deliveryStoppedText(run: Run): string | null {
  const stop = run.delivery_stopped;
  if (stop === undefined) return null;
  const { long } = changeRequestWords(run.forge);
  const made = (run.base_merge?.count ?? 0) > 0 ? "The commit with the new base" : "The new commit";
  const where = stop.pushed === true ? "is on the run branch only" : "was not pushed";
  return `The ${long} has the commit ${stop.commit.slice(0, 7)}, which BRT delivered before${stop.merged === true ? ", and that commit is merged" : ""}. ${made} ${where}, and is not part of what was delivered.`;
}

// What a page may say about the default branch after an automatic merge step of the run. The server knows only its own
// step: a person can merge the change request on the forge at any time, so no text here says that nothing was merged.
export interface MergeHistory {
  // An automatic merge of this run did or may have merged a change, on the default branch or into another one.
  landed: boolean;
  text: string;
}

// A workspace run: each repo has its own answer.
function workspaceHistory(run: Run): MergeHistory | null {
  if (run.merge === undefined && run.earlier_merge === undefined) return null;
  const { long } = changeRequestWords(run.forge);
  const states = repoStates(run);
  const landed = states.some((s) => s.by === "brt" || s.by === "not_known" || s.live === "unknown" || s.earlier === true);
  if (run.delivered_by === "auto" && states.every((s) => s.by === "brt" && s.merge.code === undefined)) return null;
  const where = run.merge === undefined ? "An earlier delivery of this run: " : "";
  if (!landed && states.every((s) => s.live === "no" && s.into === undefined)) return { landed, text: `BRT merged nothing. Check each ${long} on the forge.` };
  return { landed, text: `${where}${reposLine(states)}` };
}

const NOT_KNOWN_WHERE = "It is not known whether it is on the default branch. Check that branch on the forge.";

export function mergeHistory(run: Run): MergeHistory | null {
  if (run.workspace !== undefined) return workspaceHistory(run);
  const { long } = changeRequestWords(run.forge);
  const now = run.merge?.state;
  const clean = cleanMerge(run);
  if (run.delivered_by !== "auto" && clean !== undefined && clean === run.merge) return { landed: true, text: "BRT merged this change into the default branch. The runner said so only after the server had stopped waiting for it." };
  if (now === "merged" && run.delivered_by !== "auto") return { landed: true, text: run.merge?.other_base === undefined ? `BRT merged this change automatically, but not as expected. ${NOT_KNOWN_WHERE}` : `BRT merged this change automatically into ${branchName(run.merge.other_base)}, not the base branch that the run started from. Look at that branch on the forge.` };
  const personInto = run.merge?.merged_by === undefined || run.merge.other_base === undefined ? "" : ` It was merged into ${branchName(run.merge.other_base)}, not the base branch that the run started from. Look at that branch on the forge.`;
  const earlier = run.earlier_merge?.state;
  const texts: string[] = [];
  // The forge is read only after the merge step ended, so an open or closed change request answers what the step left open.
  const notMerged = now !== "unknown" ? null : run.pr_state === "closed" ? `The ${long} was closed on the forge without a merge.` : run.pr_state === "open" ? `The ${long} was open, and not merged, when the forge was last read.` : null;
  if (now === "unknown" && run.pr_state === "merged") texts.push(`The ${long} is merged on the forge. BRT asked for an automatic merge and does not know whether that merged it or a person did.`);
  else if (now === "unknown" && notMerged === null) texts.push(`BRT asked for an automatic merge and does not know whether it happened. Check the ${long} on the forge.`);
  if (run.merge?.merged_by === "not_known") texts.push(`The ${long} is merged on the forge. It is not known whether BRT or a person merged it.${personInto}`);
  if (clean !== undefined && clean === run.earlier_merge) texts.push("BRT merged an earlier change of this run into the default branch. The runner said so only after the server had stopped waiting for it.");
  else if (earlier === "merged") texts.push(run.earlier_merge?.other_base === undefined ? `An earlier change of this run was merged automatically, but not as expected. ${NOT_KNOWN_WHERE}` : `An earlier change of this run was merged automatically into ${branchName(run.earlier_merge.other_base)}, not the base branch that the run started from. Look at that branch on the forge.`);
  if (earlier === "unknown") texts.push("An earlier change of this run may have been merged automatically. Check the default branch on the forge.");
  if (texts.length > 0) return { landed: true, text: texts.join(" ") };
  if (run.delivered_by === "auto" || (now === undefined && earlier === undefined)) return null;
  if (notMerged !== null) return { landed: false, text: [notMerged, "BRT asked for an automatic merge and got no clear answer."].join(" ") };
  if (run.pr_state === "merged") return { landed: false, text: `BRT did not merge this change. The ${long} was merged on the forge.${personInto}` };
  if (run.pr_state === "closed") return { landed: false, text: `BRT merged nothing. The ${long} was closed on the forge without a merge.` };
  if (run.merge?.code === "head_moved") return { landed: false, text: `BRT merged nothing. The ${long} had a commit that BRT did not make when BRT last looked, so the delivered commit was not the last one there. Check the ${long} on the forge.` };
  if ((run.base_merge?.count ?? 0) > 0) return { landed: false, text: `BRT merged nothing into the base branch. Check the ${long} on the forge.` };
  return { landed: false, text: `BRT merged nothing. Check the ${long} on the forge.` };
}

export const DELIVERED_AUTOMATICALLY = "Delivered automatically";
export const NOT_LOOKED_AT = "Not looked at yet";
export const AUTO_FILTER_LABEL = { all: DELIVERED_AUTOMATICALLY, open: NOT_LOOKED_AT } as const;
export const NO_PERSON_APPROVED = "No person approved this run.";
export const LOOK_APPROVES_NOTHING = "The mark records that you looked. It approves nothing and changes nothing on the forge. It can be set once.";

export interface MergeMark {
  label: string;
  tone: "ok" | "approved" | "active" | "attention" | "neutral";
}

// What a revert of a run on one repo takes back: the change the run has now, or an earlier one.
export const takesBackEarlier = (run: Run): boolean => (run.revert === undefined ? run.delivered_by === undefined && cleanMerge(run) !== undefined && cleanMerge(run) !== run.merge : revertsEarlier(run));
export const takeBackTitle = (run: Run): string => (takesBackEarlier(run) ? "Take the earlier change back" : "Take this delivery back");

// Only a merged revert says that the delivery was taken back.
export function revertMark(revert: NonNullable<Run["revert"]>, forge?: string, earlier = false): MergeMark {
  const reverted = earlier ? "Earlier change reverted" : "Reverted";
  if (revert.state === "merged") return revert.code === undefined ? { label: reverted, tone: "neutral" } : { label: `${reverted}, not as expected`, tone: "attention" };
  return { label: revertText(revert, forge, earlier).title, tone: revert.state === "making" || (revert.state === "waiting" && revert.pr_state !== "closed") ? "active" : "attention" };
}

// The automatic merge step of a run in a few words, for a card and the run header. Each mark says only what the server
// knows: with the change request merged on the forge, its own state says the rest and the step gets no mark.
export function mergeMarks(run: Run): MergeMark[] {
  const marks: MergeMark[] = [];
  const now = run.merge;
  if (run.delivered_by === "auto") marks.push({ label: DELIVERED_AUTOMATICALLY, tone: "ok" });
  else if (run.automatic_delivery === true) marks.push(run.state === "merging" ? { label: now?.waits_for === undefined ? "Waits for the forge" : "Waits for another merge", tone: "active" } : { label: "Automatic delivery", tone: "active" });
  else if (now?.state === "partial" || (now === undefined && run.earlier_merge?.state === "partial")) {
    const states = repoStates(run);
    marks.push({ label: mergedWords(states), tone: "attention" });
  } else if (now !== undefined && cleanMerge({ merge: now }) !== undefined) marks.push({ label: "Merged by BRT", tone: "attention" });
  else if (now?.state === "merged") marks.push({ label: now.other_base === undefined ? "Merged, not as expected" : "Merged into another branch", tone: "attention" });
  else if (run.base_merge?.now !== undefined) marks.push({ label: run.base_merge.now === "merging" ? "Base moved: taking it in" : "Base moved: checking again", tone: "active" });
  else if (run.pr_state !== "merged") {
    if (now?.state === "unknown" && (run.workspace === undefined ? run.pr_state === undefined : repoStates(run).some((s) => s.live === "unknown"))) marks.push({ label: "May be merged", tone: "attention" });
    if (now?.state === "refused") marks.push({ label: "Merge refused", tone: run.state === "needs_attention" ? "attention" : "neutral" });
    if (now?.state === "stopped") marks.push({ label: "Merge stopped", tone: "neutral" });
  }
  if (run.revert !== undefined) marks.push(revertMark(run.revert, run.forge, revertsEarlier(run)));
  for (const cr of run.change_requests ?? []) {
    if (cr.revert === undefined) continue;
    const mark = revertMark(cr.revert, run.forge, revertsEarlier(run, cr.repo));
    marks.push({ ...mark, label: `${cr.repo}: ${mark.label}` });
  }
  if (run.earlier_merge?.state === "merged") marks.push({ label: run.earlier_merge.other_base === undefined ? "Earlier change merged" : "Earlier change merged into another branch", tone: "attention" });
  if (run.earlier_merge?.state === "unknown") marks.push({ label: "Earlier change may be merged", tone: "attention" });
  return marks;
}
