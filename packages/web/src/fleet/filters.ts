import { hasAutomaticMerge, type Run, type RunState } from "@brt/protocol";

export const RUN_GROUPS = ["active", "waiting", "queued", "finished"] as const;
export type RunGroup = (typeof RUN_GROUPS)[number];

export const GROUP_LABEL: Record<RunGroup, string> = {
  active: "Active",
  waiting: "Waiting for me",
  queued: "Queued",
  finished: "Finished",
};

const GROUP_OF: Record<RunState, RunGroup> = {
  queued: "queued",
  preparing: "active",
  running: "active",
  needs_input: "active",
  delivering: "active",
  merging: "active",
  to_evaluate: "waiting",
  needs_attention: "waiting",
  delivered: "finished",
  discarded: "finished",
  failed: "finished",
  ended: "finished",
};

export const groupOf = (state: RunState): RunGroup => GROUP_OF[state];

export interface RunFilter {
  group: RunGroup | null;
  repo: string | null;
  machine: string | null;
  // Only runs that were delivered automatically: all of them, or those no person looked at yet.
  auto: "all" | "open" | null;
}

export const NO_FILTER: RunFilter = { group: null, repo: null, machine: null, auto: null };

const KEYS = { group: "state", repo: "repo", machine: "machine", auto: "automatic" } as const;

export const isFiltered = (f: RunFilter) => f.group !== null || f.repo !== null || f.machine !== null || f.auto !== null;

export const sameFilter = (a: RunFilter, b: RunFilter) => a.group === b.group && a.repo === b.repo && a.machine === b.machine && a.auto === b.auto;

function queryOf(hash: string): URLSearchParams {
  const i = hash.indexOf("?");
  return new URLSearchParams(i < 0 ? "" : hash.slice(i + 1));
}

export function parseFilter(hash: string): RunFilter {
  const q = queryOf(hash);
  const group = q.get(KEYS.group);
  const auto = q.get(KEYS.auto);
  return {
    group: (RUN_GROUPS as readonly string[]).includes(group ?? "") ? (group as RunGroup) : null,
    repo: q.get(KEYS.repo) || null,
    machine: q.get(KEYS.machine) || null,
    auto: auto === "all" || auto === "open" ? auto : null,
  };
}

// The same hash with the filter replaced; other query parameters (tab, node) stay.
export function withFilter(hash: string, filter: RunFilter): string {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const i = raw.indexOf("?");
  const path = (i < 0 ? raw : raw.slice(0, i)) || "/";
  const q = queryOf(raw);
  for (const key of Object.values(KEYS)) q.delete(key);
  if (filter.group) q.set(KEYS.group, filter.group);
  if (filter.repo) q.set(KEYS.repo, filter.repo);
  if (filter.machine) q.set(KEYS.machine, filter.machine);
  if (filter.auto) q.set(KEYS.auto, filter.auto);
  const query = q.toString();
  return `#${path}${query ? `?${query}` : ""}`;
}

const matchesPlace = (run: Run, f: Pick<RunFilter, "repo" | "machine">) => (f.repo === null || run.repo === f.repo) && (f.machine === null || run.machine_id === f.machine);

export const matchesAuto = (run: Run, auto: RunFilter["auto"]) => auto === null || (hasAutomaticMerge(run) && (auto === "all" || run.looked_at === undefined));

const matchesRest = (run: Run, f: RunFilter) => matchesPlace(run, f) && matchesAuto(run, f.auto);

// What each choice of the automatic filter would show, under the repo and machine filter.
export function autoCounts(runs: readonly Run[], f: Pick<RunFilter, "repo" | "machine">): { all: number; open: number } {
  const counts = { all: 0, open: 0 };
  for (const run of runs) {
    if (!hasAutomaticMerge(run) || !matchesPlace(run, f)) continue;
    counts.all += 1;
    if (run.looked_at === undefined) counts.open += 1;
  }
  return counts;
}

export function filterRuns(runs: readonly Run[], f: RunFilter): Run[] {
  return runs.filter((r) => matchesRest(r, f) && (f.group === null || groupOf(r.state) === f.group));
}

// Counts per group under the other filters, so each count says what clicking the group shows.
export function groupCounts(runs: readonly Run[], f: RunFilter): Record<RunGroup, number> {
  const counts: Record<RunGroup, number> = { active: 0, waiting: 0, queued: 0, finished: 0 };
  for (const r of runs) if (matchesRest(r, f)) counts[groupOf(r.state)] += 1;
  return counts;
}

// The repos the run filter offers: those of the runs it filters, and the repos of the project in focus.
export function filterRepos(runs: readonly Run[], members: readonly string[] = []): string[] {
  return [...new Set([...runs.map((r) => r.repo), ...members])].sort();
}
