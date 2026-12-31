import { ticketLabel, type Machine, type Project, type Run } from "@brt/protocol";
import { ListFilter } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import { cleanText } from "../../auto-delivery/text.ts";
import { Line } from "../../components/app/line.tsx";
import { List, ListRow } from "../../components/app/list.tsx";
import { FilterChip } from "../../components/app/toolbar.tsx";
import { Button } from "../../components/ui/button.tsx";
import { NativeSelect, NativeSelectOption } from "../../components/ui/native-select.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover.tsx";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "../../components/ui/sheet.tsx";
import { runTitle } from "../../board/model.ts";
import { AUTO_FILTER_LABEL } from "../../auto-delivery/merge.ts";
import { filterRepos, filterRuns, GROUP_LABEL, groupCounts, isFiltered, NO_FILTER, RUN_GROUPS, withFilter, type RunFilter } from "../../fleet/filters.ts";
import { machineNames, queuePositions, sortMachines } from "../../fleet/queue.ts";
import { useFeed, useNow } from "../../feed/react.tsx";
import { firstLine, relativeTime, sentence } from "../../format.ts";
import { STATION_LABEL, stationNow, stationsOf } from "../../line/model.ts";
import { runHref, type Route } from "../../route.ts";
import { cn } from "../../lib/utils.ts";
import { useMoreBelow } from "../../components/app/use-more-below.ts";
import { AutoDeliveryMark } from "../auto-delivery/Mark.tsx";
import { Hint } from "../shared/Hint.tsx";
import { ProjectMark, useRunProject } from "./ProjectSwitcher.tsx";
import { stateLabel } from "../shared/state.tsx";
import { StatusLine } from "./StatusLine.tsx";
import { useRunFilter } from "../shared/useRunFilter.ts";
import { useFocusScope } from "./useProjectFocus.ts";

// The filter lives in the hash too, so a hash that changes in the filter only is the same place.
const placeOf = (hash: string) => withFilter(hash, NO_FILTER);

// Every run, one click away on every page: what the whole system does now, the filter and the list. Going to another
// place closes it; choosing a filter does not.
export function RunsPanel({ route, open, onOpenChange, opener }: { route: Route; open: boolean; onOpenChange: (open: boolean) => void; opener: RefObject<HTMLElement | null> }) {
  const navigated = useRef(false);
  const close = useCallback(() => {
    navigated.current = true;
    onOpenChange(false);
  }, [onOpenChange]);
  useEffect(() => {
    if (!open) return;
    navigated.current = false;
    const place = placeOf(window.location.hash);
    const onHash = () => {
      if (placeOf(window.location.hash) !== place) close();
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [open, close]);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="w-full gap-0 border-line p-0 outline-none sm:max-w-md"
        // A link to the page that is open already changes no hash.
        onClick={(e) => {
          const link = (e.target as Element).closest("a");
          if (link && link.getAttribute("href") === window.location.hash) close();
        }}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement | null)?.focus();
        }}
        onCloseAutoFocus={(e) => {
          // After a link inside, the focus goes to the new page; after Escape, back to the button.
          const target = navigated.current ? document.getElementById("page") : opener.current;
          navigated.current = false;
          if (!target?.isConnected) return;
          e.preventDefault();
          target.focus();
        }}
      >
        <SheetDescription className="sr-only">What the whole system does now, and the list of all runs. Escape closes it.</SheetDescription>
        <RunList route={route} />
        <AutoDeliveryMark panel />
      </SheetContent>
    </Sheet>
  );
}

export function RunList({ route }: { route: Route }) {
  const runsById = useFeed((s) => s.runs);
  const machinesById = useFeed((s) => s.machines);
  const now = useNow(30_000);
  const [filter, setFilter] = useRunFilter();
  const scope = useFocusScope();
  const projectOfRun = useRunProject();
  const runs = useMemo(() => [...scope.runs].sort((a, b) => b.created_at.localeCompare(a.created_at)), [scope.runs]);
  const machines = useMemo(() => sortMachines(Object.values(machinesById)), [machinesById]);
  // Queue positions are of the whole queue, as the scheduler places runs.
  const queue = useMemo(() => queuePositions(Object.values(runsById)), [runsById]);
  const shown = useMemo(() => filterRuns(runs, filter), [runs, filter]);
  const selected = route.page === "run" ? route.runId : null;
  const list = useMoreBelow(shown.length);

  return (
    <>
      <div className="space-y-3 px-5 pt-4 pb-3">
        <div className="flex min-h-8 items-center gap-2 pr-8">
          <SheetTitle id="runs-title" className="text-lead font-bold">
            Runs
          </SheetTitle>
          <span className="text-body text-muted tabular-nums" aria-live="polite">
            {isFiltered(filter) ? `${shown.length} of ${runs.length}` : runs.length}
          </span>
          {runs.length > 0 && <RunFilterButton runs={runs} members={scope.project?.repos} machines={machines} filter={filter} onChange={setFilter} />}
        </div>
        <StatusLine />
      </div>
      {isFiltered(filter) && <ActiveFilters filter={filter} machines={machines} onChange={setFilter} />}
      <nav
        ref={list.ref}
        onScroll={list.update}
        aria-labelledby="runs-title"
        className={cn("relative min-h-0 flex-1 overflow-y-auto border-b px-2 pb-2", list.more ? "border-control" : "border-transparent")}
        data-testid="run-list"
        data-more={list.more || undefined}
      >
        {runs.length === 0 ? (
          <p className="px-3 py-6 text-body text-muted">{scope.focus !== "all" && Object.keys(runsById).length > 0 ? "No runs in this project yet." : "No runs yet."}</p>
        ) : shown.length === 0 ? (
          <p className="px-3 py-6 text-body text-muted">No run matches the filter.</p>
        ) : (
          <List>
            {shown.map((run) => (
              <RunRow
                key={run.id}
                run={run}
                selected={run.id === selected}
                now={now}
                position={queue.positions.get(run.id)}
                wholeQueue={scope.projects.length > 0 && scope.focus !== "all"}
                {...(projectOfRun ? { project: projectOfRun(run) } : {})}
              />
            ))}
          </List>
        )}
      </nav>
    </>
  );
}

function RunFilterButton({
  runs,
  members,
  machines,
  filter,
  onChange,
}: {
  runs: readonly Run[];
  members: readonly string[] | undefined;
  machines: readonly Machine[];
  filter: RunFilter;
  onChange: (f: RunFilter) => void;
}) {
  const counts = useMemo(() => groupCounts(runs, filter), [runs, filter]);
  const repos = useMemo(() => filterRepos(runs, members), [runs, members]);
  const machineIds = useMemo(() => {
    const ids = new Set(machines.map((m) => m.id));
    for (const r of runs) if (r.machine_id) ids.add(r.machine_id);
    return [...ids].sort();
  }, [runs, machines]);
  const names = useMemo(() => machineNames(machines), [machines]);
  const active = isFiltered(filter);

  return (
    <Popover>
      <Hint text="Filter runs" side="bottom">
        <PopoverTrigger asChild>
          <Button type="button" variant={active ? "outline" : "ghost"} size="icon-sm" aria-label="Filter runs">
            <ListFilter />
          </Button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent align="start" side="bottom" className="w-72 p-4">
        <div role="group" aria-label="Filter runs" className="space-y-3">
          <div className="grid grid-cols-2 gap-1">
            {RUN_GROUPS.map((g) => {
              const on = filter.group === g;
              return (
                <button
                  key={g}
                  type="button"
                  aria-pressed={on}
                  onClick={() => onChange({ ...filter, group: on ? null : g })}
                  className={cn(
                    "flex h-8 items-center justify-between gap-1 rounded-md border px-2 text-body font-medium transition-colors",
                    on ? "border-ink bg-ink text-canvas" : "border-control text-fg hover:bg-hover",
                  )}
                >
                  <span className="truncate">{GROUP_LABEL[g]}</span>
                  <span className={cn("text-count tabular-nums", !on && "text-muted")}>{counts[g]}</span>
                </button>
              );
            })}
          </div>
          <label className="block space-y-1 text-body text-muted">
            <span>Repository</span>
            <NativeSelect className="h-8 w-full text-body" wrapperClassName="w-full" value={filter.repo ?? ""} onChange={(e) => onChange({ ...filter, repo: e.target.value || null })}>
              <NativeSelectOption value="">All repos</NativeSelectOption>
              {filter.repo && !repos.includes(filter.repo) && <NativeSelectOption value={filter.repo}>{filter.repo}</NativeSelectOption>}
              {repos.map((r) => (
                <NativeSelectOption key={r} value={r}>
                  {r}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <label className="block space-y-1 text-body text-muted">
            <span>Machine</span>
            <NativeSelect className="h-8 w-full text-body" wrapperClassName="w-full" value={filter.machine ?? ""} onChange={(e) => onChange({ ...filter, machine: e.target.value || null })}>
              <NativeSelectOption value="">All machines</NativeSelectOption>
              {filter.machine && !machineIds.includes(filter.machine) && <NativeSelectOption value={filter.machine}>{filter.machine}</NativeSelectOption>}
              {machineIds.map((id) => (
                <NativeSelectOption key={id} value={id}>
                  {names.get(id) ?? id}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function ActiveFilters({ filter, machines, onChange }: { filter: RunFilter; machines: readonly Machine[]; onChange: (f: RunFilter) => void }) {
  const names = useMemo(() => machineNames(machines), [machines]);
  const machineText = filter.machine ? (names.get(filter.machine) ?? filter.machine) : "";
  return (
    <div className="flex flex-wrap items-center gap-1.5 px-5 pb-3" aria-label="Active filters" role="group">
      {filter.group && (
        <FilterChip label={`Remove the filter ${GROUP_LABEL[filter.group]}`} onRemove={() => onChange({ ...filter, group: null })}>
          {GROUP_LABEL[filter.group]}
        </FilterChip>
      )}
      {filter.repo && (
        <FilterChip label={`Remove the filter ${filter.repo}`} onRemove={() => onChange({ ...filter, repo: null })}>
          <span className="font-mono">{filter.repo}</span>
        </FilterChip>
      )}
      {filter.machine && (
        <FilterChip label={`Remove the filter ${machineText}`} onRemove={() => onChange({ ...filter, machine: null })}>
          {machineText}
        </FilterChip>
      )}
      {filter.auto && (
        <FilterChip label={`Remove the filter ${AUTO_FILTER_LABEL[filter.auto]}`} onRemove={() => onChange({ ...filter, auto: null })}>
          {AUTO_FILTER_LABEL[filter.auto]}
        </FilterChip>
      )}
      <Button type="button" variant="link" size="xs" className="h-6 px-1" onClick={() => onChange(NO_FILTER)}>
        Clear the filter
      </Button>
    </div>
  );
}

// Two lines: what the run is and its age, then its line, state and repo. Machine, cost, PR and reasons are one click away in the run view.
// `project`: given while "All projects" is in focus (null for "Other"); the row then shows the project's mark.
const RunRow = memo(function RunRow({
  run,
  selected,
  now,
  position,
  project,
  wholeQueue = false,
}: {
  run: Run;
  selected: boolean;
  now: number;
  position: number | undefined;
  project?: Project | null;
  // A project is in focus: the position is in the queue of every project.
  wholeQueue?: boolean;
}) {
  const ticket = run.kind === "ticket";
  const title = run.kind === "terminal" ? runTitle(run) : run.prompt ? firstLine(run.prompt) : ticket ? (run.ticket_title ?? "") : run.id;
  const stations = NO_LINE.has(run.state) ? [] : stationsOf(run);
  const age = relativeTime(run.created_at, now);
  // A short name is never cut; a long one gives way to the repo down to a few characters.
  const projectName = Array.from(project ? cleanText(project.name) : "Other");
  const at = run.state === "running" || run.state === "preparing" ? stationNow(run) : null;
  return (
    <ListRow
      href={runHref(run.id)}
      current={selected}
      data-run-id={run.id}
      time={age}
      title={
        <>
          {run.kind === "terminal" && <span className="sr-only">Terminal session, read-only: </span>}
          {ticket && run.ticket && <span className="mr-0.5 font-medium text-muted">{ticketLabel(run.ticket)}{" "}</span>}
          {title}
        </>
      }
    >
        <span className="mt-1 flex min-w-0 items-center gap-2 text-body text-muted">
          <Line stations={stations} label={false} />
          <span className="shrink-0 text-fg">{run.kind === "terminal" && run.state === "running" ? "In a terminal" : (at ? STATION_LABEL[at.id] : stateLabel(run))}</span>
          {position !== undefined && (
            <span className="shrink-0 tabular-nums">
              #{position}
              {wholeQueue && (
                <>
                  {" "}
                  overall<span className="sr-only"> in the whole queue</span>
                </>
              )}
            </span>
          )}
          <span className="ml-auto flex min-w-0 items-center gap-2">
            {project !== undefined && (
              <span className="flex min-w-0 items-center gap-1.5">
                <ProjectMark project={project} />
                <span className="sr-only">In </span>
                <bdi className={cn("truncate", projectName.length <= 8 ? "shrink-0" : "max-w-24 min-w-10")}>{projectName.join("")}</bdi>
              </span>
            )}
            <span className="min-w-6 truncate">{run.repo}</span>
          </span>
        </span>
        {run.state === "queued" && <span className="mt-0.5 block truncate text-body text-muted">{sentence(run.queued_reason ?? "waits for a machine")}</span>}
    </ListRow>
  );
});

// These say all in their word: the line would only repeat "not reached".
const NO_LINE: ReadonlySet<Run["state"]> = new Set(["queued", "discarded", "ended"]);
