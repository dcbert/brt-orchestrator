import { hasAutomaticMerge, type Run } from "@brt/protocol";
import { mergeMarks, NOT_LOOKED_AT } from "../../auto-delivery/merge.ts";
import { StatusBadge, type Tone } from "../../components/app/status-badge.tsx";

// In a row of a list whose heading has the mark of the person already, the words are enough.
const rowTone = (tone: Tone, inRow: boolean): Tone => (inRow && (tone === "attention" || tone === "waiting") ? "ok" : tone);

// The automatic merge step of a run in badges; nothing for a run without one.
export function MergeMarks({ run, inRow = false }: { run: Run; inRow?: boolean }) {
  return mergeMarks(run).map((mark) => (
    <StatusBadge key={mark.label} tone={rowTone(mark.tone, inRow)}>
      {mark.label}
    </StatusBadge>
  ));
}

export function LookMark({ run, inRow = false }: { run: Run; inRow?: boolean }) {
  if (!hasAutomaticMerge(run)) return null;
  return (
    <StatusBadge tone={rowTone(run.looked_at === undefined ? "waiting" : "neutral", inRow)}>
      {run.looked_at === undefined ? NOT_LOOKED_AT : "Looked at"}
    </StatusBadge>
  );
}
