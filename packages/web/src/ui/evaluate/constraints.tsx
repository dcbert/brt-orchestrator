import { gateKey, type EvidenceConstraint, type EvidencePack, type GateRound, type GateVerdict } from "@brt/protocol";
import { Mark } from "../../components/app/mark.tsx";
import { StatusBadge } from "../../components/app/status-badge.tsx";
import { CheckRule } from "../memory/CheckEditor.tsx";
import { ConstraintPaths, constraintHref, isConstraintRow, notCheckedText } from "../shared/ConstraintRow.tsx";
import { ChevronRightIcon } from "lucide-react";

const failedFirst = (a: GateVerdict, b: GateVerdict): number => Number(b.verdict === "failed") - Number(a.verdict === "failed") || Number(b.required) - Number(a.required);

function Title({ row, node }: { row: GateVerdict; node: EvidenceConstraint | undefined }) {
  const id = row.constraint?.node_id ?? row.gate_id;
  const href = row.constraint && constraintHref(row.constraint);
  if (node?.title === undefined) {
    return (
      <span className="text-muted">
        {node?.status === "deleted" ? "Deleted constraint" : "Constraint"} <span className="font-mono break-all">{id}</span>
      </span>
    );
  }
  return href === undefined ? (
    <span>{node.title}</span>
  ) : (
    <a href={href} className="link">
      {node.title}
    </a>
  );
}

// The constraint rows of a round, with the title of each note, the mode, and the paths that made it fail.
export function ConstraintRows({ pack, round }: { pack: EvidencePack; round: GateRound | undefined }) {
  const rows = (round?.verdicts ?? []).filter(isConstraintRow).sort(failedFirst);
  if (rows.length === 0) return null;
  const byId = new Map((pack.constraints ?? []).map((c) => [c.node_id, c]));
  return (
    <div data-testid="constraint-rows">
      <h3 className="mb-1 text-body font-semibold text-ink">Constraints of the memory, checked on the changed files</h3>
      <ul className="divide-y divide-line">
        {rows.map((row) => {
          if (row.constraint === undefined) {
            return (
              <li key={gateKey(row)} className="flex items-start gap-2 py-2 first:pt-1 last:pb-0 text-body text-fg [overflow-wrap:anywhere]">
                <Mark kind="failed" className="mt-[3px]" />
                {notCheckedText(row) ?? "A check of the constraints did not run. Check them yourself."}
              </li>
            );
          }
          const node = byId.get(row.constraint.node_id);
          const failed = row.verdict === "failed";
          const scope = row.constraint.workspace !== undefined ? `workspace ${row.constraint.workspace}` : `repo ${row.constraint.repo}`;
          return (
            <li key={row.gate_id} className="flex flex-col gap-1.5 py-2.5 first:pt-1 last:pb-0 sm:flex-row sm:items-start sm:gap-3" data-verdict={row.verdict}>
              <span className="mt-px shrink-0 sm:w-32">
                <StatusBadge tone={!failed ? "ok" : row.required ? "danger" : "attention"}>{!failed ? "Holds" : row.required ? "Broken, blocks" : "Broken, warning"}</StatusBadge>
              </span>
              <div className="min-w-0 flex-1 space-y-1">
                <p className="text-body text-fg [overflow-wrap:anywhere]">
                  <Title row={row} node={node} />
                </p>
                <ConstraintPaths verdict={row} />
                <p className="text-body text-muted">
                  {scope}, {row.constraint.mode === "block" ? "blocks" : "only warns"}
                  {node?.status === "retired" && ", retired since"}
                  {node?.status === "unknown" && ", the note could not be read now"}
                  {node?.changed_since && node.status !== "retired" && ", changed since, this run keeps the older check"}
                </p>
                {node !== undefined && (
                  <details className="group text-body">
                    <summary className="inline-flex cursor-pointer list-none items-center gap-1 text-muted select-none hover:text-fg">
                      <ChevronRightIcon size={11} className="transition-transform group-open:rotate-90" />
                      The check this run used
                    </summary>
                    <div className="mt-1 pl-4 text-fg">
                      <CheckRule check={node.check} />
                    </div>
                  </details>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
