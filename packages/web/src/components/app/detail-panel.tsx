import { useState, type ReactNode } from "react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "../ui/sheet.tsx";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  header?: ReactNode;
  footer?: ReactNode;
  // The control to focus when the panel closes, when the one that opened it is gone (a menu item).
  returnFocus?: () => HTMLElement | null;
  children: ReactNode;
}

// The detail of one item, on the right, over the page. The list stays where it was; Escape or the close button
// gives the focus back to the control that opened it.
export function DetailPanel({ open, onOpenChange, ...rest }: Props) {
  return <Sheet open={open} onOpenChange={onOpenChange}>{open && <PanelContent {...rest} />}</Sheet>;
}

function PanelContent({ title, description, header, footer, returnFocus, children }: Omit<Props, "open" | "onOpenChange">) {
  // Read while rendering the first time, before Radix moves the focus into the panel. Radix itself returns the focus
  // only to a SheetTrigger, and the pages open the panel from their own controls.
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  return (
    <SheetContent
      side="right"
      data-slot="detail-panel"
      onOpenAutoFocus={(e) => {
        // The panel itself takes the focus, so a screen reader starts at its title and Tab goes on from there.
        e.preventDefault();
        (e.currentTarget as HTMLElement | null)?.focus();
      }}
      onCloseAutoFocus={(e) => {
        const target = [returnFocus?.(), opener].find((el) => el?.isConnected);
        if (!target) return;
        e.preventDefault();
        target.focus();
      }}
      className="w-full gap-0 border-line-strong bg-pop p-0 outline-none data-[state=open]:duration-200 sm:max-w-lg"
    >
      <SheetHeader className="gap-1 border-b border-line px-6 pt-5 pb-4">
        <SheetTitle className="pr-8 text-lead font-bold">{title}</SheetTitle>
        {description ? <SheetDescription className="text-body">{description}</SheetDescription> : <SheetDescription className="sr-only">Details</SheetDescription>}
        {header}
      </SheetHeader>
      <div className="min-h-0 flex-1 space-y-8 overflow-y-auto px-6 py-5">{children}</div>
      {footer && <div className="flex flex-wrap items-center gap-2 border-t border-line px-6 py-3">{footer}</div>}
    </SheetContent>
  );
}
