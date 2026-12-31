import type { ReactNode } from "react";
import { cn } from "../../lib/utils.ts";
import { Mark, type MarkKind } from "./mark.tsx";

// The only place a page picks a state colour. Tones name what the state means, not a colour. ok and neutral are normal:
// they have no mark. approved is only for what a person approved or what is merged.
export type Tone = "ok" | "approved" | "active" | "attention" | "waiting" | "danger" | "neutral";

export const TONE_MARK: Record<Tone, MarkKind | null> = {
  ok: null,
  approved: "approved",
  active: "works",
  attention: "need",
  waiting: "need",
  danger: "failed",
  neutral: null,
};

// A state in words, with the mark of its meaning when it has one. The mark or icon is decoration: the words carry the
// meaning.
export function StatusBadge({ tone, icon, children, className }: { tone: Tone; icon?: ReactNode; children: ReactNode; className?: string }) {
  const mark = TONE_MARK[tone];
  return (
    <span
      data-slot="status-badge"
      data-tone={tone}
      className={cn("inline-flex min-h-5 w-fit shrink-0 items-center gap-1.5 text-body font-medium whitespace-nowrap [&>svg]:size-3.5 [&>svg]:shrink-0", tone === "neutral" ? "text-muted" : "text-fg", className)}
    >
      {mark ? <Mark kind={mark} /> : icon}
      {children}
    </span>
  );
}

// The mark of a tone without words, for a place that says them next to it.
export function StatusMark({ tone, className }: { tone: Tone; className?: string }) {
  const mark = TONE_MARK[tone];
  return mark ? <Mark kind={mark} className={className} /> : null;
}
