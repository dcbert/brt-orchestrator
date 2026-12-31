import type { EvidencePack, Finding } from "@brt/protocol";
import { useMemo } from "react";
import { matchPatch, safeName, splitPatch, type PatchFile } from "../../pipeline/patch.ts";
import { DiffView } from "../shared/DiffView.tsx";

const AROUND = 4;

export type Excerpts = (finding: Finding) => PatchFile | undefined;

// The part of a file around one of its lines, or undefined when the change does not show that line.
export function linesAround(block: PatchFile, line: number, around: number): PatchFile | undefined {
  const at = block.lines.findIndex((l) => l.line === line);
  return at < 0 ? undefined : { ...block, lines: block.lines.slice(Math.max(0, at - around), at + around + 1) };
}

// The lines of the change around the place of a finding. A line that the change does not show has none.
export function excerptsOf(pack: EvidencePack, around = AROUND): Excerpts {
  const blocks = (diff: EvidencePack["diff"]) => (diff ? matchPatch(diff.files, splitPatch(diff.patch)).rows.flatMap((r) => (r.block ? [r.block] : [])) : []);
  const byRepo = new Map((pack.repos ?? [{ repo: undefined, diff: pack.diff }]).map((r) => [r.repo as string | undefined, blocks(r.diff)]));
  return (finding) => {
    const block = finding.line === undefined ? undefined : byRepo.get(finding.repo)?.find((b) => b.path === finding.file);
    return block === undefined || finding.line === undefined ? undefined : linesAround({ ...block, path: safeName(block.path).text }, finding.line, around);
  };
}

export function Excerpt({ block }: { block: PatchFile }) {
  const diffs = useMemo(() => [block], [block]);
  return (
    <div className="overflow-hidden rounded-md border border-line bg-canvas" data-testid="finding-excerpt">
      <DiffView bare diffs={diffs} />
    </div>
  );
}
