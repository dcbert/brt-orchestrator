import { useId, useState, type ReactNode } from "react";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";

export interface Fact {
  label: string;
  value: ReactNode;
  testId?: string;
}

// Label and value rows. `more` holds the facts shown only after "Show N more", so the list starts short.
export function FactList({ facts, more = [], className }: { facts: readonly Fact[]; more?: readonly Fact[]; className?: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const shown = open ? [...facts, ...more] : facts;
  return (
    <div className={className}>
      <dl id={id} className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-4 gap-y-2.5 text-body">
        {shown.map((f) => (
          <FactRow key={f.label} fact={f} />
        ))}
      </dl>
      {more.length > 0 && (
        <Button type="button" variant="link" size="xs" className="mt-2 px-0" aria-expanded={open} aria-controls={id} onClick={() => setOpen((v) => !v)}>
          {open ? "Show less" : `Show ${more.length} more`}
        </Button>
      )}
    </div>
  );
}

function FactRow({ fact }: { fact: Fact }) {
  return (
    <>
      <dt className="pt-px text-body text-muted">{fact.label}</dt>
      <dd className={cn("min-w-0 text-fg")} data-testid={fact.testId}>
        {fact.value}
      </dd>
    </>
  );
}
