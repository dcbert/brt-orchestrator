import { useLayoutEffect, useRef, type ReactNode } from "react";
import { cn } from "../../lib/utils.ts";

// The scroll container of a page. The header stays at the top; the body scrolls under it. The scroll padding is the
// height of the header, so a control that gets the focus by Tab is never under it. `relative` keeps the hidden texts for
// screen readers (absolute) inside this box; without it they make the whole document longer than the window.
export function Page({ children, className }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const page = ref.current;
    const header = page?.querySelector<HTMLElement>(':scope > [data-slot="page-header"]');
    if (!page || !header || typeof ResizeObserver === "undefined") return;
    const fit = () => {
      page.style.scrollPaddingTop = `${header.offsetHeight + 8}px`;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={ref} className={cn("relative flex h-full min-w-0 flex-col overflow-y-auto", className)}>
      {children}
    </div>
  );
}

// Title, one line of summary, the page actions on the right, and an optional toolbar row under them.
export function PageHeader({
  title,
  summary,
  actions,
  toolbar,
  wide = false,
  className,
}: {
  title: ReactNode;
  summary?: ReactNode;
  actions?: ReactNode;
  toolbar?: ReactNode;
  // A full-bleed page (Board): the header spans the whole page instead of the centred content width.
  wide?: boolean;
  className?: string;
}) {
  const width = wide ? "w-full" : "mx-auto w-full max-w-6xl";
  return (
    <header data-slot="page-header" className={cn("sticky top-0 z-10 bg-canvas", className)}>
      <div className={cn(width, "flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-6 pt-6 pb-4 max-sm:px-4")}>
        <div className="min-w-0">
          <h1 className="truncate text-page font-extrabold">{title}</h1>
          {summary && <div className="mt-1 text-body text-muted">{summary}</div>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2 max-md:min-w-0 max-md:shrink max-md:flex-wrap">{actions}</div>}
      </div>
      {toolbar && <div className={cn(width, "px-6 pb-3 max-sm:px-4")}>{toolbar}</div>}
    </header>
  );
}

export function PageBody({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("mx-auto w-full max-w-6xl space-y-8 px-6 pt-4 pb-12 max-sm:px-4", className)}>{children}</div>;
}
