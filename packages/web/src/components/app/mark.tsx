import { createContext, useContext, type ReactNode } from "react";
import { cn } from "../../lib/utils.ts";

// The marks of the four meanings, and the shapes of a station that has none. Colour is never alone: each mark has its
// own shape, and the words stand next to it.
export type MarkKind = "works" | "need" | "failed" | "approved" | "merged" | "past" | "hold" | "back" | "none" | "todo";

const GLYPH: Partial<Record<MarkKind, ReactNode>> = {
  need: (
    <>
      <circle cx="8" cy="5.3" r="2.5" fill="currentColor" />
      <path d="M3.2 13c0-2.8 2.1-4.3 4.8-4.3s4.8 1.5 4.8 4.3z" fill="currentColor" />
    </>
  ),
  failed: <path d="M5 5l6 6M11 5l-6 6" stroke="currentColor" strokeWidth="2.2" fill="none" />,
  approved: <path d="M4 8.4l2.8 2.8L12 5.4" stroke="currentColor" strokeWidth="2.2" fill="none" />,
  // Two lines that become one: merged, which is not the check of a person.
  merged: <path d="M3.4 4.2h1.2C7.4 4.2 7 8 9.8 8h3M3.4 11.8h1.2C7.4 11.8 7 8 9.8 8" stroke="currentColor" strokeWidth="1.9" fill="none" />,
  past: <path d="M4.6 8.3l2.4 2.4 4.4-4.9" stroke="currentColor" strokeWidth="1.8" fill="none" />,
  hold: <path d="M6 4.8v6.4M10 4.8v6.4" stroke="currentColor" strokeWidth="2" fill="none" />,
  back: <path d="M12 8H4.6M7.6 4.8L4.4 8l3.2 3.2" stroke="currentColor" strokeWidth="1.8" fill="none" />,
};

export const MARK_STYLE: Record<MarkKind, string> = {
  works: "bg-works text-on-works",
  need: "bg-need text-on-need",
  failed: "bg-failed text-on-failed",
  approved: "bg-approved text-on-approved",
  merged: "bg-approved text-on-approved",
  past: "bg-past text-ink",
  hold: "bg-past text-ink",
  back: "bg-past text-ink",
  none: "border-2 border-idle",
  todo: "border-2 border-idle",
};

export function MarkGlyph({ kind }: { kind: MarkKind }) {
  const glyph = GLYPH[kind];
  // text-inherit: a menu item, a button or a tab paints and sizes every icon in it that has no class for that.
  return glyph ? (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false" className="size-full text-inherit">
      {glyph}
    </svg>
  ) : null;
}

const Settled = createContext(false);
// What it holds is read after the run ended: it asks for nobody, so a mark of need is left out and its words stay.
export const SettledMarks = Settled.Provider;

// The square of a state, 14 px next to text. Decoration for a screen reader: write the state in words beside it.
export function Mark({ kind, className }: { kind: MarkKind; className?: string | undefined }) {
  const settled = useContext(Settled);
  if (settled && kind === "need") return null;
  return (
    <span aria-hidden="true" data-slot="mark" data-kind={kind} className={cn("inline-block size-3.5 shrink-0 overflow-hidden rounded-sm", MARK_STYLE[kind], className)}>
      <MarkGlyph kind={kind} />
    </span>
  );
}

// "10 need you" as a mark and a count, for a link of the navigation or a row of a menu.
export function MarkCount({ kind, n, words, className }: { kind: MarkKind; n: ReactNode; words: string; className?: string }) {
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1.5 text-body font-semibold text-ink tabular-nums", className)}>
      <Mark kind={kind} />
      {n}
      <span className="sr-only"> {words}</span>
    </span>
  );
}
