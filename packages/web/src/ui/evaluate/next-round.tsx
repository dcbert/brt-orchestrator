import { costLimitRefusal, stoppedByCostLimit, type EvidencePack, type Run } from "@brt/protocol";
import { useState } from "react";
import { Button } from "../../components/ui/button.tsx";
import { CostLimitForm } from "../run/CostLimit.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";

const usd = (value: number): string => `$${value.toFixed(2)}`;

// Rounded down: money that is not there must not look like enough.
const usdLeft = (value: number): string => usd(Math.floor(value * 100 + 1e-6) / 100);

/** Why the rest of the cost limit is too small, or may be too small, for another round. null: nothing to say. */
export function nextRoundText(run: Run, pack: Pick<EvidencePack, "next_round">): { blocked: boolean; text: string } | null {
  const money = pack.next_round;
  const limit = run.limits?.max_cost_usd;
  // The notice of a run that the limit stopped has its own form, which starts the run again.
  if (money === undefined || limit === undefined || stoppedByCostLimit(run)) return null;
  const { left_usd: left, min_usd: min, last_round_usd: last } = money;
  const rest = `${usdLeft(left)} of the cost limit of ${usd(limit)} is left.`;
  if (left < min - 1e-9) return { blocked: true, text: `${rest} The agent needs ${usd(min)} to start, so it cannot work on a change now.${last === undefined ? "" : ` The last round cost ${usd(last)}.`}` };
  if (last !== undefined && left < last) return { blocked: false, text: `${rest} The last round cost ${usd(last)}, so the next one can stop at the limit.` };
  return null;
}

export function NextRound({ run, pack }: { run: Run; pack: EvidencePack }) {
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState<number | null>(null);
  const said = nextRoundText(run, pack);
  const refusal = costLimitRefusal(run);
  const limit = run.limits?.max_cost_usd;
  if (said === null) {
    return saved !== null && saved !== limit && limit !== undefined ? (
      <p className="text-body text-fg" role="status" data-testid="next-round-saved">
        The cost limit is {usd(limit)} now. Nothing was started: send your request when you are ready.
      </p>
    ) : null;
  }
  return (
    <div className="space-y-2" data-testid="next-round" data-blocked={said.blocked || undefined}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <MarkedLine kind={said.blocked ? "need" : "todo"} className="min-w-0">
          {said.text}
          {refusal !== null && ` ${refusal}`}
        </MarkedLine>
        {refusal === null && !editing && (
          <Button type="button" variant="outline" size="xs" onClick={() => setEditing(true)}>
            Raise the limit…
          </Button>
        )}
      </div>
      {refusal === null && editing && (
        <div className="space-y-1">
          <CostLimitForm
            run={run}
            submitLabel="Save the limit"
            onDone={() => {
              setSaved(limit ?? null);
              setEditing(false);
            }}
            onCancel={() => setEditing(false)}
          />
          <p className="text-body text-muted">This starts nothing. Send your request after it.</p>
        </div>
      )}
    </div>
  );
}
