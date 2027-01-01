import { MEMORY_TOOLS } from "@brt/protocol";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { POLICY_DENIED, type DriverMessage, type DriverSession, type MemoryOp, type SessionDriver, type StartSessionOptions } from "./driver.ts";

export const FIXTURES = {
  toolUse: fileURLToPath(new URL("../fixtures/tool-use.jsonl", import.meta.url)),
  subagent: fileURLToPath(new URL("../fixtures/subagent.jsonl", import.meta.url)),
  nestedParallel: fileURLToPath(new URL("../fixtures/nested-parallel.jsonl", import.meta.url)),
  denied: fileURLToPath(new URL("../fixtures/denied.jsonl", import.meta.url)),
  subagentDenied: fileURLToPath(new URL("../fixtures/subagent-denied.jsonl", import.meta.url)),
  // Claude Code 2.1.346 against a mock Messages API: an interrupt while a foreground subagent runs a Bash call.
  subagentInterrupt: fileURLToPath(new URL("../fixtures/subagent-interrupt.jsonl", import.meta.url)),
  // Claude Code 2.1.346 with the memory tools: a search and an expand of the main agent, then a search of a subagent.
  memoryTools: fileURLToPath(new URL("../fixtures/memory-tools.jsonl", import.meta.url)),
  // Grok 1.0.122 over the Agent Client Protocol, as { process, message }: a turn that is cancelled during a command, then a
  // second process that goes on with the conversation.
  grokAcp: fileURLToPath(new URL("../fixtures/grok-acp.jsonl", import.meta.url)),
  // Stored events of a ticket run whose sessions are the recordings above (scripts/recorded-run.ts writes it).
  ticketRun: fileURLToPath(new URL("../fixtures/ticket-run.events.jsonl", import.meta.url)),
};

export function loadFixture(path: string): DriverMessage[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as DriverMessage);
}

// Splits a stream into turns: each turn ends with its result message.
export function splitTurns(messages: DriverMessage[]): DriverMessage[][] {
  const turns: DriverMessage[][] = [[]];
  for (const message of messages) {
    turns[turns.length - 1]?.push(message);
    if (message.type === "result") turns.push([]);
  }
  return turns.filter((turn) => turn.length > 0);
}

export interface FakeDriverOptions {
  messages: DriverMessage[];
  // Pause before each message. Default 0.
  delayMs?: number;
  // When true the next turn of the recording is replayed only after send(). Default true.
  turnPerSend?: boolean;
  // Throw this error after the recording is used up, as a driver that fails for good.
  failWith?: string;
  // Recording of the n-th started session; `messages` for the ones without an entry.
  perSession?: DriverMessage[][];
  // Give the n-th session (from 0) the recorded session id with "-<n>" appended, for n > 0, so several
  // sessions of one run have distinct ids.
  distinctSessionIds?: boolean;
  // Run right before the tool_result of this tool_use_id is replayed: what the recorded command did to the files.
  effects?: Record<string, () => void>;
  // A send while the main agent of a turn has a tool round ahead joins that turn and gets no result of its
  // own, as Claude Code folds a queued message in between tool rounds. A send during the final answer
  // still gets its own turn. Default false: each send gets its own turn.
  foldQueued?: boolean;
  // When false, results carry no user_message_uuid(s), as from a Claude Code that does not echo them. Default true.
  echoUuids?: boolean;
}

export interface FakeDriver extends SessionDriver {
  readonly started: StartSessionOptions[];
  readonly sent: string[];
  interrupts: number;
  // What after_bash answered, per Bash call, in order.
  readonly checks: Array<{ tool_use_id: string; answer: string | null }>;
}

const contentBlocks = (message: DriverMessage): Array<Record<string, unknown>> => {
  const content = (message.message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? (content as Array<Record<string, unknown>>) : [];
};

interface ToolResult {
  id: string;
  failed: boolean;
  // Refused or stopped before or while it ran: no hook after it.
  interrupted: boolean;
}

// The results this message carries. Notes the Bash calls and the denied calls on the way.
function toolResults(message: DriverMessage, bash: Set<string>, denied: Set<string>): ToolResult[] {
  if (message.type === POLICY_DENIED && typeof message.tool_use_id === "string") denied.add(message.tool_use_id);
  const results: ToolResult[] = [];
  const meta = Array.isArray(message.tool_result_meta) ? (message.tool_result_meta as Array<Record<string, unknown>>) : [];
  for (const block of contentBlocks(message)) {
    if (message.type === "assistant" && block.type === "tool_use" && block.name === "Bash" && typeof block.id === "string") bash.add(block.id);
    if (message.type !== "user" || block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
    const text = typeof block.content === "string" ? block.content : "";
    const notRun = meta.some((item) => item.id === block.tool_use_id && item.non_execution_kind !== undefined);
    results.push({ id: block.tool_use_id, failed: block.is_error === true, interrupted: notRun || text.startsWith(INTERRUPTED_CALL) });
  }
  return results;
}

// How Claude Code answers a tool call that an interrupt stopped while it ran.
const INTERRUPTED_CALL = "The user doesn't want to proceed with this tool use.";

const backgrounded = (message: DriverMessage): boolean => {
  const result = message.tool_use_result;
  return typeof result === "object" && result !== null && Boolean((result as { backgroundTaskId?: unknown }).backgroundTaskId);
};

/**
 * The recording with the Bash call `toolUseId` changed into one that ran: to its end ("ok"), with a non-zero exit
 * ("failed"), or past its timeout into the background ("background"), as Claude Code reports each.
 */
export function withBashOutcome(messages: DriverMessage[], toolUseId: string, outcome: "ok" | "failed" | "background"): DriverMessage[] {
  const content = { ok: "(Bash completed with no output)", failed: "Exit code 1", background: "Command did not complete within its 2s timeout and was moved to the background (ID: b1)." }[outcome];
  return messages.map((message) => {
    const blocks = contentBlocks(message);
    if (message.type !== "user" || !blocks.some((block) => block.type === "tool_result" && block.tool_use_id === toolUseId)) return message;
    const result: Record<string, unknown> = { stdout: "", stderr: "", interrupted: false, isImage: false, noOutputExpected: outcome === "ok" };
    if (outcome === "background") result.backgroundTaskId = "b1";
    const changed: DriverMessage = {
      ...message,
      message: { role: "user", content: blocks.map((block) => (block.tool_use_id === toolUseId ? { type: "tool_result", tool_use_id: toolUseId, content, is_error: outcome === "failed" } : block)) },
      tool_use_result: outcome === "failed" ? `Error: ${content}` : result,
    };
    delete changed.tool_result_meta;
    return changed;
  });
}

const memoryOp = (name: unknown): MemoryOp | null => (name === MEMORY_TOOLS.search ? "search" : name === MEMORY_TOOLS.expand ? "expand" : null);

// Calls start.memory for each recorded call of a memory tool, and puts its answer in the place of the recorded one.
async function answerMemory(message: DriverMessage, calls: Map<string, () => Promise<string>>, memory: NonNullable<StartSessionOptions["memory"]>): Promise<DriverMessage> {
  const blocks = contentBlocks(message);
  for (const block of blocks) {
    const op = memoryOp(block.name);
    if (block.type === "tool_use" && op !== null) calls.set(String(block.id), () => memory(op, (block.input ?? {}) as Record<string, unknown>));
  }
  if (!blocks.some((block) => block.type === "tool_result" && calls.has(String(block.tool_use_id)))) return message;
  const content = [];
  for (const block of blocks) {
    const call = block.type === "tool_result" ? calls.get(String(block.tool_use_id)) : undefined;
    content.push(call === undefined ? block : { ...block, content: [{ type: "text", text: await call() }] });
  }
  return { ...message, message: { ...(message.message as object), content } };
}

const stoppedByHook = (sessionId: unknown): DriverMessage => ({
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 0,
  duration_ms: 0,
  stop_reason: "tool_use",
  result: "",
  session_id: sessionId,
});

const isMainToolResult = (message: DriverMessage): boolean =>
  message.type === "user" && !message.parent_tool_use_id && contentBlocks(message).some((block) => block.type === "tool_result");

const AGENT_TOOLS = new Set(["Agent", "Task"]);

// The Agent calls of a turn that have not ended yet, to answer an interrupt as Claude Code does.
class OpenAgentCalls {
  // tool_use_id of the call -> tool_use_id of the Agent call of its caller (null: the main agent).
  private caller = new Map<string, string | null>();
  private task = new Map<string, string>();

  see(message: DriverMessage): void {
    const parent = typeof message.parent_tool_use_id === "string" ? message.parent_tool_use_id : null;
    if (parent && typeof message.agent_id === "string" && !this.task.has(parent)) this.task.set(parent, message.agent_id);
    if (message.type === "system" && typeof message.tool_use_id === "string") {
      if (message.subtype === "task_started" && typeof message.task_id === "string") this.task.set(message.tool_use_id, message.task_id);
      if (message.subtype === "task_notification") this.caller.delete(message.tool_use_id);
    }
    for (const block of contentBlocks(message)) {
      if (typeof block.id === "string" && block.type === "tool_use" && AGENT_TOOLS.has(String(block.name))) this.caller.set(block.id, parent);
      if (typeof block.tool_use_id === "string" && block.type === "tool_result") this.caller.delete(block.tool_use_id);
    }
  }

  // Measured on Claude Code 2.1.346 (mock Messages API): an interrupt while a foreground subagent works gives,
  // per Agent call of the main agent, a failed tool_result marked "user-rejected", then a "stopped" task
  // notification for each subagent under it that had started, the deepest first, then the interrupt marker.
  interrupt(sessionId: unknown): DriverMessage[] {
    const out: DriverMessage[] = [];
    const below = (id: string): string[] =>
      [...this.caller].filter(([, parent]) => parent === id).flatMap(([child]) => [...below(child), child]);
    for (const [id, parent] of this.caller) {
      if (parent !== null) continue;
      out.push({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", content: `${INTERRUPTED_CALL} Correction to the text above: this call was stopped while running, not refused before it ran.`, is_error: true, tool_use_id: id }] },
        parent_tool_use_id: null,
        session_id: sessionId,
        tool_use_result: "User rejected tool use",
        tool_result_meta: [{ id, non_execution_kind: "user-rejected", call_ended: "stopped_during_run" }],
      });
      for (const call of [...below(id), id]) {
        const taskId = this.task.get(call);
        if (taskId) out.push({ type: "system", subtype: "task_notification", task_id: taskId, tool_use_id: call, status: "stopped", session_id: sessionId });
      }
    }
    if (out.length > 0) out.push({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] }, parent_tool_use_id: null, session_id: sessionId });
    this.caller.clear();
    return out;
  }
}

// As Claude Code, the result of an interrupt carries the session totals; the fake takes those the turn recorded.
const interruptedResult = (sessionId: unknown, recorded: DriverMessage | undefined): DriverMessage => {
  const result: DriverMessage = {
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    num_turns: 0,
    duration_ms: 0,
    errors: ["interrupted"],
    session_id: sessionId,
  };
  for (const key of ["usage", "modelUsage", "total_cost_usd"]) if (recorded?.[key] !== undefined) result[key] = recorded[key];
  return result;
};

export function createFakeDriver(options: FakeDriverOptions): FakeDriver {
  const driver: FakeDriver = {
    started: [],
    sent: [],
    interrupts: 0,
    checks: [],
    start(start) {
      const index = driver.started.length;
      driver.started.push(start);
      let recording = options.perSession?.[index] ?? options.messages;
      const recorded = recording.find((m) => typeof m.session_id === "string")?.session_id;
      if (options.distinctSessionIds && index > 0 && typeof recorded === "string") {
        const renamed = `${recorded}-${index}`;
        recording = recording.map((m) => (m.session_id === recorded ? { ...m, session_id: renamed } : m));
      }
      const turns = options.turnPerSend === false ? [recording] : splitTurns(recording);
      const sessionId = recording.find((m) => typeof m.session_id === "string")?.session_id;
      // One entry per send that has not started a turn yet: its uuid, or null.
      const queued: (string | null)[] = [start.prompt_uuid ?? null];
      let consumed: string[] = [];
      let stopped = false;
      let interruptTurn = false;
      let inTurn = false;
      let toolRoundAhead = false;
      let wake: (() => void) | null = null;
      const poke = () => {
        const w = wake;
        wake = null;
        w?.();
      };
      const sleep = (ms: number) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });

      // As Claude Code 2.1.346: queued_turn_count is 0 also with sends still queued, the uuids are those of
      // the sends this turn consumed.
      const stamp = (message: DriverMessage): DriverMessage => {
        const result: DriverMessage = { ...message, queued_turn_count: 0 };
        delete result.user_message_uuid;
        delete result.user_message_uuids;
        if (options.echoUuids !== false && consumed.length > 0) {
          result.user_message_uuid = consumed[0];
          result.user_message_uuids = [...consumed];
        }
        return result;
      };

      async function* messages(): AsyncGenerator<DriverMessage> {
        let index = 0;
        const bash = new Set<string>();
        const denied = new Set<string>();
        const memoryCalls = new Map<string, () => Promise<string>>();
        // Subagents a stop answer ended: their later messages are not replayed.
        const endedAgents = new Set<unknown>();
        while (!stopped) {
          if (queued.length === 0) {
            await new Promise<void>((resolve) => (wake = resolve));
            continue;
          }
          const uuid = queued.shift();
          consumed = uuid ? [uuid] : [];
          const turn = turns[index++];
          if (!turn) break;
          inTurn = true;
          const agentCalls = new OpenAgentCalls();
          const lastRound = turn.findLastIndex(isMainToolResult);
          for (const [position, recorded] of turn.entries()) {
            toolRoundAhead = position <= lastRound;
            if (options.delayMs) await sleep(options.delayMs);
            if (stopped) return;
            if (interruptTurn) break;
            const agent = recorded.parent_tool_use_id ?? null;
            if (agent !== null && endedAgents.has(agent)) continue;
            // As Claude Code with the PostToolUse and PostToolUseFailure hooks: called for a Bash call that ran, not
            // for a denied or interrupted one. A stop answer ends the session only for a main-thread call that did
            // not fail; from a subagent it ends that subagent; after a failed call it is ignored.
            let stop = false;
            for (const result of toolResults(recorded, bash, denied)) {
              options.effects?.[result.id]?.();
              if (!bash.has(result.id) || denied.has(result.id) || result.interrupted || !start.after_bash) continue;
              let answer: string | null;
              try {
                answer = start.after_bash({ backgrounded: backgrounded(recorded) });
              } catch (err) {
                answer = String(err);
              }
              driver.checks.push({ tool_use_id: result.id, answer });
              if (answer === null || result.failed) continue;
              if (agent === null) stop = true;
              else endedAgents.add(agent);
            }
            const message = start.memory ? await answerMemory(recorded, memoryCalls, start.memory) : recorded;
            toolRoundAhead = position < lastRound;
            agentCalls.see(message);
            if (message.type === "result") {
              inTurn = false;
              yield stamp(message);
            } else yield message;
            if (stop) {
              inTurn = false;
              yield stamp(stoppedByHook(sessionId));
              return;
            }
          }
          inTurn = false;
          toolRoundAhead = false;
          if (interruptTurn) {
            interruptTurn = false;
            yield* agentCalls.interrupt(sessionId);
            yield stamp(interruptedResult(sessionId, turn.find((m) => m.type === "result")));
          }
          if (index >= turns.length) break;
        }
        if (!stopped && options.failWith) throw new Error(options.failWith);
        // An interrupt after the recording is used up gets no answer, and the stream stays open until stop().
        while (!stopped) await new Promise<void>((resolve) => (wake = resolve));
      }

      const session: DriverSession = {
        messages: messages(),
        send(text, uuid) {
          driver.sent.push(text);
          if (options.foldQueued && inTurn && toolRoundAhead && !interruptTurn) {
            if (uuid) consumed.push(uuid);
            return;
          }
          queued.push(uuid ?? null);
          poke();
        },
        async interrupt() {
          driver.interrupts++;
          if (inTurn) interruptTurn = true;
          poke();
        },
        async stop() {
          stopped = true;
          poke();
        },
      };
      return session;
    },
  };
  return driver;
}
