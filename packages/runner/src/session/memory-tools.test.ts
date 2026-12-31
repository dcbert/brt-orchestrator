import { describe, expect, it } from "vitest";
import { MEMORY, MEMORY_ANSWER_NOT_KEPT, MEMORY_BEGIN, MEMORY_END, MEMORY_IS_DATA, MEMORY_LIMITS, MEMORY_NO_NOTE, MEMORY_TOOLS, MEMORY_UNAVAILABLE, runStats, type RunnerFrame, type ServerFrame } from "@brt/protocol";
import { FIXTURES, createFakeDriver, loadFixture, type DriverMessage } from "@brt/testkit";
import { MemoryQueries, queryFields, resultText } from "./memory-tools.ts";
import { decideTool, type PolicyContext } from "./policy.ts";
import { policyContext, sessionOptions } from "./sdk-driver.ts";
import { waitFor } from "../testing/test-support.ts";
import { hub, implementStart, makeRunner, ofType, ticketStart, useTicketFixture } from "../testing/ticket-test-support.ts";

type Query = Extract<RunnerFrame, { type: "memory.query" }>;
type Result = Extract<ServerFrame, { type: "memory.result" }>;

const NODE = { id: "mem_0123456789abcdefghij", kind: "rejection", title: "Do not cache the price list", text: "Old prices for a day…", date: "2026-12-01", source: "run r-9" };
const recording = loadFixture(FIXTURES.memoryTools);
const withInput = (extra: Record<string, unknown>): DriverMessage[] =>
  recording.map((message) => {
    const inner = message.message as { content?: unknown } | undefined;
    if (!Array.isArray(inner?.content)) return message;
    const content = (inner.content as { type: string; name?: string; input?: object }[]).map((block) =>
      block.type === "tool_use" && block.name?.startsWith("mcp__") ? { ...block, input: { ...block.input, ...extra } } : block,
    );
    return { ...message, message: { ...inner, content } };
  });

describe("the fields of a query", () => {
  it("takes only the known fields, inside the limits of the frame", () => {
    expect(queryFields("search", { query: "cache", run_id: "r2", repo: "other", scope: "all", node_id: "x", session_id: "s" })).toEqual({ query: "cache" });
    expect(queryFields("expand", { id: "mem_1", run_id: "r2", query: "x" })).toEqual({ node_id: "mem_1" });
    const long = "x".repeat(5_000);
    const fields = queryFields("search", { query: long, paths: [long, ...Array.from({ length: 30 }, (_, i) => `src/${i}.ts`), 7], kinds: Array.from({ length: 30 }, () => long) });
    expect(fields?.query).toHaveLength(MEMORY_LIMITS.toolQuery);
    expect(fields?.paths).toEqual(Array.from({ length: MEMORY_LIMITS.toolPaths }, (_, i) => `src/${i}.ts`));
    expect(fields?.kinds).toEqual(Array.from({ length: 10 }, () => "x".repeat(40)));
    expect(queryFields("search", { query: `${"x".repeat(MEMORY_LIMITS.toolQuery - 1)}😀` })?.query).toBe("x".repeat(MEMORY_LIMITS.toolQuery - 1));
    expect(queryFields("expand", { id: long })).toBeNull();
    expect(queryFields("search", { query: { run_id: "r2" } })).toBeNull();
  });

  it("does not send what no limit covers", async () => {
    const sent: RunnerFrame[] = [];
    const queries = new MemoryQueries((frame) => (sent.push(frame), true), 20);
    expect(await queries.ask("r1", null, "search", { query: "x" })).toBe(MEMORY_UNAVAILABLE);
    expect(await queries.ask("r1", "", "search", { query: "x" })).toBe(MEMORY_UNAVAILABLE);
    expect(await queries.ask("r1", "s1", "expand", { id: "x".repeat(101) })).toBe(MEMORY_NO_NOTE);
    expect(sent).toEqual([]);
  });
});

describe("the text of a result", () => {
  const result = (over: Partial<Result>): Result => ({ type: "memory.result", query_id: "q", ...over });

  it("puts the notes between the markers, after the sentence that says they are data", () => {
    const text = resultText(result({ nodes: [NODE, { ...NODE, id: "mem_2", text: "", staleness: "the code changed" }], truncated: true }));
    expect(text.split("\n")).toEqual([
      MEMORY_IS_DATA,
      "",
      MEMORY_BEGIN,
      `- ${NODE.id} | rejection | 2026-12-01 | run r-9 | Do not cache the price list`,
      "  Old prices for a day…",
      "- mem_2 | rejection | 2026-12-01 | run r-9 | the code changed | Do not cache the price list",
      MEMORY_END,
      "",
      "Some text was cut, or more notes match.",
    ]);
  });

  it("says when there is no note, and hides an error of the server", () => {
    expect(resultText(result({ nodes: [] }))).toBe(MEMORY_NO_NOTE);
    expect(resultText(result({ error: "memory could not be read" }))).toBe(MEMORY_UNAVAILABLE);
    expect(resultText(result({}))).toBe(MEMORY_UNAVAILABLE);
  });
});

describe("the policy", () => {
  const ctx = (memory: boolean): PolicyContext => policyContext({ cwd: "/w", limits: {}, prompt: "x", ...(memory ? { memory: async () => "" } : {}) });

  it("allows exactly the two tools, only in a session with memory", () => {
    for (const name of Object.values(MEMORY_TOOLS)) {
      expect(decideTool(name, {}, ctx(true)).allow).toBe(true);
      expect(decideTool(name, {}, ctx(false)).allow).toBe(false);
      expect(decideTool(name).allow).toBe(false);
    }
    for (const name of ["mcp__other__search", "mcp__brt_memory__write", "mcp__brt_memory__search2", "mcp__brt_memory", "mcp__BRT_memory__search", "mcp__x__brt_memory__search", "search", "expand", "ListMcpResourcesTool"]) {
      expect(decideTool(name, {}, ctx(true)).allow, name).toBe(false);
    }
  });

  it("a session has the server only with memory, and no other server", () => {
    const start = { cwd: "/w", limits: {}, prompt: "x" };
    expect(sessionOptions(start).mcpServers).toBeUndefined();
    const sdk = sessionOptions({ ...start, memory: async () => "" });
    expect(Object.keys(sdk.mcpServers ?? {})).toEqual(["brt_memory"]);
    expect(sdk.strictMcpConfig).toBe(true);
  });
});

describe("a session of a ticket run", () => {
  useTicketFixture();

  const memoryStart = { ...implementStart, memory: { tools: true as const } };
  const queries = () => hub.frames.filter((frame): frame is Query => frame.type === "memory.query");
  const results = () => ofType("r1", "tool.finished").map((event) => event.output ?? "");
  // Answers each query once, on the newest connection.
  const answering = (nodes: Result["nodes"] = [NODE]) => {
    const seen = new Set<string>();
    const timer = setInterval(() => {
      for (const { query_id } of queries()) {
        if (seen.has(query_id)) continue;
        seen.add(query_id);
        hub.open?.send(JSON.stringify({ type: "memory.result", query_id, nodes }));
      }
    }, 5);
    return () => clearInterval(timer);
  };
  const run = async (start: typeof implementStart, options: { messages?: DriverMessage[]; timeout?: number } = {}) => {
    const { fake } = makeRunner(createFakeDriver({ messages: options.messages ?? recording }), null, { memory_timeout_ms: options.timeout ?? 5_000 });
    expect((await hub.command("c1", ticketStart("r1"))).ok).toBe(true);
    expect((await hub.command("c2", start)).ok).toBe(true);
    await waitFor(() => ofType("r1", "turn.ended").length === 1);
    return fake;
  };

  it("sends one query per call with the ids of the session, also for a subagent, and keeps the notes out of the events", async () => {
    const stop = answering([{ ...NODE, title: "a zebra title", text: "a zebra body" }]);
    await run(memoryStart);
    stop();
    const ids = { type: "memory.query", run_id: "r1", session_id: recording[0]?.session_id, query_id: expect.any(String) };
    expect(queries()).toEqual([
      { ...ids, op: "search", query: "price cache", paths: ["src/prices.py"] },
      { ...ids, op: "expand", node_id: NODE.id },
      { ...ids, op: "search", query: "price cache" },
    ]);
    expect(results().filter((text) => text === MEMORY_ANSWER_NOT_KEPT)).toHaveLength(3);
    expect(JSON.stringify(hub.events("r1"))).not.toMatch(/zebra|MEMORY DATA/);
    const tools = runStats(hub.events("r1")).stages.flatMap((stage) => stage.tools);
    expect(tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: MEMORY_TOOLS.search, calls: 2, errors: 0, denied: 0 }), expect.objectContaining({ name: MEMORY_TOOLS.expand, calls: 1 })]));
  });

  it("extra fields of a tool input change nothing that is sent", async () => {
    const stop = answering();
    await run(memoryStart, { messages: withInput({ run_id: "r2", session_id: "s2", repo: "other", scope: "all", workspace: "w", op: "write" }) });
    stop();
    expect(queries().map((query) => [query.run_id, query.session_id, query.op])).toEqual(["search", "expand", "search"].map((op) => ["r1", recording[0]?.session_id, op]));
  });

  it("a text over the limits does not close the connection", async () => {
    const stop = answering();
    await run(memoryStart, { messages: withInput({ query: "x".repeat(10_000), paths: ["y".repeat(10_000)] }) });
    stop();
    expect(queries().map((query) => query.query?.length)).toEqual([MEMORY_LIMITS.toolQuery, undefined, MEMORY_LIMITS.toolQuery]);
    expect(hub.sockets).toHaveLength(1);
  });

  it("the session itself gets the notes", async () => {
    const stop = answering();
    const fake = await run(memoryStart);
    expect(await fake.started[0]?.memory?.("search", { query: "x" })).toContain(`${MEMORY_BEGIN}\n- ${NODE.id} | rejection`);
    stop();
  });

  it("a review session has the tools too", async () => {
    const stop = answering();
    const fake = await run({ ...memoryStart, stage: "review", read_only: true });
    stop();
    expect(fake.started[0]?.memory).toBeTypeOf("function");
    expect(queries()).toHaveLength(3);
  });

  it("without the field of an older server the session has no memory and sends nothing", async () => {
    const fake = await run(implementStart);
    expect(fake.started[0]?.memory).toBeUndefined();
    expect(queries()).toEqual([]);
  });

  it("a server that does not answer gives the not-available text in time, and the session goes on", async () => {
    await run(memoryStart, { timeout: 50 });
    expect(queries()).toHaveLength(3);
    expect(results().filter((text) => text === MEMORY_UNAVAILABLE)).toHaveLength(3);
  });

  it("sends nothing to a server whose welcome does not name memory", async () => {
    hub.capabilities = null;
    await run(memoryStart);
    expect(queries()).toEqual([]);
    expect(results().filter((text) => text === MEMORY_UNAVAILABLE)).toHaveLength(3);
  });

  it("stops sending after a reconnect to an older server, and keeps nothing for later", async () => {
    const { fake } = makeRunner(createFakeDriver({ messages: recording.slice(0, 1), turnPerSend: false }), null, { memory_timeout_ms: 1_000 });
    await hub.command("c1", ticketStart("r1"));
    await hub.command("c2", memoryStart);
    await waitFor(() => ofType("r1", "session.started").length === 1);
    const ask = () => fake.started[0]?.memory?.("search", { query: "cache" });
    const stop = answering();
    expect(await ask()).toContain(MEMORY_BEGIN);
    const reconnect = async (capabilities: string[] | null) => {
      hub.capabilities = capabilities;
      const before = hub.frames.filter((frame) => frame.type === "hello").length;
      hub.open?.terminate();
      expect(await ask()).toBe(MEMORY_UNAVAILABLE);
      await waitFor(() => hub.frames.filter((frame) => frame.type === "hello").length > before);
      await hub.command(`c-${before}`, { type: "session.interrupt", run_id: "r1", session_id: "none" });
    };
    await reconnect(null);
    expect(await ask()).toBe(MEMORY_UNAVAILABLE);
    expect(queries()).toHaveLength(1);
    await reconnect([MEMORY]);
    expect(await ask()).toContain(MEMORY_BEGIN);
    expect(queries()).toHaveLength(2);
    stop();
  });

  it("a session that has ended sends nothing", async () => {
    const fake = await run(memoryStart, { timeout: 50 });
    const before = queries().length;
    await hub.command("c3", { type: "session.end", run_id: "r1", session_id: String(recording[0]?.session_id) });
    expect(await fake.started[0]?.memory?.("search", { query: "x" })).toBe(MEMORY_UNAVAILABLE);
    expect(queries()).toHaveLength(before);
  });
});
