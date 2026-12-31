import { describe, expect, it } from "vitest";
import { Event } from "@brt/protocol";
import { FIXTURES, POLICY_DENIED, loadFixture, type DriverMessage } from "@brt/testkit";
import { MAX_TOOL_OUTPUT, SessionMapper, openAfterResult, type MappedEvent } from "./mapping.ts";

function mapAll(messages: DriverMessage[], mapper = new SessionMapper()): MappedEvent[] {
  return messages.flatMap((message) => mapper.map(message));
}

describe("a worker without a Claude login", () => {
  const said = "Not logged in · Please run /login";
  const refused: DriverMessage = { type: "assistant", error: "authentication_failed", message: { content: [{ type: "text", text: said }] } };
  const result = (text: string, is_error = true): DriverMessage => ({ type: "result", subtype: "success", is_error, result: text });
  const ended = (messages: DriverMessage[], env: Record<string, string> = {}) =>
    mapAll(messages, new SessionMapper(env)).filter((e) => e.event.type === "turn.ended").map((e) => e.event as Extract<Event, { type: "turn.ended" }>);

  it("names the fix of the Docker install when the SDK says the login was refused", () => {
    const [turn] = ended([refused, result("Invalid API key")], { BRT_COMPOSE: "1" });
    expect(turn?.outcome).toBe("error");
    expect(turn?.problem).toBe("Claude Code on the worker has no login, or its login was not accepted. Run `docker compose run --rm --no-deps worker setup`, then `docker compose restart worker`.");
  });

  it("reads the same from the result alone, and names the fix without Docker", () => {
    expect(ended([result(said)])[0]?.problem).toContain("run `claude auth login`");
  });

  it("keeps the mark for one turn only", () => {
    expect(ended([refused, result(said), result("the API is down")])[1]).not.toHaveProperty("problem");
  });

  it("takes no text of the agent for it", () => {
    expect(ended([{ type: "assistant", message: { content: [{ type: "text", text: said }] } }, result(said, false)])[0]).not.toHaveProperty("problem");
  });
});

describe("mapping of the tool-use recording (one subagent, one follow-up turn)", () => {
  const events = mapAll(loadFixture(FIXTURES.toolUse));

  it("emits valid protocol events in the recorded order", () => {
    for (const { event } of events) expect(Event.safeParse(event).success).toBe(true);
    expect(events.map((e) => e.event.type)).toEqual([
      "session.started",
      "tool.started",
      "tool.finished",
      "tool.started",
      "agent.started",
      "tool.started",
      "tool.finished",
      "agent.ended",
      "tool.finished",
      "message.assistant",
      "usage.updated",
      "turn.ended",
      "message.assistant",
      "usage.updated",
      "turn.ended",
    ]);
  });

  it("reads session.started from the init message and ignores the init repeated on the next turn", () => {
    expect(events[0]?.event).toEqual({
      type: "session.started",
      model: "claude-fable-5-2",
      cwd: "/home/user/Projects/workspace/solar",
      permission_mode: "default",
      claude_code_version: "2.1.346",
    });
  });

  it("shows the denied Bash call as a failed tool", () => {
    expect(events[2]?.event).toMatchObject({ type: "tool.finished", is_error: true });
    expect((events[2]?.event as { output: string }).output).toContain("brt runner M1: read-only session");
  });

  it("gives per-turn usage on turn.ended and running totals on usage.updated", () => {
    const turns = events.filter((e) => e.event.type === "turn.ended").map((e) => e.event);
    const totals = events.filter((e) => e.event.type === "usage.updated").map((e) => e.event);
    expect(turns[1]).toMatchObject({ outcome: "success", num_turns: 1, usage: { input_tokens: 4, output_tokens: 104 } });
    expect(totals[1]).toMatchObject({ usage: { input_tokens: 14, output_tokens: 1296, cost_usd_estimate: 0.49316060000000006 } });
  });
});

describe("usage of a turn cut before its result", () => {
  // The tool-use recording cut in the middle of its second turn: the model call is there, the result is not.
  const cut = loadFixture(FIXTURES.toolUse).slice(0, 23);

  it("adds the model calls seen since the last result to the session total and marks it incomplete", () => {
    const mapper = new SessionMapper();
    const events = mapAll(cut, mapper);
    const total = events.filter((e) => e.event.type === "usage.updated").at(-1)?.event as Extract<Event, { type: "usage.updated" }>;
    const usage = mapper.cutTurnUsage();
    expect(Event.parse({ type: "usage.updated", usage })).toBeTruthy();
    // The repeated message of one call counts once.
    expect(usage).toEqual({
      input_tokens: total.usage.input_tokens + 4,
      output_tokens: total.usage.output_tokens + 2,
      cache_read_tokens: total.usage.cache_read_tokens + 20678,
      cache_creation_tokens: total.usage.cache_creation_tokens + 76,
      cost_usd_estimate: total.usage.cost_usd_estimate,
      incomplete: true,
    });
  });

  it("counts the calls of a first turn cut before any result, subagents included", () => {
    const mapper = new SessionMapper();
    mapAll(loadFixture(FIXTURES.toolUse).slice(0, 13), mapper);
    expect(mapper.cutTurnUsage()).toEqual({ input_tokens: 6, output_tokens: 32, cache_read_tokens: 16698, cache_creation_tokens: 31027, incomplete: true });
  });

  it("counts a repeated message without id once", () => {
    const mapper = new SessionMapper();
    const withoutId = (m: DriverMessage): DriverMessage => ({ ...m, message: { ...(m.message as Record<string, unknown>), id: undefined } });
    mapAll(loadFixture(FIXTURES.toolUse).slice(0, 23).map((m, i) => (i === 21 || i === 22 ? withoutId(m) : m)), mapper);
    expect(mapper.cutTurnUsage()).toMatchObject({ incomplete: true });
    const withId = new SessionMapper();
    mapAll(cut, withId);
    expect(mapper.cutTurnUsage()).toEqual(withId.cutTurnUsage());
  });

  it("has nothing to add after a turn ended with its result", () => {
    const mapper = new SessionMapper();
    mapAll(loadFixture(FIXTURES.toolUse), mapper);
    expect(mapper.cutTurnUsage()).toBeNull();
  });
});

describe("mapping of the subagent recording", () => {
  const events = mapAll(loadFixture(FIXTURES.subagent));
  const agentCall = events.find((e) => e.event.type === "tool.started" && e.event.name === "Agent");
  const started = events.find((e) => e.event.type === "agent.started");

  it("starts the subagent once, linked to the Agent tool call of the main agent", () => {
    expect(events.filter((e) => e.event.type === "agent.started")).toHaveLength(1);
    expect(agentCall?.agent_id).toBeNull();
    expect(started).toEqual({
      agent_id: "ae998f7e23697e1dc",
      event: {
        type: "agent.started",
        agent_type: "Explore",
        parent_agent_id: null,
        tool_use_id: (agentCall?.event as { tool_use_id: string }).tool_use_id,
        description: "Find CLI entry point",
        prompt: expect.stringContaining("read pyproject.toml and find where the CLI entry point is defined"),
      },
    });
  });

  it("puts the subagent id on the subagent's own events and null on the main agent's", () => {
    const between = events.slice(events.indexOf(started as MappedEvent) + 1, events.findIndex((e) => e.event.type === "agent.ended"));
    expect(between.map((e) => e.event.type)).toEqual(["tool.started", "tool.finished", "tool.started", "tool.finished", "tool.started", "tool.finished"]);
    for (const e of between) expect(e.agent_id).toBe("ae998f7e23697e1dc");
    const ended = events.find((e) => e.event.type === "agent.ended");
    // tool_uses and duration_ms come from task_notification.usage.
    expect(ended).toMatchObject({ agent_id: "ae998f7e23697e1dc", event: { outcome: "completed", tool_uses: 3, duration_ms: 5197 } });
    // The size of the last model call (input, cache and output), not a sum over the calls.
    expect((ended?.event as { context_tokens?: number }).context_tokens).toBe(19475);
    expect(ended?.event).not.toHaveProperty("usage");
    const tail = events.slice(events.indexOf(ended as MappedEvent) + 1);
    expect(tail.map((e) => e.event.type)).toEqual(["tool.finished", "message.assistant", "usage.updated", "turn.ended"]);
    for (const e of tail) expect(e.agent_id).toBeNull();
  });

  it("knows the SDK session id", () => {
    const mapper = new SessionMapper();
    mapAll(loadFixture(FIXTURES.subagent), mapper);
    expect(mapper.session_id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("mapping of the nested-parallel recording (two subagents started in one message)", () => {
  const events = mapAll(loadFixture(FIXTURES.nestedParallel));
  const calls = events.filter((e) => e.event.type === "tool.started" && e.event.name === "Agent");
  const starts = events.filter((e) => e.event.type === "agent.started");
  const A = "a0b9c87119a7c4c18";
  const B = "a30a7cb79a5f25166";

  it("emits valid protocol events", () => {
    for (const { event } of events) expect(Event.safeParse(event).success).toBe(true);
  });

  it("makes two agent nodes, each linked to its own Agent call of the main agent", () => {
    expect(calls.map((c) => c.agent_id)).toEqual([null, null]);
    expect(starts.map((s) => s.agent_id)).toEqual([A, B]);
    const ids = calls.map((c) => (c.event as { tool_use_id: string }).tool_use_id);
    expect(starts.map((s) => s.event)).toEqual([
      expect.objectContaining({ agent_type: "Explore", parent_agent_id: null, tool_use_id: ids[0], prompt: expect.stringContaining("README.md") }),
      expect.objectContaining({ agent_type: "Explore", parent_agent_id: null, tool_use_id: ids[1], prompt: expect.stringContaining("pyproject.toml") }),
    ]);
  });

  it("keeps each subagent's own agent_id while their messages interleave", () => {
    const own = events.filter((e) => e.agent_id !== null).map((e) => [e.event.type, e.agent_id]);
    expect(own).toEqual([
      ["agent.started", A],
      ["agent.started", B],
      ["tool.started", A],
      ["tool.finished", A],
      ["tool.started", B],
      ["tool.finished", B],
      ["agent.ended", B],
      ["agent.ended", A],
    ]);
    const ownerOfCall = new Map<string, string | null>();
    for (const e of events) {
      if (e.event.type === "tool.started") ownerOfCall.set(e.event.tool_use_id, e.agent_id);
      if (e.event.type === "tool.finished") expect(e.agent_id).toBe(ownerOfCall.get(e.event.tool_use_id));
    }
  });

  it("keeps the ids apart when the tool calls of the two subagents alternate", () => {
    const raw = loadFixture(FIXTURES.nestedParallel);
    const toolMessage = (agent: string, block: string) => raw.findIndex((m) => m.agent_id === agent && JSON.stringify(m.message).includes(`"type":"${block}"`));
    const order = [toolMessage(A, "tool_use"), toolMessage(B, "tool_use"), toolMessage(A, "tool_result"), toolMessage(B, "tool_result")];
    const picked = order.map((i) => raw[i] as DriverMessage);
    const rest = raw.filter((_, i) => !order.includes(i));
    const at = rest.findIndex((m) => m.subtype === "task_updated");
    const mapped = mapAll([...rest.slice(0, at), ...picked, ...rest.slice(at)]);
    const tools = mapped.filter((e) => e.agent_id !== null && e.event.type.startsWith("tool.")).map((e) => [e.event.type, e.agent_id]);
    expect(tools).toEqual([
      ["tool.started", A],
      ["tool.started", B],
      ["tool.finished", A],
      ["tool.finished", B],
    ]);
  });

  it("ends each node once, with its own tool count and duration", () => {
    const ends = events.filter((e) => e.event.type === "agent.ended");
    expect(ends).toEqual([
      { agent_id: B, event: expect.objectContaining({ outcome: "completed", tool_uses: 1, duration_ms: 2090 }) },
      { agent_id: A, event: expect.objectContaining({ outcome: "completed", tool_uses: 1, duration_ms: 2890 }) },
    ]);
    expect(events.slice(-2).map((e) => e.event.type)).toEqual(["usage.updated", "turn.ended"]);
  });
});

describe("mapping of the subagent-interrupt recording (interrupt while a foreground subagent runs Bash)", () => {
  const AGENT = "a2d1b5bc6ae03a554";
  const interrupted = (messages: DriverMessage[]) => {
    const mapper = new SessionMapper();
    return messages.flatMap((message) => {
      if (message.type === "user" && !message.parent_tool_use_id && JSON.stringify(message.message).includes("tool_result")) mapper.markInterrupted();
      return mapper.map(message);
    });
  };

  it("ends the subagent node as stopped, once, when the failed Agent result comes first", () => {
    const events = interrupted(loadFixture(FIXTURES.subagentInterrupt));
    for (const { event } of events) expect(Event.safeParse(event).success).toBe(true);
    expect(events.filter((e) => e.event.type === "agent.ended")).toEqual([{ agent_id: AGENT, event: { type: "agent.ended", outcome: "stopped" } }]);
    expect(events.filter((e) => e.agent_id === null).map((e) => e.event.type)).toEqual([
      "session.started",
      "tool.started",
      "tool.finished",
      "usage.updated",
      "turn.ended",
    ]);
    expect(events.at(-1)?.event).toMatchObject({ type: "turn.ended", outcome: "interrupted" });
  });

  it("ends it as stopped too when the task notification comes first", () => {
    const raw = loadFixture(FIXTURES.subagentInterrupt);
    const result = raw.findIndex((m) => m.type === "user" && !m.parent_tool_use_id && JSON.stringify(m.message).includes("tool_result"));
    const notification = raw.findIndex((m) => m.subtype === "task_notification");
    const reordered = raw.filter((_, i) => i !== result);
    reordered.splice(notification, 0, raw[result] as DriverMessage);
    const ends = interrupted(reordered).filter((e) => e.event.type === "agent.ended");
    expect(ends).toEqual([{ agent_id: AGENT, event: { type: "agent.ended", outcome: "stopped" } }]);
  });

  it("still ends a started subagent as failed when its call has another non-execution kind", () => {
    const raw = loadFixture(FIXTURES.subagentInterrupt).filter((m) => m.subtype !== "task_notification");
    const other = raw.map((m) =>
      Array.isArray(m.tool_result_meta)
        ? { ...m, tool_result_meta: m.tool_result_meta.map((item: Record<string, unknown>) => ({ id: item.id, non_execution_kind: "permission-denied" })) }
        : m,
    );
    const ends = mapAll(other).filter((e) => e.event.type === "agent.ended");
    expect(ends).toEqual([{ agent_id: AGENT, event: expect.objectContaining({ outcome: "failed" }) }]);
  });

  it("still ends a subagent whose Agent call failed on its own as failed", () => {
    const raw = loadFixture(FIXTURES.subagentInterrupt).filter((m) => m.subtype !== "task_notification");
    const failed = raw.map((m) => {
      if (!Array.isArray(m.tool_result_meta)) return m;
      const copy = { ...m };
      delete copy.tool_result_meta;
      return copy;
    });
    const ends = mapAll(failed).filter((e) => e.event.type === "agent.ended");
    expect(ends).toEqual([{ agent_id: AGENT, event: expect.objectContaining({ outcome: "failed" }) }]);
  });
});

describe("mapping of the subagent denial recording", () => {
  const SUB = "ae998f7e23697e1dc";
  const CALL = "toolu_012SWk9dZA9sSajHTHqhzGDo";

  it("puts the denial on the subagent that made the call", () => {
    const events = mapAll(loadFixture(FIXTURES.subagentDenied));
    for (const { event } of events) expect(Event.safeParse(event).success).toBe(true);
    expect(events.filter((e) => e.event.type === "policy.denied")).toMatchObject([
      { agent_id: SUB, event: { type: "policy.denied", name: "Bash", tool_use_id: CALL } },
    ]);
    const started = events.find((e) => e.event.type === "tool.started" && e.event.tool_use_id === CALL);
    expect(started?.agent_id).toBe(SUB);
  });

  it.each([null, "some-other-agent"])("takes the agent of the tool call when the hook reported %s", (reported) => {
    const messages = loadFixture(FIXTURES.subagentDenied).map((m) =>
      m.type === POLICY_DENIED ? { ...m, agent_id: reported } : m,
    );
    const denial = mapAll(messages).find((e) => e.event.type === "policy.denied");
    expect(denial?.agent_id).toBe(SUB);
  });

  it("takes the agent of the tool call when the denial arrives first", () => {
    const messages = loadFixture(FIXTURES.subagentDenied);
    const at = messages.findIndex((m) => m.type === POLICY_DENIED);
    const early = [...messages];
    const [denial] = early.splice(at, 1);
    early.splice(messages.findIndex((m) => m.type === "assistant" && m.parent_tool_use_id), 0, { ...denial, type: POLICY_DENIED, agent_id: null });
    const events = mapAll(early);
    const types = events.map((e) => e.event.type);
    expect(types.indexOf("policy.denied")).toBe(types.indexOf("tool.started", types.indexOf("agent.started")) + 1);
    expect(events.find((e) => e.event.type === "policy.denied")?.agent_id).toBe(SUB);
  });
});

describe("mapping of the denied recording", () => {
  const events = mapAll(loadFixture(FIXTURES.denied));

  it("reports the denial between the tool call and its failed result", () => {
    for (const { event } of events) expect(Event.safeParse(event).success).toBe(true);
    expect(events.map((e) => e.event.type)).toEqual([
      "session.started",
      "tool.started",
      "policy.denied",
      "tool.finished",
      "message.assistant",
      "usage.updated",
      "turn.ended",
    ]);
    const call = events[1]?.event as { tool_use_id: string };
    expect(events[2]).toEqual({
      agent_id: null,
      event: { type: "policy.denied", name: "Bash", tool_use_id: call.tool_use_id, reason: expect.stringContaining("read-only session") },
    });
    expect(events[3]?.event).toMatchObject({ type: "tool.finished", tool_use_id: call.tool_use_id, is_error: true });
    expect(events.at(-1)?.event).toMatchObject({ type: "turn.ended", outcome: "success" });
  });
});

describe("mapping rules without a recording", () => {
  const sessionId = "s-1";

  it("cuts long tool output and marks it truncated", () => {
    const mapper = new SessionMapper();
    const [finished] = mapper.map({
      type: "user",
      session_id: sessionId,
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x".repeat(MAX_TOOL_OUTPUT + 5) }] },
    });
    expect(finished?.event).toMatchObject({ type: "tool.finished", truncated: true });
    expect((finished?.event as { output: string }).output).toHaveLength(MAX_TOOL_OUTPUT);
  });

  it.each([
    ["success", false, false, "success"],
    ["success", true, false, "error"],
    ["error_max_turns", true, false, "max_turns"],
    ["error_max_budget_usd", true, false, "budget_exceeded"],
    ["error_during_execution", true, false, "error"],
    ["error_during_execution", true, true, "interrupted"],
  ])("maps result %s (is_error %s, interrupted %s) to %s", (subtype, isError, interrupted, outcome) => {
    const mapper = new SessionMapper();
    if (interrupted) mapper.markInterrupted();
    const turn = mapper.map({ type: "result", subtype, is_error: isError, session_id: sessionId, modelUsage: {} }).at(-1);
    expect(turn?.event).toMatchObject({ type: "turn.ended", outcome });
  });

  it("starts a subagent from parent_tool_use_id alone when no task message came first", () => {
    const mapper = new SessionMapper();
    mapper.map({
      type: "assistant",
      session_id: sessionId,
      parent_tool_use_id: null,
      message: { content: [{ type: "tool_use", id: "call-1", name: "Task", input: { subagent_type: "reviewer", description: "review" } }] },
    });
    const events = mapper.map({
      type: "assistant",
      session_id: sessionId,
      parent_tool_use_id: "call-1",
      message: { content: [{ type: "text", text: "looking" }] },
    });
    expect(events).toEqual([
      { agent_id: "call-1", event: { type: "agent.started", agent_type: "reviewer", parent_agent_id: null, tool_use_id: "call-1", description: "review" } },
      { agent_id: "call-1", event: { type: "message.assistant", text: "looking" } },
    ]);
    const end = mapper.map({
      type: "user",
      session_id: sessionId,
      parent_tool_use_id: null,
      message: { content: [{ type: "tool_result", tool_use_id: "call-1", content: [{ type: "text", text: "done" }] }] },
    });
    expect(end.map((e) => [e.agent_id, e.event.type])).toEqual([
      [null, "tool.finished"],
      ["call-1", "agent.ended"],
    ]);
  });

  it("puts a denial made inside a subagent on that subagent's node", () => {
    const mapper = new SessionMapper();
    mapper.map({ type: "system", subtype: "task_started", task_id: "sub", tool_use_id: "c1", subagent_type: "Explore", description: "d" });
    mapper.map({ type: "assistant", parent_tool_use_id: "c1", agent_id: "sub", message: { content: [{ type: "tool_use", id: "w1", name: "Write", input: {} }] } });
    expect(mapper.map({ type: "brt.policy_denied", name: "Write", reason: "read-only", tool_use_id: "w1", agent_id: "sub" })).toEqual([
      { agent_id: "sub", event: { type: "policy.denied", name: "Write", reason: "read-only", tool_use_id: "w1" } },
    ]);
    expect(mapper.map({ type: "brt.policy_denied", name: "Bash", reason: "skill shell" })).toEqual([
      { agent_id: null, event: { type: "policy.denied", name: "Bash", reason: "skill shell" } },
    ]);
  });

  it("puts a denial that arrives before its tool call right after the tool.started", () => {
    const mapper = new SessionMapper();
    expect(mapper.map({ type: "brt.policy_denied", name: "Bash", reason: "no", tool_use_id: "b1", agent_id: "sub" })).toEqual([]);
    const events = mapper.map({
      type: "assistant",
      parent_tool_use_id: "c1",
      agent_id: "sub",
      message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: {} }] },
    });
    expect(events.map((e) => [e.event.type, e.agent_id])).toEqual([
      ["agent.started", "sub"],
      ["tool.started", "sub"],
      ["policy.denied", "sub"],
    ]);
    mapper.map({ type: "brt.policy_denied", name: "Write", reason: "no", tool_use_id: "never-seen" });
    const end = mapper.map({ type: "result", subtype: "success", modelUsage: {} });
    expect(end.map((e) => e.event.type)).toEqual(["policy.denied", "usage.updated", "turn.ended"]);
  });

  it("takes the prompt from the Agent call and the totals from its result when no task message came", () => {
    const mapper = new SessionMapper();
    mapper.map({
      type: "assistant",
      session_id: sessionId,
      parent_tool_use_id: null,
      message: { content: [{ type: "tool_use", id: "c1", name: "Agent", input: { subagent_type: "Explore", prompt: "read it" } }] },
    });
    const [started] = mapper.map({ type: "assistant", parent_tool_use_id: "c1", agent_id: "x", message: { content: [] } });
    expect(started?.event).toMatchObject({ type: "agent.started", prompt: "read it" });
    const end = mapper.map({
      type: "user",
      parent_tool_use_id: null,
      tool_use_result: { totalToolUseCount: 2, totalDurationMs: 1500.4 },
      message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "done" }] },
    });
    expect(end[1]).toEqual({ agent_id: "x", event: { type: "agent.ended", outcome: "completed", last_message: "done", tool_uses: 2, duration_ms: 1500 } });
  });

  it("forgets an interrupt once the turn it was meant for has ended", () => {
    const mapper = new SessionMapper();
    mapper.markInterrupted();
    mapper.map({ type: "result", subtype: "error_during_execution", is_error: true, modelUsage: {} });
    const turn = mapper.map({ type: "result", subtype: "error_during_execution", is_error: true, modelUsage: {} }).at(-1);
    expect(turn?.event).toMatchObject({ type: "turn.ended", outcome: "error" });
  });

  it("links a nested subagent to the subagent that called it", () => {
    const mapper = new SessionMapper();
    mapper.map({ type: "system", subtype: "task_started", task_id: "outer", tool_use_id: "c1", subagent_type: "Plan", description: "d" });
    mapper.map({
      type: "assistant",
      session_id: sessionId,
      parent_tool_use_id: "c1",
      agent_id: "outer",
      message: { content: [{ type: "tool_use", id: "c2", name: "Agent", input: { subagent_type: "Explore" } }] },
    });
    const [inner] = mapper.map({ type: "system", subtype: "task_started", task_id: "inner", tool_use_id: "c2", description: "d2" });
    expect(inner).toMatchObject({ agent_id: "inner", event: { agent_type: "Explore", parent_agent_id: "outer" } });
  });
});

describe("denials held for a tool call that never arrives", () => {
  it("gives them back when the session ends, once", () => {
    const mapper = new SessionMapper();
    const denial = { type: "brt.policy_denied", name: "Bash", reason: "read-only", tool_use_id: "toolu_late", agent_id: "a1" } as unknown as DriverMessage;
    expect(mapper.map(denial)).toEqual([]);
    expect(mapper.flushHeld()).toEqual([
      { agent_id: "a1", event: { type: "policy.denied", name: "Bash", reason: "read-only", tool_use_id: "toolu_late" } },
    ]);
    expect(mapper.flushHeld()).toEqual([]);
  });
});

describe("open sends after a result", () => {
  const result = (fields: Record<string, unknown>): DriverMessage => ({ type: "result", subtype: "success", ...fields });

  it("closes every send the result names, also one folded into the running turn", () => {
    expect(openAfterResult(["a", "b"], result({ user_message_uuid: "a", user_message_uuids: ["a", "b"], queued_turn_count: 0 }))).toEqual([]);
  });

  it("keeps a send that was queued behind the turn", () => {
    expect(openAfterResult(["a", "b"], result({ user_message_uuid: "a", user_message_uuids: ["a"], queued_turn_count: 1 }))).toEqual(["b"]);
  });

  it("closes a send older than the newest one named, since the queue keeps its order", () => {
    expect(openAfterResult(["a", "b", "c"], result({ user_message_uuid: "b" }))).toEqual(["c"]);
  });

  it("closes two queued sends that were merged into one turn", () => {
    expect(openAfterResult(["u1", "u2", "u3"], result({ user_message_uuid: "u1", user_message_uuids: ["u1"] }))).toEqual(["u2", "u3"]);
    expect(openAfterResult(["u2", "u3"], result({ user_message_uuid: "u3", user_message_uuids: ["u2", "u3"] }))).toEqual([]);
  });

  it("without uuids closes one send, whatever queued_turn_count says", () => {
    expect(openAfterResult(["a", "b"], result({ queued_turn_count: 0 }))).toEqual(["b"]);
    expect(openAfterResult(["a", "b", "c"], result({ queued_turn_count: 0 }))).toEqual(["b", "c"]);
    expect(openAfterResult(["a", "b"], result({}))).toEqual(["b"]);
    expect(openAfterResult(["a", "b"], result({ user_message_uuids: ["x"] }))).toEqual(["b"]);
    expect(openAfterResult([], result({}))).toEqual([]);
  });
});
