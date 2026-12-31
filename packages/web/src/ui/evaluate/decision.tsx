import { changeRequestWords, gateKey, isVerifyOnly, type AnswerDecisionsRequest, type AutoDeliveryActor, type EvidencePack, type MemoryAnchor, type Run } from "@brt/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { hasSession, UNSENT, writtenChanges, type Changes, type Stale } from "./path.ts";
import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { answerDecisions, evaluateRunRemember, HttpError } from "../../api.ts";
import { Mark } from "../../components/app/mark.tsx";
import { AlertDialogDescription } from "../../components/ui/alert-dialog.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Textarea } from "../../components/ui/textarea.tsx";
import { useFeedStore } from "../../feed/react.tsx";
import { mergeHistory } from "../../auto-delivery/merge.ts";
import { NOT_RECORDED, personText } from "../../people/model.ts";
import { cn } from "../../lib/utils.ts";
import { endOf } from "../../line/model.ts";
import { gateWords } from "../../board/model.ts";
import { leftOnRemote } from "./try.tsx";
import { approveRequest, emptyChange, hasDelivery, isWorkspacePack, overrideWords, scopeOf, sizeOnly, uncheckedMerge, uncheckedSentence } from "../../pipeline/evidence.ts";
import { shortSha } from "../../transcript/build.ts";
import { Composer } from "../run/Composer.tsx";
import { useSendBack } from "../run/follow-work.ts";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { NextRound } from "./next-round.tsx";
import { notSentYet } from "./after-answers.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { useRunnerRefusal } from "../shared/state.tsx";
import { useMediaQuery } from "../shared/useMediaQuery.ts";
import { BAR_TITLE_ID, Confirm, RefreshingLine, keepFocus, subjectOf, useOnce, useQuestion } from "./confirm.tsx";
import { announce } from "../../announce.ts";
import { dropSent, readDraft, useDraft, type SentDraft } from "./draft.ts";
import { AnswerError, ApiErrorLine, canDecide, plural, useApproveError, useReveal } from "./shared.tsx";
import { visible } from "./shown.tsx";
import { NO_APPROVAL_OF_CHANGE, WITHOUT_PLAN } from "./plan-change.tsx";
import { gatesState } from "./verdict.tsx";
import { MemoryOutcome, RememberFields, useMemoryOn, useRememberDraft, type MemoryOutcomeState } from "./remember.tsx";
import { OpenItems, WARNINGS_ID, openCount, openItems, openText, type Warning } from "./warnings.tsx";
import { Badge } from "../../components/ui/badge.tsx";

function notPassedText(pack: EvidencePack, failedGates: readonly string[]): string {
  if (emptyChange(pack)) return "The change is empty, so there is nothing to deliver.";
  if (uncheckedMerge(pack)) return "The new base was merged into the run branch, and no check ran on that change yet, so it cannot be approved. Request changes runs Check and Review on it, after the agent worked on your text.";
  if (!hasDelivery(pack)) return "There is no captured change to deliver. Let Check run once.";
  const checked = " Approve only if you checked the change yourself.";
  if (!pack.latest) return `Check did not run after the change.${checked}`;
  if (sizeOnly(pack)) return `Only the size of the change is over the limit: no required gate found a new failure.${overrideWords(pack).more}${checked}`;
  if (pack.latest.passed === true) {
    return `${scopeOf(pack) === "none" ? `${uncheckedSentence(pack)} ` : ""}The session worked after the last gate round, so that verdict is not about the change. Only the change captured for the last gate round can be delivered.${checked}`;
  }
  return `Check did not pass${failedGates.length > 0 ? `: ${failedGates.join(", ")}` : ""}.${checked}`;
}

type Step = "override" | "confirm" | "changes" | "discard";

const NOTHING_TO_CHANGE_NOTE = "Nothing to change.";
const VERIFY_CLOSED_NOTE = "Closed after verify.";
// Room for the form of a change request in the bar, with the evidence readable above it. Else it is a dialog.
const ROOMY = "(min-width: 1200px) and (min-height: 750px)";
const FORM_HEIGHT = 260;

// Whether the form fits under the part of the evidence that always stays in view (its min height, 30vh or 240px). A run
// with several change requests or notices leaves less room at the same window size.
function useRoomFor(bar: HTMLElement | null): boolean {
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    const area = bar?.parentElement;
    if (!area) return;
    const measure = () => {
      if (area.clientHeight > 0) setFits(area.clientHeight >= Math.max(240, window.innerHeight * 0.3) + FORM_HEIGHT);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return () => observer.disconnect();
  }, [bar]);
  return fits;
}

const OFFLINE_ID = "evaluate-offline-reason";
const NOT_PASSED_ID = "approve-reason";
const NO_SESSION_ID = "changes-reason";
const MISSING_ID = "changes-missing";

const describedBy = (...ids: (string | false)[]): { "aria-describedby"?: string } => {
  const list = ids.filter((id): id is string => id !== false);
  return list.length > 0 ? { "aria-describedby": list.join(" ") } : {};
};

// New work does not take back what the first change of the run did to the default branch.
function LandedWarning({ run }: { run: Run }) {
  const history = mergeHistory(run);
  if (history?.landed !== true) return null;
  return (
    <MarkedLine kind="need" testId="landed-warning">
      {history.text} New work does not take that change back.
    </MarkedLine>
  );
}

const TYPE_FROM = {
  chosen: "Chosen at the start of this run.",
  label: "From the label bug of the issue.",
  default: "Nobody chose a type and the issue has no label bug, so BRT took feat.",
  branch: "From the name of the branch.",
} as const;

function CommitType({ commit, open, typed }: { commit: NonNullable<EvidencePack["commit_type"]>; open: boolean; typed: boolean }) {
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-body text-muted" data-testid="commit-type">
      <Badge variant="outline">Type: {commit.type}</Badge>
      <span>
        {typed && commit.from === "default" ? "Nobody chose a type, so BRT took feat." : TYPE_FROM[commit.from]}
        {open && commit.from === "default" && " This run keeps it; a new run can have another type, under Options."}
      </span>
    </p>
  );
}

// The facts of what an approval delivers, beside the evidence. The actions are in the decision bar.
export function DecisionPanel({ run, pack, approvedBy }: { run: Run; pack: EvidencePack; approvedBy?: AutoDeliveryActor | undefined }) {
  const words = changeRequestWords(run.forge);
  const verify = isVerifyOnly(run);
  const tree = pack.tree;
  const trees = pack.trees ?? [];
  const empty = run.state === "to_evaluate" && run.nothing_to_change === true && emptyChange(pack);
  const open = canDecide(run);
  const automatic = run.delivered_by === "auto" || run.automatic_delivery === true;
  const unclear = run.state === "delivered" && !verify && personText(approvedBy) === NOT_RECORDED && endOf(run).state === "past";
  return (
    <section className="space-y-4" data-testid="decision" aria-labelledby="decision-title">
      <header>
        <h2 id="decision-title" className="text-title font-bold">
          {open ? "What you decide on" : automatic ? "Decided by the server" : "Decision"}
        </h2>
        <p className="text-body text-muted">{open ? "One evaluation for the whole run. The actions are in the bar at the bottom." : automatic ? "One decision for the whole run, without a person." : "One evaluation for the whole run."}</p>
      </header>
      <div className="space-y-4">
        {open && pack.plan_step !== undefined && (
          <p className="max-w-prose text-body text-fg" data-testid="decision-plan">
            {pack.plan_step.decision === "approve" ? NO_APPROVAL_OF_CHANGE : WITHOUT_PLAN}
          </p>
        )}
        {verify ? (
          <p className="max-w-prose text-body text-fg" data-testid="verify-only-note">
            A verify-only run: the session was read-only and nothing is delivered. Read its report, then close the run, or ask a follow-up question.
          </p>
        ) : (
          <div className="space-y-1">
            <p className="text-body text-muted">{run.task !== undefined ? "Commit title" : `Commit and ${words.long} title`}</p>
            {pack.commit_title ? (
              <>
                <p className="font-mono text-body break-words text-ink" data-testid="commit-title">
                  {pack.commit_title}
                </p>
                {pack.commit_type && <CommitType commit={pack.commit_type} open={open} typed={run.task !== undefined} />}
              </>
            ) : (
              <p className="text-body text-muted">Not known yet. The server makes it from the report or the ticket title.</p>
            )}
            {isWorkspacePack(pack) && trees.length > 0 ? (
              <p className="text-body text-muted" data-testid="delivers-tree">
                delivers {trees.length} tree{trees.length === 1 ? "" : "s"}:{" "}
                {trees.map((t, i) => (
                  <span key={t.repo}>
                    {i > 0 && ", "}
                    repo {t.repo} <span className="font-mono text-fg">{shortSha(t.tree)}</span>
                  </span>
                ))}
              </p>
            ) : !isWorkspacePack(pack) && tree ? (
              <p className="text-body text-muted" data-testid="delivers-tree">
                {run.task !== undefined ? "keeps" : "delivers"} tree <span className="font-mono text-fg">{shortSha(tree)}</span>
              </p>
            ) : (
              <p className="text-body text-muted" data-testid="delivers-tree">
                {uncheckedMerge(pack) ? "The change with the new base is not captured yet, so there is nothing to deliver." : "No change is captured yet, so there is nothing to deliver."}
              </p>
            )}
            {pack.branch && (
              <p className="text-body text-muted">
                {run.task !== undefined ? "Branch name for your copy:" : "Branch"} <span className="font-mono break-all text-fg">{pack.branch}</span>
                {pack.base_sha && (
                  <>
                    {" "}
                    from <span className="font-mono text-fg">{shortSha(pack.base_sha)}</span>
                  </>
                )}
                {pack.base_date !== undefined && `, a commit of ${pack.base_date}. Nothing was fetched: this is the worker's copy of the repo.`}
              </p>
            )}
          </div>
        )}
        {!open && (
          <p className="max-w-prose text-body text-fg" data-testid="decision-closed">
            {automatic
              ? "No person approved this run: every check of the automatic delivery passed."
              : run.state === "delivered" || run.state === "delivering"
              ? run.merge?.merged_by === "forge"
                ? `No person approved this run here: the ${words.long} was merged on the forge.`
                : unclear
                  ? `This run has ended: the ${words.long} is merged. It is not known whether a person approved it.`
                  : `A person approved this run${personText(approvedBy) === NOT_RECORDED ? ". Who it was is not recorded" : `: ${personText(approvedBy)}`}.`
              : run.state === "discarded" || run.state === "failed"
                ? "This run has ended. No decision is possible."
                : "The pipeline is still working. You can decide when the run is To evaluate or Needs attention."}
          </p>
        )}
        {open && empty && (
          <p className="max-w-prose text-body text-fg" data-testid="nothing-to-change">
            The session changed no file. Read its report. If nothing needs to change, accept that: the run ends and nothing is delivered. {leftOnRemote(run, pack)} If the change is needed, request changes.
          </p>
        )}
        {run.state === "needs_attention" && (
          <div className="border-t border-line pt-4">
            <p className="mb-1.5 text-body font-medium text-fg">Or send a message to the agent</p>
            <LandedWarning run={run} />
            <Composer run={run} framed={false} />
          </div>
        )}
      </div>
    </section>
  );
}

const VERDICT_MARK = { ok: "past", danger: "failed", attention: "need" } as const;

/**
 * The actions of the one human decision, at the bottom of the Evaluate tab and outside its scroll area, so they are
 * in view at every window size and never cover the evidence. It holds the only Approve, Request changes and Discard.
 */
export function DecisionBar({
  run,
  pack,
  refreshing,
  loading,
  warnings,
  changes,
  stale,
  onSent,
  hidden = false,
}: {
  run: Run;
  pack: EvidencePack;
  refreshing: boolean;
  loading: boolean;
  // What an approval still has to name.
  warnings: readonly Warning[];
  changes: Changes;
  stale: readonly Stale[];
  // Told what was sent, for the page of a run that works on it.
  onSent: (text: string) => void;
  // It stays mounted in the other steps, so an open question and its refusal are not lost.
  hidden?: boolean;
}) {
  const reveal = useReveal();
  const caret = useRef<[number, number] | null>(null);
  const store = useFeedStore();
  const client = useQueryClient();
  const words = changeRequestWords(run.forge);
  // After an automatic merge step the change request exists: approving only ends the run. Not after a stopped delivery.
  const exists = run.merge !== undefined && run.delivery_stopped === undefined;
  const passed = pack.gates_passed;
  const deliverable = hasDelivery(pack);
  const empty = run.state === "to_evaluate" && run.nothing_to_change === true && emptyChange(pack);
  // With anything to check, Approve shows the items and asks once more, as "Approve anyway" does for failed gates.
  // A clean pack is approved with one click.
  const items = openItems(warnings);
  const { confirm, question, over, asked, ask: openQuestion, refused, close: closeQuestion, directProps } = useQuestion<Step>(pack, subjectOf(pack, empty), (s) =>
    s === "changes" || !canDecide(run) ? null : s === "confirm" ? passed && items.length > 0 : s === "override" ? !passed && deliverable : true,
  );
  const step = confirm.step;
  const [bar, setBar] = useState<HTMLElement | null>(null);
  const fits = useRoomFor(bar);
  // An open form stays where it opened: moving it would be a new field under the hands of the person.
  const room = useMediaQuery(ROOMY) && fits;
  const placed = useRef(room);
  if (step !== "changes") placed.current = room;
  const roomy = placed.current;
  // A form in the bar that lost its room takes the room of the evidence, and scrolls when even that is too little.
  const tight = step === "changes" && roomy && !room;
  const once = useOnce();
  const [stored, changeDraft] = useDraft(run.id);
  const { text } = stored;
  const setText = (next: string) => changeDraft({ text: next });
  const [sent, setSent] = useState<string | null>(null);
  const say = (text: string) => {
    setSent(text);
    onSent(text);
    announce(text);
  };
  // "Send N changes" leaves the typed request where it is.
  const changesAlone = useRef(false);
  // Taken at the send: the person can type on while the request runs. A change request leaves what it cannot carry.
  const sentDraft = useRef<SentDraft>({ changes: {}, blockers: {}, problems: {} });
  const takeDraft = (withText: boolean, cannotCarry: readonly Stale[]) => {
    const now = readDraft(run.id);
    const carried = <T,>(kind: Stale["kind"], all: Record<string, T> | undefined) => Object.fromEntries(Object.entries(all ?? {}).filter(([key]) => !cannotCarry.some((n) => n.kind === kind && n.key === key)));
    sentDraft.current = { changes: carried("change", now.path?.changes), blockers: carried("blocker", now.path?.blockers), problems: carried("problem", now.path?.problems), ...(withText ? { text: now.text } : {}) };
  };
  const onError = useApproveError(run.id);
  const verify = isVerifyOnly(run);
  const memoryOn = useMemoryOn(run);
  const memory = useRememberDraft(pack, stored, changeDraft);
  const [outcome, setOutcome] = useState<MemoryOutcomeState | null>(null);
  const sendBack = useSendBack();
  const mutation = useMutation({
    mutationFn: (body: Parameters<typeof evaluateRunRemember>[1]) => evaluateRunRemember(run.id, body),
    // What became of a note to remember is read here, so the page stays then.
    onMutate: (body) => (body.decision === "request_changes" && body.remember === undefined ? sendBack() : undefined),
    onError: (error, body) => {
      if (body.decision === "request_changes") return;
      onError(error);
      refused(error);
    },
    onSuccess: ({ run: next, memory: kept }, body, accepted) => {
      store.upsertRun(next);
      confirm.done();
      const part = body.remember as { title?: string; anchors?: MemoryAnchor[] } | undefined;
      if (part !== undefined) setOutcome({ ...(kept !== undefined ? { memory: kept } : {}), draft: { title: part.title ?? "", anchors: part.anchors ?? [], body: body.text ?? "" } });
      dropSent(run.id, sentDraft.current);
      if (body.decision === "request_changes") {
        say(verify ? "Your question was sent. The session answers it read-only, and the run waits for you again." : "Your request was sent. The agent works on it, then Check and Review run again.");
        accepted?.();
      }
    },
  });
  const version = JSON.stringify([subjectOf(pack), pack.report ?? null, pack.decisions ?? null]);
  const sentOn = useRef(version);
  const send = (body: Parameters<typeof evaluateRunRemember>[1]) => {
    sentOn.current = version;
    const asks = body.decision === "request_changes";
    takeDraft(!(asks && changesAlone.current), asks ? stale : []);
    once(() => mutation.mutateAsync(body).catch(() => undefined));
  };
  const failedGates = (pack.latest?.verdicts ?? []).filter((v) => v.verdict === "failed" && v.required).map((v) => (v.constraint === undefined ? gateKey(v) : `constraint “${pack.constraints?.find((c) => c.node_id === v.constraint?.node_id)?.title ?? v.constraint.node_id}”`)).map(visible);
  const pending = mutation.isPending;
  const offline = useRunnerRefusal(run, "evaluate");
  const session = hasSession(pack, run.plan);
  const approveOff = pending || refreshing || offline !== null;
  const offlineProps = describedBy(offline !== null && OFFLINE_ID);
  const count = openCount(warnings);
  const countText = openText(count);
  const gates = gatesState(pack);
  const written = writtenChanges(changes);
  // The discard of a verify-only run or of an empty change sends a fixed note, so it offers no memory.
  const offerMemory = !verify && (step === "changes" || (step === "discard" && !empty));
  const remembering = memory.box ?? step === "discard";
  const reason = text.trim();
  // The reason of a discard is typed in the dialog itself when memory is on, so it is not named there as unsent.
  const unsent = items.filter((w) => w.unsent !== undefined && !(w.key === `${UNSENT}reason` && offerMemory && memoryOn));
  const rememberPart = (): { remember?: { title?: string; anchors: MemoryAnchor[]; already_known?: string } } => {
    if (!memoryOn || !remembering || reason === "") return {};
    const { title, anchors, known } = memory.draft;
    return { remember: { ...(title.trim() !== "" ? { title: title.trim() } : {}), anchors, ...(known ? { already_known: known.id } : {}) } };
  };
  const discardBody = () =>
    verify ? { decision: "discard" as const, text: VERIFY_CLOSED_NOTE } : empty ? { decision: "discard" as const, text: NOTHING_TO_CHANGE_NOTE } : memoryOn && reason !== "" ? { decision: "discard" as const, text: reason, ...rememberPart() } : { decision: "discard" as const };
  const rememberFields = offerMemory && (
    <RememberFields run={run} on={memoryOn} checked={remembering} onChecked={memory.setBox} text={text} draft={memory.draft} leftOut={memory.leftOut} onDraft={memory.setDraft} wrap={step === "discard" || !roomy} />
  );
  const ask = (next: Step) => {
    mutation.reset();
    if (next === "changes") setSent(null);
    openQuestion(next);
  };
  const changeText = [reason, changes.text].filter((p) => p !== "").join("\n\n");
  const sendChanges = () => {
    changesAlone.current = false;
    if (changeText !== "" && changes.missing.length === 0) send({ decision: "request_changes", text: changeText, ...rememberPart() });
  };
  const answers = useMutation({
    mutationFn: (body: AnswerDecisionsRequest) => answerDecisions(run.id, body),
    // Accepts alone give the agent nothing to do.
    onMutate: (body) => (body.answers.some((a) => a.answer === "change") ? sendBack() : undefined),
    onError: (error) => onError(error),
    onSuccess: (next, _, accepted) => {
      store.upsertRun(next);
      dropSent(run.id, sentDraft.current);
      say("Your changes were sent. The agent works on them, then Check and Review run again.");
      accepted?.();
      void client.invalidateQueries({ queryKey: ["evidence", run.id] });
    },
  });
  // The same words as a request for changes, or the answers themselves when the server takes them.
  const sendPending = () => {
    const body = changes.answers;
    changesAlone.current = true;
    sentOn.current = version;
    if (body !== undefined) {
      takeDraft(false, stale);
      once(() => answers.mutateAsync(body).catch(() => undefined));
    }
    else send({ decision: "request_changes", text: changes.text });
  };
  // Without a decision to take there is no question, and it must not open again by itself when the run comes back.
  const forget = confirm.done;
  const orphan = step !== null && question === null && (step !== "changes" || (!roomy && !canDecide(run)));
  useEffect(() => {
    if (orphan) forget();
  }, [orphan, forget]);
  // The page behind a dialog cannot be read, so what stops or refuses the open question is said in the dialog.
  const inApproval = question === "confirm" || question === "override";
  const offlineLine = offline !== null && (
    <MarkedLine id={OFFLINE_ID} kind="failed">
      {offline}
    </MarkedLine>
  );
  const refreshingLine = refreshing && <RefreshingLine loading={loading} live={!pending} />;
  const errorLine = mutation.error && <ApiErrorLine message={mutation.error.message} />;
  // A refused answer speaks about the report of then; under a newer one it would read as being about that.
  const outdated = (error: Error | null) => error instanceof HttpError && error.status === 409 && sentOn.current !== version;
  const changesDialog = step === "changes" && !roomy;
  const linesInDialog = inApproval || (question !== null && over !== null);
  const dialogNotes = linesInDialog && (offline !== null || refreshing) && (
    <>
      {over === null && offlineLine}
      {refreshingLine}
    </>
  );
  const outcomeLine = outcome && <MemoryOutcome key={outcome.memory?.evaluation ?? 0} run={run} outcome={outcome} onChange={setOutcome} />;
  if (!canDecide(run)) {
    return outcomeLine ? (
      <section className="shrink-0 border-t border-line-strong bg-surface" aria-label="Memory" data-testid="decision-bar">
        <div className="w-full max-w-[1500px] px-6 py-3 max-md:px-4">{outcomeLine}</div>
      </section>
    ) : null;
  }
  const changesTitle = verify ? "What should the session check?" : "What must change?";
  const changesHint = verify ? "Ask the session a question. It answers read-only; nothing changes in the code." : "Tell the agent what to change. It works on it, then Check and Review run again.";
  const changesLabel = verify ? "Send the question" : "Send the request";
  const changesOff = changeText === "" || changes.missing.length > 0 || pending || offline !== null;
  // A field that opens again is a new one: it starts where the person was.
  const changesField: ComponentProps<typeof Textarea> = {
    id: "changes-text",
    rows: 4,
    value: text,
    onChange: (e) => setText(e.target.value),
    onSelect: (e) => (caret.current = [e.currentTarget.selectionStart, e.currentTarget.selectionEnd]),
    onFocus: (e) => e.currentTarget.setSelectionRange(...(caret.current ?? [text.length, text.length])),
    autoFocus: true,
  };
  // The worst open thing sets the tone: a failure, then anything open, else all clear. A remark is not open.
  const tone = items.some((w) => w.tone === "failed") || gates.tone === "danger" ? "danger" : count.questions + count.problems + count.unsent > 0 || gates.tone !== "ok" ? "attention" : "ok";

  return (
    <section className={cn("flex flex-col border-t border-line-strong bg-surface", tight ? "max-h-full shrink-0 overflow-y-auto" : "min-h-0")} data-testid="decision-bar" data-tight={tight || undefined} aria-labelledby={BAR_TITLE_ID} hidden={hidden} ref={setBar}>
      <div className={cn("flex w-full max-w-[1500px] flex-col gap-2 px-6 py-3 max-md:px-4", tight ? "shrink-0" : "min-h-0")}>
        {/* The open step scrolls inside the bar, so the evidence keeps its height and the buttons stay in place. */}
        {step === "changes" && roomy && (
          <div className="flex min-h-0 flex-col" data-testid="decision-step">
            <form
              className="flex min-h-0 flex-col gap-2 pb-1"
              onKeyDown={confirm.onKeyDown}
              onSubmit={(e) => {
                e.preventDefault();
                sendChanges();
              }}
            >
              <label htmlFor="changes-text" className="block shrink-0 text-body font-medium text-fg">
                {changesTitle}
              </label>
              <LandedWarning run={run} />
              <div className="flex min-h-0 flex-col gap-2" data-testid="step-fields">
                <Textarea {...changesField} placeholder={changesHint} className="max-h-[30vh] min-h-14 shrink resize-y text-body" />
                {rememberFields && <div className="shrink-0">{rememberFields}</div>}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={confirm.close}>
                  Cancel
                </Button>
                <Button type="submit" variant="outline" size="sm" disabled={changesOff} {...offlineProps}>
                  {pending && <SpinnerIcon size={14} />}
                  {changesLabel}
                </Button>
                {changeText === "" && <span className="text-body text-muted">{verify ? "Write the question to send it." : "Write what must change to send the request."}</span>}
                {written > 0 && <span className="text-body text-muted">Your {plural(written, "change", "changes")} from step 1 {written === 1 ? "goes" : "go"} with it.</span>}
              </div>
            </form>
          </div>
        )}

        <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2" data-testid="decision-actions">
          <h2 id={BAR_TITLE_ID} tabIndex={-1} className="flex min-w-0 items-center gap-2 text-body font-semibold text-fg">
            <span className="flex shrink-0" data-testid="bar-tone" data-tone={tone}>
              <Mark kind={VERDICT_MARK[tone]} />
            </span>
            <span>Your decision</span>
            <span className="font-normal text-muted">{gateWords(run, gates.short)}</span>
          </h2>
          {countText !== "" && (
            <Button type="button" variant="link" size="xs" className="h-6 px-0" onClick={() => reveal.reveal(WARNINGS_ID)} data-testid="bar-warnings">
              {countText}
            </Button>
          )}
          <div className="ml-auto flex flex-wrap items-center gap-2 max-sm:w-full max-sm:*:grow">
            {!verify && !passed && deliverable && (
              <Button ref={confirm.opener("override")} type="button" variant="outline" onClick={() => ask("override")} disabled={approveOff} aria-expanded={step === "override"} {...offlineProps}>
                Approve anyway…
              </Button>
            )}
            <Button
              ref={confirm.opener("discard")}
              type="button"
              variant="ghost"
              onClick={() => ask("discard")}
              disabled={pending}
              aria-expanded={step === "discard"}
            >
              {verify ? "Close the run" : empty ? "Accept, nothing to change" : "Discard"}
            </Button>
            <Button
              ref={confirm.opener("changes")}
              type="button"
              variant="outline"
              onClick={() => ask("changes")}
              disabled={pending || offline !== null || !session}
              aria-expanded={step === "changes"}
              {...describedBy(offline !== null && OFFLINE_ID, !session && NO_SESSION_ID)}
            >
              {verify ? "Ask a follow-up question" : "Request changes"}
            </Button>
            {changes.count > 0 && (
              <Button type="button" {...directProps(sendPending)} disabled={pending || answers.isPending || refreshing || offline !== null || !session || changes.missing.length > 0} {...describedBy(offline !== null && OFFLINE_ID, changes.missing.length > 0 && MISSING_ID)}>
                {answers.isPending && <SpinnerIcon size={14} />}
                Send {written === 0 ? "changes" : plural(written, "change", "changes")} to the agent
              </Button>
            )}
            {!verify && (
              <Button
                ref={confirm.opener("confirm")}
                type="button"
                variant={changes.count > 0 ? "outline" : "default"}
                disabled={!passed || approveOff}
                {...describedBy(offline !== null && OFFLINE_ID, !passed && NOT_PASSED_ID)}
                // With nothing left to name, every earlier blocker was marked solved, which confirms it.
                {...(items.length > 0 ? { onClick: () => ask("confirm") } : directProps(() => send(approveRequest(pack, false, true))))}
                aria-expanded={items.length > 0 ? step === "confirm" : undefined}
              >
                {pending && mutation.variables?.decision === "approve" && <SpinnerIcon size={14} />}
                {run.task !== undefined ? "Approve and keep" : exists ? "Approve and end the run" : "Approve and deliver"}
              </Button>
            )}
          </div>
        </div>

        {session && !changesDialog && (
          <div className="shrink-0">
            <NextRound run={run} pack={pack} />
          </div>
        )}
        {written > 0 && !answers.isPending && !pending && (
          <p className="shrink-0 text-body text-fg" data-testid="not-sent-yet">
            {notSentYet(written)}
          </p>
        )}
        {outcomeLine && <div className="min-h-0 overflow-y-auto">{outcomeLine}</div>}
        {(offline !== null || (!verify && !passed) || refreshing || !session || sent || mutation.error || answers.error || changes.missing.length > 0) && (
          // In a low window these lines have no room of their own: they cover the status line instead of mixing with it.
          <div className="relative z-10 shrink-0 space-y-1 bg-surface" data-testid="decision-lines">
            {!inApproval && !changesDialog && offlineLine}
            {!linesInDialog && !changesDialog && refreshingLine}
            {question === null && !changesDialog && errorLine}
            {answers.error && !outdated(answers.error) && <AnswerError runId={run.id} error={answers.error} />}
            {changes.missing.length > 0 && (
              <MarkedLine id={MISSING_ID} kind="need">
                Write what should change for: {changes.missing.map((m) => visible(m.name)).join("; ")}
              </MarkedLine>
            )}
            {!verify && !passed && (
              <MarkedLine id={NOT_PASSED_ID} kind={sizeOnly(pack) ? "need" : "failed"}>
                {notPassedText(pack, failedGates)}
              </MarkedLine>
            )}
            {!session && (
              <p id={NO_SESSION_ID} className="text-body text-muted">
                No agent worked on this run yet, so there is nobody to send changes to. Discard it.
              </p>
            )}
            {sent && (
              <p className="text-body text-fg">{sent}</p>
            )}
          </div>
        )}
      </div>
      {changesDialog && (
        <Confirm
          title={changesTitle}
          testId="changes-dialog"
          tone="attention"
          busy={pending}
          ended={null}
          error={errorLine}
          onClose={confirm.close}
          onClosed={keepFocus}
          notes={
            (offline !== null || refreshing) && (
              <>
                {offlineLine}
                {refreshingLine}
              </>
            )
          }
          icon={pending && <SpinnerIcon size={14} />}
          label={changesLabel}
          action={{ variant: "outline", ...confirm.confirmProps(sendChanges), disabled: changesOff, ...offlineProps }}
          top
        >
          <AlertDialogDescription className="text-body text-muted">{changesHint}</AlertDialogDescription>
          <div className="mt-2 flex flex-col gap-2" data-testid="step-fields">
            <LandedWarning run={run} />
            <Textarea {...changesField} aria-label={changesTitle} className="max-h-[40dvh] min-h-28 shrink-0 resize-y text-body" />
            {rememberFields}
            {session && <NextRound run={run} pack={pack} />}
          </div>
        </Confirm>
      )}
      {question === "confirm" && (
        <Confirm
          title={`Approve with ${countText}?`}
          testId="approve-confirm"
          tone="attention"
          busy={pending}
          ended={over}
          error={errorLine}
          onClose={closeQuestion}
          onClosed={keepFocus}
          notes={dialogNotes}
          icon={pending && <SpinnerIcon size={14} />}
          label={run.task !== undefined ? "Yes, approve and keep" : exists ? "Yes, approve" : "Yes, approve and deliver"}
          action={{ ...confirm.confirmProps(() => send(approveRequest(asked, false, true))), disabled: approveOff, ...offlineProps }}
        >
          <AlertDialogDescription className="text-body text-muted">
            {run.task !== undefined ? "The commit is made with them. Nothing is pushed." : exists ? `The ${words.long} exists already. The run ends as delivered, and BRT merges nothing.` : `The ${words.long} is opened with them.`} Request changes instead if one must be fixed first.
          </AlertDialogDescription>
          <OpenItems items={items} />
        </Confirm>
      )}
      {question === "override" && (
        <Confirm
          title={`${run.task !== undefined ? "Keep" : exists ? "Approve" : "Deliver"} ${overrideWords(pack).title}?`}
          testId="override-confirm"
          tone="failed"
          busy={pending}
          ended={over}
          error={errorLine}
          onClose={closeQuestion}
          onClosed={keepFocus}
          notes={dialogNotes}
          icon={pending && <SpinnerIcon size={14} />}
          label={run.task !== undefined ? "Yes, keep anyway" : exists ? "Yes, approve anyway" : "Yes, deliver anyway"}
          action={{ variant: "destructive", ...confirm.confirmProps(() => send(approveRequest(asked, true, true))), disabled: approveOff, ...offlineProps }}
        >
          <AlertDialogDescription className="text-body text-muted">
            {run.task !== undefined ? `The commit is made with ${overrideWords(pack).what}. Nothing is pushed.` : exists ? `The ${words.long} exists already. The run ends as delivered, and BRT merges nothing.` : `The ${words.long} is opened with ${overrideWords(pack).what}.`}{overrideWords(pack).more} Your choice is recorded as an override.
          </AlertDialogDescription>
          {items.length > 0 && <OpenItems items={items} />}
        </Confirm>
      )}
      {question === "discard" && (
        <Confirm
          title={verify ? "Close this verify-only run?" : empty ? "End the run without a change?" : "Discard this run?"}
          testId="discard-confirm"
          tone="failed"
          busy={pending}
          ended={over}
          error={errorLine}
          onClose={closeQuestion}
          onClosed={keepFocus}
          notes={dialogNotes}
          icon={pending && <SpinnerIcon size={14} />}
          label={verify ? "Yes, close the run" : empty ? "Yes, end the run" : "Yes, discard"}
          action={{ variant: "destructive", ...confirm.confirmProps(() => send(discardBody())), disabled: pending }}
        >
          <AlertDialogDescription className="text-body text-muted">
            The run stops. {leftOnRemote(run, pack) ?? "Nothing is pushed."} You cannot undo this.
            {verify ? ` The run is recorded as discarded, with the note "${VERIFY_CLOSED_NOTE}"` : empty ? ` The run is recorded as discarded, with the note "${NOTHING_TO_CHANGE_NOTE}"` : ""}
          </AlertDialogDescription>
          {unsent.length > 0 && (
            <>
              <p className="mt-1.5 text-body text-fg">You typed this and did not send it:</p>
              <OpenItems items={unsent} />
            </>
          )}
          {offerMemory && (
            <div className="mt-3 flex flex-col gap-2" data-testid="step-fields">
              {memoryOn && (
                <div className="flex flex-col gap-1">
                  <label htmlFor="discard-text" className="block text-body text-fg">
                    Why? (optional)
                  </label>
                  <Textarea id="discard-text" rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder="Say why this approach is wrong. Only your words are kept." className="max-h-[30dvh] min-h-14 resize-y text-body" />
                </div>
              )}
              {rememberFields}
            </div>
          )}
        </Confirm>
      )}
    </section>
  );
}
