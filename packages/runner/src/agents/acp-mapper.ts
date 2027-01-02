import { createHash } from "node:crypto";
import type { AgentName, Event, Usage } from "@brt/protocol";
import { POLICY_DENIED, RESUME_FAILED, type DriverMessage } from "@brt/testkit";
import { MAX_MESSAGE_TEXT } from "../hub/event-guard.ts";
import { MAX_TOOL_OUTPUT, resumeFailedText, toolOutputText, type EventMapper, type MappedEvent } from "../session/mapping.ts";
import { AUTH_REQUIRED, fields, type Fields } from "./acp-connection.ts";
import type { ModelUse } from "./agent-process.ts";
import { agentTitle } from "./profiles.ts";

// The messages of the ACP driver. An update is one of the agent, unchanged; the others are of the driver.
export const ACP_SESSION = "acp.session";
export const ACP_UPDATE = "acp.update";
export const ACP_TURN = "acp.turn";
// The cost of an earlier turn, by its number from 0, which was not fully known when it ended.
export const ACP_COST = "acp.cost";

export type CutReason = "interrupt" | "max_turns";

export interface AcpTurn {
  // The answer to session/prompt, or the error in its place. Neither: there was no answer, or the prompt was not sent.
  result?: Fields;
  error?: { code: number; message: string };
  // Why the driver cancelled the turn.
  cut?: CutReason;
  // The driver refused a permission request in this turn.
  denied?: boolean;
  // Set when max_cost_usd kept the prompt from being sent, or stopped the turn.
  refused?: string;
  // What the login proxy says of the login of the worker.
  login_problem?: string;
  // The prompt reached the agent.
  sent: boolean;
  // Model calls that the agent reported during the turn.
  model_calls: number;
  // The model did something in this turn, and the agent is one that says the cost: then a cost of zero is no cost.
  model_output?: boolean;
  // What the login proxy saw of the model.
  model_use?: ModelUse;
  // The sandbox could not be ended as it should: why.
  not_ended?: string;
  duration_ms: number;
  user_message_uuid?: string;
}

const TICKS_PER_USD = 1e10;
// Above it a number is not the cost of a turn.
const MAX_TURN_USD = 1e6;
export const MAX_OPEN_TOOLS = 1_000;
const MAX_TOOL_ID = 200;
const MAX_INPUT_DEPTH = 200;
// Of a call that did not start. A larger one starts at once.
const MAX_HELD_INPUT = 100_000;
const CUT_MESSAGE = "\n[brt runner: the rest of this message is dropped, it is too long]";
const NO_USAGE: Usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 };

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
// An event with a number that is not a safe integer is dropped as a whole, and a run waits for some of them.
const count = (value: unknown): number | undefined => (typeof value === "number" && value >= 0 && Number.isSafeInteger(Math.trunc(value)) ? Math.trunc(value) : undefined);
const plus = (a: number, b: number): number => Math.min(a + b, Number.MAX_SAFE_INTEGER);

// The field of ACP itself, which opencode fills. Its cached tokens are not in its input, and its thoughts not in its output.
const ownUsage = (turn: AcpTurn): Fields => fields(turn.result?.usage);
const reportedUsage = (turn: AcpTurn): Fields => fields(fields(turn.result?._meta).usage);

export interface TurnCost {
  usd: number | null;
  known: boolean;
}

const costFields = ({ usd, known }: TurnCost): Pick<Usage, "cost_usd_estimate" | "incomplete"> => ({ ...(usd === null ? {} : { cost_usd_estimate: usd }), ...(known ? {} : { incomplete: true }) });

/**
 * What the turn cost: the higher number of the agent and of the login proxy. null: neither gave one that can be true.
 * There is no price table to fall back on.
 * known: nothing is missing in it, so it can be held against a limit.
 */
export function turnCost(turn: AcpTurn): TurnCost {
  const ticks = reportedUsage(turn).costUsdTicks;
  const said = typeof ticks === "number" && ticks >= 0 && ticks <= MAX_TURN_USD * TICKS_PER_USD ? ticks / TICKS_PER_USD : null;
  const use = turn.model_use;
  const asked = (use?.requests ?? 0) > 0;
  const whole = use === undefined || use.counted >= use.requests;
  if (use?.computed === true && whole) return { usd: use.cost_usd, known: true };
  const usd = Math.max(said ?? 0, use?.cost_usd ?? 0);
  if (usd > 0) return { usd, known: whole };
  if (use !== undefined && !asked) return { usd: 0, known: true };
  const worked = asked || turn.model_output === true;
  const free = !worked && (said === 0 || !turn.sent || (turn.error !== undefined && turn.model_calls === 0));
  return { usd: free ? 0 : null, known: free };
}

function add(a: Usage, b: Usage): Usage {
  const sum: Usage = {
    input_tokens: plus(a.input_tokens, b.input_tokens),
    output_tokens: plus(a.output_tokens, b.output_tokens),
    cache_read_tokens: plus(a.cache_read_tokens, b.cache_read_tokens),
    cache_creation_tokens: plus(a.cache_creation_tokens, b.cache_creation_tokens),
  };
  if (a.cost_usd_estimate !== undefined || b.cost_usd_estimate !== undefined) sum.cost_usd_estimate = (a.cost_usd_estimate ?? 0) + (b.cost_usd_estimate ?? 0);
  if (a.incomplete === true || b.incomplete === true) sum.incomplete = true;
  return sum;
}

/** The id of a tool call as an event can have it. */
export const toolId = (id: string): string => (id.length <= MAX_TOOL_ID ? id : createHash("sha256").update(id).digest("hex"));

// JSON of any depth can be read, and too deep it cannot be written again.
function tooDeep(value: unknown): boolean {
  let level: unknown[] = [value];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_INPUT_DEPTH) return true;
    level = level.flatMap((one) => (one !== null && typeof one === "object" ? Object.values(one) : []));
  }
  return false;
}

// A part of a long string keeps the whole of it in memory. This one does not.
const copied = (text: string): string => Buffer.from(text, "utf16le").toString("utf16le");

/** The facts of a tool call in an update, or null when the update is about something else. */
export function toolUpdate(update: Fields): { id: string; done: boolean; shell: boolean } | null {
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return null;
  const id = str(update.toolCallId);
  if (!id) return null;
  return { id: toolId(id), done: update.status === "completed" || update.status === "failed", shell: (str(update.kind) ?? fields(fields(update._meta)["x.ai/tool"]).kind) === "execute" };
}

interface ToolCall {
  name: string;
  started: boolean;
  // JSON of the last input that said something, until the call starts.
  input?: string;
  output: string;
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
  private cut = false;
  private lastText = "";
  private readonly turns: Usage[] = [];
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
            ...(message.free_model === true ? { free_model: true } : {}),
          },
        ];
      }
      case ACP_UPDATE:
        return this.update(fields(message.update));
      case ACP_TURN:
        return this.turn(message as unknown as AcpTurn);
      case ACP_COST:
        return this.corrected(message as unknown as TurnCost & { turn: number });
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
    const text = this.cut ? this.text + CUT_MESSAGE : this.text;
    this.text = "";
    this.cut = false;
    if (text.trim() === "") return [];
    this.lastText = text;
    return [{ type: "message.assistant", text }];
  }

  private addText(text: string): void {
    const room = MAX_MESSAGE_TEXT - CUT_MESSAGE.length - this.text.length;
    if (text.length > room) this.cut = true;
    if (room > 0) this.text += text.slice(0, room);
  }

  private update(update: Fields): Event[] {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        this.addText(str(fields(update.content).text) ?? "");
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
      if (this.tools.size >= MAX_OPEN_TOOLS) return [];
      call = { name: copied((str(fields(fields(update._meta)["x.ai/tool"]).name) ?? str(update.name) ?? str(update.kind) ?? str(update.title) ?? "unknown").slice(0, 200)), started: false, output: "" };
      this.tools.set(id, call);
    }
    const events: Event[] = [];
    // Some agents announce a call first and give its input with a later update.
    const input = fields(update.rawInput);
    const given = Object.keys(input).length > 0;
    const deep = given && tooDeep(input);
    if (given && !deep && !call.started) call.input = JSON.stringify(input);
    // opencode gives a part of the input, such as the folder, while the call is still pending.
    if (!call.started && (deep || (given && (update.status !== "pending" || (call.input?.length ?? 0) > MAX_HELD_INPUT)) || done || update.status === "in_progress")) {
      call.started = true;
      events.push(...this.flushText(), { type: "tool.started", tool_use_id: id, name: call.name, input: deep ? "[brt runner: this input is nested too deep]" : given ? input : call.input === undefined ? {} : JSON.parse(call.input) });
      delete call.input;
    }
    // Before the call runs, Grok puts the description of the command in the content.
    if (update.content !== undefined && (done || update.status === "in_progress")) call.output = copied(contentText(update.content).slice(0, MAX_TOOL_OUTPUT + 1));
    if (!done) return events;
    this.tools.delete(id);
    const raw = fields(update.rawOutput);
    const code = raw.exit_code;
    const exit = typeof code === "number" && code !== 0 ? code : null;
    // opencode says the code in the text too.
    const ownExit = fields(raw.metadata).exit;
    const text = call.output || (str(update.rawOutput) ?? str(raw.output_for_prompt) ?? "");
    events.push({ type: "tool.finished", tool_use_id: id, is_error: update.status === "failed" || exit !== null || (typeof ownExit === "number" && ownExit !== 0), ...toolOutputText(exit === null ? text : `Exit code ${exit}\n${text}`) });
    return events;
  }

  private turnUsage(turn: AcpTurn): Usage {
    const reported = reportedUsage(turn);
    const cost = costFields(turnCost(turn));
    const input = count(reported.inputTokens);
    if (input === undefined && ownUsage(turn).inputTokens !== undefined) {
      const own = ownUsage(turn);
      return { input_tokens: count(own.inputTokens) ?? 0, output_tokens: plus(count(own.outputTokens) ?? 0, count(own.thoughtTokens) ?? 0), cache_read_tokens: count(own.cachedReadTokens) ?? 0, cache_creation_tokens: count(own.cachedWriteTokens) ?? 0, ...cost };
    }
    // A turn that ends with an error tells no tokens.
    const use = turn.model_use;
    if (input === undefined && this.calls === null && use?.computed === true) {
      const cached = use.cached_tokens ?? 0;
      return { input_tokens: use.input_tokens - cached, output_tokens: use.output_tokens, cache_read_tokens: cached, cache_creation_tokens: 0, ...cost };
    }
    if (input === undefined) return { ...(this.calls ?? NO_USAGE), ...cost };
    const read = count(reported.cachedReadTokens) ?? 0;
    const created = count(reported.cacheCreationTokens) ?? 0;
    return {
      // ACP counts the cached tokens as input too; an event does not.
      input_tokens: Math.max(0, input - read - created),
      output_tokens: count(reported.outputTokens) ?? 0,
      cache_read_tokens: read,
      cache_creation_tokens: created,
      ...cost,
    };
  }

  private ending(turn: AcpTurn): { outcome: Extract<Event, { type: "turn.ended" }>["outcome"]; why?: string } {
    const title = agentTitle(this.agent);
    if (turn.not_ended !== undefined) return { outcome: "error", why: turn.not_ended };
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
    return { outcome: "error", why: `${title} ended its turn with "${(str(stop) ?? "no reason").slice(0, 100)}"` };
  }

  private turn(turn: AcpTurn): Event[] {
    const events = this.flushText();
    for (const [id, call] of this.tools) if (call.started) events.push({ type: "tool.finished", tool_use_id: id, is_error: true, output: "The turn ended before this call did.", truncated: false });
    this.tools.clear();
    const usage = this.turnUsage(turn);
    this.calls = null;
    this.turns.push(usage);
    const { outcome, why } = this.ending(turn);
    const ended: Event = { type: "turn.ended", outcome, usage, duration_ms: Math.max(0, Math.trunc(turn.duration_ms)) };
    const summary = why ?? this.lastText;
    this.lastText = "";
    if (summary !== "") ended.summary = summary;
    if (turn.not_ended !== undefined) ended.problem = turn.not_ended;
    else if (outcome === "error" && turn.login_problem !== undefined) ended.problem = turn.login_problem;
    else if (turn.error?.code === AUTH_REQUIRED) ended.problem = `${agentTitle(this.agent)} on the worker has no login, or its login was not accepted`;
    const turns = count(reportedUsage(turn).numTurns);
    if (turns !== undefined) ended.num_turns = turns;
    // usage.updated first: when a client sees the turn end, the run already has the session total.
    events.push({ type: "usage.updated", usage: this.total() }, ended);
    return events;
  }

  private total(): Usage {
    return this.turns.reduce(add, NO_USAGE);
  }

  private corrected({ turn, usd, known }: TurnCost & { turn: number }): Event[] {
    const usage = this.turns[turn];
    if (usage === undefined) return [];
    const { input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens } = usage;
    this.turns[turn] = { input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, ...costFields({ usd, known }) };
    return [{ type: "usage.updated", usage: this.total() }];
  }

  // The session total with the model calls of a turn that has no result, or null when no such call was seen.
  cutTurnUsage(): Usage | null {
    return this.calls === null ? null : { ...add(this.total(), this.calls), incomplete: true };
  }

  flushHeld(): MappedEvent[] {
    return [];
  }
}
