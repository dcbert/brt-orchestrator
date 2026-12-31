import { z } from "zod";
import { originMayWrite, type EventEnvelope } from "../wire/events.ts";
import { Usage } from "../models.ts";
import { Stage } from "./pipeline.ts";

// Numbers about where a run spent its tokens and its time, built from its stored events only. No text of a session
// is in them: no prompt, no answer, no tool input or output.

export const ToolCount = z.object({
  name: z.string(),
  calls: z.number().int().nonnegative(),
  // Calls whose tool.finished has is_error, without the calls the policy denied.
  errors: z.number().int().nonnegative(),
  denied: z.number().int().nonnegative(),
});
export type ToolCount = z.infer<typeof ToolCount>;

export const StageStats = z.object({
  // null: work outside a stage of the pipeline (prompt and terminal runs).
  stage: Stage.nullable(),
  // How often the stage started (fix and gate rounds count one each).
  rounds: z.number().int().nonnegative(),
  // Time between stage.started and stage.ended, summed over the rounds. A stage that is still open counts up to `now`
  // or to the last orchestrator event of the run. Absent for work outside a stage, and for a stage of a session.started with no
  // stage.started (a terminal or older run).
  wall_ms: z.number().int().nonnegative().optional(),
  // true: the stage has not ended.
  open: z.literal(true).optional(),
  // Tokens and cost estimate of the sessions while they worked in this stage, subagents included.
  usage: Usage.optional(),
  // cache_read_tokens / (input_tokens + cache_read_tokens + cache_creation_tokens). Absent: no input tokens.
  cache_hit_rate: z.number().min(0).max(1).optional(),
  turns: z.number().int().nonnegative(),
  // Sum of duration_ms of the turns of this stage, as Claude Code reports it.
  turn_ms: z.number().int().nonnegative(),
  tools: z.array(ToolCount),
});
export type StageStats = z.infer<typeof StageStats>;

export const RunStats = z.object({
  // In the order the stages first started; work outside a stage comes first.
  stages: z.array(StageStats),
  usage: Usage.optional(),
  cache_hit_rate: z.number().min(0).max(1).optional(),
  turns: z.number().int().nonnegative(),
  turn_ms: z.number().int().nonnegative(),
  // Every tool of the run, the most called first.
  tools: z.array(ToolCount),
});
export type RunStats = z.infer<typeof RunStats>;

type Key = Stage | null;

interface Acc {
  stage: Key;
  rounds: number;
  wall_ms: number;
  openSince: number | null;
  usage: Usage | undefined;
  turns: number;
  turn_ms: number;
  tools: Map<string, ToolCount>;
}

function addUsage(total: Usage | undefined, part: Usage): Usage {
  const sum: Usage = {
    input_tokens: (total?.input_tokens ?? 0) + part.input_tokens,
    output_tokens: (total?.output_tokens ?? 0) + part.output_tokens,
    cache_read_tokens: (total?.cache_read_tokens ?? 0) + part.cache_read_tokens,
    cache_creation_tokens: (total?.cache_creation_tokens ?? 0) + part.cache_creation_tokens,
  };
  if (total?.cost_usd_estimate !== undefined || part.cost_usd_estimate !== undefined) {
    sum.cost_usd_estimate = (total?.cost_usd_estimate ?? 0) + (part.cost_usd_estimate ?? 0);
  }
  if (total?.incomplete === true || part.incomplete === true) sum.incomplete = true;
  return sum;
}

// usage.updated carries a running total per session: the part since the last one.
function usageSince(now: Usage, before: Usage | undefined): Usage {
  const part: Usage = {
    input_tokens: Math.max(0, now.input_tokens - (before?.input_tokens ?? 0)),
    output_tokens: Math.max(0, now.output_tokens - (before?.output_tokens ?? 0)),
    cache_read_tokens: Math.max(0, now.cache_read_tokens - (before?.cache_read_tokens ?? 0)),
    cache_creation_tokens: Math.max(0, now.cache_creation_tokens - (before?.cache_creation_tokens ?? 0)),
  };
  if (now.cost_usd_estimate !== undefined) part.cost_usd_estimate = Math.max(0, now.cost_usd_estimate - (before?.cost_usd_estimate ?? 0));
  if (now.incomplete === true) part.incomplete = true;
  return part;
}

export function cacheHitRate(usage: Usage | undefined): number | undefined {
  if (usage === undefined) return undefined;
  const input = usage.input_tokens + usage.cache_read_tokens + usage.cache_creation_tokens;
  return input > 0 ? usage.cache_read_tokens / input : undefined;
}

const byCalls = (a: ToolCount, b: ToolCount): number => b.calls - a.calls || b.denied - a.denied || a.name.localeCompare(b.name);

function tool(tools: Map<string, ToolCount>, name: string): ToolCount {
  let count = tools.get(name);
  if (count === undefined) {
    count = { name, calls: 0, errors: 0, denied: 0 };
    tools.set(name, count);
  }
  return count;
}

// Statistics of one run from its events, in stored order. Tokens, turns and tool calls go to the stage that was open
// when the runner reported them, if their session works in it (the implement session in implement and fix, a review
// session in review). Else they go to the last stage of their session (the implement session can work while the gates
// or the review run, for a message of a person), else to
// the stage of its session.started (a session can end after the orchestrator closed its stage, as when a run is
// stopped). `now` (ms) ends a stage that is still open; without it the last orchestrator event of the run does, as
// runner events carry the clock of another machine.
export function runStats(events: Iterable<Pick<EventEnvelope, "origin" | "session_id" | "ts" | "event">>, now?: number): RunStats {
  const stages = new Map<Key, Acc>();
  const acc = (stage: Key): Acc => {
    let entry = stages.get(stage);
    if (entry === undefined) {
      entry = { stage, rounds: 0, wall_ms: 0, openSince: null, usage: undefined, turns: 0, turn_ms: 0, tools: new Map() };
      stages.set(stage, entry);
    }
    return entry;
  };
  let open: Stage | null = null;
  let last = Number.NaN;
  const sessionStage = new Map<string, Key>();
  const sessionKind = new Map<string, Stage | undefined>();
  const sessionUsage = new Map<string, Usage>();
  const toolOf = new Map<string, { stage: Key; name: string }>();
  const deniedIds = new Set<string>();

  const stageOfSession = (sid: string | null): Key => {
    if (open !== null && worksIn(sid === null ? undefined : sessionKind.get(sid), open)) {
      if (sid !== null) sessionStage.set(sid, open);
      return open;
    }
    return sid === null ? null : (sessionStage.get(sid) ?? null);
  };

  for (const envelope of events) {
    if (!originMayWrite(envelope)) continue;
    const ts = Date.parse(envelope.ts);
    if (envelope.origin === "orchestrator" && Number.isFinite(ts) && !(ts < last)) last = ts;
    const event = envelope.event;
    const sid = envelope.session_id;
    switch (event.type) {
      case "stage.started": {
        if (open !== null) closeStage(acc(open), ts);
        const entry = acc(event.stage);
        entry.rounds += 1;
        entry.openSince = Number.isFinite(ts) ? ts : null;
        open = event.stage;
        break;
      }
      case "stage.ended":
        closeStage(acc(event.stage), ts);
        if (open === event.stage) open = null;
        break;
      case "session.started":
        if (sid !== null && !sessionKind.has(sid)) {
          sessionKind.set(sid, event.stage);
          sessionStage.set(sid, open !== null && worksIn(event.stage, open) ? open : (event.stage ?? null));
        }
        break;
      case "usage.updated": {
        if (sid === null) break;
        const part = usageSince(event.usage, sessionUsage.get(sid));
        sessionUsage.set(sid, event.usage);
        const entry = acc(stageOfSession(sid));
        entry.usage = addUsage(entry.usage, part);
        break;
      }
      case "turn.ended": {
        const entry = acc(stageOfSession(sid));
        entry.turns += 1;
        entry.turn_ms += event.duration_ms ?? 0;
        break;
      }
      case "tool.started": {
        const stage = stageOfSession(sid);
        tool(acc(stage).tools, event.name).calls += 1;
        toolOf.set(event.tool_use_id, { stage, name: event.name });
        break;
      }
      case "tool.finished": {
        const call = toolOf.get(event.tool_use_id);
        if (call !== undefined && event.is_error && !deniedIds.has(event.tool_use_id)) tool(acc(call.stage).tools, call.name).errors += 1;
        break;
      }
      case "policy.denied": {
        const call = event.tool_use_id === undefined ? undefined : toolOf.get(event.tool_use_id);
        if (event.tool_use_id !== undefined) deniedIds.add(event.tool_use_id);
        tool(acc(call?.stage ?? stageOfSession(sid)).tools, call?.name ?? event.name).denied += 1;
        break;
      }
      default:
        break;
    }
  }

  const end = now ?? last;
  const result: RunStats = { stages: [], turns: 0, turn_ms: 0, tools: [] };
  const all = new Map<string, ToolCount>();
  const ordered = [...stages.values()].sort((a, b) => (a.stage === null ? -1 : b.stage === null ? 1 : 0));
  for (const entry of ordered) {
    const tools = [...entry.tools.values()].sort(byCalls);
    if (entry.stage === null && entry.rounds === 0 && entry.usage === undefined && entry.turns === 0 && tools.length === 0) continue;
    const stats: StageStats = { stage: entry.stage, rounds: entry.rounds, turns: entry.turns, turn_ms: Math.round(entry.turn_ms), tools };
    if (entry.stage !== null && entry.rounds > 0) {
      const running = entry.openSince !== null && Number.isFinite(end) ? Math.max(0, end - entry.openSince) : 0;
      stats.wall_ms = Math.round(entry.wall_ms + running);
      if (entry.openSince !== null) stats.open = true;
    }
    if (entry.usage !== undefined) {
      stats.usage = entry.usage;
      const rate = cacheHitRate(entry.usage);
      if (rate !== undefined) stats.cache_hit_rate = rate;
      result.usage = addUsage(result.usage, entry.usage);
    }
    result.turns += stats.turns;
    result.turn_ms += stats.turn_ms;
    for (const t of tools) {
      const sum = tool(all, t.name);
      sum.calls += t.calls;
      sum.errors += t.errors;
      sum.denied += t.denied;
    }
    result.stages.push(stats);
  }
  result.tools = [...all.values()].sort(byCalls);
  const rate = cacheHitRate(result.usage);
  if (rate !== undefined) result.cache_hit_rate = rate;
  return result;
}

// A session without a stage (prompt and terminal runs, older runners) works in whatever stage is open.
function worksIn(kind: Stage | undefined, open: Stage): boolean {
  if (kind === undefined) return true;
  return kind === "implement" ? open === "implement" || open === "fix" : kind === open;
}

function closeStage(entry: Acc, ts: number): void {
  if (entry.openSince !== null && Number.isFinite(ts)) entry.wall_ms += Math.max(0, ts - entry.openSince);
  entry.openSince = null;
}
