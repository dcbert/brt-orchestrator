import type { EvidencePack } from "@brt/protocol";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { HttpError } from "../../api.ts";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "../../components/ui/alert-dialog.tsx";
import { Button } from "../../components/ui/button.tsx";
import { cn } from "../../lib/utils.ts";
import { isWorkspacePack } from "../../pipeline/evidence.ts";
import { SpinnerIcon } from "../shared/icons.tsx";

// A click or a key press this soon after a confirmation opened is the rest of the gesture that opened it (a double
// click, Enter pressed twice), not a decision.
export const CONFIRM_QUIET_MS = 500;

// Whether Enter or Space is held down now. A confirmation opened by a key waits until that key is released, so key
// repeat cannot confirm it.
let activationKeyDown = false;
if (typeof document !== "undefined") {
  document.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (activationKeyDown = true), true);
  document.addEventListener("keyup", (e) => (e.key === "Enter" || e.key === " ") && (activationKeyDown = false), true);
  window.addEventListener("blur", () => (activationKeyDown = false));
  document.addEventListener("visibilitychange", () => (activationKeyDown = false));
}

// Calls `released` when the held key cannot be held any more: it came up, or the window can no longer tell.
function onKeyReleased(released: () => void): () => void {
  const up = (e: globalThis.KeyboardEvent) => (e.key === "Enter" || e.key === " ") && released();
  document.addEventListener("keyup", up, true);
  document.addEventListener("visibilitychange", released);
  window.addEventListener("blur", released);
  return () => {
    document.removeEventListener("keyup", up, true);
    document.removeEventListener("visibilitychange", released);
    window.removeEventListener("blur", released);
  };
}

// It keeps the focus, and looks as a disabled button does, so a button that is disabled first does not change twice.
const unavailable = (waiting: boolean) => ({ "aria-disabled": waiting || undefined, className: waiting ? "opacity-40" : undefined });

// The props of a button that must not be pressed by the rest of an earlier gesture: focusable, but not available until
// it is ready.
const quietProps = (ready: () => boolean, press: () => void) => ({
  ...unavailable(!ready()),
  // The second press of a double click would take the focus from where it is, and a later Enter would press this.
  onMouseDown: (e: MouseEvent) => {
    if (!ready()) e.preventDefault();
  },
  onKeyDown: (e: KeyboardEvent) => {
    if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
  },
  onClick: (e: MouseEvent) => {
    if (!ready()) {
      e.preventDefault();
      return;
    }
    press();
  },
});

/**
 * An answer counts only for what was on screen for CONFIRM_QUIET_MS. `content` names the item and its text, and the
 * time starts again when it changes; null: nothing is on screen.
 */
export function useOnScreen(content: string | null) {
  const since = useRef(Number.NEGATIVE_INFINITY);
  const held = useRef(false);
  const [, rerender] = useState(0);
  useLayoutEffect(() => {
    if (content === null) return;
    since.current = performance.now();
    held.current = activationKeyDown;
    rerender((n) => n + 1);
    const timer = setTimeout(() => rerender((n) => n + 1), CONFIRM_QUIET_MS + 20);
    const stop = onKeyReleased(() => {
      held.current = false;
      rerender((n) => n + 1);
    });
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [content]);
  const ready = () => !held.current && performance.now() - since.current >= CONFIRM_QUIET_MS;
  return { ready, props: (press: () => void) => quietProps(ready, press) };
}

/**
 * One open confirmation at a time. The control that opens a step never confirms it: only the confirm control of the
 * step does, and only once the step is ready: CONFIRM_QUIET_MS after it opened, and after the key that opened it was
 * released. Until then the confirm control looks and reads as not available. Cancel and Escape close the step and
 * give the focus back to its opener.
 */
export function useConfirmStep<S extends string>() {
  const [step, setStep] = useState<S | null>(null);
  const current = useRef<S | null>(null);
  current.current = step;
  const openedAt = useRef(Number.NEGATIVE_INFINITY);
  const held = useRef(false);
  const [, rerender] = useState(0);
  const openers = useRef<Partial<Record<S, HTMLElement | null>>>({});
  const [back, setBack] = useState<S | null>(null);
  useEffect(() => {
    if (back === null) return;
    openers.current[back]?.focus();
    setBack(null);
  }, [back]);
  useEffect(() => {
    if (step === null) return;
    const timer = setTimeout(() => rerender((n) => n + 1), CONFIRM_QUIET_MS + 20);
    const stop = onKeyReleased(() => {
      held.current = false;
      rerender((n) => n + 1);
    });
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [step]);
  const open = useCallback((next: S) => {
    if (current.current === next) return;
    openedAt.current = performance.now();
    held.current = activationKeyDown;
    setStep(next);
  }, []);
  const close = useCallback(() => {
    if (current.current !== null) setBack(current.current);
    setStep(null);
  }, []);
  const done = useCallback(() => setStep(null), []);
  const ready = () => !held.current && performance.now() - openedAt.current >= CONFIRM_QUIET_MS;
  const opener = useCallback(
    (s: S) => (el: HTMLElement | null) => {
      openers.current[s] = el;
    },
    [],
  );
  const onKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      close();
    },
    [close],
  );
  // The props of the confirm control of the open step: focusable, but not available until the step is ready.
  // The second press of a double click would take the focus from Cancel, and a later Enter would confirm.
  const confirmProps = (onConfirm: () => void) => quietProps(ready, onConfirm);
  return { step, open, close, done, opener, onKeyDown, confirmProps };
}

// One request at a time: a second click before the first answer sends nothing.
export function useOnce() {
  const busy = useRef(false);
  return useCallback((send: () => Promise<unknown>) => {
    if (busy.current) return;
    busy.current = true;
    void send().finally(() => {
      busy.current = false;
    });
  }, []);
}

// What a decision is about: the tree, or the tree of every repo, and whether there is anything to deliver. A fix round
// after a review can leave the tree the same, so those rounds are named too.
export const subjectOf = (pack: EvidencePack, empty = false): string =>
  JSON.stringify([isWorkspacePack(pack) ? (pack.trees ?? []).map((t) => [t.repo, t.tree]).sort(([a = ""], [b = ""]) => a.localeCompare(b)) : (pack.tree ?? null), empty, (pack.blockers_sent_to_fix ?? []).map((sent) => sent.fix)]);

type Ended = "changed" | "refused";

// Every mounted useQuestion: a dialog of one can close over a button of another.
const settlers = new Set<() => void>();
export const settleAll = () => settlers.forEach((settle) => settle());

/**
 * The open question of a decision and the evidence it opened for. It is over when the subject changes, when it does not
 * apply any more, or when the server refuses it with a 409, and it stays over when the evidence changes back.
 * `applies` gives null for a step that is no question now.
 */
export function useQuestion<S extends string>(pack: EvidencePack, subject: string, applies: (step: S) => boolean | null) {
  const confirm = useConfirmStep<S>();
  const { step, open } = confirm;
  const [asked, setAsked] = useState<{ pack: EvidencePack; subject: string } | null>(null);
  const [ended, setEnded] = useState<Ended | null>(null);
  const answer = step === null ? null : applies(step);
  const question = answer === null ? null : step;
  const changed = question !== null && !(answer === true && asked?.subject === subject);
  const over: Ended | null = changed ? "changed" : ended;
  useEffect(() => {
    if (changed) setEnded("changed");
  }, [changed]);
  // For an approval without a question: a click so soon after new evidence, or after a dialog closed over the button,
  // was not meant for what the button approves now.
  const settledAt = useRef(Number.NEGATIVE_INFINITY);
  const settled = () => performance.now() - settledAt.current >= CONFIRM_QUIET_MS;
  const [, rerender] = useState(0);
  useLayoutEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const settle = () => {
      settledAt.current = performance.now();
      rerender((n) => n + 1);
      clearTimeout(timer);
      timer = setTimeout(() => rerender((n) => n + 1), CONFIRM_QUIET_MS + 20);
    };
    settlers.add(settle);
    return () => {
      clearTimeout(timer);
      settlers.delete(settle);
    };
  }, []);
  useLayoutEffect(settleAll, [subject]);
  useLayoutEffect(() => {
    if (step === null) settleAll();
  }, [step]);
  return {
    confirm,
    question,
    over,
    asked: asked?.pack ?? pack,
    ask: (next: S) => {
      setAsked({ pack, subject });
      setEnded(null);
      open(next);
    },
    refused: (error: Error) => {
      if (error instanceof HttpError && error.status === 409) setEnded("refused");
    },
    close: over === null ? confirm.close : confirm.done,
    // The props of a button that approves without a question.
    directProps: (approve: () => void) => ({ ...unavailable(!settled()), onClick: () => void (settled() && approve()) }),
  };
}

export const BAR_TITLE_ID = "decision-bar-title";

// Cancel and Escape already gave the focus to the opener. After a question that is over it goes to the decision bar.
export const keepFocus = () => {
  if (document.activeElement === null || document.activeElement === document.body) document.getElementById(BAR_TITLE_ID)?.focus();
};

// live: a screen reader hears it. Not while the decision of the person is on its way, and not when there is none to take.
export function RefreshingLine({ loading, approve = true, live = approve }: { loading: boolean; approve?: boolean; live?: boolean }) {
  return (
    <p className="flex items-center gap-1.5 text-body text-muted" role={live ? "status" : undefined} data-testid="evidence-refreshing">
      {loading && <SpinnerIcon size={12} />}
      {loading ? `The run changed. Loading the new evidence${approve ? " before you can approve" : ""}…` : `The new evidence did not load${approve ? ", so you cannot approve" : ""}. Reload the page to try again.`}
    </p>
  );
}

// Enter or Space still held from the button that opened the confirmation must not press Cancel.
const ignoreRepeat = (e: KeyboardEvent) => e.repeat && (e.key === "Enter" || e.key === " ") && e.preventDefault();

/**
 * The question before a decision, open while it is rendered. A dialog, because the decision bar has no room for it in a
 * small window. The focus starts on Cancel, or on the
 * field of `children` with autoFocus; the question, the notes and the buttons stay in view and the body scrolls.
 * A question that has `ended` stays open to say why, and only closes: an empty place is kept where its confirm control
 * was, so that a second click there hits nothing.
 */
export function Confirm({
  title,
  testId,
  tone,
  busy,
  ended,
  error,
  onClose,
  onClosed,
  notes,
  icon,
  label,
  action,
  top = false,
  children,
}: {
  title: string;
  testId: string;
  tone: "attention" | "failed";
  busy: boolean;
  ended: Ended | null;
  error: ReactNode;
  onClose: () => void;
  onClosed: () => void;
  notes: ReactNode;
  icon: ReactNode;
  label: string;
  action: ComponentProps<typeof Button>;
  // At the top of the window, where the keyboard of a phone does not cover it.
  top?: boolean;
  children: ReactNode;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  // The label that was asked keeps its width: with another one, Close could move to where the confirm control was.
  const asked = useRef(label);
  if (ended === null) asked.current = label;
  // The confirm control is off while it sends, so it loses the focus.
  useEffect(() => {
    if (ended !== null || (!busy && document.activeElement === document.body)) cancel.current?.focus();
  }, [busy, ended]);
  return (
    <AlertDialog open onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent
        aria-modal="true"
        onCloseAutoFocus={onClosed}
        className={cn("flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden rounded-lg bg-pop p-0 shadow-pop data-[size=default]:sm:max-w-xl", tone === "failed" ? "border-line-strong" : "border-line-strong", top && "top-4 translate-y-0")}
        data-testid={testId}
      >
        <AlertDialogHeader className="block shrink-0 place-items-start border-b border-line px-5 py-3 text-left">
          <AlertDialogTitle className="text-title leading-snug">{ended === "changed" ? "The run changed" : ended === "refused" ? "The server refused this decision" : title}</AlertDialogTitle>
        </AlertDialogHeader>
        {/* In the Tab order, so that the arrow keys can scroll it in every browser. */}
        <div role="group" aria-label="Details" tabIndex={0} className="min-h-0 flex-1 overflow-y-auto px-5 py-3 focus-visible:-outline-offset-2" data-slot="confirm-body">
          {ended === null ? (
            children
          ) : (
            <AlertDialogDescription asChild>
              <div className="text-body text-fg" data-testid="question-ended">
                {ended === "changed" && <p role="status">What the page shows now is new, and it is not what you were asked about. Close this and look at it before you decide.</p>}
                {error}
              </div>
            </AlertDialogDescription>
          )}
        </div>
        <div className="shrink-0 border-t border-line px-5 py-3">
          {(notes || (ended === null && error)) && (
            <div className="mb-3 max-h-[25dvh] space-y-1 overflow-y-auto">
              {notes}
              {ended === null && error}
            </div>
          )}
          <AlertDialogFooter className="flex-row flex-wrap justify-end">
            <AlertDialogCancel ref={cancel} variant="ghost" onKeyDown={ignoreRepeat}>
              {ended === null ? "Cancel" : "Close"}
            </AlertDialogCancel>
            {ended === null ? (
              <Button type="button" {...action}>
                {icon}
                {label}
              </Button>
            ) : (
              <Button type="button" disabled aria-hidden="true" className="invisible">
                {icon}
                {asked.current}
              </Button>
            )}
          </AlertDialogFooter>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
