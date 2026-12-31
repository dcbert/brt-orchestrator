import { ACTIVITY_RUN_STATES, runPreset, type Machine, type Project, type Run } from "@brt/protocol";
import { memo, useId, useState, type CSSProperties, type ReactNode } from "react";
import { notPassedWords, reasonParts } from "../../board/model.ts";
import { Line } from "../../components/app/line.tsx";
import { Mark, type MarkKind } from "../../components/app/mark.tsx";
import { Button } from "../../components/ui/button.tsx";
import { count, sentence } from "../../format.ts";
import { hasLoop, STATION_LABEL, stationNow, stationsOf, STATIONS, type LaneGroup, type Station, type StationId } from "../../line/model.ts";
import { cn } from "../../lib/utils.ts";
import { runHref, runTabHref } from "../../route.ts";
import { PriorityControl } from "../shared/Priority.tsx";
import { ActivityLine, useStageLight } from "../run/RunActivity.tsx";
import { stateLabel } from "../shared/state.tsx";
import { mergeMarks } from "../../auto-delivery/merge.ts";
import { COVER, LongText, RunMarks, RunName, spent, When, Where } from "./parts.tsx";

// Up to this many runs at one station each draw their own line. More of them share one, and take one text line each.
export const FULL_LANES = 3;
// Up to this many show at a station; the rest is one step away, and the count at the station names them all.
export const LANES_SHOWN = 8;

// A working run at the last station is approved and on its way out: the person is not asked any more.
export const laneName = (id: StationId): string => (id === "you" ? "Deliver" : STATION_LABEL[id]);

const PLACE: Record<StationId, number> = { prepare: 0, build: 1, check: 2, review: 3, you: 4 };

// Name and line, with the time at the end of the line. In a narrow floor the name and the time share the first row. The
// axis and every line under it take their measures from these variables, set inside the container "floor".
export const FLOOR = "[--age:4rem] [--at:0] [--name:35%] [--step:26%] @2xl/floor:[--step:19%]";
// The strong line under the name of a section; the rows under it have a thin one between them.
export const SECTION_HEAD = "border-b border-line-strong pb-2";
export const ROW = "relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 @2xl/floor:grid-cols-[var(--name)_minmax(0,1fr)]";
const TEXT = "relative col-span-2 row-start-2 flex min-w-0 flex-col justify-center self-stretch @2xl/floor:col-span-1 @2xl/floor:col-start-2 @2xl/floor:row-start-1 @2xl/floor:pr-(--age)";
const AFTER_MARK = "@2xl/floor:pl-[calc(var(--at)*var(--step)+2.5rem)]";
const TIME = "col-start-2 row-start-1 mt-0.5 self-start justify-self-end @2xl/floor:mt-0 @2xl/floor:self-center";

const at = (place: number) => ({ "--at": place }) as CSSProperties;
// The height of the line in its row: the middle, or the first text line when more lines follow.
const MIDDLE = "[--mid:50%]";
const centre = (place: number, shift = 0) => `calc(${place} * var(--step) + 1.375rem + ${shift}px)`;

const FILLED: ReadonlySet<Station["state"]> = new Set(["past", "back"]);

// The way of one run under the axis: the stations it passed, and the mark of the one it is at.
function Track({ stations, now, loop, className }: { stations: readonly Station[]; now: Station; loop: boolean; className?: string }) {
  const drawn = stations.filter((s) => s.id === now.id || FILLED.has(s.state) || s.state === "failed");
  return (
    <span aria-hidden="true" className={cn("absolute inset-0 hidden @2xl/floor:block", className)} data-slot="track">
      {loop && <span className="absolute top-(--mid) -mt-4.5 h-3 rounded-t-md border-[3px] border-b-0 border-past" style={{ left: centre(1, -1), width: `calc(var(--step) + 2px)` }} />}
      {drawn.map((s, i) => {
        const next = drawn[i + 1];
        return (
          <span key={s.id} className="contents">
            {next && <span className="absolute top-(--mid) -mt-[3px] h-1.5 bg-past" style={{ left: centre(PLACE[s.id], 9), width: `calc(${PLACE[next.id] - PLACE[s.id]} * var(--step) - ${next.id === now.id ? 20 : 18}px)` }} />}
            <Stop place={PLACE[s.id]} kind={s.id === now.id || s.state === "failed" ? s.state : "past"} />
          </span>
        );
      })}
    </span>
  );
}

function Stop({ place, kind }: { place: number; kind: MarkKind }) {
  return kind === "past" || kind === "hold" ? (
    <span className="absolute top-(--mid) -mt-1.5 -ml-1.5 size-3 rounded-sm bg-past" style={{ left: centre(place) }} />
  ) : (
    <span className="absolute top-(--mid) -mt-2 -ml-2 flex" style={{ left: centre(place) }}>
      <Mark kind={kind} className="size-4" />
    </span>
  );
}

// A run among many at the same station: only its mark, on the siding that the first of them draws.
function Siding({ place, kind, first, last }: { place: number; kind: MarkKind; first: boolean; last: boolean }) {
  return (
    <span aria-hidden="true" className="absolute inset-0 hidden @2xl/floor:block" data-slot="track">
      {first && place > 0 && <span className="absolute top-(--mid) -mt-[3px] h-1.5 bg-past" style={{ left: centre(0, -6), width: `calc(${place} * var(--step) - 5px)` }} />}
      {!first && <span className="absolute top-0 -ml-px h-[calc(var(--mid)-8px)] w-0.5 bg-past" style={{ left: centre(place) }} />}
      {!last && <span className="absolute top-[calc(var(--mid)+8px)] bottom-0 -ml-px w-0.5 bg-past" style={{ left: centre(place) }} />}
      <Stop place={place} kind={kind} />
    </span>
  );
}

export interface LaneContext {
  machinesById: Record<string, Machine>;
  now: number;
  projectOf: ((run: Run) => Project | null) | null;
}

// What the run does now, in words. The station says the usual stage, so only another one is named.
function Doing({ run, now }: { run: Run; now: number }) {
  // No session works on a run that is on its way out.
  const works = ACTIVITY_RUN_STATES.has(run.state) && stationNow(run)?.id !== "you";
  const activity = works && <ActivityLine runId={run.id} now={now} className="min-w-0" testId="card-activity" />;
  if (run.kind === "terminal")
    return (
      <>
        <span className="shrink-0 text-fg">Read-only: a person works in a terminal.</span>
        {activity}
      </>
    );
  const fix = run.kind === "ticket" ? (run.fix_rounds ?? 0) : 0;
  const here = run.kind === "ticket" && run.stage ? stationNow(run) : null;
  const stage = here && laneName(here.id);
  const said = run.state !== "running" ? stateLabel(run) : run.stage === "baseline" ? "Checks the base commit" : run.stage === "deliver" ? stage : null;
  return (
    <>
      {(stage !== null || said !== null) && (
        <span className={cn("shrink-0 font-medium text-fg", said === null && fix === 0 && "sr-only")} data-testid="card-stage">
          {said ?? <span className="sr-only">{stage}</span>}
          {fix > 0 && (
            <>
              {said === null ? <span className="sr-only">, </span> : ", "}
              Fix round {fix} of {runPreset(run).fix_rounds}
            </>
          )}
        </span>
      )}
      {(run.state === "delivering" || run.state === "merging") && run.gates_passed === false && (
        <span className="inline-flex shrink-0 items-center gap-1.5 text-fg">
          <Mark kind={run.only_too_large === true ? "todo" : "failed"} />
          {notPassedWords(run)}
        </span>
      )}
      {activity}
    </>
  );
}

const Lane = memo(function Lane({ run, now, project, siding }: { run: Run; now: number; project?: Project | null; siding: { first: boolean; last: boolean } | null }) {
  const stations = stationsOf(run);
  const here = stationNow(run);
  const staged = run.kind === "ticket" && run.stage !== undefined;
  const lit = useStageLight(run.id, staged && ACTIVITY_RUN_STATES.has(run.state));
  const place = here ? PLACE[here.id] : 0;
  const { notes } = reasonParts(run.attention_reason);
  const since = run.started_at ?? run.created_at;
  // The last place has no room beside it, so the words stand under the line.
  const under = here?.id === "you";
  const more = notes.length > 0 || mergeMarks(run).length > 0;
  const level = under || !more ? MIDDLE : siding ? "justify-start [--mid:1rem] @2xl/floor:pt-1.5" : "justify-start [--mid:1.25rem] @2xl/floor:pt-2.5";
  return (
    <article className={cn(ROW, "-mx-3 rounded-md px-3 hover:bg-hover", siding ? "py-2 @2xl/floor:min-h-10 @2xl/floor:py-0" : "min-h-14 py-2", under && "@2xl/floor:pt-3")} style={at(place)} data-run-id={run.id}>
      <div className="min-w-0">
        <a href={runHref(run.id)} className={cn("block truncate font-semibold text-ink", COVER)}>
          <RunName run={run} />
        </a>
        {!siding && <Where run={run} project={project} />}
      </div>
      <div className={cn(TEXT, under ? "@2xl/floor:items-end @2xl/floor:pt-6" : AFTER_MARK, level)}>
        {here && (siding ? <Siding place={place} kind={here.state} {...siding} /> : <Track stations={stations} now={here} loop={hasLoop(run) && place >= 1} {...(under ? { className: "h-6" } : {})} />)}
        <div className={cn("flex max-w-full min-w-0 items-center gap-x-3", staged && "brt-stage-light")} data-light={lit ? "" : undefined} data-testid={staged ? "card-stage-name" : undefined}>
          <Doing run={run} now={now} />
          {siding && <Where run={run} project={project} machine="wide" className="ml-auto shrink-0 @max-2xl/floor:max-w-1/2 @2xl/floor:w-28 @3xl/floor:w-36 @5xl/floor:w-56" />}
        </div>
        <RunMarks run={run} />
        {notes.map((note) => (
          <p key={note} className="text-fg" data-testid="card-note">
            {note}
          </p>
        ))}
      </div>
      <span className={cn(TIME, "text-count whitespace-nowrap text-muted tabular-nums")}>
        <span className="sr-only">{run.started_at ? "Time since the run started: " : "Time since the run was created: "}</span>
        <span>{spent(now - Date.parse(since))}</span>
      </span>
    </article>
  );
});

// The runs at one station, under its name. A narrow floor has no axis to stand under, so there the name has its own line.
export function Lanes({ group, now, projectOf, whole }: { group: LaneGroup<Run>; now: number; projectOf: LaneContext["projectOf"]; whole: boolean }) {
  const [all, setAll] = useState(false);
  const id = useId();
  const { station, runs } = group;
  const many = station !== null && runs.length > FULL_LANES;
  // A run with a warning is never folded away, and one run alone is not worth a button.
  const folded = whole ? [] : runs.filter((r, i) => i >= LANES_SHOWN && reasonParts(r.attention_reason).notes.length === 0);
  const folds = folded.length > 1;
  const shown = all || !folds ? runs : runs.filter((r) => !folded.includes(r));
  const name = station === null ? "In a terminal" : laneName(station);
  const steps = STATIONS.slice(0, -1).map((s): Station => ({ id: s, state: s === station ? "works" : station !== null && PLACE[s] < PLACE[station] ? "past" : "todo" }));
  return (
    <section aria-labelledby={id} data-station={station ?? "terminal"} className="mt-8">
      <h3 id={id} className={cn(SECTION_HEAD, "flex items-center gap-3 text-title font-bold")}>
        {station !== null && (
          <span className="@2xl/floor:hidden">
            <Line stations={steps} label={false} />
          </span>
        )}
        {name}
        <span className="font-normal text-muted tabular-nums">{count(runs.length)}</span>
      </h3>
      <ul id={`${id}-list`} className="divide-y divide-line">
        {shown.map((run, i) => (
          <li key={run.id}>
            <Lane run={run} now={now} siding={many ? { first: i === 0, last: i === shown.length - 1 } : null} {...(projectOf ? { project: projectOf(run) } : {})} />
          </li>
        ))}
      </ul>
      {folds && (
        <div className="py-1 @2xl/floor:pl-[calc(var(--name)+1rem)]" style={at(station === null ? 0 : PLACE[station])}>
          <Button type="button" variant="link" size="xs" className="px-0 @2xl/floor:ml-[calc(var(--at)*var(--step)+2.5rem)]" aria-expanded={all} aria-controls={`${id}-list`} onClick={() => setAll(!all)}>
            {all ? "Show fewer" : `Show ${count(folded.length)} more in ${name}`}
          </Button>
        </div>
      )}
    </section>
  );
}

// A run that waits for a machine: its place in the queue, why it waits, and its priority.
export const QueueRow = memo(function QueueRow({ run, position, wholeQueue, now, project }: { run: Run; position: number | undefined; wholeQueue: boolean; now: number; project?: Project | null }) {
  return (
    <article className={cn(ROW, "-mx-3 min-h-14 rounded-md px-3 py-2 hover:bg-hover")} data-run-id={run.id}>
      <div className="min-w-0">
        <a href={runHref(run.id)} className={cn("block truncate font-semibold text-ink", COVER)}>
          <RunName run={run} />
        </a>
        <Where run={run} project={project} machine={false} />
      </div>
      <div className={cn(TEXT, AFTER_MARK)}>
        <div className="flex min-w-0 items-center gap-3">
          {position !== undefined && (
            <span className="grid h-5 min-w-5 shrink-0 place-items-center rounded-sm border-[1.5px] border-idle px-1 text-count font-medium text-fg tabular-nums @2xl/floor:absolute @2xl/floor:left-[1.375rem] @2xl/floor:-translate-x-1/2">
              <span>
                <span className="sr-only">#</span>
                {position}
                <span className="sr-only">{wholeQueue ? " overall in the whole queue" : " in the queue"}</span>
              </span>
            </span>
          )}
          <span className="min-w-0 flex-1 text-fg [overflow-wrap:anywhere]">{run.queued_reason ? sentence(run.queued_reason) : "Waits for a machine that can take it"}</span>
          <span className="relative z-10 shrink-0">
            <PriorityControl run={run} quiet />
          </span>
        </div>
        <RunMarks run={run} />
      </div>
      <When words="Created" at={run.created_at} now={now} className={TIME} />
    </article>
  );
});

// A run off the line, in one row: how far it came, its state, and why it stopped.
export const EndedRow = memo(function EndedRow({ run, now, project }: { run: Run; now: number; project?: Project | null }) {
  const marks = mergeMarks(run).length > 0;
  return (
    <article className={cn(ROW, "-mx-3 min-h-12 rounded-md px-3 py-1.5 hover:bg-hover")} data-run-id={run.id}>
      <div className="min-w-0 self-start">
        <a href={marks ? runTabHref(run.id, "evaluate") : runHref(run.id)} className={cn("block truncate font-semibold text-ink", COVER)}>
          <RunName run={run} />
        </a>
        <Where run={run} project={project} />
      </div>
      <div className={TEXT}>
        <div className="flex items-start gap-3">
          <span className="mt-[3px] w-25 shrink-0">
            <Line stations={stationsOf(run)} />
          </span>
          <div className="min-w-0">
            <span className="mr-1 font-medium text-fg">{stateLabel(run)}{" "}</span>
            {run.attention_reason && <LongText text={sentence(run.attention_reason)} className="text-muted" />}
            <RunMarks run={run} />
          </div>
        </div>
      </div>
      <When words="Created" at={run.created_at} now={now} className={cn(TIME, "@2xl/floor:mt-0.5 @2xl/floor:self-start")} />
    </article>
  );
});

const AXIS: readonly StationId[] = ["prepare", "build", "check", "review"];
// One station more takes narrower steps where the names of the runs leave no room.
const FIVE = "[--step:20%] @2xl/floor:[--step:19%]";

// The line itself, with the number of runs at each station. A station shows only its own runs while it is pressed.
export function Axis({ groups, picked, onPick, lead }: { groups: readonly LaneGroup<Run>[]; picked: StationId | null; onPick: (id: StationId | null) => void; lead: ReactNode }) {
  const axis = groups.some((g) => g.station === "you") ? STATIONS : AXIS;
  return (
    <div className={cn(ROW, "items-start gap-y-4 pt-6 pb-3", axis.length > AXIS.length && FIVE)}>
      <div className="col-span-2 min-w-0 self-center @2xl/floor:col-span-1">{lead}</div>
      <div className="relative col-span-2 h-[4.75rem] @2xl/floor:col-span-1" role="group" aria-label="Stations">
        {axis.map((id, i) => (
          <span key={id} aria-hidden="true" className="absolute top-[11px] h-[22px] bg-past" style={{ left: centre(i, 32), ...(i === axis.length - 1 ? { right: 0 } : { width: "calc(var(--step) - 64px)" }) }} />
        ))}
        {axis.map((id, i) => {
          const n = groups.find((g) => g.station === id)?.runs.length ?? 0;
          return (
            <Button
              key={id}
              type="button"
              variant="ghost"
              size={null}
              aria-label={`${count(n)} in ${laneName(id)}`}
              aria-pressed={picked === id}
              disabled={n === 0 && picked !== id}
              onClick={() => onPick(picked === id ? null : id)}
              className={cn("group absolute top-0 w-11 -translate-x-1/2 flex-col justify-start gap-1.5 rounded-lg hover:bg-transparent disabled:opacity-100", n > 0 ? "font-bold text-ink" : "font-medium text-muted")}
              style={{ left: centre(i) }}
            >
              <span className={cn("grid size-11 place-items-center rounded-lg text-title font-extrabold tabular-nums", n > 0 ? "bg-works text-on-works" : "border-2 border-idle font-medium")}>{count(n)}</span>
              <span className={cn("group-hover:underline group-disabled:no-underline underline-offset-4", picked === id && "underline decoration-2")}>
                {laneName(id)}
              </span>
            </Button>
          );
        })}
      </div>
    </div>
  );
}
