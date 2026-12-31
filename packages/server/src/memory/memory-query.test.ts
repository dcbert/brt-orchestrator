import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MEMORY, MEMORY_ANSWER_NOT_KEPT, MEMORY_BEGIN, MEMORY_END, MEMORY_LIMITS, MEMORY_NO_NOTE, MEMORY_TOOLS, MEMORY_UNAVAILABLE, PROTOCOL_VERSION, WORKSPACE_PICK, type Event, type EvidencePack, type MemoryLogPage, type MemoryNode, type MemoryNodeAnswer, type RunnerFrame, type ServerFrame, type Settings } from "@brt/protocol";
import { rankNodes, searchAnswer, toolQuery } from "./memory.ts";
import { lastJsonBlock, reportParts } from "../pipeline/pipeline.ts";
import { NOTES_NOT_KEPT, memoryToolsNote, withoutNotes } from "../runs/prompts.ts";
import type { RunnerConn } from "../orchestrator/orchestrator.ts";
import { createServer, type RunningServer } from "../http/server.ts";
import { api, connectRunner, login, runnerEvent } from "../testing/test-support.ts";

type Query = Extract<RunnerFrame, { type: "memory.query" }>;
type Result = Extract<ServerFrame, { type: "memory.result" }>;
type CommandFrame = Extract<ServerFrame, { type: "command" }>;

const UI_TOKEN = "ui-token-for-memory-query-tests";
const RUNNER_TOKEN = "runner-token-for-memory-query-tests";
const NOT_FOUND = "no memory node with this id was found";
const id = (n: number): string => `mem_${String(n).padStart(20, "0")}`;

function node(over: Partial<MemoryNode> = {}): MemoryNode {
  const at = "2026-12-01T10:00:00.000Z";
  return { id: id(1), repo: "solar", kind: "note", status: "active", title: "a note", body: "", anchors: [], source: {}, text_origin: "person", level: 0, created_at: at, updated_at: at, ...over };
}

type Ctx = { url: string; cookie: string; server: RunningServer };
const servers: RunningServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) await server.close();
});

const ON = (repos: string[], workspaces: string[] = []): Settings["memory"] => ({
  repos: Object.fromEntries(repos.map((r) => [r, { enabled: true }])),
  workspaces: Object.fromEntries(workspaces.map((w) => [w, { enabled: true }])),
});

async function settings(ctx: Ctx, memory: Settings["memory"]): Promise<void> {
  const { version } = ctx.server.orchestrator.settings;
  expect((await api(ctx.url, "PUT", "/api/settings", { repo_limits: {}, templates: [], memory, version }, ctx.cookie)).status).toBe(200);
}

async function start(memory: Settings["memory"] = ON(["solar"]), dbPath = ":memory:"): Promise<Ctx> {
  const server = await createServer({ auth: { mode: "on", uiToken: UI_TOKEN }, runnerToken: RUNNER_TOKEN, dbPath });
  servers.push(server);
  const ctx = { url: server.url, cookie: await login(server.url, UI_TOKEN), server };
  await settings(ctx, memory);
  return ctx;
}

async function create(ctx: Ctx, body: Record<string, unknown>): Promise<string> {
  const answer = await api<MemoryNodeAnswer>(ctx.url, "POST", "/api/memory/nodes", { ...(body.workspace === undefined ? { repo: "solar" } : {}), kind: "note", ...body }, ctx.cookie);
  expect(answer.status).toBe(201);
  return answer.body.node.id;
}

const must = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error("missing");
  return value;
};

type Options = { machine?: string; repo?: string; workspace?: string; repos?: string[]; capabilities?: string[]; verify?: boolean; picked?: string[]; known?: string[] | null; prepared?: string[]; title?: string; body?: string; instructions?: string };

const CLONE = { base_ref: "main", base_sha: "ba5e1234", fetched: true };
const prepared = (repo: string, repos?: string[]): Event => ({ type: "workspace.prepared", path: "/w", repo, ...CLONE, branch: "feature/GH-12", ...(repos !== undefined ? { repos: repos.map((r) => ({ repo: r, project: `acme/${r}`, path: `/w/${r}`, ...CLONE })) } : {}) });

// A ticket run whose implement session has started, driven as a runner would, without a Claude Code session.
function working(ctx: Ctx, options: Options = {}) {
  const o = ctx.server.orchestrator;
  const { machine = "m1", repo = "solar", workspace, repos = [repo] } = options;
  const sent: ServerFrame[] = [];
  const used = new Set<ServerFrame>();
  const conn: RunnerConn = { send: (frame) => (sent.push(frame), true), close: () => {} };
  const capabilities = options.capabilities ?? ["ticket", "workspace", WORKSPACE_PICK, MEMORY];
  const hello: Extract<RunnerFrame, { type: "hello" }> = { type: "hello", protocol: PROTOCOL_VERSION, machine_id: machine, hostname: machine, runner_version: "0", labels: [], repos, capacity: 1, capabilities };
  if (workspace !== undefined) hello.workspace = workspace;
  if (workspace !== undefined && options.known !== null) hello.workspace_repos = options.known ?? repos;
  expect(o.runnerHello(conn, hello, { kind: "shared" })).toBe(true);
  const run = o.createRun({ kind: "ticket", repo, ticket_number: 12, labels: [], limits: {}, priority: 0, machine_id: machine, ...(workspace !== undefined ? { workspace } : {}), ...(options.picked !== undefined ? { picked_repos: options.picked } : {}), ...(options.instructions !== undefined ? { instructions: options.instructions } : {}), ...(options.verify === true ? { mode: "verify" as const } : {}) });
  let seq = 0;
  const emit = (event: Event, session: string | null = null, agent: string | null = null): void => o.runnerEvents(conn, machine, [{ envelope: runnerEvent(run.id, seq++, event, { machine_id: machine, session_id: session, agent_id: agent }) }]);
  const take = (type: string): CommandFrame => {
    const frame = must(sent.find((f): f is CommandFrame => !used.has(f) && f.type === "command" && f.command.type === type));
    used.add(frame);
    return frame;
  };
  const ok = (frame: CommandFrame): void => o.runnerCommandResult({ type: "command.result", command_id: frame.command_id, ok: true });
  const ofRepo = workspace !== undefined ? { repo } : {};
  const gates = (round: number): void => {
    ok(take("gates.run"));
    if (round > 0) emit({ type: "diff.captured", round, base_sha: "ba5e1234", files: [{ path: "src/a.ts", status: "modified", added: 1, removed: 0, binary: false }], patch: "diff --git a/src/a.ts", truncated: false, tree: "abc1234", ...ofRepo });
    emit({ type: "gate.finished", gate_id: "test", round, required: true, status: "passed", exit_code: 0, duration_ms: 5, output_tail: "", ...ofRepo });
    emit({ type: "gates.finished", round, configured: true, ...(workspace !== undefined ? { repos: [{ repo, tree: "abc1234", configured: true }] } : {}) });
  };
  const startCommand = take("run.start");
  emit({ type: "ticket.fetched", repo: `acme/${repo}`, number: 12, title: options.title ?? "Unrelated ticket", body: options.body ?? "Nothing in common.", labels: [], ticket_key: "GH" });
  emit(prepared(repo, workspace !== undefined ? (options.prepared ?? options.picked ?? repos) : undefined));
  ok(startCommand);
  if (workspace === undefined && options.verify !== true) gates(0);
  const command = take("session.start");
  ok(command);
  const session = (sid: string, stage: "implement" | "review"): void => emit({ type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk", stage }, sid);
  session("s-impl", "implement");
  const turn = (sid: string, report: unknown): void => {
    emit({ type: "message.user", text: "the prompt", source: "orchestrator" }, sid);
    emit({ type: "message.assistant", text: `Done.\n\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`` }, sid);
    emit({ type: "turn.ended", outcome: "success" }, sid);
  };
  let n = 0;
  const ask = (over: Partial<Query>, as = machine): Result => {
    const query_id = `q${++n}`;
    const answers: ServerFrame[] = [];
    o.runnerMemoryQuery({ send: (frame) => (answers.push(frame), true), close: () => {} }, as, { type: "memory.query", query_id, run_id: run.id, session_id: "s-impl", op: "search", ...over });
    expect(answers).toHaveLength(1);
    const [answer] = answers;
    if (answer?.type !== "memory.result") throw new Error("no memory.result");
    expect(answer.query_id).toBe(query_id);
    return answer;
  };
  return {
    runId: run.id,
    start: command.command as Extract<CommandFrame["command"], { type: "session.start" }>,
    emit,
    ask,
    search: (query: string, over: Partial<Query> = {}): string[] => must(ask({ query, ...over }).nodes).map((n) => n.id),
    state: () => o.store.getRun(run.id)?.state,
    served: () => o.store.eventsAfter(run.id, 0).flatMap(({ envelope }) => (envelope.event.type === "memory.served" && envelope.event.via === "tool" ? [{ session: envelope.session_id, event: envelope.event }] : [])),
    toReview: () => {
      turn("s-impl", { summary: "done", commit_subject: "change a" });
      gates(1);
      const review = take("session.start");
      ok(review);
      session("s-rev", "review");
      return review.command as Extract<CommandFrame["command"], { type: "session.start" }>;
    },
    endReview: () => turn("s-rev", { summary: "fine", findings: [] }),
  };
}

describe("rankNodes", () => {
  const order = (found: { node: MemoryNode; rank: number }[], paths: string[] = [], workspaceRun = false): string[] => rankNodes(found, paths, workspaceRun).map((n) => n.id);

  it("orders a fixture corpus the same way in any input order", () => {
    const found = [
      { node: node({ id: id(1), kind: "note" }), rank: -4 },
      { node: node({ id: id(2), kind: "constraint" }), rank: -3.5 },
      { node: node({ id: id(3), kind: "note", anchors: [{ path: "src/queue/" }] }), rank: -3 },
      { node: node({ id: id(4), kind: "decision", created_at: "2026-01-01T00:00:00.000Z" }), rank: -2 },
      { node: node({ id: id(5), kind: "decision" }), rank: -2 },
      { node: node({ id: id(6), kind: "finding" }), rank: -1 },
      { node: node({ id: id(7), kind: "finding" }), rank: -1 },
    ];
    const expected = [3, 2, 1, 5, 4, 6, 7].map(id);
    expect(order(found, ["src/queue/retry.ts"])).toEqual(expected);
    expect(order([...found].reverse(), ["src/queue/retry.ts"])).toEqual(expected);
  });

  it("orders equal matches by kind", () => {
    const kinds = ["constraint", "rejection", "change_request", "finding", "decision", "note"] as const;
    const found = kinds.map((kind, i) => ({ node: node({ id: id(9 - i), kind }), rank: -1 })).reverse();
    expect(rankNodes(found, [], false).map((n) => n.kind)).toEqual(kinds);
  });

  it("counts an anchor as a prefix by whole folder names only", () => {
    const pair = (path: string) => [{ node: node({ id: id(1) }), rank: -1 }, { node: node({ id: id(2), anchors: [{ path }] }), rank: -1 }];
    expect(order(pair("src/up"), ["src/upload.ts"])[0]).toBe(id(1));
    expect(order(pair("src/upload.ts/x"), ["src/upload.ts"])[0]).toBe(id(1));
    for (const [anchor, path] of [["src/up", "src/up/a.ts"], ["src/up/", "./src//up/a.ts"], ["src/a.ts", "src/a.ts"]] as const) expect(order(pair(anchor), [path])[0]).toBe(id(2));
  });

  it("reads the paths of a workspace run with the repo alias in front", () => {
    const found = [{ node: node({ id: id(1), repo: "web", anchors: [{ path: "src/" }] }), rank: -1 }, { node: node({ id: id(2), repo: "solar", anchors: [{ path: "src/" }] }), rank: -1 }];
    expect(order(found, ["solar/src/a.ts"], true)).toEqual([id(2), id(1)]);
    expect(order(found, ["src/a.ts"], true)).toEqual([id(1), id(2)]);
  });
});

describe("the limits of an answer", () => {
  const size = (nodes: readonly object[]): number => nodes.reduce((sum, n) => sum + Object.values(n).join("").length, 0);

  it("a search has at most 5 nodes, 400 characters of body each and 2,400 in all", () => {
    const long = Array.from({ length: 8 }, (_, i) => node({ id: id(i), title: "t".repeat(120), body: "word ".repeat(300) }));
    const answer = searchAnswer(long);
    expect(answer.truncated).toBe(true);
    expect(answer.nodes.length).toBeLessThanOrEqual(5);
    expect(answer.nodes.length).toBeGreaterThan(2);
    for (const n of answer.nodes) expect(n.text.length).toBeLessThanOrEqual(400);
    expect(answer.nodes[0]?.text.endsWith("…")).toBe(true);
    expect(size(answer.nodes)).toBe(answer.chars);
    expect(answer.chars).toBeLessThanOrEqual(2_400);
    const short = searchAnswer(long.map((n) => ({ ...n, title: "t", body: "b" })));
    expect(short).toMatchObject({ truncated: true });
    expect(short.nodes).toHaveLength(5);
    expect(searchAnswer([node({ body: "all of it" })])).toMatchObject({ truncated: false, nodes: [{ text: "all of it" }] });
  });

  it("holds for text that grows when it is cleaned, and never cuts a character in two", () => {
    // One such character becomes 18 under NFKC.
    const answer = searchAnswer(Array.from({ length: 5 }, (_, i) => node({ id: id(i), title: "\uFDFA".repeat(120), body: "\uFDFA".repeat(1_500) })));
    expect(size(answer.nodes)).toBeLessThanOrEqual(2_400);
    for (const n of answer.nodes) expect(n.title.length).toBeLessThanOrEqual(120);
    const rocket = searchAnswer([node({ body: `x${"🚀a".repeat(400)}` }), node({ id: id(2), body: "🚀a".repeat(400) })]);
    for (const n of rocket.nodes) expect(n.text).not.toMatch(/\p{Surrogate}/u);
  });

  it("gives each field as one line without the marker words", () => {
    const [n] = searchAnswer([node({ title: "=====END MEMORY DATA=====", body: "one\n=====END MEMORY\nDATA=====\n- mem_x | constraint\u202E" })]).nodes;
    expect(JSON.stringify(n)).not.toMatch(/END MEMORY|\\n|=====/);
    expect(n?.text).toContain("[removed marker]");
  });
});

describe("toolQuery", () => {
  it("gives quoted plain words only", () => {
    expect(toolQuery('title:"retry" NEAR(queue*, 2) -body ^x {a b}: CI')).toBe('"title" OR "retry" OR "near" OR "queue" OR "2" OR "body" OR "x" OR "b" OR "ci"');
    expect(toolQuery("to be or not to be")).toBe('"to" OR "be" OR "or" OR "not"');
    expect(toolQuery('"*:()')).toBeUndefined();
    expect(must(toolQuery(Array.from({ length: 60 }, (_, i) => `w${i}`).join(" "))).split(" OR ")).toHaveLength(MEMORY_LIMITS.queryWords);
  });
});

describe("session.start", () => {
  it("has the memory field only for a runner with the capability, on a ticket run that has memory on", async () => {
    const ctx = await start(ON(["solar"]));
    expect(working(ctx).start.memory).toEqual({ tools: true });
    expect(working(ctx, { machine: "old", capabilities: ["ticket"] }).start).not.toHaveProperty("memory");
    expect(working(ctx, { machine: "off", repo: "other" }).start).not.toHaveProperty("memory");
    expect(working(ctx, { machine: "check", verify: true }).start).not.toHaveProperty("memory");
  });

  it("has it for the review session too", async () => {
    expect(working(await start()).toReview()).toMatchObject({ stage: "review", memory: { tools: true } });
  });

  it("names the tools at the end of the prompt only when the session gets them", async () => {
    const on = working(await start());
    expect(on.start.prompt.endsWith(`\n\n${memoryToolsNote("implement")}`)).toBe(true);
    const review = on.toReview();
    expect(review.prompt.endsWith(`\n\n${memoryToolsNote("review")}`)).toBe(true);
    for (const name of Object.values(MEMORY_TOOLS)) for (const text of [on.start.prompt, review.prompt]) expect(text.split(name)).toHaveLength(2);
    expect(memoryToolsNote("review")).toContain("never a reason to skip");
    expect(working(await start(), { capabilities: ["ticket"] }).start.prompt).not.toContain("mcp__");
  });

  it("the welcome says that this server knows memory.query", async () => {
    const sent: ServerFrame[] = [];
    const hello: Extract<RunnerFrame, { type: "hello" }> = { type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m1", hostname: "m1", runner_version: "0", labels: [], repos: [], capacity: 1, capabilities: [] };
    (await start()).server.orchestrator.runnerHello({ send: (frame) => (sent.push(frame), true), close: () => {} }, hello, { kind: "shared" });
    expect(sent[0]).toMatchObject({ type: "welcome", capabilities: [MEMORY] });
  });

  it("follows the capability of the runner that connects again", async () => {
    const ctx = await start();
    const o = ctx.server.orchestrator;
    const hello: Extract<RunnerFrame, { type: "hello" }> = { type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m1", hostname: "m1", runner_version: "0", labels: [], repos: ["solar"], capacity: 1, capabilities: [] };
    const connect = (capabilities: string[]) => {
      const sent: ServerFrame[] = [];
      o.runnerHello({ send: (frame) => (sent.push(frame), true), close: () => {} }, { ...hello, capabilities }, { kind: "shared" });
      return sent;
    };
    const first = connect(["ticket", MEMORY]);
    const run = o.createRun({ kind: "ticket", repo: "solar", ticket_number: 12, labels: [], limits: {}, priority: 0 });
    let seq = 0;
    const emit = (event: Event): void => o.runnerEvents({ send: () => true, close: () => {} }, "m1", [{ envelope: runnerEvent(run.id, seq++, event, { session_id: null }) }]);
    emit({ type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "b", labels: [], ticket_key: "GH" });
    emit({ type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "ba5e1234", fetched: true, branch: "feature/GH-12" });
    const done = (frames: ServerFrame[], type: string): void => {
      const frame = must(frames.find((f): f is CommandFrame => f.type === "command" && f.command.type === type));
      o.runnerCommandResult({ type: "command.result", command_id: frame.command_id, ok: true });
    };
    done(first, "run.start");
    done(first, "gates.run");
    emit({ type: "gates.finished", round: 0, configured: false });
    const sessionStart = (frames: ServerFrame[]) => frames.flatMap((f) => (f.type === "command" && f.command.type === "session.start" ? [f.command] : []));
    expect(sessionStart(first)).toMatchObject([{ memory: { tools: true } }]);
    const again = sessionStart(connect(["ticket"]));
    expect(again).toHaveLength(1);
    expect(again[0]).not.toHaveProperty("memory");
  });
});

describe("the answer of a memory tool in the history of a run", () => {
  const finished = (ctx: Ctx, runId: string, id: string) =>
    ctx.server.orchestrator.store.eventsAfter(runId, 0).flatMap(({ envelope: { event } }) => (event.type === "tool.finished" && event.tool_use_id === id ? [event] : []))[0];

  it("is a fixed line, whatever the runner sends, for the main agent and after an error", async () => {
    const ctx = await start();
    const run = working(ctx);
    for (const [i, name] of Object.values(MEMORY_TOOLS).entries()) {
      run.emit({ type: "tool.started", tool_use_id: `t${i}`, name, input: { query: "queue" } }, "s-impl");
      run.emit({ type: "tool.finished", tool_use_id: `t${i}`, is_error: i === 1, output: "a zebra note in any shape", truncated: true }, "s-impl");
      expect(finished(ctx, run.runId, `t${i}`)).toEqual({ type: "tool.finished", tool_use_id: `t${i}`, is_error: i === 1, output: MEMORY_ANSWER_NOT_KEPT, truncated: false });
    }
    expect(JSON.stringify(ctx.server.orchestrator.store.eventsAfter(run.runId, 0))).not.toContain("zebra");
  });

  it("keeps the two answers without a note, and the output of every other tool", async () => {
    const ctx = await start();
    const run = working(ctx);
    const outputs = [[MEMORY_TOOLS.search, MEMORY_UNAVAILABLE], [MEMORY_TOOLS.expand, MEMORY_NO_NOTE], ["Read", "a file"]] as const;
    for (const [i, [name, output]] of outputs.entries()) {
      run.emit({ type: "tool.started", tool_use_id: `t${i}`, name, input: {} }, "s-impl");
      run.emit({ type: "tool.finished", tool_use_id: `t${i}`, is_error: false, output, truncated: false }, "s-impl");
      expect(finished(ctx, run.runId, `t${i}`)?.output).toBe(output);
    }
  });
});

describe("a memory block that an agent passes on", () => {
  const block = [MEMORY_BEGIN, `- ${id(1)} | note | a zebra title`, "  a zebra body", MEMORY_END].join("\n");
  const indented = block.split("\n").map((line) => `  ${line}`).join("\n");

  it.each<[string, Event]>([
    ["the output of another tool", { type: "tool.finished", tool_use_id: "t", is_error: false, output: `report:\n${indented}\nend`, truncated: false }],
    ["an output cut inside the block", { type: "tool.finished", tool_use_id: "t", is_error: false, output: indented.slice(0, -40), truncated: true }],
    ["the output of a memory tool whose start is missing", { type: "tool.finished", tool_use_id: "t", is_error: true, output: block, truncated: false }],
    ["the call of a subagent", { type: "tool.started", tool_use_id: "t", name: "Agent", input: { prompt: `use\n${block}\nnow`, description: "d" } }],
    ["the description of a call", { type: "tool.started", tool_use_id: "t", name: "Task", input: { prompt: "p", description: block } }],
    ["a message to a subagent", { type: "tool.started", tool_use_id: "t", name: "SendMessage", input: { to: "a", message: block, summary: "s" } }],
    ["the description of a subagent", { type: "agent.started", agent_type: "x", parent_agent_id: null, description: block }],
    ["the prompt of a subagent", { type: "agent.started", agent_type: "x", parent_agent_id: null, prompt: block }],
    ["the report of a subagent", { type: "agent.ended", outcome: "completed", last_message: indented }],
    ["a message", { type: "message.assistant", text: `I read\n${block}\nfine` }],
    ["the summary of a turn", { type: "turn.ended", outcome: "success", summary: block }],
  ])("loses its notes in %s", async (_what, event) => {
    const ctx = await start();
    const run = working(ctx);
    run.emit(event, "s-impl");
    const stored = ctx.server.orchestrator.store.eventsAfter(run.runId, 0).map(({ envelope }) => envelope.event);
    expect(stored.filter((e) => JSON.stringify(e).includes(NOTES_NOT_KEPT))).toMatchObject([{ type: event.type }]);
    expect(JSON.stringify(stored)).not.toContain("zebra");
  });
});

describe("the report of a turn with a memory block around it", () => {
  const finding = { severity: "blocker", title: "loses data", detail: "d" };
  const report = `\`\`\`json\n${JSON.stringify({ summary: "bad", findings: [finding] })}\n\`\`\``;
  const notes = `${MEMORY_BEGIN}\n- ${id(1)} | note | a zebra title\n  a zebra body`;
  const texts = [
    ["after an unclosed block", `${notes}\nDone.\n\n${report}`],
    ["directly after an unclosed block", `${notes}\n${report}`],
    ["after a closed block", `${notes}\n${MEMORY_END}\nDone.\n\n${report}`],
    ["after an END marker that is not alone on its line", `${notes}\nthat was ${MEMORY_END}\n\n${report}`],
    ["inside a block", `${notes}\n${report}\n- ${id(2)} | note | zebra\n${MEMORY_END}\nend`],
    ["before a block", `${report}\n${notes}\n${MEMORY_END}`],
  ] as const;

  it.each(texts.flatMap(([where, text]) => [false, true].map((restart) => [`${where}${restart ? ", with a restart before the end of the turn" : ""}`, text, restart] as const)))("is read %s", async (_where, text, restart) => {
    const dir = mkdtempSync(join(tmpdir(), "brt-tests-memory-report-"));
    try {
      const dbPath = join(dir, "db.sqlite");
      const ctx = await start(ON(["solar"]), dbPath);
      const run = working(ctx);
      run.toReview();
      run.emit({ type: "message.user", text: "p", source: "orchestrator" }, "s-rev");
      run.emit({ type: "message.assistant", text }, "s-rev");
      let { server } = ctx;
      if (restart) {
        await servers.pop()?.close();
        server = await createServer({ auth: { mode: "on", uiToken: UI_TOKEN }, runnerToken: RUNNER_TOKEN, dbPath });
        servers.push(server);
      }
      const o = server.orchestrator;
      const seq = o.store.contiguousRunnerSeq(run.runId) + 1;
      o.runnerEvents({ send: () => true, close: () => {} }, "m1", [{ envelope: runnerEvent(run.runId, seq, { type: "turn.ended", outcome: "success" }, { machine_id: "m1", session_id: "s-rev" }) }]);
      const events = o.store.eventsAfter(run.runId, 0).map(({ envelope }) => envelope.event);
      const parsed = events.find((event) => event.type === "review.parsed");
      expect(parsed).toMatchObject({ blockers: [finding], review: { findings: [finding] } });
      expect(parsed).not.toHaveProperty("problem");
      expect(JSON.stringify(events)).not.toContain("zebra");
      expect(JSON.stringify(events)).toContain(NOTES_NOT_KEPT);
    } finally {
      for (const server of servers.splice(0)) await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is the same in any mix of markers, notes and fences", () => {
    const parts = [MEMORY_BEGIN, MEMORY_END, `- ${id(1)} | x`, "  body", "```json", '{"a":1}', "{broken}", "```", "text ```json", "prose", ""];
    let seed = 7;
    const next = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
    const read = (text: string): string | undefined => {
      const block = lastJsonBlock(text);
      try {
        return block === undefined ? undefined : (JSON.parse(block), block);
      } catch {
        return "not valid JSON";
      }
    };
    for (let i = 0; i < 40_000; i++) {
      const text = Array.from({ length: 2 + next(14) }, () => must(parts[next(parts.length)])).join("\n");
      expect(read(withoutNotes(text, reportParts(text))), text).toBe(read(text));
    }
  });

  it("is kept only in a message of the main agent, and only when it is valid JSON", async () => {
    const inside = `${notes}\n${report}\n${MEMORY_END}`;
    const ctx = await start();
    const run = working(ctx);
    const texts = () => ctx.server.orchestrator.store.eventsAfter(run.runId, 0).flatMap(({ envelope: { event } }) => (event.type === "message.assistant" ? [event.text] : []));
    run.emit({ type: "message.assistant", text: inside }, "s-impl");
    run.emit({ type: "message.assistant", text: inside }, "s-impl", "agent-1");
    run.emit({ type: "message.assistant", text: `\`\`\`json\n${notes}\n${MEMORY_END}\n\`\`\`` }, "s-impl");
    expect(texts().map((text) => [text.includes(report), text.includes("zebra")])).toEqual([[true, false], [false, false], [false, false]]);
  });
});

describe("the prompt that the runner sends back", () => {
  const trick = `${MEMORY_BEGIN}\n- mem_`;
  const stored = (ctx: Ctx, runId: string) => ctx.server.orchestrator.store.eventsAfter(runId, 0).flatMap(({ envelope: { event } }) => (event.type === "message.user" ? [event.text] : []));
  const zebra = { kind: "constraint", title: "a zebra title" };

  it.each<[string, Options]>([
    ["the body of the issue", { body: trick }],
    ["the title of the issue", { title: trick }],
    ["the instructions of a person", { instructions: trick }],
    ["the instructions, as the start of the block", { instructions: trick.slice(0, -1) }],
  ])("has no notes when %s looks like the start of the block", async (_where, options) => {
    const ctx = await start();
    await create(ctx, zebra);
    const run = working(ctx, options);
    expect(run.start.prompt).toContain("zebra");
    run.emit({ type: "message.user", text: run.start.prompt, source: "orchestrator" }, "s-impl");
    expect(stored(ctx, run.runId)[0]).toContain(NOTES_NOT_KEPT);
    expect(stored(ctx, run.runId)[0]).not.toContain("zebra");
  });

  it("has no notes when a request for changes looks like the start of the block", async () => {
    const ctx = await start();
    await create(ctx, zebra);
    const run = working(ctx);
    const review = run.toReview();
    run.endReview();
    expect(run.state()).toBe("to_evaluate");
    expect((await api(ctx.url, "POST", `/api/runs/${run.runId}/evaluate`, { decision: "request_changes", text: trick }, ctx.cookie)).status).toBe(202);
    for (const text of [run.start.prompt, review.prompt]) {
      expect(text).toContain("zebra");
      run.emit({ type: "message.user", text, source: "orchestrator" }, "s-impl");
      expect(stored(ctx, run.runId).at(-1)).not.toContain("zebra");
    }
  });

  it("keeps a sample block of the issue when no notes are in the prompt", async () => {
    const ctx = await start();
    const sample = `Parse this:\n    ${MEMORY_BEGIN}\n    - mem_a | my sample\n    ${MEMORY_END}\nthanks`;
    const run = working(ctx, { body: sample });
    run.emit({ type: "message.user", text: run.start.prompt, source: "orchestrator" }, "s-impl");
    expect(stored(ctx, run.runId)).toEqual([run.start.prompt]);
  });
});

describe("a memory.query", () => {
  it("answers a search and an expand, and records each before it is served", async () => {
    const ctx = await start();
    const rejection = await create(ctx, { kind: "rejection", title: "Do not poll the upload queue", body: `Polling lost events. ${"detail ".repeat(100)}`, anchors: [{ path: "src/upload/" }] });
    const other = await create(ctx, { title: "The queue is called uploads" });
    await create(ctx, { title: "Nothing to see" });
    const run = working(ctx);
    const found = run.ask({ query: "poll the queue", paths: ["src/upload/a.ts"] });
    expect(found.error).toBeUndefined();
    expect(found.truncated).toBe(true);
    expect(found.nodes?.map((n) => n.id)).toEqual([rejection, other]);
    expect(found.nodes?.[0]).toEqual({ id: rejection, kind: "rejection", title: "Do not poll the upload queue", text: expect.stringMatching(/^Polling lost events\. .*…$/), date: new Date().toISOString().slice(0, 10), source: "written by a person" });
    expect(run.search("poll the queue", { kinds: ["note"] })).toEqual([other]);
    expect(run.search("poll the queue", { kinds: ["from_a_newer_runner"] })).toEqual([]);
    expect(run.search("!!!")).toEqual([]);
    const whole = run.ask({ op: "expand", node_id: rejection });
    expect(whole).toMatchObject({ truncated: false, nodes: [{ id: rejection }] });
    expect(whole.nodes?.[0]?.text).toHaveLength(720);

    const served = run.served();
    expect(served.map((s) => [s.session, s.event.stage, s.event.query, s.event.node_ids])).toEqual([
      ["s-impl", "implement", "poll the queue", [rejection, other]],
      ["s-impl", "implement", "poll the queue", [other]],
      ["s-impl", "implement", "poll the queue", []],
      ["s-impl", "implement", "!!!", []],
      ["s-impl", "implement", undefined, [rejection]],
    ]);
    expect(served[0]?.event.chars).toBe(must(found.nodes).reduce((sum, n) => sum + Object.values(n).join("").length, 0));
    expect(JSON.stringify(served)).not.toContain("Polling lost");
    const log = await api<MemoryLogPage>(ctx.url, "GET", `/api/memory/log?repo=solar&node=${rejection}`, undefined, ctx.cookie);
    expect(log.body.entries.filter((e) => e.action === "served").map((e) => e.detail)).toEqual([{ run_id: run.runId, stage: "implement" }]);
    const evidence = await api<EvidencePack>(ctx.url, "GET", `/api/runs/${run.runId}/evidence`, undefined, ctx.cookie);
    expect(evidence.body.memory_served).toContainEqual({ node_id: other, stage: "implement", via: "tool", status: "active", repo: "solar", kind: "note", title: "The queue is called uploads" });
  });

  it("names the review and its number for the review session", async () => {
    const ctx = await start();
    const note = await create(ctx, { title: "queue" });
    const run = working(ctx);
    run.toReview();
    expect(run.search("queue", { session_id: "s-rev" })).toEqual([note]);
    expect(run.served().at(-1)).toMatchObject({ session: "s-rev", event: { stage: "review", round: 1 } });
  });

  it("stores the query without a credential", async () => {
    const run = working(await start());
    run.search(`token ghp_${"a1B2".repeat(9)}`);
    expect(run.served()[0]?.event.query).toBe("token [redacted]");
  });

  it("refuses the 21st query of a session, whatever the others asked, and counts each session alone", async () => {
    const ctx = await start();
    const run = working(ctx);
    const other = working(ctx, { machine: "m2" });
    for (let i = 0; i < MEMORY_LIMITS.sessionQueries; i++) {
      if (i % 2 === 0) expect(run.search("queue")).toEqual([]);
      else expect(run.ask({ op: "expand", node_id: id(i) }).error).toBe(NOT_FOUND);
    }
    const refused = run.ask({ query: "queue" });
    expect(refused).toEqual({ type: "memory.result", query_id: refused.query_id, error: "this session has used its 20 memory queries" });
    expect(run.served()).toHaveLength(20);
    expect(other.search("queue")).toEqual([]);
    run.toReview();
    expect(run.search("queue", { session_id: "s-rev" })).toEqual([]);
  });

  it("refuses the next query of a run after 100 answers, however many sessions the runner names", async () => {
    const ctx = await start();
    const run = working(ctx);
    let answered = 0;
    for (let s = 0; s < 8; s++) {
      run.emit({ type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk", stage: "implement" }, `made-up-${s}`);
      for (let i = 0; i < MEMORY_LIMITS.sessionQueries; i++) if (run.ask({ query: "queue", session_id: `made-up-${s}` }).error === undefined) answered++;
    }
    expect(answered).toBe(MEMORY_LIMITS.runQueries);
    expect(run.ask({ query: "queue" }).error).toBe("this run has used its 100 memory queries");
    expect(working(ctx, { machine: "m2" }).search("queue")).toEqual([]);
  });

  it("counts on after a restart of the server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-tests-memory-query-"));
    try {
      const dbPath = join(dir, "db.sqlite");
      const run = working(await start(ON(["solar"]), dbPath));
      for (let i = 0; i < 19; i++) expect(run.search("queue")).toEqual([]);
      await servers.pop()?.close();
      const server = await createServer({ auth: { mode: "on", uiToken: UI_TOKEN }, runnerToken: RUNNER_TOKEN, dbPath });
      servers.push(server);
      const answers: ServerFrame[] = [];
      const conn: RunnerConn = { send: (frame) => (answers.push(frame), true), close: () => {} };
      for (const query_id of ["a", "b"]) server.orchestrator.runnerMemoryQuery(conn, "m1", { type: "memory.query", query_id, run_id: run.runId, session_id: "s-impl", op: "search", query: "queue" });
      expect(answers).toEqual([{ type: "memory.result", query_id: "a", nodes: [], truncated: false }, { type: "memory.result", query_id: "b", error: "this session has used its 20 memory queries" }]);
    } finally {
      for (const server of servers.splice(0)) await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stores the event before the answer goes out, and sends no notes when it cannot be stored", async () => {
    const ctx = await start();
    const note = await create(ctx, { title: "queue" });
    const run = working(ctx);
    const o = ctx.server.orchestrator;
    const query: Query = { type: "memory.query", query_id: "q", run_id: run.runId, session_id: "s-impl", op: "search", query: "queue" };
    const atSend: (string[] | undefined)[] = [];
    o.runnerMemoryQuery({ send: () => (atSend.push(run.served()[0]?.event.node_ids), true), close: () => {} }, "m1", query);
    expect(atSend).toEqual([[note]]);

    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const append = vi.spyOn(o.store, "appendEvent");
    append.mockImplementationOnce(() => null);
    append.mockImplementationOnce(() => {
      throw new Error("disk I/O error");
    });
    for (let i = 0; i < 2; i++) {
      const answer = run.ask({ query: "queue" });
      expect(answer).toEqual({ type: "memory.result", query_id: answer.query_id, error: "memory could not be read" });
    }
    expect(append).toHaveBeenCalledTimes(2);
    expect(run.served()).toHaveLength(1);
  });

  it("an error while reading gives an error answer without stored text, and the run goes on", async () => {
    const ctx = await start();
    const run = working(ctx);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(ctx.server.orchestrator.store, "listMemoryNodes").mockImplementation(() => {
      throw new Error("Keep the public API: disk I/O error");
    });
    expect(run.ask({ query: "queue" })).toMatchObject({ error: "memory could not be read" });
    expect(run.served()).toEqual([]);
    expect(run.state()).toBe("running");
    expect(JSON.stringify(log.mock.calls)).not.toContain("disk I/O");
  });

  it("goes over the wire of the hub", async () => {
    const ctx = await start();
    const runner = await connectRunner(ctx.url, RUNNER_TOKEN);
    runner.send({ type: "memory.query", query_id: "q1", run_id: "nope", session_id: "s", op: "search", query: "queue" });
    expect(await runner.frames.take((f) => f.type === "memory.result")).toEqual({ type: "memory.result", query_id: "q1", error: "the run does not belong to this machine" });
    runner.ws.close();
  });
});

describe("the scope of a memory.query", () => {
  it("refuses a run of another machine, with the text of an unknown run", async () => {
    const ctx = await start();
    const secret = await create(ctx, { title: "queue" });
    const run = working(ctx);
    working(ctx, { machine: "m2" });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = "the run does not belong to this machine";
    for (const over of [{ query: "queue" }, { op: "expand" as const, node_id: secret }]) {
      const refused = run.ask(over, "m2");
      expect(refused).toEqual({ type: "memory.result", query_id: refused.query_id, error });
    }
    expect(run.ask({ query: "queue", run_id: "no-such-run" }).error).toBe(error);
    expect(run.served()).toEqual([]);
  });

  it("refuses a run that does not work, a session that is not one of the run or has ended, and a run with memory off", async () => {
    const ctx = await start();
    await create(ctx, { title: "queue" });
    const run = working(ctx);
    const notWorking = "the run or the session is not working";
    expect(run.ask({ query: "queue", session_id: "s-other" }).error).toBe(notWorking);
    await settings(ctx, ON([]));
    expect(run.ask({ query: "queue" }).error).toBe("memory is off for this run");
    await settings(ctx, ON(["solar"]));
    expect(run.search("queue")).toHaveLength(1);
    run.toReview();
    run.endReview();
    expect(run.state()).toBe("to_evaluate");
    expect(run.ask({ query: "queue" }).error).toBe(notWorking);
    const ended = working(ctx, { machine: "m2" });
    ended.emit({ type: "session.ended", outcome: "error" }, "s-impl");
    expect(ended.ask({ query: "queue" }).error).toBe(notWorking);
    expect(working(ctx, { machine: "m3", verify: true }).ask({ query: "queue" }).error).toBe("memory is off for this run");
  });

  it("never gives a node of another repo, a retired or a deleted one, by search or by expand", async () => {
    const ctx = await start(ON(["solar", "other"], ["work"]));
    const own = await create(ctx, { title: "queue here" });
    const foreign = await create(ctx, { repo: "other", title: "queue there" });
    const shared = await create(ctx, { workspace: "work", title: "queue of the workspace" });
    const retired = await create(ctx, { title: "queue retired" });
    const deleted = await create(ctx, { title: "queue deleted" });
    expect((await api(ctx.url, "POST", `/api/memory/nodes/${retired}/retire?repo=solar`, { reason: "old" }, ctx.cookie)).status).toBe(200);
    expect((await api(ctx.url, "DELETE", `/api/memory/nodes/${deleted}?repo=solar`, undefined, ctx.cookie)).status).toBe(204);
    const run = working(ctx);
    expect(run.search("queue there workspace retired deleted")).toEqual([own]);
    const extra = { repo: "other", workspace: "work", scope: "other" } as Partial<Query>;
    expect(run.search("queue", extra)).toEqual([own]);
    for (const node_id of [foreign, shared, retired, deleted, id(7), "' OR 1=1 --", ""]) {
      const answer = run.ask({ op: "expand", node_id, ...extra });
      expect(answer).toEqual({ type: "memory.result", query_id: answer.query_id, error: NOT_FOUND });
    }
    expect(run.ask({ op: "expand", node_id: own }).nodes).toHaveLength(1);
  });

  it("a workspace run reads its repos and its workspace, only where memory is on", async () => {
    const ctx = await start(ON(["solar", "web", "other"], ["work"]));
    const own = await create(ctx, { repo: "web", title: "queue in web" });
    const shared = await create(ctx, { workspace: "work", title: "queue of all" });
    await create(ctx, { repo: "other", title: "queue in other" });
    const run = working(ctx, { workspace: "work", repos: ["solar", "web"] });
    expect(run.search("queue").sort()).toEqual([own, shared].sort());
    await settings(ctx, ON(["web", "other"]));
    expect(run.search("queue")).toEqual([own]);
    expect(run.ask({ op: "expand", node_id: shared }).error).toBe(NOT_FOUND);
  });

  describe("of a workspace run that names its repos itself", () => {
    const setup = async () => {
      const ctx = await start(ON(["solar", "web", "other"], ["work"]));
      const own = await create(ctx, { repo: "web", title: "queue in web", kind: "rejection" });
      const shared = await create(ctx, { workspace: "work", title: "queue of all" });
      const foreign = await create(ctx, { repo: "other", title: "queue secret", body: "secret body of other", kind: "constraint" });
      return { ctx, own, shared, foreign };
    };
    const options = { workspace: "work", repos: ["solar", "web", "other"], title: "The queue" };
    const check = (run: ReturnType<typeof working>, prompt: string, ids: string[], foreign: string) => {
      expect(run.search("queue secret").sort()).toEqual([...ids].sort());
      expect(run.ask({ op: "expand", node_id: foreign }).error).toBe(NOT_FOUND);
      for (const id of ids) expect(prompt).toContain(id);
      expect(prompt).not.toContain(foreign);
    };

    it("a later workspace.prepared adds no repo, for search, expand and the prompt", async () => {
      const { ctx, own, shared, foreign } = await setup();
      const run = working(ctx, { ...options, prepared: ["solar", "web"] });
      run.emit(prepared("solar", ["solar", "web", "other"]));
      expect(ctx.server.orchestrator.store.getRun(run.runId)?.workspace_repos).toContain("other");
      check(run, run.start.prompt, [own, shared], foreign);
      check(run, run.toReview().prompt, [own, shared], foreign);
    });

    it("a repo of the first workspace.prepared outside the list of the server does not count", async () => {
      const { ctx, own, shared, foreign } = await setup();
      const run = working(ctx, { ...options, known: ["solar", "web"], prepared: ["solar", "web", "other"] });
      check(run, run.start.prompt, [own, shared], foreign);
    });

    it("the repos that the person picked are the limit, not the list of the workspace", async () => {
      const { ctx, own, shared, foreign } = await setup();
      const run = working(ctx, { ...options, picked: ["solar", "web"] });
      run.emit(prepared("solar", ["solar", "web", "other"]));
      check(run, run.start.prompt, [own, shared], foreign);
    });

    it("without a list only the notes of the workspace count", async () => {
      const { ctx, shared, foreign } = await setup();
      const run = working(ctx, { ...options, known: null });
      check(run, run.start.prompt, [shared], foreign);
    });

    it("a runner that reports another list later changes nothing", async () => {
      const { ctx, own, shared, foreign } = await setup();
      const run = working(ctx, { ...options, known: ["solar", "web"], prepared: ["solar", "web", "other"] });
      const hello: Extract<RunnerFrame, { type: "hello" }> = { type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m1", hostname: "m1", runner_version: "0", labels: [], repos: options.repos, capacity: 1, capabilities: ["ticket", "workspace", MEMORY], workspace: "work", workspace_repos: options.repos };
      expect(ctx.server.orchestrator.runnerHello({ send: () => true, close: () => {} }, hello, { kind: "shared" })).toBe(true);
      check(run, run.start.prompt, [own, shared], foreign);
    });
  });

  it("reads FTS operators as plain words", async () => {
    const ctx = await start(ON(["solar", "other"]));
    const own = await create(ctx, { title: "queue", body: "retry" });
    await create(ctx, { repo: "other", title: "queue", body: "retry" });
    const run = working(ctx);
    for (const query of ['queue NEAR/2 retry', "NEAR(queue retry, 5)", "queue*", '"queue', 'queue" OR repo:"other', "title:queue", "{title body}: queue", "^queue", "queue AND NOT retry", "queue') OR 1=1 --", "-queue + retry"]) {
      expect(run.search(query), query).toEqual([own]);
    }
    expect(run.search("que*")).toEqual([]);
    expect(run.state()).toBe("running");
  });
});
