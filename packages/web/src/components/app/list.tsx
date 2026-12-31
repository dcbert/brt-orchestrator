import type { ComponentProps, ReactNode } from "react";
import { cn } from "../../lib/utils.ts";

// Rows of one kind with a line between them: no frame around the list and none around a row.
export function List({ className, ...props }: ComponentProps<"ul">) {
  return <ul data-slot="list" className={cn("divide-y divide-line", className)} {...props} />;
}

// One row. The first line is the thing and a time or count; the lines under it say what is going on. The whole row is
// the link; an action stands beside it, because a button inside a link has no meaning for a keyboard or a screen reader.
export function ListRow({
  href,
  current = false,
  title,
  time,
  action,
  children,
  className,
  ...props
}: Omit<ComponentProps<"li">, "title"> & { href: string; current?: boolean; title: ReactNode; time?: ReactNode; action?: ReactNode }) {
  return (
    <li data-slot="list-row" className={cn("flex items-center gap-3 transition-colors", current ? "bg-raised" : "hover:bg-hover", action !== undefined && "pr-3", className)} {...props}>
      <a href={href} aria-current={current ? "page" : undefined} className="block min-w-0 flex-1 px-3 py-2.5 focus-visible:-outline-offset-2">
        <span className="flex items-baseline gap-3 text-body">
          <span className={cn("min-w-0 flex-1 truncate text-ink", current ? "font-bold" : "font-semibold")}>{title}</span>
          {time !== undefined && <span className="shrink-0 text-count text-muted tabular-nums">{time}</span>}
        </span>
        {children}
      </a>
      {action}
    </li>
  );
}
