import {
  effectiveSlots,
  preflightRunRefusal,
  isAvailable,
  isFinalRunState,
  planPlacements,
  projectIdOf,
  projectLoads,
  projectSlotLimits,
  type FetchFailures,
  type FleetFacts,
  type Machine,
  type PlacementMachine,
  type Project,
  type QueuedPlacement,
  type Run,
  type WaitingRun,
} from "@brt/protocol";
import { cutText } from "../auto-delivery/text.ts";
import { waitsSince } from "../board/model.ts";
import { isUnfit } from "../fleet/concerns.ts";
import { byQueueOrder, machineNames, neverConnected, queuedOf, repoLoads, runsHolding, type ReposOf } from "../fleet/queue.ts";

export interface FleetState {
  machines: readonly Machine[];
  runs: readonly Run[];
  repos: ReposOf;
  repoLimits: Readonly<Record<string, number>>;
  projects: readonly Project[] | undefined;
  // Of GET /api/advice/fetch-failures; only for the Fleet page.
  fetchFailures?: FetchFailures["machines"];
}

// What the advisor rules of the Board and the Fleet page read. Why a run waits is found by planning the queue again
// without one limit: the run starts then only when nothing else holds it, so a run with two reasons gives nothing.
// One plan per limit, not per run: the pages ask again at each change of the feed.
export function fleetFacts({ machines, runs, repos, repoLimits, projects, fetchFailures = [] }: FleetState, now: number): FleetFacts {
  const names = machineNames(machines);
  const named = (m: Machine) => ({ id: m.id, name: cutText(names.get(m.id) ?? m.id, 60).shown });
  const byId = new Map(machines.map((m) => [m.id, m]));
  // The action would send the run to the machine, so not when a page warns about that machine for this run.
  const fits = (m: Machine, r: Run) =>
    !isUnfit(m, {
      repos: r.workspace === undefined ? [r.repo] : (r.picked_repos ?? m.workspace_repos ?? repos(m)),
      kind: r.kind === "prompt" ? "prompt" : "ticket",
      verify: r.mode === "verify",
      typed: r.task !== undefined,
      usesGates: r.kind === "ticket" && (r.mode !== "verify" || (r.verify_gates === true && r.workspace === undefined)),
    });

  const waiting = runs.filter((r) => r.state === "queued" && r.machine_id === null && r.kind !== "terminal").sort(byQueueOrder);
  const facts = waiting.map((r) => ({ target: { repo: r.repo, workspace: r.workspace }, since: Date.parse(waitsSince(r)), slot_limited: [] as WaitingRun["slot_limited"][number][], repo_limited: [] as WaitingRun["repo_limited"][number][] }));
  const result: FleetFacts = {
    now,
    waiting: facts,
    machines: machines.map((m) => {
      const failed = fetchFailures.find((f) => f.machine_id === m.id);
      return {
        ...named(m),
        online: m.online,
        enabled: m.enabled,
        draining: m.draining,
        capabilities: m.capabilities,
        can_preflight: preflightRunRefusal(m, now) === null,
        preflight_at: m.preflight === undefined ? null : Date.parse(m.preflight.finished_at),
        fetch_failures: failed === undefined ? null : { runs: failed.runs, last_at: Date.parse(failed.last_at) },
      };
    }),
  };
  if (waiting.length === 0) return result;

  const held = new Set(machines.flatMap((m) => m.active_runs));
  const open = runs.filter((r) => !isFinalRunState(r.state) || held.has(r.id));
  const load = new Map(machines.map((m) => [m.id, runsHolding(m, open).length]));
  const projectState = { limits: projectSlotLimits(projects), load: projectLoads(open, projects) };
  const placed: PlacementMachine[] = machines.map((m) => ({ ...m, repos: neverConnected(m) ? null : repos(m) }));
  const queue = waiting.map(
    (r): QueuedPlacement => ({
      ...queuedOf(r),
      id: r.id,
      priority: r.priority,
      created_at: r.created_at,
      project: projectIdOf(r, projects),
    }),
  );
  // The machine of each run that starts now, by run id.
  const plan = (on: readonly PlacementMachine[], limits: Readonly<Record<string, number>>) =>
    new Map(planPlacements(queue, on, load, { limits, load: repoLoads(open, machines, limits, repos) }, projectState).assignments.map((a) => [a.runId, a.machineId]));

  const today = plan(placed, repoLimits);
  // The runs that wait today and start on a fit machine under another plan. Not a run that was on a machine before: it
  // may have to go back there, which only the server knows.
  const gained = (other: ReadonlyMap<string, string>) =>
    waiting.flatMap((r, i) => {
      const m = byId.get(other.get(r.id) ?? "");
      const fact = facts[i];
      return today.has(r.id) || r.started_at !== undefined || m === undefined || fact === undefined || !fits(m, r) ? [] : [{ fact, m }];
    });

  for (const m of machines) {
    if (m.slot_limit == null || effectiveSlots(m) >= m.capacity || !isAvailable(m)) continue;
    const lifted = placed.map((other) => (other.id === m.id ? { ...other, slot_limit: undefined } : other));
    for (const { fact, m: on } of gained(plan(lifted, repoLimits))) if (on.id === m.id) fact.slot_limited.push({ ...named(m), slot_limit: m.slot_limit, capacity: m.capacity });
  }
  for (const [repo, limit] of Object.entries(repoLimits)) {
    const others = Object.fromEntries(Object.entries(repoLimits).filter(([other]) => other !== repo));
    for (const { fact, m } of gained(plan(placed, others))) fact.repo_limited.push({ repo, limit, machine: named(m) });
  }
  return result;
}
