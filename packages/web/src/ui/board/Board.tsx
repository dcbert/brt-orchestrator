import { adviceFor, BOARD_ADVICE, type Machine, type Project, type Run } from "@brt/protocol";
import { memo, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { fleetFacts } from "../../advice/queue.ts";
import { useAdvice } from "../../advice/use-advice.ts";
import { AUTO_FILTER_LABEL } from "../../auto-delivery/merge.ts";
import { buildBoard, COLUMNS, needsLook, PAGE_SIZE, type Board, type BoardColumn, type ColumnId } from "../../board/model.ts";
import { announce } from "../../announce.ts";
import { BigLine, LineLoading } from "../../components/app/line.tsx";
import { Mark } from "../../components/app/mark.tsx";
import { Suggestion } from "../../components/app/suggestion.tsx";
import { FilterChip, Toolbar } from "../../components/app/toolbar.tsx";
import { Button } from "../../components/ui/button.tsx";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group.tsx";
import { useFeed, useNow } from "../../feed/react.tsx";
import { autoCounts, GROUP_LABEL, type RunFilter } from "../../fleet/filters.ts";
import { machineNames, reposWithMemory } from "../../fleet/queue.ts";
import { count } from "../../format.ts";
import { laneGroups, STATION_LABEL, STATIONS, type StationId } from "../../line/model.ts";
import { cn } from "../../lib/utils.ts";
import { FLEET_HREF, navigate, NEW_RUN_HREF, repoLimitHref, runHref, slotLimitHref } from "../../route.ts";
import { needYou } from "../../status/line.ts";
import { DeliveredRow, Desk, DeskRuns } from "./Desk.tsx";
import { Axis, EndedRow, FLOOR, laneName, Lanes, QueueRow, SECTION_HEAD } from "./Lanes.tsx";
import { RunName } from "./parts.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { useRunProject } from "../shell/ProjectSwitcher.tsx";
import { useRunFilter } from "../shared/useRunFilter.ts";
import { useFocusScope, useProjectFocus } from "../shell/useProjectFocus.ts";

type ProjectOf = ((run: Run) => Project | null) | null;

// Delivered runs under the runs that wait: every one that needs a look comes first, and the rest is one step away.
const DELIVERED_SHOWN = 4;

export function BoardPage({ notice }: { notice?: ReactNode }) {
  const runsById = useFeed((s) => s.runs);
  const machinesById = useFeed((s) => s.machines);
  const ready = useFeed((s) => s.ready);
  const [filter, setFilter] = useRunFilter();
  const [shown, setShown] = useState<Partial<Record<ColumnId, number>>>({});
  const runs = useMemo(() => Object.values(runsById), [runsById]);
  const scope = useFocusScope();
  const inScope = useMemo(() => {
    const ids = new Set(scope.runs.map((r) => r.id));
    return scope.runs.length === runs.length ? undefined : (run: Run) => ids.has(run.id);
  }, [scope.runs, runs.length]);
  const board = useMemo(
    () => buildBoard(runs, { inScope, repo: filter.repo, machine: filter.machine, auto: filter.auto, shown }),
    [runs, inScope, filter.repo, filter.machine, filter.auto, shown],
  );
  const autoCount = useMemo(() => autoCounts(scope.runs, { repo: filter.repo, machine: filter.machine }), [scope.runs, filter.repo, filter.machine]);
  const hasRuns = runs.length > 0;
  const machines = Object.values(machinesById);
  const fleet = machines.length === 0 ? "empty" : machines.some((m) => m.online) ? "online" : "offline";
  const placed = filter.repo !== null || filter.machine !== null;
  const filters = (
    <>
      <Filters filter={filter} setFilter={setFilter} machinesById={machinesById} />
      {(placed || filter.auto !== null) && (
        <p className="text-body text-muted tabular-nums" data-testid="board-filtered-count">
          Showing {count(COLUMNS.reduce((n, id) => n + board.columns[id].total, 0))} of {count(scope.runs.length)} runs
        </p>
      )}
    </>
  );
  const page = useRef<HTMLDivElement>(null);
  const changed = useRef(false);
  const setAuto = (auto: RunFilter["auto"]) => {
    changed.current = true;
    setFilter({ ...filter, auto });
  };
  // The filter stands in another place of the page when it is on, so the keyboard and the eye go there with it.
  useEffect(() => {
    if (!changed.current) return;
    changed.current = false;
    if (filter.auto !== null) page.current?.scrollTo?.(0, 0);
    page.current?.querySelector<HTMLElement>("[data-testid=auto-filter] [data-state=on], [data-testid=auto-filter] button")?.focus();
  }, [filter.auto]);
  const autoFilter = (autoCount.all > 0 || filter.auto !== null) && <AutoFilter value={filter.auto} counts={autoCount} onChange={setAuto} />;
  const more = (id: ColumnId) => setShown((s) => ({ ...s, [id]: (s[id] ?? PAGE_SIZE) + PAGE_SIZE }));

  return (
    <div ref={page} className="@container/board relative flex h-full min-w-0 flex-col overflow-y-auto bg-floor">
      <h1 className="sr-only">Board</h1>
      {(ready || hasRuns) && <SpokenSummary board={board} ready={ready} filter={filter} />}
      {notice}
      <BoardSuggestion />
      {!ready && !hasRuns ? (
        <LineLoading label="Loading the board" className="flex-1 justify-center" />
      ) : !hasRuns ? (
        <FirstStart fleet={fleet} />
      ) : filter.auto !== null ? (
        <AutoBoard board={board} auto={filter.auto} filters={filters} toggles={autoFilter} onWhole={() => setAuto(null)} onMore={more} />
      ) : (
        <WholeBoard
          board={board}
          fleet={fleet}
          filters={filters}
          autoFilter={autoFilter}
          toLookAt={autoCount.open}
          onLook={() => setAuto("open")}
          onMore={more}
        />
      )}
    </div>
  );
}

function AutoFilter({ value, counts, onChange }: { value: RunFilter["auto"]; counts: { all: number; open: number }; onChange: (auto: RunFilter["auto"]) => void }) {
  return (
    <ToggleGroup
      type="single"
      variant="outline"
      size="sm"
      spacing={2}
      className="max-w-full flex-wrap"
      value={value ?? ""}
      onValueChange={(next) => onChange(next === "all" || next === "open" ? next : null)}
      aria-label="Show only automatic deliveries"
      data-testid="auto-filter"
    >
      {(["all", "open"] as const).map((v) => (
        <ToggleGroupItem key={v} value={v} className="gap-1.5 px-2.5 text-body">
          {AUTO_FILTER_LABEL[v]}
          <span className={cn("font-normal tabular-nums", value !== v && "text-muted")}>{count(counts[v])}</span>
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

// The filters that the run list shares with the Board. Nothing without one.
function Filters({ filter, setFilter, machinesById }: { filter: RunFilter; setFilter: (next: RunFilter) => void; machinesById: Record<string, Machine> }) {
  const placed = filter.repo !== null || filter.machine !== null;
  if (!placed && !filter.group) return null;
  const machineText = filter.machine ? (machineNames(Object.values(machinesById)).get(filter.machine) ?? filter.machine) : "";
  return (
    <Toolbar label="Board filter">
      {placed && (
        <>
          <span className="text-body text-muted">Board shows:</span>
          {filter.repo && (
            <FilterChip label={`Remove the filter ${filter.repo}`} onRemove={() => setFilter({ ...filter, repo: null })}>
              {filter.repo}
            </FilterChip>
          )}
          {filter.machine && (
            <FilterChip label={`Remove the filter ${machineText}`} onRemove={() => setFilter({ ...filter, machine: null })}>
              {machineText}
            </FilterChip>
          )}
          <Button type="button" variant="link" size="xs" className="px-0" onClick={() => setFilter({ ...filter, repo: null, machine: null })}>
            Show all repos and machines
          </Button>
        </>
      )}
      {filter.group && (
        <span className="text-body text-muted" data-testid="board-state-note">
          The state filter “{GROUP_LABEL[filter.group]}” applies to the run list only.
        </span>
      )}
    </Toolbar>
  );
}

// A component of its own: its clock must not draw the whole Board again.
function BoardSuggestion() {
  const runsById = useFeed((s) => s.runs);
  const machinesById = useFeed((s) => s.machines);
  const known = useFeed((s) => s.knownRepos);
  const settings = useFeed((s) => s.settings);
  const now = useNow(15_000);
  const list = useMemo(() => {
    if (!settings) return [];
    const fleet = { machines: Object.values(machinesById), runs: Object.values(runsById), repos: reposWithMemory(known), repoLimits: settings.repo_limits, projects: settings.projects };
    return adviceFor(BOARD_ADVICE, fleetFacts(fleet, now), settings.advice);
  }, [runsById, machinesById, known, settings, now]);
  const { advice, accept, dismiss, dismissing, error } = useAdvice(list);
  if (!advice) return null;
  const { action } = advice;
  return (
    <Suggestion
      key={`${advice.rule} ${advice.subject}`}
      line
      className="px-6 pt-4 max-sm:px-4 @max-[72rem]/board:pb-4"
      advice={advice}
      dismissing={dismissing}
      error={error?.message}
      onUse={() => {
        accept(advice);
        if (action.kind === "open_slot_limit") navigate(slotLimitHref(action.machine_id));
        else if (action.kind === "open_repo_limits") navigate(repoLimitHref(action.repo));
      }}
      onDismiss={() => dismiss(advice, () => document.getElementById("page")?.focus())}
    />
  );
}

// The counts of the Board for screen readers: the status line under the page shows them for everyone. Not a live region,
// because they change many times a minute; they are announced when the person changed the filter.
function SpokenSummary({ board, ready, filter }: { board: Board; ready: boolean; filter: RunFilter }) {
  const needs = board.columns.needs_you.total;
  const text =
    filter.auto !== null
      ? `${AUTO_FILTER_LABEL[filter.auto]}: ${count(COLUMNS.reduce((n, id) => n + board.columns[id].total, 0))}`
      : `${count(board.columns.working.total)} working · ${needs === 0 ? "Nothing needs you" : needYou(needs)} · ${count(board.columns.queued.total)} queued`;
  const key = JSON.stringify(filter);
  const last = useRef(key);
  useEffect(() => {
    if (last.current === key) return;
    last.current = key;
    announce(text);
  }, [key, text]);
  return (
    <p className="sr-only" data-testid="board-summary">
      {text}
      {!ready && <span data-testid="board-reconnecting"> · Reconnecting…</span>}
    </p>
  );
}

// The floor with the line on the left, the desk of the person on the right. A narrow page shows the desk first.
function WholeBoard({ board, fleet, filters, autoFilter, toLookAt, onLook, onMore }: { board: Board; fleet: Fleet; filters: ReactNode; autoFilter: ReactNode; toLookAt: number; onLook: () => void; onMore: (id: ColumnId) => void }) {
  const now = useNow(15_000);
  const projectOf = useRunProject();
  const { working, queued, needs_you, delivered, ended } = board.columns;
  const groups = useMemo(() => laneGroups(working.runs), [working.runs]);
  const next = groups.find((g) => g.station !== null && g.station !== "you");
  const nextRun = next?.runs[0];
  return (
    <div className="flex flex-col @[72rem]/board:grid @[72rem]/board:flex-1 @[72rem]/board:grid-cols-[minmax(0,1fr)_28rem] @[72rem]/board:grid-rows-[auto_1fr] @[110rem]/board:grid-cols-[minmax(0,1fr)_34rem]" data-testid="board">
      <div className="bg-canvas @[72rem]/board:col-start-2 @[72rem]/board:row-start-1 @[72rem]/board:rounded-tl-lg">
        <Desk
          runs={needs_you.runs}
          now={now}
          projectOf={projectOf}
          aside={
            toLookAt > 0 && (
              <Button type="button" variant="link" className="h-auto px-0 text-right whitespace-normal" onClick={onLook}>
                {count(toLookAt)} {toLookAt === 1 ? "delivery" : "deliveries"} to look at
              </Button>
            )
          }
          next={
            next &&
            nextRun && (
              <p className="text-muted">
                Next to arrive:{" "}
                <a href={runHref(nextRun.id)} className="link">
                  <RunName run={nextRun} />
                </a>
                , now in {STATION_LABEL[next.station ?? "build"]}.
              </p>
            )
          }
        />
      </div>
      <Floor fleet={fleet} working={working} groups={groups} queued={queued} ended={ended} failed={board.failed} positions={board.positions} filters={filters} now={now} projectOf={projectOf} onMore={onMore} />
      <div className="bg-canvas px-6 pt-6 pb-10 max-sm:px-4 @[72rem]/board:col-start-2 @[72rem]/board:row-start-2 @[72rem]/board:pl-10">
        <Delivered column={delivered} filter={autoFilter} now={now} projectOf={projectOf} onMore={() => onMore("delivered")} />
      </div>
    </div>
  );
}

const Heading = ({ id, n, children, className }: { id?: string; n: number; children: ReactNode; className?: string }) => (
  <h2 id={id} className={cn("text-title font-bold", className)}>
    <span className="tabular-nums" data-testid="column-count">
      {count(n)}
    </span>{" "}
    {children}
  </h2>
);

// The runs that work, under the line with the number of them at each station.
function WorkingRuns({ groups, now, projectOf, heading, sticky = false, children }: { groups: ReturnType<typeof laneGroups<Run>>; now: number; projectOf: ProjectOf; heading: ReactNode; sticky?: boolean; children?: ReactNode }) {
  const [station, setStation] = useState<StationId | null>(null);
  // The station can empty while it is picked: then every run shows again.
  const picked = groups.some((g) => g.station === station) ? station : null;
  if (station !== picked) setStation(picked);
  const lanes = picked === null ? groups : groups.filter((g) => g.station === picked);
  return (
    <>
      <div className={cn(sticky && "z-10 bg-floor @[72rem]/board:sticky @[72rem]/board:top-0")}>
        <Axis
          groups={groups}
          picked={picked}
          onPick={setStation}
          lead={
            <>
              {heading}
              {picked !== null && (
                <Button type="button" variant="link" size="xs" className="px-0" onClick={() => setStation(null)}>
                  Only {laneName(picked)} shows. Show every station
                </Button>
              )}
            </>
          }
        />
      </div>
      {children}
      {lanes.map((g) => (
        <Lanes key={g.station ?? "terminal"} group={g} now={now} projectOf={projectOf} whole={picked !== null} />
      ))}
    </>
  );
}

function QueuedRuns({ column, positions, now, projectOf }: { column: BoardColumn; positions: Board["positions"]; now: number; projectOf: ProjectOf }) {
  const id = useId();
  const { projects, focus } = useProjectFocus();
  const wholeQueue = projects.length > 0 && focus !== "all";
  return (
    <section aria-labelledby={id} data-column="queued">
      <div className={cn(SECTION_HEAD, "flex items-baseline justify-between gap-4 @2xl/floor:pr-[5.5rem]")}>
        <Heading id={id} n={column.total}>
          {column.total === 1 ? "waits" : "wait"} for a machine
        </Heading>
        <span aria-hidden="true" className="text-muted">
          {wholeQueue && <span className="mr-4 max-sm:hidden">Places in the whole queue</span>}
          Priority
        </span>
      </div>
      <ul className="divide-y divide-line">
        {column.runs.map((run) => (
          <li key={run.id}>
            <QueueRow run={run} position={positions.get(run.id)} wholeQueue={wholeQueue} now={now} {...(projectOf ? { project: projectOf(run) } : {})} />
          </li>
        ))}
      </ul>
    </section>
  );
}

const Floor = memo(function Floor({
  fleet,
  working,
  groups,
  queued,
  ended,
  failed,
  positions,
  filters,
  now,
  projectOf,
  onMore,
}: {
  fleet: Fleet;
  working: BoardColumn;
  groups: ReturnType<typeof laneGroups<Run>>;
  queued: BoardColumn;
  ended: BoardColumn;
  failed: number;
  positions: Board["positions"];
  filters: ReactNode;
  now: number;
  projectOf: ProjectOf;
  onMore: (id: ColumnId) => void;
}) {
  const [endedOpen, setEndedOpen] = useState(false);
  const endedToggle = useRef<HTMLButtonElement>(null);
  const ids = { working: useId(), ended: useId() };
  // Not on the line, so not part of the number over it.
  const terminals = groups.find((g) => g.station === null)?.runs.length ?? 0;
  return (
    <div className="@container/floor bg-floor px-6 pb-10 max-sm:px-4 @[72rem]/board:col-start-1 @[72rem]/board:row-span-2 @[72rem]/board:row-start-1">
      <div className={FLOOR}>
        <section aria-labelledby={ids.working} data-column="working">
          <WorkingRuns
            groups={groups}
            now={now}
            projectOf={projectOf}
            sticky
            heading={
              <h2 id={ids.working} className="text-page font-extrabold">
                <span className="tabular-nums" data-testid="column-count">
                  {count(working.total - terminals)}
                </span>{" "}
                working
                {terminals > 0 && (
                  <span className="block text-body font-medium text-muted">
                    <span className="sr-only">, </span>
                    {count(terminals)} in a terminal
                  </span>
                )}
              </h2>
            }
          >
            {filters && <div className="pb-4 empty:hidden">{filters}</div>}
            {fleet !== "online" ? (
              <MarkedLine kind="need" className="py-2" testId="no-machine-online">
                {fleet === "empty" ? "No machine is enrolled, so no run starts." : "No machine is online, so no run starts."}{" "}
                <a href={FLEET_HREF} className="font-medium link">
                  Open Fleet
                </a>
              </MarkedLine>
            ) : (
              working.total === 0 && (
                <a href={NEW_RUN_HREF} className="inline-block py-2 font-medium link">
                  Start a run
                </a>
              )
            )}
          </WorkingRuns>
        </section>
        {queued.total > 0 && (
          <div className="mt-10">
            <QueuedRuns column={queued} positions={positions} now={now} projectOf={projectOf} />
          </div>
        )}
        {ended.total > 0 && (
          <div className="mt-10">
            <div className="flex items-center gap-4">
              <Button type="button" variant="link" className="px-0" ref={endedToggle} onClick={() => setEndedOpen((v) => !v)} aria-expanded={endedOpen} aria-controls={endedOpen ? ids.ended : undefined}>
                <span>
                  <span className="tabular-nums" data-testid="ended-count">
                    {count(ended.total)}
                  </span>{" "}
                  ended
                </span>
              </Button>
              {failed > 0 && (
                <span className="inline-flex items-center gap-1.5 text-fg">
                  <Mark kind="failed" />
                  {count(failed)} failed
                </span>
              )}
            </div>
            {endedOpen && (
              <section id={ids.ended} aria-label="Ended runs" data-column="ended" className="mt-1">
                <ul className="divide-y divide-line border-t border-line-strong">
                  {ended.runs.map((run) => (
                    <li key={run.id}>
                      <EndedRow run={run} now={now} {...(projectOf ? { project: projectOf(run) } : {})} />
                    </li>
                  ))}
                </ul>
                <More column={ended} onMore={() => onMore("ended")} />
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  className="px-0"
                  onClick={() => {
                    setEndedOpen(false);
                    endedToggle.current?.focus();
                  }}
                >
                  Hide the ended runs
                </Button>
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

function More({ column, onMore }: { column: BoardColumn; onMore: () => void }) {
  const hidden = column.total - column.runs.length;
  return hidden > 0 ? (
    <Button type="button" variant="outline" size="sm" className="my-2 mr-4" onClick={onMore}>
      Show {Math.min(hidden, PAGE_SIZE)} more ({hidden} hidden)
    </Button>
  ) : null;
}

function Delivered({ column, filter, now, projectOf, onMore }: { column: BoardColumn; filter: ReactNode; now: number; projectOf: ProjectOf; onMore: () => void }) {
  const [all, setAll] = useState(false);
  const id = useId();
  const first = useMemo(() => {
    const look = column.runs.filter(needsLook);
    return [...look, ...column.runs.filter((r) => !needsLook(r)).slice(0, Math.max(0, DELIVERED_SHOWN - look.length))];
  }, [column.runs]);
  const folds = column.total - first.length > 1;
  const rows = all || !folds ? column.runs : first;
  return (
    <section aria-labelledby={id} data-column="delivered">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Heading id={id} n={column.total}>
          delivered
        </Heading>
      </div>
      {filter && <div className="mt-2">{filter}</div>}
      {column.total > 0 && (
        <ul className="mt-2 divide-y divide-line">
          {rows.map((run) => (
            <li key={run.id}>
              <DeliveredRow run={run} now={now} project={projectOf?.(run)} />
            </li>
          ))}
        </ul>
      )}
      {all && <More column={column} onMore={onMore} />}
      {folds && (
        <Button type="button" variant="link" className="mt-1 px-0" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show fewer" : "Show more delivered runs"}
        </Button>
      )}
    </section>
  );
}

// Only the runs of the automatic delivery, each drawn as on the whole Board: most are delivered, but one can wait for a
// person, work or stand in the queue again.
function AutoBoard({ board, auto, filters, toggles, onWhole, onMore }: { board: Board; auto: NonNullable<RunFilter["auto"]>; filters: ReactNode; toggles: ReactNode; onWhole: () => void; onMore: (id: ColumnId) => void }) {
  const now = useNow(15_000);
  const projectOf = useRunProject();
  const { needs_you, working, queued, delivered, ended } = board.columns;
  const groups = useMemo(() => laneGroups(working.runs), [working.runs]);
  const shown = COLUMNS.filter((id) => board.columns[id].total > 0).length;
  return (
    <div className="flex-1 bg-canvas px-6 pt-6 pb-12 max-sm:px-4" data-testid="board">
      <div className="max-w-5xl space-y-6">
        <div>
          <h2 className="text-page font-extrabold">{AUTO_FILTER_LABEL[auto]}</h2>
          <div className="mt-3 mb-2">{toggles}</div>
          {filters}
        </div>
        {shown === 0 && <p className="text-muted">{auto === "open" ? "No automatic delivery waits for a look." : "No run was delivered automatically."}</p>}
        {needs_you.total > 0 && (
          <section data-column="needs_you" aria-label="Need you">
            <Heading n={needs_you.total} className="mb-3 flex items-center gap-2">
              {needs_you.total === 1 ? "needs you" : "need you"}
              <Mark kind="need" />
            </Heading>
            <DeskRuns runs={needs_you.runs} now={now} projectOf={projectOf} />
          </section>
        )}
        {working.total > 0 && (
          <section data-column="working" aria-label="Working" className="@container/floor">
            <div className={FLOOR}>
              <WorkingRuns groups={groups} now={now} projectOf={projectOf} heading={<Heading n={working.total}>working</Heading>} />
            </div>
          </section>
        )}
        {queued.total > 0 && (
          <div className="@container/floor">
            <div className={FLOOR}>
              <QueuedRuns column={queued} positions={board.positions} now={now} projectOf={projectOf} />
            </div>
          </div>
        )}
        {delivered.total > 0 && (
          <section data-column="delivered" aria-label="Delivered">
            {shown > 1 && <Heading n={delivered.total}>delivered</Heading>}
            <ul className="divide-y divide-line">
              {delivered.runs.map((run) => (
                <li key={run.id}>
                  <DeliveredRow run={run} now={now} project={projectOf?.(run)} />
                </li>
              ))}
            </ul>
            <More column={delivered} onMore={() => onMore("delivered")} />
          </section>
        )}
        {ended.total > 0 && (
          <section data-column="ended" aria-label="Ended">
            <Heading n={ended.total}>ended</Heading>
            <div className="@container/floor">
              <ul className={cn("divide-y divide-line", FLOOR)}>
                {ended.runs.map((run) => (
                  <li key={run.id}>
                    <EndedRow run={run} now={now} {...(projectOf ? { project: projectOf(run) } : {})} />
                  </li>
                ))}
              </ul>
            </div>
            <More column={ended} onMore={() => onMore("ended")} />
          </section>
        )}
        <Button type="button" variant="link" className="px-0" onClick={onWhole}>
          Show the whole board
        </Button>
      </div>
    </div>
  );
}

const WHAT: Record<StationId, string> = {
  prepare: "A machine clones the repo and starts a branch.",
  build: "A Claude agent works on your ticket or prompt.",
  check: "Your tests, lint and build run.",
  review: "A second session reads the change.",
  you: "You approve it, or ask for more.",
};

type Fleet = "empty" | "offline" | "online";

const FIRST: Record<Fleet, { title: string; text: string; href: string; action: string }> = {
  empty: {
    title: "Enrol your first machine",
    text: "A run needs a worker: a machine with the BRT runner and Claude Code. The Fleet page gives you the command that installs the runner.",
    href: FLEET_HREF,
    action: "Enrol a machine",
  },
  offline: {
    title: "No machine is online",
    text: "A run starts on a machine whose runner is connected. The Fleet page says when each machine was last seen.",
    href: FLEET_HREF,
    action: "Open Fleet",
  },
  online: {
    title: "No runs yet",
    text: "Give a Claude agent a ticket or a prompt. The run goes from station to station, and stops at yours.",
    href: NEW_RUN_HREF,
    action: "New run",
  },
};

// Before the first run: what the line does, and the one next step.
function FirstStart({ fleet }: { fleet: Fleet }) {
  const { title, text, href, action } = FIRST[fleet];
  return (
    <div className="flex-1 px-6 py-12 max-sm:px-4 max-sm:py-8" data-testid={fleet === "online" ? undefined : "board-no-machine"}>
      <div className="mx-auto max-w-6xl space-y-12">
        <div className="max-w-2xl">
          <h2 className="text-page font-extrabold">{title}</h2>
          <p className="mt-2 text-title text-fg">{text}</p>
          <Button asChild className="mt-5">
            <a href={href}>{action}</a>
          </Button>
        </div>
        <BigLine stations={STATIONS.map((id) => ({ id, state: "todo" }))} note={(id) => WHAT[id]} />
      </div>
    </div>
  );
}
