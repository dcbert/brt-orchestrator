import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { XIcon } from "lucide-react";
import { Mark } from "../../components/app/mark.tsx";
import { Button } from "../../components/ui/button.tsx";
import { cn } from "../../lib/utils.ts";
import { duration, firstLine } from "../../format.ts";
import { visible } from "../../markdown/visible.ts";
import { matchPatch, safeName, splitPatch, type ChangeRow } from "../../pipeline/patch.ts";
import { callsOf, changeAt, editedIn, findItem, judgedAfter } from "../../transcript/around.ts";
import type { TranscriptItem } from "../../transcript/build.ts";
import type { Chapter } from "../../transcript/chapters.ts";
import type { Held } from "../../transcript/held.ts";
import { DiffView } from "../shared/DiffView.tsx";
import { Markdown, MarkdownLine } from "../shared/Markdown.tsx";
import { useMediaQuery } from "../shared/useMediaQuery.ts";
import { OutputText, ToolBody } from "./tool-body.tsx";
import { chapterFacts, chapterName, isProblem, plural, SENT } from "./Transcript.tsx";

type Of<K extends TranscriptItem["kind"]> = Extract<TranscriptItem, { kind: K }>;

// A file of a captured change is chosen by the key of its event and its place in the list.
const FILE = "file:";
const fileKey = (diff: string, at: number) => `${FILE}${at}:${diff}`;

// Two columns of code, each with about 80 letters.
const SPLIT = "(min-width: 2500px)";

/**
 * What belongs to the chapter that a person reads, or the line they chose: its output, its change. It shows only what
 * the events hold, and what a person would else open in the text or on another page.
 */
export function BuildSide({ id, items, chapters, here, chosen, onJump, turnOpen }: { turnOpen: boolean; id: string; items: readonly TranscriptItem[]; chapters: readonly Chapter[]; here: Held<string | undefined>; chosen: Held<string | null>; onJump: (chapter: string) => void }) {
  const key = useSyncExternalStore(chosen.subscribe, chosen.get);
  const place = useResting(here);
  const box = useRef<HTMLElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const found = chapters.findIndex((c) => c.key === place);
  const at = found < 0 ? chapters.length - 1 : found;
  const chapter = chapters[at];
  const shown = key === null ? undefined : key.startsWith(FILE) ? fileOf(items, key) : lineOf(findItem(items, key));

  const inside = useRef(false);
  const choose = (next: string) => {
    inside.current = true;
    chosen.set(next);
  };
  const close = () => {
    chosen.set(null);
    const line = key === null ? undefined : [...document.querySelectorAll<HTMLElement>("[data-line]")].find((e) => e.dataset.line === key);
    if (line) line.focus({ preventScroll: true });
    else inside.current = true;
  };
  useEffect(() => {
    if (box.current) box.current.scrollTop = 0;
    // The button that was pressed in the panel is gone, and the focus would be nowhere.
    if (inside.current) title.current?.focus({ preventScroll: true });
    inside.current = false;
  }, [key]);

  if (chapter === undefined) return null;
  return (
    <aside
      id={id}
      ref={box}
      aria-label={shown ? "The chosen line" : "About this station"}
      className="sticky top-3 [contain:layout_paint] max-h-[calc(100cqh-3rem)] min-w-0 self-start overflow-y-auto rounded-lg border border-line bg-surface"
      data-testid="build-side"
      onKeyDown={(e) => {
        if (e.key === "Escape" && shown) {
          e.stopPropagation();
          close();
        }
      }}
    >
      <div className="sticky top-0 z-10 flex items-start justify-between gap-4 border-b border-line bg-surface px-5 py-3">
        <div className="min-w-0">
          <h2 ref={title} tabIndex={-1} className="text-title font-bold [overflow-wrap:anywhere] outline-none">
            {shown ? shown.title : chapterName(chapter)}
          </h2>
          <p className="text-body text-muted tabular-nums">{shown ? shown.facts : [chapter.result, ...chapterFacts(chapter, turnOpen && at === chapters.length - 1)].filter((f) => f !== "").join(", ")}</p>
        </div>
        {!shown && <p className="shrink-0 text-body text-muted">Choose a line to read it here</p>}
        {shown && (
          <Button type="button" variant="ghost" size="sm" className="-mr-2 shrink-0" onClick={close}>
            <XIcon aria-hidden="true" />
            Close
          </Button>
        )}
      </div>
      {shown ? shown.body : <Station chapters={chapters} at={at} onChoose={choose} onJump={onJump} />}
    </aside>
  );
}

// While a person scrolls past many chapters the panel waits: it would draw a change that nobody looks at.
const REST_MS = 150;

function useResting(here: Held<string | undefined>): string | undefined {
  const [place, setPlace] = useState(here.get);
  const known = useRef(place);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const take = () => {
      clearTimeout(timer);
      const settle = () => {
        known.current = here.get();
        setPlace(known.current);
      };
      if (known.current === undefined) settle();
      else timer = setTimeout(settle, REST_MS);
    };
    take();
    const off = here.subscribe(take);
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [here]);
  return place;
}

type Shown = { title: ReactNode; facts: string; body: ReactNode };

function lineOf(item: TranscriptItem | undefined): Shown | undefined {
  if (item?.kind === "tool") {
    const words = item.status === "ok" ? "done" : item.status === "abandoned" ? "no result" : item.status === "denied" ? "denied by policy" : item.status;
    return { title: item.name, facts: [words, item.durationMs === undefined ? "" : duration(item.durationMs)].filter((f) => f !== "").join(", "), body: <ToolBody key={item.key} item={item} tall /> };
  }
  if (item?.kind === "gate") {
    const r = item.result;
    return {
      title: <span className="font-mono">{`${r.repo === undefined ? "" : `${r.repo}: `}${r.gate_id}`}</span>,
      facts: gateFacts(item),
      body: <OutputText key={item.key} tall text={[r.error, r.output_tail].filter(Boolean).join("\n")} />,
    };
  }
  if (item?.kind === "setup") return { title: <span className="font-mono">{item.cmd}</span>, facts: `setup, ${item.ok ? "done" : "failed"}, ${duration(item.durationMs)}`, body: <OutputText key={item.key} tall text={item.outputTail} /> };
  if (item?.kind === "user") {
    return {
      title: (item.stage && SENT[item.stage]) ?? "BRT sent a message",
      facts: plural(item.text.split("\n").length, "line"),
      body: (
        <div className="px-5 py-4">
          <Markdown by="brt" text={item.text} />
        </div>
      ),
    };
  }
  return undefined;
}

const gateFacts = (item: Of<"gate">): string => {
  const r = item.result;
  return [r.round === 0 ? "base commit" : `round ${r.round}`, r.status, r.exit_code === null ? "" : `exit code ${r.exit_code}`, duration(r.duration_ms)].filter((f) => f !== "").join(", ");
};

const rowsOf = (diff: Of<"diff">): ChangeRow[] => matchPatch(diff.files, splitPatch(diff.patch)).rows;

function fileOf(items: readonly TranscriptItem[], key: string): Shown | undefined {
  const [, at = "", diffKey = ""] = /^file:(\d+):(.*)$/s.exec(key) ?? [];
  const diff = findItem(items, diffKey);
  const file = diff?.kind === "diff" ? diff.files[Number(at)] : undefined;
  if (diff?.kind !== "diff" || file === undefined) return undefined;
  return { title: <span className="font-mono">{safeName(file.path).text}</span>, facts: `Change after round ${diff.round}, +${file.added} −${file.removed}`, body: <FileOfRound key={key} diff={diff} at={Number(at)} /> };
}

function FileOfRound({ diff, at }: { diff: Of<"diff">; at: number }) {
  const block = useMemo(() => rowsOf(diff)[at]?.block ?? null, [diff.key, at]);
  const split = useMediaQuery(SPLIT, false);
  const diffs = useMemo(() => (block === null ? [] : [{ ...block, path: safeName(block.path).text }]), [block]);
  if (block === null || block.lines.length === 0) {
    return <p className="px-5 py-4 text-body text-muted">{diff.truncated ? "The stored change was cut at the size limit, and this file is not in it." : "This file has no lines to show, for example because it is binary, empty or only renamed."}</p>;
  }
  return <DiffView bare tall split={split} diffs={diffs} />;
}

function Part({ title, facts, children }: { title: string; facts?: string; children: ReactNode }) {
  return (
    <section className="min-w-0 space-y-1.5">
      <h3 className="flex flex-wrap items-baseline justify-between gap-x-4 text-body font-semibold">
        {title}
        {facts !== undefined && <span className="font-normal text-muted tabular-nums">{facts}</span>}
      </h3>
      {children}
    </section>
  );
}

const ROW = "h-auto w-full justify-between gap-4 rounded-sm px-2 py-1 text-left font-normal whitespace-normal";

function Station({ chapters, at, onChoose, onJump }: { chapters: readonly Chapter[]; at: number; onChoose: (key: string) => void; onJump: (chapter: string) => void }) {
  const chapter = chapters[at];
  const changes = changeAt(chapters, at);
  const items = chapter?.items ?? [];
  const calls = callsOf(items);
  const problems = calls.filter(isProblem);
  const building = chapter?.stage === "implement" || chapter?.stage === "fix";
  const edited = building && changes.length === 0 ? editedIn(items) : [];
  const gates = items.filter((i): i is Of<"gate"> => i.kind === "gate");
  // The blockers are in the text, in full.
  const minor = chapter?.stage === "review" ? (items.findLast((i): i is Of<"review"> => i.kind === "review")?.review?.findings ?? []).filter((f) => f.severity !== "blocker") : [];
  const judged = judgedAfter(chapters, at);
  return (
    <div className={cn("px-5 py-4 max-[2999px]:space-y-6", changes.length > 0 && "min-[3000px]:grid min-[3000px]:grid-cols-[28rem_minmax(0,1fr)] min-[3000px]:items-start min-[3000px]:gap-x-8")}>
      <div className="min-w-0 space-y-6">
        {judged.length > 0 && (
          <Part title="What came of it">
            <ul className="-mx-2">
              {judged.map((c) => (
                <li key={c.key}>
                  <Button type="button" variant="ghost" className={ROW} onClick={() => onJump(c.key)}>
                    <span className="flex items-center gap-2">
                      <Mark kind={c.mark} />
                      {chapterName(c)}
                    </span>{" "}
                    <span className="font-medium text-ink">{c.result}</span>
                  </Button>
                </li>
              ))}
            </ul>
          </Part>
        )}
        {gates.map((g) => {
          const text = [g.result.error, g.result.output_tail].filter(Boolean).join("\n");
          return (
            <Part key={g.key} title={`${g.result.repo === undefined ? "" : `${g.result.repo}: `}${g.result.gate_id}`} facts={gateFacts(g)}>
              {text.trim() === "" ? <p className="text-body text-muted">No output.</p> : <OutputText text={text} className="overflow-hidden rounded-md bg-raised" />}
            </Part>
          );
        })}
        {minor.length > 0 && (
          <Part title="Other findings of this review" facts={String(minor.length)}>
            <ul className="divide-y divide-line">
              {minor.map((f, i) => (
                <li key={i} className="space-y-1 py-2.5 text-body">
                  <p className="font-semibold text-ink">
                    {f.severity[0]?.toUpperCase()}
                    {f.severity.slice(1)}: <MarkdownLine text={f.title} />
                  </p>
                  {f.file !== undefined && (
                    <p className="font-mono [overflow-wrap:anywhere] text-muted">
                      {visible(f.file)}
                      {f.line !== undefined && `:${f.line}`}
                    </p>
                  )}
                  {f.detail !== "" && <Markdown by="reviewer" whole text={f.detail} />}
                </li>
              ))}
            </ul>
          </Part>
        )}
        {problems.length > 0 && (
          <Part title="Calls that did not go well" facts={`${problems.length} of ${calls.length}`}>
            <ul className="-mx-2">
              {problems.map((t) => (
                <li key={t.key}>
                  <Button type="button" variant="ghost" className={ROW} onClick={() => onChoose(t.key)}>
                    <span className="min-w-0">
                      <span className="block truncate font-mono text-muted">
                        <span className="font-sans font-medium text-fg">{t.name}</span> {t.summary}
                      </span>
                      <span className="block truncate font-mono text-fg">{t.status === "denied" ? (t.deniedReason ?? "denied by policy") : t.status === "abandoned" ? "no result" : firstLine(t.output)}</span>
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
          </Part>
        )}
        {changes.map((diff) => (
          <Part key={diff.key} title={`${diff.repo === undefined ? "The change" : `The change in ${diff.repo}`} after round ${diff.round}`} facts={`${plural(diff.files.length, "file")}, +${diff.files.reduce((n, f) => n + f.added, 0)} −${diff.files.reduce((n, f) => n + f.removed, 0)}`}>
            <Files rows={diff.files.map((f, i) => ({ key: fileKey(diff.key, i), ...f }))} onChoose={onChoose} />
          </Part>
        ))}
        {edited.length > 0 && (
          <Part title="Files that the agent edited" facts={String(edited.length)}>
            <Files rows={edited.map((f) => ({ ...f, key: f.last }))} onChoose={onChoose} />
          </Part>
        )}
      </div>
      <div className="min-w-0 space-y-6">
        {changes.map((diff) => (
          <Lines key={diff.key} diff={diff} />
        ))}
      </div>
    </div>
  );
}

// The change itself under its list, as far as a person reads it without a choice.
const FIRST_LINES = 400;

function Lines({ diff }: { diff: Of<"diff"> }) {
  const { shown, left } = useMemo(() => {
    const blocks = rowsOf(diff).flatMap((r) => (r.block !== null && r.block.lines.length > 0 ? [{ ...r.block, path: safeName(r.block.path).text }] : []));
    let lines = 0;
    const shown = blocks.filter((b) => (lines += b.lines.length) <= FIRST_LINES);
    return { shown, left: blocks.length - shown.length };
  }, [diff.key]);
  if (shown.length === 0) return null;
  return (
    <div className="min-w-0 space-y-2">
      <div className="-m-2">
        <DiffView diffs={shown} />
      </div>
      {left > 0 && <p className="text-body text-muted">{plural(left, "more file")}: choose {left === 1 ? "it" : "one"} in the list above.</p>}
    </div>
  );
}

function Files({ rows, onChoose }: { rows: readonly { key: string; path: string; added: number; removed: number }[]; onChoose: (key: string) => void }) {
  return (
    <ul className="-mx-2 max-w-3xl">
      {rows.map((f) => (
        <li key={f.key}>
          <Button type="button" variant="ghost" className={ROW} onClick={() => onChoose(f.key)}>
            <span className="min-w-0 font-mono break-all">{safeName(f.path).text}</span>
            <span className="shrink-0 text-muted tabular-nums">
              +{f.added} −{f.removed}
            </span>
          </Button>
        </li>
      ))}
    </ul>
  );
}
