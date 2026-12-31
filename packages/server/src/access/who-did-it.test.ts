import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EVENT_WRITERS, Event, type AutoDeliveryActor, type EventEnvelope, type MemoryLogPage, type Run } from "@brt/protocol";
import { BY_SERVER, type AccessWho } from "./access-log.ts";
import { command, processFolder, startProcess, undo, undoAll } from "../testing/process-test-support.ts";
import { createServer, type RunningServer } from "../http/server.ts";
import { Store } from "../store/store.ts";
import { Harness, nextRound, toEvaluate } from "../testing/test-support-delivery.ts";
import { api, connectFeed, connectRunner, login, runnerEvent, type FakeRunner } from "../testing/test-support.ts";
import { addUser } from "./users.ts";

vi.setConfig({ testTimeout: 60_000 });
afterEach(undoAll);

const UI_TOKEN = "ui-token-for-who-tests";
const ANA = { login: expect.stringMatching(/^[0-9a-f]{8}$/), name: "Ana", user: "ana" };
const BO = { ...ANA, name: "Bo", user: "bo" };
type Ctx = { url: string; server: RunningServer; store: Store; as: Record<string, string> };

async function start(options: { dbPath?: string; machineCheckMs?: number } = {}): Promise<Ctx> {
  const server = await createServer({ auth: { mode: "on", uiToken: UI_TOKEN }, runnerToken: "runner-token", dbPath: ":memory:", ...options });
  undo.push(() => server.close());
  const { store } = server.orchestrator;
  const as: Record<string, string> = { shared: await login(server.url, UI_TOKEN) };
  for (const [id, name] of [["ana", "Ana"], ["bo", "Bo"]] as const) as[id] = await login(server.url, addUser(store, id, name).token);
  return { url: server.url, server, store, as };
}

const ask = <T = { error: string }>(ctx: Ctx, who: string, method: string, path: string, body?: unknown) => api<T>(ctx.url, method, path, body, ctx.as[who]);
const startRun = async (ctx: Ctx, who: string, over: Record<string, unknown> = {}): Promise<Run> => {
  const { status, body } = await ask<Run>(ctx, who, "POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "p", ...over });
  expect(status).toBe(201);
  return body;
};
const eventsOf = (store: Store, runId: string): EventEnvelope[] => store.eventsAfter(runId, 0).map((e) => e.envelope);
const last = <T extends Event["type"]>(store: Store, runId: string, type: T): Extract<Event, { type: T }> | undefined =>
  eventsOf(store, runId).findLast((e) => e.event.type === type)?.event as Extract<Event, { type: T }> | undefined;

async function runner(ctx: Ctx): Promise<FakeRunner> {
  const fake = await connectRunner(ctx.url, "runner-token", { machine_id: "m1" });
  undo.push(() => fake.ws.terminate());
  return fake;
}

// A prompt run at work on m1.
async function working(ctx: Ctx, fake: FakeRunner, who = "ana"): Promise<Run> {
  const run = await startRun(ctx, who);
  await fake.command("run.start");
  fake.send({ type: "events", events: [runnerEvent(run.id, 0, { type: "session.started", cwd: "/w", model: "haiku", permission_mode: "dontAsk" })] });
  await vi.waitFor(() => expect(ctx.store.getRun(run.id)?.state).toBe("running"));
  return run;
}

// A run that waits for a person, without a runner.
async function waiting(ctx: Ctx, state: Run["state"] = "needs_attention"): Promise<Run> {
  const run = await startRun(ctx, "shared", { kind: "ticket", prompt: undefined, ticket_number: 1 });
  ctx.store.updateRun({ ...run, state, machine_id: "m1" });
  return ctx.store.getRun(run.id) as Run;
}
const claim = (ctx: Ctx, who: string, run: Run, body: unknown = {}) => ask<Run & { error: string }>(ctx, who, "POST", `/api/runs/${run.id}/claim`, body);

describe("who started, evaluated and stopped a run", () => {
  it("the starter is the user of the login; no field of a body reaches the run or its events", async () => {
    const ctx = await start();
    const forged = { login: "0123abcd", name: "Bo", user: "bo" };
    const lies = { started_by: forged, claimed_by: { user: "bo", name: "Bo", at: new Date().toISOString() }, by: forged, user: "bo", name: "Bo" };
    const run = await startRun(ctx, "ana", lies);
    expect(run.started_by).toEqual(ANA);
    expect(run).not.toHaveProperty("claimed_by");
    expect(last(ctx.store, run.id, "run.state_changed")).toMatchObject({ state: "queued", by: ANA });
    const ticket = await waiting(ctx);
    expect((await ask(ctx, "ana", "POST", `/api/runs/${ticket.id}/evaluate`, { decision: "discard", ...lies })).status).toBe(202);
    expect(last(ctx.store, ticket.id, "evaluation.recorded")).toMatchObject({ decision: "discard", by: ANA });
    expect((await claim(ctx, "ana", await waiting(ctx), lies)).body.claimed_by).toMatchObject({ user: "ana", name: "Ana" });
    // The shared login has no name of its own, and one it sends is not taken.
    const shared = await startRun(ctx, "shared", lies);
    expect(shared.started_by).toEqual({ login: ANA.login });
  });

  it("a stop in the queue, at work and with the machine offline names the person; the end by a runner or the server names nobody", async () => {
    const ctx = await start();
    const queued = await startRun(ctx, "ana", { repo: "nowhere" });
    await ask(ctx, "bo", "POST", `/api/runs/${queued.id}/stop`);
    expect(last(ctx.store, queued.id, "run.state_changed")).toMatchObject({ state: "discarded", by: BO });
    const queuedTicket = await startRun(ctx, "ana", { kind: "ticket", repo: "nowhere", prompt: undefined, ticket_number: 2 });
    await ask(ctx, "bo", "POST", `/api/runs/${queuedTicket.id}/stop`);
    expect(last(ctx.store, queuedTicket.id, "run.state_changed")).toMatchObject({ state: "discarded", by: BO });

    const fake = await runner(ctx);
    const online = await working(ctx, fake);
    await ask(ctx, "bo", "POST", `/api/runs/${online.id}/stop`);
    expect(last(ctx.store, online.id, "run.stop_requested")).toEqual({ type: "run.stop_requested", by: BO });
    const stop = await fake.command("run.stop");
    fake.send({ type: "command.result", command_id: stop.command_id, ok: true });
    await vi.waitFor(() => expect(ctx.store.getRun(online.id)?.state).toBe("discarded"));
    expect(last(ctx.store, online.id, "run.state_changed")).not.toHaveProperty("by");

    const ended = await working(ctx, fake);
    fake.send({ type: "events", events: [runnerEvent(ended.id, 1, { type: "session.ended", outcome: "stopped", reason: "a time limit" })] });
    await vi.waitFor(() => expect(ctx.store.getRun(ended.id)?.state).toBe("discarded"));
    expect(last(ctx.store, ended.id, "run.state_changed")).not.toHaveProperty("by");

    const offline = await working(ctx, fake);
    fake.ws.terminate();
    await vi.waitFor(async () => expect((await ask<{ id: string; online: boolean }[]>(ctx, "ana", "GET", "/api/machines")).body.find((m) => m.id === "m1")?.online).toBe(false));
    await ask(ctx, "bo", "POST", `/api/runs/${offline.id}/stop`);
    expect(last(ctx.store, offline.id, "run.state_changed")).toMatchObject({ state: "discarded", reason: expect.stringContaining("could not be reached"), by: BO });
  });

  it("a user whose name gets too long when a password in it is replaced can start and stop a run", async () => {
    const ctx = await start();
    ctx.as.odd = await login(ctx.url, addUser(ctx.store, "odd", `${"x".repeat(50)} a://b:c@`).token);
    const run = await startRun(ctx, "odd");
    expect(run.started_by).toMatchObject({ user: "odd", name: `${"x".repeat(50)} a://[reda` });
    expect((await ask(ctx, "odd", "POST", `/api/runs/${run.id}/stop`)).status).toBe(202);
    expect(ctx.store.getRun(run.id)?.state).toBe("discarded");
    expect((await ask(ctx, "odd", "POST", "/api/auto-delivery/stop", {})).status).toBe(200);
  });

  it("a stop of the server itself names nobody", () => {
    const h = new Harness();
    const run = h.orchestrator.createRun({ kind: "prompt", repo: "nowhere", prompt: "p", labels: [], limits: {}, priority: 0 }, BY_SERVER);
    expect(run).not.toHaveProperty("started_by");
    h.orchestrator.stop(run.id);
    expect(JSON.stringify(eventsOf(h.store, run.id))).not.toContain('"by"');
  });

  it("refuses an event with `by` from a runner, and drops `by` from an event a runner may write", async () => {
    const ctx = await start();
    const fake = await runner(ctx);
    const run = await working(ctx, fake);
    const by = { login: "0123abcd", name: "Bo", user: "bo" };
    const events = [{ type: "run.stop_requested", by }, { type: "evaluation.recorded", decision: "approve", override: false, by }, { type: "run.state_changed", state: "discarded", by }, { type: "cost_limit.changed", to: 9, spent: 1, by }, { type: "stage.started", stage: "implement", message: "m", by }, { type: "log", level: "info", message: "fine", by }];
    events.forEach((event, i) => fake.send({ type: "events", events: [{ ...runnerEvent(run.id, i + 1, event as Event), event }] }));
    await vi.waitFor(() => expect(eventsOf(ctx.store, run.id).some((e) => e.origin === "runner" && e.event.type === "log")).toBe(true));
    const fromRunner = eventsOf(ctx.store, run.id).filter((e) => e.origin === "runner");
    expect(fromRunner.map((e) => e.event.type)).toEqual(["session.started", "log"]);
    expect(JSON.stringify(eventsOf(ctx.store, run.id))).not.toContain('"bo"');
    expect(ctx.store.getRun(run.id)?.state).toBe("running");
  });

  it("only the orchestrator may write an event type that can name a person", () => {
    const named = Event.options.filter((option) => "by" in option.shape || "actor" in option.shape).map((option) => option.shape.type.value);
    expect([...named].sort()).toEqual(["branch.push_requested", "cost_limit.changed", "decision.answered", "delivery.reviewed", "evaluation.recorded", "plan.decided", "revert.requested", "run.state_changed", "run.stop_requested", "stage.started"]);
    for (const type of named) expect(EVENT_WRITERS[type], type).toBe("orchestrator");
  });
});

const as = (actor: AutoDeliveryActor): AccessWho => ({ actor, check: () => {} });
const ana = { login: "0123abcd", name: "Ana", user: "ana" };

describe("the pipeline", () => {
  it("names the person on the message, the cost limit, the evaluation and the state they changed, and nobody on the steps after it", () => {
    const h = new Harness();
    const id = toEvaluate(h);
    const seen = eventsOf(h.store, id).length;
    h.orchestrator.updateCostLimit(id, 50, as(ana));
    h.orchestrator.sendMessage(id, "look again", as(ana));
    const added = eventsOf(h.store, id).slice(seen).map((e) => e.event);
    expect(added.filter((e) => "by" in e).map((e) => e.type)).toEqual(["cost_limit.changed", "stage.started", "run.state_changed"]);
    expect(added.find((e) => e.type === "stage.started")).toMatchObject({ message: "look again", by: ana });
    expect(added.filter((e) => e.type === "stage.ended").every((e) => !("by" in e))).toBe(true);
  });

  it("an approval names the person on the evaluation and on the change to delivering", () => {
    const h = new Harness();
    const id = toEvaluate(h);
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: "tree1" }, as(ana));
    expect(last(h.store, id, "evaluation.recorded")).toMatchObject({ by: ana });
    expect(last(h.store, id, "run.state_changed")).toMatchObject({ state: "delivering", by: ana });
    expect(last(h.store, id, "stage.started")).toEqual({ type: "stage.started", stage: "deliver", title: "feat(GH-12): add the dry-run flag" });
  });

  it("decides the same about the delivery with and without the names, and with a claim", () => {
    const decide = (who: AccessWho | undefined, claimed: boolean) => {
      const h = new Harness();
      h.switchOn();
      addUser(h.store, "ana", "Ana");
      const id = toEvaluate(h);
      if (claimed) h.orchestrator.claim(id, as(ana), undefined);
      h.orchestrator.updateCostLimit(id, 50, who);
      h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename the flag." }, who);
      nextRound(h, id, 2);
      if (claimed) h.orchestrator.claim(id, as(ana), undefined);
      expect(h.decisions(id)).toHaveLength(2);
      expect(h.decisions(id)[1]).toMatchObject({ mode: "person", version: 22 });
      const run = h.store.getRun(id) as Run;
      const facts = JSON.stringify([{ ...run, claimed_by: undefined }, eventsOf(h.store, id).map((e) => e.event)]);
      const evidence = JSON.stringify(h.orchestrator.evidence(id));
      const clean = (text: string) => text.replace(/,"by":\{[^}]*\}/g, "").replace(/"\d{4}-\d\d-\d\dT[^"]*"/g, '"T"').replaceAll(id, "RUN").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "ID").replace(/"(?:worked_ms|duration_ms|seconds)":\d+/g, '"n":0');
      return { facts: clean(facts), evidence: clean(evidence), named: facts.includes('"by"') };
    };
    const without = decide(undefined, false);
    const named = decide(as(ana), false);
    const claimed = decide(as(ana), true);
    expect([without.named, named.named, claimed.named]).toEqual([false, true, true]);
    for (const other of [named, claimed]) expect({ ...other, named: false }).toEqual(without);
  });

  it("a claim changes nothing that the decision of a run reads", () => {
    const h = new Harness();
    h.switchOn();
    const id = toEvaluate(h);
    const before = { run: h.store.getRun(id), events: eventsOf(h.store, id), evidence: h.orchestrator.evidence(id) };
    addUser(h.store, "ana", "Ana");
    const next = h.orchestrator.claim(id, as(ana), undefined);
    expect({ ...next, claimed_by: undefined }).toEqual({ ...before.run, claimed_by: undefined });
    expect(eventsOf(h.store, id)).toEqual(before.events);
    expect(h.orchestrator.evidence(id)).toEqual(before.evidence);
  });
});

describe("a claim", () => {
  it("shows who looks at a run that waits, on every page, and does not change updated_at", async () => {
    const ctx = await start();
    const run = await waiting(ctx);
    const feed = await connectFeed(ctx.url, ctx.as.bo);
    undo.push(() => feed.ws.terminate());
    await new Promise((resolve) => setTimeout(resolve, 5));
    const { status, body } = await claim(ctx, "ana", run);
    expect(status).toBe(200);
    expect(body).toMatchObject({ claimed_by: { user: "ana", name: "Ana" }, updated_at: run.updated_at });
    expect(await feed.frames.take((f) => f.type === "run" && f.run.claimed_by !== undefined)).toMatchObject({ run: { id: run.id, claimed_by: { user: "ana" } } });
    // A second click of the same user changes nothing.
    expect((await claim(ctx, "ana", run)).body.claimed_by).toEqual(body.claimed_by);
    expect((await ask(ctx, "bo", "DELETE", `/api/runs/${run.id}/claim`)).status).toBe(409);
    expect((await ask<Run>(ctx, "ana", "DELETE", `/api/runs/${run.id}/claim`)).body).not.toHaveProperty("claimed_by");
    expect(ctx.store.getRun(run.id)?.updated_at).toBe(run.updated_at);
  });

  it("two claims at the same moment give one owner; the other user takes over only the claim they saw", async () => {
    const ctx = await start();
    const run = await waiting(ctx);
    const answers = await Promise.all([claim(ctx, "ana", run), claim(ctx, "bo", run)]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    const owner = ctx.store.getRun(run.id)?.claimed_by?.user ?? "";
    const other = owner === "ana" ? "bo" : "ana";
    expect(answers.find((a) => a.status === 409)?.body.error).toContain(`(user ${owner}) is looking at this run`);
    expect((await claim(ctx, other, run, { take_over: other })).status).toBe(409);
    expect((await claim(ctx, other, run, { take_over: owner })).body.claimed_by?.user).toBe(other);
  });

  it("needs a user and a run that waits: not the shared login, also not with a name in the body", async () => {
    const ctx = await start();
    const run = await waiting(ctx);
    expect(await claim(ctx, "shared", run, { name: "Ana", user: "ana" })).toMatchObject({ status: 403, body: { error: expect.stringContaining("only a user") } });
    expect(ctx.store.getRun(run.id)).not.toHaveProperty("claimed_by");
    expect((await claim(ctx, "ana", await startRun(ctx, "ana"))).status).toBe(409);
    expect((await ask(ctx, "ana", "POST", "/api/runs/none/claim", {})).status).toBe(404);
    const off = await createServer({ auth: { mode: "off" }, dbPath: ":memory:" });
    undo.push(() => off.close());
    expect((await api(off.url, "POST", "/api/runs/none/claim", {})).status).toBe(403);
  });

  it("ends with the evaluation, also when the run still waits for its runner, and when the run works again", async () => {
    const ctx = await start();
    const fake = await runner(ctx);
    const run = await waiting(ctx);
    await claim(ctx, "ana", run);
    await ask(ctx, "bo", "POST", `/api/runs/${run.id}/evaluate`, { decision: "discard" });
    await fake.command("run.stop");
    const discarded = ctx.store.getRun(run.id);
    expect(discarded?.state).toBe("needs_attention");
    expect(discarded).not.toHaveProperty("claimed_by");

    const h = new Harness();
    addUser(h.store, "ana", "Ana");
    const id = toEvaluate(h);
    h.orchestrator.claim(id, as(ana), undefined);
    h.orchestrator.sendMessage(id, "again", as(ana));
    expect(h.store.getRun(id)?.state).toBe("running");
    expect(h.store.claimsOf("ana")).toEqual([]);
  });

  it("of a user who was disabled is not shown, open pages hear of it, and the name stays on what the user did", async () => {
    const dir = processFolder();
    const ctx = await start({ dbPath: join(dir, "db.sqlite"), machineCheckMs: 50 });
    const run = await waiting(ctx);
    const mine = await startRun(ctx, "ana");
    await claim(ctx, "ana", run);
    const feed = await connectFeed(ctx.url, ctx.as.bo);
    undo.push(() => feed.ws.terminate());
    // As the command does it: on the users table only.
    const other = new Store(join(dir, "db.sqlite"));
    undo.push(() => other.close());
    other.disableUser("ana");
    expect(await feed.frames.take((f) => f.type === "run" && f.run.id === run.id)).not.toMatchObject({ run: { claimed_by: expect.anything() } });
    expect((await ask<Run[]>(ctx, "bo", "GET", "/api/runs")).body.find((r) => r.id === run.id)).not.toHaveProperty("claimed_by");
    expect((await ask<Run>(ctx, "bo", "GET", `/api/runs/${mine.id}`)).body.started_by).toEqual(ANA);
    expect((await claim(ctx, "bo", run)).body.claimed_by?.user).toBe("bo");
  });

  it("is refused when its login ended", async () => {
    const server = await startProcess();
    const token = /brt_user_[\w-]+/.exec(command(server.env, "user", "add", "ana", "Ana").text)?.[0] ?? "";
    const cookie = await login(server.url, token);
    const run = (await api<Run>(server.url, "POST", "/api/runs", { kind: "prompt", repo: "r", prompt: "p" }, cookie)).body;
    command(server.env, "user", "disable", "ana");
    expect((await api(server.url, "POST", `/api/runs/${run.id}/claim`, {}, cookie)).status).toBe(401);
  });
});

describe("the memory log", () => {
  it("has the user id in a field of its own, and `actor` keeps its values", async () => {
    const dir = processFolder();
    const path = join(dir, "db.sqlite");
    // The table as an older server made it, with one line.
    const before = new Store(path);
    before.close();
    const old = new DatabaseSync(path);
    old.exec("ALTER TABLE memory_log DROP COLUMN user_id");
    old.exec(`INSERT INTO memory_log (node_id, repo, workspace, action, at, actor, detail) VALUES (NULL, 'solar', NULL, 'enabled', '2026-12-01T00:00:00.000Z', 'person', '{}')`);
    old.close();
    const ctx = await start({ dbPath: path });
    for (const who of ["ana", "shared"]) expect((await ask(ctx, who, "POST", "/api/memory/nodes?repo=solar", { kind: "decision", title: `t ${who}`, body: "b", user: "bo", actor: "bo" })).status, who).toBeLessThan(500);
    await ask(ctx, "ana", "PUT", "/api/settings", { memory: { repos: { solar: { enabled: true } }, workspaces: {} } });
    await ask(ctx, "shared", "POST", "/api/memory/nodes?repo=solar", { kind: "decision", title: "t", body: "b" });
    const { entries } = (await ask<MemoryLogPage>(ctx, "bo", "GET", "/api/memory/log?repo=solar")).body;
    expect(entries.every((e) => e.actor === "person")).toBe(true);
    expect(entries.at(-1)).not.toHaveProperty("user");
    expect(new Set(entries.map((e) => e.user))).toEqual(new Set(["ana", undefined]));
    // An older server goes on writing.
    const older = new DatabaseSync(path);
    undo.push(() => older.close());
    older.exec(`INSERT INTO memory_log (node_id, repo, workspace, action, at, actor, detail) VALUES (NULL, 'solar', NULL, 'disabled', '2026-12-01T00:00:00.000Z', 'person', '{}')`);
  });
});
