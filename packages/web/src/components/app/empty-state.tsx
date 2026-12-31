import type { ReactNode } from "react";
import { cn } from "../../lib/utils.ts";
import { Skeleton } from "../ui/skeleton.tsx";

// What fills an empty list: what will appear here, and the next step if there is one.
export function EmptyState({ icon, title, body, action, className }: { icon?: ReactNode; title: string; body?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div data-slot="empty-state" className={cn("px-6 py-12 text-center", className)}>
      {icon && <span className="mx-auto mb-3 block w-fit text-muted [&>svg]:size-6">{icon}</span>}
      <h2 className="text-title font-bold">{title}</h2>
      {body && <div className="mx-auto mt-1 max-w-md text-body text-muted">{body}</div>}
      {action && <div className="mt-5 flex items-center justify-center gap-3">{action}</div>}
    </div>
  );
}

// Placeholder rows with the height of the real rows, while a list loads.
export function ListSkeleton({ rows = 3, label }: { rows?: number; label: string }) {
  return (
    <ul aria-label={label} aria-busy="true" className="divide-y divide-line rounded-lg border border-line bg-surface">
      {Array.from({ length: rows }, (_, i) => (
        <li key={i} className="flex items-center gap-3 px-4 py-3.5">
          <Skeleton className="size-8 rounded-md" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-3.5 w-40" />
            <Skeleton className="h-3 w-24" />
          </div>
          <Skeleton className="h-3 w-20" />
        </li>
      ))}
    </ul>
  );
}
