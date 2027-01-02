import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Event } from "@brt/protocol";
import { FIXTURES, type DriverSession, type StartSessionOptions } from "@brt/testkit";
import { must, waitFor } from "../testing/test-support.ts";
import { FAKE_PROFILE, fakeLaunch, steps } from "../testing/acp-test-support.ts";
import { guardEvent } from "../hub/event-guard.ts";
import { ACP_NOTE, ACP_TIMES, createAcpDriver, type AcpTimes } from "./acp-driver.ts";
import { AcpMapper } from "./acp-mapper.ts";
import type { LaunchAgent, ModelUse } from "./agent-process.ts";
import { startModelProxy } from "./model-proxy.ts";

const NO_USE: ModelUse = { requests: 0, counted: 0, open: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, dearest_usd: 0 };

let dir: string;
let env: Record<string, string>;
let fake: ReturnType<typeof fakeLaunch>;
const open: DriverSession[] = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "brt-acp-")));
  env = {};
  fake = fakeLaunch(dir, () => env);
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((session) => session.stop()));
  rmSync(dir, { recursive: true, force: true });
});

const behave = (mode: Record<string, unknown>) => (env = { FAKE_ACP: JSON.stringify(mode) });

function start(prompt: string, over: Partial<StartSessionOptions> = {}, times: Partial<AcpTimes> = {}, launch: LaunchAgent = fake.launch) {
  const session = createAcpDriver(launch, FAKE_PROFILE, times).start({ cwd: dir, limits: {}, workspace: { root: dir, protected: [] }, prompt, ...over });
  open.push(session);
  const mapper = new AcpMapper("grok");
  const events: Event[] = [];
  const state: { error: string | null; done: boolean } = { error: null, done: false };
  const over_ = (async () => {
    try {
      for await (const message of session.messages) events.push(...mapper.map(message).map(({ event }) => event));
    } catch (err) {
      state.error = (err as Error).message;
    }
    state.done = true;
  })();
  const of = <T extends Event["type"]>(type: T) => events.filter((event): event is Extract<Event, { type: T }> => event.type === type);
  const turn = async (n: number) => {
    await waitFor(() => of("turn.ended").length >= n || state.done);
    return must(of("turn.ended")[n - 1]);
  };
  const failed = async () => {
    await over_;
    return state.error;
  };
  return { session, mapper, events, of, turn, failed, state };
}

describe("a session", () => {
  it("starts, runs a turn and gives whole messages, tools, usage and cost", async () => {
    const text = `Done.\n\n${"```json"}\n{"summary":"${"x".repeat(300)}"}\n${"```"}`;
    const run = start(
      steps(["thought", "hm"], ["text", "I look first."], ["answer", { input: 100, output: 5 }], ["tool", { id: "t1", input: { command: "ls" }, output: "a.js" }], ["text", text], ["answer", { input: 50, output: 7 }]),
      { prompt_uuid: "u1" },
    );
    const ended = await run.turn(1);
    expect(run.events.map((event) => event.type)).toEqual(["session.started", "message.assistant", "tool.started", "tool.finished", "message.assistant", "usage.updated", "turn.ended"]);
    expect(run.of("session.started")[0]).toMatchObject({ agent: "grok", agent_version: "9.9", model: "fake-1", cwd: dir, permission_mode: "always-approve" });
    expect(run.of("session.started")[0]).not.toHaveProperty("free_model");
    expect(run.mapper.session_id).toBe(`fake-session-1~${fake.launched[0]?.home}`);
    expect(run.of("message.assistant").map((event) => event.text)).toEqual(["I look first.", text]);
    expect(run.of("tool.started")[0]).toEqual({ type: "tool.started", tool_use_id: "t1", name: "run_terminal_command", input: { command: "ls" } });
    expect(run.of("tool.finished")[0]).toEqual({ type: "tool.finished", tool_use_id: "t1", is_error: false, output: "a.js", truncated: false });
    const usage = { input_tokens: 150, output_tokens: 12, cache_read_tokens: 10, cache_creation_tokens: 0, cost_usd_estimate: 0.1 };
    expect(ended).toMatchObject({ outcome: "success", usage, num_turns: 2, summary: text });
    expect(run.of("usage.updated")[0]?.usage).toEqual(usage);
  });

  it("runs the agent only during a turn and opens the same conversation for the next message", async () => {
    const run = start(steps(["text", "one"]), { prompt_uuid: "u1" });
    await run.turn(1);
    expect(fake.launched.map((one) => one.stopped)).toEqual([true]);
    run.session.send(steps(["text", "two"]), "u2");
    run.session.send(steps(["text", "three"]), "u3");
    await run.turn(3);
    expect(run.of("session.started")).toHaveLength(1);
    expect(run.of("message.assistant").map((event) => event.text)).toEqual(["one", "two", "three"]);
    expect(run.of("usage.updated").at(-1)?.usage.cost_usd_estimate).toBeCloseTo(0.3);
    expect(run.of("turn.ended").at(-1)?.usage?.cost_usd_estimate).toBeCloseTo(0.1);
    expect(fake.calls("session/resume").map((call) => call.params?.sessionId)).toEqual(["fake-session-1", "fake-session-1"]);
    expect(fake.launched.every((one) => one.stopped)).toBe(true);
  });

  it("goes on with the conversation of an ended session under an id of its own, again and again", async () => {
    const first = start(steps(["text", "one"]));
    await first.turn(1);
    await first.session.stop();
    const second = start("full", { resume: { session_id: must(first.mapper.session_id), prompt: steps(["text", "two"]) } });
    await second.turn(1);
    expect(second.mapper.session_id).toMatch(/^fake-session-1~[0-9a-f]{16}~[0-9a-f]{8}$/);
    expect(second.of("message.assistant").map((event) => event.text)).toEqual(["two"]);
    const third = start("full", { resume: { session_id: must(second.mapper.session_id), prompt: steps(["text", "three"]) } });
    await third.turn(1);
    expect(third.mapper.session_id).not.toBe(second.mapper.session_id);
    expect(fake.calls("session/new")).toHaveLength(1);
    const homes = fake.launched.map((one) => one.home);
    expect(homes).toEqual([homes[0], homes[0], homes[0]]);
  });

  it("gives every session a home folder of its own, the same one for all of its turns", async () => {
    const first = start(steps(["text", "one"]));
    await first.turn(1);
    first.session.send(steps(["text", "two"]));
    await first.turn(2);
    await start(steps(["text", "other"])).turn(1);
    const [one, again, other] = fake.launched.map((each) => each.home);
    expect(one).toMatch(/^[a-z0-9-]{16}$/);
    expect(again).toBe(one);
    expect(other).not.toBe(one);
  });

  it.each([["an unknown conversation", {}, `gone~${"ab".repeat(8)}`], ["an agent that cannot resume", { no_resume: true }, `gone~${"ab".repeat(8)}`], ["an id without a home", {}, "gone"], ["a home that is a path", {}, "gone~../../etc"]])("starts with the full prompt and says so: %s", async (_name, mode, session_id) => {
    behave(mode);
    const run = start(steps(["text", "from the start"]), { resume: { session_id, prompt: steps(["text", "short"]) } });
    await run.turn(1);
    expect(run.events[0]).toMatchObject({ type: "log", level: "warn", message: expect.stringContaining("could not be loaded") });
    expect(run.of("message.assistant").map((event) => event.text)).toEqual(["from the start"]);
    const home = must(fake.launched.at(-1)).home;
    expect(home).not.toContain("abab");
    expect(run.mapper.session_id).toBe(`fake-session-1~${home}`);
  });
});

describe("the model", () => {
  it("is given to the program", async () => {
    const run = start(steps(), { model: "fake-2" });
    await run.turn(1);
    expect(fake.log()[0]?.start).toEqual(["--model", "fake-2"]);
    expect(run.of("session.started")[0]?.model).toBe("fake-2");
    expect(fake.calls("session/set_config_option")).toHaveLength(0);
  });

  it("is asked for once more when the agent took another one", async () => {
    behave({ model: "fake-1" });
    const run = start(steps(), { model: "fake-2" });
    await run.turn(1);
    expect(run.of("session.started")[0]?.model).toBe("fake-2");
    expect(fake.calls("session/set_config_option")[0]?.params).toMatchObject({ configId: "model", value: "fake-2" });
  });

  it("ends the session when the agent does not have it", async () => {
    behave({ model: "fake-1" });
    expect(await start(steps(), { model: "opus" }).failed()).toBe('Grok Build has no model "opus" for the login of this worker. It has: fake-1, fake-2');
    expect(await start(steps(), { model: "--yolo" }).failed()).toBe('"--yolo" is not a valid name of a model');
    expect(fake.calls("session/prompt")).toHaveLength(0);
  });
});

describe("interrupt and stop", () => {
  it("cancels the turn and keeps the session", async () => {
    const run = start(steps(["answer", { input: 5, output: 1 }], ["tool", { id: "t1", open: true }], ["wait"]));
    await waitFor(() => run.of("tool.started").length === 1);
    await run.session.interrupt();
    expect(await run.turn(1)).toMatchObject({ outcome: "interrupted", usage: { cost_usd_estimate: 0.1 } });
    expect(run.of("tool.finished")[0]).toMatchObject({ tool_use_id: "t1", is_error: true });
    await run.session.interrupt();
    run.session.send(steps(["text", "more"]));
    expect(await run.turn(2)).toMatchObject({ outcome: "success" });
  });

  it("does not send a prompt that was interrupted before it went out", async () => {
    const run = start(steps(["text", "no"]));
    await run.session.interrupt();
    expect(await run.turn(1)).toMatchObject({ outcome: "interrupted", usage: { cost_usd_estimate: 0 } });
    expect(fake.calls("session/prompt")).toHaveLength(0);
  });

  it("ends the turn of an agent that does not answer, and says that its usage is not complete", async () => {
    const run = start(steps(["answer", { input: 5, output: 1 }], ["hang"]), {}, { interrupt_ms: 50 });
    await waitFor(() => run.mapper.cutTurnUsage() !== null);
    await run.session.interrupt();
    expect(await run.turn(1)).toMatchObject({ outcome: "interrupted", usage: { input_tokens: 5, incomplete: true } });
  });

  it.each(["initialize", "authenticate", "session/new", "session/prompt"])("stops while the agent does not answer %s", async (silent) => {
    behave({ silent });
    const run = start(steps());
    await waitFor(() => fake.calls(silent).length === 1);
    await run.session.stop();
    expect(await run.failed()).toBeNull();
    expect(fake.launched[0]?.stopped).toBe(true);
  });

  it("stops while the sandbox starts, and ends an agent that comes later", async () => {
    let give = () => {};
    const gate = new Promise<void>((resolve) => (give = resolve));
    const run = start(steps(), {}, {}, async (...args) => {
      await gate;
      return fake.launch(...args);
    });
    let stopped = false;
    const stop = run.session.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    give();
    await stop;
    expect(fake.launched[0]?.stopped).toBe(true);
    expect(await run.failed()).toBeNull();
  });

  it("ends the turn as an error, with its cost, when something of the sandbox had to be killed", async () => {
    const launch: LaunchAgent = async (...args) => {
      const agent = await fake.launch(...args);
      return { ...agent, stop: async () => (await agent.stop(), Promise.reject(new Error("2 processes of the agent did not end: node"))) };
    };
    const run = start(steps(["text", "done"]), {}, {}, launch);
    const text = "the sandbox of Grok Build did not end cleanly: 2 processes of the agent did not end: node";
    expect(await run.turn(1)).toMatchObject({ outcome: "error", problem: text, summary: text, usage: { cost_usd_estimate: 0.1 } });
  });

  it("does not wait for ever for a launch that never ends", async () => {
    const run = start(steps(), {}, { stop_ms: 30 }, () => new Promise(() => undefined));
    await run.session.stop();
    expect(await run.failed()).toBeNull();
    expect(ACP_TIMES.stop_ms).toBeLessThanOrEqual(20_000);
  });

  it("does not wait for ever for the end of the process", async () => {
    const stuck: LaunchAgent = async (...args) => ({ ...(await fake.launch(...args)), stop: () => new Promise(() => undefined) });
    expect(await start(steps(), {}, { stop_ms: 30 }, stuck).failed()).toBe("Grok Build did not stop within 0.03 s");
  });
});

describe("an agent that fails", () => {
  it("gives the reason of the launcher", async () => {
    expect(await start(steps(), {}, {}, () => Promise.reject(new Error("Grok is not installed"))).failed()).toBe("Grok is not installed");
  });

  it("limits the handshake", async () => {
    behave({ silent: "session/new" });
    expect(await start(steps(), {}, { call_ms: 400 }).failed()).toBe("Grok Build did not answer session/new within 0.4 s");
    expect(await start(steps(), {}, { launch_ms: 20, stop_ms: 20 }, () => new Promise(() => undefined)).failed()).toBe("Grok Build did not start within 0.02 s");
  });

  it("says that the login was refused", async () => {
    behave({ refuse: "authenticate" });
    expect(await start(steps()).failed()).toBe("Grok Build did not accept its login on this worker: no authenticate today");
  });

  it("refuses another version of the protocol", async () => {
    behave({ protocol: 2 });
    expect(await start(steps()).failed()).toContain("speaks version 2");
  });

  it("tells its exit and the end of its error output, without secrets", async () => {
    behave({ exit: 3, stderr: "API_KEY=sk-ant-REDACTED\nno disk" });
    const error = await start(steps()).failed();
    expect(error).toContain("Grok Build ended unexpectedly (exit code 3)");
    expect(error).toContain("no disk");
    expect(error).not.toContain("abcdefghij");
  });

  it("ends the session when the process ends in a turn, and keeps the tokens that were seen", async () => {
    const run = start(steps(["answer", { input: 5, output: 1 }], ["exit", 1]));
    expect(await run.failed()).toContain("ended unexpectedly (exit code 1)");
    expect(run.of("turn.ended")).toHaveLength(0);
    expect(run.mapper.cutTurnUsage()).toMatchObject({ input_tokens: 5, output_tokens: 1, incomplete: true });
  });

  it.each([
    ["a line that is not JSON", ["raw", "hello"], "sent a line that is not JSON"],
    ["a line that is no message", ["raw", "[1]"], "not a JSON-RPC message"],
    ["a line without end", ["flood", 17 * 1024 * 1024], "sent a line of more than"],
  ] as const)("ends the session after %s", async (_name, step, text) => {
    expect(await start(steps([...step] as never, ["hang"])).failed()).toContain(text);
  });

  it.each([
    ["a nested id", `{"method":"x","id":${"[".repeat(100_000)}${"]".repeat(100_000)}}`, "a request with an id that is not valid"],
    ["an id that is no number", '{"method":"x","id":1e999}', "a request with an id that is not valid"],
    ["a long id", JSON.stringify({ method: "x", id: "a".repeat(201) }), "a request with an id that is not valid"],
    ["a null id", '{"method":"x","id":null}', "a request with an id that is not valid"],
  ])("ends only the session after a request with %s", async (_name, line, text) => {
    expect(await start(steps(["raw", line], ["hang"])).failed()).toContain(text);
  });

  it("reads valid JSON that is made to break a reader", async () => {
    const deep = `${'{"a":'.repeat(50_000)}1${"}".repeat(50_000)}`;
    const update = (rest: string) => `{"method":"session/update","params":{"sessionId":"fake-session-1","update":{"sessionUpdate":"tool_call",${rest}}}}`;
    const run = start(
      steps(
        ["raw", update(`"toolCallId":"t1","kind":"execute","status":"completed","rawInput":${deep}`)],
        ["raw", update(`"toolCallId":"${"i".repeat(5_000)}","status":"completed","rawInput":{"__proto__":{"x":1},"${"k".repeat(300_000)}":1},"_meta":{"__proto__":null}`)],
        ["raw", update('"toolCallId":"t3\\ud800","status":"completed","rawInput":{"n":1e999,"s":"\\udfff"},"rawOutput":{"exit_code":-1e999},"content":[[[]],null,7,{"type":"content","content":null}]')],
        ["raw", `{"method":"session/update","params":${deep}}`],
        ["raw", `{"method":"x","id":"deep","params":${deep}}`],
        ["text", "still here"],
      ),
    );
    expect(await run.turn(1)).toMatchObject({ outcome: "success" });
    expect(run.events.map(guardEvent).filter((event) => event.type === "log")).toEqual([]);
    expect(run.of("tool.finished")).toHaveLength(3);
    expect(run.of("tool.started")[0]?.input).toContain("nested too deep");
    expect(run.of("message.assistant")[0]?.text).toBe("still here");
  });

  it("does not keep answers that the agent never reads", async () => {
    const launch: LaunchAgent = async (...args) => {
      const agent = await fake.launch(...args);
      const { stdin } = agent.child;
      Object.defineProperty(stdin, "writableLength", { get: () => 5 * 1024 * 1024 });
      return agent;
    };
    expect(await start(steps(["call", "x"], ["hang"]), {}, {}, launch).failed()).toBe("Grok Build does not read the answers to its requests");
  });

  it("limits the open tool calls and the updates of one turn", async () => {
    const line = (id: string, session: number) => JSON.stringify({ method: "session/update", params: { sessionId: `fake-session-${session}`, update: { sessionUpdate: "tool_call", toolCallId: id } } });
    expect(await start(steps(["burst", { lines: 1_001, line: line("t#", 1) }], ["hang"])).failed()).toBe("Grok Build has more than 1000 open tool calls");
    expect(await start(steps(["burst", { lines: 20_001, line: line("t", 2) }], ["hang"])).failed()).toBe("Grok Build sent more than 20000 updates in one turn");
  });

  it("does not count pieces of text and the progress of a call", async () => {
    const line = (update: Record<string, unknown>) => JSON.stringify({ method: "session/update", params: { sessionId: "fake-session-1", update } });
    const run = start(
      steps(
        ["tool", { id: "t1", open: true }],
        ["burst", { lines: 20_001, line: line({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } }) }],
        ["burst", { lines: 20_001, line: line({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" }) }],
      ),
    );
    expect(await run.turn(1)).toMatchObject({ outcome: "success" });
    expect(run.of("message.assistant")[0]?.text).toHaveLength(20_001);
  });

  it("answers a request that it does not know with an error and goes on", async () => {
    const run = start(steps(["call", "fs/read_text_file"], ["text", "ok"]));
    expect(await run.turn(1)).toMatchObject({ outcome: "success" });
    expect(fake.log().find((entry) => "answer" in entry)?.answer).toMatchObject({ error: { code: -32601 } });
  });

  it("reports the error of a prompt as a failed turn", async () => {
    const run = start(steps(["fail", { code: -32603, message: "the model is overloaded" }]));
    expect(await run.turn(1)).toMatchObject({ outcome: "error", summary: "Grok Build reported an error: the model is overloaded" });
    run.session.send(steps(["fail", { code: -32000, message: "log in" }]));
    expect((await run.turn(2)).problem).toContain("no login");
  });
});

it("puts the text of the login proxy on a turn that failed, and not on one that worked", async () => {
  const launch: LaunchAgent = async (...args) => ({ ...(await fake.launch(...args)), login_problem: () => "log in again with grok login" });
  const run = start(steps(["fail", { code: -32603, message: "401" }]), {}, {}, launch);
  expect((await run.turn(1)).problem).toBe("log in again with grok login");
  run.session.send(steps(["text", "ok"]));
  expect(await run.turn(2)).not.toHaveProperty("problem");
});

it("tells the agent once what the sandbox keeps from it, and puts it in the log of the run once", async () => {
  const launch: LaunchAgent = async (...args) => ({ ...(await fake.launch(...args)), notes: ["a .grok folder is hidden"] });
  const session = createAcpDriver(launch, FAKE_PROFILE).start({ cwd: dir, limits: {}, prompt: steps(["text", "one"]) });
  open.push(session);
  session.send(steps(["text", "two"]));
  const seen: Record<string, unknown>[] = [];
  for await (const message of session.messages) {
    seen.push(message);
    if (seen.filter((one) => one.type === "acp.turn").length === 2) break;
  }
  expect(seen.filter((one) => one.type === ACP_NOTE)).toEqual([{ type: ACP_NOTE, text: "a .grok folder is hidden" }]);
  const [first, second] = fake.calls("session/prompt").map((call) => (call.params?.prompt as { text: string }[])[0]?.text);
  expect(first).toContain("- a .grok folder is hidden");
  expect(second).not.toContain("hidden");
});

describe("permissions", () => {
  it("allows a request of a session that may write", async () => {
    const run = start(steps(["ask", { id: "t1", name: "edit" }], ["text", "done"]));
    expect(await run.turn(1)).toMatchObject({ outcome: "success" });
    expect(run.of("policy.denied")).toHaveLength(0);
    expect(fake.log().find((entry) => "permission" in entry)?.permission).toEqual({ outcome: { outcome: "selected", optionId: "o-allow_once" } });
  });

  it("refuses it in a read-only session, and the turn does not look like a success", async () => {
    const run = start(steps(["text", "I try."], ["ask", { id: "t1", name: "edit" }]), { workspace: undefined });
    expect(await run.turn(1)).toMatchObject({ outcome: "error", summary: "Grok Build ended its turn because the runner refused a permission request" });
    expect(run.of("policy.denied")[0]).toMatchObject({ name: "edit", tool_use_id: "t1" });
  });
});

describe("limits", () => {
  it("does not send a prompt above max_cost_usd", async () => {
    const run = start(steps(["end", { ticks: 6e9 }]), { limits: { max_cost_usd: 0.5 } });
    expect(await run.turn(1)).toMatchObject({ outcome: "success", usage: { cost_usd_estimate: 0.6 } });
    run.session.send(steps(["text", "more"]), "u2");
    expect(await run.turn(2)).toMatchObject({ outcome: "budget_exceeded", usage: { cost_usd_estimate: 0 } });
    expect(run.of("usage.updated").at(-1)?.usage.cost_usd_estimate).toBe(0.6);
    expect(fake.calls("session/prompt")).toHaveLength(1);
  });

  it("does not guess a cost that the agent did not report", async () => {
    const run = start(steps(["answer", { input: 5, output: 1 }], ["end", { usage: false }]), { limits: { max_cost_usd: 5 } });
    const { usage } = await run.turn(1);
    expect(usage).toMatchObject({ input_tokens: 5, incomplete: true });
    expect(usage).not.toHaveProperty("cost_usd_estimate");
    run.session.send(steps());
    expect(await run.turn(2)).toMatchObject({ outcome: "budget_exceeded", summary: expect.stringContaining("did not say what an earlier answer cost") });
  });

  it.each([
    ["no cost", { usage: false }],
    ["a negative cost", { ticks: -1 }],
    ["a cost that is too large to be one", { ticks: 1e300 }],
    ["a cost of zero after work of the model", { ticks: 0 }],
  ] as const)("does not believe %s", async (_name, end) => {
    const run = start(steps(["text", "work"], ["end", end]), { limits: { max_cost_usd: 5 } });
    expect((await run.turn(1)).usage).toMatchObject({ incomplete: true });
    run.session.send(steps());
    expect(await run.turn(2)).toMatchObject({ outcome: "budget_exceeded" });
  });

  const seen = (use: Partial<ModelUse>): LaunchAgent => async (...args) => ({ ...(await fake.launch(...args)), model_use: () => ({ ...NO_USE, requests: 1, counted: 1, input_tokens: 5, output_tokens: 1, cost_usd: 0, ...use }) });

  it.each([
    ["the number of the proxy when it is higher", { ticks: 1e9 }, { cost_usd: 0.4 }, { cost_usd_estimate: 0.4 }, true],
    ["the number of the agent when it is higher", { ticks: 1e9 }, { cost_usd: 0.01 }, { cost_usd_estimate: 0.1 }, true],
    ["the number of the proxy when the agent says none", { usage: false }, { cost_usd: 0.4 }, { cost_usd_estimate: 0.4 }, true],
    ["no word of the agent for a call whose cost the proxy does not know", { ticks: 1 }, { requests: 30, counted: 0 }, { cost_usd_estimate: 1e-10, incomplete: true }, false],
    ["a turn in which the host answered no request as free", { usage: false }, { requests: 0, counted: 0 }, { cost_usd_estimate: 0 }, true],
    ["no proxy number as the whole cost when a call was not seen and the agent says nothing", { usage: false }, { requests: 2, cost_usd: 0.01 }, { cost_usd_estimate: 0.01, incomplete: true }, false],
    ["a cost of zero with a request as unknown", { ticks: 0 }, {}, { incomplete: true }, false],
  ] as const)("takes %s", async (_name, end, use, usage, goesOn) => {
    const run = start(steps(["end", end]), { limits: { max_cost_usd: 5 } }, {}, seen(use));
    const got = (await run.turn(1)).usage;
    expect({ cost_usd_estimate: got?.cost_usd_estimate, incomplete: got?.incomplete }).toEqual({ cost_usd_estimate: undefined, incomplete: undefined, ...usage });
    run.session.send(steps(["text", "more"]));
    expect((await run.turn(2)).outcome).toBe(goesOn ? "success" : "budget_exceeded");
  });

  it("ends a turn that the login proxy stopped as over the budget, and tells each launch what is left", async () => {
    const limits: unknown[] = [];
    const costs = [0.3, 0.25];
    const launch: LaunchAgent = async (...args) => {
      limits.push(args[1].limits.max_cost_usd);
      const cost_usd = costs[limits.length - 1] ?? 0;
      let ended = false;
      return { ...(await fake.launch(...args)), end_turn: () => void (ended = true), over_budget: () => (limits.length === 2 && ended ? "spent" : null), model_use: () => ({ ...NO_USE, requests: 1, counted: 1, input_tokens: 5, output_tokens: 1, cost_usd }) };
    };
    const run = start(steps(["text", "one"]), { limits: { max_cost_usd: 0.5 } }, {}, launch);
    expect((await run.turn(1)).outcome).toBe("success");
    run.session.send(steps(["fail", { code: -32603, message: "Internal error" }]));
    expect(await run.turn(2)).toMatchObject({ outcome: "budget_exceeded", summary: "the session has used $0.55 of its $0.50, so the runner stopped Grok Build before its next model call", usage: { cost_usd_estimate: 0.25 } });
    expect(limits).toEqual([0.5, expect.closeTo(0.2, 9)]);
  });

  it("takes the cost that the login proxy learns after the end of a turn", async () => {
    let counted = 0;
    const launch: LaunchAgent = async (...args) => ({ ...(await fake.launch(...args)), model_use: () => ({ ...NO_USE, requests: 1, counted, input_tokens: 0, output_tokens: 0, cost_usd: counted * 0.1 }) });
    const run = start(steps(["end", { usage: false }]), { limits: { max_cost_usd: 5 } }, {}, launch);
    expect((await run.turn(1)).usage).toMatchObject({ incomplete: true });
    counted = 1;
    run.session.send(steps(["text", "more"]));
    expect((await run.turn(2)).outcome).toBe("success");
  });

  describe("an interrupted answer whose cost comes late", () => {
    // The first launch has an answer that is still open at the end of its turn.
    const late = (first: Partial<ModelUse> = {}) => {
      let use: ModelUse = { ...NO_USE, requests: 1, open: 1, ...first };
      let answered = () => {};
      const ended = new Promise<void>((resolve) => (answered = resolve));
      const launch: LaunchAgent = async (...args) => {
        const process = await fake.launch(...args);
        if (fake.launched.length > 1) return { ...process, model_use: () => ({ ...NO_USE, requests: 1, counted: 1, cost_usd: 0.1, dearest_usd: 0.1 }) };
        return { ...process, model_use: () => use, answers_ended: () => ended };
      };
      const end = (told = true) => {
        use = { ...use, open: 0, ...(told ? { counted: use.requests, cost_usd: 0.3, dearest_usd: 0.3 } : {}) };
        answered();
      };
      return { launch, end };
    };
    const interrupted = async (launch: LaunchAgent, over: Partial<StartSessionOptions> = { limits: { max_cost_usd: 5 } }) => {
      const run = start(steps(["text", "work"], ["wait"]), over, {}, launch);
      await waitFor(() => fake.calls("session/prompt").length === 1);
      await run.session.interrupt();
      expect(await run.turn(1)).toMatchObject({ outcome: "interrupted", usage: { incomplete: true } });
      return run;
    };
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    // The agent itself says 0.1 for the interrupted turn.
    it.each([
      ["a cautious amount when no answer told its cost", 5, {}, 4.8],
      ["half of what is left when that is less", 0.2, {}, 0.05],
      ["as much as the dearest answer", 5, { requests: 3, counted: 2, cost_usd: 0.5, dearest_usd: 0.4 }, 4.1],
      ["each of three open answers", 5, { requests: 4, counted: 1, open: 3, cost_usd: 0.4, dearest_usd: 0.4 }, 3.4],
    ])("sends the next message at once and counts %s", async (_name, max_cost_usd, first, left) => {
      const run = await interrupted(late(first).launch, { limits: { max_cost_usd } });
      run.session.send(steps(["text", "more"]));
      expect((await run.turn(2)).outcome).toBe("success");
      expect(fake.launched[1]?.options.limits.max_cost_usd).toBeCloseTo(left, 9);
      expect(run.of("usage.updated").at(-1)?.usage.incomplete).toBe(true);
    });

    it.each([
      ["with more than three open answers", 5, { requests: 4, open: 4 }, "did not say what an earlier answer cost"],
      ["when the open answer can take the rest", 0.5, { requests: 2, counted: 1, cost_usd: 0.3, dearest_usd: 0.3 }, "has used $0.30 of its $0.50, and an answer that is not finished counts as $0.30 until its cost is known"],
    ])("refuses the next message %s", async (_name, max_cost_usd, first, why) => {
      const run = await interrupted(late(first).launch, { limits: { max_cost_usd } });
      run.session.send(steps());
      expect(await run.turn(2)).toMatchObject({ outcome: "budget_exceeded", summary: expect.stringContaining(why) });
      expect(fake.launched).toHaveLength(1);
    });

    it("sends the better total also without a next message", async () => {
      const { launch, end } = late();
      const run = await interrupted(launch, {});
      end();
      await waitFor(() => run.of("usage.updated").length === 2);
      expect(run.of("usage.updated")[1]?.usage).toMatchObject({ cost_usd_estimate: 0.3 });
      expect(run.of("usage.updated")[1]?.usage).not.toHaveProperty("incomplete");
      expect(run.of("turn.ended")).toHaveLength(1);
    });

    it("tells a cost that comes during the next turn only at its end", async () => {
      const { launch, end } = late();
      const run = await interrupted(launch, {});
      run.session.send(steps(["text", "more"], ["wait"]));
      await waitFor(() => fake.calls("session/prompt").length === 2);
      end();
      await sleep(100);
      expect(run.of("usage.updated")).toHaveLength(1);
      await run.session.interrupt();
      await run.turn(2);
      expect(run.of("usage.updated").at(-1)?.usage.cost_usd_estimate).toBeCloseTo(0.4, 9);
    });

    it("refuses the next message when the answer ended without a cost", async () => {
      const { launch, end } = late();
      const run = await interrupted(launch);
      end(false);
      run.session.send(steps());
      expect(await run.turn(2)).toMatchObject({ outcome: "budget_exceeded", summary: expect.stringContaining("did not say what an earlier answer cost") });
      expect(fake.calls("session/prompt")).toHaveLength(1);
    });

    it("goes on with the real login proxy while a slow host still answers, and gives the running turn its real budget", async () => {
      // A request tells its cost. The one with "slow" ends when the test says so, and "after" only after that.
      const held = new Map<string, () => void>();
      const asked: string[] = [];
      const host = createServer((req, res: ServerResponse) => {
        let body = "";
        req.on("data", (chunk: Buffer) => (body += chunk.toString())).on("end", () => {
          asked.push(body);
          const [usd, kind] = body.split(" ");
          const end = () => res.end(`data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1, cost_in_usd_ticks: Number(usd) * 1e10 } } })}\n\n`);
          res.writeHead(200).write('data: {"type":"response.created"}\n\n');
          if (kind === undefined) end();
          else held.set(kind, end);
        });
      });
      await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
      const { port } = host.address() as { port: number };
      const login = { login: { key: "k".repeat(40), ids: {}, renewable: true } };
      const launch: LaunchAgent = async (profile, options, home) => {
        const socket = join(dir, `m${fake.launched.length}.sock`);
        const proxy = await startModelProxy({ socket, token: "t", host: "model.example", allow: ["POST /v1/responses"], headers: { pass: [], fixed: {}, user: [] }, model: { request: "POST /v1/responses", max: 100 }, probe: "/v1/probe", login: { current: async () => login, refused: async () => login }, max_cost_usd: must(options.limits.max_cost_usd), plain_target: { host: "127.0.0.1", port } });
        env = { MODEL_SOCKET: socket, MODEL_TOKEN: "t" };
        const process = await fake.launch(profile, options, home);
        const stop = async () => {
          await process.stop();
          await proxy.close();
        };
        return { ...process, stop, model_use: () => proxy.use(), answers_ended: () => proxy.answered, over_budget: () => proxy.over(), limit_cost: (usd) => proxy.limitCost(usd), end_turn: () => proxy.endTurn() };
      };
      try {
        const run = start(steps(["model", "0.2"], ["end", { usage: false }]), { limits: { max_cost_usd: 1 } }, {}, launch);
        expect((await run.turn(1)).usage?.cost_usd_estimate).toBeCloseTo(0.2, 9);
        run.session.send(steps(["model", "0.1 slow"]));
        await waitFor(() => held.has("slow"));
        await run.session.interrupt();
        run.session.send(steps(["model", "0.3"], ["model", "0.3 after"], ["model", "0.01"], ["end", { usage: false }]));
        expect(await run.turn(2)).toMatchObject({ outcome: "interrupted", usage: { incomplete: true } });
        await waitFor(() => held.has("after"));
        expect(fake.launched[2]?.options.limits.max_cost_usd).toBeCloseTo(0.5, 9);
        must(held.get("slow"))();
        await new Promise((resolve) => setTimeout(resolve, 100));
        must(held.get("after"))();
        expect((await run.turn(3)).outcome).toBe("success");
        expect(asked.at(-1)).toBe("0.01");
        const total = must(run.of("usage.updated").at(-1)).usage;
        expect(total.cost_usd_estimate).toBeCloseTo(0.91, 9);
        expect(total).not.toHaveProperty("incomplete");
      } finally {
        host.close();
        host.closeAllConnections();
      }
    });
  });

  it("says what the service answered when the message of an error does not", async () => {
    const run = start(steps(["fail", { code: -32603, message: "Internal error", data: { message: "Failed to parse the request body as JSON", http_status: 400 } }]));
    expect((await run.turn(1)).summary).toBe("Grok Build reported an error: Internal error: Failed to parse the request body as JSON (HTTP status 400)");
  });

  it("takes a cost of zero for a turn without work of the model", async () => {
    const run = start(steps(["end", { ticks: 0 }]), { limits: { max_cost_usd: 5 } });
    expect((await run.turn(1)).usage).toMatchObject({ cost_usd_estimate: 0 });
  });

  it("gives the end of the turn also with numbers that no event can have", async () => {
    const run = start(steps(["answer", { input: 1e300, output: Number.MAX_SAFE_INTEGER }], ["answer", { input: 5, output: Number.MAX_SAFE_INTEGER }], ["end", { totals: { inputTokens: 1e300, outputTokens: 1e300, numTurns: 1e300, cachedReadTokens: -1 } }]));
    await run.turn(1);
    run.session.send(steps(["end", { totals: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: Number.MAX_SAFE_INTEGER } }]));
    await run.turn(2);
    run.session.send(steps(["end", { totals: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: Number.MAX_SAFE_INTEGER } }]));
    await run.turn(3);
    expect(run.events.map(guardEvent).filter((event) => event.type === "log")).toEqual([]);
  });

  it("cancels a turn that wants more model calls than max_turns", async () => {
    const run = start(steps(["answer", { input: 5, output: 1 }], ["tool", { id: "t1", open: true }], ["wait"]), { limits: { max_turns: 1 } });
    expect(await run.turn(1)).toMatchObject({ outcome: "max_turns" });
  });

  it("counts the requests that the login proxy saw for an agent that reports no model calls, and shows the model without the name of its service", async () => {
    const fake = fakeLaunch(dir, () => ({ FAKE_ACP: JSON.stringify({ model: "worker/m1", models: ["worker/m1"] }) }));
    const use = { requests: 2, counted: 2, open: 0, input_tokens: 1, output_tokens: 1, cost_usd: 0, dearest_usd: 0, computed: true as const };
    const launch: LaunchAgent = async (...args) => ({ ...(await fake.launch(...args)), model_use: () => use, free_model: true });
    const driver = createAcpDriver(launch, { name: "opencode", args: () => [], env: () => ({}), calls_from_proxy: true, model_prefix: "worker/" });
    for (const [max_turns, outcome] of [[2, "max_turns"], [3, "success"]] as const) {
      const mapper = new AcpMapper("opencode");
      const session = driver.start({ cwd: dir, limits: { max_turns }, model: "m1", prompt: steps(["tool", { id: "t1", open: true }], max_turns === 2 ? ["wait"] : ["text", "done"]) });
      const events: Event[] = [];
      for await (const message of session.messages) {
        events.push(...mapper.map(message).map(({ event }) => event));
        if (events.some(({ type }) => type === "turn.ended")) break;
      }
      await session.stop();
      expect(events.find(({ type }) => type === "session.started")).toMatchObject({ model: "m1", free_model: true });
      expect(events.find(({ type }) => type === "turn.ended")).toMatchObject({ outcome });
    }
  });
});

describe("the check of the guarded files", () => {
  it("runs at most once per interval during a turn, and always after it", async () => {
    let checks = 0;
    const line = JSON.stringify({ method: "session/update", params: { sessionId: "fake-session-1", update: { sessionUpdate: "tool_call", toolCallId: "t#", kind: "execute", status: "completed" } } });
    const run = start(steps(["burst", { lines: 2_000, line }]), { after_bash: () => (checks++, null) });
    await run.turn(1);
    expect(run.of("tool.finished")).toHaveLength(2_000);
    expect(checks).toBe(2);
  });

  it("checks late what ended between two checks, while the turn goes on", async () => {
    let checks = 0;
    const run = start(steps(["tool", { id: "t1" }], ["tool", { id: "t2" }], ["hang"]), { after_bash: () => (++checks === 2 ? "the git config changed" : null) }, { check_ms: 50 });
    expect(await run.failed()).toBe("the git config changed");
    expect(checks).toBe(2);
  });

  it("does not lose a check that waits when the agent fails", async () => {
    let checks = 0;
    const run = start(steps(["tool", { id: "t1" }], ["tool", { id: "t2" }], ["raw", "no json"], ["hang"]), { after_bash: () => (++checks === 2 ? "the git config changed" : null) });
    expect(await run.failed()).toBe("the git config changed");
  });

  it("runs after each command and after the turn, when the agent is gone", async () => {
    const stopped: (boolean | undefined)[] = [];
    const run = start(steps(["tool", { id: "t1" }], ["tool", { id: "t2", name: "read_file", kind: "read" }], ["tool", { id: "t3", exit: 1, output: "red" }]), {
      after_bash: () => {
        stopped.push(fake.launched[0]?.stopped);
        return null;
      },
    }, { check_ms: 0 });
    await run.turn(1);
    expect(stopped).toEqual([false, false, true]);
    expect(run.of("tool.finished").at(-1)).toMatchObject({ is_error: true, output: "Exit code 1\nred" });
  });

  it("ends the session with its reason", async () => {
    const after_bash = vi.fn(() => "the git config changed");
    const run = start(steps(["tool", { id: "t1" }], ["wait"]), { after_bash });
    expect(await run.failed()).toBe("the git config changed");
    expect(after_bash).toHaveBeenCalledTimes(1);
    expect(fake.launched[0]?.stopped).toBe(true);
  });
});

it("maps the recorded session of Grok: a cancelled turn, then a second process with the same conversation", async () => {
  env = { REPLAY: FIXTURES.grokAcp };
  const run = start("Remember the word PINEAPPLE. Then run this shell command: sleep 20");
  await waitFor(() => run.of("tool.started").length === 1);
  await run.session.interrupt();
  expect(await run.turn(1)).toMatchObject({
    outcome: "interrupted",
    usage: { input_tokens: 13_734, output_tokens: 482, cache_read_tokens: 1792, cache_creation_tokens: 0, cost_usd_estimate: 0.031256 },
  });
  run.session.send("Which word did I ask you to remember? Answer with the word only.");
  expect(await run.turn(2)).toMatchObject({ outcome: "success", summary: "PINEAPPLE", usage: { input_tokens: 2508, cost_usd_estimate: 0.012916 } });
  expect(run.of("session.started")[0]).toMatchObject({ model: "grok-4.7", agent_version: "1.0.122" });
  expect(run.of("message.assistant").map((event) => event.text)).toEqual(["I'll remember **PINEAPPLE** and run the sleep command now.", "PINEAPPLE"]);
  expect(run.of("tool.started")[0]).toMatchObject({ name: "run_terminal_command", input: { command: "sleep 20" } });
  expect(run.of("usage.updated").at(-1)?.usage.cost_usd_estimate).toBeCloseTo(0.044172, 9);
});
