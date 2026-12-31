import { useState } from "react";
import { cleanText, cutText, UNTRUSTED_MAX } from "../../auto-delivery/text.ts";
import { Button } from "../ui/button.tsx";
import { cn } from "../../lib/utils.ts";

// A value a runner or a person supplied, isolated from its neighbours, cleaned and cut. The full value is one step
// away, as text.
export function UntrustedText({ value, max = UNTRUSTED_MAX, className, testId }: { value: string; max?: number; className?: string; testId?: string }) {
  const [open, setOpen] = useState(false);
  const { shown, cut, full } = cutText(value, max);
  return (
    <>
      <bdi className={cn("[overflow-wrap:anywhere]", className)} data-testid={testId}>
        {shown}
      </bdi>
      {cut && (
        <>
          {" "}
          <Button type="button" variant="link" size="xs" className="h-auto px-0 text-body" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "Hide the full value" : `Show all ${Array.from(full).length} characters`}
          </Button>
          {open && (
            <bdi className="mt-1 block max-h-40 overflow-y-auto rounded-md border border-line bg-canvas px-2 py-1 font-mono text-body break-all text-fg">{full}</bdi>
          )}
        </>
      )}
    </>
  );
}

// Text a runner or a session wrote, inside a line the page vouches for: cleaned and isolated, never cut here, so it can
// sit inside a link or a card that cuts it by its own width.
export function IsolatedText({ value, className, testId }: { value: string; className?: string; testId?: string }) {
  return (
    <bdi className={className} data-testid={testId}>
      {cleanText(value)}
    </bdi>
  );
}

// A machine: the hostname its runner reports, then the id the server gave it, in an element of its own.
export function MachineName({ id, hostname, max = 40 }: { id: string; hostname?: string | undefined; max?: number }) {
  const host = hostname !== undefined && hostname !== "" && hostname !== id ? hostname : undefined;
  return (
    <span className="min-w-0">
      {host !== undefined && (
        <>
          <UntrustedText value={host} max={max} className="text-fg" />{" "}
        </>
      )}
      <span className="font-mono text-body text-muted" data-testid="machine-id">
        (<bdi>{id}</bdi>)
      </span>
    </span>
  );
}
