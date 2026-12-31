import type { BlockersSentToFix, EvidencePack } from "./pipeline.ts";

// The Evaluate page and the text of the change request use the same words.

// What the later reviews reported after a fix round, or after a review that decided nothing. It never says "fixed": the agent may reject a finding, and a later
// review is not told of it.
export function sentToFixState(pack: EvidencePack, sent: BlockersSentToFix): "no_blocker_since" | "blocker_after" | "change_not_reviewed" | "not_reviewed" {
  if (sent.later_reviews.length === 0) return "not_reviewed";
  if (sent.later_reviews.some((r) => r.blockers > 0)) return "blocker_after";
  // With a review in the pack, gates that do not count any more mean that a session worked after it.
  return pack.review === undefined || !pack.gates_passed ? "change_not_reviewed" : "no_blocker_since";
}

// Why an approval is refused, or null. Every blocker that went to a fix round may still be open, whatever that round
// changed: the agent may have disputed it, and no later review is told of it. A review that decided nothing was told to
// nobody, and what a person who sent the run on told the session is not known. So the person confirms each entry, for the rest of the run. confirmed: EvaluateRequest.confirmed_disputes.
export function disputeRefusal(sent: readonly BlockersSentToFix[] | undefined, confirmed: readonly number[] | undefined): string | null {
  const open = (sent ?? []).filter((s) => confirmed?.includes(s.fix) !== true);
  if (open.length === 0) return null;
  const { fixes, reviews, toPerson } = entryNumbers(open);
  const where = [...(fixes === "" ? [] : [`they went to review fix round ${fixes}`]), ...(reviews === "" ? [] : [`the run did not use the report of review ${reviews}`]), ...(toPerson === "" ? [] : [`a person sent the run on after review ${toPerson}`])];
  return `Blockers of an earlier review may still be open: ${where.join(", ")}, and no later review was told of them. Reload the evaluation, read them, and confirm them with the approval.`;
}

// As words: the fix rounds of the entries, and the reviews of those that no fix round got.
export function entryNumbers(entries: readonly BlockersSentToFix[]): { fixes: string; reviews: string; toPerson: string } {
  const reviewsOf = (list: readonly BlockersSentToFix[]): string => list.map((s) => s.review).join(" and ");
  const unsent = entries.filter(notSent);
  return { fixes: entries.filter((s) => !notSent(s)).map((s) => s.fix).join(" and "), reviews: reviewsOf(unsent.filter((s) => !toAPerson(s))), toPerson: reviewsOf(unsent.filter(toAPerson)) };
}

const toAPerson = (sent: BlockersSentToFix): boolean => sent.to_person === true;

export const notSent = (sent: BlockersSentToFix): boolean => sent.not_sent === true;

const blockerCount = (n: number) => `${n} ${n === 1 ? "blocker" : "blockers"}`;

export const EARLIER_BLOCKERS = "Blockers of earlier reviews";
const SAME_TREE = "After this fix round, the change was the same as before it.";

const TREE_NOT_KNOWN = "It is not known whether this fix round changed anything.";

const TREE_CHANGED = "This fix round changed something, but that is no proof that it answered the review.";

const NOT_USED = "The run was stopped, or went on, without using this review, so no session was told of it.";

const TO_PERSON = "The run stopped for a person with this review, and a person sent it on. It is not known whether a session was told of it.";

const UNREADABLE = "Its report could not be read, so it is not known whether it found a blocker.";

// What became of the blockers: the change after their fix round, or why there was none.
export const sameTreeText = (sent: BlockersSentToFix): string => (toAPerson(sent) ? TO_PERSON : notSent(sent) ? `${sent.unreadable === true ? `${UNREADABLE} ` : ""}${NOT_USED}` : sent.same_tree === undefined ? TREE_NOT_KNOWN : sent.same_tree ? SAME_TREE : TREE_CHANGED);

export function sentToFixText(pack: EvidencePack, sent: BlockersSentToFix): string {
  const last = sent.later_reviews.at(-1);
  const after = notSent(sent) ? "it" : "this fix round";
  switch (sentToFixState(pack, sent)) {
    case "not_reviewed":
      return notSent(sent) ? "No valid review ran after it." : "No valid review ran after this fix round, so nothing shows that it worked.";
    case "blocker_after": {
      const bad = sent.later_reviews.findLast((r) => r.blockers > 0);
      return `After ${after}, review ${bad?.review} reported ${blockerCount(bad?.blockers ?? 0)}.${last !== bad ? ` Review ${last?.review} reported none.` : ""}`;
    }
    case "change_not_reviewed":
      return `Review ${last?.review} reported no blocker after ${after}, but no valid review read this change.`;
    case "no_blocker_since":
      return `Review ${last?.review} reported no blocker after ${after}.`;
  }
}

// The short name of an entry that no fix round got.
export const notSentLabel = (sent: BlockersSentToFix): string => `Review ${sent.review} ${toAPerson(sent) ? "sent to a person" : "not used"}`;

// Both texts of an entry.
export const entryText = (pack: EvidencePack, sent: BlockersSentToFix): string =>
  notSent(sent) ? `${sameTreeText(sent)} ${sentToFixText(pack, sent)}` : `${sentToFixText(pack, sent)} ${sameTreeText(sent)}`;

// All blockers of earlier reviews, for one line. undefined: there are none.
export function sentToFixSummary(pack: EvidencePack): { count: number; sentence: string; note: string } | undefined {
  const entries = pack.blockers_sent_to_fix ?? [];
  const all = entries.filter((sent) => !notSent(sent));
  const unused = unusedSummary(entries.filter(notSent));
  const last = all.at(-1);
  if (last === undefined) return unused;
  const count = all.reduce((n, sent) => n + sent.blockers.length, 0);
  const since = sentToFixState(pack, last) === "no_blocker_since";
  const found = `${all.length === 1 ? "An earlier review" : "Earlier reviews"} found ${blockerCount(count)}`;
  const same = all.filter((sent) => sent.same_tree === true).map((sent) => ` After review fix round ${sent.fix}, the change was the same as before it.`);
  const fixes = {
    count,
    sentence: `${found}${since ? `. No blocker was reported after review fix round ${last.fix}.` : ", sent to a fix round."}${same.join("")}`,
    note: `${count} earlier ${count === 1 ? "blocker" : "blockers"}, ${since ? "none reported since" : "sent to a fix"}`,
  };
  return unused === undefined ? fixes : { count: count + unused.count, sentence: `${fixes.sentence} ${unused.sentence}`, note: `${fixes.note}, ${unused.note}` };
}

function unusedSummary(entries: readonly BlockersSentToFix[]): { count: number; sentence: string; note: string } | undefined {
  if (entries.length === 0) return undefined;
  const count = entries.reduce((n, sent) => n + sent.blockers.length, 0);
  const sentence = entries.map((sent) => `Review ${sent.review} ${sent.unreadable === true ? "gave a report that could not be read" : `found ${blockerCount(sent.blockers.length)}`}, and ${toAPerson(sent) ? "a person sent the run on after it" : "the run did not use it"}.`).join(" ");
  const [toPerson, unused] = [entries.filter(toAPerson).length, entries.filter((sent) => !toAPerson(sent)).length];
  const notes = [[unused, "not used"], [toPerson, "sent to a person"]] as const;
  return { count, sentence, note: notes.filter(([n]) => n > 0).map(([n, what]) => `${n} ${n === 1 ? "review" : "reviews"} ${what}`).join(", ") };
}
