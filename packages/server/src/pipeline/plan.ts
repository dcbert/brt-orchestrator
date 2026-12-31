import { createHash } from "node:crypto";
import { hasVisibleText, PLAN_LIMITS, readPlan, redactStart, redactTokens, type Command, type Event, type Plan, type PlanAnswer, type PlanState, type Run } from "@brt/protocol";
import { lastJsonBlock } from "./json-block.ts";

export type PlanProposal = Omit<Extract<Event, { type: "plan.proposed" }>, "type" | "number" | "hash">;

export const planWaiting = (run: Pick<Run, "plan">, plan: PlanState): boolean => run.plan === true && plan.decided === undefined;

export const PLAN_LOCKED = "A person has not approved a plan of this run yet, so nothing writes, checks or delivers.";

// The one lock of the plan step. A list of what may pass, so a command added later is locked too.
export function planLock(run: Pick<Run, "plan">, plan: PlanState, command: Command): string | null {
  if (!planWaiting(run, plan)) return null;
  switch (command.type) {
    case "run.start":
    case "run.stop":
    case "session.interrupt":
    case "session.end":
      return null;
    case "session.start":
      return command.plan === true && command.read_only && command.stage === "prepare" && command.memory === undefined ? null : PLAN_LOCKED;
    default:
      return PLAN_LOCKED;
  }
}

const redacted = (plan: Plan): Plan => ({
  goal: redactTokens(plan.goal),
  changes: plan.changes.map((c) => ({ paths: c.paths.map((p) => redactTokens(p)), what: redactTokens(c.what) })),
  checks: plan.checks.map((t) => redactTokens(t)),
  not_doing: plan.not_doing.map((t) => redactTokens(t)),
  questions: plan.questions.map((q) => ({ question: redactTokens(q.question), suggestion: redactTokens(q.suggestion), why: redactTokens(q.why) })),
});

// redactStart reads a bounded length only: a text of an agent can be long.
function readable(text: string): string {
  const read = redactStart(text, PLAN_LIMITS.answer);
  return read.cut ? `${read.text}\n[the text is longer and was cut here]` : read.text;
}

export const planProblem = (problem: string, answer?: string): PlanProposal => ({ problem: readable(problem), ...(answer === undefined ? {} : { text: readable(answer) }) });

// The plan in the last message of a planning session. aliases: the repos of a workspace run, where a path must say
// which repo it is in.
export function planOfAnswer(answer: string | undefined, aliases?: readonly string[]): PlanProposal {
  if (answer === undefined) return planProblem("the turn ended without a message of the main agent");
  const block = lastJsonBlock(answer);
  if (block === undefined) return planProblem("the last message has no fenced json block", answer);
  let json: unknown;
  try {
    json = JSON.parse(block);
  } catch {
    return planProblem("the json block of the last message is not valid JSON", answer);
  }
  const read = readPlan(json);
  if ("problem" in read) return planProblem(read.problem, answer);
  const bare = aliases === undefined ? undefined : read.plan.changes.flatMap((c) => c.paths).find((path) => !aliases.includes(path.split("/")[0] ?? ""));
  if (bare !== undefined) return planProblem(`the path "${bare}" does not start with the alias of a repo of this run (${aliases?.join(", ")})`, answer);
  return { plan: redacted(read.plan) };
}

export const planHash = (number: number, proposal: PlanProposal): string =>
  createHash("sha256").update(JSON.stringify([number, proposal.plan ?? null, proposal.problem ?? null, proposal.text ?? null])).digest("hex");

export const proposedEvent = (number: number, proposal: PlanProposal): Extract<Event, { type: "plan.proposed" }> => ({ type: "plan.proposed", number, hash: planHash(number, proposal), ...proposal });

// One answer for each question of the plan, or why the answers given do not fit it.
export function planAnswers(plan: Plan, given: readonly { question: number; answer: string }[]): { answers: PlanAnswer[] } | { refusal: string } {
  const own = new Map<number, string>();
  for (const { question, answer } of given) {
    if (question >= plan.questions.length) return { refusal: `the plan has no question ${question}` };
    if (own.has(question)) return { refusal: `question ${question} is answered twice` };
    if (!hasVisibleText(answer)) return { refusal: `the answer to question ${question} is empty; leave it out to take the suggestion` };
    own.set(question, redactTokens(answer.trim()));
  }
  return { answers: plan.questions.map((q, i) => ({ question: q.question, answer: own.get(i) ?? q.suggestion, own: own.has(i) })) };
}
