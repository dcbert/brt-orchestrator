import type { ReactNode } from "react";
import { XIcon } from "lucide-react";
import { cn } from "../../lib/utils.ts";

// A row of filters and view controls above a list. Active filters show as chips that remove themselves.
export function Toolbar({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div role="group" aria-label={label} data-slot="toolbar" className={cn("flex flex-wrap items-center gap-2", className)}>
      {children}
    </div>
  );
}

export function FilterChip({ children, onRemove, label }: { children: ReactNode; onRemove: () => void; label: string }) {
  return (
    <span data-slot="filter-chip" className="inline-flex h-6 max-w-full items-center gap-1 rounded-sm bg-raised pr-0.5 pl-2 text-body text-fg">
      <span className="truncate">{children}</span>
      <button type="button" onClick={onRemove} aria-label={label} className="grid size-5 shrink-0 place-items-center rounded-sm text-muted hover:bg-hover hover:text-fg">
        <XIcon className="size-3" aria-hidden="true" />
      </button>
    </span>
  );
}
