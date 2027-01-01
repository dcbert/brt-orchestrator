import { costLimitRefusal, costLimitValueError, LOW_COST_LIMIT_NOTE, runCost, stoppedByCostLimit, MAX_COST_LIMIT_USD, type Run } from "@brt/protocol";
import { useMutation } from "@tanstack/react-query";
import { useId, useState } from "react";
import { otherAgent } from "../../agents/title.ts";
import { updateCostLimit } from "../../api.ts";
import { useFeedStore } from "../../feed/react.tsx";
import { Hint } from "../shared/Hint.tsx";
import { InfoIcon } from "lucide-react";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover.tsx";
import { useRunnerRefusal } from "../shared/state.tsx";
import { useSendBack } from "./follow-work.ts";

// Twice the old limit, and at least one dollar above what is spent.
export function suggestedLimit(limit: number | undefined, spent: number): number {
  const base = Math.max((limit ?? 0) * 2, Math.ceil(spent) + 1);
  return Math.min(Math.max(MAX_COST_LIMIT_USD, limit ?? 0), base);
}

// The reason the control is off, as the server would answer it. A run the limit stopped also needs its runner.
function useCostLimitRefusal(run: Run): string | null {
  const runner = useRunnerRefusal(run, "message");
  return costLimitRefusal(run) ?? (stoppedByCostLimit(run) ? runner : null);
}

export function CostLimitForm({ run, submitLabel, onDone, onCancel }: { run: Run; submitLabel: string; onDone?: () => void; onCancel?: () => void }) {
  const store = useFeedStore();
  const spent = runCost(run);
  const [text, setText] = useState(String(suggestedLimit(run.limits?.max_cost_usd, spent)));
  const refusal = useCostLimitRefusal(run);
  const value = Number(text);
  const invalid = text.trim() === "" ? "Enter a limit in USD." : costLimitValueError(spent, value, run.limits?.max_cost_usd);
  const inputId = useId();
  const hintId = useId();
  const sendBack = useSendBack();
  const mutation = useMutation({
    mutationFn: () => updateCostLimit(run.id, { max_cost_usd: value }),
    onMutate: () => (stoppedByCostLimit(run) ? sendBack() : undefined),
    onSuccess: (next, _, accepted) => {
      accepted?.();
      store.upsertRun(next);
      onDone?.();
    },
  });
  const blocked = refusal ?? invalid;
  const other = otherAgent(run);

  return (
    <form
      className="flex flex-col gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (blocked === null && !mutation.isPending) mutation.mutate();
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={inputId} className="text-body font-medium text-fg">
          New limit (USD)
        </label>
        <Input
          id={inputId}
          type="number"
          inputMode="decimal"
          min={0.01}
          max={Math.max(MAX_COST_LIMIT_USD, run.limits?.max_cost_usd ?? 0)}
          step={0.01}
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-invalid={invalid !== null}
          aria-describedby={hintId}
          disabled={refusal !== null}
          className="h-8 w-24 tabular-nums"
          data-testid="cost-limit-input"
        />
        <Button type="submit" size="sm" disabled={blocked !== null || mutation.isPending} aria-describedby={hintId}>
          {mutation.isPending && <SpinnerIcon size={13} />}
          {submitLabel}
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
      <p id={hintId} className="text-body text-muted">
        {blocked ?? `Spent so far: $${spent.toFixed(2)} (estimate). A session gets only what is left, ${other === null ? "so the run passes the limit by at most its last model call" : `but the limit is checked after each turn of ${other}: a turn can go above it`}. The change is recorded in the history of the run.${value < 1 ? ` ${LOW_COST_LIMIT_NOTE}` : ""}`}
      </p>
      {mutation.error && (
        <MarkedLine kind="failed" role="alert">
          {mutation.error.message}
        </MarkedLine>
      )}
    </form>
  );
}

// The cost limit after the money of a ticket run. Change opens the form in a popover next to it.
export function CostLimitFact({ run, spent }: { run: Run; spent: boolean }) {
  const [editing, setEditing] = useState(false);
  const refusal = useCostLimitRefusal(run);
  const reasonId = useId();
  const limit = run.limits?.max_cost_usd;
  return (
    <span className="inline-flex items-center gap-1.5" data-testid="cost-limit">
      <span className="tabular-nums">{limit === undefined ? (spent ? "with no limit" : "no cost limit") : `${spent ? "of" : "cost limit"} $${limit.toFixed(2)}`}</span>
      <Popover open={editing} onOpenChange={setEditing}>
        <PopoverTrigger asChild>
          <Button type="button" variant="link" size="xs" className="px-0" disabled={refusal !== null} aria-describedby={refusal !== null ? reasonId : undefined}>
            Change
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-96 max-w-[calc(100vw-2rem)] p-4" aria-label="Change the cost limit">
          <CostLimitForm run={run} submitLabel={stoppedByCostLimit(run) ? "Raise and continue" : "Save"} onDone={() => setEditing(false)} onCancel={() => setEditing(false)} />
        </PopoverContent>
      </Popover>
      {refusal !== null && (
        <Hint text={refusal} side="bottom">
          <Button type="button" variant="ghost" size="icon-xs" className="-ml-1 text-muted" aria-label={`Why Change is off: ${refusal}`} data-testid="cost-limit-why">
            <InfoIcon aria-hidden="true" />
          </Button>
        </Hint>
      )}
      {refusal !== null && (
        <span id={reasonId} className="sr-only">
          {refusal}
        </span>
      )}
    </span>
  );
}

// In the attention banner of a run the cost limit stopped: raise the limit and the run goes on.
export function RaiseCostLimit({ run }: { run: Run }) {
  const limit = run.limits?.max_cost_usd ?? 0;
  return (
    <div className="mt-1 space-y-3" data-testid="raise-cost-limit">
      <p className="text-body text-fg">
        The run spent ${runCost(run).toFixed(2)} of its ${limit.toFixed(2)} limit. Raise the limit to let it go on: a new session continues the
        work, then Check and Review run again.
      </p>
      <CostLimitForm run={run} submitLabel="Raise and continue" />
    </div>
  );
}
