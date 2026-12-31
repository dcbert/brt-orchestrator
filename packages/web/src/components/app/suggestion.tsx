import type { Advice } from "@brt/protocol";
import { useId } from "react";
import { cleanText } from "../../auto-delivery/text.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";

export interface SuggestionProps {
  advice: Advice;
  onUse: () => void;
  onDismiss: () => void;
  dismissing: boolean;
  error?: string | undefined;
  // The button is then a link that opens a new tab, so that nothing typed on this page is lost.
  href?: string | undefined;
  // One line under the header of a page. It is a heading of the page then, not of a panel.
  line?: boolean;
  className?: string;
}

// The one suggestion of a page. Neutral, still and never a live region, so nobody takes it for a warning. Only the
// error is announced: it answers a click.
export function Suggestion({ advice, onUse, onDismiss, dismissing, error, href, line = false, className }: SuggestionProps) {
  const id = useId();
  const Heading = line ? "h2" : "h3";
  const use = "h-auto min-h-8 max-w-full text-left text-body whitespace-normal [overflow-wrap:anywhere]";
  return (
    <section aria-labelledby={id} data-slot="suggestion" className={cn("min-w-0", line ? "flex flex-wrap items-center gap-x-4 gap-y-2" : "space-y-2", className)}>
      <Heading id={id} className="text-body font-medium text-muted">
        Suggestion
      </Heading>
      <p className={cn("text-body [overflow-wrap:anywhere] text-fg", line && "min-w-0 flex-1 basis-72")}>{cleanText(advice.text)}</p>
      <div className="flex flex-wrap items-center gap-2">
        {href === undefined ? (
          <Button type="button" variant="outline" size="sm" className={use} onClick={onUse}>
            {cleanText(advice.label)}
          </Button>
        ) : (
          <Button asChild variant="outline" size="sm" className={use}>
            <a href={href} target="_blank" rel="noreferrer" onClick={onUse}>
              {cleanText(advice.label)}
            </a>
          </Button>
        )}
        <Button type="button" variant="ghost" size="sm" className="text-body" disabled={dismissing} onClick={onDismiss}>
          Not useful
        </Button>
      </div>
      {error !== undefined && (
        <p role="alert" className={cn("text-body text-muted", line && "w-full")}>
          Not saved: {error} Try again.
        </p>
      )}
    </section>
  );
}
