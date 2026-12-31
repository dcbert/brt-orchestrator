import { useId, type ReactNode } from "react";
import { cn } from "../../lib/utils.ts";

// The ground of a result: a report, a review, the verdict of a round, a table of numbers. One level only: a panel never
// holds a panel, and running text, a list of steps or a message is not a result.
export function Panel({
  title,
  aside,
  children,
  className,
  testId,
  level = 3,
  flush = false,
}: {
  title?: ReactNode;
  // Facts beside the title.
  aside?: ReactNode;
  children?: ReactNode;
  className?: string;
  testId?: string | undefined;
  level?: 2 | 3;
  // The content brings its own space at the sides, as a table with rows from edge to edge.
  flush?: boolean;
}) {
  const id = useId();
  const Heading = level === 2 ? "h2" : "h3";
  return (
    <section data-slot="panel" data-testid={testId} aria-labelledby={title === undefined ? undefined : id} className={cn("min-w-0 rounded-lg border border-line bg-surface", !flush && "px-5 py-4 max-sm:px-4", className)}>
      {title !== undefined && (
        <div className={cn("flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1", flush ? "px-5 pt-4 pb-2 max-sm:px-4" : children !== undefined && "mb-2")}>
          <Heading id={id} className="flex min-w-0 items-start gap-2.5 text-title font-bold [overflow-wrap:anywhere]">
            {title}
          </Heading>
          {aside !== undefined && <div className="text-body text-muted">{aside}</div>}
        </div>
      )}
      {children}
    </section>
  );
}
