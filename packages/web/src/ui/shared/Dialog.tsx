import { useState, type ReactNode, type RefObject } from "react";
import { useMoreBelow } from "../../components/app/use-more-below.ts";
import { Button } from "../../components/ui/button.tsx";
import { DialogClose, DialogContent, DialogTitle, Dialog as DialogRoot } from "../../components/ui/dialog.tsx";
import { cn } from "../../lib/utils.ts";
import { ChevronDownIcon, XIcon } from "lucide-react";

// For a dialog that is open while it is rendered: Radix takes the element to return focus to when the dialog mounts,
// and under StrictMode that is already an element inside the dialog. The opener is read on the first render instead.
// A menu item that opened the dialog is gone when it closes: the focus then goes to the fallback.
export function useReturnFocus(fallback?: () => HTMLElement | null): (e: Event) => void {
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  return (e) => {
    const target = opener?.isConnected ? opener : fallback?.();
    if (!target?.isConnected) return;
    e.preventDefault();
    target.focus();
  };
}

// Open while it is rendered. Focus moves to the element with data-autofocus, else to the first control, and goes
// back to the opener when the dialog closes. The title and the footer stay in view; only the body scrolls.
export function Dialog({
  title,
  onClose,
  children,
  wide = false,
  tone = "default",
  dismissable = true,
  fallbackFocus,
  footer,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  // The buttons of the dialog. A submit button of a form in the body names the form with its `form` attribute.
  footer?: ReactNode;
  wide?: boolean;
  tone?: "default" | "danger";
  // false: Escape and a click outside do not close it; only its own buttons do.
  dismissable?: boolean;
  fallbackFocus?: () => HTMLElement | null;
}) {
  const returnFocus = useReturnFocus(fallbackFocus);
  const body = useMoreBelow(0);
  const keepOpen = (e: Event) => {
    if (!dismissable) e.preventDefault();
  };
  return (
    <DialogRoot open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        showCloseButton={false}
        aria-modal="true"
        aria-describedby={undefined}
        onEscapeKeyDown={keepOpen}
        onPointerDownOutside={keepOpen}
        onInteractOutside={keepOpen}
        onCloseAutoFocus={returnFocus}
        onOpenAutoFocus={(e) => {
          const target = (e.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>("[data-autofocus]");
          if (!target) return;
          e.preventDefault();
          target.focus();
        }}
        className={cn(
          "flex max-h-[90vh] flex-col gap-0 overflow-hidden rounded-lg bg-pop p-0 shadow-pop",
          wide ? "sm:max-w-2xl" : "sm:max-w-md",
          tone === "danger" ? "border-failed" : "border-line-strong",
        )}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-5 py-3.5">
          <DialogTitle className="text-lead font-bold">{title}</DialogTitle>
          {body.more && (
            <span className="ml-auto flex shrink-0 items-center gap-1 text-count text-muted" data-testid="more-below">
              More below
              <ChevronDownIcon size={14} aria-hidden="true" />
            </span>
          )}
          <DialogClose asChild>
            <Button type="button" variant="ghost" size="icon-sm" className="-mr-1.5 size-7 text-muted" aria-label="Close">
              <XIcon size={15} />
            </Button>
          </DialogClose>
        </div>
        <div ref={body.ref as RefObject<HTMLDivElement>} onScroll={body.update} data-slot="dialog-body" className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div>{children}</div>
        </div>
        {footer && (
          <div className={cn("shrink-0 border-t px-5 py-3", body.more ? "border-control" : "border-line")}>{footer}</div>
        )}
      </DialogContent>
    </DialogRoot>
  );
}

// The buttons of a form inside a dialog: they stay in view at the foot while the body scrolls under them.
export const DIALOG_ACTIONS =
  "sticky -bottom-4 -mx-5 -mb-4 flex justify-end gap-2 border-t border-line bg-pop px-5 py-3";

export const buttonClass = {
  base: "inline-flex items-center justify-center gap-1.5 min-h-9 rounded-md border px-3 text-body font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40",
  primary: "border-transparent bg-primary text-canvas hover:bg-primary-hover",
  secondary: "border-control bg-canvas text-ink hover:bg-hover",
  danger: "border-failed bg-canvas text-failed hover:bg-failed hover:text-on-failed",
  quiet: "border-transparent text-ink hover:bg-hover",
};

// For the pages that do not use the Button primitive yet.
export const btn = (kind: keyof typeof buttonClass) => `${buttonClass.base} ${buttonClass[kind]}`;
