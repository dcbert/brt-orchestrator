import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog.tsx";
import { Button } from "../../components/ui/button.tsx";
import { parseMemoryParams, sameScope } from "../../memory/model.ts";
import { setNavigationGuard } from "../../navigation-guard.ts";
import { parseRoute } from "../../route.ts";

type Guard = {
  // A form with typed text that is not saved says so while it is open.
  setDirty: (dirty: boolean) => void;
  // Runs `proceed` at once when nothing is typed, else after the person chose to drop the text.
  confirm: (proceed: () => void) => void;
};

const GuardContext = createContext<Guard>({ setDirty: () => undefined, confirm: (proceed) => proceed() });

export const useUnsaved = (): Guard => useContext(GuardContext);

// The form stays open while the hash keeps the Memory page, its scope, its view and its open note.
function keepsForm(from: string, to: string): boolean {
  if (parseRoute(to).page !== "memory") return false;
  const a = parseMemoryParams(from);
  const b = parseMemoryParams(to);
  return a.view === b.view && a.node === b.node && a.scope !== null && b.scope !== null && sameScope(a.scope, b.scope);
}

// Every way out of a form with typed text asks first: Escape, Cancel, the close button, another scope or view, a link,
// Back and Forward, and closing or reloading the tab (the browser's own question).
export function UnsavedGuard({ children }: { children: ReactNode }) {
  const dirty = useRef(false);
  const [dirtyShown, setDirtyShown] = useState(false);
  const [asking, setAsking] = useState<(() => void) | null>(null);

  useEffect(() => {
    // Back, Forward, a link or the page's own replaceHash: held before the page reads the new hash, undone without
    // rewriting the history, and done for real only when the person drops the text.
    setNavigationGuard(
      (from, to, go) => {
        if (!dirty.current || keepsForm(from, to)) return false;
        setAsking(() => go);
        return true;
      },
      // The history moved on its own (several Backs at once): the page follows it, and the question no longer applies.
      () => setAsking(null),
    );
    return () => setNavigationGuard(null);
  }, []);

  useEffect(() => {
    if (!dirtyShown) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirtyShown]);

  const setDirty = useCallback((next: boolean) => {
    dirty.current = next;
    setDirtyShown(next);
  }, []);
  const confirm = useCallback((proceed: () => void) => {
    if (!dirty.current) proceed();
    else setAsking(() => proceed);
  }, []);
  const guard = useMemo(() => ({ setDirty, confirm }), [setDirty, confirm]);

  return (
    <GuardContext.Provider value={guard}>
      {children}
      <AlertDialog open={asking !== null} onOpenChange={(open) => !open && setAsking(null)}>
        <AlertDialogContent aria-modal="true" className="gap-0 rounded-lg border-line-strong bg-pop p-0 shadow-pop sm:max-w-md">
          <AlertDialogHeader className="border-b border-line px-5 py-3.5 text-left">
            <AlertDialogTitle className="text-title leading-snug">Drop the text you typed?</AlertDialogTitle>
          </AlertDialogHeader>
          <div className="px-5 py-4">
            <AlertDialogDescription className="text-body text-muted">The note has text that is not saved. If you go on, it is lost.</AlertDialogDescription>
            <AlertDialogFooter className="mt-5">
              <AlertDialogCancel variant="ghost">Keep editing</AlertDialogCancel>
              <Button
                type="button"
                variant="destructive"
                onClick={() => {
                  // The flag stays until the form is gone: a navigation that does not happen leaves the text guarded.
                  const proceed = asking;
                  setAsking(null);
                  proceed?.();
                }}
              >
                Drop the text
              </Button>
            </AlertDialogFooter>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </GuardContext.Provider>
  );
}

// Reports whether a form holds typed text, and clears it when the form goes away.
export function useDirty(dirty: boolean): void {
  const { setDirty } = useUnsaved();
  useEffect(() => {
    setDirty(dirty);
  }, [dirty, setDirty]);
  useEffect(() => () => setDirty(false), [setDirty]);
}
