import { ChevronRight } from "lucide-react";
import { useId, type ReactNode } from "react";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";

// A part of a form or a section that opens on demand, with the same button markup as "Show N more" of FactList.
// `summary` stays visible while it is closed: say there what the hidden part holds when it is not the default.
// The content stays mounted while closed, so its fields keep their values.
export function Disclosure({
  label,
  summary,
  open,
  onOpenChange,
  children,
  className,
  testId,
}: {
  label: string;
  summary?: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
  className?: string;
  testId?: string;
}) {
  const id = useId();
  return (
    <div data-slot="disclosure" data-state={open ? "open" : "closed"} className={className} data-testid={testId}>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        <Button
          type="button"
          variant="link"
          size="xs"
          className="px-0 text-body text-fg"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => onOpenChange(!open)}
        >
          <ChevronRight aria-hidden="true" className={cn("size-3.5 transition-transform", open && "rotate-90")} />
          {label}
        </Button>
        {summary && (
          <div className="min-w-0 text-body text-muted" data-slot="disclosure-summary">
            {summary}
          </div>
        )}
      </div>
      <div id={id} hidden={!open} className="pt-3">
        {children}
      </div>
    </div>
  );
}
