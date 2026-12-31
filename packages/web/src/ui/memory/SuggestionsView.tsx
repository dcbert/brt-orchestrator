import { MEMORY_LIMITS, MEMORY_SUGGESTION_LIMITS, type MemorySuggestion, type MemorySuggestionList } from "@brt/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { acceptMemorySuggestion, dismissMemorySuggestion, fetchMemorySuggestions, HttpError, type MemoryScopeRef } from "../../api.ts";
import { Sentence } from "../../components/app/sentence.tsx";
import { EmptyState, ListSkeleton } from "../../components/app/empty-state.tsx";
import { StatusBadge } from "../../components/app/status-badge.tsx";
import { IsolatedText } from "../../components/app/untrusted.tsx";
import { Button } from "../../components/ui/button.tsx";
import { useNow } from "../../feed/react.tsx";
import { relativeTime } from "../../format.ts";
import { KIND_LABEL, scopeKey, scopeName, scopeNoun, suggestionFrom } from "../../memory/model.ts";
import { runHref } from "../../route.ts";
import { Dialog } from "../shared/Dialog.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { Notice } from "../shared/Notice.tsx";
import { AnchorList, NodeForm, OriginBadge, draftAnchors, draftOf, refusalText } from "./parts.tsx";
import { useDirty, useUnsaved } from "./unsaved.tsx";

const errorText = (err: unknown): string => refusalText(err instanceof Error ? err.message : String(err));

function Origin({ suggestion }: { suggestion: MemorySuggestion }) {
  return suggestion.text_origin === "agent" ? <StatusBadge tone="attention" className="h-auto max-w-full shrink whitespace-normal">Written by an agent; read before you accept</StatusBadge> : <OriginBadge node={suggestion} />;
}

function RunLink({ suggestion: s }: { suggestion: MemorySuggestion }) {
  return (
    <a href={runHref(s.run_id)} className="font-mono link">
      {s.run_id}
    </a>
  );
}

// Notes that code proposes from finished runs. Nothing is kept until a person accepts one.
export function SuggestionsView({ scope, openNode }: { scope: MemoryScopeRef; openNode: (id: string) => void }) {
  const client = useQueryClient();
  const now = useNow(30_000);
  const queryKey = ["memory", scopeKey(scope), "suggestions"];
  const query = useQuery({ queryKey, queryFn: ({ signal }) => fetchMemorySuggestions(scope, signal), staleTime: 30_000 });
  const [accepting, setAccepting] = useState<MemorySuggestion | null>(null);
  const [dismissing, setDismissing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [last, setLast] = useState<{ text: string; node?: string } | null>(null);
  const statusLine = useRef<HTMLParagraphElement>(null);
  const { confirm } = useUnsaved();
  const list = query.data;
  const rows = list?.suggestions ?? [];

  // The row leaves at once; the focus goes to the next one, else to the status line.
  const settled = (key: string, done: { text: string; node?: string }) => {
    const at = rows.findIndex((s) => s.key === key);
    const next = rows[at + 1] ?? rows[at - 1];
    client.setQueryData<MemorySuggestionList>(queryKey, (data) => data && { ...data, suggestions: data.suggestions.filter((s) => s.key !== key) });
    setLast(done);
    void client.invalidateQueries({ queryKey: ["memory", scopeKey(scope)] });
    setTimeout(() => (next === undefined ? statusLine.current : (document.querySelector<HTMLElement>(`[data-suggestion="${CSS.escape(next.key)}"] button`) ?? statusLine.current))?.focus(), 0);
  };

  const dismiss = async (s: MemorySuggestion) => {
    if (dismissing !== null) return;
    setDismissing(s.key);
    setError(null);
    try {
      await dismissMemorySuggestion(scope, s.key);
      settled(s.key, { text: "Dismissed. This suggestion does not come back." });
    } catch (err) {
      setError(`Could not dismiss the suggestion: ${errorText(err)}`);
    } finally {
      setDismissing(null);
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-body text-muted">
        Found in the runs of {scopeNoun(scope)} <span className="font-mono">{scopeName(scope)}</span> that were delivered or discarded in the last {MEMORY_SUGGESTION_LIMITS.days} days. Nothing is kept, and no agent gets it, until you accept it.
      </p>
      <p ref={statusLine} tabIndex={-1} role="status" className="text-body text-muted outline-none">
        {last?.text}{" "}
        {last?.node !== undefined && (
          <Button type="button" variant="link" size="xs" className="h-auto px-0" onClick={() => openNode(last.node ?? "")}>
            Open the note
          </Button>
        )}
      </p>
      {error && <Notice>{error}</Notice>}
      {query.error && (
        <Notice>
          Could not load the suggestions: {query.error.message}{" "}
          <Button type="button" variant="link" size="xs" className="h-auto px-0" onClick={() => void query.refetch()}>
            Try again
          </Button>
        </Notice>
      )}
      {query.isPending ? (
        <ListSkeleton rows={3} label="Loading the suggestions" />
      ) : rows.length > 0 ? (
        <ul className="divide-y divide-line border-y border-line" aria-label="Suggestions">
          {rows.map((s) => (
            <li key={s.key} data-suggestion={s.key} className="py-3">
              <div className="flex min-w-0 items-baseline gap-3">
                <h3 className="min-w-0 flex-1 text-body font-medium text-fg [overflow-wrap:anywhere]">
                  <IsolatedText value={s.title} />
                </h3>
                <time dateTime={s.at} className="shrink-0 text-count text-muted tabular-nums">
                  {relativeTime(s.at, now)}
                </time>
              </div>
              <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-body text-muted">
                <span>{KIND_LABEL[s.kind].one}</span>
                <Origin suggestion={s} />
                <span>
                  {suggestionFrom(s.from)}, run <RunLink suggestion={s} />
                </span>
              </div>
              {s.body !== "" && s.body !== s.title && <p className="mt-2 line-clamp-4 text-body whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">{s.body}</p>}
              <AnchorList anchors={s.anchors} max={3} className="mt-1.5" />
              <div className="mt-2.5 flex flex-wrap gap-2">
                <Button type="button" variant="outline" size="sm" aria-label={`Accept: ${s.title}`} onClick={() => setAccepting(s)}>
                  Accept…
                </Button>
                <Button type="button" variant="ghost" size="sm" aria-label={`Dismiss: ${s.title}`} disabled={dismissing !== null} onClick={() => void dismiss(s)}>
                  {dismissing === s.key && <SpinnerIcon size={14} />}
                  Dismiss
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        list && <EmptyState title="No suggestion" body="Suggestions come from review blockers that went to a fix round, open decisions of approved runs, reasons for an approval with failed gates, and change requests or discards that were not remembered." />
      )}
      {list?.more && <Sentence className="text-body text-muted">There are more. Accept or dismiss some of these to see them.</Sentence>}
      {list?.runs_left_out && <p className="text-body text-muted">Only the newest {MEMORY_SUGGESTION_LIMITS.runs} runs were read.</p>}
      {list?.entries_left_out && <p className="text-body text-muted">A run has more than {MEMORY_SUGGESTION_LIMITS.perRun} review blockers or open decisions. Only its first {MEMORY_SUGGESTION_LIMITS.perRun} of each are offered here; the page of the run has all.</p>}
      {accepting && (
        <AcceptDialog
          scope={scope}
          suggestion={accepting}
          onClose={() => confirm(() => setAccepting(null))}
          onAccepted={(node, notice) => {
            setAccepting(null);
            settled(accepting.key, { text: `The note was added.${notice === undefined ? "" : ` ${notice}`}`, node });
          }}
          onGone={() => void query.refetch()}
        />
      )}
    </div>
  );
}

function AcceptDialog({ scope, suggestion: s, onClose, onAccepted, onGone }: { scope: MemoryScopeRef; suggestion: MemorySuggestion; onClose: () => void; onAccepted: (node: string, notice: string | undefined) => void; onGone: () => void }) {
  const [start] = useState(() => draftOf(s));
  const [draft, setDraft] = useState(start);
  useDirty(JSON.stringify(draft) !== JSON.stringify(start));
  const { setDirty } = useUnsaved();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      const concept = draft.concept.trim();
      const answer = await acceptMemorySuggestion(scope, {
        key: s.key,
        kind: draft.kind,
        title: draft.title,
        body: draft.body,
        anchors: draftAnchors(draft),
        ...(concept ? { concept } : {}),
        ...(draft.reviewAfter ? { review_after: draft.reviewAfter } : {}),
      });
      setDirty(false);
      onAccepted(answer.node.id, answer.notice);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      // Someone else accepted or dismissed it, or the run no longer gives it.
      if (err instanceof HttpError && (err.status === 404 || err.status === 409)) onGone();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  return (
    <Dialog title={`Accept for ${scopeName(scope)}`} onClose={onClose} wide dismissable={!busy}>
      <div className="mb-4 space-y-2 text-body text-muted">
        <Origin suggestion={s} />
        <p>
          {suggestionFrom(s.from)}, run <RunLink suggestion={s} />.{" "}
          {s.text_origin === "agent" && "Later runs can get this note in their prompt. It stays marked as the words of an agent, also when you change it."}
        </p>
        {s.cut && <p>The text was longer than the {MEMORY_LIMITS.body.toLocaleString("en")} characters a note keeps, so its end is missing here. The run has all of it.</p>}
      </div>
      <NodeForm draft={draft} onChange={setDraft} mode="create" busy={busy} error={error} onCancel={onClose} onSubmit={() => void submit()} noCheck />
    </Dialog>
  );
}
