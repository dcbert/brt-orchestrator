import { useId, type ReactNode } from "react";
import { cn } from "../../lib/utils.ts";

// A titled part of a page or of a detail panel. The title is a real heading, so a screen reader can jump to it.
export function Section({
  title,
  description,
  actions,
  children,
  className,
  level = 2,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  level?: 2 | 3;
}) {
  const id = useId();
  const Heading = level === 2 ? "h2" : "h3";
  return (
    <section aria-labelledby={id} data-slot="section" className={cn("space-y-3", className)}>
      <div className="flex items-end justify-between gap-4 max-md:flex-wrap">
        <div className="min-w-0">
          <Heading id={id} className={level === 2 ? "text-title font-bold" : "text-body font-semibold text-ink"}>
            {title}
          </Heading>
          {description && <p className="mt-0.5 text-body text-muted">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2 max-md:min-w-0 max-md:shrink max-md:flex-wrap">{actions}</div>}
      </div>
      {children}
    </section>
  );
}
