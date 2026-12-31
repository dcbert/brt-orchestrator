import type { DecisionEntry } from "@brt/protocol";
import type { Facts } from "./facts.ts";

export type AnsweredDecision = Facts["answers"][number];

// What a person reads of an open decision. Another short sentence or another question of the plan is another entry, also
// when the text below it is the same.
type Entry = { text: string; short: string | undefined; plan: string | undefined };

export function reportEntries(report: Facts["report"]): Entry[] {
  const all = report?.open_decisions ?? [];
  const same = <T>(list: readonly T[] | undefined): readonly T[] => (list?.length === all.length ? list : []);
  const [short, plan] = [same(report?.open_decisions_short), same(report?.open_decisions_plan)];
  return all.map((text, i) => ({ text, short: short[i]?.trim() || undefined, plan: plan[i]?.trim() || undefined }));
}

export const choiceText = (text: string): string => text.normalize("NFC").replace(/\s+/g, " ").trim();

/** The places of the entries with the text of this answer in the report that it is about, when there is more than one. */
export function equalEntries(facts: Facts, answer: { report: number; decision: string }): number[] {
  if (answer.report !== facts.report_count) return [];
  const same = (facts.report?.open_decisions ?? []).flatMap((text, i) => (choiceText(text) === choiceText(answer.decision) ? [i] : []));
  return same.length > 1 ? same : [];
}

export const entryKey = (entry: Entry): string => JSON.stringify([entry.text, entry.short ?? null, entry.plan ?? null]);

// A person cannot see these characters, so an answer to such a text is never used again.
const UNSEEN = /(?![\n\r\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
const readable = (entry: Entry): boolean => entry.text.trim() !== "" && !UNSEEN.test(entry.text) && !UNSEEN.test(entry.short ?? "");

const names = (words: string, entry: Entry): boolean => words.includes(entry.text.trim()) || (entry.short !== undefined && words.includes(entry.short));

function markOf(facts: Facts, entry: Entry, after: boolean, doubt: boolean, asked: boolean): Pick<DecisionEntry, "kept" | "since"> {
  const last = facts.answers.findLast((a) => a.report !== facts.report_count && a.decision === entry.text);
  // The lines of accepted choices quote them too, and ask for nothing.
  const accepted = new Set(facts.answers.filter((a) => a.answer === "accept").map((a) => a.line));
  const words = facts.person_requests.slice(last?.said ?? 0).filter((said) => !accepted.has(said));
  const seen = facts.reports_acted_on.has(entryKey(entry));
  // The same text twice in one report, with two answers: the change counts.
  const change = facts.answers.some((a) => a.answer === "change" && a.report === last?.report && a.decision === entry.text);
  if (change || after || words.some((said) => names(said, entry))) return { since: seen ? "unchanged" : asked && after ? "changed" : "new" };
  if (doubt || facts.repeated_choices.has(choiceText(entry.text))) return seen ? {} : { since: "new" };
  if (last !== undefined && last.key === entryKey(entry) && readable(entry)) {
    return { kept: { report: last.report, ...(last.by === undefined ? {} : { by: last.by }), ...(last.at === "" ? {} : { at: last.at }) } };
  }
  return seen ? {} : { since: "new" };
}

/**
 * Per entry of the latest report: the answer of an earlier report that still holds for it, or how it differs from what
 * the person acted on. Only the whole text can keep an answer. What the agent says can only open the question again: it
 * is not kept when the agent says, for it or for an entry that cannot be named, that it is about a requested change.
 */
export function entryMarks(facts: Facts): Pick<DecisionEntry, "kept" | "since">[] {
  const entries = reportEntries(facts.report);
  if (!facts.acted_on_report) return entries.map(() => ({}));
  const after = facts.report?.open_decisions_after_request;
  const asked = facts.answers.some((a) => a.answer === "change") || facts.evaluations.some((e) => e.decision === "request_changes");
  const fits = after?.length === entries.length;
  return entries.map((entry, i) => markOf(facts, entry, fits && after?.[i] === true, !fits && after?.includes(true) === true, asked));
}

/** The entries of the latest report that no person answered, also not in an earlier report. */
export function unanswered(facts: Facts): string[] {
  const marks = entryMarks(facts);
  return (facts.report?.open_decisions ?? []).filter((_, i) => marks[i]?.kept === undefined && !facts.answers.some((a) => a.report === facts.report_count && a.entry === i));
}
