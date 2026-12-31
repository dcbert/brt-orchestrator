import type { ComponentProps } from "react";
import { Mark, type MarkKind } from "../../components/app/mark.tsx";
import { cn } from "../../lib/utils.ts";

// A sentence that needs a person, or says that something failed: normal text, with the mark of its meaning in front.
export function MarkedLine({ kind = "need", testId, className, children, ...props }: ComponentProps<"p"> & { kind?: MarkKind; testId?: string }) {
  return (
    <p data-testid={testId} className={cn("flex items-start gap-2 text-body text-fg", className)} {...props}>
      <Mark kind={kind} className="mt-[3px]" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </p>
  );
}
