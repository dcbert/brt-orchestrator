// What a person typed about a plan and did not send, by the number of the plan it was typed for. It lies in the draft of
// the run, so it stays through a reload and goes with the other drafts at a logout.
export interface PlanEntry {
  // The questions of that plan, so that a typed answer can still be read when a newer plan is on the page.
  questions: string[];
  // By the position of the question: null takes the suggestion, a text is an own answer. No key: not said yet.
  picks: Record<string, string | null>;
  // What was last written for a question, so that an undone answer comes back.
  typed?: Record<string, string>;
  // Kept when its form is closed; correcting says that the form is open.
  correction?: string;
  correcting?: boolean;
}

export type PlanDrafts = Record<string, PlanEntry>;

export const emptyEntry = (questions: readonly string[]): PlanEntry => ({ questions: [...questions], picks: {} });

export function typedOf(entry: PlanEntry): { label: string; text: string }[] {
  const answers = Object.entries(entry.picks).flatMap(([i, text]) => (text === null || text.trim() === "" ? [] : [{ label: entry.questions[Number(i)] ?? `Question ${Number(i) + 1}`, text }]));
  const correction = entry.correction?.trim() ? [{ label: "What must be different in the plan", text: entry.correction }] : [];
  return [...answers, ...correction];
}

export const without = <T>(all: Record<string, T>, key: string): Record<string, T> => Object.fromEntries(Object.entries(all).filter(([k]) => k !== key));

export const noCorrection = (entry: PlanEntry): PlanEntry => ({ questions: entry.questions, picks: entry.picks, ...(entry.typed === undefined ? {} : { typed: entry.typed }) });

// What stays of a text after the request that carried `sent` succeeded: what was typed or edited since. A request for a
// new plan carries only the correction. null: nothing stays.
export function leftAfter(now: PlanEntry, sent: PlanEntry, asked: boolean): PlanEntry | null {
  const picks = asked ? now.picks : Object.fromEntries(Object.entries(now.picks).filter(([i, text]) => text !== sent.picks[i]));
  const left = { ...(now.correction === sent.correction ? noCorrection(now) : now), picks };
  return typedOf(left).length === 0 ? null : left;
}
