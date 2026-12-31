import { useMemo } from "react";
import type { PatchFile } from "../../pipeline/patch.ts";
import { DiffView } from "../shared/DiffView.tsx";
import { notebookDiff } from "./notebook.ts";

/** The cells of a changed notebook as plain text, above its patch. */
export function NotebookCells({ block, before, after }: { block: PatchFile; before: string; after: string }) {
  const diff = useMemo(() => notebookDiff(before, after), [before, after]);
  if (diff === null) return <p className="px-2 pb-1 text-body text-muted">This notebook cannot be shown as cells: it is too large, or its JSON is not the usual one of a notebook. Read the patch.</p>;
  const { lines } = diff;
  const also = [...(diff.outputs ? ["outputs or run numbers of cells"] : []), ...(diff.rest ? ["settings, attachments or other data"] : [])];
  const changed = lines.some((line) => line.kind !== "ctx");
  return (
    <section aria-label="The cells of the notebook" className="border-b border-line pb-2" data-testid="notebook-cells">
      <p className="px-2 pb-1 text-body text-fg">
        {changed ? "The cells as text." : "The text of the cells did not change."}
        {also.length > 0 && ` ${diff.isNew ? "Also in it" : "Also changed"}, shown only in the patch below: ${also.join(" and ")}.`}
      </p>
      {changed && (
        <DiffView
          bare
          fold
          diffs={[{ path: `${block.path} (cells)`, title: "", lines, added: lines.filter((line) => line.kind === "add").length, removed: lines.filter((line) => line.kind === "del").length, numbered: false }]}
        />
      )}
      <p className="px-2 pt-2 text-body font-medium text-ink">The patch</p>
    </section>
  );
}
