import { NO_PLAN_REASON, baseMergeCodeText, changeRequestWords, gateKey, isSizeCheck, mergeCodeText, onlyTooLarge, type RunKind, type PlanDecision, type RunState, type Stage } from "@brt/protocol";
import { ArrowDown, ArrowUpRightIcon, ChevronRightIcon } from "lucide-react";
import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { decisionRecordedText } from "../../auto-delivery/model.ts";
import { Mark, type MarkKind } from "../../components/app/mark.tsx";
import { Panel } from "../../components/app/panel.tsx";
import { IsolatedText, UntrustedText } from "../../components/app/untrusted.tsx";
import { Button } from "../../components/ui/button.tsx";
import { TooltipProvider } from "../../components/ui/tooltip.tsx";
import { cn } from "../../lib/utils.ts";
import { cost, duration, firstLine, webUrl, sentence, withOpenTurn } from "../../format.ts";
import { STAGE_LABEL } from "../../pipeline/build.ts";
import { runHref, runTabHref } from "../../route.ts";
import { visible } from "../../markdown/visible.ts";
import { chaptersOf, type Chapter } from "../../transcript/chapters.ts";
import { shortSha, type TranscriptItem } from "../../transcript/build.ts";
import { Held } from "../../transcript/held.ts";
import { editDiffs } from "../../transcript/diff.ts";
import { ConstraintLink, ConstraintPaths, isConstraintRow } from "../shared/ConstraintRow.tsx";
import { Hint } from "../shared/Hint.tsx";
import { Markdown, MarkdownLine, WrittenText } from "../shared/Markdown.tsx";
import { useWide } from "../shared/wide.ts";
import { BuildSide } from "./BuildSide.tsx";
import { OutputText, ToolBody } from "./tool-body.tsx";
import { NO_PLAN_LABEL, STATE_META, stateLabel } from "../shared/state.tsx";

type Of<K extends TranscriptItem["kind"]> = Extract<TranscriptItem, { kind: K }>;
type ToolItem = Of<"tool">;

type TranscriptOptions = {
  // Set to show a "show in graph" link on each subagent block.
  runId: string | null;
  // Subagent blocks start closed, for example in the drill-down of the main agent.
  collapseAgents: boolean;
  // Some states have another word on a prompt run.
  runKind?: RunKind | undefined;
};

const TranscriptContext = createContext<TranscriptOptions>({ runId: null, collapseAgents: false });

function StateWord({ state }: { state: RunState }) {
  const { runKind } = useContext(TranscriptContext);
  return runKind === undefined ? STATE_META[state].label : stateLabel({ kind: runKind, state });
}

// A past event is text: its words say how it ended. Only the last one may have a mark, while the run works or waits.
const LastEvent = createContext(false);

// Whether a build follows the round that this item is part of.
const GoesBack = createContext(true);

function EventMark({ kind, className }: { kind: MarkKind | null; className?: string }) {
  return useContext(LastEvent) && kind !== null ? <Mark kind={kind} className={className} /> : null;
}

// What the person opened or folded, by item key (an event cursor, so it is stable). It lives outside the components,
// so a line stays open while new events arrive and when the view is mounted again after a reconnect.
class OpenState {
  private map = new Map<string, boolean>();
  private listeners = new Set<() => void>();
  get = (key: string): boolean | undefined => this.map.get(key);
  set = (keys: readonly string[], open: boolean) => {
    for (const key of keys) this.map.set(key, open);
    for (const l of this.listeners) l();
  };
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
}

const openByRun = new Map<string, OpenState>();
const OpenContext = createContext<OpenState>(new OpenState());

function useOpen(key: string, fallback: boolean): [boolean, (open: boolean) => void] {
  const store = useContext(OpenContext);
  const value = useSyncExternalStore(store.subscribe, () => store.get(key));
  const set = useCallback((open: boolean) => store.set([key], open), [store, key]);
  return [value ?? fallback, set];
}

// In a wide window a line opens in the panel at the side, so nothing moves in the text. undefined: it opens in place.
const SideContext = createContext<Held<string | null> | undefined>(undefined);
const NOTHING = new Held<string | null>(null);

function useSide(key: string): { side: Held<string | null> | undefined; beside: boolean } {
  const side = useContext(SideContext);
  const held = side ?? NOTHING;
  return { side, beside: useSyncExternalStore(held.subscribe, () => held.get() === key) };
}

// Opens a line in its place, or at the side where there is one. A line that is open in its place closes there.
function useLine(key: string, open: boolean, setOpen: (open: boolean) => void) {
  const { side, beside } = useSide(key);
  const press = () => {
    if (open || side === undefined) setOpen(!open);
    else side.set(beside ? null : key);
  };
  return { press, beside, props: { "aria-expanded": open || beside, "data-line": key, ...(beside ? { "aria-controls": SIDE_ID } : {}) } as const };
}

const SIDE_ID = "build-side";

// Keys of everything that folds: tool groups, tool lines, prompts of BRT and subagents.
function foldKeys(items: readonly TranscriptItem[], out: string[] = []): string[] {
  for (const block of blocksOf(items)) {
    if (block.kind === "tools") out.push(block.key, ...block.items.map((t) => t.key));
    else if (block.kind === "item" && block.item.kind === "user" && block.item.source === "orchestrator") out.push(block.item.key);
    else if (block.kind === "item" && block.item.kind === "agent") {
      out.push(block.item.key);
      foldKeys(block.item.items, out);
    }
  }
  return out;
}

// `live`: the run still works or waits. `tail` stands after the last item, in the column of the text.
export function Transcript({ items, live = false, runId = null, collapseAgents = false, runKind, turnOpen = false, tail }: { items: readonly TranscriptItem[]; live?: boolean; turnOpen?: boolean; tail?: ReactNode } & Partial<TranscriptOptions>) {
  const options = useMemo(() => ({ runId, collapseAgents, runKind }), [runId, collapseAgents, runKind]);
  const [own] = useState(() => new OpenState());
  const store = useMemo(() => {
    if (runId === null) return own;
    const known = openByRun.get(runId);
    if (known) return known;
    const made = new OpenState();
    openByRun.set(runId, made);
    return made;
  }, [runId, own]);
  const chapters = useMemo(() => (collapseAgents ? [] : chaptersOf(items, live)), [items, live, collapseAgents]);
  const main = useRef<HTMLDivElement>(null);
  const wide = useWide() && chapters.length > 0;
  const [side] = useState(() => new Held<string | null>(null));
  const [here] = useState(() => new Held<string | undefined>(undefined));
  const [written, setWritten] = useState(false);
  const list = (
    <>
      {!collapseAgents && items.length > 0 && (
        <div className="mb-1 flex flex-wrap justify-end gap-1" role="group" aria-label="How the transcript looks">
          <Button type="button" variant="ghost" size="sm" className="text-body text-muted" aria-pressed={written} onClick={() => setWritten(!written)}>
            {written ? "Show it formatted" : "Show as written"}
          </Button>
          <Button type="button" variant="ghost" size="sm" className="text-body" onClick={() => store.set(foldKeys(items), true)}>
            Open all
          </Button>
          <Button type="button" variant="ghost" size="sm" className="text-body" onClick={() => store.set(foldKeys(items), false)}>
            Fold all
          </Button>
        </div>
      )}
      {chapters.length < 2 ? (
        <LastEvent.Provider value={live}>
          <TranscriptList items={items} />
        </LastEvent.Provider>
      ) : (
        <div className="space-y-12">
          {chapters.map((c, i) => (
            <LastEvent.Provider key={c.key} value={live && i === chapters.length - 1}>
              <ChapterView chapter={c} open={turnOpen && i === chapters.length - 1} />
            </LastEvent.Provider>
          ))}
        </div>
      )}
      {tail}
    </>
  );
  return (
    <TranscriptContext.Provider value={options}>
      <WrittenText value={written}>
        <OpenContext.Provider value={store}>
          {chapters.length < 2 && !wide ? (
            list
          ) : (
            <SideContext.Provider value={wide ? side : undefined}>
              <div data-wide={wide ? "" : undefined} className={wide ? cn("grid items-start gap-x-10", chapters.length > 1 ? "grid-cols-[15rem_clamp(46rem,42vw,60rem)_minmax(0,1fr)]" : "grid-cols-[clamp(46rem,42vw,60rem)_minmax(0,1fr)]") : "flex items-start gap-12"}>
                {chapters.length > 1 && <Outline chapters={chapters} main={main} here={here} />}
                <div ref={main} className="@container max-w-5xl min-w-0 flex-1">
                  {list}
                </div>
                {wide && <BuildSide id={SIDE_ID} items={items} chapters={chapters} here={here} chosen={side} onJump={(key) => jumpTo(main.current, key)} turnOpen={turnOpen} />}
              </div>
            </SideContext.Provider>
          )}
        </OpenContext.Provider>
      </WrittenText>
    </TranscriptContext.Provider>
  );
}

export const chapterName = (c: Chapter): string => (c.stage === "person" ? "You" : c.stage === null ? "Start" : `${stageWord(c.stage)}${c.round !== undefined && c.stage !== "baseline" ? ` round ${c.round}` : ""}`);

export const chapterFacts = (c: Chapter, open = false): string[] => {
  const price = cost(c.costUsd);
  return [c.durationMs === undefined ? "" : duration(c.durationMs), withOpenTurn(price ? `~${price}` : null, open, c.costUsd) ?? ""].filter((f) => f !== "");
};

const ChapterView = memo(
  function ChapterView({ chapter, open }: { chapter: Chapter; open: boolean }) {
    const live = useContext(LastEvent);
    const name = chapterName(chapter);
    const by = chapter.start?.messageBy;
    return (
      <section aria-label={name} data-chapter={chapter.key} className="scroll-mt-0">
        <div className="sticky top-0 z-10 mb-4 flex flex-wrap items-baseline justify-between gap-x-6 border-b border-line-strong bg-canvas pt-3 pb-2" data-testid={chapter.start && "stage-item"}>
          <h2 className="flex min-w-0 flex-wrap items-baseline gap-x-3 text-lead font-bold">
            {name}{" "}
            {by !== undefined && <span className="min-w-0 text-body font-normal text-muted [overflow-wrap:anywhere]">message {by}</span>}
          </h2>
          <p className="flex items-baseline gap-x-4 text-body text-muted tabular-nums">
            {chapter.result !== "" && (
              <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
                {live && (chapter.mark === "works" || chapter.mark === "need") && <Mark kind={chapter.mark} />}
                {chapter.result}{" "}
              </span>
            )}
            {chapterFacts(chapter, open).map((f) => (
              <span key={f}>{f} </span>
            ))}
          </p>
        </div>
        <GoesBack.Provider value={chapter.mark === "back"}>
          <TranscriptList items={chapter.items} />
        </GoesBack.Provider>
      </section>
    );
  },
  (a, b) => a.open === b.open && a.chapter.result === b.chapter.result && a.chapter.mark === b.chapter.mark && a.chapter.durationMs === b.chapter.durationMs && a.chapter.costUsd === b.chapter.costUsd && sameList(a.chapter.items, b.chapter.items),
);

// The nearest box that scrolls: the outline moves it and follows it.
function scrollerOf(el: HTMLElement | null): HTMLElement | null {
  for (let at = el?.parentElement ?? null; at !== null; at = at.parentElement) if (/auto|scroll/.test(getComputedStyle(at).overflowY)) return at;
  return null;
}

const jumpTo = (main: HTMLElement | null, key: string) => [...(main?.querySelectorAll<HTMLElement>("[data-chapter]") ?? [])].find((s) => s.dataset.chapter === key)?.scrollIntoView?.({ block: "start" });

// The run as a line of stations from top to bottom, only where the window has the space beside the text.
function Outline({ chapters, main, here: place }: { chapters: readonly Chapter[]; main: { current: HTMLDivElement | null }; here: Held<string | undefined> }) {
  const here = useSyncExternalStore(place.subscribe, place.get);
  const count = chapters.length;
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const line = nav.current?.querySelector<HTMLElement>("[aria-current]");
    if (!nav.current || !line) return;
    const { top, bottom } = nav.current.getBoundingClientRect();
    const at = line.getBoundingClientRect();
    if (at.top < top) nav.current.scrollTop -= top - at.top;
    else if (at.bottom > bottom) nav.current.scrollTop += at.bottom - bottom;
  }, [here, count]);
  useEffect(() => {
    const box = scrollerOf(main.current);
    if (box === null) return;
    let frame = 0;
    const all = [...(main.current?.querySelectorAll<HTMLElement>("[data-chapter]") ?? [])];
    const read = () => {
      frame = 0;
      const top = box.getBoundingClientRect().top + 80;
      const end = box.scrollHeight - box.scrollTop - box.clientHeight < 8;
      place.set((end ? all.at(-1) : (all.findLast((s) => s.getBoundingClientRect().top <= top) ?? all[0]))?.dataset.chapter);
    };
    const later = () => {
      if (frame === 0) frame = requestAnimationFrame(read);
    };
    later();
    box.addEventListener("scroll", later, { passive: true });
    return () => {
      box.removeEventListener("scroll", later);
      cancelAnimationFrame(frame);
    };
  }, [count, main, place]);
  return (
    <nav ref={nav} aria-label="Stations of this run" className="sticky top-3 -ml-2 max-h-[calc(100cqh-1.5rem)] w-60 shrink-0 self-start overflow-y-auto py-1 max-[1100px]:hidden" data-testid="outline">
      <ol>
        {chapters.map((c, i) => (
          <li key={c.key} className="relative">
            {i < count - 1 && <span aria-hidden="true" className="absolute top-6 -bottom-1.5 left-[14px] w-0.5 bg-line" />}
            <Button
              type="button"
              variant="ghost"
              aria-current={here === c.key ? "true" : undefined}
              onClick={() => jumpTo(main.current, c.key)}
              className={cn("relative h-auto w-full items-start justify-start gap-2.5 px-2 py-1.5 text-left font-normal text-fg", here === c.key && "bg-raised")}
            >
              <Mark kind={c.mark} className="mt-[3px]" />
              <span className="min-w-0 flex-1">
                <span className={cn("block", here === c.key && "font-semibold text-ink")}>{chapterName(c)}</span>{" "}
                <span className="block text-count text-muted">{c.result}</span>
              </span>{" "}
              <span className="mt-0.5 shrink-0 text-count text-muted tabular-nums">{c.durationMs === undefined ? "" : duration(c.durationMs)}</span>
            </Button>
          </li>
        ))}
      </ol>
    </nav>
  );
}

type Block = { kind: "item"; item: TranscriptItem } | { kind: "tools"; key: string; items: ToolItem[] } | { kind: "gates"; key: string; items: Of<"gate">[] };

// Tool calls in a row, and the gates of a round, read as one list each, so the messages of the agent stay the main line.
function blocksOf(items: readonly TranscriptItem[]): Block[] {
  const blocks: Block[] = [];
  for (const item of items) {
    const last = blocks.at(-1);
    if (item.kind === "tool") {
      if (last?.kind === "tools") last.items.push(item);
      else blocks.push({ kind: "tools", key: `tools-${item.key}`, items: [item] });
    } else if (item.kind === "gate") {
      if (last?.kind === "gates") last.items.push(item);
      else blocks.push({ kind: "gates", key: `gates-${item.key}`, items: [item] });
    } else blocks.push({ kind: "item", item });
  }
  return blocks;
}

export function TranscriptList({ items }: { items: readonly TranscriptItem[] }) {
  const blocks = useMemo(() => blocksOf(items), [items]);
  const last = useContext(LastEvent);
  return (
    // Each block keeps its layout to itself: without it one scroll step in a long run costs the browser about a third more.
    <div className="space-y-3 [&>*]:[contain:layout]">
      {blocks.map((block, i) => (
        <LastEvent.Provider key={block.kind === "item" ? block.item.key : block.key} value={last && i === blocks.length - 1}>
          {block.kind === "tools" ? <ToolGroup groupKey={block.key} items={block.items} /> : block.kind === "gates" ? <GateGroup items={block.items} /> : <TranscriptEntry item={block.item} />}
        </LastEvent.Provider>
      ))}
    </div>
  );
}

// Items are rebuilt on every event, but an unchanged item keeps its key; comparing by content keeps a long
// transcript from re-rendering in full on each new event.
const TranscriptEntry = memo(TranscriptEntryInner, (a, b) => a.item === b.item || sameItem(a.item, b.item));

const sameList = (a: readonly TranscriptItem[], b: readonly TranscriptItem[]) =>
  a.length === b.length &&
  a.every((item, i) => {
    const other = b[i];
    return other !== undefined && (item === other || sameItem(item, other));
  });

function sameItem(a: TranscriptItem, b: TranscriptItem): boolean {
  if (a.kind !== b.kind || a.key !== b.key) return false;
  if (a.kind === "agent" && b.kind === "agent") {
    return a.status === b.status && a.agentType === b.agentType && a.description === b.description && a.lastMessage === b.lastMessage && sameList(a.items, b.items);
  }
  if (a.kind === "assistant" && b.kind === "assistant") return a.text === b.text;
  if (a.kind === "tool" && b.kind === "tool") {
    return a.status === b.status && a.output === b.output && a.name === b.name && a.deniedReason === b.deniedReason && a.input === b.input && a.durationMs === b.durationMs;
  }
  return true;
}

export const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

// A call that failed, was refused or got no result: it is never folded away.
export const isProblem = (t: ToolItem) => t.status === "error" || t.status === "denied" || t.status === "abandoned";

// A long run of calls folds its earlier calls that went well; the latest few and every problem stay.
const FOLD_OVER = 8;
const KEEP_LAST = 3;

const ToolGroup = memo(ToolGroupInner, (a, b) => a.groupKey === b.groupKey && sameList(a.items, b.items));

function ToolGroupInner({ groupKey, items }: { groupKey: string; items: ToolItem[] }) {
  const store = useContext(OpenContext);
  const last = useContext(LastEvent);
  const [all, setAll] = useOpen(groupKey, false);
  // A line the person opened stays, even when newer calls push it out of the last few.
  const opened = useSyncExternalStore(store.subscribe, () => items.filter((t) => store.get(t.key) === true).map((t) => t.key).join(" "));
  const side = useContext(SideContext) ?? NOTHING;
  const chosen = useSyncExternalStore(side.subscribe, () => items.find((t) => t.key === side.get())?.key);
  const shown = all || items.length <= FOLD_OVER ? items : items.filter((t, i) => i >= items.length - KEEP_LAST || isProblem(t) || t.status === "running" || t.key === chosen || opened.split(" ").includes(t.key));
  const hidden = items.length - shown.length;
  const [active, setActive] = useState<string | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const activeKey = shown.some((t) => t.key === active) ? active : (shown.at(-1)?.key ?? null);
  // The lines of one group are one Tab stop; the arrow keys move between them.
  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    const lines = [...(list.current?.querySelectorAll<HTMLButtonElement>(":scope > li > div > button[data-tool-line]") ?? [])];
    const at = lines.findIndex((b) => b === document.activeElement);
    if (at < 0) return;
    const next = e.key === "ArrowDown" ? at + 1 : e.key === "ArrowUp" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? lines.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    lines[Math.min(lines.length - 1, Math.max(0, next))]?.focus();
  };
  return (
    <div className="rounded-md bg-surface p-1" data-testid="tool-group">
      {hidden > 0 && (
        <button
          type="button"
          onClick={() => setAll(true)}
          className="flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left text-body text-muted hover:bg-hover hover:text-fg"
          data-testid="tool-group-more"
        >
          <ChevronRightIcon size={12} className="shrink-0" />
          Show {plural(hidden, "more tool call")}, all done
        </button>
      )}
      <ul ref={list} onKeyDown={onKeyDown} aria-label={`${plural(items.length, "tool call")}, arrow keys move between them`}>
        {shown.map((t) => (
          <li key={t.key}>
            <LastEvent.Provider value={last && t === items.at(-1)}>
              <ToolCard item={t} tabIndex={t.key === activeKey ? 0 : -1} onFocusLine={() => setActive(t.key)} />
            </LastEvent.Provider>
          </li>
        ))}
      </ul>
    </div>
  );
}

function TranscriptEntryInner({ item }: { item: TranscriptItem }) {
  const { runId } = useContext(TranscriptContext);
  switch (item.kind) {
    case "session":
      if (item.stage) return <SessionHeader item={item} />;
      return (
        <SystemLine>
          <span className="font-medium text-fg">Session started</span> <SessionFacts item={item} />
        </SystemLine>
      );
    case "session_end":
      return item.outcome === "error" ? (
        <Callout tone="danger" title={`Session ended with an error${item.reason ? `: ${item.reason}` : ""}`} />
      ) : (
        <SystemLine>
          Session ended ({item.outcome}){item.reason ? `: ${item.reason}` : ""}
        </SystemLine>
      );
    case "user":
      return <UserMessage item={item} />;
    case "assistant":
      return (
        <div className="min-w-0 py-1 text-fg" data-testid="assistant-item">
          <span className="sr-only">Assistant: </span>
          <Markdown by="agent" size="read" text={item.text} />
        </div>
      );
    case "tool":
      return <ToolCard item={item} />;
    case "agent":
      return <AgentBlock item={item} />;
    case "turn":
      return <TurnDivider item={item} />;
    case "state": {
      const meta = STATE_META[item.state];
      const label = item.reason === NO_PLAN_REASON ? NO_PLAN_LABEL : <StateWord state={item.state} />;
      const alarm = item.state === "failed" || item.state === "needs_attention";
      if (alarm) {
        return (
          <Callout tone={item.state === "failed" ? "danger" : "attention"} title={label} testId="state-alert">
            {item.reason}
          </Callout>
        );
      }
      return (
        <SystemLine mark={meta.mark}>
          <span className="font-medium text-fg">{label}</span>
          {/* A reason that starts with the word of the state, as the one of a waiting plan, says it once. */}
          {item.reason ? <span>: {item.reason.startsWith(`${STATE_META[item.state].label}: `) ? item.reason.slice(STATE_META[item.state].label.length + 2) : item.reason}</span> : null}
          {item.by !== undefined && <span>, {item.by}</span>}
        </SystemLine>
      );
    }
    case "workspace":
      return (
        <div className="space-y-1" data-testid="workspace-item">
          <SystemLine>
            <span className="font-medium text-fg">Workspace ready</span> from <span className="font-mono text-fg">{item.baseRef}</span> at{" "}
            <TooltipProvider>
              <Hint text={<span className="font-mono break-all">{item.baseSha}</span>}>
                <span tabIndex={0} className="rounded-sm font-mono text-fg underline decoration-dotted underline-offset-2" aria-label={`commit ${item.baseSha}`}>
                  {shortSha(item.baseSha)}
                </span>
              </Hint>
            </TooltipProvider>{" "}
            <span className="font-mono break-all">{item.path}</span>
          </SystemLine>
          {!item.fetched && (
            <Callout
              tone="attention"
              title={item.baseDate === undefined ? "The remote could not be reached; based on the local copy of the branch." : `Nothing was fetched: the run starts from the worker's copy of the repo, at a commit of ${item.baseDate}.`}
            />
          )}
        </div>
      );
    case "log":
      if (item.origin === "runner") return <RunnerLogLine item={item} />;
      return item.level === "info" ? (
        <SystemLine>
          <span className="font-mono">[info]</span> {item.message}
        </SystemLine>
      ) : (
        <Callout tone={item.level === "error" ? "danger" : "attention"} title={item.message} label={item.level === "error" ? "Error" : "Warning"} />
      );
    case "refusal":
      return (
        <Callout testId="refusal-item" tone="attention" label="Warning" title={`The server refused events from the runner: a runner may not write ${item.type}`}>
          <span className="tabular-nums">
            {item.count === 1 ? "once" : `${item.count.toLocaleString("en")} times`}, first {clockTime(item.firstAt)}
            {item.count > 1 && <>, last {clockTime(item.lastAt)}</>}
          </span>
        </Callout>
      );
    case "delivery_claim":
      return (
        <div data-testid="delivery-claim">
          <SystemLine mark="need">
            The runner reported a delivery of <UntrustedText value={item.branch} max={80} className="font-mono" /> outside the deliver stage. It is not a delivery: the server did
            not count it.
          </SystemLine>
        </div>
      );
    case "merge_claim":
      return (
        <div data-testid="merge-claim">
          <SystemLine mark="need">
            The runner reported a merge result ({item.state === "merged" || item.state === "waiting" || item.state === "refused" ? item.state : "unknown"}). {item.late ? "It is not the answer the server waited for" : "The server did not ask for a merge"}, so it
            did not count it.
          </SystemLine>
        </div>
      );
    case "looked_at":
      return (
        <PersonBubble label="Looked at">
          <p className="font-medium text-fg">A person looked at this automatic delivery: {item.who}. This is not an approval.</p>
          {item.note !== undefined && (
            <p className="mt-1 whitespace-pre-wrap text-fg">
              <IsolatedText value={item.note} />
            </p>
          )}
        </PersonBubble>
      );
    case "revert": {
      const words = (
        <>
          {item.text}
          {item.detail !== undefined && (
            <>
              {" "}
              <IsolatedText value={item.detail} />
            </>
          )}
          {item.url !== undefined && (
            <>
              {" "}
              <a href={item.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 link">
                open
                <ArrowUpRightIcon size={11} />
              </a>
            </>
          )}
        </>
      );
      return item.person ? (
        <PersonBubble label="Revert asked for">
          <p className="font-medium text-fg [overflow-wrap:anywhere]">{words}</p>
        </PersonBubble>
      ) : (
        <SystemLine>{words}</SystemLine>
      );
    }
    case "stop_requested":
      return (
        <PersonBubble label={`Stop requested, ${item.by}`}>
          <p className="font-medium text-fg">A person stopped this run. Nothing is delivered automatically any more.</p>
        </PersonBubble>
      );
    case "stop_taken_back":
      return <SystemLine>Stop taken back by a message</SystemLine>;
    case "merge_requested":
      return <SystemLine>{item.repos !== undefined ? `The server asked the runner to merge the changes of ${item.repos} repos. No person approved them.` : "The server asked the runner to merge the change. No person approved it."}</SystemLine>;
    case "base_merge_requested":
      return (
        <SystemLine>
          The base branch moved. The server asked the runner to merge its new commit <span className="font-mono">{shortSha(item.base)}</span> into the run branch, in the run workspace only.
        </SystemLine>
      );
    case "base_merge_result":
      return (
        <SystemLine>
          {!item.counted
            ? "The runner reported a base merge that the server did not wait for. It does not count."
            : item.ok
              ? `The new base is merged into the run branch${item.commit === undefined ? "" : ` as ${shortSha(item.commit)}`}. Nothing changed on the base branch.`
              : `The new base was not merged into the run branch: ${baseMergeCodeText(item.code)}.`}
        </SystemLine>
      );
    case "merge_result":
      return (
        <SystemLine>
          {item.repo !== undefined && <span className="font-mono">{item.repo}: </span>}
          {item.state === "not_tried"
            ? "Not tried, because another repo stopped the merge first."
            : item.forge === "merged" && item.state === "refused"
              ? "The runner did not merge: the change was merged on the forge already."
              : item.state === "merged"
            ? item.code === undefined || item.other_base !== undefined
              ? "The runner reported that the change is merged."
              : `The runner reported that the change is merged, but not as expected: ${mergeCodeText(item.code)}. It is not known whether it is on the default branch.`
            : item.state === "waiting"
              ? `Not merged yet: ${mergeCodeText(item.code)}.`
              : item.state === "refused"
                ? `The runner did not merge: ${mergeCodeText(item.code)}.`
                : "The runner cannot tell whether the change is merged. Check it on the forge."}
          {item.other_base !== undefined && (item.state === "merged" || item.forge === "merged") && <> It was merged into <IsolatedText value={item.other_base} className="font-mono" />, not the base branch that the run started from.</>}
          {item.late === true && " The answer came after the server had stopped waiting for it: it says only what became of the merge."}
        </SystemLine>
      );
    case "denied":
      return (
        <div data-tool-status="denied">
          <Callout tone="plain" title={`Denied by policy: ${item.name}`}>
            <span className="text-fg">{item.reason}</span>
          </Callout>
        </div>
      );
    case "unknown":
      return <SystemLine>Event of an unknown type “{item.type}” (this UI is older than the server).</SystemLine>;
    case "session_resume":
      return (
        <div className="pt-3 text-body font-semibold text-ink" role="separator" aria-label={`Back to the ${sessionName(item.stage)}`} data-testid="session-resume">
          Back to the {sessionName(item.stage)}
        </div>
      );
    case "ticket":
      return (
        <div data-testid="ticket-item">
          <SystemLine>
            <span className="font-medium text-fg">Ticket fetched</span>{" "}
            <span className="font-mono text-fg">
              {item.ticketKey}-{item.number}
            </span>{" "}
            <span className="text-fg">{item.title}</span> <span className="font-mono">{item.repo}</span>
            {webUrl(item.url) && (
              <>
                {" "}
                <a href={webUrl(item.url)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 link">
                  open
                  <ArrowUpRightIcon size={11} />
                </a>
              </>
            )}
          </SystemLine>
        </div>
      );
    case "setup":
      return (
        <OutputLine
          itemKey={item.key}
          ok={item.ok}
          title={
            <>
              Setup <span className="font-mono text-fg">{item.cmd}</span>
            </>
          }
          facts={[item.ok ? "done" : `failed${item.exitCode !== null ? `, exit code ${item.exitCode}` : ""}`, duration(item.durationMs)]}
          output={item.outputTail}
        />
      );
    case "stage":
      return <StageLine item={item} />;
    case "gate":
      return <GateLine item={item} />;
    case "no_gates":
      return (
        <Callout tone="attention" title="No gates are configured for this repo." testId="no-gates-item">
          Nothing mechanical checks this run.
        </Callout>
      );
    case "verdict":
      return <VerdictItem item={item} />;
    case "diff": {
      const added = item.files.reduce((n, f) => n + f.added, 0);
      const removed = item.files.reduce((n, f) => n + f.removed, 0);
      return (
        <div data-testid="diff-item">
          <SystemLine>
            Change captured for round {item.round}
            {item.repo !== undefined && (
              <>
                {" "}
                in <span className="font-mono text-fg">{item.repo}</span>
              </>
            )}
            : {plural(item.files.length, "file")},{" "}
            <span className="tabular-nums">
              +{added} −{removed}
            </span>
            {item.truncated && <span className="font-medium text-fg"> (patch cut at the size limit)</span>}
          </SystemLine>
        </div>
      );
    }
    case "report":
      return item.report ? (
        <Panel title={item.revision > 1 ? `Report of the agent, version ${item.revision}` : "Report of the agent"} testId="report-item" className="my-5">
          <div className={BESIDE}>
            <Markdown by="agent" whole size="read" text={item.report.summary} />
            {item.report.open_decisions.length > 0 && (
              <div>
                <h4 className="text-body font-semibold">Open decisions in this report ({item.report.open_decisions.length})</h4>
                <ul className="mt-1.5 max-w-prose list-disc space-y-1.5 pl-5 text-body text-fg marker:text-muted">
                  {item.report.open_decisions.map((d, i) => (
                    <li key={i}>
                      <Markdown by="agent" whole text={d} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
          <RawJson itemKey={item.key} text={item.raw} />
        </Panel>
      ) : (
        <Callout tone="attention" title={`No valid report from the agent: ${item.problem ?? "no json block"}`} />
      );
    case "review": {
      if (!item.review) return <Callout tone="attention" title={`No valid review report: ${item.problem ?? "no json block"}`} />;
      const findings = item.review.findings;
      const counted = (["blocker", "major", "minor", "note"] as const)
        .map((sev) => [findings.filter((f) => f.severity === sev).length, sev] as const)
        .filter(([n]) => n > 0)
        .map(([n, sev]) => `${n} ${sev}`)
        .join(", ");
      return (
        <Panel
          title={
            <>
              {item.blockers.length > 0 && <EventMark kind="failed" className="mt-1" />}
              Review: {counted === "" ? "nothing found" : counted}
            </>
          }
          testId="review-item"
          className="my-5"
        >
          <div className="space-y-4">
            {item.review.summary && <Markdown by="reviewer" whole size="read" text={item.review.summary} />}
            {item.blockers.length > 0 && (
              <ul className="space-y-3">
                {item.blockers.map((f, i) => (
                  <li key={i} className="max-w-prose space-y-1 text-body text-fg">
                    <p className="font-semibold text-ink">
                      Blocker: <MarkdownLine text={f.title} />
                      {f.file && (
                        <span className="ml-2 font-mono font-normal [overflow-wrap:anywhere] text-muted">
                          <bdi>
                            {visible(f.file)}
                            {f.line !== undefined && `:${f.line}`}
                          </bdi>
                        </span>
                      )}
                    </p>
                    {f.detail !== "" && <Markdown by="reviewer" whole text={f.detail} />}
                  </li>
                ))}
              </ul>
            )}
          </div>
          {item.unused !== undefined ? <p className="mt-3 text-body text-muted">The run did not use this review (review {item.unused}), so no session was told of it.</p> : item.blockers.length > 0 && <SentBack />}
          <RawJson itemKey={item.key} text={item.raw} />
        </Panel>
      );
    }
    case "evaluation":
      return (
        <PersonBubble label={`Evaluation, ${item.by}`} testId="evaluation-item">
          <p className="font-medium text-fg">
            {EVALUATION_WORD[item.decision] ?? "Requested changes"}
            {item.branch !== undefined && <span className="ml-0.5 font-mono">{" "}{item.branch}</span>}
            {item.override && <span className="ml-0.5">{" "}{item.overSize === true ? "although it is over the size limit" : "although Check did not pass"}</span>}
            {item.disputes !== undefined && <span className="ml-0.5"> with the earlier review blockers confirmed ({item.disputes.length === 1 ? "entry" : "entries"} {item.disputes.join(", ")})</span>}
          </p>
          {item.text && <Markdown by="person" className="mt-1.5" text={item.text} />}
        </PersonBubble>
      );
    case "decision_answer":
      return (
        <PersonBubble label={`Open decision, ${item.by}`} testId="decision-answer-item">
          <p className="font-medium text-fg">{item.answer === "accept" ? "Accepted" : "Asked for a change"}</p>
          <div className="mt-1 text-muted">
            <Markdown by="agent" whole text={item.decision} />
          </div>
          {item.text && <Markdown by="person" className="mt-1.5" text={item.text} />}
        </PersonBubble>
      );
    case "delivery_decided":
      return (
        <div data-testid="delivery-decided">
          <SystemLine>{decisionRecordedText(item.wouldQualify, item.shadow)}</SystemLine>
        </div>
      );
    case "plan":
      return (
        <SystemLine>
          <IsolatedText value={item.text} />
          {item.toRead && runId !== null && (
            <a href={runTabHref(runId, "prepare")} className="ml-2 link">
              Read the plan
            </a>
          )}
          <RawJson itemKey={item.key} text={item.raw} />
        </SystemLine>
      );
    case "plan_decision":
      return (
        <PersonBubble label={`Plan ${item.number}, ${item.by}`} testId="plan-decision-item">
          <p className="font-medium text-fg">{PLAN_WORD[item.decision]}</p>
          {item.text && <Markdown by="person" className="mt-1.5" text={item.text} />}
          {item.answers.map((a, i) => (
            <p key={i} className="mt-1 whitespace-pre-wrap text-fg">
              <span className="text-muted">{visible(a.question)}</span> {a.own ? "Own answer: " : "Took the suggestion: "}
              {visible(a.answer)}
            </p>
          ))}
        </PersonBubble>
      );
    case "branch_push_requested":
      return (
        <PersonBubble label={`Push of the run branch asked for, ${item.by}`} testId="branch-push-item">
          <p className="text-fg">To try the change before the approval.</p>
        </PersonBubble>
      );
    case "branch_pushed":
      return (
        <SystemLine>
          {item.ok ? "The run branch is on the remote. No change request was opened." : (
            <>
              The push of the run branch did not work: <IsolatedText value={item.error ?? "no reason given"} />
            </>
          )}
        </SystemLine>
      );
    case "memory_served": {
      const notes = item.count === 1 ? "1 memory note" : `${item.count === 0 ? "no" : item.count} memory notes`;
      return (
        <SystemLine>
          {item.asked === undefined ? (
            <>
              {notes} put into the prompt of {stageWord(item.stage)}. The evidence lists them.
            </>
          ) : (
            <>
              The {sessionName(item.stage)} {item.asked.query === undefined ? "asked for one memory note" : `searched the memory for "${item.asked.query}"`} and got {notes}.
            </>
          )}
        </SystemLine>
      );
    }
    case "constraints_fixed": {
      const checked = `${item.count === 0 ? "No constraint" : item.count === 1 ? "1 constraint" : `${item.count} constraints`} of the memory will be checked on the changed files in each gate round of this run.`;
      return (
        <SystemLine>
          {item.unread
            ? "The constraints of the memory could not be read. No constraint is checked in this run, and a person has to approve it."
            : item.unlisted
              ? `${checked} The constraints of single repos are not among them: the runner did not say which repos its workspace has. A person has to approve the run.`
              : checked}
        </SystemLine>
      );
    }
    case "cost_limit":
      return (
        <PersonBubble label={`Cost limit changed, ${item.by}`} testId="cost-limit-item">
          <p className="font-medium text-fg">
            {item.from === undefined ? "no limit" : `$${item.from.toFixed(2)}`} to ${item.to.toFixed(2)}
            <span className="font-normal text-muted">, spent ${item.spent.toFixed(2)} (estimate)</span>
          </p>
        </PersonBubble>
      );
    case "delivery":
      return item.ok ? (
        <div data-testid="delivery-item">
          <Callout tone={item.late ? "attention" : "ok"} title={item.late ? "Delivered, but the answer came late" : "Delivered"}>
            <span className="font-mono text-muted">{item.branch}</span>
            {item.commitSha && <span className="ml-1 font-mono text-muted">{" "}{shortSha(item.commitSha)}</span>}
            {item.prUrl && (
              <a href={item.prUrl} target="_blank" rel="noreferrer" className="ml-2 inline-flex items-center gap-0.5 break-all link">
                {" "}
                {item.prUrl}
                <ArrowUpRightIcon size={11} />
              </a>
            )}
            {item.refusedUrl !== undefined && <RefusedLink url={item.refusedUrl} />}
            {item.late && <LateDelivery />}
          </Callout>
        </div>
      ) : (
        <div data-testid="delivery-item">
          <Callout tone={item.stopped ? "attention" : "danger"} title={item.stopped ? "Delivery stopped" : `Delivery failed${item.failedStep ? ` at the ${failedStepName(item.failedStep, item.forge)} step` : ""}`}>
            {item.error}
            {item.late && <LateDelivery />}
          </Callout>
        </div>
      );
    case "ticket_comment":
      return item.ok ? (
        <div data-testid="ticket-comment-item">
          <SystemLine>
            <span className="font-medium text-fg">Comment on {item.ticket}</span> with the {changeRequestWords(item.forge).long} link
            {webUrl(item.url) && (
              <>
                {" "}
                <a href={webUrl(item.url)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 link">
                  open
                  <ArrowUpRightIcon size={11} />
                </a>
              </>
            )}
          </SystemLine>
        </div>
      ) : (
        <div data-testid="ticket-comment-item">
          <Callout tone="attention" title={`No comment on ${item.ticket}`}>
            {item.error ?? "no error given"}. The delivery is not changed.
          </Callout>
        </div>
      );
  }
}

// What was said on the left, what it asks for on the right, where the column has the width for both.
const BESIDE = "grid grid-cols-[minmax(0,1fr)] gap-x-10 gap-y-4 @min-[52rem]:has-[>:nth-child(2)]:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]";

const SentBack = () => (useContext(GoesBack) ? <p className="mt-3 text-body text-muted">The blockers go back to the agent that built the change.</p> : null);

// Longer than any run of backticks that the text itself has.
const FENCE = "`".repeat(20);

// The report as the agent sent it, one step away from what BRT read in it.
function RawJson({ itemKey, text }: { itemKey: string; text: string | undefined }) {
  const [open, setOpen] = useOpen(`raw-${itemKey}`, false);
  if (text === undefined) return null;
  return (
    <div className="mt-3">
      <Button type="button" variant="link" size="xs" className="px-0 text-body font-normal text-muted" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Hide the raw JSON" : "Show the raw JSON"}
      </Button>
      {open && (
        <WrittenText value={false}>
          <Markdown by="brt" className="mt-2 max-w-none" text={`${FENCE}json\n${text}\n${FENCE}`} />
        </WrittenText>
      )}
    </div>
  );
}

const PLAN_WORD: Record<PlanDecision, string> = { approve: "Approved", change: "Asked for a new plan", without: "Went on without a plan" };

const EVALUATION_WORD: Record<string, string> = {
  approve: "Approved",
  discard: "Discarded",
  use_local_copy: "Continued from the local copy",
  use_remote_branch: "Continued the branch on the remote",
  use_other_branch: "Chose another branch name",
};

const failedStepName = (step: string, forge: string | undefined) => (step === "pr" ? changeRequestWords(forge).short : step.replace("_", " "));

const stageWord = (stage: string): string => (Object.hasOwn(STAGE_LABEL, stage) ? STAGE_LABEL[stage as Stage] : stage);

const sessionName = (stage: string | undefined) => (stage ? `${stageWord(stage)} session` : "session");

// The quiet level: setup and bookkeeping of the run, readable but never louder than the agent.
const clockTime = (iso: string): string => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

const LateDelivery = () => <p className="mt-1 text-body text-muted">The result came after the server had stopped waiting for it: it says only what is on the forge.</p>;

// The server's words for a change request link of the runner that is not one of the run's project; its text never as a link.
export function RefusedLink({ url }: { url: string }) {
  return (
    <p className="mt-1 text-body text-muted" data-testid="refused-link">
      The runner reported a link outside this repo's project; not shown as a link: <UntrustedText value={url} className="font-mono text-fg" />
    </p>
  );
}

// The warn and error lines of the runner's code are up to 168 characters with a 30-character value in each placeholder;
// longer ones stay one step away.
const RUNNER_LOG_MAX = 240;

const RUNNER_LEVEL = { info: "Runner", warn: "Runner warning", error: "Runner error" } as const;

const RUNNER_MARK = { info: null, warn: "need", error: "failed" } as const;

// A line the runner wrote: never with the bold title of the server's own warnings, so a copy of one does not look like it.
function RunnerLogLine({ item }: { item: Of<"log"> }) {
  return (
    <div data-testid="runner-log" data-level={item.level}>
      <SystemLine mark={RUNNER_MARK[item.level]}>
        <span className="text-muted">{RUNNER_LEVEL[item.level]}:</span> <UntrustedText value={item.message} max={RUNNER_LOG_MAX} className="font-mono text-fg" />
      </SystemLine>
    </div>
  );
}

function SystemLine({ mark = null, children }: { mark?: MarkKind | null; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 text-body text-muted">
      <EventMark kind={mark} className="mt-[3px]" />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

const CALLOUT_MARK = { danger: "failed", attention: "need", ok: "past", plain: null } as const;

// What stopped or endangers the run, and the result of its checks: the mark of its meaning and a bold line, never folded.
function Callout({ tone, title, label, testId, children }: { tone: keyof typeof CALLOUT_MARK; title: ReactNode; label?: string; testId?: string; children?: ReactNode }) {
  const mark = CALLOUT_MARK[tone];
  return (
    <div className="flex items-start gap-2 py-1 text-body" data-testid={testId} data-tone={tone}>
      <EventMark kind={mark} className="mt-[3px]" />
      <div className="min-w-0">
        <p className="font-semibold break-words text-ink">
          {label && <span className="mr-0.5">{label}:{" "}</span>}
          {title}
        </p>
        {children !== undefined && children !== null && children !== "" && <div className="mt-0.5 break-words text-fg">{children}</div>}
      </div>
    </div>
  );
}

function SessionFacts({ item }: { item: Of<"session"> }) {
  return (
    <span className="inline-flex flex-wrap gap-x-3">
      <span className="font-mono">{item.model}</span>
      <span className="font-mono break-all">{item.cwd}</span>
      <span>permissions: {item.permissionMode}</span>
      {(item.version !== undefined || item.program !== "Claude Code") && <span>{[item.program, item.version].filter(Boolean).join(" ")}</span>}
    </span>
  );
}

function SessionHeader({ item }: { item: Of<"session"> }) {
  return (
    <div data-testid="session-header" data-stage={item.stage}>
      <p className="text-body text-muted">
        <span className="font-medium text-fg">
          {sessionName(item.stage)}
          {item.readOnly && ", read-only"}
        </span>{" "}
        <SessionFacts item={item} />
      </p>
    </div>
  );
}

function StageLine({ item }: { item: Of<"stage"> }) {
  const name = `${stageWord(item.stage)}${item.round !== undefined ? ` round ${item.round}` : ""}`;
  if (item.outcome === "started") {
    return (
      <div className="flex flex-wrap items-baseline gap-x-2 border-t border-line pt-4 not-first:mt-6 first:border-t-0 first:pt-0" data-testid="stage-item">
        <span className="text-title font-bold text-ink">{name}</span>
        {item.messageBy !== undefined && <span className="min-w-0 text-body text-muted [overflow-wrap:anywhere]">message {item.messageBy}</span>}
      </div>
    );
  }
  // The decision of the person stands above it, in its own words.
  if (item.stage === "evaluate") return null;
  // The verdict of the round above already says it loud; the stage line only closes the round.
  if (item.outcome === "failed" && item.stage === "gates") {
    return (
      <div data-testid="stage-item">
        <SystemLine mark={item.overSize === true ? "need" : "failed"}>
          {item.overSize === true && item.reason ? (
            // The verdict above says it in short.
            <span className="text-fg">{sentence(item.reason)}</span>
          ) : (
            <>
              <span className="font-medium text-fg">
                {name} {item.overSize === true ? "over the size limit" : "failed"}
              </span>
              {item.reason && <span>: {item.reason}</span>}
            </>
          )}
        </SystemLine>
      </div>
    );
  }
  if (item.outcome === "failed") {
    return (
      <div data-testid="stage-item">
        <Callout tone="danger" title={`${name} failed`}>
          {item.reason}
        </Callout>
      </div>
    );
  }
  if (item.unchecked && item.outcome === "passed") {
    return (
      <div data-testid="stage-item">
        <SystemLine mark="need">
          <span className="font-medium text-fg">{name} not checked</span>: no gate is configured for this repo
        </SystemLine>
      </div>
    );
  }
  if (item.scope === "none" && item.outcome === "passed") {
    return (
      <div data-testid="stage-item">
        <SystemLine mark="need">
          <span className="font-medium text-fg">{name} not checked</span>: no required gate could check the change
        </SystemLine>
      </div>
    );
  }
  return (
    <div data-testid="stage-item">
      <SystemLine>
        <span className={item.outcome === "passed" ? "text-fg" : undefined}>
          {name} {item.scope === "part" ? "passed in part" : item.scope === "unknown" ? "did not fail" : item.outcome}
        </span>
        {item.reason && <span>: {item.reason}</span>}
      </SystemLine>
    </div>
  );
}

function GateGroup({ items }: { items: Of<"gate">[] }) {
  const last = useContext(LastEvent);
  return (
    <ul className="divide-y divide-line border-y border-line" data-testid="gate-group">
      {items.map((g) => (
        <li key={g.key}>
          <LastEvent.Provider value={last && g === items.at(-1)}>
            <GateLine item={g} bare />
          </LastEvent.Provider>
        </li>
      ))}
    </ul>
  );
}

function GateLine({ item, bare = false }: { item: Of<"gate">; bare?: boolean }) {
  const r = item.result;
  return (
    <OutputLine
      itemKey={item.key}
      bare={bare}
      ok={r.status === "passed"}
      title={
        <>
          Gate {r.repo !== undefined && <span className="font-mono text-fg">{r.repo}: </span>}
          <span className="font-mono text-fg">{r.gate_id}</span>
          <span>, {r.round === 0 ? "base commit" : `round ${r.round}`}</span>
        </>
      }
      facts={[
        r.status,
        r.failing_tests?.length ? plural(r.failing_tests.length, "failing test") : null,
        r.exit_code !== null ? `exit code ${r.exit_code}` : null,
        r.sandbox_hints?.length ? "the sandbox denied a path or host it names" : null,
        duration(r.duration_ms),
      ]}
      output={[r.error, r.output_tail].filter(Boolean).join("\n")}
    />
  );
}

function VerdictItem({ item }: { item: Of<"verdict"> }) {
  const [all, setAll] = useState(false);
  const large = onlyTooLarge(item);
  const failed = item.verdicts.filter((v) => v.verdict === "failed" && v.required);
  const newFailures = failed.filter((v) => !item.uncompared.includes(gateKey(v))).flatMap((v) => v.new_failures);
  const uncompared = failed.filter((v) => item.uncompared.includes(gateKey(v)));
  const shown = all ? newFailures : newFailures.slice(0, 5);
  const constraints = item.verdicts.filter((v) => v.verdict === "failed" && isConstraintRow(v));
  const unnamed = failed.filter((v) => v.new_failures.length === 0 && !item.uncompared.includes(gateKey(v)) && !isConstraintRow(v) && !isSizeCheck(v));
  const broken = item.verdicts.filter((v) => v.verdict === "baseline_broken");
  if (item.unchecked && item.passed && constraints.length === 0) {
    return (
      <div data-testid="verdict-item">
        <Callout tone="attention" title={`Check round ${item.round}: not checked`}>
          No gate is configured for this repo, so nothing ran in this round.
        </Callout>
      </div>
    );
  }
  return (
    <div data-testid="verdict-item" className={item.passed ? undefined : "my-5 rounded-lg border border-line bg-surface px-5 py-3 max-sm:px-4"}>
      <Callout
        tone={!item.passed ? (large ? "attention" : "danger") : item.scope === "none" ? "attention" : "ok"}
        title={
          <>
            Check round {item.round}: {!item.passed ? (large ? `over the size limit${item.scope === "none" ? ", and no required gate could check the change" : ""}` : "failed") : item.scope === "none" ? "not checked, no required gate could check the change" : item.scope === "part" ? "passed in part" : item.scope === "unknown" ? "did not fail" : "passed"}
            {!item.passed && !large && failed.length > 0 && <span className="font-normal text-fg">: {failed.map((v) => gateKey(v)).join(", ")}</span>}
          </>
        }
      >
        {newFailures.length > 0 && (
          <p className="font-mono text-body break-all">
            New failing: {shown.join(", ")}
            {newFailures.length > shown.length && (
              <Button type="button" variant="link" size="xs" className="ml-1 h-auto p-0 font-sans text-body" onClick={() => setAll(true)}>
                and {newFailures.length - shown.length} more
              </Button>
            )}
          </p>
        )}
        {uncompared.length > 0 && (
          <p>
            Could not run on the base commit, so there is nothing to compare with:{" "}
            <span className="font-mono break-all">{uncompared.map((v) => [gateKey(v), ...v.new_failures].join(" ")).join(", ")}</span>
          </p>
        )}
        {unnamed.length > 0 && (
          <p>
            Failed with no named test: <span className="font-mono">{unnamed.map((v) => gateKey(v)).join(", ")}</span>. Read the output of the gate.
          </p>
        )}
        {constraints.map((v) => (
          <div key={gateKey(v)} className="mt-1 space-y-0.5 text-body" data-testid="verdict-constraint">
            <p>
              {v.constraint === undefined ? "The constraints of the memory could not be read." : `A constraint of the memory is broken${v.repo === undefined ? "" : ` in repo ${v.repo}`}${v.required ? "" : ", as a warning"}.`} <ConstraintLink verdict={v} />
            </p>
            <ConstraintPaths verdict={v} />
          </div>
        ))}
        {item.gaps.length > 0 && !(item.unchecked && item.passed) && <p className="[overflow-wrap:anywhere]">{visible(item.gaps.join("; "))}.</p>}
        {broken.length > 0 && <p>Broken on the base commit too, does not block: {broken.map((v) => gateKey(v)).join(", ")}</p>}
      </Callout>
    </div>
  );
}

function OutputLine({ itemKey, ok, title, facts, output, bare = false }: { itemKey: string; ok: boolean; title: ReactNode; facts: (string | null)[]; output: string; bare?: boolean }) {
  const [open, setOpen] = useState(false);
  const line = useLine(itemKey, open, setOpen);
  const has = output.trim() !== "";
  const head = (
    <>
      <ChevronRightIcon size={12} className={cn("shrink-0 transition-transform", has ? "text-muted" : "invisible", open && "rotate-90")} />
      <span className="min-w-0 break-words max-sm:max-w-[calc(100%-1.25rem)] max-sm:grow sm:flex-1">{title}</span>
      <span className={cn("flex min-w-0 items-center gap-1.5 text-body max-sm:ml-5 sm:shrink-0 sm:text-right", ok ? "text-muted" : "text-fg")}>
        {!ok && <EventMark kind="failed" />}
        {facts.filter(Boolean).join(", ")}
      </span>
    </>
  );
  return (
    <div
      className={cn("text-body", !bare && "border-y border-line")}
      data-testid="output-line"
    >
      {has ? (
        <button type="button" onClick={line.press} {...line.props} className={cn("flex w-full items-center gap-x-2 px-1 py-1.5 text-left text-muted hover:bg-hover max-sm:flex-wrap", line.beside && "bg-raised")}>
          {head}
        </button>
      ) : (
        <div className="flex w-full items-center gap-x-2 px-1 py-1.5 text-muted max-sm:flex-wrap">{head}</div>
      )}
      {open && <OutputText text={output} className="mb-2 rounded-md bg-raised" />}
    </div>
  );
}

// What a person did, or what the session was told: the only blocks on a ground of their own.
function PersonBubble({ label, testId, children }: { label: string; testId?: string; children: ReactNode }) {
  return (
    <div className="rounded-lg bg-raised px-4 py-3 text-body" data-testid={testId}>
      <div className="mb-1 font-semibold text-ink">{label}</div>
      {children}
    </div>
  );
}

export const SENT: Partial<Record<Stage, string>> = { prepare: "BRT asked for a plan", implement: "BRT sent the task", fix: "BRT sent what to fix", review: "BRT asked for a review" };

function UserMessage({ item }: { item: Of<"user"> }) {
  if (item.source === "orchestrator") return <BrtMessage item={item} />;
  return (
    <PersonBubble label="A person">
      <Markdown by="person" size="read" text={item.text} />
    </PersonBubble>
  );
}

// A prompt of BRT is long and always the same kind of text: one line says that it was sent, and the text is one step away.
function BrtMessage({ item }: { item: Of<"user"> }) {
  const [open, setOpen] = useOpen(item.key, false);
  const line = useLine(item.key, open, setOpen);
  const lines = useMemo(() => item.text.split("\n").length, [item.text]);
  return (
    <div data-testid="brt-message">
      <Button
        type="button"
        variant="ghost"
        {...line.props}
        onClick={line.press}
        className={cn("-ml-2 h-auto max-w-full justify-start gap-2 px-2 py-1 text-left font-normal text-muted", line.beside && "bg-raised")}
      >
        <ChevronRightIcon className={cn("size-3 transition-transform", open && "rotate-90")} />
        <span className="font-medium text-fg">{(item.stage && SENT[item.stage]) ?? "BRT sent a message"}</span>
        <span className="text-count tabular-nums">{plural(lines, "line")}</span>
      </Button>
      {open && (
        <div className="mt-1 rounded-md bg-surface px-4 py-3">
          <Markdown by="brt" text={item.text} />
        </div>
      )}
    </div>
  );
}

const TOOL_STATUS = {
  running: { label: "running", mark: "works" },
  ok: { label: "done", mark: null },
  error: { label: "error", mark: "failed" },
  denied: { label: "denied by policy", mark: null },
  abandoned: { label: "no result", mark: null },
} as const;

// One line per call: tool, target, result in a few words and the time; the input and the output open on demand.
export function ToolCard({ item, tabIndex, onFocusLine }: { item: ToolItem; tabIndex?: number; onFocusLine?: () => void }) {
  const [open, setOpen] = useOpen(item.key, false);
  const line = useLine(item.key, open, setOpen);
  const status = TOOL_STATUS[item.status];
  const isError = item.status === "error";
  const isDenied = item.status === "denied";
  const diffs = useMemo(() => editDiffs(item.name, item.input), [item.name, item.input]);
  const added = diffs?.reduce((n, d) => n + d.added, 0) ?? 0;
  const removed = diffs?.reduce((n, d) => n + d.removed, 0) ?? 0;
  const errorLine = isError && !open ? firstLine(item.output) : "";
  return (
    <div data-tool-status={item.status} data-testid="tool-item">
      <button
        type="button"
        onClick={line.press}
        {...line.props}
        tabIndex={tabIndex}
        onFocus={onFocusLine}
        data-tool-line
        className={cn("flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left text-body hover:bg-hover", line.beside && "bg-raised")}
      >
        <ChevronRightIcon size={12} className={cn("shrink-0 text-muted transition-transform", open && "rotate-90")} />
        <span className="shrink-0 font-medium text-fg">{item.name}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-body text-muted">{item.summary}</span>
        {diffs && (
          <span className="shrink-0 text-count text-muted tabular-nums" aria-label={`${added} lines added, ${removed} removed`}>
            +{added} −{removed}
          </span>
        )}
        {item.durationMs !== undefined && <span className="shrink-0 text-count text-muted tabular-nums">{duration(item.durationMs)}</span>}
        <span className={cn("flex shrink-0 items-center gap-1.5 text-body font-medium text-fg", item.status === "ok" && "sr-only")}>
          <EventMark kind={status.mark} />
          {status.label}
        </span>
      </button>
      {isDenied && item.deniedReason && (
        <p className="flex items-start gap-1.5 px-2 pb-1.5 pl-7 text-body text-fg">
          <span className="shrink-0 font-medium">Reason:</span>
          <span className="min-w-0 break-words">{item.deniedReason}</span>
        </p>
      )}
      {errorLine !== "" && <p className="truncate px-2 pb-1.5 pl-7 font-mono text-body text-fg">{errorLine}</p>}
      {open && (
        <div className="mt-1 mb-2 ml-7 overflow-hidden rounded-md bg-raised">
          <ToolBody item={item} />
        </div>
      )}
    </div>
  );
}

const AGENT_STATUS = {
  running: { label: "running", mark: "works" },
  completed: { label: "completed", mark: null },
  failed: { label: "failed", mark: "failed" },
  stopped: { label: "stopped", mark: null },
} as const;

function AgentBlock({ item }: { item: Of<"agent"> }) {
  const { runId, collapseAgents } = useContext(TranscriptContext);
  const problemItems = useMemo(() => problemsIn(item.items), [item.items]);
  const problems = problemItems.length;
  // A subagent that completed is detail; one that works or failed is open. A closed one still shows its problems.
  const [open, setOpen] = useOpen(item.key, !collapseAgents && item.status !== "completed");
  const status = AGENT_STATUS[item.status];
  return (
    <div className="border-y border-line" data-agent-id={item.agentId}>
      <div className="flex flex-wrap items-center hover:bg-hover" data-testid="agent-header">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 basis-64 flex-wrap items-center gap-x-2 gap-y-0.5 px-1 py-2 text-left text-body"
        >
          <span className="flex min-w-0 flex-1 basis-40 items-center gap-2">
            <ChevronRightIcon size={12} className={cn("shrink-0 text-muted transition-transform", open && "rotate-90")} />
            <span className="shrink-0 font-semibold text-ink">{item.agentType}</span>
            <span className={cn("min-w-0 flex-1 text-muted", open ? "break-words" : "truncate")}>{item.description ?? "Subagent"}</span>
          </span>
          <span className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            {problems > 0 && (
              <span className="shrink-0 font-semibold text-ink">{plural(problems, "problem")}</span>
            )}
            <span className="shrink-0 text-body text-muted">{plural(countItems(item.items), "event")}</span>
            <span className="flex shrink-0 items-center gap-1.5 text-body text-fg">
              <EventMark kind={status.mark} />
              {status.label}
            </span>
          </span>
        </button>
        {runId && (
          <a href={runHref(runId, { tab: "graph", node: item.agentId })} className="mr-1 ml-auto shrink-0 text-body link">
            Show in graph
          </a>
        )}
      </div>
      {open && (
        <div className="mb-3 ml-2.5 space-y-2 border-l border-line pt-1 pl-4">
          {item.items.length === 0 ? <p className="text-body text-muted">No activity yet.</p> : <TranscriptList items={item.items} />}
        </div>
      )}
      {!open && problems > 0 && (
        <div className="mb-3 ml-2.5 border-l border-line pt-1 pl-4" data-testid="agent-problems">
          <p className="mb-1.5 text-body text-muted">Problems in this subagent, open it for the rest:</p>
          <LastEvent.Provider value={false}>
            <TranscriptList items={problemItems} />
          </LastEvent.Provider>
        </div>
      )}
    </div>
  );
}

// Failed, refused or unanswered calls and denials, in the subagent and the subagents it started.
const problemsIn = (items: readonly TranscriptItem[]): TranscriptItem[] =>
  items.flatMap((i) => ((i.kind === "tool" && isProblem(i)) || i.kind === "denied" ? [i] : i.kind === "agent" ? problemsIn(i.items) : []));

export const countItems = (items: readonly TranscriptItem[]): number => items.reduce((n, i) => n + 1 + (i.kind === "agent" ? countItems(i.items) : 0), 0);

const OUTCOME_LABEL: Record<string, string> = {
  success: "Turn finished",
  error: "Turn ended with an error",
  interrupted: "Turn interrupted",
  max_turns: "Turn limit reached",
  budget_exceeded: "Budget exceeded",
};

function TurnDivider({ item }: { item: Of<"turn"> }) {
  const ok = item.outcome === "success";
  const price = cost(item.costUsd);
  const facts = [item.numTurns !== undefined ? `${item.numTurns} turns` : null, item.durationMs !== undefined ? duration(item.durationMs) : null, price ? `~${price} estimate` : null].filter(Boolean);
  if (!ok) {
    return (
      <div role="separator" aria-label={OUTCOME_LABEL[item.outcome] ?? item.outcome} data-testid="turn-alert">
        <Callout tone={item.outcome === "error" ? "danger" : "attention"} title={OUTCOME_LABEL[item.outcome] ?? item.outcome}>
          {[facts.join(", "), item.summary].filter(Boolean).join(". ")}
        </Callout>
      </div>
    );
  }
  return (
    <div className="text-body text-muted" role="separator" aria-label={OUTCOME_LABEL[item.outcome] ?? item.outcome}>
      {OUTCOME_LABEL[item.outcome]}
      {facts.length > 0 && `: ${facts.join(", ")}`}
    </div>
  );
}

/**
 * The button over a transcript that the person scrolled up in. It counts the items that arrived since they left
 * the end, and takes them back there. `count` is countItems() of the whole transcript.
 */
export function NewActivityButton({ count, following, onFollow }: { count: number; following: boolean; onFollow: () => void }) {
  const [mark, setMark] = useState<number | null>(null);
  if (!following && mark === null) setMark(count);
  if (following && mark !== null) setMark(null);
  const fresh = following ? 0 : Math.max(0, count - (mark ?? count));
  return (
    <>
      {/* Changes once when new items first arrive, so a screen reader is not told of every event. */}
      <span className="sr-only" role="status" aria-live="polite">
        {fresh > 0 ? "New activity below." : ""}
      </span>
      {!following && (
        <Button type="button" variant="outline" size="sm" onClick={onFollow} className="absolute bottom-4 left-1/2 -translate-x-1/2 bg-pop shadow-pop" data-testid="new-activity">
          <ArrowDown aria-hidden="true" />
          {fresh > 0 ? `New activity (${fresh})` : "Jump to latest"}
        </Button>
      )}
    </>
  );
}
