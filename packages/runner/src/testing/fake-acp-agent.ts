import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";

// An agent that speaks the Agent Client Protocol and has no model. Run as a program by acp-test-support.ts.
// argv: a folder for its state, then --model <name> when one was given. The first line of a prompt is a JSON list of steps.
// MODEL_SOCKET, MODEL_TOKEN: the login proxy, for the step "model", which ends the turn when the proxy refuses it.
// FAKE_ACP: how it behaves before the prompt. REPLAY: a recording that it gives back, one process of it per start.

type Fields = Record<string, unknown>;
export type Step =
  | ["text", string]
  | ["thought", string]
  | ["answer", { input: number; output: number }]
  | ["tool", { id: string; name?: string; kind?: string; input?: Fields; output?: string; status?: string; exit?: number; open?: boolean }]
  | ["ask", { id: string; name: string }]
  | ["call", string]
  | ["write", string]
  | ["raw", string]
  | ["flood", number]
  | ["exit", number]
  | ["model", string]
  | ["wait"]
  | ["hang"]
  | ["burst", { lines: number; line: string }]
  | ["end", { stop?: string; ticks?: number; usage?: false; totals?: Record<string, number> }]
  | ["fail", { code: number; message: string; data?: unknown }];

const [dir = ".", , model] = process.argv.slice(2);
const mode = JSON.parse(process.env.FAKE_ACP ?? "{}") as { silent?: string; refuse?: string; protocol?: number; model?: string; models?: string[]; no_resume?: boolean; stderr?: string; exit?: number };
const log = (entry: Fields) => appendFileSync(join(dir, "agent.log"), `${JSON.stringify(entry)}\n`);
const out = (message: Fields): void => void process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const known = join(dir, "sessions.json");
const sessions = (): string[] => (existsSync(known) ? (JSON.parse(readFileSync(known, "utf8")) as string[]) : []);
let session = "";
let cancelled: (() => void) | null = null;
let asked = 0;
const answers = new Map<unknown, (message: Fields) => void>();

log({ start: process.argv.slice(3), pid: process.pid });
if (mode.stderr) process.stderr.write(`${mode.stderr}\n`);
if (mode.exit !== undefined) process.exit(mode.exit);

const update = (fields: Fields, method = "session/update") => out({ method, params: { sessionId: session, update: fields } });
const ask = (method: string, params: Fields) =>
  new Promise<Fields>((resolve) => {
    const id = `a${++asked}`;
    answers.set(id, resolve);
    out({ id, method, params });
  });

const callModel = (body: string) =>
  new Promise<number | undefined>((resolve, reject) => {
    request({ socketPath: process.env.MODEL_SOCKET, method: "POST", path: "/v1/responses", headers: { authorization: `Bearer ${process.env.MODEL_TOKEN}` } }, (res) => res.resume().on("end", () => resolve(res.statusCode)))
      .on("error", reject)
      .end(body);
  });

async function prompt(id: unknown, text: string): Promise<void> {
  const totals = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 10, cacheCreationTokens: 0, numTurns: 0 };
  const waiting = new Promise<"cancelled">((resolve) => (cancelled = () => resolve("cancelled")));
  const end = (stopReason: string, extra: Fields = {}) => out({ id, result: { stopReason, _meta: { usage: { ...totals, inputTokens: totals.inputTokens + 10, costUsdTicks: 1e9, ...extra } } } });
  for (const [kind, arg] of JSON.parse(text.split("\n")[0] ?? "[]") as [string, never][]) {
    const given = arg as Fields;
    if (kind === "text") for (const part of String(arg).match(/[\s\S]{1,7}/g) ?? []) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } });
    else if (kind === "thought") update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: arg } });
    else if (kind === "answer") {
      totals.inputTokens += Number(given.input);
      totals.outputTokens += Number(given.output);
      totals.numTurns++;
      update({ sessionUpdate: "response_completed", usage: { input_tokens: given.input, output_tokens: given.output, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 } }, "_x.ai/session_notification");
    } else if (kind === "tool") {
      const meta = { _meta: { "x.ai/tool": { name: given.name ?? "run_terminal_command", kind: given.kind ?? "execute" } } };
      update({ sessionUpdate: "tool_call", toolCallId: given.id, title: given.name, rawInput: given.input ?? { command: "true" }, ...meta });
      if (given.open === true) continue;
      update({ sessionUpdate: "tool_call_update", toolCallId: given.id, content: [{ type: "content", content: { type: "text", text: "what the command is for" } }], ...meta });
      const exit = given.exit === undefined ? {} : { rawOutput: { exit_code: given.exit } };
      update({ sessionUpdate: "tool_call_update", toolCallId: given.id, status: given.status ?? "completed", content: [{ type: "content", content: { type: "text", text: given.output ?? "" } }], ...exit });
    } else if (kind === "ask") {
      const answer = await ask("session/request_permission", {
        sessionId: session,
        toolCall: { toolCallId: given.id, title: given.name },
        options: ["allow_always", "allow_once", "reject_once"].map((one) => ({ optionId: `o-${one}`, name: one, kind: one })),
      });
      log({ permission: answer.result });
      if (!JSON.stringify(answer).includes("o-allow")) return end("cancelled");
    } else if (kind === "call") log({ answer: await ask(String(arg), {}) });
    else if (kind === "write") writeFileSync(String(arg), "from the agent\n");
    else if (kind === "raw") process.stdout.write(`${String(arg)}\n`);
    else if (kind === "flood") process.stdout.write("x".repeat(Number(arg)));
    else if (kind === "burst") for (let n = 0; n < Number(given.lines); n++) process.stdout.write(`${String(given.line).replaceAll("#", String(n))}\n`);
    else if (kind === "exit") process.exit(Number(arg));
    else if (kind === "model") {
      const status = await Promise.race([callModel(arg), waiting]);
      if (status === "cancelled") return end(status);
      if (status !== 200) return out({ id, error: { code: -32603, message: `the model answered ${status}` } });
    } else if (kind === "wait") return end(await waiting);
    else if (kind === "hang") return;
    else if (kind === "fail") return out({ id, error: arg });
    else if (kind === "end") {
      if (given.usage === false) return out({ id, result: { stopReason: given.stop ?? "end_turn" } });
      return end(String(given.stop ?? "end_turn"), { ...(given.ticks === undefined ? {} : { costUsdTicks: given.ticks }), ...(given.totals as Fields | undefined) });
    }
  }
  end("end_turn");
}

function answer(message: Fields): void {
  const { id, method } = message;
  const params = (message.params ?? {}) as Fields;
  if (typeof method !== "string") return answers.get(id)?.(message);
  log({ method, params });
  if (method === "session/cancel") return cancelled?.();
  if (mode.silent === method) return;
  if (mode.refuse === method) return out({ id, error: { code: -32000, message: `no ${method} today` } });
  const current = mode.model ?? model ?? "fake-1";
  const models = { currentModelId: current, availableModels: (mode.models ?? ["fake-1", "fake-2"]).map((modelId) => ({ modelId })) };
  if (method === "initialize") {
    return out({ id, result: { protocolVersion: mode.protocol ?? 1, agentCapabilities: { sessionCapabilities: mode.no_resume ? {} : { resume: {} } }, _meta: { agentVersion: "9.9" } } });
  }
  if (method === "session/new") {
    session = `fake-session-${sessions().length + 1}`;
    writeFileSync(known, JSON.stringify([...sessions(), session]));
    return out({ id, result: { sessionId: session, models } });
  }
  if (method === "session/resume") {
    if (!sessions().includes(String(params.sessionId))) return out({ id, error: { code: -32002, message: "no such session" } });
    session = String(params.sessionId);
    // What an agent says of the earlier conversation is not part of the next turn.
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "from before" } });
    return out({ id, result: { models } });
  }
  if (method === "session/set_config_option") return out({ id, result: { configOptions: [{ id: "model", currentValue: params.value }] } });
  if (method === "session/prompt") return void prompt(id, (params.prompt as { text: string }[])[0]?.text ?? "");
  out({ id, result: {} });
}

function replay(path: string): void {
  const starts = readFileSync(join(dir, "agent.log"), "utf8").split("\n").filter((line) => line.startsWith('{"start"')).length;
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { process: number; message: Fields });
  const mine = lines.filter((line) => line.process === starts).map((line) => line.message);
  const until = (last: (message: Fields) => boolean) => {
    while (mine.length > 0) {
      const next = mine.shift() as Fields;
      out(next);
      if (last(next)) return;
    }
  };
  createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line) as Fields;
    log({ method: message.method, params: message.params });
    // The recorded turn was cancelled while its command ran.
    const running = (one: Fields) => ((one.params as Fields | undefined)?.update as Fields | undefined)?.status === "in_progress";
    if (message.method === "session/cancel") until((one) => one.id === 4);
    else until((one) => one.id === message.id || running(one));
  });
}

if (process.env.REPLAY) replay(process.env.REPLAY);
else createInterface({ input: process.stdin }).on("line", (line) => answer(JSON.parse(line) as Fields));
