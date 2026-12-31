import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PROTOCOL_VERSION,
  type EvaluateAnswer,
  type EvaluationMemory,
  type Event,
  type MemoryLogPage,
  type MemoryNode,
  type MemoryNodeAnswer,
  type MemoryNodeList,
  type RunnerFrame,
  type ServerFrame,
  type Settings,
} from "@brt/protocol";
import type { IncomingMessage } from "node:http";
import { Auth } from "../access/auth.ts";
import { Memory, evaluationSource, significantWords, type EvaluationSource } from "./memory.ts";
import { personFromRequest, type PersonActor } from "../access/memory-actor.ts";
import type { RunnerConn } from "../orchestrator/orchestrator.ts";
import { Store } from "../store/store.ts";
import { createServer, type RunningServer } from "../http/server.ts";
import { api, login, runnerEvent } from "../testing/test-support.ts";

const UI_TOKEN = "ui-token-for-evaluate-memory-tests";
const RUNNER_TOKEN = "runner-token-for-evaluate-memory-tests";
const GITHUB_TOKEN = `ghp_${"A1b2C3d4E5".repeat(3)}abcdef`;
const REPORT = "Done.\n\n```json\n" + JSON.stringify({ summary: "REPORT TEXT of the agent", commit_subject: "add the flag" }) + "\n```";
const FILES = ["src/cli.ts", "src/flags/parse.ts", "docs/usage.md"];

type Command = Extract<ServerFrame, { type: "command" }>;
type Ctx = { url: string; cookie: string | undefined; server: RunningServer };

const servers: RunningServer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) await server.close();
});

async function start(memory: Settings["memory"] = { repos: { solar: { enabled: true } }, workspaces: {} }, authOn = true): Promise<Ctx> {
  const server = await createServer({ auth: authOn ? { mode: "on", uiToken: UI_TOKEN } : { mode: "off" }, runnerToken: RUNNER_TOKEN, dbPath: ":memory:" });
  servers.push(server);
  const cookie = authOn ? await login(server.url, UI_TOKEN) : undefined;
  expect((await api(server.url, "PUT", "/api/settings", { repo_limits: {}, templates: [], memory }, cookie)).status).toBe(200);
  return { url: server.url, cookie, server };
}

// Drives a ticket run of solar to to_evaluate through the orchestrator, as a runner would.
function toEvaluate(ctx: Ctx): string {
  const o = ctx.server.orchestrator;
  const sent: ServerFrame[] = [];
  const used = new Set<number>();
  const conn: RunnerConn = { send: (frame) => (sent.push(frame), true), close: () => {} };
  const hello: Extract<RunnerFrame, { type: "hello" }> = {
    type: "hello",
    protocol: PROTOCOL_VERSION,
    machine_id: "m1",
    hostname: "h",
    runner_version: "0",
    labels: [],
    repos: ["solar"],
    capacity: 1,
    capabilities: ["ticket"],
  };
  expect(o.runnerHello(conn, hello, { kind: "shared" })).toBe(true);
  const run = o.createRun({ kind: "ticket", repo: "solar", ticket_number: 12, labels: [], limits: {}, priority: 0 });
  let seq = 0;
  const emit = (event: Event, session: string | null = null) =>
    o.runnerEvents(conn, "m1", [{ envelope: { v: PROTOCOL_VERSION, origin: "runner", machine_id: "m1", run_id: run.id, session_id: session, agent_id: null, seq: seq++, ts: new Date().toISOString(), event } }]);
  const take = (type: string): Command => {
    const i = sent.findIndex((f, n) => !used.has(n) && f.type === "command" && f.command.type === type);
    if (i < 0) throw new Error(`no ${type} command`);
    used.add(i);
    return sent[i] as Command;
  };
  const ok = (frame: Command) => o.runnerCommandResult({ type: "command.result", command_id: frame.command_id, ok: true });
  const gates = (round: number) => {
    ok(take("gates.run"));
    if (round > 0) {
      const files = FILES.map((path) => ({ path, status: "modified" as const, added: 1, removed: 0, binary: false }));
      emit({ type: "diff.captured", round, base_sha: "ba5e1234", files, patch: "diff --git a/src/cli.ts", truncated: false, tree: "abc1234" });
    }
    emit({ type: "gate.finished", gate_id: "test", round, required: true, status: "passed", exit_code: 0, duration_ms: 5, output_tail: "" });
    emit({ type: "gates.finished", round, configured: true });
  };
  const turn = (sid: string, text: string) => {
    emit({ type: "message.user", text: "the prompt", source: "orchestrator" }, sid);
    emit({ type: "message.assistant", text }, sid);
    emit({ type: "turn.ended", outcome: "success" }, sid);
  };
  const startCmd = take("run.start");
  emit({ type: "ticket.fetched", repo: "acme/solar", number: 12, title: "Add a flag", body: "b", labels: [], url: "https://forge.example/acme/solar/issues/12", ticket_key: "GH" });
  emit({ type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: "ba5e1234", fetched: true, branch: "feature/GH-12" });
  emit({ type: "setup.finished", cmd: "npm ci", ok: true, exit_code: 0, duration_ms: 1, output_tail: "" });
  ok(startCmd);
  gates(0);
  ok(take("session.start"));
  emit({ type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, "s-impl");
  turn("s-impl", REPORT);
  gates(1);
  ok(take("session.start"));
  emit({ type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-rev");
  turn("s-rev", "Done.\n\n```json\n" + JSON.stringify({ summary: "REVIEW TEXT", findings: [] }) + "\n```");
  ok(take("session.end"));
  emit({ type: "session.ended", outcome: "closed" }, "s-rev");
  expect(o.store.getRun(run.id)?.state).toBe("to_evaluate");
  return run.id;
}

const evaluate = (ctx: Ctx, runId: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${ctx.url}/api/runs/${runId}/evaluate`, { method: "POST", headers: { "content-type": "application/json", ...(ctx.cookie ? { cookie: ctx.cookie } : {}), ...headers }, body: JSON.stringify(body) }).then(
    async (res) => ({ status: res.status, body: (await res.json()) as EvaluateAnswer & { error?: string } }),
  );
const remember = (ctx: Ctx, runId: string, body: unknown) => api<EvaluationMemory & { error?: string }>(ctx.url, "POST", `/api/runs/${runId}/remember`, body, ctx.cookie);
const nodes = (ctx: Ctx): MemoryNode[] => ctx.server.orchestrator.store.listMemoryNodes({ repo: "solar" }, { status: "all", kinds: [], limit: 100, offset: 0 }).nodes;
const evaluations = (ctx: Ctx, runId: string) => ctx.server.orchestrator.store.eventsAfter(runId, 0).filter((e) => e.envelope.event.type === "evaluation.recorded");

describe("remember on request changes and discard", () => {
  it("request changes with remember makes exactly one node of the person's text, with the run as its source", async () => {
    const ctx = await start();
    const runId = toEvaluate(ctx);
    const answer = await evaluate(ctx, runId, { decision: "request_changes", text: "Keep the old flag name.\nIt is used by scripts.", remember: {} });
    expect(answer.status).toBe(202);
    expect(answer.body.state).toBe("running");
    const [recorded] = evaluations(ctx, runId);
    expect(answer.body.memory).toEqual({ evaluation: recorded?.cursor, results: [{ repo: "solar", node_id: expect.stringMatching(/^mem_/) }] });
    const all = nodes(ctx);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      id: answer.body.memory?.results[0]?.node_id,
      repo: "solar",
      kind: "change_request",
      status: "active",
      title: "Keep the old flag name.",
      body: "Keep the old flag name.\nIt is used by scripts.",
      text_origin: "person",
      anchors: FILES.map((path) => ({ path })).sort((a, b) => a.path.localeCompare(b.path)),
      source: { run_id: runId, decision: "request_changes", evaluation: recorded?.cursor, ticket: "solar#12", base_sha: "ba5e1234", tree: "abc1234" },
    });
    // The person's text only: nothing of the report, the review or the diff.
    expect(JSON.stringify(all[0])).not.toMatch(/REPORT TEXT|REVIEW TEXT|diff --git/);
    const log = await api<MemoryLogPage>(ctx.url, "GET", `/api/memory/log?repo=solar&node=${all[0]?.id}`, undefined, ctx.cookie);
    expect(log.body.entries.map((e) => [e.action, e.detail])).toEqual([["created", { kind: "change_request", way: "remember" }]]);
  });

  it("without remember makes no node and answers the run as before", async () => {
    const ctx = await start();
    const runId = toEvaluate(ctx);
    const answer = await evaluate(ctx, runId, { decision: "request_changes", text: "Keep the old flag name." });
    expect(answer.status).toBe(202);
    expect(Object.keys(answer.body)).not.toContain("memory");
    expect(answer.body).toEqual(JSON.parse(JSON.stringify(ctx.server.orchestrator.store.getRun(runId))));
    expect(nodes(ctx)).toEqual([]);
  });

  it("with memory off records the decision, makes no node and says why", async () => {
    const ctx = await start({ repos: {}, workspaces: {} });
    const runId = toEvaluate(ctx);
    const answer = await evaluate(ctx, runId, { decision: "discard", text: "Wrong approach.", remember: {} });
    expect(answer.status).toBe(202);
    expect(answer.body.memory?.results).toEqual([{ repo: "solar", error: "memory is off for repo solar" }]);
    expect(evaluations(ctx, runId)).toHaveLength(1);
    expect(nodes(ctx)).toEqual([]);
  });

  it("discard makes a rejection, takes the given title and anchors, and redacts a credential with a notice", async () => {
    const ctx = await start();
    const runId = toEvaluate(ctx);
    const answer = await evaluate(ctx, runId, { decision: "discard", text: `Do not call the API with ${GITHUB_TOKEN}.`, remember: { title: "No direct API calls", anchors: [{ path: "src/" }] } });
    expect(answer.status).toBe(202);
    expect(answer.body.memory?.results[0]?.notice).toBe("A part of the text looked like a credential and was replaced by [redacted].");
    expect(nodes(ctx)).toMatchObject([{ kind: "rejection", title: "No direct API calls", body: "Do not call the API with [redacted].", anchors: [{ path: "src/" }], source: { decision: "discard" } }]);
    expect(JSON.stringify(nodes(ctx))).not.toContain(GITHUB_TOKEN);
  });

  it("ignores remember for a discard without a text and for any other decision", async () => {
    const ctx = await start();
    const runId = toEvaluate(ctx);
    const answer = await evaluate(ctx, runId, { decision: "discard", remember: {} });
    expect(answer.status).toBe(202);
    expect(Object.keys(answer.body)).not.toContain("memory");
    expect(nodes(ctx)).toEqual([]);
  });

  it("a failure in the memory code still records the evaluation, and trying again makes one node only", async () => {
    const ctx = await start();
    const runId = toEvaluate(ctx);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = ctx.server.orchestrator.store;
    const broken = vi.spyOn(store, "memoryNodeOfEvaluation").mockImplementationOnce(() => {
      throw new Error("disk I/O error near Keep the old");
    });
    const answer = await evaluate(ctx, runId, { decision: "request_changes", text: "Keep the old flag name.", remember: {} });
    expect(answer.status).toBe(202);
    expect(answer.body.state).toBe("running");
    expect(answer.body.memory?.error).toBe("the memory node could not be saved; try again");
    expect(evaluations(ctx, runId)).toHaveLength(1);
    expect(nodes(ctx)).toEqual([]);
    expect(error.mock.calls.flat().join(" ")).not.toContain("Keep the old");
    broken.mockRestore();

    const evaluation = answer.body.memory?.evaluation;
    const first = await remember(ctx, runId, { evaluation, title: "Old flag name stays" });
    expect(first.status).toBe(200);
    const again = await remember(ctx, runId, { evaluation, title: "Another title" });
    expect(again.status).toBe(200);
    expect(again.body.results[0]?.node_id).toBe(first.body.results[0]?.node_id);
    expect(nodes(ctx)).toMatchObject([{ title: "Old flag name stays" }]);
  });

  it("answers a refused memory part as an error with the decision recorded, and a retry with the fix saves it", async () => {
    const ctx = await start();
    const runId = toEvaluate(ctx);
    const answer = await evaluate(ctx, runId, { decision: "discard", text: "Wrong approach.", remember: { anchors: [{ path: "../etc/passwd" }] } });
    expect(answer.status).toBe(202);
    expect(evaluations(ctx, runId)).toHaveLength(1);
    expect(answer.body.memory?.error).toBe("an anchor path must not have a .. segment");
    const bad = await remember(ctx, runId, { evaluation: answer.body.memory?.evaluation, anchors: [{ path: `x/${GITHUB_TOKEN}` }] });
    expect(bad).toEqual({ status: 200, body: { evaluation: answer.body.memory?.evaluation, results: [{ repo: "solar", error: "an anchor looks like it holds a credential; remove it" }] } });
    expect(nodes(ctx)).toEqual([]);
    const fixed = await remember(ctx, runId, { evaluation: answer.body.memory?.evaluation, anchors: [], body: "Wrong approach: use the queue." });
    expect(fixed.status).toBe(200);
    expect(nodes(ctx)).toMatchObject([{ body: "Wrong approach: use the queue.", anchors: [] }]);
    expect((await remember(ctx, runId, { evaluation: 999_999 })).status).toBe(404);
  });

  it("already_known makes no node and writes one repeat line to the log of that node", async () => {
    const ctx = await start();
    const created = await api<MemoryNodeAnswer>(ctx.url, "POST", "/api/memory/nodes", { repo: "solar", kind: "rejection", title: "No direct API calls" }, ctx.cookie);
    const runId = toEvaluate(ctx);
    const answer = await evaluate(ctx, runId, { decision: "discard", text: "Same as before.", remember: { already_known: created.body.node.id } });
    expect(answer.body.memory?.results).toEqual([{ repo: "solar", node_id: created.body.node.id, repeated: true }]);
    expect((await remember(ctx, runId, { evaluation: answer.body.memory?.evaluation, already_known: created.body.node.id })).status).toBe(200);
    expect(nodes(ctx)).toHaveLength(1);
    const log = await api<MemoryLogPage>(ctx.url, "GET", `/api/memory/log?repo=solar&node=${created.body.node.id}`, undefined, ctx.cookie);
    expect(log.body.entries.map((e) => [e.action, e.detail])).toEqual([
      ["repeat", { run_id: runId, evaluation: answer.body.memory?.evaluation }],
      ["created", { kind: "rejection", way: "by_hand" }],
    ]);
  });
});

describe("remember: only a person", () => {
  it("a request with a runner token records the decision but never makes a node, on either route", async () => {
    const ctx = await start(undefined, false);
    const runId = toEvaluate(ctx);
    const bearer = { authorization: `Bearer ${RUNNER_TOKEN}` };
    const answer = await evaluate(ctx, runId, { decision: "discard", text: "Wrong approach.", remember: {} }, bearer);
    expect(answer.status).toBe(202);
    expect(answer.body.memory?.error).toBe("memory is written with the login cookie of a person, not with a token");
    const retry = await fetch(`${ctx.url}/api/runs/${runId}/remember`, { method: "POST", headers: { "content-type": "application/json", ...bearer }, body: JSON.stringify({ evaluation: answer.body.memory?.evaluation }) });
    expect(retry.status).toBe(401);
    expect(nodes(ctx)).toEqual([]);
    const list = await api<MemoryNodeList>(ctx.url, "GET", "/api/memory/nodes?repo=solar", undefined);
    expect(list.body.total).toBe(0);
  });

  it("with the login on, the token is refused before the route", async () => {
    const ctx = await start();
    const runId = toEvaluate(ctx);
    const res = await fetch(`${ctx.url}/api/runs/${runId}/remember`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${RUNNER_TOKEN}` }, body: JSON.stringify({ evaluation: 1 }) });
    expect(res.status).toBe(401);
  });
});

describe("remember: the decision never fails because of the memory part", () => {
  it("a memory part of the wrong type records the decision and comes back as memory.error", async () => {
    const ctx = await start();
    const runId = toEvaluate(ctx);
    const answer = await evaluate(ctx, runId, { decision: "discard", text: "Wrong approach.", remember: { title: 5 } });
    expect(answer.status).toBe(202);
    expect(answer.body.memory?.error).toMatch(/expected string/);
    expect(evaluations(ctx, runId)).toHaveLength(1);
    const odd = await evaluate(ctx, toEvaluate(ctx), { decision: "discard", text: "Wrong approach.", remember: "yes" });
    expect(odd.status).toBe(202);
    expect(odd.body.memory?.error).toBeDefined();
    expect(nodes(ctx)).toEqual([]);
  });

  it("never remembers an evaluation.recorded row that a runner stored", async () => {
    const ctx = await start();
    const runId = toEvaluate(ctx);
    const store = ctx.server.orchestrator.store;
    const forged = store.appendEvent(runnerEvent(runId, 900, { type: "evaluation.recorded", decision: "discard", text: "agent wrote this", override: false }));
    expect(forged).not.toBeNull();
    expect(evaluationSource(store, runId)).toBeUndefined();
    expect(evaluationSource(store, runId, forged?.cursor)).toBeUndefined();
    expect((await remember(ctx, runId, { evaluation: forged?.cursor })).status).toBe(404);
    // The same row with orchestrator origin is remembered: the origin alone decides.
    const real = store.appendEvent({ ...runnerEvent(runId, 0, { type: "evaluation.recorded", decision: "discard", text: "a person wrote this", override: false }), origin: "orchestrator", machine_id: null, seq: store.nextSeq(runId, "orchestrator") });
    expect(evaluationSource(store, runId)?.evaluation).toBe(real?.cursor);
    expect(nodes(ctx)).toEqual([]);
  });

  it("uses one list of repos for a workspace run: remember, already known and the lookup agree", async () => {
    const ctx = await start({ repos: { solar: { enabled: true }, web: { enabled: true }, extra: { enabled: true } }, workspaces: { work: { enabled: true } } });
    const runId = toEvaluate(ctx);
    const store = ctx.server.orchestrator.store;
    expect((await evaluate(ctx, runId, { decision: "discard", text: "Keep the flag." })).status).toBe(202);
    // The run record as a workspace run that cloned solar and web (the pipeline sets it from workspace.prepared).
    const run = store.getRun(runId);
    if (run === undefined) throw new Error("no run");
    store.updateRun({ ...run, workspace: "work", workspace_repos: ["solar", "web"] });
    // A capture names a repo that the run record does not list.
    store.appendEvent(runnerEvent(runId, 950, { type: "diff.captured", repo: "extra", round: 2, base_sha: "ba5e1234", files: [{ path: "x.ts", status: "modified", added: 1, removed: 0, binary: false }], patch: "", truncated: false, tree: "abc1234" }));
    await api(ctx.url, "POST", "/api/memory/nodes", { repo: "extra", kind: "rejection", title: "Extra flag rule", body: "flag" }, ctx.cookie);
    const from = evaluationSource(store, runId);
    expect(from?.repos).toEqual(["solar", "web"]);
    const answer = await remember(ctx, runId, { evaluation: from?.evaluation, anchors: [{ path: "extra/x.ts" }, { path: "web/src/a.ts" }] });
    expect(answer.body.results.map((r) => r.repo)).toEqual(["web"]);
    expect(answer.body.left_out).toEqual(["extra/x.ts"]);
    const extra = (await api<MemoryNodeList>(ctx.url, "GET", "/api/memory/nodes?repo=extra", undefined, ctx.cookie)).body.nodes[0];
    expect((await remember(ctx, runId, { evaluation: from?.evaluation, already_known: extra?.id })).status).toBe(404);
    const found = await api<{ matches: { repo?: string }[] }>(ctx.url, "POST", `/api/runs/${runId}/memory-matches`, { text: "flag rule", anchors: [{ path: "extra/x.ts" }] }, ctx.cookie);
    expect(found.body.matches.filter((m) => m.repo === "extra")).toEqual([]);
  });
});

const openAuth = (): Auth => new Auth(new Store(":memory:"), { mode: "off" });
const actor = (): PersonActor => {
  const made = personFromRequest(openAuth(), { headers: {} } as IncomingMessage);
  if (made === null) throw new Error("no actor");
  return made;
};

function memoryWith(memory: Settings["memory"]) {
  const store = new Store(":memory:");
  const settings = { repo_limits: {}, templates: [], memory } as Settings;
  return { store, memory: new Memory(store, () => settings), settings };
}

const workspaceSource = (over: Partial<EvaluationSource> = {}): EvaluationSource => ({
  run_id: "run-ws",
  evaluation: 5,
  decision: "discard",
  text: "Call the GPU API through the queue.",
  source: { run_id: "run-ws", decision: "discard", evaluation: 5 },
  repo: "solar",
  workspace: "work",
  repos: ["solar", "web"],
  commits: { solar: { base_sha: "ba5e1234", tree: "abc1234" }, web: { base_sha: "be5e1234", tree: "def5678" } },
  files: ["solar/src/api.py", "web/src/Gpu.tsx"],
  ...over,
});

describe("remember on a workspace run", () => {
  it("makes one node per repo named in the anchors, skips a repo with memory off, and a retry makes only the missing one", () => {
    const { store, memory, settings } = memoryWith({ repos: { solar: { enabled: true } }, workspaces: { work: { enabled: true } } });
    const first = memory.remember(actor(), workspaceSource(), { anchors: [{ path: "solar/src/api.py" }, { path: "web/src/Gpu.tsx" }, { path: "README.md" }] });
    expect(first.results).toEqual([
      { repo: "solar", node_id: expect.stringMatching(/^mem_/) },
      { repo: "web", error: "memory is off for repo web" },
    ]);
    expect(first.left_out).toEqual(["README.md"]);
    const solar = store.listMemoryNodes({ repo: "solar" }, { status: "all", kinds: [], limit: 10, offset: 0 }).nodes;
    expect(solar).toMatchObject([{ kind: "rejection", anchors: [{ path: "src/api.py" }], source: { run_id: "run-ws", evaluation: 5, base_sha: "ba5e1234", tree: "abc1234" } }]);
    expect(store.listMemoryNodes({ workspace: "work" }, { status: "all", kinds: [], limit: 10, offset: 0 }).total).toBe(0);

    settings.memory = { repos: { solar: { enabled: true }, web: { enabled: true } }, workspaces: {} };
    const again = memory.remember(actor(), workspaceSource(), { anchors: [{ path: "solar/src/api.py" }, { path: "web/src/Gpu.tsx" }] });
    expect(again.results).toEqual([
      { repo: "solar", node_id: first.results[0]?.node_id },
      { repo: "web", node_id: expect.stringMatching(/^mem_/) },
    ]);
    expect(store.listMemoryNodes({ repo: "web" }, { status: "all", kinds: [], limit: 10, offset: 0 }).nodes).toMatchObject([{ anchors: [{ path: "src/Gpu.tsx" }], source: { base_sha: "be5e1234", tree: "def5678" } }]);
    expect(store.listMemoryNodes({ repo: "solar" }, { status: "all", kinds: [], limit: 10, offset: 0 }).total).toBe(1);
  });

  it("makes one workspace node when no anchor names a repo, and the default anchors name the repos", () => {
    const { store, memory } = memoryWith({ repos: { solar: { enabled: true }, web: { enabled: true } }, workspaces: { work: { enabled: true } } });
    expect(memory.remember(actor(), workspaceSource(), { anchors: [] }).results).toEqual([{ workspace: "work", node_id: expect.stringMatching(/^mem_/) }]);
    expect(store.listMemoryNodes({ workspace: "work" }, { status: "all", kinds: [], limit: 10, offset: 0 }).nodes).toMatchObject([{ anchors: [] }]);
    const defaults = memory.remember(actor(), workspaceSource({ evaluation: 6, source: { run_id: "run-ws", evaluation: 6 } }), {});
    expect(defaults.results.map((r) => r.repo)).toEqual(["solar", "web"]);
  });
});

describe("remember: default anchors", () => {
  it("leaves a changed path that looks like a credential out of the defaults instead of refusing the node", () => {
    const { store, memory } = memoryWith({ repos: { solar: { enabled: true } }, workspaces: {} });
    const from = workspaceSource({ repos: ["solar"], files: ["src/api.py", `src/${GITHUB_TOKEN}.txt`] });
    delete from.workspace;
    expect(memory.remember(actor(), from, {}).results).toEqual([{ repo: "solar", node_id: expect.stringMatching(/^mem_/) }]);
    const [node] = store.listMemoryNodes({ repo: "solar" }, { status: "all", kinds: [], limit: 10, offset: 0 }).nodes;
    expect(node?.anchors).toEqual([{ path: "src/api.py" }]);
  });
});

describe("Already in memory?", () => {
  const one = { repo: "solar", repos: ["solar"] };
  it("finds active nodes of the run's own repo by any significant word or by an anchor, at most three", () => {
    const { memory } = memoryWith({ repos: { solar: { enabled: true }, other: { enabled: true } }, workspaces: {} });
    const make = (repo: string, title: string, body = "", anchors: { path: string }[] = []) => memory.create(actor(), { repo, kind: "rejection", title, body, anchors, source: {}, text_origin: "person", level: 0 }).node;
    const queue = make("solar", "Retries go through the queue", "A direct call loses the retry when the poller restarts.", [{ path: "src/poller/" }]);
    const flag = make("solar", "Keep the --csv flag name", "Scripts depend on it.");
    make("other", "Retries go through the queue elsewhere");
    const retired = make("solar", "Old retry rule");
    memory.retire(actor(), { repo: "solar" }, retired.id, "replaced");
    const byPath = make("solar", "Poller owns its timers", "", [{ path: "src/poller/timer.py" }]);

    expect(significantWords("Please do not call the API directly; use the queue for retries!")).toEqual(["call", "api", "directly", "queue", "retries"]);
    const found = memory.matches(one, "Do not call the poller directly, use the queue.", [{ path: "src/poller/run.py" }]);
    expect(found.map((m) => m.id)).toEqual([queue.id, byPath.id]);
    expect(found[0]).toEqual({ id: queue.id, repo: "solar", kind: "rejection", title: "Retries go through the queue", excerpt: "A direct call loses the retry when the poller restarts." });
    expect(memory.matches(one, "csv flag", []).map((m) => m.id)).toEqual([flag.id]);
    expect(memory.matches(one, "the and of", []).map((m) => m.id)).toEqual([]);
    expect(memory.matches(one, 'title:queue OR "x" NEAR(a b) *', []).map((m) => m.id)).toEqual([queue.id]);
    for (let i = 0; i < 5; i++) make("solar", `queue note ${i}`);
    expect(memory.matches(one, "queue", [])).toHaveLength(3);
  });

  it("answers over HTTP for a ticket run, and nothing when memory is off", async () => {
    const ctx = await start();
    const runId = toEvaluate(ctx);
    await api(ctx.url, "POST", "/api/memory/nodes", { repo: "solar", kind: "rejection", title: "Flag names stay", body: "Scripts call them." }, ctx.cookie);
    const found = await api<{ matches: { title: string }[] }>(ctx.url, "POST", `/api/runs/${runId}/memory-matches`, { text: "Keep the old flag name." }, ctx.cookie);
    expect(found.body.matches.map((m) => m.title)).toEqual(["Flag names stay"]);
    await api(ctx.url, "PUT", "/api/settings", { repo_limits: {}, templates: [], memory: { repos: {}, workspaces: {} } }, ctx.cookie);
    expect((await api<{ matches: unknown[] }>(ctx.url, "POST", `/api/runs/${runId}/memory-matches`, { text: "Keep the old flag name." }, ctx.cookie)).body.matches).toEqual([]);
    expect((await api(ctx.url, "POST", "/api/runs/nope/memory-matches", { text: "x" }, ctx.cookie)).status).toBe(404);
  });
});
