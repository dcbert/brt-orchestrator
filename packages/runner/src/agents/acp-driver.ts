import { randomBytes } from "node:crypto";
import { POLICY_DENIED, RESUME_FAILED, type DriverSession, type SessionDriver, type StartSessionOptions } from "@brt/testkit";
import { errorText } from "../runs/run-state.ts";
import { OutputQueue } from "../session/output-queue.ts";
import { AcpConnection, AcpError, fields, type Fields } from "./acp-connection.ts";
import { ACP_COST, ACP_SESSION, ACP_TURN, ACP_UPDATE, MAX_OPEN_TOOLS, toolId, toolUpdate, turnCost, type AcpTurn, type CutReason, type TurnCost } from "./acp-mapper.ts";
import type { AgentProcess, AgentProfile, LaunchAgent } from "./agent-process.ts";
import { agentTitle } from "./profiles.ts";

const PROTOCOL = 1;
export const ACP_TIMES = {
  launch_ms: 60_000,
  // One call of the handshake.
  call_ms: 60_000,
  // From session/cancel to the end of the turn.
  interrupt_ms: 15_000,
  // The sandbox takes up to 16 s when it has to kill what is left.
  stop_ms: 20_000,
  // Between two checks of the guarded files during a turn. Each one holds up the whole runner.
  check_ms: 1_000,
};
export type AcpTimes = typeof ACP_TIMES;

// The updates of one turn that become events, and the requests. Each event is written to the disk with a flush. A turn has
// at most 500 requests to the model, so this leaves room for 20 tool calls in each. Pieces of text and the progress of a
// call are not counted.
const MAX_TURN_UPDATES = 20_000;
// The launcher has limits of its own. Commands of the server and the service manager do not wait much longer.
const LATE_LAUNCH_MS = 20_000;
// An interrupted answer goes on at the service, often for more than a minute, and tells its cost at the end. Until then it
// counts as much as the dearest answer of the session, or this much when there is none.
const OPEN_ANSWER_USD = 0.1;
const MAX_OPEN_ANSWERS = 3;
const costNow = ({ turn, process }: { turn: AcpTurn; process: AgentProcess | undefined }): TurnCost => {
  const use = process?.model_use?.();
  return turnCost(use === undefined ? turn : { ...turn, model_use: use });
};
/** What the person has to know of a launch: a note of the sandbox. */
export const ACP_NOTE = "acp.note";

// The id of a session in BRT: the agent's id of the conversation, the name of its home folder, and one more mark when it
// goes on with the conversation of an earlier session. The agent chooses only the first part, so it cannot take the id of
// another session, and after a restart of the runner the id still says which home the conversation is in.
const SESSION_ID = /^([A-Za-z0-9._:-]{1,150})~([a-z0-9-]{8,32})(?:~[0-9a-f]+)?$/;
const AGENT_SESSION_ID = /^[A-Za-z0-9._:-]{1,150}$/;
const mark = (): string => randomBytes(8).toString("hex");
const MODEL = /^[A-Za-z0-9][\w.:/@[\]-]{0,199}$/;

interface Prompt {
  text: string;
  uuid: string | undefined;
  cut: CutReason | null;
  sent: boolean;
  denied: boolean;
  calls: number;
  updates: number;
  output: boolean;
  // Ends the wait for the answer to the prompt: null when there will be none, or the reason to end the session.
  settle: (failure: Error | null) => void;
}

interface Link {
  process: AgentProcess;
  rpc: AcpConnection;
  capabilities: Fields;
  version: string | undefined;
}

/**
 * One session of an agent that speaks the Agent Client Protocol.
 *
 * The agent runs only during a turn. Its process is stopped before the end of the turn is reported, and the next prompt
 * starts it again with the same conversation. So nothing that the agent left behind can change the clone while the gates
 * read it, and a session that waits for a person holds no memory.
 */
class AcpSession implements DriverSession {
  readonly messages = new OutputQueue();
  private readonly profile: AgentProfile;
  private readonly launch: LaunchAgent;
  private readonly options: StartSessionOptions;
  private readonly times: AcpTimes;
  private readonly title: string;
  private readonly finished: Promise<void>;
  private readonly halt = new AbortController();
  private readonly prompts: Prompt[] = [];
  private wake: (() => void) | null = null;
  private current: Prompt | null = null;
  private link: Link | null = null;
  // The id that the agent knows the conversation by.
  private conversation: string | null = null;
  private home = mark();
  private announced = false;
  // Notes of the sandbox: those in the log of the run, and those that the agent has read.
  private readonly logged = new Set<string>();
  private readonly told = new Set<string>();
  // The tool calls that did not end, and whether each is a command.
  private readonly tools = new Map<string, boolean>();
  private checkedAt = -Infinity;
  private check: NodeJS.Timeout | undefined;
  // The turns that ended, each with its process, whose count of the model can still grow for some time, and with the cost
  // that was reported last.
  private readonly turns: { turn: AcpTurn; process: AgentProcess | undefined; reported: TurnCost }[] = [];

  constructor(launch: LaunchAgent, profile: AgentProfile, options: StartSessionOptions, times: AcpTimes) {
    this.launch = launch;
    this.profile = profile;
    this.options = options;
    this.times = times;
    this.title = agentTitle(profile.name);
    this.messages.onEmpty = () => this.link?.rpc.resume();
    this.send(options.resume?.prompt ?? options.prompt, options.prompt_uuid);
    this.finished = this.run();
  }

  send(text: string, uuid?: string): void {
    this.prompts.push({ text, uuid, cut: null, sent: false, denied: false, calls: 0, updates: 0, output: false, settle: () => undefined });
    this.wake?.();
  }

  async interrupt(): Promise<void> {
    const open = this.current ?? this.prompts[0];
    if (open !== undefined) this.cut(open, "interrupt");
  }

  async stop(): Promise<void> {
    this.halt.abort();
    this.wake?.();
    this.link?.rpc.fail("the session was stopped");
    await this.finished;
  }

  private async run(): Promise<void> {
    let failure: Error | undefined;
    try {
      while (!this.halt.signal.aborted) {
        const next = this.prompts.shift();
        if (next === undefined) {
          await new Promise<void>((resolve) => (this.wake = resolve));
          this.wake = null;
          continue;
        }
        this.current = next;
        await this.turn(next);
        this.current = null;
      }
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
    }
    this.current = null;
    try {
      const problem = await this.disconnect();
      if (problem !== null) failure ??= new Error(problem);
    } catch (err) {
      failure ??= err as Error;
    }
    // A command ended, and its check still waited.
    if (this.check !== undefined) {
      clearTimeout(this.check);
      try {
        this.checkFiles();
      } catch (err) {
        failure = err as Error;
      }
    }
    this.messages.end(this.halt.signal.aborted ? undefined : failure);
  }

  private async turn(prompt: Prompt): Promise<void> {
    const began = performance.now();
    const ended = (rest: Partial<AcpTurn>, process?: AgentProcess): void => {
      const turn: AcpTurn = { ...rest, sent: prompt.sent, model_calls: prompt.calls, model_output: prompt.output && this.profile.reports_cost === true, duration_ms: performance.now() - began };
      if (prompt.cut !== null) turn.cut = prompt.cut;
      if (prompt.denied) turn.denied = true;
      if (prompt.uuid !== undefined) turn.user_message_uuid = prompt.uuid;
      this.correctCosts();
      const reported = turnCost(turn);
      this.turns.push({ turn, process, reported });
      this.messages.push({ type: ACP_TURN, ...turn });
      if (!reported.known) {
        void process?.answers_ended?.().then(() => {
          // For the server, a cost that comes during a turn is one of that turn. So it waits for the end of it.
          if (this.current === null && this.prompts.length === 0) this.correctCosts();
          else this.limitLaunch();
        });
      }
    };
    const refused = this.overBudget();
    if (refused !== null) return ended({ refused });
    const link = await this.connect(prompt);
    const answer = prompt.cut === null ? await this.ask(link, prompt) : {};
    link.process.end_turn?.();
    const login_problem = link.process.login_problem?.() ?? null;
    const not_ended = await this.disconnect();
    const model_use = link.process.model_use?.();
    const over = link.process.over_budget?.() ?? null;
    clearTimeout(this.check);
    this.check = undefined;
    this.checkFiles();
    const spent = this.cost().usd + (turnCost({ ...answer, sent: true, model_calls: prompt.calls, duration_ms: 0, ...(model_use === undefined ? {} : { model_use }) }).usd ?? 0);
    const refusedCall = over === null ? null : this.budgetText(over === "spent" ? spent : null, `stopped ${this.title} before its next model call`, this.budget(this.options.limits.max_cost_usd ?? 0).open ?? 0);
    ended({ ...answer, ...(refusedCall === null ? {} : { refused: refusedCall }), ...(model_use === undefined ? {} : { model_use }), ...(not_ended === null ? {} : { not_ended }), ...(login_problem === null ? {} : { login_problem }) }, link.process);
  }

  // What is not known of the earlier turns, and what the open answers count until they tell their cost. open: null when the
  // limit cannot be kept with a guess.
  private budget(max: number): { spent: number; open: number | null } {
    const spent = this.cost().usd;
    let open = 0;
    let dearest = 0;
    for (const one of this.turns) {
      const use = one.process?.model_use?.();
      dearest = Math.max(dearest, use?.dearest_usd ?? 0);
      if (costNow(one).known) continue;
      if (use === undefined || use.open === 0 || use.requests - use.counted > use.open) return { spent, open: null };
      open += use.open;
    }
    if (open > MAX_OPEN_ANSWERS) return { spent, open: null };
    // Without a known answer the guess is never the reason to refuse: something is left for the next turn.
    return { spent, open: dearest > 0 ? open * dearest : Math.min(open * OPEN_ANSWER_USD, Math.max(0, max - spent) / 2) };
  }

  // The launch that runs gets its budget again when the cost of an earlier answer is known.
  private limitLaunch(): void {
    const max = this.options.limits.max_cost_usd;
    if (max === undefined) return;
    const { spent, open } = this.budget(max);
    if (open !== null) this.link?.process.limit_cost?.(Math.max(0, max - spent - open));
  }

  private cost(): { usd: number; known: boolean } {
    const all = this.turns.map(costNow);
    return { usd: all.reduce((sum, { usd }) => sum + (usd ?? 0), 0), known: all.every(({ known }) => known) };
  }

  private correctCosts(): void {
    for (const [index, one] of this.turns.entries()) {
      const now = costNow(one);
      if (now.usd === one.reported.usd && now.known === one.reported.known) continue;
      one.reported = now;
      this.messages.push({ type: ACP_COST, turn: index, ...now });
    }
  }

  // spent: null when a cost is not known.
  private budgetText(spent: number | null, what: string, open = 0): string {
    const max = `$${(this.options.limits.max_cost_usd ?? 0).toFixed(2)}`;
    return spent === null ? `${this.title} did not say what an earlier answer cost, so the limit of ${max} cannot be kept and the runner ${what}` : `the session has used $${spent.toFixed(2)} of its ${max}${open > 0 ? `, and an answer that is not finished counts as $${open.toFixed(2)} until its cost is known` : ""}, so the runner ${what}`;
  }

  private overBudget(): string | null {
    const max = this.options.limits.max_cost_usd;
    if (max === undefined) return null;
    const { spent, open } = this.budget(max);
    const what = `did not send this message to ${this.title}`;
    if (spent >= max || open === null) return this.budgetText(spent >= max ? spent : null, what);
    return spent + open >= max ? this.budgetText(spent, what, open) : null;
  }

  // What is left of the limit, for the login proxy, which keeps it during the turn.
  private launchOptions(): StartSessionOptions {
    const { limits } = this.options;
    if (limits.max_cost_usd === undefined) return this.options;
    const { spent, open } = this.budget(limits.max_cost_usd);
    return { ...this.options, limits: { ...limits, max_cost_usd: Math.max(0, limits.max_cost_usd - spent - (open ?? 0)) } };
  }

  // Waits for the work, at most ms, and not after a stop.
  private limited<T>(work: Promise<T>, ms: number, late: string): Promise<T> {
    const { signal } = this.halt;
    return new Promise((resolve, reject) => {
      const stopped = () => reject(new Error("the session was stopped"));
      const timer = setTimeout(() => reject(new Error(late)), ms);
      if (signal.aborted) stopped();
      signal.addEventListener("abort", stopped, { once: true });
      void work.then(resolve, reject).finally(() => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stopped);
      });
    });
  }

  private call(link: Link, method: string, params: Fields): Promise<Fields> {
    return link.rpc.request(method, params, this.times.call_ms);
  }

  // The agent, logged in, with the conversation of this session open.
  private async connect(prompt: Prompt): Promise<Link> {
    if (this.conversation !== null) {
      const link = await this.start();
      try {
        await this.load(link, this.conversation);
      } catch (err) {
        throw new Error(`the conversation with ${this.title} could not be opened again: ${errorText(err)}`, { cause: err });
      }
      return link;
    }
    const { resume } = this.options;
    if (resume !== undefined && !this.announced) {
      const [, earlier, home] = SESSION_ID.exec(resume.session_id) ?? [];
      let started = false;
      try {
        if (earlier === undefined || home === undefined) throw new Error("its id is not valid");
        this.home = home;
        const link = await this.start();
        started = true;
        const model = await this.load(link, earlier);
        this.conversation = earlier;
        this.announce(link, `${earlier}~${home}~${mark().slice(0, 8)}`, model);
        return link;
      } catch (err) {
        if (this.halt.signal.aborted || (this.home === home && !started)) throw err;
        const problem = await this.disconnect();
        if (problem !== null) throw new Error(problem, { cause: err });
        this.home = mark();
        this.messages.push({ type: RESUME_FAILED, reason: errorText(err) });
        prompt.text = this.options.prompt;
      }
    }
    const link = await this.start();
    const opened = await this.call(link, "session/new", { cwd: link.process.cwd, mcpServers: [] });
    const id = opened.sessionId;
    if (typeof id !== "string" || !AGENT_SESSION_ID.test(id)) throw new Error(`${this.title} gave its session no valid id`);
    this.conversation = id;
    this.announce(link, `${id}~${this.home}`, await this.chooseModel(link, id, opened));
    return link;
  }

  private async start(): Promise<Link> {
    const { model } = this.options;
    if (model !== undefined && !MODEL.test(model)) throw new Error(`"${model}" is not a valid name of a model`);
    const launching = this.launch(this.profile, this.launchOptions(), this.home);
    let process: AgentProcess;
    try {
      process = await this.limited(launching, this.times.launch_ms, `${this.title} did not start within ${this.times.launch_ms / 1000} s`);
    } catch (err) {
      // Its process may come in this moment. The end of the session says that nothing of it runs, so that waits for it.
      const gone = launching.then((late) => late.stop()).catch(() => undefined);
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([gone, new Promise((resolve) => (timer = setTimeout(resolve, Math.min(LATE_LAUNCH_MS, this.times.stop_ms))))]);
      clearTimeout(timer);
      throw err;
    }
    const rpc = new AcpConnection(process.child, this.title, {
      notification: (method, params) => this.notified(method, params),
      request: (method, params) => (method === "session/request_permission" ? this.permission(params) : undefined),
      behind: () => !this.messages.empty,
    });
    const link: Link = { process, rpc, capabilities: {}, version: undefined };
    this.link = link;
    this.limitLaunch();
    for (const note of process.notes ?? []) {
      if (this.logged.has(note)) continue;
      this.logged.add(note);
      this.messages.push({ type: ACP_NOTE, text: note });
    }
    if (this.halt.signal.aborted) throw new Error("the session was stopped");
    const hello = await this.call(link, "initialize", { protocolVersion: PROTOCOL, clientCapabilities: {} });
    if (hello.protocolVersion !== PROTOCOL) throw new Error(`${this.title} speaks version ${typeof hello.protocolVersion === "number" ? hello.protocolVersion : "unknown"} of the Agent Client Protocol, and the runner speaks version ${PROTOCOL}`);
    link.capabilities = fields(hello.agentCapabilities);
    const version = fields(hello.agentInfo).version ?? fields(hello._meta).agentVersion;
    if (typeof version === "string") link.version = version.slice(0, 100);
    if (this.profile.auth_method !== undefined) {
      try {
        await this.call(link, "authenticate", { methodId: this.profile.auth_method });
      } catch (err) {
        if (err instanceof AcpError) throw new Error(`${this.title} did not accept its login on this worker: ${err.message}`, { cause: err });
        throw err;
      }
    }
    return link;
  }

  // Returns the model.
  private async load(link: Link, id: string): Promise<string | undefined> {
    const method = fields(link.capabilities.sessionCapabilities).resume !== undefined ? "session/resume" : link.capabilities.loadSession === true ? "session/load" : null;
    if (method === null) throw new Error(`${this.title} cannot go on with a conversation`);
    return this.chooseModel(link, id, await this.call(link, method, { sessionId: id, cwd: link.process.cwd, mcpServers: [] }));
  }

  // The model is named when the agent starts. An agent that goes on with another one is asked once more, and the session
  // ends when that does not help: another model has another price.
  private async chooseModel(link: Link, sessionId: string, opened: Fields): Promise<string | undefined> {
    const { model } = this.options;
    const named = (answer: Fields): string | undefined => {
      const { model_prefix: prefix = "" } = this.profile;
      const name = currentModel(answer);
      return name?.startsWith(prefix) ? name.slice(prefix.length) : name;
    };
    const now = named(opened);
    if (model === undefined || now === model) return now;
    const known = knownModels(opened);
    const has = known.length > 0 ? `. It has: ${known.join(", ")}` : "";
    if (known.length > 0 && !known.includes(model)) throw new Error(`${this.title} has no model "${model}" for the login of this worker${has}`);
    let changed: Fields;
    try {
      changed = await this.call(link, "session/set_config_option", { sessionId, configId: "model", value: model });
    } catch (err) {
      if (!(err instanceof AcpError)) throw err;
      throw new Error(`${this.title} did not take the model "${model}": ${err.message}${has}`, { cause: err });
    }
    if (named(changed) !== model) throw new Error(`${this.title} did not take the model "${model}"${has}`);
    return model;
  }

  private announce(link: Link, id: string, model: string | undefined): void {
    this.announced = true;
    this.messages.push({ type: ACP_SESSION, session_id: id, agent_version: link.version, model, cwd: this.options.cwd, permission_mode: "always-approve", free_model: link.process.free_model });
  }

  private async ask(link: Link, prompt: Prompt): Promise<Partial<AcpTurn>> {
    const settled = new Promise<Partial<AcpTurn>>((resolve, reject) => {
      prompt.settle = (failure) => (failure === null ? resolve({}) : reject(failure));
    });
    this.tools.clear();
    const notes = (link.process.notes ?? []).filter((note) => !this.told.has(note));
    for (const note of notes) this.told.add(note);
    const text = notes.length === 0 ? prompt.text : `${prompt.text}\n\nNotes of the runner about this session. Name each of them in your answer, so that the person knows what you did not see:\n${notes.map((note) => `- ${note}`).join("\n")}`;
    prompt.sent = true;
    const answer = link.rpc.request("session/prompt", { sessionId: this.conversation, prompt: [{ type: "text", text }] }).then(
      (result) => ({ result }),
      (err: unknown) => {
        if (err instanceof AcpError) return { error: { code: err.code, message: err.message } };
        throw err;
      },
    );
    return Promise.race([answer, settled]);
  }

  private cut(prompt: Prompt, reason: CutReason): void {
    if (prompt.cut !== null) return;
    prompt.cut = reason;
    if (!prompt.sent) return;
    this.link?.rpc.notify("session/cancel", { sessionId: this.conversation });
    setTimeout(() => prompt.settle(null), this.times.interrupt_ms).unref();
  }

  private notified(method: string, params: Fields): void {
    const prompt = this.current;
    // Grok sends what ACP has no update for under a method of its own.
    if (method !== "session/update" && !/^_?x\.ai\/session_notification$/.test(method)) return;
    if (prompt?.sent !== true || params.sessionId !== this.conversation) return;
    const update = fields(params.update);
    const tool = toolUpdate(update);
    this.counted(prompt, update.sessionUpdate, tool?.done === true);
    this.messages.push({ type: ACP_UPDATE, update });
    if (update.sessionUpdate === "response_completed") prompt.calls++;
    if (this.profile.calls_from_proxy) prompt.calls = this.link?.process.model_use?.().requests ?? 0;
    const max = this.options.limits.max_turns;
    if (max !== undefined && update.sessionUpdate === "tool_call" && prompt.calls >= max) this.cut(prompt, "max_turns");
    if (tool === null) return;
    const shell = tool.shell || this.tools.get(tool.id) === true;
    if (!tool.done) {
      this.tools.set(tool.id, shell);
      if (this.tools.size > MAX_OPEN_TOOLS) this.link?.rpc.fail(`${this.title} has more than ${MAX_OPEN_TOOLS} open tool calls`);
      return;
    }
    this.tools.delete(tool.id);
    if (shell) this.checkSoon(prompt);
  }

  private counted(prompt: Prompt, kind: unknown, done: boolean): void {
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "tool_call" || kind === "response_completed") prompt.output = true;
    if (!done && kind !== "tool_call" && kind !== "response_completed") return;
    if (++prompt.updates > MAX_TURN_UPDATES) this.link?.rpc.fail(`${this.title} sent more than ${MAX_TURN_UPDATES} updates in one turn`);
  }

  // Now, or as soon as the last check is old enough: one check then stands for every command that ended since.
  private checkSoon(prompt: Prompt): void {
    if (this.check !== undefined) return;
    const check = (): void => {
      this.check = undefined;
      if (this.current !== prompt) return;
      try {
        this.checkFiles();
      } catch (err) {
        prompt.settle(err as Error);
      }
    };
    const wait = this.checkedAt + this.times.check_ms - performance.now();
    if (wait <= 0) check();
    else this.check = setTimeout(check, wait).unref();
  }

  // The check of the guarded files. It throws the reason when the session may not go on.
  private checkFiles(): void {
    let reason: string | null;
    try {
      reason = this.options.after_bash?.({ backgrounded: false }) ?? null;
    } catch (err) {
      reason = `the check of the protected files failed: ${errorText(err)}`;
    }
    this.checkedAt = performance.now();
    if (reason !== null) throw new Error(reason);
  }

  private permission(params: Fields): Fields {
    const write = this.options.workspace !== undefined;
    if (this.current !== null) this.counted(this.current, "request", true);
    const choices = Array.isArray(params.options) ? params.options.map(fields) : [];
    const find = (kind: string) => {
      const id = choices.find((choice) => choice.kind === kind)?.optionId;
      return typeof id === "string" && id.length <= 200 ? id : undefined;
    };
    const option = write ? (find("allow_once") ?? find("allow_always")) : (find("reject_once") ?? find("reject_always"));
    const call = fields(params.toolCall);
    if (!write || option === undefined) {
      if (this.current !== null) this.current.denied = true;
      const name = fields(fields(call._meta)["x.ai/tool"]).name ?? call.kind ?? call.title;
      this.messages.push({
        type: POLICY_DENIED,
        name: typeof name === "string" ? name.slice(0, 200) : "unknown",
        reason: write ? "the agent asked for a permission in a way that the runner cannot answer" : "this session is read-only, so the runner allows no call that asks for a permission",
        ...(typeof call.toolCallId === "string" && call.toolCallId !== "" ? { tool_use_id: toolId(call.toolCallId) } : {}),
      });
    }
    return { outcome: option === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: option } };
  }

  // Ends the process of the agent and everything it started. Returns why this was not clean: something was left and had
  // to be killed, so it may have written after the agent was gone.
  private async disconnect(): Promise<string | null> {
    const link = this.link;
    if (link === null) return null;
    this.link = null;
    link.rpc.fail("the agent was stopped");
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${this.title} did not stop within ${this.times.stop_ms / 1000} s`)), this.times.stop_ms)));
    try {
      const stopped = link.process.stop().then(
        () => null,
        (err: unknown) => `the sandbox of ${this.title} did not end cleanly: ${errorText(err)}`,
      );
      return await Promise.race([stopped, late]);
    } catch (err) {
      link.process.child.kill("SIGKILL");
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

const modelOption = (answer: Fields): Fields => (Array.isArray(answer.configOptions) ? answer.configOptions.map(fields).find((option) => option.id === "model") : undefined) ?? {};

function currentModel(answer: Fields): string | undefined {
  const model = modelOption(answer).currentValue ?? fields(answer.models).currentModelId;
  return typeof model === "string" && MODEL.test(model) ? model : undefined;
}

function knownModels(answer: Fields): string[] {
  const { availableModels } = fields(answer.models);
  const { options } = modelOption(answer);
  const ids = Array.isArray(availableModels) ? availableModels.map((one) => fields(one).modelId) : Array.isArray(options) ? options.map((one) => fields(one).value) : [];
  return ids.filter((id): id is string => typeof id === "string" && MODEL.test(id)).slice(0, 30);
}

export function createAcpDriver(launch: LaunchAgent, profile: AgentProfile, times: Partial<AcpTimes> = {}): SessionDriver {
  return { start: (options) => new AcpSession(launch, profile, options, { ...ACP_TIMES, ...times }) };
}
