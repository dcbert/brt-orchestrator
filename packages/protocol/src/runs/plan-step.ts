import { z } from "zod";
import type { Event } from "../wire/events.ts";

// The plan step: before any code is written, a read-only session proposes a plan and a person decides about it.

// With less than this of the cost limit left, a session mostly pays for reading its context and stops before it does
// anything.
export const MIN_SESSION_USD = 0.25;

// The attention_reason of a run that waits although there is no plan to approve, so that no page offers one.
export const NO_PLAN_REASON = "there is no plan that can be read: a person decides how the run goes on";
export const hasNoPlan = (run: { state: string; attention_reason?: string | undefined }): boolean => run.state === "needs_input" && run.attention_reason === NO_PLAN_REASON;

// A runner that resumes a planning session for the build says this capability. An older one gets no run with a plan.
export const PLAN_STEP = "plan_step";
// And for a run over several repos. A runner with PLAN_STEP alone may take such a plan and refuse the build of it.
export const PLAN_WORKSPACE = "plan_workspace";

export const PLAN_LIMITS = {
  changes: 8,
  checks: 6,
  not_doing: 5,
  questions: 5,
  // Of one change. Empty texts add nothing to the total, so the number needs its own limit.
  paths: 10,
  // Characters per text, and of all texts of a plan together.
  text: 300,
  total: 3000,
  // Planning sessions for one plan: the first answer and one repeat.
  attempts: 2,
  // A correction and an own answer of a person.
  person: 2000,
  // The answer that could not be read as a plan, as it is kept for the person.
  answer: 20_000,
} as const;

// No limits here: a stored plan stays readable when a limit changes. A new plan is checked by readPlan.
const PlanChange = z.object({ paths: z.array(z.string()).default([]), what: z.string().min(1) });
const PlanQuestion = z.object({ question: z.string().min(1), suggestion: z.string().min(1), why: z.string().default("") });
export const Plan = z.object({
  goal: z.string().min(1),
  changes: z.array(PlanChange).default([]),
  checks: z.array(z.string()).default([]),
  not_doing: z.array(z.string()).default([]),
  questions: z.array(PlanQuestion).default([]),
});
export type Plan = z.infer<typeof Plan>;

// Something a person can see: not only spaces, control, format and other characters without a shape.
export const hasVisibleText = (text: string): boolean => /[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\u2800]/u.test(text);

const Shown = z.string().refine(hasVisibleText, "a text without anything to see");
const GivenChange = z.strictObject({ paths: z.array(Shown).max(PLAN_LIMITS.paths, `at most ${PLAN_LIMITS.paths} paths in one change`).default([]), what: Shown });
const GivenQuestion = z.strictObject({ question: Shown, suggestion: Shown, why: z.string().default("") });
// A field the shape does not have is refused and not dropped: it could hide a point of the plan.
const GivenPlan = z.strictObject({
  goal: Shown,
  changes: z.array(GivenChange).default([]),
  checks: z.array(Shown).default([]),
  not_doing: z.array(Shown).default([]),
  questions: z.array(GivenQuestion).default([]),
});

export function planTexts(plan: Plan): string[] {
  return [plan.goal, ...plan.changes.flatMap((c) => [...c.paths, c.what]), ...plan.checks, ...plan.not_doing, ...plan.questions.flatMap((q) => [q.question, q.suggestion, q.why])];
}

// The plan of an answer, or why it is none. Nothing is cut: a cut plan could hide a point.
export function readPlan(value: unknown): { plan: Plan } | { problem: string } {
  const parsed = GivenPlan.safeParse(value);
  if (!parsed.success) return { problem: `the plan does not have the expected shape: ${z.prettifyError(parsed.error)}` };
  const plan = parsed.data;
  if (plan.changes.length === 0 && plan.questions.length === 0) return { problem: "the plan has no change and no question" };
  for (const list of ["changes", "checks", "not_doing", "questions"] as const) {
    if (plan[list].length > PLAN_LIMITS[list]) return { problem: `${list} has ${plan[list].length} entries; at most ${PLAN_LIMITS[list]}` };
  }
  const lengths = planTexts(plan).map((text) => [...text].length);
  const longest = lengths.reduce((max, length) => Math.max(max, length), 0);
  if (longest > PLAN_LIMITS.text) return { problem: `a text has ${longest} characters; at most ${PLAN_LIMITS.text}` };
  const total = lengths.reduce((sum, length) => sum + length, 0);
  if (total > PLAN_LIMITS.total) return { problem: `the texts have ${total} characters in total; at most ${PLAN_LIMITS.total}` };
  return { plan };
}

export const PlanDecision = z.enum(["approve", "change", "without"]);
export type PlanDecision = z.infer<typeof PlanDecision>;

// A question of an approved plan with what counts for it. own false: the person took the suggestion.
export const PlanAnswer = z.object({ question: z.string(), answer: z.string(), own: z.boolean() });
export type PlanAnswer = z.infer<typeof PlanAnswer>;

// The id that the agents and the pages name a question of the plan with, by its position from 0.
export const planQuestionId = (index: number): string => `Q${index + 1}`;

// For each open decision of a report the question of the plan that the agent says it is about. It only adds the
// person's answer beside the decision: the decision stays open, so a wrong id hides nothing.
export function planQuestionsOf(
  report: { open_decisions: readonly string[]; open_decisions_plan?: readonly string[] | undefined } | undefined,
  answers: readonly PlanAnswer[] | undefined,
): ((PlanAnswer & { id: string }) | undefined)[] {
  const named = report?.open_decisions_plan;
  const known = named !== undefined && named.length === report?.open_decisions.length;
  return (report?.open_decisions ?? []).map((_, entry) => {
    const number = /^\s*Q([1-9]\d?)\s*$/i.exec((known ? named[entry] : undefined) ?? "")?.[1];
    const answer = number === undefined ? undefined : answers?.[Number(number) - 1];
    return answer === undefined ? undefined : { ...answer, id: planQuestionId(Number(number) - 1) };
  });
}

// All that the change request and the kept patch say about the plan: never its text, which may hold internal answers.
export const PLAN_APPROVED_LINE = "A person approved a plan before the code was written.";

// POST /api/runs/:id/plan. number and hash: those of the plan on the screen. answers: with approve only, for the
// questions the person answered in own words, by their position from 0; every other question takes its suggestion.
export const PlanDecisionRequest = z
  .object({
    number: z.number().int().positive(),
    hash: z.string().min(1).max(100),
    decision: PlanDecision,
    answers: z.array(z.object({ question: z.number().int().nonnegative(), answer: z.string().max(PLAN_LIMITS.person) })).max(PLAN_LIMITS.questions).optional(),
    // change only: what must be different. Required when there is a plan.
    text: z.string().max(PLAN_LIMITS.person).optional(),
  })
  .refine((r) => r.answers === undefined || r.decision === "approve", "answers go with approve only")
  .refine((r) => r.text === undefined || r.decision === "change", "text goes with change only");
export type PlanDecisionRequest = z.infer<typeof PlanDecisionRequest>;

type EventOf<T extends Event["type"]> = Extract<Event, { type: T }>;

// Where the plan step of a run stands, from its events (foldPlan).
export type PlanState = {
  // How many planning sessions were asked for.
  requests: number;
  // The last one.
  request: EventOf<"plan.requested"> | undefined;
  // The plan, or the answer that is none, that waits for a person. Absent while a session works on it.
  proposal: EventOf<"plan.proposed"> | undefined;
  // The last real plan that the person asked to have changed, for the next session.
  previous: EventOf<"plan.proposed"> | undefined;
  corrections: string[];
  // approve or without: the run may write code.
  decided: EventOf<"plan.decided"> | undefined;
};

export const emptyPlanState = (): PlanState => ({ requests: 0, request: undefined, proposal: undefined, previous: undefined, corrections: [], decided: undefined });

// Pure. Every plan event is written by the server only, so a caller folds only events whose origin may write them.
export function foldPlan(state: PlanState, event: Event): PlanState {
  switch (event.type) {
    case "plan.requested":
      return { ...state, requests: state.requests + 1, request: event, proposal: undefined };
    case "plan.proposed":
      return { ...state, proposal: event };
    case "plan.decided":
      if (event.decision !== "change") return { ...state, decided: event };
      // An answer that was no plan does not replace the last plan the person read.
      return { ...state, previous: state.proposal?.plan === undefined ? state.previous : state.proposal, proposal: undefined, corrections: event.text === undefined ? state.corrections : [...state.corrections, event.text] };
    default:
      return state;
  }
}
