import type { AgentName, Event, Usage } from "@brt/protocol";
import { POLICY_DENIED, RESUME_FAILED, type DriverMessage } from "@brt/testkit";
import { resumeFailedText, toolOutputText, type EventMapper, type MappedEvent } from "../session/mapping.ts";
import { AUTH_REQUIRED, fields, type Fields } from "./acp-connection.ts";
import { agentTitle } from "./profiles.ts";

// The messages of the ACP driver. An update is one of the agent, unchanged; the two others are of the driver.
export const ACP_SESSION = "acp.session";
export const ACP_UPDATE = "acp.update";
export const ACP_TURN = "acp.turn";

export type CutReason = "interrupt" | "max_turns";

export interface AcpTurn {
  // The answer to session/prompt, or the error in its place. Neither: there was no answer, or the prompt was not sent.
  result?: Fields;
  error?: { code: number; message: string };
  // Why the driver cancelled the turn.
  cut?: CutReason;
  // The driver refused a permission request in this turn.
  denied?: boolean;
  // Set when the prompt was not sent because of max_cost_usd.
  refused?: string;
  // What the login proxy says of the login of the worker.
  login_problem?: string;
  // The prompt reached the agent.
  sent: boolean;
  // Model calls that the agent reported during the turn.
  model_calls: number;
  duration_ms: number;
  user_message_uuid?: string;
}

const TICKS_PER_USD = 1e10;
const NO_USAGE: Usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 };

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined);

const reportedUsage = (turn: AcpTurn): Fields => fields(fields(turn.result?._meta).usage);

/** What the turn cost, or null when the agent did not say it. There is no price table to fall back on. */
export function turnCostUsd(turn: AcpTurn): number | null {
  const ticks = reportedUsage(turn).costUsdTicks;
  if (typeof ticks === "number" && Number.isFinite(ticks) && ticks >= 0) return ticks / TICKS_PER_USD;
  return !turn.sent || (turn.error !== undefined && turn.model_calls === 0) ? 0 : null;
}

function add(a: Usage, b: Usage): Usage {
  const sum: Usage = {
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    cache_read_tokens: a.cache_read_tokens + b.cache_read_tokens,
    cache_creation_tokens: a.cache_creation_tokens + b.cache_creation_tokens,
  };
  if (a.cost_usd_estimate !== undefined || b.cost_usd_estimate !== undefined) sum.cost_usd_estimate = (a.cost_usd_estimate ?? 0) + (b.cost_usd_estimate ?? 0);
  if (a.incomplete === true || b.incomplete === true) sum.incomplete = true;
  return sum;
}

/** The facts of a tool call in an update, or null when the update is about something else. */
export function toolUpdate(update: Fields): { id: string; done: boolean; shell: boolean } | null {
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return null;
  const id = str(update.toolCallId);
  if (!id) return null;
  return { id, done: update.status === "completed" || update.status === "failed", shell: (str(update.kind) ?? fields(fields(update._meta)["x.ai/tool"]).kind) === "execute" };
}

interface ToolCall {
  name: string;
  started: boolean;
  content: unknown;
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      const { type, content: inner, path } = fields(item);
      if (type === "diff") return `changed ${str(path) ?? "a file"}`;
      return type === "content" ? (str(fields(inner).text) ?? "") : "";
    })
    .filter((text) => text !== "")
    .join("\n");
}

// Turns the messages of one ACP session into protocol events. One instance per session.
export class AcpMapper implements EventMapper {
  session_id: string | null = null;
  private readonly agent: AgentName;
  private text = "";
  private lastText = "";
  private total: Usage = NO_USAGE;
  // Of the turn that is open. An agent gives no cost here.
  private calls: Usage | null = null;
  private readonly tools = new Map<string, ToolCall>();

  constructor(agent: AgentName) {
    this.agent = agent;
  }

  // The turn message says itself why the driver cut it.
  markInterrupted(): void {}

  map(message: DriverMessage): MappedEvent[] {
    return this.events(message).map((event) => ({ agent_id: null, event }));
  }

  private events(message: DriverMessage): Event[] {
    switch (message.type) {
      case ACP_SESSION: {
        this.session_id = str(message.session_id) ?? null;
        const version = str(message.agent_version);
        return [
          {
            type: "session.started",
            agent: this.agent,
            ...(version === undefined ? {} : { agent_version: version }),
            model: str(message.model) ?? "unknown",
            cwd: str(message.cwd) ?? "",
            permission_mode: str(message.permission_mode) ?? "unknown",
          },
        ];
      }
      case ACP_UPDATE:
        return this.update(fields(message.update));
      case ACP_TURN:
        return this.turn(message as unknown as AcpTurn);
      case POLICY_DENIED: {
        const id = str(message.tool_use_id);
        return [...this.flushText(), { type: "policy.denied", name: str(message.name) ?? "unknown", reason: str(message.reason) ?? "", ...(id === undefined ? {} : { tool_use_id: id }) }];
      }
      case RESUME_FAILED:
        return [{ type: "log", level: "warn", message: resumeFailedText(str(message.reason) ?? "no reason given") }];
      default:
        return [];
    }
  }

  private flushText(): Event[] {
    const text = this.text;
    this.text = "";
    if (text.trim() === "") return [];
    this.lastText = text;
    return [{ type: "message.assistant", text }];
  }

  private update(update: Fields): Event[] {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        this.text += str(fields(update.content).text) ?? "";
        return [];
      // The end of one answer of the model: what follows is another message.
      case "response_completed": {
        const usage = fields(update.usage);
        this.calls = add(this.calls ?? NO_USAGE, {
          input_tokens: count(usage.input_tokens) ?? 0,
          output_tokens: count(usage.output_tokens) ?? 0,
          cache_read_tokens: count(usage.cache_read_input_tokens) ?? 0,
          cache_creation_tokens: count(usage.cache_creation_input_tokens) ?? 0,
        });
        return this.flushText();
      }
      case "tool_call":
      case "tool_call_update":
        return this.tool(update);
      default:
        return [];
    }
  }

  private tool(update: Fields): Event[] {
    const facts = toolUpdate(update);
    if (facts === null) return [];
    const { id, done } = facts;
    let call = this.tools.get(id);
    if (call === undefined) {
      call = { name: (str(fields(fields(update._meta)["x.ai/tool"]).name) ?? str(update.kind) ?? str(update.title) ?? "unknown").slice(0, 200), started: false, content: undefined };
      this.tools.set(id, call);
    }
    const events: Event[] = [];
    // Some agents announce a call first and give its input with a later update.
    const input = fields(update.rawInput);
    if (!call.started && (Object.keys(input).length > 0 || done || update.status === "in_progress")) {
      call.started = true;
      events.push(...this.flushText(), { type: "tool.started", tool_use_id: id, name: call.name, input });
    }
    // Before the call runs, Grok puts the description of the command in the content.
    if (update.content !== undefined && (done || update.status === "in_progress")) call.content = update.content;
    if (!done) return events;
    this.tools.delete(id);
    const raw = fields(update.rawOutput);
    const exit = typeof raw.exit_code === "number" && raw.exit_code !== 0 ? raw.exit_code : null;
    const text = contentText(call.content) || (str(update.rawOutput) ?? str(raw.output_for_prompt) ?? "");
    events.push({ type: "tool.finished", tool_use_id: id, is_error: update.status === "failed" || exit !== null, ...toolOutputText(exit === null ? text : `Exit code ${exit}\n${text}`) });
    return events;
  }

  private turnUsage(turn: AcpTurn): Usage {
    const reported = reportedUsage(turn);
    const cost = turnCostUsd(turn);
    const input = count(reported.inputTokens);
    if (input === undefined) return { ...(this.calls ?? NO_USAGE), ...(cost === null ? { incomplete: true } : { cost_usd_estimate: cost }) };
    const read = count(reported.cachedReadTokens) ?? 0;
    const created = count(reported.cacheCreationTokens) ?? 0;
    return {
      // ACP counts the cached tokens as input too; an event does not.
      input_tokens: Math.max(0, input - read - created),
      output_tokens: count(reported.outputTokens) ?? 0,
      cache_read_tokens: read,
      cache_creation_tokens: created,
      ...(cost === null ? { incomplete: true } : { cost_usd_estimate: cost }),
    };
  }

  private ending(turn: AcpTurn): { outcome: Extract<Event, { type: "turn.ended" }>["outcome"]; why?: string } {
    const title = agentTitle(this.agent);
    if (turn.refused !== undefined) return { outcome: "budget_exceeded", why: turn.refused };
    if (turn.error !== undefined) return { outcome: "error", why: `${title} reported an error: ${turn.error.message}` };
    const stop = turn.result?.stopReason;
    if (stop === "end_turn") return { outcome: "success" };
    if (stop === "max_turn_requests") return { outcome: "max_turns" };
    if (stop === "cancelled" || stop === undefined) {
      if (turn.cut === "interrupt") return { outcome: "interrupted" };
      if (turn.cut === "max_turns") return { outcome: "max_turns", why: `stopped after ${turn.model_calls} model calls, the limit of a turn` };
      if (turn.denied === true) return { outcome: "error", why: `${title} ended its turn because the runner refused a permission request` };
      if (stop === "cancelled") return { outcome: "error", why: `${title} cancelled its turn` };
    }
    return { outcome: "error", why: `${title} ended its turn with "${String(stop ?? "no reason").slice(0, 100)}"` };
  }

  private turn(turn: AcpTurn): Event[] {
    const events = this.flushText();
    for (const [id, call] of this.tools) if (call.started) events.push({ type: "tool.finished", tool_use_id: id, is_error: true, output: "The turn ended before this call did.", truncated: false });
    this.tools.clear();
    const usage = this.turnUsage(turn);
    this.calls = null;
    this.total = add(this.total, usage);
    const { outcome, why } = this.ending(turn);
    const ended: Event = { type: "turn.ended", outcome, usage, duration_ms: Math.max(0, Math.trunc(turn.duration_ms)) };
    const summary = why ?? this.lastText;
    this.lastText = "";
    if (summary !== "") ended.summary = summary;
    if (outcome === "error" && turn.login_problem !== undefined) ended.problem = turn.login_problem;
    else if (turn.error?.code === AUTH_REQUIRED) ended.problem = `${agentTitle(this.agent)} on the worker has no login, or its login was not accepted`;
    const turns = count(reportedUsage(turn).numTurns);
    if (turns !== undefined) ended.num_turns = turns;
    // usage.updated first: when a client sees the turn end, the run already has the session total.
    events.push({ type: "usage.updated", usage: this.total }, ended);
    return events;
  }

  // The session total with the model calls of a turn that has no result, or null when no such call was seen.
  cutTurnUsage(): Usage | null {
    return this.calls === null ? null : { ...add(this.total, this.calls), incomplete: true };
  }

  flushHeld(): MappedEvent[] {
    return [];
  }
}
