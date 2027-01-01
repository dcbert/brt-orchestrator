import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Event } from "@brt/protocol";
import { FIXTURES, type DriverSession, type StartSessionOptions } from "@brt/testkit";
import { must, waitFor } from "../testing/test-support.ts";
import { FAKE_PROFILE, fakeLaunch, steps } from "../testing/acp-test-support.ts";
import { createAcpDriver, type AcpTimes } from "./acp-driver.ts";
import { AcpMapper } from "./acp-mapper.ts";
import type { LaunchAgent } from "./agent-process.ts";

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
    expect(run.mapper.session_id).toBe("fake-session-1");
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
    const second = start("full", { resume: { session_id: "fake-session-1", prompt: steps(["text", "two"]) } });
    await second.turn(1);
    expect(second.mapper.session_id).toMatch(/^fake-session-1~[0-9a-f]{8}$/);
    expect(second.of("message.assistant").map((event) => event.text)).toEqual(["two"]);
    const third = start("full", { resume: { session_id: must(second.mapper.session_id), prompt: steps(["text", "three"]) } });
    await third.turn(1);
    expect(third.mapper.session_id).not.toBe(second.mapper.session_id);
    expect(fake.calls("session/new")).toHaveLength(1);
  });

  it.each([["an unknown conversation", {}], ["an agent that cannot resume", { no_resume: true }]])("starts with the full prompt and says so: %s", async (_name, mode) => {
    behave(mode);
    const run = start(steps(["text", "from the start"]), { resume: { session_id: "gone", prompt: steps(["text", "short"]) } });
    await run.turn(1);
    expect(run.events[0]).toMatchObject({ type: "log", level: "warn", message: expect.stringContaining("could not be loaded") });
    expect(run.of("message.assistant").map((event) => event.text)).toEqual(["from the start"]);
    expect(run.mapper.session_id).toBe("fake-session-1");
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
    await run.session.stop();
    expect(await run.failed()).toBeNull();
    give();
    await waitFor(() => fake.launched[0]?.stopped === true);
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
    expect(await start(steps(), {}, { launch_ms: 20 }, () => new Promise(() => undefined)).failed()).toBe("Grok Build did not start within 0.02 s");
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
    expect(await run.turn(2)).toMatchObject({ outcome: "budget_exceeded", summary: expect.stringContaining("did not say what an earlier turn cost") });
  });

  it("cancels a turn that wants more model calls than max_turns", async () => {
    const run = start(steps(["answer", { input: 5, output: 1 }], ["tool", { id: "t1", open: true }], ["wait"]), { limits: { max_turns: 1 } });
    expect(await run.turn(1)).toMatchObject({ outcome: "max_turns" });
  });
});

describe("the check of the guarded files", () => {
  it("runs after each command and after the turn, when the agent is gone", async () => {
    const stopped: (boolean | undefined)[] = [];
    const run = start(steps(["tool", { id: "t1" }], ["tool", { id: "t2", name: "read_file", kind: "read" }], ["tool", { id: "t3", exit: 1, output: "red" }]), {
      after_bash: () => {
        stopped.push(fake.launched[0]?.stopped);
        return null;
      },
    });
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
