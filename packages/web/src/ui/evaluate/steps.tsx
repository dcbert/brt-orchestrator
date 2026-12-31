import { Fragment, useState, type ReactNode } from "react";
import { Mark, type MarkKind } from "../../components/app/mark.tsx";
import { Button } from "../../components/ui/button.tsx";
import { cn } from "../../lib/utils.ts";
import { FileName } from "./change.tsx";
import type { FileEntry, Stop } from "./path.ts";
import { plural } from "./shared.tsx";
import { AgentText } from "./shown.tsx";

// A list longer than this shows its first files, and the rest one step away.
export const FILES_SHOWN = 30;

type StopMark = "over" | "open" | "problem" | "done" | "unread" | "pending" | "unchecked";

const MARK: Record<StopMark, { kind: MarkKind; word: string }> = {
  open: { kind: "todo", word: "Needs your answer: " },
  problem: { kind: "todo", word: "Problem: " },
  done: { kind: "past", word: "Done: " },
  over: { kind: "past", word: "" },
  unread: { kind: "todo", word: "Not opened: " },
  unchecked: { kind: "todo", word: "Not checked: " },
  pending: { kind: "todo", word: "Not finished: " },
};

const Sign = ({ kind }: { kind: MarkKind }) => <Mark kind={kind} className="mt-[3px]" />;

export function Leaf({ id, current, mark, tone, children, onGo }: { id: string; current: string; mark: StopMark; tone?: "failed" | undefined; children: ReactNode; onGo: (id: string) => void }) {
  const on = id === current;
  return (
    <Button
      type="button"
      variant="ghost"
      className={cn("h-auto w-full items-start justify-start gap-2.5 px-2 py-1.5 text-left text-body font-normal whitespace-normal text-fg", on && "bg-raised font-semibold text-ink")}
      aria-current={on ? "true" : undefined}
      data-stop={id}
      onClick={() => onGo(id)}
    >
      <Sign kind={tone === "failed" && mark !== "done" && mark !== "over" ? "failed" : MARK[mark].kind} />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <span className="sr-only">{MARK[mark].word}</span>
        {children}
      </span>
    </Button>
  );
}

// Only a step says in colour that it waits for the person; its rows have an open square until they are settled.
function Step({ number, name, stop, state, mark, open, onOpen, children }: { stop?: string; number: number; name: string; state: ReactNode; mark: StopMark; open: boolean; onOpen: () => void; children?: ReactNode }) {
  return (
    <li className="border-b border-line py-1.5" data-testid={`step-${number}`}>
      <Button type="button" variant="ghost" className="h-auto w-full items-start justify-start gap-2.5 px-2 py-1.5 text-left whitespace-normal" aria-expanded={children ? open : undefined} data-stop={stop} onClick={onOpen}>
        <Sign kind={mark === "open" ? "need" : MARK[mark].kind} />
        <span className="min-w-0 flex-1">
          {mark === "open" && <span className="sr-only">Needs you: </span>}
          <span className="block text-body font-bold text-ink">
            {number}. {name}
          </span>
          <span className={cn("block text-body font-normal", mark === "open" ? "text-fg" : "text-muted")} data-testid={`step-${number}-state`}>
            {state}
          </span>
        </span>
      </Button>
      {open && children && <ul className="mt-1 space-y-0.5 pl-4">{children}</ul>}
    </li>
  );
}

const CHECKS_KIND = { ok: "past", failed: "failed", pending: "todo", unchecked: "todo" } as const;

export type PointLeaf = { id: string; name: string; failed: boolean };
// mark: what is different since the person answered last.
export type QuestionLeaf = { id: string; name: string; mark?: string | undefined };

function FileLeaves({ files, current, done, over, onGo }: { files: readonly FileEntry[]; current: string; done: ReadonlySet<string>; over: boolean; onGo: (id: string) => void }) {
  const [every, setEvery] = useState(false);
  // A file with a problem and the open one are never behind "Show more".
  const shown = every ? files : files.filter((f, i) => i < FILES_SHOWN || f.reason?.problem === true || `file:${f.id}` === current);
  return (
    <>
      {shown.map((f, i) => {
        const id = `file:${f.id}`;
        return (
          <Fragment key={id}>
            {f.repo !== undefined && f.repo !== shown[i - 1]?.repo && <li className="px-2 pt-1 text-body font-medium text-muted">Repo {f.repo}</li>}
            <li>
              <Leaf id={id} current={current} mark={over ? "over" : done.has(id) ? "done" : "unread"} onGo={onGo}>
                <span className="font-mono text-body break-all">
                  <FileName name={f.path} inRow />
                </span>{" "}
                <span className="text-body font-normal text-muted tabular-nums">+{f.added}</span>
                {f.removed > 0 && <span className="text-body font-normal text-muted tabular-nums"> −{f.removed}</span>}
                {f.reason?.problem && <span className="block text-body font-normal text-fg">{f.reason.mark}</span>}
              </Leaf>
            </li>
          </Fragment>
        );
      })}
      {shown.length < files.length && (
        <li>
          <Button type="button" variant="link" size="xs" className="px-2" onClick={() => setEvery(true)}>
            Show {plural(files.length - shown.length, "more file", "more files")}
          </Button>
        </li>
      )}
    </>
  );
}

export function Steps({
  headline,
  byAgent,
  missing,
  verify,
  stale,
  waits,
  over,
  stops,
  current,
  points,
  questions,
  firstState,
  files,
  plan,
  changeLine,
  lastStep,
  checks,
  onGo,
}: {
  headline: ReactNode;
  // The headline holds words of the agent.
  byAgent: boolean;
  // A verify-only run that ended: nothing of it is on its way.
  verify: boolean;
  // See missingProof.
  missing: { pending: readonly string[]; other: readonly string[] };
  // The run changed and the evidence of now is not here yet.
  stale: boolean;
  // The run waits for the person.
  waits: boolean;
  // A person or the server decided: nothing here asks for anything any more.
  over: boolean;
  stops: readonly Stop[];
  current: string;
  points: readonly PointLeaf[];
  // Decisions and earlier blockers, in the order of the steps.
  questions: readonly QuestionLeaf[];
  // What step 1 holds, in the words of the one count.
  firstState: readonly string[];
  files: readonly FileEntry[];
  // The run had a plan step, so the plan is read beside the change.
  plan: boolean;
  changeLine: string;
  lastStep: { name: string; state: string };
  checks: { mark: "ok" | "failed" | "pending" | "unchecked"; text: string };
  onGo: (id: string) => void;
}) {
  const done = new Set(stops.filter((s) => s.done).map((s) => s.id));
  const stop = new Map(stops.map((s) => [s.id, s]));
  const first = [...questions, ...points];
  const reads = ["report", ...(plan ? ["plan"] : []), ...files.map((f) => `file:${f.id}`)];
  const step = current === "decide" ? 3 : reads.includes(current) || current === "all-files" ? 2 : first.some((i) => i.id === current) ? 1 : 0;
  const lacking = stale ? ["loading the new evidence"] : [...missing.pending, ...(points.length === 0 ? missing.other : [])];
  const proven = !stale && missing.pending.length + missing.other.length === 0;
  const left = first.filter((i) => !done.has(i.id)).length;
  const answerMark: StopMark = over ? "over" : left > 0 ? (waits ? "open" : "unread") : stale || missing.pending.length > 0 ? "pending" : proven || first.length > 0 ? "done" : verify ? "unchecked" : "pending";
  const answerState = [...(firstState.length > 0 ? firstState : ["Nothing to answer"]), ...lacking].join(", ");
  const toStep = (ids: readonly string[]) => () => {
    const next = ids.find((id) => !done.has(id)) ?? ids[0];
    if (next !== undefined) onGo(next);
  };
  const readAll = reads.every((id) => done.has(id));
  return (
    <div className="space-y-3 px-4 py-6 max-sm:px-2 max-md:py-4">
      <div className="space-y-1 px-2">
        {byAgent && <p className="text-body text-muted">The agent says:</p>}
        <h2 className="line-clamp-4 text-title font-bold [overflow-wrap:anywhere]" data-testid="headline">
          {headline}
        </h2>
      </div>
      <ol>
        <Step number={1} name="Answer and check" state={answerState} mark={answerMark} open={step === 1} onOpen={toStep(first.map((i) => i.id))}>
          {first.length > 0 ? (
            <>
              {questions.map((q) => (
                <li key={q.id}>
                  <Leaf id={q.id} current={current} mark={over ? "over" : done.has(q.id) ? "done" : stop.get(q.id)?.question ? "open" : "unread"} onGo={onGo}>
                    {q.mark !== undefined && <span className="block text-body font-normal text-muted">{q.mark}</span>}
                    <span className="line-clamp-3">
                      <AgentText text={q.name} />
                    </span>
                  </Leaf>
                </li>
              ))}
              {points.map((p) => (
                <li key={p.id}>
                  <Leaf id={p.id} current={current} mark={over ? "over" : done.has(p.id) ? "done" : "problem"} tone={p.failed ? "failed" : undefined} onGo={onGo}>
                    <AgentText text={p.name} />
                  </Leaf>
                </li>
              ))}
            </>
          ) : null}
        </Step>
        <Step number={2} name="Read the change" state={changeLine} mark={over ? "over" : readAll ? "done" : "unread"} open={step === 2} onOpen={toStep(reads)}>
          <li>
            <Leaf id="report" current={current} mark={over ? "over" : done.has("report") ? "done" : "unread"} onGo={onGo}>
              Ticket and what the agent did
            </Leaf>
          </li>
          {plan && (
            <li>
              <Leaf id="plan" current={current} mark={over ? "over" : done.has("plan") ? "done" : "unread"} onGo={onGo}>
                Plan and change
              </Leaf>
            </li>
          )}
          <FileLeaves files={files} current={current} done={done} over={over} onGo={onGo} />
          <li>
            <Button type="button" variant="link" size="xs" className={cn("px-2", current === "all-files" && "font-semibold underline")} data-stop="all-files" aria-current={current === "all-files" ? "true" : undefined} onClick={() => onGo("all-files")}>
              {files.length > 0 ? "All files on one page" : "The change and its repos"}
            </Button>
          </li>
        </Step>
        <Step number={3} name={lastStep.name} stop="decide" state={lastStep.state} mark={waits ? "unread" : lastStep.name === "Result" ? "done" : "unread"} open={false} onOpen={() => onGo("decide")} />
      </ol>
      <Button
        type="button"
        variant="ghost"
        className={cn("h-auto w-full items-start justify-start gap-2.5 px-2 py-1.5 text-left text-body font-normal whitespace-normal text-fg", current === "checks" && "bg-raised font-semibold text-ink")}
        aria-current={current === "checks" ? "true" : undefined}
        data-stop="checks"
        onClick={() => onGo("checks")}
      >
        <Sign kind={CHECKS_KIND[checks.mark]} />
        <span className="min-w-0 flex-1" data-testid="checks-line">
          {checks.text}
        </span>
      </Button>
    </div>
  );
}
