import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { Button } from "../../components/ui/button.tsx";
import { Textarea } from "../../components/ui/textarea.tsx";
import { answerDecisions } from "../../api.ts";
import { useFeedStore } from "../../feed/react.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { useOnScreen, useOnce } from "./confirm.tsx";
import { Answered, placeInRepo } from "./details.tsx";
import { KeptAnswer } from "./kept-answer.tsx";
import { blockerAnswer, decisionKey, type Blocker, type Decision, type PathDraft } from "./path.ts";
import { AnswerError, useApproveError } from "./shared.tsx";
import { AsWritten, Markdown, MarkdownLine } from "../shared/Markdown.tsx";
import { visibleDeep } from "./shown.tsx";

export type SavePath = (part: Partial<PathDraft> | ((now: PathDraft) => Partial<PathDraft>)) => void;

// `no`: null when there is only one answer.
export function Answers({ content, yes, no, chosen, busy, onYes, onNo }: { content: string | null; yes: string; no: string | null; chosen: "yes" | "no" | undefined; busy: boolean; onYes: () => void; onNo: () => void }) {
  const onScreen = useOnScreen(content);
  return (
    <div className="flex flex-wrap gap-2" data-testid="answers">
      <Button type="button" variant={chosen === "no" ? "outline" : "default"} aria-pressed={chosen === "yes"} disabled={busy} {...onScreen.props(onYes)}>
        {busy && <SpinnerIcon size={14} />}
        {yes}
      </Button>
      {no !== null && (
        <Button type="button" variant="outline" aria-pressed={chosen === "no"} {...onScreen.props(onNo)}>
          {no}
        </Button>
      )}
    </div>
  );
}

export function Wanted({ value, onChange }: { value: string; onChange: (text: string) => void }) {
  const id = useId();
  return (
    <div className="max-w-3xl space-y-1">
      <label htmlFor={id} className="block text-body font-medium text-fg">
        What should the agent do?
      </label>
      <Textarea id={id} rows={3} value={value} onChange={(e) => onChange(e.target.value)} autoFocus className="max-h-[30vh] resize-y text-body" />
      <p className="text-body text-muted">It is not sent yet. Send all changes in step 3.</p>
    </div>
  );
}

export function DecisionItem({
  runId,
  decision,
  draft,
  canAnswer,
  refreshing,
  hidden,
  save,
  onAnswered,
  toDecide,
  checked,
}: {
  runId: string;
  decision: Decision;
  draft: PathDraft;
  canAnswer: boolean;
  refreshing: boolean;
  hidden: boolean;
  save: SavePath;
  onAnswered: () => void;
  toDecide: ReactNode;
  // What the page says about gates that did not fail on this change, for example "check passed in part".
  checked: string | null;
}) {
  const client = useQueryClient();
  const store = useFeedStore();
  const onError = useApproveError(runId);
  const kept = decision.kept;
  const open = canAnswer && kept === undefined ? decision.open : undefined;
  const key = open ? decisionKey(open) : "";
  const keptKey = decision.open ? decisionKey(decision.open) : "";
  const wanted = open ? draft.changes?.[key] : undefined;
  const without = (changes = draft.changes) => Object.fromEntries(Object.entries(changes ?? {}).filter(([k]) => k !== key));
  // The person can have gone to another item, and typed there, before the answer arrived.
  const mounted = useRef(true);
  const off = useRef(hidden);
  off.current = hidden;
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);
  const accept = useMutation({
    mutationFn: () => answerDecisions(runId, { report: open?.report ?? 0, answers: [{ entry: open?.entry ?? 0, decision: decision.text, answer: "accept" }] }),
    onSuccess: async (next) => {
      store.upsertRun(next);
      save((now) => ({ changes: without(now.changes) }));
      await client.invalidateQueries({ queryKey: ["evidence", runId] });
      if (mounted.current && !off.current) onAnswered();
    },
    onError,
  });
  const once = useOnce();
  const answered = decision.answered;
  return (
    <>
      {open && (
        <Answers
          content={hidden ? null : JSON.stringify([decision.id, decision.text, decision.short, open.report, wanted !== undefined])}
          yes="Accept"
          no={wanted === undefined ? "Change…" : "Cancel the change"}
          chosen={wanted !== undefined ? "no" : undefined}
          busy={accept.isPending || refreshing}
          // The pending state of the request is not rendered yet at the second click of a double click.
          onYes={() => once(() => accept.mutateAsync().catch(() => undefined))}
          onNo={() => save({ changes: wanted === undefined ? { ...draft.changes, [key]: "" } : without() })}
        />
      )}
      {open && accept.error && <AnswerError runId={runId} error={accept.error} />}
      {wanted !== undefined && <Wanted value={wanted} onChange={(text) => save({ changes: { ...draft.changes, [key]: text } })} />}
      {kept && decision.open && (
        <KeptAnswer kept={kept} report={decision.open.report} canOpen={canAnswer} onOpen={() => save((now) => ({ reopened: [...(now.reopened ?? []), keptKey] }))} />
      )}
      {answered && (
        <p className="text-body text-ink" data-testid="answered">
          Decided by a person. <Answered entry={visibleDeep(answered)} />
        </p>
      )}
      <AsWritten texts={[decision.text]}>
        <div data-testid="decision-full" className="[overflow-wrap:anywhere]">
          <Markdown by="agent" size="read" text={decision.text} />
        </div>
      </AsWritten>
      <p className="text-body text-muted">
        The agent wrote this text. {checked !== null ? `BRT did not check the text, but it ran the check of this change itself, apart from the agent, and the ${checked}.` : "Nothing here was checked by a machine."}
      </p>
      {canAnswer && !open && !answered && !kept && (
        <p className="text-body text-muted">
          To change it, use Request changes in step 3. {toDecide}
        </p>
      )}
    </>
  );
}

export function BlockerItem({
  blocker,
  body,
  draft,
  subject,
  canAnswer,
  workspace,
  hidden,
  save,
  onAnswered,
}: {
  blocker: Blocker;
  body: ReactNode;
  draft: PathDraft;
  subject: string;
  canAnswer: boolean;
  workspace: boolean;
  hidden: boolean;
  save: SavePath;
  onAnswered: () => void;
}) {
  const { sent } = blocker;
  const stored = blockerAnswer(draft, sent.fix, subject);
  const set = (answer: "solved" | "still") => save({ blockers: { ...draft.blockers, [String(sent.fix)]: { subject, answer, text: stored?.text ?? draft.blockers?.[String(sent.fix)]?.text ?? "" } } });
  const unread = sent.blockers.length === 0;
  return (
    <>
      {canAnswer && (
        <Answers
          content={hidden ? null : JSON.stringify([blocker.id, subject, sent.blockers, stored?.answer])}
          yes={unread ? "I checked it" : "It is solved"}
          no={unread ? "There is a problem…" : "Still a problem…"}
          chosen={stored === undefined ? undefined : stored.answer === "solved" ? "yes" : "no"}
          busy={false}
          onYes={() => {
            set("solved");
            onAnswered();
          }}
          onNo={() => set("still")}
        />
      )}
      {stored?.answer === "still" && <Wanted value={stored.text} onChange={(text) => save({ blockers: { ...draft.blockers, [String(sent.fix)]: { subject, answer: "still", text } } })} />}
      <div className="max-w-3xl text-body text-fg">{body}</div>
      {(workspace ? sent.blockers.map(placeInRepo) : sent.blockers).map((f, i) =>
        f.detail === "" ? null : (
          <div key={i} className="space-y-1">
            <AsWritten texts={[f.detail]} lines={sent.blockers.length > 1 ? [f.title] : []}>
              {sent.blockers.length > 1 && <h3 className="text-body font-semibold text-ink"><MarkdownLine text={f.title} /></h3>}
              <Markdown by="reviewer" size="read" text={f.detail} />
            </AsWritten>
          </div>
        ),
      )}
    </>
  );
}
