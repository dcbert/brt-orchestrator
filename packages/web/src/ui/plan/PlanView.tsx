import { hasVisibleText, PLAN_LIMITS, ticketLabel, type Plan, type PlanDecisionRequest, type PlanState, type Run } from "@brt/protocol";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { decidePlan } from "../../api.ts";
import { useSendBack } from "../run/follow-work.ts";
import { waitsSince } from "../../board/model.ts";
import { Disclosure } from "../../components/app/disclosure.tsx";
import { FactList } from "../../components/app/fact-list.tsx";
import { Mark } from "../../components/app/mark.tsx";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "../../components/ui/alert-dialog.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Textarea } from "../../components/ui/textarea.tsx";
import { isUnknownEvent, type FeedEvent } from "../../feed/feed-event.ts";
import { useFeed, useFeedStore, useNow } from "../../feed/react.tsx";
import { useMachineName } from "../../fleet/useMachineName.ts";
import { agoLong, atLeast, cost, turnOpen, withOpenTurn } from "../../format.ts";
import { emptyEntry, leftAfter, without, type PlanEntry } from "../../plan/draft.ts";
import { approveLabel, tooLittleLeft, WORKSPACE_DAYS } from "../../plan/model.ts";
import { cn } from "../../lib/utils.ts";
import { useDraft } from "../evaluate/draft.ts";
import { visible, visibleDeep } from "../evaluate/shown.tsx";
import { CostLimitForm } from "../run/CostLimit.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { AsWritten, MarkdownLine } from "../shared/Markdown.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { Notice } from "../shared/Notice.tsx";
import { KeptText } from "./KeptText.tsx";
import { PLAN_HEADING, PlanChanges, PlanPart } from "./PlanContent.tsx";

interface Props {
  run: Run;
  events: readonly FeedEvent[];
  state: PlanState;
  // "main @ 4be1c0f", or null while it is not known.
  base: string | null;
  // The ticket or the typed task, one step away.
  ticket: ReactNode;
  // The number of the plan the person has been reading, and the one they asked to have replaced.
  read: number | null;
  onRead: (number: number) => void;
  onAsked: (number: number) => void;
  asked: number | null;
}

type Send = Pick<PlanDecisionRequest, "decision" | "answers" | "text">;

// The page of a plan that waits for a person: what the agent will do, then its questions, then one decision.
export function PlanView({ run, events, state, base, ticket, read, onRead, asked, onAsked }: Props) {
  const store = useFeedStore();
  const proposal = state.proposal;
  const [draft, change] = useDraft(run.id);
  const number = proposal?.number ?? 0;
  const questions = proposal?.plan?.questions ?? [];
  const entry = draft.plan?.[number] ?? emptyEntry(questions.map((q) => visible(q.question)));
  const edit = (next: (now: PlanEntry) => PlanEntry) =>
    change((now) => ({ plan: { ...now.plan, [number]: next(now.plan?.[number] ?? entry) } }));

  // Another plan in the place of the one that was read: nothing may be approved before the person says to read it.
  const replaced = read !== null && read !== number && read !== asked;
  useEffect(() => {
    if (!replaced && number > 0 && read !== number) onRead(number);
  }, [replaced, number, read, onRead]);

  const sending = useRef(false);
  const sendBack = useSendBack();
  const send = useMutation({
    mutationFn: ({ body }: { body: PlanDecisionRequest; sent: PlanEntry }) => decidePlan(run.id, body),
    onMutate: sendBack,
    onSuccess: (next, { body, sent }, accepted) => {
      accepted();
      store.upsertRun(next);
      change((now) => {
        const stored = now.plan?.[body.number];
        if (stored === undefined) return {};
        const left = leftAfter(stored, sent, body.decision === "change");
        return { plan: left === null ? without(now.plan ?? {}, String(body.number)) : { ...now.plan, [body.number]: left } };
      });
    },
    onSettled: () => {
      sending.current = false;
    },
  });
  const decide = (body: Send) => {
    if (proposal === undefined || sending.current) return;
    sending.current = true;
    if (body.decision === "change") onAsked(proposal.number);
    send.mutate({ body: { number: proposal.number, hash: proposal.hash, ...body }, sent: entry });
  };
  // A refusal of the cost limit says nothing once the limit is another.
  const limit = run.limits?.max_cost_usd;
  const reset = send.reset;
  useEffect(() => reset(), [limit, reset]);

  // The element a button gave way to takes the focus, so the keyboard keeps its place.
  const [focus, setFocus] = useState<string | null>(null);
  useEffect(() => {
    if (focus === null) return;
    document.getElementById(focus)?.focus();
    setFocus(null);
  }, [focus]);
  const ids = useId();

  if (proposal === undefined) return null;
  const plan: Plan | undefined = proposal.plan === undefined ? undefined : visibleDeep(proposal.plan);
  const own = Object.values(entry.picks).filter((text) => text !== null).length;
  const open = questions.filter((_, i) => entry.picks[i] === undefined).length;
  const empty = Object.values(entry.picks).some((text) => text !== null && !hasVisibleText(text));

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="plan">
      <div key={number} className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col lg:flex-row lg:items-start">
          <div className="min-w-0 flex-1 px-6 py-6 text-body text-fg max-sm:px-4 lg:order-2">
            <div className="min-[1680px]:grid min-[1680px]:grid-cols-[minmax(0,56rem)_minmax(0,44rem)] min-[1680px]:items-start min-[1680px]:gap-x-14">
              <div className="max-w-4xl space-y-8">
                <KeptText runId={run.id} waiting={number} latest={number} />
                {plan === undefined ? (
                  <Unreadable proposal={proposal} attempts={state.request?.attempt ?? 1} />
                ) : (
                  <>
                    <div>
                      <h2 {...PLAN_HEADING}>{number > 1 ? `Plan ${number}` : "Plan"}</h2>
                      <p className="mt-1 text-muted">The agent wrote this text. Nothing here was checked.</p>
                    </div>
                    <PlanChanges plan={plan} noChange="The plan names no change. If you approve it, the agent writes the code now, and you see what it changed only at the evaluation." />
                    {plan.questions.length > 0 && (
                      <PlanPart title={`${plan.questions.length} ${plan.questions.length === 1 ? "question" : "questions"} for you`}>
                        <AsWritten lines={plan.questions.flatMap((q) => [q.question, q.suggestion, q.why])}>
                          <ul className="divide-y divide-line rounded-lg border border-line bg-surface px-5 max-sm:px-4">
                            {plan.questions.map((q, i) => {
                              const pick = entry.picks[i];
                              const take = `${ids}-take-${i}`;
                              const undo = `${ids}-undo-${i}`;
                              const field = `${ids}-answer-${i}`;
                              const set = (value: string | null | undefined) =>
                                edit((now) => ({
                                  ...now,
                                  picks: value === undefined ? without(now.picks, String(i)) : { ...now.picks, [i]: value },
                                  ...(typeof value === "string" && value !== "" ? { typed: { ...now.typed, [i]: value } } : {}),
                                }));
                              return (
                                <li key={i} className="flex gap-2.5 py-3.5 [overflow-wrap:anywhere]" data-testid="plan-question">
                                  <Mark kind={pick === undefined ? "todo" : "past"} className="mt-[3px]" />
                                  <div className="min-w-0 flex-1 space-y-1">
                                    <p id={`${ids}-q-${i}`} className="font-semibold text-ink">
                                      <MarkdownLine text={q.question} />
                                    </p>
                                    <p>
                                      The agent suggests: <MarkdownLine text={q.suggestion} />
                                    </p>
                                    {q.why !== "" && (
                                      <p className="text-muted">
                                        <MarkdownLine text={q.why} />
                                      </p>
                                    )}
                                    {typeof pick === "string" && (
                                      <div className="space-y-1 pt-1.5">
                                        <label htmlFor={field} className="block font-medium">
                                          Your answer
                                        </label>
                                        <Textarea id={field} value={pick} maxLength={PLAN_LIMITS.person} onChange={(e) => set(e.target.value)} aria-describedby={`${ids}-q-${i}`} aria-invalid={!hasVisibleText(pick)} />
                                      </div>
                                    )}
                                    <div className="flex flex-wrap items-center gap-2 pt-1.5">
                                      {pick === undefined ? (
                                        <>
                                          <Button id={take} type="button" variant="outline" size="sm" aria-describedby={`${ids}-q-${i}`} onClick={() => (set(null), setFocus(undo))}>
                                            Take the suggestion
                                          </Button>
                                          <Button type="button" variant="ghost" size="sm" aria-describedby={`${ids}-q-${i}`} onClick={() => (set(entry.typed?.[i] ?? ""), setFocus(field))}>
                                            Answer…
                                          </Button>
                                        </>
                                      ) : (
                                        <>
                                          <span>{pick === null ? "You take the suggestion." : "Your answer counts."}</span>
                                          <Button id={undo} type="button" variant="link" size="xs" aria-describedby={`${ids}-q-${i}`} onClick={() => (set(undefined), setFocus(take))}>
                                            Undo
                                          </Button>
                                        </>
                                      )}
                                    </div>
                                  </div>
                                </li>
                              );
                            })}
                          </ul>
                        </AsWritten>
                      </PlanPart>
                    )}
                  </>
                )}
              </div>
              <div className="max-w-4xl max-[1679px]:mt-8 min-[1680px]:border-l min-[1680px]:border-line min-[1680px]:pl-14">{ticket}</div>
            </div>
          </div>
          <Facts run={run} events={events} state={state} base={base} />
        </div>
      </div>
      <DecisionBar
        key={`bar-${number}`}
        run={run}
        readable={plan !== undefined}
        label={approveLabel(questions.length, own)}
        questions={questions.length}
        open={open}
        empty={empty}
        correcting={entry.correcting === true}
        correction={entry.correction ?? ""}
        onCorrecting={(on) => edit((now) => ({ ...now, correcting: on }))}
        onCorrection={(text) => edit((now) => ({ ...now, correction: text }))}
        noChange={plan !== undefined && plan.changes.length === 0}
        replacedBy={replaced ? number : null}
        onReadNew={() => {
          onRead(number);
          document.querySelector<HTMLElement>("[data-plan-heading]")?.focus();
        }}
        onApprove={() => {
          const answers = Object.entries(entry.picks).flatMap(([i, text]) => (text === null ? [] : [{ question: Number(i), answer: text }]));
          decide({ decision: "approve", ...(answers.length > 0 ? { answers } : {}) });
        }}
        onChange={(text) => decide({ decision: "change", ...(text === "" ? {} : { text }) })}
        onWithout={() => decide({ decision: "without" })}
        onOpenQuestion={() => {
          const first = questions.findIndex((_, i) => entry.picks[i] === undefined);
          setFocus(`${ids}-take-${Math.max(0, first)}`);
        }}
        pending={send.isPending}
        error={send.error?.message}
      />
    </div>
  );
}

function Unreadable({ proposal, attempts }: { proposal: NonNullable<PlanState["proposal"]>; attempts: number }) {
  const [shown, setShown] = useState(true);
  return (
    <>
      <div className="space-y-2">
        <h2 {...PLAN_HEADING}>{proposal.text === undefined ? "There is no plan" : "The agent gave no plan that can be read"}</h2>
        <p>
          {attempts > 1 && "BRT asked two times. "}There is nothing to approve: ask again, go on without a plan, or stop the run.
        </p>
        {proposal.problem !== undefined && (
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-muted">
            What is wrong: <bdi>{visible(proposal.problem)}</bdi>
          </p>
        )}
      </div>
      {proposal.text !== undefined && (
        <Disclosure label="The last answer of the agent" open={shown} onOpenChange={setShown}>
          <p className="rounded-md border border-line px-3 py-2.5 whitespace-pre-wrap [overflow-wrap:anywhere]" data-testid="plan-answer">
            <bdi>{visible(proposal.text)}</bdi>
          </p>
        </Disclosure>
      )}
    </>
  );
}

function Facts({ run, events, state, base }: { run: Run; events: readonly FeedEvent[]; state: PlanState; base: string | null }) {
  const now = useNow(60_000);
  const [asked, setAsked] = useState(false);
  const fetched = events.findLast((e) => !isUnknownEvent(e) && e.envelope.event.type === "ticket.fetched");
  const read = fetched === undefined || isUnknownEvent(fetched) ? null : agoLong(fetched.envelope.ts, now);
  const corrections = state.corrections.length;
  const price = cost(run.usage?.cost_usd_estimate);
  const soFar = withOpenTurn(price === null ? null : `${atLeast(run.usage)}~${price} (estimate)`, turnOpen(run), run.usage?.cost_usd_estimate);
  const until = new Date(Date.parse(waitsSince(run)) + WORKSPACE_DAYS * 86_400_000).toLocaleDateString("en-GB", { day: "numeric", month: "long" });
  const name = run.ticket === undefined ? null : ticketLabel(run.ticket);
  return (
    <aside aria-label="About this plan" className="space-y-4 px-6 py-6 text-body text-fg max-lg:border-t max-lg:border-line max-sm:px-4 lg:order-1 lg:w-80 lg:shrink-0 lg:self-stretch lg:border-r lg:border-line">
      <FactList
        facts={[
          { label: "Plan", value: `${state.proposal?.number ?? 1}${corrections > 0 ? `, after ${corrections} ${corrections === 1 ? "correction" : "corrections"}` : ""}` },
          run.task !== undefined
            ? { label: "Task", value: "Typed task" }
            : { label: "Ticket", value: `${name ?? "?"}${read === null ? "" : `, read ${read}`}` },
          ...(base === null ? [] : [{ label: "Code", value: <span className="font-mono">{base}</span> }]),
          ...(soFar === null ? [] : [{ label: "Cost so far", value: soFar }]),
        ]}
      />
      {run.task === undefined && <p className="text-muted">Later changes of the ticket are not in this run.</p>}
      <p>No code is written yet.</p>
      <p className="text-muted">
        A worker removes the workspace after {WORKSPACE_DAYS} days without activity (its default), here about {until}. After that, start the run again.
      </p>
      {corrections > 0 && (
        <Disclosure label={`Corrections asked for (${corrections})`} open={asked} onOpenChange={setAsked}>
          <ul className="space-y-2">
            {state.corrections.map((text, i) => (
              <li key={i} className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                <bdi>{visible(text)}</bdi>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
    </aside>
  );
}

const PHONE_BUTTON = "max-sm:w-full";

interface BarProps {
  run: Run;
  readable: boolean;
  label: string;
  questions: number;
  open: number;
  // An own answer is still empty.
  empty: boolean;
  correcting: boolean;
  correction: string;
  onCorrecting: (on: boolean) => void;
  onCorrection: (text: string) => void;
  // The plan names no change: a new one is the better step than an approval.
  noChange: boolean;
  // The number of a plan that took the place of the one that was read, until the person says to read it.
  replacedBy: number | null;
  onReadNew: () => void;
  onApprove: () => void;
  onChange: (text: string) => void;
  onWithout: () => void;
  onOpenQuestion: () => void;
  pending: boolean;
  error: string | undefined;
}

function DecisionBar({ run, readable, label, questions, open, empty, correcting, correction, onCorrecting, onCorrection, noChange, replacedBy, onReadNew, onApprove, onChange, onWithout, onOpenQuestion, pending, error }: BarProps) {
  const away = useFeed((s) => (run.machine_id ? s.machines[run.machine_id]?.online === false : false));
  const machine = useMachineName(run.machine_id) ?? run.machine_id;
  const [confirming, setConfirming] = useState(false);
  const fieldId = useId();
  const whyId = useId();
  const openId = `${fieldId}-open`;
  const short = tooLittleLeft(run);
  const limit = run.limits?.max_cost_usd;
  const why = !correcting && empty ? "Write your answer, or take the suggestion." : null;
  // A plan that cannot be read can be asked for again without a word.
  const needsText = correcting && readable && !hasVisibleText(correction);
  // Where the focus goes once the form opened or closed.
  const next = useRef<string | null>(null);
  useEffect(() => {
    if (next.current !== null) document.getElementById(next.current)?.focus();
    next.current = null;
  }, [correcting]);
  const start = () => {
    next.current = fieldId;
    onCorrecting(true);
  };
  const close = () => {
    next.current = openId;
    onCorrecting(false);
  };

  return (
    <div className="max-h-[60%] shrink-0 space-y-2 overflow-y-auto border-t border-line-strong bg-surface px-6 py-3 text-body text-fg max-sm:px-4" data-testid="plan-bar">
      {away && <MarkedLine kind="need">The worker {machine} is away. You can decide now; the run goes on when it is back.</MarkedLine>}
      {(short || (run.workspace === undefined && error !== undefined && /limit/.test(error))) && (
        <Notice tone="warning" live={false}>
          <div className="space-y-2" data-testid="plan-limit">
            {short && limit !== undefined && (
              <p>
                Too little is left of the cost limit of ${limit.toFixed(2)} to go on.{" "}
                {run.workspace === undefined ? "Raise the limit to decide about the plan, or stop the run." : "A run over several repositories cannot raise it: stop the run, and start a new one with a higher limit."}
              </p>
            )}
            {run.workspace === undefined && <CostLimitForm run={run} submitLabel="Raise the limit" />}
          </div>
        </Notice>
      )}
      {error !== undefined && <Notice>{error}</Notice>}
      {/* With too little money every decision would be refused: the limit comes first. */}
      {replacedBy !== null ? (
        <div className="flex flex-col items-start gap-2" data-testid="plan-replaced">
          <p className="flex items-center gap-2 font-semibold text-ink" role="status">
            <Mark kind="need" />
            Plan {replacedBy} replaced the plan you were reading.
          </p>
          <Button type="button" onClick={onReadNew}>
            Read plan {replacedBy}
          </Button>
        </div>
      ) : short ? null : correcting ? (
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!needsText && !pending) onChange(hasVisibleText(correction) ? correction.trim() : "");
          }}
          onKeyDown={(e) => {
            // The Escape that closes the popup of an input method is not for the form.
            if (e.key === "Escape" && !e.nativeEvent.isComposing) close();
          }}
        >
          <label htmlFor={fieldId} className="block font-semibold text-ink">
            {readable ? "What must be different in the plan?" : "Anything the agent must know (optional)"}
          </label>
          <Textarea id={fieldId} value={correction} maxLength={PLAN_LIMITS.person} onChange={(e) => onCorrection(e.target.value)} />
          <div className="flex flex-wrap items-center justify-end gap-2">
            <span className="min-w-52 flex-1 text-muted">The agent writes a new plan.{questions > 0 && " Your answers are not sent with it."}</span>
            <Button type="button" variant="ghost" className={PHONE_BUTTON} onClick={close}>
              Cancel
            </Button>
            <Button type="submit" className={PHONE_BUTTON} disabled={needsText || pending}>
              {pending && <SpinnerIcon size={14} />}
              Ask for a new plan
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex min-w-56 flex-1 flex-wrap items-center gap-x-2 gap-y-1 max-sm:w-full max-sm:flex-none">
            <Mark kind="need" />
            <b className="font-semibold text-ink">Your decision</b>
            {questions > 0 &&
              (open > 0 ? (
                <Button type="button" variant="link" size="xs" className="h-auto px-0 text-body" onClick={onOpenQuestion}>
                  {open} of {questions} {questions === 1 ? "question" : "questions"} open
                </Button>
              ) : (
                <span className="text-muted">All questions answered</span>
              ))}
            {why !== null && (
              <span id={whyId} className="text-muted">
                {why}
              </span>
            )}
          </div>
          {readable ? (
            <>
              <Button id={openId} type="button" variant={noChange ? "default" : "outline"} className={cn(PHONE_BUTTON, noChange && "order-last")} onClick={start}>
                Correct the plan…
              </Button>
              <Button type="button" variant={noChange ? "outline" : "default"} className={PHONE_BUTTON} onClick={onApprove} disabled={why !== null || pending} aria-describedby={why !== null ? whyId : undefined}>
                {pending && <SpinnerIcon size={14} />}
                {label}
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="outline" className={PHONE_BUTTON} onClick={() => setConfirming(true)} disabled={pending}>
                Go on without a plan…
              </Button>
              <Button id={openId} type="button" className={PHONE_BUTTON} onClick={start} disabled={pending}>
                Ask again…
              </Button>
            </>
          )}
        </div>
      )}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent className="sm:max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>Go on without a plan?</AlertDialogTitle>
            <AlertDialogDescription className="text-left">The agent starts to write code. You see its choices only at the evaluation.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel variant="ghost">Cancel</AlertDialogCancel>
            <Button
              type="button"
              onClick={() => {
                setConfirming(false);
                onWithout();
              }}
            >
              Go on without a plan
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
