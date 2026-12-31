import { fewerPassed, nothingPassed, sameGate, type EvidencePack, type Finding, type GateResult } from "@brt/protocol";
import { useMemo, type ReactNode } from "react";
import { Button } from "../../components/ui/button.tsx";
import { safeName, type PatchFile } from "../../pipeline/patch.ts";
import { DiffView } from "../shared/DiffView.tsx";
import { AsWritten, Markdown, MarkdownLine } from "../shared/Markdown.tsx";
import { linesAround } from "./excerpt.tsx";
import { namedFiles } from "./named-files.ts";
import type { FileEntry } from "./path.ts";
import { plural } from "./shared.tsx";
import { visible } from "./shown.tsx";

// The lines of code around a place, before and after it.
const AROUND = 16;
const MOST_FILES = 4;

export type SideOf =
  | { kind: "decision"; text: string }
  | { kind: "blocker"; findings: readonly Finding[] }
  // The place that a problem points at, as `Show the place in the change` does.
  | { kind: "place"; file: string; line: number | undefined }
  // fewer: only the gates in which fewer tests passed than before.
  | { kind: "gates"; fewer?: true }
  | { kind: "file"; file: FileEntry }
  | { kind: "decide" };

function Part({ title, about, children, action }: { title: ReactNode; about?: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <section className="min-w-0 space-y-3 px-6 py-5">
      <div className="space-y-0.5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4">
          <h3 className="min-w-0 text-title font-bold [overflow-wrap:anywhere]">{title}</h3>
          {action}
        </div>
        {about !== undefined && <p className="text-body text-muted">{about}</p>}
      </div>
      {children}
    </section>
  );
}

function Code({ file, line, onOpen }: { file: FileEntry; line?: number | undefined; onOpen: (id: string) => void }) {
  const block = file.row.block;
  // The anchors of the lines belong to the file of the change itself, which a link jumps to.
  const diffs = useMemo((): PatchFile[] => {
    if (block === null || block.lines.length === 0) return [];
    const plain = { ...block, path: safeName(block.path).text };
    delete plain.anchor;
    return [(line === undefined ? undefined : linesAround(plain, line, AROUND)) ?? plain];
  }, [block, line]);
  return (
    <Part
      title={<span className="font-mono">{safeName(file.path).text}</span>}
      about={`In the change: +${file.added} −${file.removed}${file.repo === undefined ? "" : `, repo ${file.repo}`}`}
      action={
        <Button type="button" variant="link" size="xs" className="px-0" onClick={() => onOpen(`file:${file.id}`)}>
          Open the file
        </Button>
      }
    >
      {diffs.length === 0 ? (
        <p className="text-body text-muted">This file has no lines to show here.</p>
      ) : (
        <div className="overflow-hidden rounded-md border border-line bg-canvas">
          <DiffView bare diffs={diffs} />
        </div>
      )}
    </Part>
  );
}

function Said({ pack }: { pack: EvidencePack }) {
  const report = pack.report;
  if (!report || (!report.headline?.trim() && !report.summary.trim())) return null;
  return (
    <Part title="What the agent says it did" about="The agent wrote this text. BRT did not check it.">
      <AsWritten texts={[report.summary]} lines={[report.headline]}>
        <div className="space-y-3">
          {report.headline?.trim() && (
            <p className="max-w-prose text-body font-semibold text-ink">
              <MarkdownLine text={report.headline} />
            </p>
          )}
          <Markdown by="agent" text={report.summary} />
        </div>
      </AsWritten>
    </Part>
  );
}

function Asked({ pack }: { pack: EvidencePack }) {
  const t = pack.ticket;
  if (!t || (!t.body.trim() && !t.title.trim())) return null;
  const typed = t.number === undefined && t.key === undefined;
  return (
    <Part title={typed ? "The task" : "The ticket"}>
      <AsWritten texts={[t.body]} lines={[t.title]}>
        <div className="space-y-3">
          <p className="max-w-prose text-body font-semibold text-ink">
            <MarkdownLine text={t.title} />
          </p>
          {t.body.trim() && <Markdown by={typed ? "person" : "ticket"} text={t.body} />}
        </div>
      </AsWritten>
    </Part>
  );
}

// The gates that failed, and those that skipped every test: their output says why.
const toRead = (pack: EvidencePack, fewer?: true): GateResult[] =>
  (pack.latest?.results ?? []).filter((r) => fewer ? fewerPassed(pack.latest, pack.baseline?.results).some(({ gate }) => sameGate(gate, r)) : r.status !== "passed" || nothingPassed(r) || (pack.latest?.verdicts ?? []).some((v) => v.verdict === "failed" && sameGate(v, r)));

function Outputs({ pack, fewer }: { pack: EvidencePack; fewer?: true | undefined }) {
  return toRead(pack, fewer).map((r) => (
    <Part
      key={`${r.repo ?? ""}:${r.gate_id}`}
      title={<span className="font-mono">{visible(`${r.repo === undefined ? "" : `${r.repo}: `}${r.gate_id}`)}</span>}
      about={`Last lines of the output, round ${r.round}${r.exit_code === null ? "" : `, exit code ${r.exit_code}`}`}
    >
      <pre className="overflow-x-auto rounded-md bg-raised px-3 py-2 font-mono text-body break-words whitespace-pre-wrap text-fg">{visible([r.error, r.output_tail].filter(Boolean).join("\n")) || "No output."}</pre>
    </Part>
  ));
}

function Files({ files, about, onOpen }: { files: readonly FileEntry[]; about?: string; onOpen: (id: string) => void }) {
  if (files.length === 0) return null;
  return (
    <Part title="The change" about={about ?? plural(files.length, "file", "files")}>
      <ul className="-mx-2 max-w-3xl">
        {files.map((f) => (
          <li key={f.id}>
            <Button type="button" variant="ghost" className="h-auto w-full justify-between gap-4 rounded-sm px-2 py-1 text-left font-normal whitespace-normal" onClick={() => onOpen(`file:${f.id}`)}>
              <span className="min-w-0 font-mono break-all">{safeName(f.repo === undefined ? f.path : `${f.repo}/${f.path}`).text}</span>
              <span className="shrink-0 text-muted tabular-nums">
                +{f.added} −{f.removed}
              </span>
            </Button>
          </li>
        ))}
      </ul>
    </Part>
  );
}

// Two texts stand beside each other where both keep their reading width.
function Texts({ children }: { children: ReactNode }) {
  return <div className="divide-y divide-line min-[2400px]:grid min-[2400px]:grid-cols-2 min-[2400px]:divide-x min-[2400px]:divide-y-0">{children}</div>;
}

const samePlace = (f: Finding, file: FileEntry) => f.file === file.path && (f.repo === undefined || f.repo === file.repo);
const findingsOn = (pack: EvidencePack, file: FileEntry): Finding[] => (pack.review?.findings ?? []).filter((f) => samePlace(f, file));

// Whether there is something to stand beside the item. An empty panel would be worse than none.
export function hasSide(side: SideOf | null, raw: EvidencePack, files: readonly FileEntry[]): side is SideOf {
  if (side === null) return false;
  if (side.kind === "file") return findingsOn(raw, side.file).length > 0;
  if (side.kind === "blocker") return side.findings.some((f) => files.some((e) => samePlace(f, e)));
  if (side.kind === "place") return files.some((f) => f.id === side.file);
  if (side.kind === "gates") return toRead(raw, side.fewer).length > 0;
  return Boolean(raw.report ?? raw.ticket);
}

/**
 * What a person would else open to answer the item: the code it is about, the words of the report, the task. `raw` has
 * the names as they are, which files are compared by; `pack` is what is shown.
 */
export function ItemSide({ side, pack, raw, files, onOpen }: { side: SideOf; pack: EvidencePack; raw: EvidencePack; files: readonly FileEntry[]; onOpen: (id: string) => void }) {
  return (
    <aside
      aria-label="What belongs to this item"
      className="sticky top-6 max-h-[calc(100cqh-3rem)] min-w-0 divide-y divide-line self-start overflow-y-auto rounded-lg border border-line bg-surface"
      data-testid="item-side"
    >
      <Parts side={side} pack={pack} raw={raw} files={files} onOpen={onOpen} />
    </aside>
  );
}

function Parts({ side, pack, raw, files, onOpen }: { side: SideOf; pack: EvidencePack; raw: EvidencePack; files: readonly FileEntry[]; onOpen: (id: string) => void }) {
  if (side.kind === "gates") return <Outputs pack={raw} fewer={side.fewer} />;
  if (side.kind === "place") {
    const file = files.find((f) => f.id === side.file);
    return (
      <>
        {file && <Code key={`${file.id}:${side.line}`} file={file} line={side.line} onOpen={onOpen} />}
        <Said pack={pack} />
      </>
    );
  }
  if (side.kind === "blocker") {
    // The lines of an earlier review are those of the change of then, so the whole change of the file of now is shown.
    const now = files.filter((e) => side.findings.some((f) => samePlace(f, e)));
    return (
      <>
        {now.map((file) => (
          <Code key={file.id} file={file} onOpen={onOpen} />
        ))}
        <Said pack={pack} />
      </>
    );
  }
  if (side.kind === "file") {
    const found = findingsOn(raw, side.file);
    return (
      <Part title="What the reviewer says of this file" about={plural(found.length, "finding", "findings")}>
        <AsWritten texts={found.map((f) => f.detail)} lines={found.map((f) => f.title)}>
          <ul className="divide-y divide-line">
            {found.map((f, i) => (
              <li key={i} className="space-y-1.5 py-4 first:pt-0">
                <p className="text-body font-semibold text-ink">
                  {`${f.severity[0]?.toUpperCase()}${f.severity.slice(1)}: `}
                  <MarkdownLine text={visible(f.title)} />
                </p>
                {f.line !== undefined && <p className="text-body text-muted">Line {f.line}</p>}
                {f.detail !== "" && <Markdown by="reviewer" text={visible(f.detail)} />}
              </li>
            ))}
          </ul>
        </AsWritten>
      </Part>
    );
  }
  if (side.kind === "decide") {
    return (
      <>
        <Texts>
          <Said pack={pack} />
          <Asked pack={pack} />
        </Texts>
        <Files files={files} onOpen={onOpen} />
      </>
    );
  }
  const named = namedFiles(side.text, files);
  return (
    <>
      {named.slice(0, MOST_FILES).map((file) => (
        <Code key={file.id} file={file} onOpen={onOpen} />
      ))}
      {named.length > MOST_FILES && (
        <p className="px-6 py-3 text-body text-muted">This text names {named.length - MOST_FILES} more changed files. They are in step 2.</p>
      )}
      <Texts>
        <Said pack={pack} />
        <Asked pack={pack} />
      </Texts>
      {named.length === 0 && <Files files={files} about="This text names no changed file. These are all of them." onOpen={onOpen} />}
    </>
  );
}
