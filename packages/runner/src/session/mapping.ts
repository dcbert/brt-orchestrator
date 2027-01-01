import { claudeLoginFix, isMemoryTool, memoryAnswerInHistory, type Event, type Usage } from "@brt/protocol";
import { POLICY_DENIED, RESUMED, RESUME_FAILED, type DriverMessage } from "@brt/testkit";

export const MAX_TOOL_OUTPUT = 20_000;

const AGENT_TOOLS = new Set(["Agent", "Task"]);

// agent_id is the envelope agent id: null for the main agent of the session.
export interface MappedEvent {
  agent_id: string | null;
  event: Event;
}

// What the runner needs of the mapper of a session, whatever agent it runs.
export interface EventMapper {
  session_id: string | null;
  claude_code_version?: string | undefined;
  markInterrupted(): void;
  map(message: DriverMessage): MappedEvent[];
  cutTurnUsage(): Usage | null;
  flushHeld(): MappedEvent[];
}

interface AgentCall {
  input: Record<string, unknown>;
  caller: string | null;
}

interface AgentNode {
  tool_use_id: string;
  backgrounded: boolean;
  ended: boolean;
}

type Block = Record<string, unknown>;

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const blocks = (value: unknown): Block[] => (Array.isArray(value) ? value.filter((b) => b && typeof b === "object") : []);

// The sends whose turn is still open after a result, oldest first. Claude Code can fold a queued send into
// the running turn, so one result can answer several sends. It names them by uuid; the queue is first in,
// first out, so a send older than the newest one named was consumed too. Without uuids the result answers
// one send. queued_turn_count does not help: Claude Code 2.1.346 reports 0 also with sends still queued.
export function openAfterResult(open: readonly string[], result: DriverMessage): string[] {
  const named = Array.isArray(result.user_message_uuids)
    ? result.user_message_uuids.filter((u): u is string => typeof u === "string")
    : typeof result.user_message_uuid === "string"
      ? [result.user_message_uuid]
      : [];
  const newest = open.findLastIndex((uuid) => named.includes(uuid));
  return open.slice(newest >= 0 ? newest + 1 : 1);
}

// Calls that an interrupt stopped. Claude Code marks them in tool_result_meta.
function interruptedCalls(message: DriverMessage): Set<string> {
  const ids = new Set<string>();
  for (const item of blocks(message.tool_result_meta)) {
    const id = str(item.id);
    if (id && (item.call_ended === "stopped_during_run" || item.non_execution_kind === "user-rejected")) ids.add(id);
  }
  return ids;
}

export function toolOutputText(content: unknown): { output: string; truncated: boolean } {
  let text: string;
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    text = blocks(content)
      .map((block) => (block.type === "text" ? (str(block.text) ?? "") : JSON.stringify(block)))
      .join("\n");
  } else if (content === undefined || content === null) text = "";
  else text = JSON.stringify(content);
  if (text.length <= MAX_TOOL_OUTPUT) return { output: text, truncated: false };
  return { output: text.slice(0, MAX_TOOL_OUTPUT), truncated: true };
}

function turnOutcome(message: DriverMessage, interrupted: boolean): Extract<Event, { type: "turn.ended" }>["outcome"] {
  switch (message.subtype) {
    case "success":
      return message.is_error === true ? "error" : "success";
    case "error_max_turns":
      return "max_turns";
    case "error_max_budget_usd":
      return "budget_exceeded";
    default:
      return interrupted ? "interrupted" : "error";
  }
}

export const resumeFailedText = (reason: string): string => `the earlier conversation could not be loaded (${reason.slice(0, 200)}): the new session starts without it, with the full instruction`;

// modelUsage and total_cost_usd are running totals over the whole streaming session, subagents included.
function cumulativeUsage(message: DriverMessage): Usage {
  const usage: Usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 };
  for (const model of Object.values(obj(message.modelUsage))) {
    const m = obj(model);
    usage.input_tokens += num(m.inputTokens);
    usage.output_tokens += num(m.outputTokens);
    usage.cache_read_tokens += num(m.cacheReadInputTokens);
    usage.cache_creation_tokens += num(m.cacheCreationInputTokens);
  }
  if (typeof message.total_cost_usd === "number") usage.cost_usd_estimate = message.total_cost_usd;
  return usage;
}

function usageDelta(now: Usage, before: Usage | null): Usage {
  if (!before) return now;
  const delta: Usage = {
    input_tokens: Math.max(0, now.input_tokens - before.input_tokens),
    output_tokens: Math.max(0, now.output_tokens - before.output_tokens),
    cache_read_tokens: Math.max(0, now.cache_read_tokens - before.cache_read_tokens),
    cache_creation_tokens: Math.max(0, now.cache_creation_tokens - before.cache_creation_tokens),
  };
  if (now.cost_usd_estimate !== undefined) {
    delta.cost_usd_estimate = Math.max(0, now.cost_usd_estimate - (before.cost_usd_estimate ?? 0));
  }
  return delta;
}

export const claudeLoginProblem = (env: Record<string, string | undefined>): string => `Claude Code on the worker has no login, or its login was not accepted. ${claudeLoginFix(env)}`;

// Only Claude Code writes the result of a turn that is marked as an error, so its text is not text of the agent.
const saysNotLoggedIn = (message: DriverMessage): boolean => message.is_error === true && (str(message.result)?.startsWith("Not logged in · Please run /login") ?? false);

// Turns raw SDK messages of one session into protocol events. One instance per session: it keeps the subagent tree.
export class SessionMapper implements EventMapper {
  session_id: string | null = null;
  claude_code_version: string | undefined;
  private started = false;
  private interrupted = false;
  private loginRefused = false;
  private readonly env: Record<string, string | undefined>;

  constructor(env: Record<string, string | undefined> = process.env) {
    this.env = env;
  }

  private lastUsage: Usage | null = null;
  // What a resumed session carries over: every result counts it again, so it is taken off.
  private carried: Usage | null = null;
  // Usage of each model call since the last result, by message id. Claude Code repeats a message once per content
  // block, with the same usage. A message without id counts once per distinct usage.
  private openCalls = new Map<string, Usage>();
  private calls = new Map<string, AgentCall>();
  private agentByToolUse = new Map<string, string>();
  private agents = new Map<string, AgentNode>();
  private toolUses = new Map<string, string | null>();
  private memoryCalls = new Set<string>();
  // The hook can answer before the SDK hands over the assistant message that holds the call. The denial then
  // takes the agent of that call, not the agent the hook reported.
  private heldDenials = new Map<string, MappedEvent>();

  markInterrupted(): void {
    this.interrupted = true;
  }

  map(message: DriverMessage): MappedEvent[] {
    if (!this.session_id && typeof message.session_id === "string") this.session_id = message.session_id;
    switch (message.type) {
      case "system":
        return this.system(message);
      case "assistant":
        return this.assistant(message);
      case "user":
        return this.user(message);
      case "result":
        return this.result(message);
      case POLICY_DENIED:
        return this.denied(message);
      case RESUMED:
        this.carried = cumulativeUsage(message);
        return [];
      case RESUME_FAILED:
        this.carried = null;
        return [{ agent_id: null, event: { type: "log", level: "warn", message: resumeFailedText(str(message.reason) ?? "no reason given") } }];
      default:
        return [];
    }
  }

  private system(message: DriverMessage): MappedEvent[] {
    if (message.subtype === "init") {
      if (this.started) return [];
      this.started = true;
      this.claude_code_version = str(message.claude_code_version);
      const event: Event = {
        type: "session.started",
        model: str(message.model) ?? "unknown",
        cwd: str(message.cwd) ?? "",
        permission_mode: str(message.permissionMode) ?? "unknown",
      };
      if (this.claude_code_version) event.claude_code_version = this.claude_code_version;
      return [{ agent_id: null, event }];
    }
    if (message.subtype === "task_started") {
      const toolUseId = str(message.tool_use_id);
      const call = toolUseId ? this.calls.get(toolUseId) : undefined;
      const taskId = str(message.task_id);
      if (!toolUseId || !taskId || (!call && !message.subagent_type)) return [];
      const parent = str(message.parent_task_id) ?? call?.caller ?? null;
      return this.startAgent(taskId, toolUseId, parent, {
        agent_type: str(message.subagent_type) ?? str(call?.input.subagent_type),
        description: str(message.description) ?? str(call?.input.description),
        prompt: str(message.prompt) ?? str(call?.input.prompt),
        backgrounded: message.is_backgrounded === true,
      });
    }
    if (message.subtype === "task_notification") {
      const agentId = str(message.task_id);
      const status = message.status;
      if (!agentId || (status !== "completed" && status !== "failed" && status !== "stopped")) return [];
      const usage = obj(message.usage);
      // The summary of a stopped task is its description, not a message of the subagent.
      return this.endAgent(agentId, status, status === "stopped" ? undefined : str(message.summary), {
        tool_uses: usage.tool_uses,
        duration_ms: usage.duration_ms,
        context_tokens: usage.total_tokens,
      });
    }
    return [];
  }

  private startAgent(
    agentId: string,
    toolUseId: string,
    parent: string | null,
    info: { agent_type: string | undefined; description: string | undefined; prompt: string | undefined; backgrounded: boolean },
  ): MappedEvent[] {
    this.agentByToolUse.set(toolUseId, agentId);
    if (this.agents.has(agentId)) return [];
    this.agents.set(agentId, { tool_use_id: toolUseId, backgrounded: info.backgrounded, ended: false });
    const event: Event = {
      type: "agent.started",
      agent_type: info.agent_type ?? "unknown",
      parent_agent_id: parent,
      tool_use_id: toolUseId,
    };
    if (info.description) event.description = info.description;
    if (info.prompt) event.prompt = toolOutputText(info.prompt).output;
    return [{ agent_id: agentId, event }];
  }

  private endAgent(
    agentId: string,
    outcome: "completed" | "failed" | "stopped",
    lastMessage: string | undefined,
    stats: { tool_uses: unknown; duration_ms: unknown; context_tokens: unknown },
  ): MappedEvent[] {
    const node = this.agents.get(agentId);
    if (!node || node.ended) return [];
    node.ended = true;
    const event: Event = { type: "agent.ended", outcome };
    if (lastMessage !== undefined) event.last_message = toolOutputText(lastMessage).output;
    const toolUses = count(stats.tool_uses);
    if (toolUses !== undefined) event.tool_uses = toolUses;
    const durationMs = count(stats.duration_ms);
    if (durationMs !== undefined) event.duration_ms = durationMs;
    const contextTokens = count(stats.context_tokens);
    if (contextTokens !== undefined) event.context_tokens = contextTokens;
    return [{ agent_id: agentId, event }];
  }

  // A message with a parent_tool_use_id belongs to the subagent started by that Agent call.
  private agentOf(message: DriverMessage): { agent_id: string | null; events: MappedEvent[] } {
    const parentToolUse = str(message.parent_tool_use_id);
    if (!parentToolUse) return { agent_id: null, events: [] };
    const agentId = str(message.agent_id) ?? this.agentByToolUse.get(parentToolUse) ?? parentToolUse;
    if (this.agents.has(agentId)) {
      this.agentByToolUse.set(parentToolUse, agentId);
      return { agent_id: agentId, events: [] };
    }
    const call = this.calls.get(parentToolUse);
    const events = this.startAgent(agentId, parentToolUse, call?.caller ?? null, {
      agent_type: str(message.subagent_type) ?? str(call?.input.subagent_type),
      description: str(message.task_description) ?? str(call?.input.description),
      prompt: str(call?.input.prompt),
      backgrounded: call?.input.run_in_background === true,
    });
    return { agent_id: agentId, events };
  }

  private assistant(message: DriverMessage): MappedEvent[] {
    const { agent_id, events } = this.agentOf(message);
    const body = obj(message.message);
    if (message.error === "authentication_failed") this.loginRefused = true;
    if (body.usage && typeof body.usage === "object") {
      const u = obj(body.usage);
      const call: Usage = {
        input_tokens: count(u.input_tokens) ?? 0,
        output_tokens: count(u.output_tokens) ?? 0,
        cache_read_tokens: count(u.cache_read_input_tokens) ?? 0,
        cache_creation_tokens: count(u.cache_creation_input_tokens) ?? 0,
      };
      this.openCalls.set(str(body.id) ?? `no-id:${str(message.parent_tool_use_id) ?? ""}:${JSON.stringify(call)}`, call);
    }
    for (const block of blocks(body.content)) {
      if (block.type === "text") {
        const text = str(block.text);
        if (text) events.push({ agent_id, event: { type: "message.assistant", text } });
      } else if (block.type === "tool_use") {
        const id = str(block.id);
        const name = str(block.name);
        if (!id || !name) continue;
        if (AGENT_TOOLS.has(name)) this.calls.set(id, { input: obj(block.input), caller: agent_id });
        events.push({ agent_id, event: { type: "tool.started", tool_use_id: id, name, input: block.input ?? {} } });
        this.toolUses.set(id, agent_id);
        if (isMemoryTool(name)) this.memoryCalls.add(id);
        const held = this.heldDenials.get(id);
        if (held) {
          this.heldDenials.delete(id);
          events.push({ ...held, agent_id });
        }
      }
    }
    return events;
  }

  private user(message: DriverMessage): MappedEvent[] {
    const { agent_id, events } = this.agentOf(message);
    // On the result of an Agent call: the subagent's own totals.
    const agentResult = obj(message.tool_use_result);
    const interrupted = interruptedCalls(message);
    for (const block of blocks(obj(message.message).content)) {
      if (block.type !== "tool_result") continue;
      const id = str(block.tool_use_id);
      if (!id) continue;
      const isError = block.is_error === true;
      this.toolUses.delete(id);
      const { output, truncated } = toolOutputText(block.content);
      const kept = this.memoryCalls.delete(id) ? { output: memoryAnswerInHistory(output), truncated: false } : { output, truncated };
      events.push({ agent_id, event: { type: "tool.finished", tool_use_id: id, is_error: isError, ...kept } });
      const subagent = this.agentByToolUse.get(id);
      const node = subagent ? this.agents.get(subagent) : undefined;
      if (subagent && node && !node.backgrounded && node.tool_use_id === id) {
        const stopped = interrupted.has(id);
        events.push(
          ...this.endAgent(subagent, stopped ? "stopped" : isError ? "failed" : "completed", stopped ? undefined : output, {
            tool_uses: agentResult.totalToolUseCount,
            duration_ms: agentResult.totalDurationMs,
            context_tokens: agentResult.totalTokens,
          }),
        );
      }
    }
    return events;
  }

  private result(message: DriverMessage): MappedEvent[] {
    const total = cumulativeUsage(message);
    const cumulative = usageDelta(total, this.carried);
    // Less than what was carried over: the two do not belong together, so what this session spent is not known.
    if ((total.cost_usd_estimate ?? Infinity) < (this.carried?.cost_usd_estimate ?? 0) - 1e-9) cumulative.incomplete = true;
    const event: Event = {
      type: "turn.ended",
      outcome: turnOutcome(message, this.interrupted),
      usage: usageDelta(cumulative, this.lastUsage),
    };
    if (event.outcome === "error" && (this.loginRefused || saysNotLoggedIn(message))) event.problem = claudeLoginProblem(this.env);
    this.loginRefused = false;
    this.lastUsage = cumulative;
    this.openCalls.clear();
    this.interrupted = false;
    const summary = str(message.result) ?? (Array.isArray(message.errors) ? message.errors.join("\n") : undefined);
    if (summary) event.summary = summary;
    if (typeof message.num_turns === "number") event.num_turns = Math.max(0, Math.trunc(message.num_turns));
    if (typeof message.duration_ms === "number") event.duration_ms = Math.max(0, Math.trunc(message.duration_ms));
    const held = [...this.heldDenials.values()];
    this.heldDenials.clear();
    // usage.updated first: when a client sees the turn end, the run already has the session total.
    return [...held, { agent_id: null, event: { type: "usage.updated", usage: cumulative } }, { agent_id: null, event }];
  }

  // The session total with the model calls of a turn that has no result yet, or null when no such call was seen.
  // The output tokens of a call are the count when its message arrived, and the calls have no cost: the total is
  // marked incomplete.
  cutTurnUsage(): Usage | null {
    if (this.openCalls.size === 0) return null;
    const usage: Usage = {
      input_tokens: this.lastUsage?.input_tokens ?? 0,
      output_tokens: this.lastUsage?.output_tokens ?? 0,
      cache_read_tokens: this.lastUsage?.cache_read_tokens ?? 0,
      cache_creation_tokens: this.lastUsage?.cache_creation_tokens ?? 0,
    };
    for (const call of this.openCalls.values()) {
      usage.input_tokens += call.input_tokens;
      usage.output_tokens += call.output_tokens;
      usage.cache_read_tokens += call.cache_read_tokens;
      usage.cache_creation_tokens += call.cache_creation_tokens;
    }
    if (this.lastUsage?.cost_usd_estimate !== undefined) usage.cost_usd_estimate = this.lastUsage.cost_usd_estimate;
    usage.incomplete = true;
    return usage;
  }

  // Denials whose tool call the SDK never delivered. Call when the session ends, so none is lost.
  flushHeld(): MappedEvent[] {
    const held = [...this.heldDenials.values()];
    this.heldDenials.clear();
    return held;
  }

  private denied(message: DriverMessage): MappedEvent[] {
    const event: Event = { type: "policy.denied", name: str(message.name) ?? "unknown", reason: str(message.reason) ?? "" };
    const toolUseId = str(message.tool_use_id);
    const mapped: MappedEvent = { agent_id: str(message.agent_id) ?? null, event };
    if (!toolUseId) return [mapped];
    event.tool_use_id = toolUseId;
    const owner = this.toolUses.get(toolUseId);
    if (owner !== undefined) return [{ ...mapped, agent_id: owner }];
    this.heldDenials.set(toolUseId, mapped);
    return [];
  }
}
