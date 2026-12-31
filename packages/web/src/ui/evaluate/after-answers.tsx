import { Button } from "../../components/ui/button.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { plural } from "./shared.tsx";

export const notSentYet = (count: number): string => `${plural(count, "change is", "changes are")} not sent yet. The agent gets ${count === 1 ? "it" : "them"} only when you send ${count === 1 ? "it" : "them"}.`;

/**
 * After the last answer: nothing is decided yet. `changes`: what the person asked for and did not send. `stored`: every
 * answer is on the server; what was said about an earlier blocker is only in this browser tab.
 */
export function AfterAnswers({ changes, stored, onDecide }: { changes: number; stored: boolean; onDecide: () => void }) {
  return (
    <div className="flex max-w-3xl flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border border-line-strong bg-surface px-4 py-3" role="status" data-testid="after-answers">
      <div className="min-w-0 space-y-0.5">
        <MarkedLine kind="need">
          <span className="font-semibold text-ink">{stored && changes === 0 ? "The answers are saved." : "Every question has an answer."} The agent waits for your decision.</span>
        </MarkedLine>
        {changes > 0 && <p className="pl-6 text-body text-fg">{notSentYet(changes)}</p>}
        {!stored && <p className="pl-6 text-body text-muted">What you said about an earlier blocker is kept in this browser tab until you decide.</p>}
      </div>
      <Button type="button" onClick={onDecide}>
        Open the decision
      </Button>
    </div>
  );
}
