import { Button } from "../../components/ui/button.tsx";
import type { EvidencePack, Run } from "@brt/protocol";
import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useId, type ReactNode } from "react";
import { HttpError } from "../../api.ts";
import { Mark } from "../../components/app/mark.tsx";
import { cn } from "../../lib/utils.ts";
import { matchPatch, splitPatch } from "../../pipeline/patch.ts";
import { fileAnchor } from "./checkItems.ts";

export const canDecide = (run: Run) => run.state === "to_evaluate" || run.state === "needs_attention";

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const reviewProblem = (pack: EvidencePack) => pack.report_problem_details.some((p) => p.stage === "review");

export const NO_LINES: ReadonlySet<number> = new Set();

// The new-file line numbers that the change shows, per file block id: a finding links to its line only when it is shown.
export function shownLines(pack: EvidencePack): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  const add = (anchor: string, diff: EvidencePack["diff"]) => {
    if (!diff) return;
    matchPatch(diff.files, splitPatch(diff.patch)).rows.forEach((row, i) => {
      if (row.block) out.set(fileAnchor(anchor, i), new Set(row.block.lines.flatMap((l) => (l.line === undefined ? [] : [l.line]))));
    });
  };
  if (pack.repos === undefined) add("patch", pack.diff);
  else for (const repo of pack.repos) add(`patch-${repo.repo}`, repo.diff);
  return out;
}

export const scrollToId = (id: string) => document.getElementById(id)?.scrollIntoView?.({ block: "start", behavior: "smooth" });

// The diff of each file opens on demand. A link to a file or a line of the change opens that file first.
export type Reveal = {
  opened: ReadonlySet<string>;
  toggle: (fileId: string) => void;
  setOpen: (fileIds: readonly string[], open: boolean) => void;
  reveal: (target: string) => void;
};

export const RevealContext = createContext<Reveal>({ opened: new Set(), toggle: () => {}, setOpen: () => {}, reveal: scrollToId });

export const useReveal = () => useContext(RevealContext);

// The approval names the tree of the pack on screen. When the server has a newer one it answers 409, and the
// evidence is loaded again so the human sees what would now be delivered.
export function useApproveError(runId: string): (error: Error) => void {
  const client = useQueryClient();
  return (error) => {
    if (error instanceof HttpError && error.status === 409) void client.invalidateQueries({ queryKey: ["evidence", runId] });
  };
}

export function ApiErrorLine({ message }: { message: string }) {
  return (
    <p role="alert" className="mt-2 flex items-start gap-2 text-body text-fg">
      <Mark kind="failed" className="mt-[3px]" />
      <span className="min-w-0">{message}</span>
    </p>
  );
}

// A refused answer keeps what was typed. After a 409 the evidence on screen is old.
export function AnswerError({ runId, error }: { runId: string; error: Error }) {
  const client = useQueryClient();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <ApiErrorLine message={error.message} />
      {error instanceof HttpError && error.status === 409 && (
        <Button type="button" variant="outline" size="xs" onClick={() => void client.invalidateQueries({ queryKey: ["evidence", runId] })}>
          Load the evaluation again
        </Button>
      )}
    </div>
  );
}

// A titled part of the evidence. Its id is the target of the "Show" links of the warnings.
export function EvidenceSection({
  title,
  testId,
  aside,
  actions,
  children,
  className,
}: {
  title: ReactNode;
  testId?: string;
  aside?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const heading = useId();
  return (
    <section aria-labelledby={heading} data-testid={testId} id={testId ? `evidence-${testId}` : undefined} className={cn("scroll-mt-4 space-y-3", className)}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3">
          <h2 id={heading} className="text-title font-bold">
            {title}
          </h2>
          {aside && <span className="text-body text-muted">{aside}</span>}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}
