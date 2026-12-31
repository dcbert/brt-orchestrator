import { needsYou } from "../../board/model.ts";
import { Stage, checkScope, ticketLabel, type Machine, type Run, type RunKind, type RunState, type StoredEvent } from "@brt/protocol";
import { isUnknownEvent, type FeedEvent } from "../../feed/feed-event.ts";
import { waitsSince } from "../../board/model.ts";
import { runsHolding } from "../../fleet/queue.ts";
import { layoutFleet, type Vec3 } from "./layout.ts";

export type FleetSandbox = NonNullable<Machine["sandbox"]>;

export const STAGES: readonly Stage[] = Stage.options;

export type StageStatus = "pending" | "current" | "passed" | "failed" | "skipped";
export type ArchStatus = "none" | "running" | "passed" | "failed";
export type NeedsHuman = "attention" | "evaluate" | null;

export type FleetPlatform = {
  id: string;
  name: string;
  // null: not known. A replay has no record of machine state, only of the runs on it.
  online: boolean | null;
  enabled: boolean | null;
  draining: boolean | null;
  slotsUsed: number;
  // The smaller of capacity and slot_limit; null when not known (replay).
  slotLimit: number | null;
  // What confines runs there; "none" when the runner reported nothing, null when not known (replay).
  sandbox: FleetSandbox | "none" | null;
  position: Vec3;
  radius: number;
};

export type FleetCluster = {
  runId: string;
  kind: RunKind;
  // "#12 title" for a ticket run, the first line of the prompt for a prompt run.
  title: string;
  repo: string | null;
  // The folder of a terminal session, null for other runs and when it is not known.
  folder: string | null;
  machineId: string | null;
  // 0-based place in the queue, null when the run is not queued.
  queueIndex: number | null;
  state: RunState;
  needsHuman: NeedsHuman;
  // Drawn next to the platform: the run waits for a person, or it ended without a delivery while it waited.
  outside: boolean;
  // Why the run waits: attention_reason, queued_reason or the reason of the last state change.
  reason: string | null;
  stage: Stage | null;
  round: number | null;
  fixRounds: number;
  // One entry per stage in pipeline order; null for a prompt run.
  stages: StageStatus[] | null;
  arch: ArchStatus;
  tokens: number | null;
  costUsd: number | null;
  // Events of the run in the last ACTIVITY_WINDOW_MS; null when the events of the run are not loaded.
  activity: number | null;
  // Subagents that started and did not end.
  agents: number;
  priority: number;
  createdAt: number;
  // Time of the last state change, for "waiting since" and the order of runs that need the human.
  changedAt: number;
  prState: Run["pr_state"] | null;
  position: Vec3;
};

export type FleetSummary = {
  machines: number;
  // null in a replay.
  machinesOnline: number | null;
  working: number;
  // Sessions that a person works on in a terminal. They are not in `working`.
  terminals: number;
  needs: number;
  queued: number;
};

export type FleetState = {
  mode: "live" | "replay";
  // The moment shown, in ms since the epoch.
  at: number;
  // Replay only: the newest event applied.
  cursor: number | null;
  platforms: FleetPlatform[];
  clusters: FleetCluster[];
  // Run ids of queued runs in queue order.
  queue: string[];
  core: Vec3;
  // Delivered runs leave the scene here. `runs`: the ones delivered in the last FINAL_WINDOW_MS, newest first.
  exit: { position: Vec3; runs: { runId: string; at: number }[] };
  layout: "ring" | "grid";
  extent: number;
  summary: FleetSummary;
};

export const ACTIVITY_WINDOW_MS = 30_000;
// Runs that ended are shown on their machine for this long, at most FINAL_PER_MACHINE of them.
export const FINAL_WINDOW_MS = 2 * 60 * 60_000;
export const FINAL_PER_MACHINE = 12;
const RECENT_KEEP = 48;

// merging holds no slot (HOLDING), but the server still works on the run.
const WORKING: ReadonlySet<RunState> = new Set(["preparing", "running", "delivering", "merging", "needs_input"]);
const FINAL: ReadonlySet<RunState> = new Set(["delivered", "discarded", "failed", "ended"]);
// Runs that hold a slot of their machine, as in the scheduler.
const HOLDING: ReadonlySet<RunState> = new Set(["queued", "preparing", "running", "delivering"]);

export const needsHumanOf = (state: RunState): NeedsHuman =>
  state === "needs_attention" ? "attention" : state === "to_evaluate" ? "evaluate" : null;

export const isWorking = (state: RunState) => WORKING.has(state);
export const isFinal = (state: RunState) => FINAL.has(state);

// A run that ends stays where it is drawn.
const isOutside = (state: RunState, before: boolean) => needsHumanOf(state) !== null || (isFinal(state) && before);

type StageMap = Partial<Record<Stage, StageStatus>>;

// Everything the scene needs about one run, folded from its events. Plain data, so a snapshot is a copy.
export type RunFold = {
  id: string;
  kind: RunKind;
  machineId: string | null;
  state: RunState;
  stateSeen: boolean;
  reason: string | null;
  title: string | null;
  prompt: string | null;
  repo: string | null;
  folder: string | null;
  stage: Stage | null;
  round: number | null;
  stages: StageMap | null;
  verdict: boolean | null;
  // A gate round above 0 that started and has no verdict yet.
  gateRound: number | null;
  fixRounds: number;
  sessionCost: Record<string, number>;
  sessionTokens: Record<string, number>;
  agents: string[];
  recent: number[];
  firstAt: number;
  changedAt: number;
  // See FleetCluster.outside.
  outside: boolean;
  firstCursor: number;
};

export type FleetFold = {
  runs: Record<string, RunFold>;
  // Machines named by events, with the cursor they were first seen at (the replay orders them by name).
  machines: Record<string, number>;
  cursor: number;
  time: number;
};

export const emptyFold = (): FleetFold => ({ runs: {}, machines: {}, cursor: 0, time: Number.NEGATIVE_INFINITY });

export function cloneFold(fold: FleetFold): FleetFold {
  const runs: Record<string, RunFold> = {};
  for (const [id, r] of Object.entries(fold.runs)) {
    runs[id] = {
      ...r,
      stages: r.stages ? { ...r.stages } : null,
      sessionCost: { ...r.sessionCost },
      sessionTokens: { ...r.sessionTokens },
      agents: [...r.agents],
      recent: [...r.recent],
    };
  }
  return { runs, machines: { ...fold.machines }, cursor: fold.cursor, time: fold.time };
}

// Events stored before run_kind existed do not carry the kind of a run. The runner names a terminal run "term-" + the session id.
export const TERMINAL_RUN_PREFIX = "term-";

function newRun(id: string, cursor: number, at: number): RunFold {
  return {
    id,
    kind: id.startsWith(TERMINAL_RUN_PREFIX) ? "terminal" : "prompt",
    machineId: null,
    state: "queued",
    stateSeen: false,
    reason: null,
    title: null,
    prompt: null,
    repo: null,
    folder: null,
    stage: null,
    round: null,
    stages: null,
    verdict: null,
    gateRound: null,
    fixRounds: 0,
    sessionCost: {},
    sessionTokens: {},
    agents: [],
    recent: [],
    firstAt: at,
    changedAt: at,
    outside: false,
    firstCursor: cursor,
  };
}

const asTicket = (r: RunFold) => {
  r.kind = "ticket";
  r.stages ??= {};
};

const tokensOf = (u: { input_tokens: number; output_tokens: number; cache_read_tokens?: number; cache_creation_tokens?: number }) =>
  u.input_tokens + u.output_tokens + (u.cache_read_tokens ?? 0) + (u.cache_creation_tokens ?? 0);

/**
 * Applies one stored event. Event time is the envelope ts, raised to the time before it when a clock is
 * behind, as in the replay clock of a run: cursor order wins. Unknown event types only count as activity.
 */
export function applyEvent(fold: FleetFold, stored: FeedEvent): void {
  const env = stored.envelope;
  const parsed = Date.parse(env.ts);
  const at = Number.isFinite(parsed) ? Math.max(parsed, fold.time) : fold.time;
  if (Number.isFinite(at)) fold.time = at;
  fold.cursor = Math.max(fold.cursor, stored.cursor);
  let run = fold.runs[env.run_id];
  if (!run) {
    run = newRun(env.run_id, stored.cursor, at);
    fold.runs[env.run_id] = run;
  }
  if (env.run_kind) run.kind = env.run_kind;
  if (env.machine_id) {
    run.machineId = env.machine_id;
    if (!(env.machine_id in fold.machines)) fold.machines[env.machine_id] = stored.cursor;
  }
  run.recent.push(at);
  if (run.recent.length > RECENT_KEEP) run.recent.splice(0, run.recent.length - RECENT_KEEP);
  if (isUnknownEvent(stored)) return;
  const e = stored.envelope.event;
  switch (e.type) {
    case "run.state_changed":
      if (!run.stateSeen || run.state !== e.state) run.changedAt = at;
      run.state = e.state;
      run.stateSeen = true;
      run.outside = isOutside(e.state, run.outside);
      run.reason = e.reason ?? null;
      if (e.state === "queued" && env.machine_id === null) run.machineId = null;
      if (e.state === "delivered" && run.stages) {
        for (const s of STAGES) if (run.stages[s] === "current") run.stages[s] = "passed";
      }
      break;
    case "stage.started": {
      asTicket(run);
      const stages = run.stages ?? {};
      for (const s of STAGES) if (s !== e.stage && stages[s] === "current") stages[s] = "passed";
      stages[e.stage] = "current";
      run.stage = e.stage;
      run.round = e.round ?? null;
      if (e.stage === "fix") run.fixRounds = Math.max(run.fixRounds + 1, e.round ?? 0);
      // A new gate round makes the last verdict old news; the arch shows the round at work.
      if (e.stage === "gates") run.gateRound = e.round ?? Math.max(1, run.gateRound ?? 0);
      break;
    }
    case "stage.ended":
      asTicket(run);
      if (run.stages) run.stages[e.stage] = e.outcome;
      if (e.stage === "gates" && run.gateRound !== null && e.outcome !== "passed" && run.verdict === null) run.verdict = false;
      break;
    case "gate.started":
      if (e.round > 0) {
        asTicket(run);
        run.gateRound = e.round;
      }
      break;
    case "gates.verdict":
      asTicket(run);
      run.verdict = e.passed && checkScope({ verdicts: e.verdicts }) === "none" ? null : e.passed;
      run.gateRound = null;
      break;
    case "ticket.fetched":
      asTicket(run);
      run.title = `#${e.number} ${e.title}`;
      break;
    case "session.started":
      if (run.folder === null) run.folder = e.cwd;
      break;
    case "message.user":
      if (run.prompt === null) run.prompt = e.text;
      break;
    case "workspace.prepared":
      run.repo = e.repo;
      break;
    case "agent.started":
      if (env.agent_id && !run.agents.includes(env.agent_id)) run.agents.push(env.agent_id);
      break;
    case "agent.ended":
      if (env.agent_id) run.agents = run.agents.filter((a) => a !== env.agent_id);
      break;
    case "session.ended":
      run.agents = [];
      break;
    case "usage.updated":
      if (env.session_id) {
        if (e.usage.cost_usd_estimate !== undefined) run.sessionCost[env.session_id] = e.usage.cost_usd_estimate;
        run.sessionTokens[env.session_id] = tokensOf(e.usage);
      }
      break;
    default:
      break;
  }
}

function sum(values: Record<string, number>): number | null {
  const list = Object.values(values);
  return list.length === 0 ? null : list.reduce((a, b) => a + b, 0);
}

function countSince(times: readonly number[], from: number, to: number): number {
  let n = 0;
  for (let i = times.length - 1; i >= 0; i--) {
    const t = times[i] ?? 0;
    if (t < from) break;
    if (t <= to) n++;
  }
  return n;
}

// The stage list of a ticket run: what the events say, made consistent with the stage and state of the run.
export function stageStatuses(stage: Stage | null, state: RunState, fromEvents: StageMap | null, fixRounds: number): StageStatus[] {
  const current = stage === null ? -1 : STAGES.indexOf(stage);
  return STAGES.map((s, i) => {
    let st: StageStatus = fromEvents?.[s] ?? (current < 0 ? "pending" : i < current ? (s === "fix" && fixRounds === 0 ? "skipped" : "passed") : i === current ? "current" : "pending");
    if (i === current && st !== "failed") st = "current";
    if (i !== current && st === "current") st = i < current ? "passed" : "pending";
    if (state === "delivered") {
      if (st === "current") st = "passed";
      if (st === "pending") st = s === "fix" && fixRounds === 0 ? "skipped" : "passed";
    }
    // The engine ends the stage at work as failed when a run needs attention or stops for good.
    if ((state === "failed" || state === "discarded" || state === "needs_attention") && st === "current") st = "failed";
    return st;
  });
}

export function archStatus(state: RunState, gatesAtWork: boolean, verdict: boolean | null): ArchStatus {
  if (isWorking(state) && gatesAtWork) return "running";
  if (verdict === null) return "none";
  return verdict ? "passed" : "failed";
}

type Draft = Omit<FleetCluster, "position" | "queueIndex">;
type PlatformDraft = Omit<FleetPlatform, "position" | "radius">;

const byName = (a: { name: string; id: string }, b: { name: string; id: string }) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

// By age alone, so a run that fails or is discarded keeps its place.
function platformOrder(list: Draft[]): string[] {
  return [...list].sort((a, b) => a.createdAt - b.createdAt || a.runId.localeCompare(b.runId)).map((c) => c.runId);
}

function assemble(mode: FleetState["mode"], at: number, cursor: number | null, platformDrafts: PlatformDraft[], drafts: Draft[]): FleetState {
  const platformIds = new Set(platformDrafts.map((p) => p.id));
  const queued = drafts
    .filter((c) => c.state === "queued")
    .sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt || a.runId.localeCompare(b.runId));
  const queueIndex = new Map(queued.map((c, i) => [c.runId, i]));

  const delivered = drafts
    .filter((c) => c.state === "delivered" && at - c.changedAt <= FINAL_WINDOW_MS)
    .map((c) => ({ runId: c.runId, at: c.changedAt }))
    .sort((a, b) => b.at - a.at || a.runId.localeCompare(b.runId));
  const onPlatform = new Map<string, Draft[]>();
  for (const c of drafts) {
    if (c.state === "queued" || c.state === "delivered" || c.machineId === null || !platformIds.has(c.machineId)) continue;
    if (isFinal(c.state) && at - c.changedAt > FINAL_WINDOW_MS) continue;
    const list = onPlatform.get(c.machineId);
    if (list) list.push(c);
    else onPlatform.set(c.machineId, [c]);
  }
  for (const [id, list] of onPlatform) {
    const done = list.filter((c) => isFinal(c.state)).sort((a, b) => b.changedAt - a.changedAt);
    const drop = new Set(done.slice(FINAL_PER_MACHINE).map((c) => c.runId));
    if (drop.size > 0) onPlatform.set(id, list.filter((c) => !drop.has(c.runId)));
  }

  const sortedPlatforms = [...platformDrafts].sort(byName);
  const layout = layoutFleet({
    platforms: sortedPlatforms.map((p) => {
      const list = onPlatform.get(p.id) ?? [];
      return { id: p.id, clusters: platformOrder(list.filter((c) => !c.outside)), waiting: platformOrder(list.filter((c) => c.outside)) };
    }),
    queue: queued.map((c) => c.runId),
  });

  const platforms: FleetPlatform[] = sortedPlatforms.map((p) => {
    const place = layout.platforms.get(p.id);
    return { ...p, position: place?.position ?? [0, 0, 0], radius: place?.radius ?? 0 };
  });
  const clusters: FleetCluster[] = [];
  for (const c of drafts) {
    const position = layout.clusters.get(c.runId);
    if (!position) continue;
    clusters.push({ ...c, position, queueIndex: queueIndex.get(c.runId) ?? null });
  }
  const needs = drafts.filter((c) => needsYou(c.state)).length;
  return {
    mode,
    at,
    cursor,
    platforms,
    clusters,
    queue: queued.map((c) => c.runId),
    core: layout.core,
    exit: { position: layout.exit, runs: delivered },
    layout: layout.kind,
    extent: layout.extent,
    summary: {
      machines: platforms.length,
      machinesOnline: mode === "live" ? platforms.filter((p) => p.online).length : null,
      working: drafts.filter((c) => isWorking(c.state) && c.kind !== "terminal").length,
      terminals: drafts.filter((c) => isWorking(c.state) && c.kind === "terminal").length,
      needs,
      queued: queued.length,
    },
  };
}

const firstLine = (text: string) => (text.trim().split("\n", 1)[0] ?? "").trim();

export const foldTitle = (r: RunFold): string =>
  r.title ?? (r.prompt ? firstLine(r.prompt) : r.kind === "terminal" ? "terminal session" : `run ${r.id}`);

function draftFromFold(r: RunFold, at: number): Draft {
  const stages = r.kind === "ticket" ? stageStatuses(r.stage, r.state, r.stages, r.fixRounds) : null;
  return {
    runId: r.id,
    kind: r.kind,
    title: foldTitle(r),
    repo: r.repo,
    folder: r.kind === "terminal" ? r.folder : null,
    machineId: r.machineId,
    state: r.state,
    needsHuman: needsHumanOf(r.state),
    outside: r.outside,
    reason: r.reason,
    stage: r.stage,
    round: r.round,
    fixRounds: r.fixRounds,
    stages,
    arch: r.kind === "ticket" ? archStatus(r.state, r.gateRound !== null, r.verdict) : "none",
    tokens: sum(r.sessionTokens),
    costUsd: sum(r.sessionCost),
    activity: countSince(r.recent, at - ACTIVITY_WINDOW_MS, at),
    agents: r.agents.length,
    priority: 0,
    createdAt: r.firstAt,
    changedAt: r.changedAt,
    prState: null,
  };
}

/**
 * The fleet at a past moment, from the stored events of all runs alone. Machines are the ones the events
 * name; whether they were online is not recorded, so it stays unknown. Queue order is the order runs were
 * first seen: priority is not in the events.
 */
export type KnownMachine = { id: string; name: string };

// `machines`: platforms to draw even before their first event, so the ring keeps its place while the
// replay moves, with the names the live view knows.
export function stateFromFold(fold: FleetFold, at: number = fold.time, machines: readonly KnownMachine[] = []): FleetState {
  const names = new Map(machines.map((m) => [m.id, m.name]));
  const ids = new Set([...machines.map((m) => m.id), ...Object.keys(fold.machines)]);
  const platforms: PlatformDraft[] = [...ids].map((id) => ({
    id,
    name: names.get(id) ?? id,
    online: null,
    enabled: null,
    draining: null,
    slotsUsed: 0,
    slotLimit: null,
    sandbox: null,
  }));
  const used = new Map<string, number>();
  const drafts: Draft[] = [];
  for (const r of Object.values(fold.runs)) {
    const d = draftFromFold(r, at);
    if (!r.stateSeen && r.machineId !== null) d.state = "running";
    drafts.push(d);
    if (d.machineId !== null && d.kind !== "terminal" && HOLDING.has(d.state)) used.set(d.machineId, (used.get(d.machineId) ?? 0) + 1);
  }
  for (const p of platforms) p.slotsUsed = used.get(p.id) ?? 0;
  return assemble("replay", Number.isFinite(at) ? at : 0, fold.cursor, platforms, drafts);
}

export type ReplayPoint = { cursor: number } | { time: number };

export function replayFleet(events: readonly StoredEvent[], upTo: ReplayPoint, machines: readonly KnownMachine[] = []): FleetState {
  const fold = emptyFold();
  const sorted = [...events].sort((a, b) => a.cursor - b.cursor);
  for (const e of sorted) {
    if ("cursor" in upTo ? e.cursor > upTo.cursor : Math.max(Date.parse(e.envelope.ts) || fold.time, fold.time) > upTo.time) break;
    applyEvent(fold, e);
  }
  return stateFromFold(fold, "time" in upTo ? upTo.time : fold.time, machines);
}

const slotLimitOf = (m: Machine) => Math.min(m.capacity, m.slot_limit ?? Number.POSITIVE_INFINITY);

type CachedFold = { events: readonly FeedEvent[]; applied: number; last: FeedEvent | undefined; fold: FleetFold };

// The feed appends to the event list of a run, so the fold of a run can go on from where it stopped.
export type FoldCache = Map<string, CachedFold>;

function foldRun(runId: string, events: readonly FeedEvent[], cache: FoldCache | undefined): FleetFold {
  const hit = cache?.get(runId);
  if (hit && events.length >= hit.applied && (hit.applied === 0 || events[hit.applied - 1] === hit.last)) {
    for (let i = hit.applied; i < events.length; i++) {
      const e = events[i];
      if (e) applyEvent(hit.fold, e);
    }
    hit.events = events;
    hit.applied = events.length;
    hit.last = events[events.length - 1];
    return hit.fold;
  }
  const fold = emptyFold();
  for (const e of events) applyEvent(fold, e);
  cache?.set(runId, { events, applied: events.length, last: events[events.length - 1], fold });
  return fold;
}

/**
 * The fleet now, from the feed. The run and machine records are the truth; events, when the page has
 * them for a run, add what the records do not carry: the status of every stage, a gate round at work,
 * open subagents and recent activity.
 * `outside` keeps between calls which runs are drawn next to their platform: the record of a run that ended does not
 * say that it waited.
 */
export function buildFleetState(
  machines: readonly Machine[],
  runs: readonly Run[],
  perRunEvents: Readonly<Record<string, readonly FeedEvent[]>> = {},
  now: number = Date.now(),
  cache?: FoldCache,
  outside: Set<string> = new Set(),
): FleetState {
  const platforms: PlatformDraft[] = machines.map((m) => ({
    id: m.id,
    name: m.hostname || m.id,
    online: m.online,
    enabled: m.enabled,
    draining: m.draining,
    slotsUsed: runsHolding(m, runs).length,
    slotLimit: slotLimitOf(m),
    sandbox: m.sandbox ?? "none",
  }));
  const drafts: Draft[] = runs.map((run) => {
    const events = perRunEvents[run.id];
    const f = events && events.length > 0 ? foldRun(run.id, events, cache).runs[run.id] : undefined;
    if (isOutside(run.state, outside.has(run.id) || f?.outside === true)) outside.add(run.id);
    else outside.delete(run.id);
    const kind = run.kind;
    const stage = run.stage ?? f?.stage ?? null;
    const fixRounds = Math.max(run.fix_rounds ?? 0, f?.fixRounds ?? 0);
    const verdict = run.gates_checked === "none" ? null : (run.gates_passed ?? f?.verdict ?? null);
    const usageTokens = run.usage ? tokensOf(run.usage) : null;
    const title =
      kind === "ticket"
        ? run.ticket
          ? `${ticketLabel(run.ticket)}${run.ticket_title ? ` ${run.ticket_title}` : ""}`
          : (f?.title ?? `ticket run ${run.id}`)
        : firstLine(run.prompt ?? f?.prompt ?? "") || (kind === "terminal" ? `terminal session in ${run.repo}` : `run ${run.id}`);
    const changed = Date.parse(waitsSince(run));
    const created = Date.parse(run.created_at);
    return {
      runId: run.id,
      kind,
      title,
      repo: run.repo,
      folder: kind === "terminal" ? (run.cwd ?? f?.folder ?? null) : null,
      machineId: run.machine_id,
      state: run.state,
      needsHuman: needsHumanOf(run.state),
      outside: outside.has(run.id),
      reason: run.attention_reason ?? run.queued_reason ?? f?.reason ?? null,
      stage,
      round: f?.stage === stage ? (f?.round ?? null) : null,
      fixRounds,
      stages: kind === "ticket" ? stageStatuses(stage, run.state, f?.stages ?? null, fixRounds) : null,
      // Without events the stage says whether a gate round is at work; with them, the round itself does.
      arch: kind === "ticket" ? archStatus(run.state, run.stage === "gates" && (f === undefined || f.gateRound !== null), verdict) : "none",
      tokens: usageTokens ?? (f ? sum(f.sessionTokens) : null),
      costUsd: run.usage?.cost_usd_estimate ?? (f ? sum(f.sessionCost) : null),
      activity: f ? countSince(f.recent, now - ACTIVITY_WINDOW_MS, now) : null,
      agents: f ? f.agents.length : 0,
      priority: run.priority,
      createdAt: Number.isFinite(created) ? created : 0,
      changedAt: Number.isFinite(changed) ? changed : 0,
      prState: run.pr_state ?? null,
    };
  });
  return assemble("live", now, null, platforms, drafts);
}
