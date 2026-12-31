import { useEffect, useRef, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog.tsx";
import { Button } from "../../components/ui/button.tsx";
import { useFeed } from "../../feed/react.tsx";
import { parseRoute, type Route } from "../../route.ts";
import { holdsUnsentText } from "../../unsent-text.ts";
import { draftHolds } from "../evaluate/draft.ts";

const NOT_TEXT = new Set(["search", "password", "checkbox", "radio", "range", "button", "submit", "file"]);

// Written by packages/web/vite.config.ts; the dev server has none.
const ownBuild = (): string | null => document.querySelector('meta[name="brt-build"]')?.getAttribute("content") ?? null;

type Field = HTMLInputElement | HTMLTextAreaElement;

// The pages whose guard (LeaveGuard, the one of Memory) knows what is not saved yet. A field there keeps its text after
// a save, so only a field of a dialog above the page counts here.
const GUARDED: ReadonlySet<Route["page"]> = new Set<Route["page"]>(["new", "settings", "memory"]);

// The fields on the page that the person typed in and that a reload would empty. A field that is gone was sent, saved
// or cancelled; a component that still keeps its text says so with useUnsentText.
function useTypedFields() {
  const fields = useRef(new Set<Field>());
  useEffect(() => {
    const onInput = ({ target }: Event) => {
      if (target instanceof HTMLTextAreaElement || (target instanceof HTMLInputElement && !NOT_TEXT.has(target.type))) fields.current.add(target);
    };
    document.addEventListener("input", onInput, true);
    return () => document.removeEventListener("input", onInput, true);
  }, []);
  return () => {
    const route = parseRoute(window.location.hash);
    return [...fields.current].filter((field) => {
      if (!field.isConnected) return void fields.current.delete(field);
      if (field.value.trim() === "") return false;
      if (GUARDED.has(route.page) && field.closest('[role="dialog"], [role="alertdialog"]') === null) return false;
      return !(route.page === "run" && draftHolds(route.runId, field.value));
    });
  };
}

// The build that the last reload was for. When the page is still another one, the same button would not help.
const RELOADED_FOR = "brt.reloaded-for";
const reloadedFor = (): string | null => {
  try {
    return sessionStorage.getItem(RELOADED_FOR);
  } catch {
    return null;
  }
};

// true: a page with its own question about unsaved text (LeaveGuard) stops a reload, and the browser asks.
const browserAsks = (): boolean => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

// The server serves another version than this page: a newer one, or an older one after a way back. The page never
// reloads by itself: the person may be in the middle of something.
export function NewVersionNote({ reload = () => window.location.reload() }: { reload?: () => void }) {
  const served = useFeed((s) => s.webBuild);
  const [own] = useState(ownBuild);
  const typedFields = useTypedFields();
  const [asking, setAsking] = useState(false);
  const field = useRef<HTMLElement | null>(null);
  const isNew = own !== null && served !== undefined && served !== own;
  const [triedFor] = useState(reloadedFor);
  const again = isNew && triedFor === served;
  const reloadNow = () => {
    try {
      if (served !== undefined) sessionStorage.setItem(RELOADED_FOR, served);
    } catch {
      // Without the storage the note only cannot say that a reload did not help.
    }
    reload();
  };
  const press = () => {
    const typed = typedFields();
    if ((typed.length === 0 && !holdsUnsentText()) || browserAsks()) return reloadNow();
    field.current = typed[0] ?? null;
    setAsking(true);
  };
  return (
    <>
      {/* The region is there before its text, so that a screen reader reads it. */}
      <div role="status" aria-live="polite" data-testid="new-version">
        {isNew && (
          <div className="flex min-h-9 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-line bg-floor px-6 py-1 text-body text-fg max-sm:px-4">
            <span className="min-w-0">
              {again
                ? "The reload did not help: the server still names another version than this page. Its files may have changed again, or two versions run behind one address."
                : "BRT changed. This page is from another version than the server."}
            </span>
            <Button type="button" variant="outline" size="xs" className="text-body" onClick={press}>
              Reload
            </Button>
          </div>
        )}
      </div>
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent
          onCloseAutoFocus={(e) => {
            if (!field.current?.isConnected) return;
            e.preventDefault();
            field.current.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Reload and lose what you typed?</AlertDialogTitle>
            <AlertDialogDescription>This page has text that is not sent or saved, and a reload removes it. Send, save or copy it first.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Back to my text</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={reloadNow}>
              Reload and lose it
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
