import type { EvidencePack, Run } from "@brt/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { matchPatch, splitPatch } from "../../pipeline/patch.ts";
import { checkItems } from "./checkItems.ts";
import { NO_LINES, shownLines } from "./shared.tsx";
import { buildWarnings } from "./warnings.tsx";

export type ParityRow = { key: string; tone: string; kind?: string; target?: string; html: string };

// The rows the Evaluate page builds for one pack, as the Evidence component builds them.
export function parityRows(run: Run, pack: EvidencePack, forge?: string): ParityRow[] {
  const diff = pack.diff;
  const matched = diff ? matchPatch(diff.files, splitPatch(diff.patch)) : null;
  const shown = shownLines(pack);
  const items = checkItems(pack, (id) => shown.get(id) ?? NO_LINES, forge ?? run.forge);
  return buildWarnings(forge === undefined ? run : { ...run, forge }, pack, items, matched).map((w) => ({
    key: w.key,
    tone: w.tone,
    ...(w.kind !== undefined ? { kind: w.kind } : {}),
    ...(w.target !== undefined ? { target: w.target } : {}),
    html: renderToStaticMarkup(<>{w.body}</>),
  }));
}
