import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FIXTURES, POLICY_DENIED, createFakeDriver, loadFixture, scrub, splitTurns, withBashOutcome } from "./index.ts";
import type { DriverMessage } from "./driver.ts";

describe("fixtures", () => {
  it.each(Object.entries(FIXTURES))("%s holds no home path, uid, e-mail, author name or key", (_name, path) => {
    const raw = JSON.stringify(loadFixture(path));
    expect(raw).not.toMatch(/\/home\/(?!user\b)[\w.-]+/);
    expect(raw).not.toMatch(/-home-(?!user-)[\w.]+-/);
    expect(raw).not.toMatch(/sk-ant-|[\w.+-]+@[\w-]+\.[a-z]{2,}/i);
    expect(raw).not.toMatch(/\/run\/user\/(?!4242\b)\d+|\/tmp\/claude-(?!4242\b)\d+/);
    expect(raw).not.toMatch(/(?:authors|maintainers) = \[\{ name = \\"(?!Jane Doe)|github\.com\/(?!example\/)/);
  });
});

describe("scrub", () => {
  it("replaces the home directory and drops account fields", () => {
    expect(
      scrub({ cwd: "/home/alice/x", memory: "/p/-home-alice-x/m", email: "a@b.io", account_uuid: "u", input_tokens: 3 }, "/home/alice"),
    ).toEqual({ cwd: "/home/user/x", memory: "/p/-home-user-x/m", input_tokens: 3 });
  });

  it("replaces the uid, author names and repository owners", () => {
    const out = scrub(
      {
        messaging_socket_path: "/run/user/1000/cc-socks/1.sock",
        output_file: "/tmp/claude-1000/-home-user-x/t",
        text: 'authors = [{ name = "Some Person", email = "p@q.io" }]\nUrl = "https://github.com/someone/repo"',
      },
      "/home/alice",
    );
    expect(out).toEqual({
      messaging_socket_path: "/run/user/4242/cc-socks/1.sock",
      output_file: "/tmp/claude-4242/-home-user-x/t",
      text: 'authors = [{ name = "Jane Doe", email = "[scrubbed]" }]\nUrl = "https://github.com/example/repo"',
    });
  });
});

describe("fake driver", () => {
  const messages = loadFixture(FIXTURES.toolUse);

  it("gives several sessions their own recording and their own session id", async () => {
    const other = loadFixture(FIXTURES.denied);
    const driver = createFakeDriver({ messages, perSession: [messages, other, messages], distinctSessionIds: true, turnPerSend: false });
    const firstOf = async (index: number) => {
      const session = driver.start({ cwd: "/w", limits: {}, prompt: String(index) });
      for await (const message of session.messages) {
        await session.stop();
        return message;
      }
      return null;
    };
    const ids = [await firstOf(0), await firstOf(1), await firstOf(2)].map((m) => m?.session_id);
    expect(ids[0]).toBe(messages[0]?.session_id);
    expect(ids[1]).toBe(`${String(other[0]?.session_id)}-1`);
    expect(ids[2]).toBe(`${String(messages[0]?.session_id)}-2`);
    expect(driver.started.map((s) => s.prompt)).toEqual(["0", "1", "2"]);
  });

  it("replays one turn per prompt or follow-up", async () => {
    expect(splitTurns(messages)).toHaveLength(2);
    const driver = createFakeDriver({ messages });
    const session = driver.start({ cwd: "/w", prompt: "p", limits: {} });
    const seen: string[] = [];
    for await (const message of session.messages) {
      seen.push(message.type);
      if (message.type !== "result") continue;
      if (driver.sent.length === 0) session.send("next");
      else await session.stop();
    }
    expect(seen.filter((t) => t === "result")).toHaveLength(2);
    expect(seen).toHaveLength(messages.length);
  });

  it("folds a send made during a turn into that turn and names both sends on its result", async () => {
    const driver = createFakeDriver({ messages, delayMs: 1, foldQueued: true });
    const session = driver.start({ cwd: "/w", prompt: "p", prompt_uuid: "u1", limits: {} });
    const results: DriverMessage[] = [];
    for await (const message of session.messages) {
      if (driver.sent.length === 0) session.send("more", "u2");
      if (message.type !== "result") continue;
      results.push(message);
      await session.stop();
    }
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ user_message_uuid: "u1", user_message_uuids: ["u1", "u2"], queued_turn_count: 0 });
  });

  it("gives a send queued behind the turn its own turn and reports queued_turn_count 0, as Claude Code 2.1.346", async () => {
    const driver = createFakeDriver({ messages, delayMs: 1, echoUuids: false });
    const session = driver.start({ cwd: "/w", prompt: "p", prompt_uuid: "u1", limits: {} });
    const results: DriverMessage[] = [];
    for await (const message of session.messages) {
      if (driver.sent.length === 0) session.send("more", "u2");
      if (message.type !== "result") continue;
      results.push(message);
      if (results.length === 2) await session.stop();
    }
    expect(results.map((r) => r.queued_turn_count)).toEqual([0, 0]);
    expect(results[0]?.user_message_uuids).toBeUndefined();
  });

  it("does not fold a send made after the last tool round of the turn", async () => {
    const [first] = splitTurns(messages);
    const lastRound = (first ?? []).findLastIndex((m) => m.type === "user" && !m.parent_tool_use_id && JSON.stringify(m.message).includes('"tool_result"'));
    expect(lastRound).toBeGreaterThan(0);
    const driver = createFakeDriver({ messages, delayMs: 1, foldQueued: true });
    const session = driver.start({ cwd: "/w", prompt: "p", prompt_uuid: "u1", limits: {} });
    const results: DriverMessage[] = [];
    let seen = 0;
    for await (const message of session.messages) {
      if (seen++ === lastRound) session.send("more", "u2");
      if (message.type !== "result") continue;
      results.push(message);
      if (results.length === 2) await session.stop();
    }
    expect(results.map((r) => r.user_message_uuids)).toEqual([["u1"], ["u2"]]);
  });

  it("replays a policy denial of the recording in place", async () => {
    const recorded = loadFixture(FIXTURES.denied);
    const session = createFakeDriver({ messages: recorded }).start({ cwd: "/w", prompt: "p", limits: {} });
    const seen: string[] = [];
    for await (const message of session.messages) {
      seen.push(message.type);
      if (message.type === "result") await session.stop();
    }
    expect(seen).toEqual(recorded.map((m) => m.type));
    expect(seen.slice(1, 3)).toEqual(["assistant", POLICY_DENIED]);
  });

  it("ends the current turn with an error result on interrupt", async () => {
    const driver = createFakeDriver({ messages, delayMs: 1 });
    const session = driver.start({ cwd: "/w", prompt: "p", limits: {} });
    const seen: Record<string, unknown>[] = [];
    for await (const message of session.messages) {
      seen.push(message);
      if (seen.length === 3) await session.interrupt();
      if (message.type === "result") await session.stop();
    }
    expect(seen.at(-1)).toMatchObject({ type: "result", subtype: "error_during_execution" });
    expect(seen.length).toBeLessThan(10);
  });

  const interruptAfter = async (recorded: DriverMessage[], index: number) => {
    const driver = createFakeDriver({ messages: recorded, delayMs: 1 });
    const session = driver.start({ cwd: "/w", prompt: "p", limits: {} });
    const seen: DriverMessage[] = [];
    for await (const message of session.messages) {
      seen.push(message);
      if (seen.length === index + 1) await session.interrupt();
      if (message.type === "result") await session.stop();
    }
    return seen.slice(index + 1);
  };

  it("answers an interrupt during a foreground subagent as Claude Code does", async () => {
    const recorded = loadFixture(FIXTURES.subagent);
    const call = "toolu_01RnfcbngAsQcGHJiWPJdmza";
    const after = await interruptAfter(recorded, recorded.findIndex((m) => m.type === "assistant" && m.parent_tool_use_id === call));
    expect(after).toMatchObject([
      { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: call, is_error: true }] }, tool_result_meta: [{ id: call, non_execution_kind: "user-rejected" }] },
      { type: "system", subtype: "task_notification", task_id: "ae998f7e23697e1dc", tool_use_id: call, status: "stopped" },
      { type: "user", message: { content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } },
      { type: "result", subtype: "error_during_execution" },
    ]);
  });

  it("stops every started subagent under an interrupted Agent call, the deepest first", async () => {
    const recorded: DriverMessage[] = [
      { type: "system", subtype: "init", session_id: "s" },
      { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "outer", name: "Agent", input: {} }] } },
      { type: "system", subtype: "task_started", task_id: "a-outer", tool_use_id: "outer" },
      { type: "assistant", parent_tool_use_id: "outer", agent_id: "a-outer", message: { content: [{ type: "tool_use", id: "inner", name: "Task", input: {} }] } },
      { type: "system", subtype: "task_started", task_id: "a-inner", tool_use_id: "inner", parent_task_id: "a-outer" },
      { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "done", name: "Agent", input: {} }] } },
      { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "done", content: "ok" }] } },
      { type: "result", subtype: "success", session_id: "s" },
    ];
    const after = await interruptAfter(recorded, 6);
    expect(after.map((m) => [m.type, m.subtype ?? m.tool_result_meta ?? null, m.task_id ?? null])).toEqual([
      ["user", [{ id: "outer", non_execution_kind: "user-rejected", call_ended: "stopped_during_run" }], null],
      ["system", "task_notification", "a-inner"],
      ["system", "task_notification", "a-outer"],
      ["user", null, null],
      ["result", "error_during_execution", null],
    ]);
  });

  it("adds nothing to an interrupt when no Agent call is open", async () => {
    const recorded = loadFixture(FIXTURES.subagent);
    const after = await interruptAfter(recorded, recorded.findIndex((m) => m.subtype === "task_notification") + 1);
    expect(after.map((m) => m.type)).toEqual(["result"]);
  });

  const MAIN_BASH = "toolu_01KYtAA71LH1zPn1sd7d3t79";
  const SUB_BASH = "toolu_018MpTtvdax8iAXoaqEbguf2";
  const replay = async (recorded: typeof messages, answer: string | null | Error) => {
    const order: string[] = [];
    const calls: boolean[] = [];
    const driver = createFakeDriver({ messages: recorded, effects: { [MAIN_BASH]: () => void order.push("effect") }, turnPerSend: false });
    const session = driver.start({
      cwd: "/w",
      prompt: "p",
      limits: {},
      after_bash: (call) => {
        calls.push(call.backgrounded);
        order.push("after_bash");
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    for await (const message of session.messages) {
      order.push(message.parent_tool_use_id ? `${message.type}(sub)` : message.type);
      if (order.filter((t) => t === "result").length === splitTurns(recorded).length) await session.stop();
    }
    return { order, calls, checks: driver.checks };
  };

  it("calls after_bash before the result of a Bash call that ran, not of a denied or refused one", async () => {
    expect((await replay(messages, "changed")).calls).toEqual([]);
    expect((await replay(loadFixture(FIXTURES.denied), "changed")).calls).toEqual([]);
    const ran = await replay(withBashOutcome(messages, MAIN_BASH, "ok"), null);
    expect(ran.calls).toEqual([false]);
    expect(ran.order.slice(ran.order.indexOf("effect"), ran.order.indexOf("effect") + 3)).toEqual(["effect", "after_bash", "user"]);
    expect(ran.checks).toEqual([{ tool_use_id: MAIN_BASH, answer: null }]);
    expect((await replay(withBashOutcome(messages, MAIN_BASH, "background"), null)).calls).toEqual([true]);
  });

  it("ends the session on a reason only after a main-thread call that did not fail, as Claude Code does", async () => {
    const stopped = await replay(withBashOutcome(messages, MAIN_BASH, "ok"), "changed");
    expect(stopped.order.slice(-3)).toEqual(["after_bash", "user", "result"]);
    expect(stopped.order.filter((t) => t === "assistant(sub)")).toEqual([]);
    expect((await replay(withBashOutcome(messages, MAIN_BASH, "ok"), new Error("EACCES"))).checks).toEqual([{ tool_use_id: MAIN_BASH, answer: "Error: EACCES" }]);
    const failed = await replay(withBashOutcome(messages, MAIN_BASH, "failed"), "changed");
    expect(failed.order.filter((t) => t === "assistant(sub)").length).toBeGreaterThan(0);
    expect(failed.checks).toEqual([{ tool_use_id: MAIN_BASH, answer: "changed" }]);
  });

  it("ends only the subagent on a reason from its Bash call", async () => {
    expect((await replay(loadFixture(FIXTURES.nestedParallel), null)).checks).toEqual([{ tool_use_id: SUB_BASH, answer: null }]);
    const recorded = withBashOutcome(loadFixture(FIXTURES.subagent), "toolu_012SWk9dZA9sSajHTHqhzGDo", "ok");
    const kept = await replay(recorded, null);
    const ended = await replay(recorded, "changed");
    expect(kept.order.filter((t) => t === "assistant(sub)")).toHaveLength(3);
    expect(ended.order.filter((t) => t === "assistant(sub)")).toHaveLength(1);
    expect(ended.order.filter((t) => t === "assistant")).toEqual(kept.order.filter((t) => t === "assistant"));
  });

  it("does not call after_bash for a call that an interrupt stopped", async () => {
    const interrupted = withBashOutcome(messages, MAIN_BASH, "ok").map((m) =>
      JSON.stringify(m).includes(`"tool_use_id":"${MAIN_BASH}"`) && m.type === "user"
        ? { ...m, message: { role: "user", content: [{ type: "tool_result", tool_use_id: MAIN_BASH, is_error: true, content: "The user doesn't want to proceed with this tool use. The tool use was rejected." }] } }
        : m,
    );
    expect((await replay(interrupted, "changed")).calls).toEqual([]);
  });
});

describe("test environment", () => {
  it("drops the git settings of the process that started the tests and uses its own git config", () => {
    expect(Object.keys(process.env).filter((name) => name.startsWith("GIT_")).sort()).toEqual(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]);
    expect(process.env.GIT_CONFIG_GLOBAL).toBe(join(import.meta.dirname, "test.gitconfig"));
    expect(process.env.BRT_OUT).toBeUndefined();
  });
});
