import { useRef, useState, type ReactElement, type ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../components/ui/tooltip.tsx";

// Escape closes an overlay, and the overlay gives the focus back to its opener. A tooltip on that opener must not open
// from this focus: it would take the next Escape, so one more layer would need two presses.
export const ESCAPE_QUIET_MS = 400;
let lastEscape = Number.NEGATIVE_INFINITY;
if (typeof document !== "undefined") {
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape") lastEscape = performance.now();
    },
    true,
  );
}

// Focus scrolls the trigger into view, and the tooltip closes when an ancestor of its trigger scrolls. That first
// scroll right after the focus must not close it, or a Hint inside a scrolled list never opens from the keyboard.
export const FOCUS_SCROLL_MS = 250;

// A tooltip on hover and on keyboard focus. The child must take a ref and be focusable when the text matters
// to keyboard users (a button, a link, or an element with tabIndex={0}).
// Without a text it never opens; the child stays the same element when a text comes or goes.
export function Hint({ text, side = "top", children }: { text: ReactNode; side?: "top" | "bottom" | "left" | "right"; children: ReactElement }) {
  const [open, setOpen] = useState(false);
  const focus = useRef<{ at: number; el: EventTarget | null }>({ at: Number.NEGATIVE_INFINITY, el: null });
  return (
    <Tooltip
      open={open}
      onOpenChange={(next) => {
        const now = performance.now();
        if (next && (text === null || now - lastEscape < ESCAPE_QUIET_MS)) return;
        const f = focus.current;
        if (!next && f.el === document.activeElement && now - f.at < FOCUS_SCROLL_MS && lastEscape < f.at) return;
        setOpen(next);
      }}
    >
      <TooltipTrigger asChild onFocus={(e) => (focus.current = { at: performance.now(), el: e.currentTarget })}>
        {children}
      </TooltipTrigger>
      <TooltipContent side={side}>{text}</TooltipContent>
    </Tooltip>
  );
}
