import { DIALOG_ACTIONS } from "../shared/Dialog.tsx";
import { MEMORY_LIMITS, reviewIsDue, stalenessText, type MemoryAnchor, type MemoryKind, type MemoryNode } from "@brt/protocol";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Sentence } from "../../components/app/sentence.tsx";
import { StatusBadge } from "../../components/app/status-badge.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { NativeSelect, NativeSelectOption } from "../../components/ui/native-select.tsx";
import { Textarea } from "../../components/ui/textarea.tsx";
import { cn } from "../../lib/utils.ts";
import { KIND_LABEL, KIND_ORDER, ORIGIN_LABEL, anchorsToText, textToAnchors } from "../../memory/model.ts";
import { NO_CHECK, checkDraftOf, checkProblems, type CheckDraft } from "../../memory/check.ts";
import { SpinnerIcon } from "../shared/icons.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { FieldHint, Notice } from "../shared/Notice.tsx";
import { CheckEditor } from "./CheckEditor.tsx";

export function OriginBadge({ node }: { node: Pick<MemoryNode, "text_origin"> }) {
  // The words of an agent are a safety note that asks nothing of the person: strong words, no mark.
  return (
    <StatusBadge tone={node.text_origin === "agent" ? "ok" : "neutral"} {...(node.text_origin === "agent" ? { className: "font-semibold text-ink" } : {})}>
      {ORIGIN_LABEL[node.text_origin]}
    </StatusBadge>
  );
}

export function RetiredBadge() {
  return <StatusBadge tone="neutral">Retired</StatusBadge>;
}

export const needsReview = (node: MemoryNode): boolean => node.status === "active" && (node.needs_review !== undefined || reviewIsDue(node));

// How far the code has moved since: the same words as in a prompt. Nothing for a retired note or one without a mark.
export function StalenessLine({ node, className }: { node: MemoryNode; className?: string }) {
  const text = node.status === "active" ? stalenessText(node) : undefined;
  if (text === undefined) return null;
  const sentence = text.charAt(0).toUpperCase() + text.slice(1);
  if (needsReview(node)) return <MarkedLine className={className}>{sentence}</MarkedLine>;
  return <p className={cn("text-body text-muted [overflow-wrap:anywhere]", className)}>{sentence}</p>;
}

// Paths may come from a runner's diff: always text, cut to the width, never a link.
export function AnchorList({ anchors, max, className }: { anchors: readonly MemoryAnchor[]; max?: number; className?: string }) {
  if (anchors.length === 0) return null;
  const shown = max === undefined ? anchors : anchors.slice(0, max);
  const rest = anchors.length - shown.length;
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5", className)}>
      {shown.map((a, i) => (
        <span key={`${a.path}-${i}`} className="min-w-0 max-w-64 truncate font-mono text-body text-muted">
          {a.path}
          {a.symbol ? ` ${a.symbol}` : ""}
        </span>
      ))}
      {rest > 0 && <span className="shrink-0 text-body text-muted">+{rest} more</span>}
    </span>
  );
}

export interface NodeDraft {
  kind: MemoryKind;
  title: string;
  body: string;
  anchors: string;
  concept: string;
  check: CheckDraft;
  // YYYY-MM-DD, or empty.
  reviewAfter: string;
}

// Also of a suggestion, which has no check.
export const draftOf = (node: Pick<MemoryNode, "kind" | "title" | "body" | "anchors"> & Partial<Pick<MemoryNode, "concept" | "review_after" | "check">>): NodeDraft => ({ kind: node.kind, title: node.title, body: node.body, anchors: anchorsToText(node.anchors), concept: node.concept ?? "", reviewAfter: node.review_after ?? "", check: checkDraftOf(node.check) });
export const EMPTY_DRAFT: NodeDraft = { kind: "note", title: "", body: "", anchors: "", concept: "", reviewAfter: "", check: NO_CHECK };

export const draftAnchors = (draft: NodeDraft): MemoryAnchor[] => textToAnchors(draft.anchors);

export type FormField = "reviewAfter" | "title" | "body" | "anchors" | "concept" | "kind" | "check";

// The field a refusal of the server is about, so the text shows next to it. Its words come from packages/protocol/src/memory/memory.ts.
export function fieldOfError(message: string): FormField | null {
  const m = message.toLowerCase();
  if (/\breview date\b/.test(m)) return "reviewAfter";
  if (/\bthe title\b/.test(m)) return "title";
  if (/\bthe body\b|\bthe text\b/.test(m)) return "body";
  if (/^the check\b|^\W*(a|the) pattern\b|→ at check\b/m.test(m)) return "check";
  if (/\banchor|\bpath\b/.test(m)) return "anchors";
  if (/\bconcept\b/.test(m)) return "concept";
  if (/\bkind\b/.test(m)) return "kind";
  return null;
}

const KIND_HELP: Record<MemoryKind, string> = {
  constraint: "A rule for this code, for example paths that must not change.",
  rejection: "An approach that was tried and refused, with the reason.",
  change_request: "A change a person asked for.",
  decision: "A choice that was made and should hold.",
  finding: "A fact found in review or in a run.",
  note: "Anything else worth knowing.",
};

function Counter({ length, max }: { length: number; max: number }) {
  return <span className={cn("text-count tabular-nums", length > max ? "text-failed" : "text-muted")}>{`${length} / ${max}`}</span>;
}

// One form for a new note and for an edit. The text the person typed stays in the fields after any refusal.
// The server answers a refused field in zod's pretty form ("✖ message\n  → at anchors[0].path"): keep the message.
export const refusalText = (message: string): string => (message.split("\n", 1)[0] ?? message).replace(/^\s*✖\s*/, "");

export function NodeForm({
  draft,
  onChange,
  mode,
  busy,
  error,
  onSubmit,
  onCancel,
  extra,
  saveBlocked = false,
  workspace = false,
  noCheck = false,
}: {
  draft: NodeDraft;
  onChange: (draft: NodeDraft) => void;
  mode: "create" | "edit";
  busy: boolean;
  error: string | null;
  onSubmit: () => void;
  onCancel: () => void;
  extra?: ReactNode;
  // Save waits: after a refused save, until the person has seen the version saved now.
  saveBlocked?: boolean;
  // The note is of a workspace: the patterns of a check name the repo first.
  workspace?: boolean;
  // The note is made without a check, also as a constraint.
  noCheck?: boolean;
}) {
  const id = useId();
  const field = error ? fieldOfError(error) : null;
  const shown = error ? refusalText(error) : null;
  const anchors = draftAnchors(draft);
  const tooLong = draft.title.length > MEMORY_LIMITS.title || draft.body.length > MEMORY_LIMITS.body;
  const tooMany = anchors.length > MEMORY_LIMITS.anchors;
  const empty = draft.title.trim() === "";
  const conceptBad = draft.concept.trim() !== "" && !/^[a-z0-9-]{1,40}$/.test(draft.concept.trim());
  const blocked = tooLong || tooMany || empty || conceptBad || checkProblems(draft.kind, draft.check).length > 0;
  const set = (change: Partial<NodeDraft>) => onChange({ ...draft, ...change });
  const errorFor = (f: FormField) => (field === f ? shown : null);
  const fieldError = (f: FormField, local: string | null) => {
    const text = local ?? errorFor(f);
    return text ? (
      <FieldHint id={`${id}-${f}-error`} error>
        {text}
      </FieldHint>
    ) : null;
  };
  const described = (f: FormField, local: string | null, help?: string) => {
    const ids = [local ?? errorFor(f) ? `${id}-${f}-error` : null, help ?? null].filter(Boolean);
    return ids.length > 0 ? { "aria-describedby": ids.join(" ") } : {};
  };

  return (
    // Saving is the button or Ctrl+Enter: Enter in a one-line field does nothing, so a half-typed note is never sent.
    <form
      className="space-y-4"
      noValidate
      onSubmit={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          if (!blocked && !busy && !saveBlocked) onSubmit();
        } else if (e.target instanceof HTMLInputElement) e.preventDefault();
      }}
    >
      <div>
        <Label htmlFor={`${id}-kind`} className="mb-1.5 text-body text-muted">
          Kind
        </Label>
        <NativeSelect id={`${id}-kind`} className="h-9 text-body" wrapperClassName="w-full" value={draft.kind} onChange={(e) => set({ kind: e.target.value as MemoryKind })} aria-invalid={field === "kind"} {...described("kind", null, `${id}-kind-help`)}>
          {KIND_ORDER.map((k) => (
            <NativeSelectOption key={k} value={k}>
              {KIND_LABEL[k].one}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <p id={`${id}-kind-help`} className="mt-1.5 text-body text-muted">
          {KIND_HELP[draft.kind]}
        </p>
        {fieldError("kind", null)}
        {draft.kind !== "constraint" && draft.check.type !== "none" && <FieldHint>Only a constraint has a check. Saving this kind removes it.</FieldHint>}
      </div>

      <div>
        <div className="mb-1.5 flex items-baseline justify-between gap-2">
          <Label htmlFor={`${id}-title`} className="text-body text-muted">
            Title
          </Label>
          <Counter length={draft.title.length} max={MEMORY_LIMITS.title} />
        </div>
        <Input
          id={`${id}-title`}
          className="text-body"
          value={draft.title}
          autoComplete="off"
          aria-invalid={field === "title" || draft.title.length > MEMORY_LIMITS.title}
          {...described("title", draft.title.length > MEMORY_LIMITS.title ? `Use at most ${MEMORY_LIMITS.title} characters.` : null)}
          onChange={(e) => set({ title: e.target.value.replace(/[\r\n]+/g, " ") })}
          data-autofocus
        />
        {fieldError("title", draft.title.length > MEMORY_LIMITS.title ? `Use at most ${MEMORY_LIMITS.title} characters.` : null)}
      </div>

      <div>
        <div className="mb-1.5 flex items-baseline justify-between gap-2">
          <Label htmlFor={`${id}-body`} className="text-body text-muted">
            Text <span className="font-normal">(optional)</span>
          </Label>
          <Counter length={draft.body.length} max={MEMORY_LIMITS.body} />
        </div>
        <Textarea
          id={`${id}-body`}
          className="min-h-28 text-body"
          value={draft.body}
          aria-invalid={field === "body" || draft.body.length > MEMORY_LIMITS.body}
          {...described("body", draft.body.length > MEMORY_LIMITS.body ? `Use at most ${MEMORY_LIMITS.body} characters.` : null)}
          onChange={(e) => set({ body: e.target.value })}
        />
        {fieldError("body", draft.body.length > MEMORY_LIMITS.body ? `Use at most ${MEMORY_LIMITS.body} characters.` : null)}
      </div>

      <div>
        <Label htmlFor={`${id}-anchors`} className="mb-1.5 text-body text-muted">
          Paths it applies to <span className="font-normal">(optional)</span>
        </Label>
        <Textarea
          id={`${id}-anchors`}
          className="min-h-16 font-mono text-body"
          value={draft.anchors}
          spellCheck={false}
          placeholder={"src/queue/\nsrc/api/routes.ts :: createRun"}
          aria-invalid={field === "anchors" || tooMany}
          {...described("anchors", tooMany ? `At most ${MEMORY_LIMITS.anchors} paths.` : null, `${id}-anchors-help`)}
          onChange={(e) => set({ anchors: e.target.value })}
        />
        <Sentence id={`${id}-anchors-help`} className="mt-1.5 text-body text-muted">
          One path per line, relative to the repo. A folder ends with /. Add a symbol after “ :: ”.
        </Sentence>
        {fieldError("anchors", tooMany ? `At most ${MEMORY_LIMITS.anchors} paths.` : null)}
      </div>

      <div>
        <Label htmlFor={`${id}-concept`} className="mb-1.5 text-body text-muted">
          Concept <span className="font-normal">(optional)</span>
        </Label>
        <Input
          id={`${id}-concept`}
          className="font-mono text-body"
          value={draft.concept}
          spellCheck={false}
          autoComplete="off"
          placeholder="retry-queue"
          aria-invalid={field === "concept" || conceptBad}
          {...described("concept", conceptBad ? "Use a-z, 0-9 and -, at most 40 characters." : null)}
          onChange={(e) => set({ concept: e.target.value })}
        />
        {fieldError("concept", conceptBad ? "Use a-z, 0-9 and -, at most 40 characters." : null)}
      </div>

      {draft.kind === "constraint" &&
        (noCheck ? (
          <Sentence className="text-body text-muted">A suggestion has no check. To add one, edit the note after you accept it.</Sentence>
        ) : (
          <CheckEditor draft={draft.check} onChange={(check) => set({ check })} error={errorFor("check")} workspace={workspace} />
        ))}
      <div>
        <Label htmlFor={`${id}-reviewAfter`} className="mb-1.5 text-body text-muted">
          Review after <span className="font-normal">(optional)</span>
        </Label>
        <Input
          id={`${id}-reviewAfter`}
          type="date"
          className="w-44 text-body"
          value={draft.reviewAfter}
          aria-invalid={field === "reviewAfter"}
          {...described("reviewAfter", null, `${id}-reviewAfter-help`)}
          onChange={(e) => set({ reviewAfter: e.target.value })}
        />
        <Sentence id={`${id}-reviewAfter-help`} className="mt-1.5 text-body text-muted">
          After this day the note is in the filter “Needs review”. It stays active.
        </Sentence>
        {fieldError("reviewAfter", null)}
      </div>

      <p className="text-body text-muted">
        {mode === "edit"
          ? "Saving replaces the old text. The server keeps no copy of the old words, also not on disk; the log only says which fields changed. In prompts, the words of the data markers (such as “END MEMORY DATA”) become [removed marker]. Ctrl+Enter saves."
          : "A credential in the title or the text is replaced by [redacted] before the note is stored. In prompts, the words of the data markers (such as “END MEMORY DATA”) become [removed marker]. Ctrl+Enter adds the note."}
      </p>

      {shown && field === null && <Notice>{shown}</Notice>}
      {extra}

      <div className={mode === "create" ? cn(DIALOG_ACTIONS, "flex-wrap items-center") : "flex flex-wrap items-center justify-end gap-2"}>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" disabled={blocked || busy || saveBlocked} onClick={onSubmit} aria-keyshortcuts="Control+Enter">
          {busy && <SpinnerIcon size={14} />}
          {mode === "edit" ? "Save the note" : "Add the note"}
        </Button>
      </div>
    </form>
  );
}

// A small "copied" style status line that clears itself.
export function useFlash(): [string | null, (text: string) => void] {
  const [text, setText] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  const flash = useCallback((next: string) => {
    if (timer.current) clearTimeout(timer.current);
    setText(next);
    timer.current = setTimeout(() => setText(null), 4000);
  }, []);
  return [text, flash];
}
