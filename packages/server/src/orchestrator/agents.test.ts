import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_NOT_READY, MEMORY, SettingsUpdate, TYPED_TASK, applySettingsUpdate, type Command, type CreateRunRequest, type Event, type MachineAgent, type Usage } from "@brt/protocol";
import { deriveFacts, sumUsage } from "../runs/facts.ts";
import { spentOf, unreported } from "../runs/run-money.ts";
import { Harness, IMPL, REMOTE, fence, gatesRound, turn } from "../testing/test-support-delivery.ts";
import { callTool, makeToken, mcpServer } from "../testing/test-support-mcp.ts";
import { api } from "../testing/test-support.ts";

const CAPABILITIES = ["ticket", "merge", "change_request_check", TYPED_TASK];
const GROK: MachineAgent[] = [{ name: "claude", ready: true }, { name: "grok", version: "1", ready: true }, { name: "future", ready: true }];
const TASK = { title: "Add a greeting", text: "Say hello." };
const DISK = { timeout: 20_000 };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDb = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "agents-"));
  dirs.push(dir);
  return join(dir, "db.sqlite");
};
const sql = (path: string, text: string): void => {
  const db = new DatabaseSync(path);
  db.exec(text);
  db.close();
};

function setup(agents: MachineAgent[] | undefined = GROK, path = ":memory:", on = false): Harness {
  const h = new Harness(path, { loginRequired: true, ...(on ? { autoDeliveryOn: true } : {}) }, CAPABILITIES);
  h.base = "b".repeat(40);
  h.agents = agents;
  h.connect(CAPABILITIES);
  return h;
}

const create = (h: Harness, over: Partial<Extract<CreateRunRequest, { kind: "ticket" }>> = {}) => h.orchestrator.createRun({ kind: "ticket", repo: "solar", task: TASK, labels: [], limits: {}, priority: 0, ...over });
const byDefault = (h: Harness, name: "claude" | "grok"): unknown => h.orchestrator.putSettings(applySettingsUpdate(h.orchestrator.settings, SettingsUpdate.parse({ default_agent: name })));
const starts = (h: Harness): Extract<Command, { type: "run.start" | "session.start" }>[] =>
  h.sent.flatMap((f) => (f.type === "command" && (f.command.type === "run.start" || f.command.type === "session.start") ? [f.command] : []));
const started = (stage: "implement" | "review"): Event => ({ type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage, agent: "grok" });

function toGates(h: Harness, id: string): void {
  const start = h.take("run.start", false);
  h.emit(id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "origin/main", base_sha: h.base, fetched: false, branch: "feature/add-a-greeting-r1", repo_remote: REMOTE });
  h.result(start);
}

function toReview(h: Harness, id: string): void {
  toGates(h, id);
  gatesRound(h, id, 0);
  h.take("session.start");
  h.emit(id, started("implement"), IMPL);
  turn(h, id, IMPL, fence({ summary: "Added.", commit_subject: "add a greeting", open_decisions: [] }));
  gatesRound(h, id, 1);
}

describe("the agent of a new run", () => {
  it("is stored only when it is not Claude, and is refused for a run that it cannot do", () => {
    const h = setup();
    expect(create(h)).not.toHaveProperty("agent");
    expect(create(h, { agent: "claude" })).not.toHaveProperty("agent");
    expect(create(h, { agent: "grok" }).agent).toBe("grok");
    const before = h.store.listRuns().length;
    expect(() => h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_number: 1, agent: "grok", labels: [], limits: {}, priority: 0 })).toThrow("Grok Build can only do typed tasks for now");
    expect(() => h.orchestrator.createRun({ kind: "prompt", repo: "solar", prompt: "x", agent: "grok", labels: [], limits: {}, priority: 0 })).toThrow("Grok Build can only do typed tasks for now");
    expect(h.store.listRuns()).toHaveLength(before);
  });

  it("is the default of the settings where that one can do the run", () => {
    const h = setup();
    byDefault(h, "grok");
    expect(create(h).agent).toBe("grok");
    expect(create(h, { agent: "claude" })).not.toHaveProperty("agent");
    expect(h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_number: 1, labels: [], limits: {}, priority: 0 })).not.toHaveProperty("agent");
    expect(h.orchestrator.createRun({ kind: "prompt", repo: "solar", prompt: "x", labels: [], limits: {}, priority: 0 })).not.toHaveProperty("agent");
  });

  it("is Claude for a request with a model and no agent, whatever the default is", () => {
    const h = setup();
    byDefault(h, "grok");
    const run = create(h, { model: "opus" });
    expect(run).not.toHaveProperty("agent");
    expect(starts(h)[0]).toMatchObject({ model: "opus" });
    expect(starts(h)[0]).not.toHaveProperty("agent");
  });

  it("goes with every start, takes no model of the preset and no memory tools, and nothing is delivered without a person", () => {
    const h = setup(GROK, ":memory:", true);
    h.switchOn();
    h.connect([...CAPABILITIES, MEMORY]);
    const preset = { id: "own-a1b2", name: "Own", review: true, fix_rounds: 1, review_rounds: 1, model: "haiku", review_model: "opus" };
    h.orchestrator.putSettings({ ...h.orchestrator.settings, presets: [preset], memory: { repos: { solar: { enabled: true } }, workspaces: {} } });
    const run = create(h, { agent: "grok", preset: preset.id });
    expect(run).not.toHaveProperty("model");
    toReview(h, run.id);
    h.take("session.start");
    h.emit(run.id, started("review"), "s-rev");
    turn(h, run.id, "s-rev", fence({ summary: "Looks right.", findings: [] }));
    expect(starts(h).map((c) => [c.type, c.agent, c.model])).toEqual([["run.start", "grok", undefined], ["session.start", "grok", undefined], ["session.start", "grok", undefined]]);
    for (const command of starts(h)) expect(command).not.toHaveProperty("memory");
    expect(h.store.getRun(run.id)?.state).toBe("to_evaluate");
    expect(h.decisions(run.id)).toEqual([]);
  });

  it("keeps a model that the request names", () => {
    const h = setup();
    expect(create(h, { agent: "grok", model: "grok-4.7" }).model).toBe("grok-4.7");
    expect(starts(h)[0]).toMatchObject({ agent: "grok", model: "grok-4.7" });
  });

  it("a run of Claude sends no agent and keeps both models of its preset", () => {
    const h = setup();
    h.orchestrator.putSettings({ ...h.orchestrator.settings, presets: [{ id: "own-a1b2", name: "Own", review: true, fix_rounds: 1, review_rounds: 1, model: "haiku", review_model: "opus" }] });
    const { id } = create(h, { preset: "own-a1b2" });
    toReview(h, id);
    expect(starts(h).map((c) => c.model)).toEqual(["haiku", "haiku", "opus"]);
    for (const command of starts(h)) expect(command).not.toHaveProperty("agent");
  });
});

describe("a machine without the agent", () => {
  it.each([
    ["an older runner", undefined, "no machine with the repo solar can use Grok Build: on m1, it has no Grok Build"],
    ["no login", [{ name: "grok", ready: false, problem: "Grok Build has no login" }], "no machine with the repo solar can use Grok Build: on m1, Grok Build has no login"],
  ])("gets no such run, and the run says why: %s", (_name, agents, reason) => {
    const h = setup();
    h.agents = agents;
    h.connect(CAPABILITIES);
    const { id } = create(h, { agent: "grok" });
    expect(h.store.getRun(id)).toMatchObject({ state: "queued", machine_id: null, queued_reason: reason });
    const pinned = create(h, { agent: "grok", machine_id: "m1" });
    expect(h.store.getRun(pinned.id)?.queued_reason).toMatch(/^machine m1 cannot use Grok Build: /);
    expect(starts(h)).toEqual([]);
    h.agents = GROK;
    h.connect(CAPABILITIES);
    expect(h.store.getRun(id)?.machine_id).toBe("m1");
    expect(h.orchestrator.listMachines()[0]?.agents).toEqual(GROK);
  });

  it("that lost it before it began puts the run back in the queue", () => {
    const h = setup();
    const { id } = create(h, { agent: "grok" });
    expect(starts(h)).toHaveLength(1);
    h.agents = undefined;
    h.connect(CAPABILITIES);
    expect(starts(h)).toHaveLength(1);
    expect(h.store.getRun(id)).toMatchObject({ state: "queued", machine_id: null, queued_reason: "no machine with the repo solar can use Grok Build: on m1, it has no Grok Build" });
  });

  it("whose runner refuses the start gets the run again after its next hello, and not before", () => {
    const h = setup();
    const { id } = create(h, { agent: "grok" });
    h.result(h.take("run.start", false), { error: "machine m1 cannot run Grok Build: it has no login", code: AGENT_NOT_READY });
    expect(h.store.getRun(id)).toMatchObject({ state: "queued", machine_id: null, queued_reason: expect.stringContaining("no machine with the repo solar can use Grok Build") });
    expect(starts(h)).toHaveLength(1);
    expect(h.orchestrator.listMachines()[0]?.agents?.find((one) => one.name === "grok")?.ready).toBe(false);
    // Only this agent waits: the machine still takes a run of Claude.
    expect(h.store.getRun(create(h, { agent: "claude" }).id)?.machine_id).toBe("m1");
    h.connect(CAPABILITIES);
    expect(h.store.getRun(id)?.machine_id).toBe("m1");
    expect(starts(h).filter((c) => c.run_id === id)).toHaveLength(2);
  });

  it("whose runner refuses the start of a stopped run does not bring the run back", () => {
    const h = setup();
    const { id } = create(h, { agent: "grok" });
    h.orchestrator.stop(id);
    h.result(h.take("run.start", false), { error: "machine m1 cannot run Grok Build: it has no login", code: AGENT_NOT_READY });
    expect(h.store.getRun(id)).toMatchObject({ state: "discarded" });
    expect(h.store.eventsAfter(id, 0).at(-1)?.envelope.event).toMatchObject({ type: "run.state_changed", reason: expect.stringContaining("while machine m1 could not use the agent of the run") });
  });

  it("that lost it later starts no session, which an older runner would start with Claude", () => {
    const h = setup();
    const { id } = create(h, { agent: "grok" });
    toGates(h, id);
    h.agents = undefined;
    h.connect(CAPABILITIES);
    gatesRound(h, id, 0);
    expect(starts(h).map((c) => c.type)).toEqual(["run.start"]);
    expect(h.store.getRun(id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("its runner has no Grok Build") });
  });

  it("that lost it while it was away gets the waiting start no second time", () => {
    const h = setup();
    const { id } = create(h, { agent: "grok" });
    toGates(h, id);
    gatesRound(h, id, 0);
    expect(starts(h)).toHaveLength(2);
    h.agents = [{ name: "claude", ready: true }];
    h.instance = "p2";
    h.connect(CAPABILITIES);
    expect(starts(h)).toHaveLength(2);
    expect(h.store.getRun(id)?.state).toBe("needs_attention");
  });
});

describe("an agent that this server does not know, after a downgrade", () => {
  it("as the default or in a template leaves the settings readable, and a save keeps the stored default", DISK, () => {
    const path = tempDb();
    const h = setup(GROK, path);
    byDefault(h, "grok");
    const template = { id: "t1", name: "T", kind: "ticket", repo: "solar", labels: [], limits: {}, priority: 0 };
    sql(path, `UPDATE default_agent SET name = 'future'; UPDATE settings SET data = '${JSON.stringify({ version: 7, repo_limits: { solar: 3 }, templates: [{ ...template, agent: "future", model: "future-1" }, { ...template, id: "t2", agent: "grok", model: "grok-4.7" }] })}'`);
    h.restart();
    expect(h.orchestrator.settings).toMatchObject({ version: 7, repo_limits: { solar: 3 }, templates: [{ id: "t1" }, { id: "t2", agent: "grok", model: "grok-4.7" }] });
    // Claude would get the model of the other agent.
    expect(h.orchestrator.settings.templates[0]).not.toHaveProperty("model");
    expect(h.orchestrator.settings.templates[0]).not.toHaveProperty("agent");
    expect(h.orchestrator.settings).not.toHaveProperty("default_agent");
    expect(create(h)).not.toHaveProperty("agent");
    h.orchestrator.putSettings(applySettingsUpdate(h.orchestrator.settings, SettingsUpdate.parse({})));
    const db = new DatabaseSync(path);
    expect(db.prepare("SELECT name FROM default_agent").get()).toEqual({ name: "future" });
    db.close();
  });

  it("of a run leaves the run readable, starts nothing with Claude, and is not lost by a save", DISK, () => {
    const path = tempDb();
    const h = setup(undefined, path);
    const { id } = create(h, { agent: "grok" });
    sql(path, "UPDATE runs SET data = json_set(data, '$.agent', 'future')");
    h.restart();
    h.agents = GROK;
    h.connect(CAPABILITIES);
    expect(starts(h)).toEqual([]);
    const run = h.store.getRun(id);
    expect(run).toMatchObject({ state: "queued", queued_reason: 'this server does not know the agent "future" of the run; upgrade the server' });
    expect(run).not.toHaveProperty("agent");
    expect(h.store.unknownAgent(id)).toBe("future");
  });

  it("starts no later session with Claude", DISK, () => {
    const path = tempDb();
    const h = setup(GROK, path);
    const { id } = create(h, { agent: "grok" });
    toGates(h, id);
    sql(path, "UPDATE runs SET data = json_set(data, '$.agent', 'future')");
    h.restart();
    h.connect(CAPABILITIES);
    gatesRound(h, id, 0);
    expect(starts(h)).toEqual([]);
    expect(h.store.getRun(id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("does not know the agent") });
    expect(h.store.unknownAgent(id)).toBe("future");
  });
});

it("PUT /api/settings keeps the default agent through a save and an older server, and logs the change", DISK, async () => {
  const { url, cookie, server } = await mcpServer();
  const put = async (body: object) => (await api<{ default_agent?: string }>(url, "PUT", "/api/settings", body, cookie)).body.default_agent;
  expect(await put({})).toBeUndefined();
  expect(await put({ default_agent: "grok" })).toBe("grok");
  expect(server.orchestrator.store.accessLog().at(-1)).toMatchObject({ action: "settings.save", detail: ["default_agent"] });
  expect(await put({ repo_limits: { solar: 1 } })).toBe("grok");
  expect((await api(url, "PUT", "/api/settings", { default_agent: "nope" }, cookie)).status).toBe(400);
  expect((await api<{ error: string }>(url, "POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "x", agent: "grok" }, cookie))).toMatchObject({ status: 400, body: { error: "Grok Build can only do typed tasks for now" } });
  expect((await api(url, "POST", "/api/runs", { kind: "ticket", repo: "solar", task: TASK }, cookie)).body).toMatchObject({ agent: "grok" });
  expect(await put({ default_agent: "claude" })).toBe("claude");

  await put({ default_agent: "grok" });
  const { token } = await makeToken(url, cookie, { name: "laptop", start: { runs_per_hour: 3, max_cost_usd: 2 } });
  const { agents } = (await callTool(url, token, "list_targets")).data;
  expect(agents).toEqual([
    { id: "claude", name: "Claude", can_run: ["ticket", "task", "prompt"], machines_ready: 0 },
    { id: "grok", name: "Grok Build", default: true, experimental: true, can_run: ["task"], machines_ready: 0 },
    { id: "opencode", name: "opencode", experimental: true, can_run: ["task"], machines_ready: 0 },
  ]);
  const start = (more: object) => callTool(url, token, "start_run", { kind: "ticket", repo: "solar", ticket_number: 1, ...more });
  expect(await start({ agent: "grok" })).toMatchObject({ isError: true, text: "Grok Build can only do typed tasks for now" });
  const made = await start({});
  expect(made.isError).toBe(false);
  expect(made.data.agent).toBe("claude");
});

it("counts the cost of an agent that says its tokens first and its cost at the end of a turn", () => {
  const h = setup();
  const { id } = create(h, { agent: "grok", limits: { max_cost_usd: 5 } });
  toGates(h, id);
  gatesRound(h, id, 0);
  h.take("session.start");
  h.emit(id, started("implement"), IMPL);
  const say = (usage: Partial<Usage>): void => h.emit(id, { type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, ...usage } }, IMPL);
  const facts = () => deriveFacts(h.store.eventsAfter(id, 0).map((e) => e.envelope));
  say({});
  expect(spentOf(facts())).toBe(0);
  say({ cost_usd_estimate: 2 });
  say({ input_tokens: 9 });
  expect(spentOf(facts())).toBe(2);
  expect(h.store.getRun(id)?.usage).toMatchObject({ input_tokens: 9, cost_usd_estimate: 2 });
  // The process is gone in a turn that said only its tokens.
  h.emit(id, { type: "message.user", text: "go", source: "orchestrator" }, IMPL);
  say({ input_tokens: 12 });
  h.emit(id, { type: "session.ended", outcome: "error" }, IMPL);
  expect(h.store.getRun(id)?.usage).toMatchObject({ cost_usd_estimate: 2, incomplete: true });
  expect(unreported(5, facts())).toBe(3);
});

it("counts the whole budget of an ended session that never said a cost", () => {
  const h = setup();
  const { id } = create(h, { agent: "grok", limits: { max_cost_usd: 5 } });
  toGates(h, id);
  gatesRound(h, id, 0);
  h.take("session.start");
  h.emit(id, started("implement"), IMPL);
  h.emit(id, { type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } }, IMPL);
  h.emit(id, { type: "session.ended", outcome: "closed" }, IMPL);
  expect(unreported(5, deriveFacts(h.store.eventsAfter(id, 0).map((e) => e.envelope)))).toBe(5);
});

it.each([[true, 0], [undefined, 5]])("after the worker ended in the middle of a turn, a session with free_model %s may have spent $%i more", (free_model, unknown) => {
  const h = setup();
  const { id } = create(h, { agent: "grok", limits: { max_cost_usd: 5 } });
  toGates(h, id);
  gatesRound(h, id, 0);
  h.take("session.start");
  h.emit(id, { ...started("implement"), ...(free_model ? { free_model } : {}) } as Event, IMPL);
  h.emit(id, { type: "message.user", text: "go", source: "orchestrator" }, IMPL);
  h.emit(id, { type: "session.ended", outcome: "error", reason: "runner shut down" }, IMPL);
  expect(h.store.getRun(id)?.state).toBe("needs_attention");
  expect(unreported(5, deriveFacts(h.store.eventsAfter(id, 0).map((e) => e.envelope)))).toBe(unknown);
  if (unknown > 0) return expect(() => h.orchestrator.sendMessage(id, "go on")).toThrow("is left of the cost limit");
  h.orchestrator.sendMessage(id, "go on");
  expect(h.store.getRun(id)?.state).toBe("running");
  expect(starts(h).at(-1)).toMatchObject({ type: "session.start", stage: "implement", agent: "grok", limits: { max_cost_usd: 5 } });
});

describe("an agent that did not say what a turn cost", () => {
  const TOKENS: Usage = { input_tokens: 9, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, incomplete: true };
  const WHY = "Grok Build did not say what an earlier turn cost, so the limit of $5.00 cannot be kept and the runner did not send this message";

  function atWork(agent: "claude" | "grok"): { h: Harness; id: string; end: (outcome: "interrupted" | "budget_exceeded", usage?: Usage) => void } {
    const h = setup();
    const { id } = create(h, { agent, limits: { max_cost_usd: 5 } });
    toGates(h, id);
    gatesRound(h, id, 0);
    h.take("session.start");
    const begun = started("implement");
    if (agent === "claude") delete (begun as { agent?: string }).agent;
    h.emit(id, begun, IMPL);
    const end = (outcome: "interrupted" | "budget_exceeded", usage = TOKENS): void => {
      h.emit(id, { type: "message.user", text: "p", source: "human" }, IMPL);
      h.emit(id, { type: "usage.updated", usage }, IMPL);
      h.emit(id, { type: "turn.ended", outcome, usage, ...(outcome === "budget_exceeded" ? { summary: agent === "grok" ? WHY : "Reached the maximum budget" } : {}) }, IMPL);
    };
    return { h, id, end };
  }

  it("stops the run as its cost limit does, with the reason of the runner, and a raised limit goes on in a new session", () => {
    const { h, id, end } = atWork("grok");
    end("interrupted");
    h.orchestrator.sendMessage(id, "go on");
    h.result(h.take("session.send"));
    end("budget_exceeded");
    expect(h.store.getRun(id)).toMatchObject({ state: "needs_attention", attention_reason: WHY, cost_limit_reached: true });
    // The old session may have spent all of its $5.
    expect(() => h.orchestrator.sendMessage(id, "again")).toThrow("up to $5.00 more by sessions whose cost is not known. Raise the limit to $6.00 or more");
    h.orchestrator.updateCostLimit(id, 7);
    expect(h.store.getRun(id)?.state).toBe("running");
    expect(h.commandTypes()).toContain("session.end");
    expect(starts(h).at(-1)).toMatchObject({ type: "session.start", stage: "implement", agent: "grok", limits: { max_cost_usd: 2 } });
  });

  it("takes the corrected total of a session in the place of the earlier one, and then assumes no cost", () => {
    const { h, id, end } = atWork("grok");
    end("budget_exceeded", { ...TOKENS, cost_usd_estimate: 0.1 });
    const facts = () => deriveFacts(h.store.eventsAfter(id, 0).map((e) => e.envelope));
    expect(unreported(5, facts())).toBeCloseTo(4.9, 9);
    const told = { input_tokens: 9, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 };
    h.emit(id, { type: "usage.updated", usage: { ...told, cost_usd_estimate: 0.3 } }, IMPL);
    expect(unreported(5, facts())).toBe(0);
    expect(sumUsage(facts().usage.values())).toEqual({ ...told, cost_usd_estimate: 0.3 });
  });

  it("changes only the page for Claude: the same stop, with the words of the limit, and no cost is assumed", () => {
    const { h, id, end } = atWork("claude");
    end("budget_exceeded");
    expect(h.store.getRun(id)).toMatchObject({ state: "needs_attention", attention_reason: "the cost limit of $5.00 is reached", cost_limit_reached: true });
    expect(unreported(5, deriveFacts(h.store.eventsAfter(id, 0).map((e) => e.envelope)))).toBe(0);
    h.orchestrator.sendMessage(id, "go on");
    expect(h.take("session.send").command).toMatchObject({ text: expect.stringContaining("go on") });
  });
});
