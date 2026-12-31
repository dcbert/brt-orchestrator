import { canChangePriority, type Run } from "@brt/protocol";
import { ChevronDownIcon, ChevronUpIcon, LoaderCircleIcon } from "lucide-react";
import { useId, useState } from "react";
import { updateRun } from "../../api.ts";
import { Mark } from "../../components/app/mark.tsx";
import { Button } from "../../components/ui/button.tsx";
import { TooltipProvider } from "../../components/ui/tooltip.tsx";
import { useFeedStore } from "../../feed/react.tsx";
import { Hint } from "./Hint.tsx";

export const MIN_PRIORITY = -100;
export const MAX_PRIORITY = 100;

// Up and down buttons for the priority of a queued run. The server answers 409 when the run left the queue.
// `quiet`: a list says "Priority" once over its rows.
export function PriorityControl({ run, quiet = false }: { run: Run; quiet?: boolean }) {
  const store = useFeedStore();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const priority = run.priority ?? 0;
  const queued = canChangePriority(run);
  const blocked = queued
    ? undefined
    : run.kind === "terminal"
      ? "A session started in a terminal is read-only."
      : run.state === "queued"
        ? "The run already has a machine."
        : "Only a run that waits in the queue can change its priority.";
  const reasonId = useId();

  const change = async (delta: number) => {
    setPending(true);
    setError(null);
    try {
      store.upsertRun(await updateRun(run.id, { priority: priority + delta }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  const step = (delta: 1 | -1) => {
    const label = delta > 0 ? "Raise priority" : "Lower priority";
    const atLimit = delta > 0 ? priority >= MAX_PRIORITY : priority <= MIN_PRIORITY;
    return (
      <Hint text={delta > 0 ? "Raise priority: run earlier" : "Lower priority: run later"}>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={() => void change(delta)}
          disabled={pending || !queued || atLimit}
          aria-label={label}
          aria-describedby={blocked ? reasonId : undefined}
        >
          {pending && delta > 0 ? (
            <LoaderCircleIcon className="animate-spin" aria-hidden="true" />
          ) : delta > 0 ? (
            <ChevronUpIcon aria-hidden="true" />
          ) : (
            <ChevronDownIcon aria-hidden="true" />
          )}
        </Button>
      </Hint>
    );
  };

  return (
    <span className="inline-flex flex-col items-end gap-1">
      <TooltipProvider>
        <span className="inline-flex items-center gap-0.5" role="group" aria-label="Priority">
          {!quiet && <span className="text-body text-muted">Priority{" "}</span>}
          <span
            className={`min-w-6 text-right text-body tabular-nums ${priority === 0 ? "text-muted" : "font-semibold text-ink"}`}
            data-testid="priority-value"
          >
            {priority > 0 ? `+${priority}` : priority}
          </span>
          {step(1)}
          {step(-1)}
        </span>
      </TooltipProvider>
      {blocked && (
        <span id={reasonId} className="text-right text-body text-muted">
          {blocked}
        </span>
      )}
      {error && (
        <span role="alert" className="flex max-w-64 items-start gap-2 text-body text-fg">
          <Mark kind="failed" className="mt-[3px]" />
          {error}
        </span>
      )}
    </span>
  );
}
