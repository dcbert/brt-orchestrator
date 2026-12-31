import {
  FINAL_RUN_STATES,
  MEMORY_STATS_WEEKS,
  MemoryKind,
  memoryEnabled,
  type MemoryComparison,
  type MemoryMarks,
  type MemoryMeasure,
  type MemoryNumbers,
  type MemoryRunGroup,
  type MemoryScope,
  type MemoryStats,
  type MemoryStatsWeek,
  type RunState,
  type Settings,
} from "@brt/protocol";
import { HttpError } from "../http-error.ts";
import type { MemoryStatsEvent, MemoryStatsLine, Store } from "../store/store.ts";

// What the numbers need of one run, folded from its orchestrator events.
export type RunMemoryFacts = {
  // The first implement stage: the moment the switch decides whether the run gets notes. undefined: no work yet.
  started: number | undefined;
  // The last stage that builds a prompt with notes (implement, review).
  last_prompt: number;
  gated: boolean;
  fix_rounds: number;
  judged: boolean;
  request_changes: number;
  reviewed: boolean;
  review_blockers: number;
  // What gave the run notes: its prompts, and the answers to its memory queries (tool).
  prompts: { at: number; chars: number; node_ids: string[]; tool: boolean }[];
  // The node ids that a report or a review of the run names, also of nodes the run did not get.
  mentioned: string[];
};

export type RunRow = { id: string; state: RunState; facts: RunMemoryFacts };

export function runMemoryFacts(events: readonly MemoryStatsEvent[]): RunMemoryFacts {
  const facts: RunMemoryFacts = { started: undefined, last_prompt: 0, gated: false, fix_rounds: 0, judged: false, request_changes: 0, reviewed: false, review_blockers: 0, prompts: [], mentioned: [] };
  const mentioned = new Set<string>();
  let lastEnded: string | null = null;
  for (const event of events) {
    if (event.text !== null) for (const id of event.text.match(/mem_[a-z0-9]{20}/g) ?? []) mentioned.add(id);
    switch (event.type) {
      case "stage.started":
        if (event.stage === "implement" || event.stage === "review") facts.last_prompt = Date.parse(event.ts);
        if (event.stage === "implement") facts.started ??= Date.parse(event.ts);
        // The same rule as facts.ts: a fix after a review answers its blockers, not a gate.
        if (event.stage === "fix" && lastEnded !== "review") facts.fix_rounds += 1;
        break;
      case "stage.ended":
        lastEnded = event.stage;
        break;
      case "gates.verdict":
        facts.gated = true;
        break;
      case "evaluation.recorded":
        if (event.detail === "approve" || event.detail === "request_changes" || event.detail === "discard") facts.judged = true;
        if (event.detail === "request_changes") facts.request_changes += 1;
        break;
      case "review.parsed":
        if (typeof event.items === "number") {
          facts.reviewed = true;
          facts.review_blockers += event.items;
        }
        break;
      case "memory.served":
        if (event.items !== null && event.items !== "[]") facts.prompts.push({ at: Date.parse(event.ts), chars: event.chars ?? 0, node_ids: JSON.parse(String(event.items)) as string[], tool: event.detail === "tool" });
        break;
      default:
        break;
    }
  }
  facts.mentioned = [...mentioned];
  return facts;
}

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

// Monday 00:00 UTC of the week of a time. Day 0 of the epoch was a Thursday.
export function weekStart(ms: number): number {
  const day = Math.floor(ms / DAY_MS);
  return (day - ((day + 3) % 7)) * DAY_MS;
}

type Switch = { at: number; on: boolean };
type GroupName = "before" | "on" | "off_again" | "changed_during" | "notes_while_off";
type WorkedRun = RunRow & { facts: { started: number } };

const switchAt = (at: number, switches: readonly Switch[]): Switch | undefined => switches.findLast((s) => s.at <= at);

// The group of a run by the switch at its start. The last two groups are not compared: the switch changed between the
// first implement stage and the last stage that builds a prompt with notes, so the run did one part of the work with
// memory and one without; or the run got notes although memory was off here (a workspace run gets those of its repos).
function groupOf(facts: WorkedRun["facts"], switches: readonly Switch[]): GroupName {
  if (switches.some((s) => s.at > facts.started && s.at <= facts.last_prompt)) return "changed_during";
  const last = switchAt(facts.started, switches);
  if (last?.on === true) return "on";
  if (facts.prompts.length > 0) return "notes_while_off";
  return last === undefined ? "before" : "off_again";
}

// When memory was first switched on, or undefined when the log cannot be trusted for it. The switch is saved before its
// log line: when a crash lost a line, the last line and the switch disagree, or two lines in a row say the same.
function firstSwitchOn(switches: readonly Switch[], enabled: boolean): number | undefined {
  const [first] = switches;
  if (first?.on !== true || switches.at(-1)?.on !== enabled) return undefined;
  return switches.some((s, i) => s.on === switches[i - 1]?.on) ? undefined : first.at;
}

const measure = (counts: readonly (number | undefined)[]): MemoryMeasure => {
  const known = counts.filter((n) => n !== undefined);
  return { runs: known.length, hit: known.filter((n) => n > 0).length, total: known.reduce((sum, n) => sum + n, 0) };
};

function runGroup(runs: readonly RunRow[]): MemoryRunGroup {
  const done = runs.filter((r) => FINAL_RUN_STATES.has(r.state));
  const inState = (state: RunState): number => done.filter((r) => r.state === state).length;
  const starts = done.map((r) => r.facts.started ?? 0);
  const group: MemoryRunGroup = {
    runs: done.length,
    delivered: inState("delivered"),
    discarded: inState("discarded"),
    failed: inState("failed"),
    open: runs.length - done.length,
    got_notes: done.filter((r) => r.facts.prompts.length > 0).length,
    fix_rounds: measure(done.map((r) => (r.facts.gated ? r.facts.fix_rounds : undefined))),
    request_changes: measure(done.map((r) => (r.facts.judged ? r.facts.request_changes : undefined))),
    review_blockers: measure(done.map((r) => (r.facts.reviewed ? r.facts.review_blockers : undefined))),
  };
  if (starts.length > 0) {
    group.first_at = new Date(starts.reduce((a, b) => Math.min(a, b))).toISOString();
    group.last_at = new Date(starts.reduce((a, b) => Math.max(a, b))).toISOString();
  }
  return group;
}

export type StatsInput = {
  enabled: boolean;
  now: number;
  lines: readonly MemoryStatsLine[];
  // The marks of every scope; only those of `runs` count.
  marks: readonly MemoryStatsLine[];
  // Every run that got a note of the scope, also runs of another scope.
  served_runs: readonly string[];
  runs: readonly RunRow[];
  nodes: { active: number; retired: number };
};

// Pure: the numbers of one repo or workspace.
export function memoryStats(input: StatsInput): MemoryStats {
  const { lines, now } = input;
  const switches: Switch[] = lines.flatMap((l) => (l.action === "switched_on" || l.action === "switched_off" ? [{ at: Date.parse(l.at), on: l.action === "switched_on" }] : []));
  const out: MemoryStats = { enabled: input.enabled, at: new Date(now).toISOString(), switches: switches.map((s) => ({ at: new Date(s.at).toISOString(), on: s.on })) };
  const first = lines[0];
  if (first === undefined) return out;
  const since = Date.parse(first.at);
  const firstOn = firstSwitchOn(switches, input.enabled);

  const worked = input.runs.filter((r): r is WorkedRun => r.facts.started !== undefined);
  const groups: Record<GroupName, RunRow[]> = { before: [], on: [], off_again: [], changed_during: [], notes_while_off: [] };
  for (const run of worked) groups[groupOf(run.facts, switches)].push(run);
  // A workspace run can have notes of its repos from before the workspace had a log line: only prompts from `since` on.
  const gotNotes = worked.flatMap((run) => {
    const prompts = run.facts.prompts.filter((p) => p.at >= since);
    return prompts.length === 0 ? [] : [{ run, prompts, node_ids: [...new Set(prompts.flatMap((p) => p.node_ids))] }];
  });
  const inPrompts = gotNotes.flatMap((g) => g.prompts.filter((p) => !p.tool));
  const withNotes = new Set(gotNotes.map((g) => g.run.id));

  const created = lines.filter((l) => l.action === "created" || l.action === "accepted");
  const byKind: MemoryNumbers["recorded"]["by_kind"] = {};
  for (const line of created) {
    const kind = MemoryKind.safeParse(line.kind);
    if (kind.success) byKind[kind.data] = (byKind[kind.data] ?? 0) + 1;
  }
  const ways = { remember: created.filter((l) => l.way === "remember").length, by_hand: created.filter((l) => l.way === "by_hand").length };
  const suggestion = created.filter((l) => l.action === "accepted").length;
  const repeats = lines.filter((l) => l.action === "repeat");
  // A mark counts only for a note that is in the base: the run can also have notes from before `since`.
  const shown = new Set(gotNotes.flatMap((g) => g.node_ids.map((id) => `${id} ${g.run.id}`)));
  const marks = new Map<string, MemoryStatsLine>();
  for (const line of input.marks) if (shown.has(`${line.node_id} ${line.run_id}`)) marks.set(`${line.node_id} ${line.run_id}`, line);
  const useful = [...marks.values()].filter((l) => l.action === "marked_useful");
  const wrong = [...marks.values()].filter((l) => l.action === "marked_wrong");

  const weeks: MemoryStatsWeek[] = [];
  const lastWeek = weekStart(now);
  const inWeek = (start: number) => (at: number): boolean => at >= start && at < start + WEEK_MS;
  for (let start = Math.max(weekStart(since), lastWeek - (MEMORY_STATS_WEEKS - 1) * WEEK_MS); start <= lastWeek; start += WEEK_MS) {
    const within = inWeek(start);
    const count = (list: readonly MemoryStatsLine[]): number => list.filter((l) => within(Date.parse(l.at))).length;
    const started = worked.filter((r) => r.facts.started >= since && within(r.facts.started));
    weeks.push({
      start: new Date(start).toISOString(),
      runs: started.length,
      runs_with_notes: started.filter((r) => withNotes.has(r.id)).length,
      recorded: count(created),
      repeats: count(repeats),
      marked_useful: count(useful),
      marked_wrong: count(wrong),
    });
  }

  const own = new Set(input.runs.map((r) => r.id));
  const named = gotNotes.map((g) => g.node_ids.filter((id) => g.run.facts.mentioned.includes(id)));
  const numbers: MemoryNumbers = {
    since: new Date(since).toISOString(),
    recorded: {
      nodes: created.length,
      by_kind: byKind,
      by_way: { ...ways, ...(suggestion > 0 ? { suggestion } : {}), unknown: created.length - ways.remember - ways.by_hand - suggestion },
      repeats: repeats.length,
      ...input.nodes,
      deleted: lines.filter((l) => l.action === "deleted").length,
    },
    served: {
      runs: gotNotes.length,
      prompts: inPrompts.length,
      chars: inPrompts.reduce((sum, p) => sum + p.chars, 0),
      nodes: new Set(gotNotes.flatMap((g) => g.node_ids)).size,
      other_runs: input.served_runs.filter((id) => !own.has(id)).length,
    },
    named: { runs: named.filter((ids) => ids.length > 0).length, nodes: new Set(named.flat()).size },
    marks: { shown: shown.size, useful: useful.length, wrong: wrong.length },
    weeks,
  };
  if (firstOn !== undefined) {
    const startedOn = worked.filter((r) => switchAt(r.facts.started, switches)?.on === true);
    numbers.with_memory = { runs: startedOn.length, got_notes: startedOn.filter((r) => withNotes.has(r.id)).length };
    const comparison: MemoryComparison = { switched_on_at: new Date(firstOn).toISOString(), before: runGroup(groups.before), on: runGroup(groups.on), changed_during: groups.changed_during.length, notes_while_off: groups.notes_while_off.length };
    if (switches.some((s) => !s.on)) comparison.off_again = runGroup(groups.off_again);
    numbers.comparison = comparison;
  }
  out.numbers = numbers;
  return out;
}

const PART = 100;

export class MemoryUse {
  readonly #store: Store;
  readonly #settings: () => Settings;
  // Finished runs do not change: only the first read of a run costs its events. updated_at guards a run that works again.
  readonly #finished = new Map<string, { updated_at: string; facts: RunMemoryFacts }>();

  constructor(store: Store, settings: () => Settings) {
    this.#store = store;
    this.#settings = settings;
  }

  // The store is synchronous, so the first read of thousands of runs would hold up the server for a second. It reads
  // them in small parts and lets other work go in between; the count after it finds nearly every run already read.
  async statsInParts(scope: MemoryScope): Promise<MemoryStats> {
    if (this.#store.memoryStatsLines(scope).length > 0) {
      const runs = this.#store.memoryStatsRuns(scope).filter((r) => FINAL_RUN_STATES.has(r.state) && this.#finished.get(r.id)?.updated_at !== r.updated_at);
      for (let i = 0; i < runs.length; i += PART) {
        for (const run of runs.slice(i, i + PART)) this.#facts(run);
        await new Promise((done) => setImmediate(done));
      }
    }
    return this.stats(scope);
  }

  stats(scope: MemoryScope, now = Date.now()): MemoryStats {
    const enabled = memoryEnabled(this.#settings().memory, scope);
    const lines = this.#store.memoryStatsLines(scope);
    if (lines.length === 0) return memoryStats({ enabled, now, lines, marks: [], served_runs: [], runs: [], nodes: { active: 0, retired: 0 } });
    const count = (status: "active" | "retired"): number => this.#store.listMemoryNodes(scope, { status, kinds: [], limit: 1, offset: 0 }).total;
    const runs = this.#store.memoryStatsRuns(scope).map((run): RunRow => ({ id: run.id, state: run.state, facts: this.#facts(run) }));
    return memoryStats({ enabled, now, lines, marks: this.#store.memoryStatsMarks(), served_runs: this.#store.memoryServedRuns(scope), runs, nodes: { active: count("active"), retired: count("retired") } });
  }

  #facts(run: { id: string; state: RunState; updated_at: string }): RunMemoryFacts {
    const known = this.#finished.get(run.id);
    if (known?.updated_at === run.updated_at) return known.facts;
    const facts = runMemoryFacts(this.#store.memoryStatsEvents(run.id));
    if (FINAL_RUN_STATES.has(run.state)) this.#finished.set(run.id, { updated_at: run.updated_at, facts });
    else this.#finished.delete(run.id);
    return facts;
  }

  marks(runId: string): MemoryMarks {
    this.#requireRun(runId);
    const marks: MemoryMarks["marks"] = {};
    for (const id of new Set(runMemoryFacts(this.#store.memoryStatsEvents(runId)).prompts.flatMap((p) => p.node_ids))) {
      const mark = this.#store.memoryMark(id, runId);
      if (mark !== null) marks[id] = mark;
    }
    return { marks };
  }

  #requireRun(runId: string): void {
    if (this.#store.getRun(runId)?.kind !== "ticket") throw new HttpError(404, `no ticket run ${runId}`);
  }
}
