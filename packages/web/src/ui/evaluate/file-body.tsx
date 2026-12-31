import { FILE_READ_REASONS, REDACTED, type DiffFile, type EvidencePack, type Run } from "@brt/protocol";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { fetchFile } from "../../api.ts";
import { Button } from "../../components/ui/button.tsx";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group.tsx";
import type { PatchFile } from "../../pipeline/patch.ts";
import { wholeFile } from "../../pipeline/whole-file.ts";
import { DiffView } from "../shared/DiffView.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { isNotebook } from "./notebook.ts";
import { NotebookCells } from "./notebook-cells.tsx";
import { useMediaQuery } from "../shared/useMediaQuery.ts";
import { useWide } from "../shared/wide.ts";

// The diff of one file of the evaluation: the patch, and the whole file around it when the machine of the run can
// still read it. What is judged stays the patch.

// Where the file can be read: the run, the repo of a workspace run, and the tree of the change on screen.
export type FileSource = { runId: string; repo?: string | undefined; tree: string };

// The source of a file of the shown change, undefined when the change has no captured tree.
export function fileSource(run: Run, pack: EvidencePack, repo?: string): FileSource | undefined {
  const tree = repo === undefined ? pack.tree : pack.repos?.find((r) => r.repo === repo)?.tree;
  return tree === undefined ? undefined : { runId: run.id, repo, tree };
}

const LAYOUT_KEY = "brt.diff-layout";
type Layout = "unified" | "split";
const listeners = new Set<() => void>();
const storedLayout = (): Layout | undefined => {
  try {
    const kept = localStorage.getItem(LAYOUT_KEY);
    return kept === "split" || kept === "unified" ? kept : undefined;
  } catch {
    return undefined;
  }
};
let chosen: Layout | undefined;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
function choose(layout: Layout) {
  chosen = layout;
  try {
    localStorage.setItem(LAYOUT_KEY, layout);
  } catch {
    // A browser without storage keeps the choice until the page is closed.
  }
  for (const listener of listeners) listener();
}

// A file far below is not read until a person scrolls near it.
function useNear() {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(typeof IntersectionObserver !== "function");
  useEffect(() => {
    if (near || !ref.current) return;
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setNear(true), { rootMargin: "200px" });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [near]);
  return { ref, near };
}

// Why the page does not even ask for the file, or null. Nothing to say for an added or a deleted file: the patch holds
// all of it.
function noReadReason(block: PatchFile, file: DiffFile): string | null {
  if (block.special) return FILE_READ_REASONS.special;
  if (file.binary || block.binary) return block.lines.length > 0 ? FILE_READ_REASONS.binary : null;
  return null;
}

// The answers that can be different a moment later.
const MAY_CHANGE: ReadonlySet<string> = new Set(["offline", "busy", "timeout", "working", "failed"]);

// complete: the patch of this file is all there. A cut patch stays as it is; the list says why.
export function FileDiffBody({ block, file, source, complete, tall = false }: { block: PatchFile; file: DiffFile | null; source: FileSource | undefined; complete: boolean; tall?: boolean }) {
  const { ref, near } = useNear();
  const wide = useMediaQuery("(min-width: 768px)");
  const roomy = useWide();
  // Until a person chooses, the room decides. A new or deleted file has only one side.
  const layout = useSyncExternalStore(subscribe, () => chosen ?? storedLayout()) ?? (roomy && file?.status !== "added" && file?.status !== "deleted" ? "split" : "unified");
  const [whole, setWhole] = useState(false);
  const [patchOnly, setPatchOnly] = useState(false);
  const readable = complete && file !== null && (file.status === "modified" || file.status === "renamed") && !file.binary && !block.binary && !block.special;
  const query = useQuery({
    queryKey: ["file", source?.runId, source?.repo, source?.tree, file?.path],
    queryFn: ({ signal }) => fetchFile(source?.runId ?? "", { repo: source?.repo, path: file?.path ?? "", tree: source?.tree ?? "" }, signal),
    enabled: readable && source !== undefined && near,
    staleTime: Infinity,
    // The text of a file is not kept after the person has left it for a while.
    gcTime: 60_000,
    retry: false,
  });
  const answer = query.data;
  const merged = useMemo(() => (answer?.status === "ok" ? wholeFile(block.lines, answer.old ?? "", answer.new ?? "") : undefined), [answer, block.lines]);
  const around = merged && !patchOnly ? merged : undefined;
  const shown = useMemo(() => (around ? { ...block, lines: around.rows } : block), [around, block]);
  const why = file === null ? null : (noReadReason(block, file) ?? (answer?.status === "unavailable" ? answer.message : (query.error?.message ?? null)));
  const retry = query.error !== null || (answer?.status === "unavailable" && MAY_CHANGE.has(answer.reason));
  const pending = readable && source !== undefined && ((answer === undefined && query.error === null) || query.isFetching);
  const notebook = useMemo(() => {
    if (file === null || !isNotebook(file.path) || !complete || block.binary || block.special) return null;
    if (file.status === "added") return { before: "", after: block.lines.map((line) => line.text).join("\n") };
    return merged && answer?.status === "ok" ? { before: answer.old ?? "", after: answer.new ?? "" } : null;
  }, [file, complete, block, merged, answer]);
  const folds = around?.rows.some((r) => r.kind === "ctx") === true;
  const redacted = around !== undefined && answer?.status === "ok" && (answer.redacted > 0 || around.rows.some((r) => r.kind === "ctx" && r.text.includes(REDACTED)));
  // At least two lines stand above the first hunk: a fold will be there.
  const lead = pending && (block.lines[0]?.oldLine ?? block.lines[0]?.line ?? 0) > 2;

  return (
    <div ref={ref}>
      {/* The two rows keep their height while the file is read, so the lines below do not move when it arrives. */}
      <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 px-2 text-body ${readable ? "min-h-10 py-1" : "py-1 empty:hidden"}`}>
        {wide && shown.lines.length > 0 && (
          <ToggleGroup type="single" variant="outline" size="sm" value={layout} onValueChange={(v) => v !== "" && choose(v as Layout)} aria-label="Layout of the diff">
            <ToggleGroupItem value="unified" className="text-body">
              One column
            </ToggleGroupItem>
            <ToggleGroupItem value="split" className="text-body">
              Side by side
            </ToggleGroupItem>
          </ToggleGroup>
        )}
        {folds && (
          <Button type="button" variant="outline" size="sm" onClick={() => setWhole(!whole)}>
            {whole ? "Fold unchanged lines" : "Show whole file"}
          </Button>
        )}
        {merged && (
          <Button type="button" variant="ghost" size="sm" onClick={() => setPatchOnly(!patchOnly)}>
            {patchOnly ? "Show the file around the patch" : "Show the patch only"}
          </Button>
        )}
        {retry && !pending && (
          <Button type="button" variant="ghost" size="xs" onClick={() => void query.refetch()}>
            Try again
          </Button>
        )}
      </div>
      {pending ? (
        <p role="status" className="px-2 pb-1 text-body text-muted">
          Reading the whole file from the machine…
        </p>
      ) : why !== null ? (
        <p className="px-2 pb-1 text-body text-muted" data-testid="no-whole-file">
          {why} Only the patch is shown.
        </p>
      ) : around ? (
        <p className="px-2 pb-1 text-body text-muted" data-testid="file-from-machine">
          The unchanged lines you open here come from the machine, not from the stored patch.
          {redacted && <span data-testid="file-redacted"> Credentials in them are replaced by [redacted]; the patch is shown as it is.</span>}
        </p>
      ) : merged ? (
        <p className="px-2 pb-1 text-body text-muted">Only the patch is shown.</p>
      ) : null}
      {merged === null && (
        <MarkedLine kind="need" role="alert" className="px-2 py-1" data-testid="file-differs">
          The file on the machine does not match the patch, so only the patch is shown. The patch is what the gates and the warnings read.
        </MarkedLine>
      )}
      {around?.unusual && (
        <MarkedLine kind="need" className="px-2 py-1" data-testid="file-unusual">
          This file holds invisible or direction characters, shown as \uXXXX.
        </MarkedLine>
      )}
      {notebook !== null && <NotebookCells block={block} {...notebook} />}
      {shown.lines.length > 0 && <DiffView key={around ? "whole" : "patch"} bare tall={tall} diffs={[shown]} split={wide && layout === "split"} fold={around !== undefined && !whole} lead={lead} />}
    </div>
  );
}
