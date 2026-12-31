import type { Plan, PlanAnswer } from "@brt/protocol";
import type { ReactNode } from "react";
import { AsWritten, Markdown, MarkdownLine } from "../shared/Markdown.tsx";

// A plan has no links and no pictures: an address in it is only text. Its marks, as backticks and stars, are rendered,
// and "Show as written" gives the text as the agent sent it.

// The heading of what the plan step shows now: the focus goes there when it changes.
export const PLAN_HEADING = { tabIndex: -1, "data-plan-heading": true, className: "text-lead font-bold" } as const;

export function PlanPart({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-title font-bold">{title}</h3>
      {children}
    </section>
  );
}

const Lines = ({ items }: { items: readonly string[] }) => (
  <ul className="max-w-prose list-disc space-y-1.5 pl-5 marker:text-muted">
    {items.map((item, i) => (
      <li key={i} className="[overflow-wrap:anywhere]">
        <MarkdownLine text={item} />
      </li>
    ))}
  </ul>
);

// What the agent says it will do, in short form. It stands before the questions, so nobody approves without it.
export function PlanChanges({ plan, noChange = "The plan names no change." }: { plan: Plan; noChange?: string }) {
  return (
    <AsWritten className="space-y-8" texts={[plan.goal]} lines={[...plan.changes.map((c) => c.what), ...plan.checks, ...plan.not_doing]}>
      <PlanPart title="Goal">
        <Markdown by="agent" size="read" links={false} className="text-ink" text={plan.goal} />
      </PlanPart>
      <PlanPart title="What changes">
        {plan.changes.length === 0 ? (
          <p className="text-muted">{noChange}</p>
        ) : (
          <ul className="divide-y divide-line rounded-lg border border-line bg-surface px-5 max-sm:px-4">
            {plan.changes.map((change, i) => (
              <li key={i} className="grid gap-x-5 gap-y-0.5 py-3 md:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
                <span className="font-mono [overflow-wrap:anywhere] text-ink">
                  {change.paths.map((path, j) => (
                    <bdi key={j} className="block">
                      {path}
                    </bdi>
                  ))}
                </span>
                <span className="[overflow-wrap:anywhere]">
                  <MarkdownLine text={change.what} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </PlanPart>
      <PlanPart title="How it is tested">{plan.checks.length === 0 ? <p className="text-muted">The plan names no test.</p> : <Lines items={plan.checks} />}</PlanPart>
      {plan.not_doing.length > 0 && (
        <PlanPart title="What it does not do">
          <Lines items={plan.not_doing} />
        </PlanPart>
      )}
    </AsWritten>
  );
}

export function PlanAnswers({ answers }: { answers: readonly PlanAnswer[] }) {
  return (
    <AsWritten lines={answers.flatMap((a) => [a.question, a.answer.replaceAll("\n", " ")])}>
      <ul className="divide-y divide-line border-y border-line">
        {answers.map((a, i) => (
          <li key={i} className="space-y-0.5 py-2 [overflow-wrap:anywhere]">
            <p className="font-semibold text-ink">
              <MarkdownLine text={a.question} />
            </p>
            <p>
              {a.own ? "Own answer: " : "Took the suggestion: "}
              <span className="whitespace-pre-wrap"><MarkdownLine text={a.answer} /></span>
            </p>
          </li>
        ))}
      </ul>
    </AsWritten>
  );
}
