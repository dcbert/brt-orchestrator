import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../components/ui/button.tsx";
import { foldRows, limitRows, pairRows, type Segment } from "../../pipeline/whole-file.ts";
import type { DiffLine, FileDiff } from "../../transcript/diff.ts";
import { useTokens, type Token } from "./highlight.ts";

// A tool card shows this many rows of a file first, after folding; an opened fold does not count. A page of its own
// shows all.
const FIRST_LINES = 400;

const ROW = {
  add: { sign: "+", row: "bg-diff-add", text: "text-fg", sign_: "text-ink" },
  del: { sign: "-", row: "bg-diff-del", text: "text-fg", sign_: "text-ink" },
  ctx: { sign: " ", row: "", text: "text-muted", sign_: "text-muted" },
} as const;

const SPOKEN = { add: "added: ", del: "removed: ", ctx: "" } as const;

// lead: an empty row on top, where the first fold will stand once the file is read, so the lines do not move.
export type DiffLayout = { split?: boolean; fold?: boolean; lead?: boolean };

// bare: no frame and no caption, for a list row that already names the file. tall: the page scrolls, not the diff.
export function DiffView({ diffs, bare = false, tall = false, split = false, fold = false, lead = false }: { diffs: readonly FileDiff[]; bare?: boolean; tall?: boolean } & DiffLayout) {
  return (
    <div className={bare ? "" : "space-y-2 p-2"}>
      {diffs.map((diff, i) => (
        <figure key={i} className={bare ? "overflow-hidden" : "overflow-hidden rounded-md bg-canvas"} data-testid="diff" aria-label={bare ? diff.path || "(no path)" : undefined}>
          {!bare && (
            <figcaption className="flex items-start gap-2 border-b border-line px-3 py-1 text-body">
              <span className="min-w-0 font-mono break-all text-fg">{diff.path || "(no path)"}</span>
              <span className="text-muted"> {diff.title}</span>
              <span className="ml-auto shrink-0 text-muted tabular-nums">
                +{diff.added} −{diff.removed}
              </span>
            </figcaption>
          )}
          {diff.lines.length === 0 ? <p className="px-3 py-2 text-body text-muted">No lines.</p> : <Lines diff={diff} tall={tall} split={split} fold={fold} lead={lead} />}
        </figure>
      ))}
    </div>
  );
}

function Code({ text, tokens }: { text: string; tokens: Token[] | undefined }) {
  if (!tokens || tokens.length === 0) return text || " ";
  return tokens.map((t, i) => (
    <span key={i} style={t.color === undefined ? undefined : { color: t.color }}>
      {t.content}
    </span>
  ));
}

function Lines({ diff, tall, split, fold, lead }: { diff: FileDiff; tall: boolean; split: boolean; fold: boolean; lead: boolean }) {
  const [all, setAll] = useState(false);
  const cut = useMemo(() => {
    const segments: Segment[] = fold ? foldRows(diff.lines) : [{ from: 0, to: diff.lines.length, folded: false }];
    return limitRows(diff.lines, segments, tall || all ? Infinity : FIRST_LINES);
  }, [diff.lines, fold, tall, all]);
  const { segments } = cut;
  const rows = useMemo(() => diff.lines.slice(0, cut.end), [diff.lines, cut.end]);
  const tokens = useTokens(rows, diff.path);
  // Opened folds, by their first row.
  const [opened, setOpened] = useState<ReadonlySet<number>>(new Set());
  const [focus, setFocus] = useState<number | null>(null);
  const table = useRef<HTMLTableElement>(null);

  // The button of a fold is gone once it opened, so the focus goes to the first line it showed.
  useEffect(() => {
    if (focus === null) return;
    table.current?.querySelector<HTMLElement>(`[data-row="${focus}"]`)?.focus();
    setFocus(null);
  }, [focus]);

  const anchor = (row: DiffLine) => (diff.anchor && row.line !== undefined ? `${diff.anchor}-L${row.line}` : undefined);
  const focusable = (i: number) => (opened.has(i) ? { "data-row": i, tabIndex: -1 } : {});

  const unified = (from: number, to: number) =>
    rows.slice(from, to).map((line, n) => {
      const i = from + n;
      const s = ROW[line.kind];
      return (
        <tr key={i} id={anchor(line)} className={`scroll-mt-4 ${s.row}`} data-line={line.kind} {...focusable(i)}>
          <td className="w-8 px-2 text-right text-muted select-none">{line.line ?? (diff.numbered ? i + 1 : "")}</td>
          <td className={`w-4 text-center select-none ${s.sign_}`} aria-hidden="true">
            {s.sign}
          </td>
          <td className={`pr-4 whitespace-pre ${s.text}`}>
            <span className="sr-only">{SPOKEN[line.kind]}</span>
            <Code text={line.text} tokens={tokens?.get(i)} />
          </td>
        </tr>
      );
    });

  const half = (i: number | null, side: "old" | "new") => {
    const line = i === null ? undefined : rows[i];
    if (i === null || line === undefined) return <td colSpan={2} className="border-l border-line bg-surface" />;
    const s = ROW[line.kind];
    const number = side === "old" ? line.oldLine : line.line;
    const twice = line.kind === "ctx" && side === "old" ? true : undefined;
    return (
      <>
        {/* An unchanged line stands on both sides; a screen reader gets the one of the new side. */}
        <td className={`border-l border-line px-2 text-right align-top text-muted select-none ${s.row}`} aria-hidden={twice}>
          {number ?? ""}
        </td>
        <td className={`pr-2 align-top break-all whitespace-pre-wrap ${s.row} ${s.text}`}>
          <span aria-hidden="true" className={`inline-block w-4 text-center select-none ${s.sign_}`}>
            {s.sign}
          </span>
          <span aria-hidden={twice}>
            {line.kind !== "ctx" && <span className="sr-only">{side === "old" ? "old: " : "new: "}{SPOKEN[line.kind]}</span>}
            <Code text={line.text} tokens={tokens?.get(i)} />
          </span>
        </td>
      </>
    );
  };

  const sideBySide = (from: number, to: number) =>
    pairRows(rows, from, to).map((pair) => {
      const right = pair.right === null ? undefined : rows[pair.right];
      const first = pair.left ?? pair.right ?? from;
      return (
        <tr key={first} id={right && anchor(right)} className="scroll-mt-4" data-line={(right ?? rows[first])?.kind} {...focusable(first)}>
          {half(pair.left, "old")}
          {half(pair.right, "new")}
        </tr>
      );
    });

  return (
    <div className={tall ? "relative overflow-x-auto" : "relative max-h-96 overflow-auto"}>
      <table ref={table} className={`border-collapse font-mono text-body leading-5 ${split ? "w-full table-fixed" : "w-max min-w-full"}`} data-layout={split ? "split" : "unified"}>
        {split && (
          <colgroup>
            <col className="w-14" />
            <col />
            <col className="w-14" />
            <col />
          </colgroup>
        )}
        <tbody>
          {lead && (
            <tr aria-hidden="true">
              <td colSpan={split ? 4 : 3} className="h-7 bg-surface" />
            </tr>
          )}
          {segments.map((s) =>
            s.folded && !opened.has(s.from) ? (
              <tr key={`fold-${s.from}`} className="bg-surface">
                <td colSpan={split ? 4 : 3} className="px-2 py-0.5 font-sans">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setOpened(new Set([...opened, s.from]));
                      setFocus(s.from);
                    }}
                  >
                    Show {s.to - s.from} unchanged lines
                  </Button>
                </td>
              </tr>
            ) : split ? (
              sideBySide(s.from, s.to)
            ) : (
              unified(s.from, s.to)
            ),
          )}
        </tbody>
      </table>
      {rows.length < diff.lines.length && (
        <p className="border-t border-line px-3 py-1">
          <Button type="button" variant="ghost" size="xs" onClick={() => setAll(true)}>
            Show {diff.lines.length - rows.length} more lines
            {cut.changed > 0 && `, ${cut.changed} of them added or removed`}
          </Button>
        </p>
      )}
    </div>
  );
}
