import type { ReactNode } from "react";
import { Alert, AlertDescription } from "../../components/ui/alert.tsx";
import { Mark } from "../../components/app/mark.tsx";
import { cn } from "../../lib/utils.ts";

// An error or warning in a form or a card. role="alert", so screen readers announce it when it appears.
// live false: a fixed note that is part of the page, not news, so it gets role="note".
export function Notice({ tone = "error", live = true, className, children }: { tone?: "error" | "warning"; live?: boolean; className?: string; children: ReactNode }) {
  return (
    <Alert variant={tone === "error" ? "destructive" : "warning"} className={className} {...(live ? {} : { role: "note" })}>
      <Mark kind={tone === "error" ? "failed" : "need"} />
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

export function FieldHint({ id, error, className, children }: { id?: string; error?: boolean; className?: string; children: ReactNode }) {
  return (
    <p id={id} className={cn("mt-1.5 text-body", error ? "text-failed" : "text-muted", className)}>
      {children}
    </p>
  );
}
