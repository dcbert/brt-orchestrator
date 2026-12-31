import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { setNavigationGuard } from "../../navigation-guard.ts";
import { parseRoute, type Route } from "../../route.ts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog.tsx";

// While `when` is true, leaving the page asks first: every hash change to another page (a link, Back, Forward, a
// notification, a hash typed by hand) opens a question, closing or reloading the tab the browser's own one.
export function LeaveGuard({
  when,
  page,
  released,
  title,
  stayLabel,
  leaveLabel,
  children,
}: {
  when: boolean;
  page: Route["page"];
  // Set just before a navigation that must not ask, when no new render comes first.
  released?: RefObject<boolean>;
  title: string;
  stayLabel: string;
  leaveLabel: string;
  // What is lost.
  children: ReactNode;
}) {
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const asking = useRef(false);
  const left = useRef(false);
  const close = useCallback(() => {
    asking.current = false;
    setLeaving(null);
  }, []);

  useEffect(() => {
    if (!when) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    setNavigationGuard((_from, to, go) => {
      if (released?.current || parseRoute(to).page === page) return false;
      // With the question already open, the focus is on the dialog, not on what the person was using.
      if (!asking.current) opener.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
      asking.current = true;
      left.current = false;
      setLeaving(() => go);
      return true;
    }, close);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      setNavigationGuard(null);
      window.removeEventListener("beforeunload", onBeforeUnload);
      // Nothing is left to lose while the question is open (a save ended): the question goes, and the page stays,
      // because the person did not answer it.
      close();
    };
  }, [when, page, released, close]);

  return (
    <AlertDialog open={leaving !== null} onOpenChange={(open) => !open && close()}>
      <AlertDialogContent
        aria-modal="true"
        onCloseAutoFocus={(e) => {
          const main = document.getElementById("page");
          if (left.current || released?.current) {
            e.preventDefault();
            // The next page may have focused a field of its own already.
            if (!main?.contains(document.activeElement)) main?.focus();
            return;
          }
          const from = opener.current;
          if (!from) return;
          e.preventDefault();
          // A menu item that asked is gone once its menu closed: its menu button, else the page, takes the focus.
          const target = from.isConnected ? from : (document.querySelector<HTMLElement>('[data-testid="project-switcher"]') ?? main);
          target?.focus();
        }}
        className="gap-0 rounded-lg border-line-strong bg-pop p-0 shadow-pop sm:max-w-md"
      >
        <AlertDialogHeader className="border-b border-line px-5 py-3.5 text-left">
          <AlertDialogTitle className="text-lead">{title}</AlertDialogTitle>
        </AlertDialogHeader>
        <div className="px-5 py-4">
          <AlertDialogDescription asChild>
            <div className="space-y-2 text-body text-muted">{children}</div>
          </AlertDialogDescription>
          <AlertDialogFooter className="mt-5">
            <AlertDialogCancel variant="ghost" className="text-body">
              {stayLabel}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              className="text-body"
              onClick={() => {
                const go = leaving;
                left.current = true;
                close();
                go?.();
              }}
            >
              {leaveLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
