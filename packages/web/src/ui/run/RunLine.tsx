import { ACTIVITY_RUN_STATES, runPreset, type Run } from "@brt/protocol";
import { Tabs } from "radix-ui";
import { useMemo, type CSSProperties, type ReactNode } from "react";
import { waitsSince } from "../../board/model.ts";
import { Mark, MARK_STYLE, MarkGlyph } from "../../components/app/mark.tsx";
import type { FeedEvent } from "../../feed/feed-event.ts";
import { useNow } from "../../feed/react.tsx";
import { duration, sentence } from "../../format.ts";
import { seenStations, stationFacts, type StationFact } from "../../line/facts.ts";
import { bandFilled, hasLoop, stationName, stationNow, stationsOf, stationWord, type Station, type StationId } from "../../line/model.ts";
import { cn } from "../../lib/utils.ts";
import { buildStageTimeline } from "../../pipeline/build.ts";
import type { RunTab } from "../../route.ts";
import { Hint } from "../shared/Hint.tsx";
import { ActivityLine, useStageLight } from "./RunActivity.tsx";
import { STATE_META } from "../shared/state.tsx";

// Each station leads to the view of what happened there.
export const STATION_TAB: Record<StationId, RunTab> = { prepare: "prepare", build: "transcript", check: "gates", review: "review", you: "evaluate" };
const VIEW: Record<StationId, string> = { prepare: "ticket and setup", build: "transcript", check: "gates", review: "review", you: "evaluation" };
export const viewOf = (run: Pick<Run, "kind">, id: StationId) => (run.kind === "prompt" && id === "you" ? "answer" : run.kind === "prompt" && id === "prepare" ? "prompt and setup" : VIEW[id]);

function youNote(run: Run, now: number): string | null {
  switch (run.state) {
    case "to_evaluate":
    case "needs_attention":
      return `Waits ${short(now - Date.parse(waitsSince(run)))}`;
    case "delivering":
    case "merging":
      return STATE_META[run.state].label;
    case "delivered":
      if (run.task !== undefined) return "Kept";
      return run.delivered_by === "auto" ? "Without a person" : run.merge?.merged_by === "forge" ? "On the forge" : "Delivered";
    default:
      return null;
  }
}

const short = (ms: number): string => duration(ms).replace(/m \d\ds$/, "m");

export interface RunLineModel {
  stations: Station[];
  facts: Record<StationId, StationFact>;
  // Its light passes while the feed reports activity.
  lit: StationId | null;
  loop: boolean;
  // The station where the run is now.
  at: StationId | null;
  noteOf: (s: Station) => ReactNode;
  // What the station says where the run is now: a phone has no room under each station.
  hereNote: ReactNode;
}

export function useRunLine(run: Run, events: readonly FeedEvent[], prepareNote: string | null): RunLineModel {
  const now = useNow(1000);
  const works = ACTIVITY_RUN_STATES.has(run.state);
  const light = useStageLight(run.id, works);
  const stages = useMemo(() => buildStageTimeline(events, run.state), [events, run.state]);
  const facts = stationFacts(run, events, stages, now);
  const stations = seenStations(run, stationsOf(run), events, stages);
  const busy = stations.find((s) => s.state === "works");
  const noteOf = (s: Station, testId?: string): ReactNode => {
    // No session works on a run that is on its way out.
    if (s === busy && works && s.id !== "you") return <ActivityLine runId={run.id} now={now} {...(testId === undefined ? {} : { testId })} />;
    if (s.id === "you") return youNote(run, now);
    if (s.state === "todo") return null;
    return facts[s.id].note ?? (s.state === "none" || s.state === "failed" ? sentence(stationWord(s)) : s.id === "prepare" ? prepareNote : null);
  };
  const here = busy ?? stations.find((s) => s.state === "need") ?? (run.state === "failed" ? stations.find((s) => s.id === stationNow(run)?.id) : undefined);
  return {
    stations,
    facts,
    lit: light && busy ? busy.id : null,
    at: here?.id ?? null,
    loop: hasLoop(run) && stations.some((s) => s.id === "check"),
    noteOf: (s) => noteOf(s, "header-activity"),
    // The state says it already while the run is on its way out.
    // A waiting plan: the state says it already.
    hereNote: here && !(here === busy && here.id === "you") && run.state !== "needs_input" ? noteOf(here) : null,
  };
}

// The run from station to station. A station is the tab of its view, with what it found under its name, the time it took,
// and its rounds in a tooltip. The arrow keys move along the stations. compact: only the marks, for the row of a page
// that is read; they stay the same elements, so the keyboard keeps its place.
export function RunLine({ run, line, hrefOf, compact = false, className }: { run: Run; line: RunLineModel; hrefOf: (tab: RunTab) => string; compact?: boolean; className?: string | undefined }) {
  const { stations, facts, lit, loop, at, noteOf } = line;
  if (stations.length === 0) return null;
  // On a phone a station has only its mark, so what went wrong or was not checked is written under the line.
  const problems = stations.filter((s) => s.id !== at && (s.state === "failed" || s.state === "none"));
  return (
    <div className={cn("shrink-0", !compact && "px-3 max-sm:px-1", className)}>
      <Tabs.List
        aria-label="Stations of the run"
        data-testid="run-line"
        className={compact ? "flex [--station:1.25rem] max-sm:[--station:1rem]" : cn("grid [--station:2.75rem] max-sm:[--station:2rem] [@media(max-height:760px)]:[--station:2rem]", loop && "pt-8 max-sm:pt-7")}
        style={compact ? undefined : ({ gridTemplateColumns: `repeat(${stations.length}, minmax(0, 1fr))` } as CSSProperties)}
      >
        {stations.map((s, i) => (
          <div key={s.id} className={cn("relative min-w-0", compact && "last:max-sm:-mr-2")} data-station={s.id} data-state={s.state}>
            {loop && !compact && s.id === "build" && (
              <span className="absolute -top-3 left-[calc(var(--station)/2+0.75rem)] h-3 w-full rounded-t-lg border-[5px] border-b-0 border-past max-sm:left-[calc(var(--station)/2+0.5rem)]">
                <span className="absolute bottom-full left-1/2 mb-1 -translate-x-1/2 text-count whitespace-nowrap text-fg" data-testid="fix-rounds">
                  Fix round {run.fix_rounds} of {runPreset(run).fix_rounds}
                </span>
              </span>
            )}
            {i < stations.length - 1 && <Band filled={bandFilled(s, stations[i + 1] ?? s)} compact={compact} />}
            <Stop station={s} fact={facts[s.id]} href={hrefOf(STATION_TAB[s.id])} view={viewOf(run, s.id)} note={noteOf(s)} current={at === s.id} lit={!compact && lit === s.id} compact={compact} />
          </div>
        ))}
      </Tabs.List>
      {!compact && problems.length > 0 && (
        <p aria-hidden="true" data-testid="line-problems" className="-mx-1 flex flex-wrap gap-x-4 gap-y-1 bg-canvas px-4 pt-3 text-body text-fg sm:hidden">
          {problems.map((s) => (
            <span key={s.id} className="inline-flex min-w-0 items-center gap-1.5">
              <Mark kind={s.state} />
              {stationName(s)}: {noteOf(s)}
            </span>
          ))}
        </p>
      )}
    </div>
  );
}

const Band = ({ filled, compact }: { filled: boolean; compact: boolean }) => (
  <span
    aria-hidden="true"
    className={cn(
      "absolute top-0 right-0 flex items-center",
      compact ? "right-1.5 left-[calc(var(--station)+0.375rem)] h-full max-sm:right-1 max-sm:left-[calc(var(--station)+0.25rem)]" : "-right-1 left-[calc(var(--station)+1.25rem)] h-(--station) max-sm:left-[calc(var(--station)+0.75rem)] max-sm:-right-1",
    )}
  >
    <span className={cn("w-full", filled ? "h-[calc(var(--station)/2)] bg-past" : "h-0.5 bg-idle")} />
  </span>
);

function Stop({ station, fact, href, view, note, current, lit, compact }: { station: Station; fact: StationFact; href: string; view: string; note: ReactNode; current: boolean; lit: boolean; compact: boolean }) {
  const { id, state } = station;
  const label = stationName(station);
  const step = current ? { "aria-current": "step" as const } : {};
  const rounds = fact.rounds.map((l) => (
    <span key={l} className="block">
      {l}
    </span>
  ));
  const hint = compact ? (
    <span className="block text-left">
      <span className="block font-semibold">
        {label}: {stationWord(station)}
      </span>
      {rounds}
    </span>
  ) : rounds.length > 0 ? (
    <span className="block text-left">{rounds}</span>
  ) : null;
  return (
    <Hint side="bottom" text={hint}>
      <Tabs.Trigger value={STATION_TAB[id]} asChild>
        <a href={href} {...step} className={cn("group relative block rounded-lg text-left", compact && "rounded-md py-1 pr-7 max-sm:pr-4")}>
          <span
            aria-hidden="true"
            className={cn("grid size-(--station) place-items-center", MARK_STYLE[state], compact ? "rounded-md p-0.5 group-aria-selected:outline-2 group-aria-selected:outline-offset-2 group-aria-selected:outline-ink max-sm:rounded-sm" : "ml-3 rounded-lg p-[calc(var(--station)/6)] max-sm:ml-2 max-sm:rounded-md")}
          >
            <MarkGlyph kind={state} />
          </span>
          <span
            className={cn(compact ? "sr-only" : "mt-1.5 block min-h-15 rounded-t-lg px-3 pt-1.5 pb-2.5 [@media(max-height:760px)]:min-h-0 group-aria-selected:bg-canvas max-sm:min-h-0 max-sm:px-2", lit && "brt-stage-light")}
            data-light={lit ? "" : undefined}
            data-testid={`station-${id}`}
          >
            <span className="flex items-baseline gap-2">
              <span className={cn("text-title underline-offset-4 group-hover:underline max-sm:text-body", state === "todo" ? "font-medium text-muted group-aria-selected:font-bold group-aria-selected:text-ink" : "font-bold text-ink")}>{label}</span>
              <span className="sr-only">
                : {stationWord(station)}, {view}.
              </span>
              {fact.spent !== undefined && fact.spent >= 1000 && <span className="text-count whitespace-nowrap text-muted tabular-nums max-md:hidden">{short(fact.spent)} </span>}
            </span>{" "}
            {note !== null && <span className="block min-w-0 truncate text-body text-fg max-sm:sr-only">{note}</span>}
          </span>
        </a>
      </Tabs.Trigger>
    </Hint>
  );
}
