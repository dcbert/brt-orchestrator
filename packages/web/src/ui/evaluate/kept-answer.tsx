import type { DecisionEntry } from "@brt/protocol";
import { Button } from "../../components/ui/button.tsx";
import { isolate } from "../../auto-delivery/text.ts";
import { NOT_RECORDED, personText } from "../../people/model.ts";
import { useAuth } from "../shared/useAuth.ts";
import type { Decision } from "./path.ts";
import { visible } from "./shown.tsx";
import type { Warning } from "./warnings.tsx";

// What the page says about a choice when the agent worked again after the person had answered.

const SINCE: Record<NonNullable<DecisionEntry["since"]>, string> = {
  new: "New",
  changed: "Changed after your request",
  unchanged: "Same text as before your request",
};

export const entryMark = (d: Pick<Decision, "kept" | "since" | "open">): string | undefined => (d.kept !== undefined ? "Accepted before" : d.open !== undefined && d.since !== undefined ? SINCE[d.since] : undefined);

// A name that was typed behind a login that several people use is a claim, so the sentence says that it was typed.
function keptBy(by: NonNullable<Decision["kept"]>["by"]): string {
  const name = by?.name === undefined ? undefined : isolate(visible(by.name), 60);
  if (by === undefined || by.login === "orchestrator" || (by.user === undefined && name === undefined)) return personText(by);
  if (by.user !== undefined) return name === undefined ? `the user ${visible(by.user)}` : `${name} (user ${visible(by.user)})`;
  const login = by.login === "no-login" ? "without a login" : by.login === "unknown" ? "with an unknown login" : "with the shared login";
  return `a person ${login}, who typed the name ${name},`;
}

// userId: who looks at the page. Only a login of their own says that they are the one who answered.
export function keptText(kept: NonNullable<Decision["kept"]>, report: number, userId: string | undefined): string {
  const who = userId !== undefined && kept.by?.user === userId ? "you" : keptBy(kept.by);
  return `Accepted${who === NOT_RECORDED ? "" : ` by ${who}`} in ${kept.report === report - 1 ? "the round before" : "an earlier round"}`;
}

export function KeptAnswer({ kept, report, canOpen, onOpen }: { kept: NonNullable<Decision["kept"]>; report: number; canOpen: boolean; onOpen: () => void }) {
  const { user } = useAuth();
  return (
    <div className="max-w-3xl space-y-1.5" data-testid="kept-answer">
      <p className="text-body font-medium text-ink">{keptText(kept, report, user?.id)}.</p>
      <p className="text-body text-muted">The agent wrote the same text again, so the answer stays. The answer is from an earlier change: the code can be different now.</p>
      {canOpen && (
        <Button type="button" variant="outline" size="sm" onClick={onOpen}>
          Open it again
        </Button>
      )}
    </div>
  );
}

/** A kept answer that the person opened again is a question like the others. */
export function withReopened(warnings: readonly Warning[], decisions: readonly Decision[]): Warning[] {
  const open = new Set(decisions.flatMap((d) => (d.kept === undefined ? [d.id] : [])));
  return warnings.map((w) => (w.kept === true && open.has(`decision:${w.decision}`) ? { ...w, tone: "attention" } : w));
}
