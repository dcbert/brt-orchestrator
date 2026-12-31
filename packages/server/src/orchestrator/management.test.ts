import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer, get as httpGet, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NOTIFICATION_REASON_MAX, notifiedRun, PROTOCOL_VERSION, RunNotification, type Machine, type Project, type Run, type RunTemplate, type Settings, type StoredEvent } from "@brt/protocol";
import { httpNotifier, type Notifier } from "./orchestrator.ts";
import { createServer, type RunningServer, type ServerOptions } from "../http/server.ts";
import { Store, windowQuery } from "../store/store.ts";
import { api, connectFeed, connectRunner, runnerEvent, type FakeRunner } from "../testing/test-support.ts";

const TOKEN = "test-token";
const CACHE = join(tmpdir(), "brt-tests", "management");
// Ports reserved for the tests of this file.

const servers: RunningServer[] = [];
const sockets: { close(): void }[] = [];
const dirs: string[] = [];
const hooks: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0)) socket.close();
  for (const server of servers.splice(0)) await server.close();
  for (const hook of hooks.splice(0)) {
    hook.closeAllConnections();
    await new Promise((resolve) => hook.close(resolve));
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(over: Partial<ServerOptions> = {}): Promise<RunningServer> {
  const server = await createServer({ auth: { mode: "off" }, runnerToken: TOKEN, dbPath: ":memory:", ...over });
  servers.push(server);
  return server;
}

const tempDb = (): string => {
  mkdirSync(CACHE, { recursive: true });
  const dir = mkdtempSync(join(CACHE, "management-"));
  dirs.push(dir);
  return join(dir, "orchestrator.sqlite");
};

async function runner(url: string, hello: Parameters<typeof connectRunner>[2] = {}): Promise<FakeRunner> {
  const r = await connectRunner(url, TOKEN, { repos: ["solar"], capacity: 1, ...hello });
  sockets.push(r.ws);
  return r;
}

async function createRun(url: string, body: Record<string, unknown> = {}): Promise<Run> {
  const res = await api<Run>(url, "POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "p", ...body });
  expect(res.status).toBe(201);
  return res.body;
}

const getRun = async (url: string, id: string): Promise<Run> => (await api<Run>(url, "GET", `/api/runs/${id}`)).body;

async function waitFor<T>(read: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// Answers run.start of the runner and sends the events that end the run.
async function startOn(r: FakeRunner, machineId: string): Promise<string> {
  const command = await r.command("run.start");
  r.send({ type: "command.result", command_id: command.command_id, ok: true });
  const runId = command.command.run_id;
  r.send({ type: "events", events: [runnerEvent(runId, 0, { type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk" }, { machine_id: machineId })] });
  return runId;
}

function finish(r: FakeRunner, runId: string, machineId: string, seq = 1): void {
  r.send({ type: "events", events: [runnerEvent(runId, seq, { type: "session.ended", outcome: "stopped" }, { machine_id: machineId })] });
}

const SETTINGS: Settings = { version: 0, repo_limits: {}, templates: [] };

describe("priority", () => {
  it("places queued runs by priority, then by age", async () => {
    const { url } = await start();
    const r = await runner(url);
    const first = await createRun(url);
    const low = await createRun(url);
    const high = await createRun(url, { priority: 5 });
    expect(high.priority).toBe(5);
    expect(low.priority).toBe(0);
    const firstId = await startOn(r, "m1");
    expect(firstId).toBe(first.id);
    finish(r, first.id, "m1");
    expect(await startOn(r, "m1")).toBe(high.id);
    expect((await getRun(url, low.id)).queued_reason).toBe("machine m1 is busy (1 of 1 slot used)");
  });

  it("changes the priority only while the run waits in the queue without a machine", async () => {
    const { url } = await start();
    const r = await runner(url);
    const feed = await connectFeed(url);
    sockets.push(feed.ws);
    const placed = await createRun(url);
    const a = await createRun(url);
    const b = await createRun(url);

    const res = await api<Run>(url, "PATCH", `/api/runs/${b.id}`, { priority: 7 });
    expect(res).toMatchObject({ status: 200, body: { id: b.id, priority: 7, state: "queued" } });
    await feed.frames.take((f) => f.type === "run" && f.run.id === b.id && f.run.priority === 7);

    expect((await api(url, "PATCH", `/api/runs/${placed.id}`, { priority: 1 })).status).toBe(409);
    const runId = await startOn(r, "m1");
    await waitFor(() => getRun(url, runId), (x) => x.state === "running");
    expect((await api(url, "PATCH", `/api/runs/${runId}`, { priority: 1 })).status).toBe(409);
    await api(url, "POST", `/api/runs/${a.id}/stop`);
    expect((await api(url, "PATCH", `/api/runs/${a.id}`, { priority: 1 })).status).toBe(409);
    expect((await api(url, "PATCH", "/api/runs/nope", { priority: 1 })).status).toBe(404);
    expect((await api(url, "PATCH", `/api/runs/${b.id}`, { priority: 101 })).status).toBe(400);
    expect((await api(url, "PATCH", `/api/runs/${b.id}`, {})).status).toBe(400);

    finish(r, runId, "m1");
    expect(await startOn(r, "m1")).toBe(b.id);
  });
});

describe("limits", () => {
  it("changes the cost limit of a ticket run over HTTP and stores the change as an event", async () => {
    const { url } = await start();
    const ticket = await createRun(url, { kind: "ticket", ticket_number: 12, limits: { max_cost_usd: 1 } });
    const path = `/api/runs/${ticket.id}/cost-limit`;
    const res = await api<Run>(url, "POST", path, { max_cost_usd: 2.5 });
    expect(res).toMatchObject({ status: 200, body: { id: ticket.id, state: "queued", limits: { max_cost_usd: 2.5 } } });
    const events = (await api<StoredEvent[]>(url, "GET", `/api/runs/${ticket.id}/events`)).body.map((e) => e.envelope);
    expect(events.find((e) => e.event.type === "cost_limit.changed")).toMatchObject({ origin: "orchestrator", event: { from: 1, to: 2.5, spent: 0 } });

    expect((await api(url, "POST", path, { max_cost_usd: 0 })).status).toBe(400);
    expect(await api(url, "POST", path, { max_cost_usd: 10_001 })).toMatchObject({ status: 409, body: { error: "The limit can be at most $10000." } });
    expect((await api(url, "POST", "/api/runs", { kind: "ticket", repo: "solar", ticket_number: 13, limits: { max_cost_usd: 10_001 } })).status).toBe(400);
    expect((await api(url, "POST", path, {})).status).toBe(400);
    expect((await api(url, "GET", path)).status).toBe(405);
    expect((await api(url, "POST", "/api/runs/nope/cost-limit", { max_cost_usd: 2 })).status).toBe(404);
    const prompt = await createRun(url);
    expect(await api(url, "POST", `/api/runs/${prompt.id}/cost-limit`, { max_cost_usd: 2 })).toMatchObject({
      status: 409,
      body: { error: "Only a ticket run can change its cost limit." },
    });
  });

  it("uses the slot_limit of a machine and removes it with null", async () => {
    const { url } = await start();
    const r = await runner(url, { machine_id: "atlas", capacity: 4 });
    const patched = await api<Machine>(url, "PATCH", "/api/machines/atlas", { slot_limit: 1 });
    expect(patched.body).toMatchObject({ id: "atlas", capacity: 4, slot_limit: 1 });
    const a = await createRun(url);
    const b = await createRun(url);
    await r.command("run.start");
    expect((await getRun(url, b.id)).queued_reason).toBe("machine atlas is at its limit of 1 slot (set by a person; the runner offers 4)");
    expect((await getRun(url, a.id)).machine_id).toBe("atlas");

    const cleared = await api<Machine>(url, "PATCH", "/api/machines/atlas", { slot_limit: null });
    expect(cleared.body).not.toHaveProperty("slot_limit");
    expect((await r.command("run.start")).command.run_id).toBe(b.id);
    expect((await api(url, "PATCH", "/api/machines/atlas", { slot_limit: 0 })).status).toBe(400);
  });

  it("holds a repo to its limit over two machines, but never blocks a human action", async () => {
    const { url } = await start();
    const m1 = await runner(url, { machine_id: "m1" });
    const m2 = await runner(url, { machine_id: "m2" });
    expect((await api(url, "PUT", "/api/settings", { ...SETTINGS, repo_limits: { solar: 1 } })).status).toBe(200);

    const a = await createRun(url, { machine_id: "m1" });
    const b = await createRun(url, { machine_id: "m2" });
    const aId = await startOn(m1, "m1");
    expect(aId).toBe(a.id);
    expect((await getRun(url, b.id)).queued_reason).toBe("the repo solar is at its limit of 1 run");

    // A run that waits for the human holds no slot, so b may start.
    m1.send({ type: "events", events: [runnerEvent(a.id, 1, { type: "turn.ended", outcome: "success" }, { machine_id: "m1" })] });
    expect(await startOn(m2, "m2")).toBe(b.id);
    await waitFor(() => getRun(url, a.id), (x) => x.state === "to_evaluate");

    expect((await api(url, "POST", `/api/runs/${a.id}/messages`, { text: "go on" })).status).toBe(202);
    const send = await m1.command("session.send");
    m1.send({ type: "command.result", command_id: send.command_id, ok: true });
    await waitFor(() => getRun(url, a.id), (x) => x.state === "running");
    expect((await getRun(url, b.id)).state).toBe("running");

    const c = await createRun(url);
    expect(c.queued_reason).toBe("the repo solar is at its limit of 1 run");
    finish(m1, a.id, "m1", 2);
    await waitFor(() => getRun(url, c.id), (x) => x.queued_reason === "the repo solar is at its limit of 1 run" && x.machine_id === null);
    finish(m2, b.id, "m2");
    expect((await m1.command("run.start")).command.run_id).toBe(c.id);
  });

  it("holds a project to its slot limit, starts its next run when one ends, keeps the limit across a restart, and never blocks a human action", async () => {
    const dbPath = tempDb();
    const first = await createServer({ auth: { mode: "off" }, runnerToken: TOKEN, dbPath });
    const r = await runner(first.url, { machine_id: "m1", repos: ["solar", "web"], capacity: 4 });
    const alpha = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [] };
    const putProjects = async (url: string, projects: unknown[]) => {
      const version = (await api<Settings>(url, "GET", "/api/settings")).body.version;
      return api<Settings & { error?: string }>(url, "PUT", "/api/settings", { ...SETTINGS, version, projects });
    };
    expect((await putProjects(first.url, [{ ...alpha, slot_limit: 0 }])).body.error).toBe("projects: the project “Alpha”: its slot limit must be a whole number from 1 to 1000, or none.");
    expect((await putProjects(first.url, [{ ...alpha, slot_limit: 1001 }])).status).toBe(400);
    expect((await putProjects(first.url, [{ ...alpha, slot_limit: 1.5 }])).status).toBe(400);
    expect((await putProjects(first.url, [{ ...alpha, slot_limit: 1 }])).body.projects).toEqual([{ ...alpha, slot_limit: 1 }]);

    const a = await createRun(first.url);
    const b = await createRun(first.url);
    const other = await createRun(first.url, { repo: "web" });
    expect(await startOn(r, "m1")).toBe(a.id);
    expect(await startOn(r, "m1")).toBe(other.id);
    expect((await getRun(first.url, b.id)).queued_reason).toBe("the project Alpha is at its limit of 1 run");

    // A run that waits for the human holds no slot, so b starts; the human sends a back to work over the limit.
    r.send({ type: "events", events: [runnerEvent(a.id, 1, { type: "turn.ended", outcome: "success" }, { machine_id: "m1" })] });
    expect(await startOn(r, "m1")).toBe(b.id);
    await waitFor(() => getRun(first.url, a.id), (x) => x.state === "to_evaluate");
    expect((await api(first.url, "POST", `/api/runs/${a.id}/messages`, { text: "go on" })).status).toBe(202);
    const send = await r.command("session.send");
    r.send({ type: "command.result", command_id: send.command_id, ok: true });
    await waitFor(() => getRun(first.url, a.id), (x) => x.state === "running");

    // Two runs of Alpha work now: c waits until both are gone.
    const c = await createRun(first.url);
    expect(c.queued_reason).toBe("the project Alpha is at its limit of 1 run");
    // A page that does not know slot_limit keeps it. After a restart the counts come from the stored runs.
    expect((await putProjects(first.url, [alpha])).body.projects).toEqual([{ ...alpha, slot_limit: 1 }]);
    await first.close();

    const second = await start({ dbPath });
    const r2 = await runner(second.url, { machine_id: "m1", repos: ["solar", "web"], capacity: 4 });
    await waitFor(() => getRun(second.url, c.id), (x) => x.queued_reason === "the project Alpha is at its limit of 1 run");
    finish(r2, a.id, "m1", 3);
    await waitFor(() => getRun(second.url, a.id), (x) => x.state !== "running");
    expect((await getRun(second.url, c.id)).machine_id).toBeNull();
    finish(r2, b.id, "m1", 2);
    expect((await r2.command("run.start")).command.run_id).toBe(c.id);

    const d = await createRun(second.url);
    expect(d.queued_reason).toBe("the project Alpha is at its limit of 1 run");
    // A raised limit wakes d at once; null removes the limit.
    expect((await putProjects(second.url, [{ ...alpha, slot_limit: 2 }])).status).toBe(200);
    expect((await r2.command("run.start")).command.run_id).toBe(d.id);
    expect((await putProjects(second.url, [{ ...alpha, slot_limit: null }])).body.projects).toEqual([alpha]);
  });
});

describe("settings", () => {
  it("round-trips, validates, and goes to the feed", async () => {
    const { url } = await start();
    const feed = await connectFeed(url);
    sockets.push(feed.ws);
    const types = feed.frames.seen.map((f) => f.type);
    expect(types.slice(-2)).toEqual(["settings", "ready"]);
    expect(feed.frames.seen.find((f) => f.type === "settings")).toEqual({ type: "settings", settings: SETTINGS, auto_delivery_mode: "shadow" });
    expect(await api(url, "GET", "/api/settings")).toEqual({ status: 200, body: SETTINGS });

    for (const bad of [
      { webhook_url: "file:///etc/passwd" },
      { public_url: "ftp://x" },
      { repo_limits: { solar: 0 } },
      { templates: [{ id: "t", name: "", kind: "prompt", repo: "solar" }] },
      { templates: [{ id: "t", name: "t", kind: "terminal", repo: "solar" }] },
      { templates: [{ id: "t", name: "t", kind: "prompt", repo: "x".repeat(201) }] },
      { repo_limits: { ["x".repeat(201)]: 1 } },
    ]) {
      const res = await api<{ error: string }>(url, "PUT", "/api/settings", bad);
      expect(res.status).toBe(400);
      expect(res.body.error).not.toBe("");
    }

    const empty = await fetch(`${url}/api/settings`, { method: "PUT" });
    expect(empty.status).toBe(400);
    expect((await api(url, "GET", "/api/settings")).body).toEqual(SETTINGS);

    const next = {
      repo_limits: { solar: 2 },
      webhook_url: "http://hooks.example/brt",
      public_url: "http://orchestrator:7400",
      templates: [{ id: "t1", name: "Quick fix", kind: "ticket", repo: "solar", change_type: "fix", instructions: "Keep the API." }],
    };
    const put = await api<Settings>(url, "PUT", "/api/settings", next);
    expect(put.status).toBe(200);
    expect(put.body.templates[0]).toMatchObject({ id: "t1", labels: [], limits: {}, priority: 0, instructions: "Keep the API." });
    const tooLong = await api<{ error: string }>(url, "PUT", "/api/settings", { ...put.body, templates: [{ ...next.templates[0], instructions: "x".repeat(4001) }] });
    expect(tooLong).toEqual({ status: 400, body: { error: "The template “Quick fix”: its instructions are longer than 4000 characters." } });
    const costly = await api<{ error: string }>(url, "PUT", "/api/settings", { ...put.body, templates: [{ ...next.templates[0], limits: { max_cost_usd: 50_000 } }] });
    expect(costly).toEqual({ status: 400, body: { error: "The template “Quick fix”: The limit can be at most $10000." } });
    expect(put.body.webhook_url).toBe("http://hooks.example/****");
    const frame = await feed.frames.take((f) => f.type === "settings");
    expect(frame).toEqual({ type: "settings", settings: put.body, auto_delivery_mode: "shadow" });
    expect((await api(url, "GET", "/api/settings")).body).toEqual(put.body);

    // PUT replaces all, except a missing webhook_url, which keeps the stored one.
    expect(put.body.version).toBe(1);
    expect((await api(url, "PUT", "/api/settings", {})).body).toEqual({ ...SETTINGS, version: 2, webhook_url: "http://hooks.example/****" });
    expect((await api(url, "PUT", "/api/settings", { webhook_url: "" })).body).toEqual({ ...SETTINGS, version: 3 });
    expect((await api(url, "POST", "/api/settings", {})).status).toBe(405);
  });

  it("never shows the webhook URL, keeps it on a save of the masked value, and replaces or removes it", async () => {
    const sent: string[] = [];
    const { url } = await start({ notify: async (to) => void sent.push(to) });
    const tabA = await connectFeed(url);
    const tabB = await connectFeed(url);
    sockets.push(tabA.ws, tabB.ws);
    const secret = "https://eo1a2b3c.m.hooks.example:8443/brt/s3cret?token=t0k";
    const put = await api<Settings>(url, "PUT", "/api/settings", { webhook_url: secret, repo_limits: { solar: 1 } });
    expect(put.body.webhook_url).toBe("https://****.hooks.example:8443/****");
    for (const tab of [tabA, tabB]) {
      const frame = await tab.frames.take((f) => f.type === "settings");
      expect(JSON.stringify(frame)).not.toMatch(/s3cret|t0k|eo1a2b3c/);
    }
    expect(JSON.stringify((await api(url, "GET", "/api/settings")).body)).not.toMatch(/s3cret|t0k|eo1a2b3c/);

    // Tab A saves other fields with the masked value it shows: the URL stays.
    const fromA = await api<Settings>(url, "PUT", "/api/settings", { ...put.body, repo_limits: { solar: 2 } });
    expect(fromA.body).toMatchObject({ webhook_url: "https://****.hooks.example:8443/****", repo_limits: { solar: 2 } });
    // Tab B, from the copy after A's save, replaces the URL; then tab A saves again from that same old copy: refused.
    await api(url, "PUT", "/api/settings", { ...fromA.body, webhook_url: "http://other.example/new" });
    const late = await api<{ error: string }>(url, "PUT", "/api/settings", { ...fromA.body, repo_limits: { solar: 3 } });
    expect(late.status).toBe(409);
    // A script without a version is not checked: the masked value keeps the new URL.
    const script = await api<Settings>(url, "PUT", "/api/settings", { webhook_url: "http://hooks.example/****", repo_limits: { solar: 3 } });
    expect(script.body).toMatchObject({ webhook_url: "http://other.example/****", repo_limits: { solar: 3 } });

    const r = await runner(url);
    await createRun(url);
    const runId = await startOn(r, "m1");
    r.send({ type: "events", events: [runnerEvent(runId, 1, { type: "turn.ended", outcome: "success" })] });
    await waitFor(() => sent.length, (n) => n === 1);
    expect(sent).toEqual(["http://other.example/new"]);

    expect((await api(url, "PUT", "/api/settings", { webhook_url: "HTTPS://Other.Example/****/" })).body).toMatchObject({ webhook_url: "http://other.example/****" });
    const withUser = await api<{ error: string }>(url, "PUT", "/api/settings", { webhook_url: "https://user:pw@hooks.example/brt" });
    expect(withUser.status).toBe(400);
    expect(withUser.body.error).toContain("user name or password");
    expect((await api(url, "PUT", "/api/settings", { webhook_url: "" })).body).not.toHaveProperty("webhook_url");
  });

  it("loads a stored webhook URL with a password and logs its failure without the URL", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dbPath = tempDb();
    const store = new Store(dbPath);
    store.putSettings({ repo_limits: {}, templates: [], webhook_url: "http://user:s3cret@127.0.0.1:9/brt/t0k?k=v" });
    store.close();
    const { url } = await start({ dbPath, notify: httpNotifier() });
    expect((await api(url, "GET", "/api/settings")).body).toMatchObject({ webhook_url: "http://127.0.0.1:9/****" });
    const r = await runner(url);
    const run = await createRun(url);
    await startOn(r, "m1");
    r.send({ type: "events", events: [runnerEvent(run.id, 1, { type: "turn.ended", outcome: "success" })] });
    const warned = await waitFor(() => warn.mock.calls.map((call) => String(call[0])).filter((t) => t.includes("could not be sent")).map((t) => t.replace(/^\S+ \[(?:warn|error|info)\] (?:run=\S+ )?/, "")), (texts) => texts.length === 1);
    expect(warned[0]).toContain(`the notification of run ${run.id} (to_evaluate) to 127.0.0.1:9 could not be sent: `);
    expect(warned[0]).not.toMatch(/s3cret|t0k|user/);
  });

  it("keeps the settings across a restart", async () => {
    const dbPath = tempDb();
    const first = await createServer({ auth: { mode: "off" }, runnerToken: TOKEN, dbPath });
    await api(first.url, "PUT", "/api/settings", { repo_limits: { solar: 3 } });
    await first.close();
    const second = await start({ dbPath });
    expect((await api(second.url, "GET", "/api/settings")).body).toEqual({ ...SETTINGS, version: 1, repo_limits: { solar: 3 } });
  });

  it("refuses a save based on an old version with 409 and tells every tab the new version", async () => {
    const { url } = await start();
    const tabA = await connectFeed(url);
    const tabB = await connectFeed(url);
    sockets.push(tabA.ws, tabB.ws);
    const loaded = (await api<Settings>(url, "GET", "/api/settings")).body;
    expect(loaded.version).toBe(0);

    const saved = await api<Settings>(url, "PUT", "/api/settings", { ...loaded, repo_limits: { solar: 2 } });
    expect(saved.body.version).toBe(1);
    for (const tab of [tabA, tabB]) expect(await tab.frames.take((f) => f.type === "settings")).toEqual({ type: "settings", settings: saved.body, auto_delivery_mode: "shadow" });

    const stale = await api<{ error: string }>(url, "PUT", "/api/settings", { ...loaded, public_url: "http://o:7400" });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toContain("reload");
    expect((await api(url, "GET", "/api/settings")).body).toEqual(saved.body);

    const next = await api<Settings>(url, "PUT", "/api/settings", { ...saved.body, public_url: "http://o:7400" });
    expect(next.body).toMatchObject({ version: 2, repo_limits: { solar: 2 }, public_url: "http://o:7400" });
    expect((await api<Settings>(url, "PUT", "/api/settings", { repo_limits: {} })).body.version).toBe(3);
  });

  it("loads stored settings that are longer than the limits, saves them back, and leaves out a stored terminal template", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dbPath = tempDb();
    const store = new Store(dbPath);
    const long = "x".repeat(300);
    const prompt: RunTemplate = { id: "p", name: "p", kind: "prompt", repo: long, prompt: "y".repeat(30_000), labels: [], limits: {}, priority: 0 };
    const terminal: RunTemplate = { id: "t", name: "t", kind: "terminal", repo: "solar", labels: [], limits: {}, priority: 0 };
    const rich: RunTemplate = { id: "r", name: "rich", kind: "prompt", repo: "solar", labels: [], limits: { max_cost_usd: 50_000 }, priority: 0 };
    store.putSettings({ repo_limits: { [long]: 2 }, templates: [prompt, terminal, rich] });
    store.close();
    const { url } = await start({ dbPath });
    const loaded = await api<Settings>(url, "GET", "/api/settings");
    expect(loaded.body).toEqual({ version: 0, repo_limits: { [long]: 2 }, templates: [prompt, rich] });
    expect(warn.mock.calls.map((call) => String(call[0]).replace(/^\S+ \[(?:warn|error|info)\] (?:run=\S+ )?/, ""))).toContain('the stored templates of kind terminal are left out: "t"');

    const kept = await api<Settings>(url, "PUT", "/api/settings", { ...loaded.body, public_url: "http://o:7400" });
    expect(kept.status).toBe(200);
    expect(kept.body.templates).toEqual([prompt, rich]);
    const lowered = await api<Settings>(url, "PUT", "/api/settings", { ...kept.body, templates: [prompt, { ...rich, limits: { max_cost_usd: 20_000 } }] });
    expect(lowered.status).toBe(200);
    const raised = await api<{ error: string }>(url, "PUT", "/api/settings", { ...lowered.body, templates: [prompt, { ...rich, limits: { max_cost_usd: 30_000 } }] });
    expect(raised).toEqual({ status: 400, body: { error: "The template “rich”: The limit can be at most $20000." } });
    const changed = await api<{ error: string }>(url, "PUT", "/api/settings", { ...lowered.body, templates: [{ ...prompt, name: "long one" }, ...lowered.body.templates.slice(1)] });
    expect(changed).toEqual({ status: 400, body: { error: "The template “long one”: its prompt is longer than 20000 characters." } });
  });
});

describe("webhook", () => {
  it("notifies to_evaluate, needs_attention and failed of prompt runs, once each, and nothing else", async () => {
    const sent: RunNotification[] = [];
    const notify: Notifier = async (_url, n) => {
      sent.push(n);
    };
    const { url } = await start({ notify });
    const r = await runner(url, { capacity: 3 });
    await api(url, "PUT", "/api/settings", { webhook_url: "http://hooks.example/brt" });

    const a = await createRun(url, { prompt: "a private prompt" });
    const aId = await startOn(r, "m1");
    r.send({ type: "events", events: [runnerEvent(aId, 1, { type: "turn.ended", outcome: "success" })] });
    r.send({ type: "events", events: [runnerEvent(aId, 2, { type: "turn.ended", outcome: "success" })] });
    r.send({ type: "events", events: [runnerEvent(aId, 3, { type: "turn.ended", outcome: "max_turns" })] });
    r.send({ type: "events", events: [runnerEvent(aId, 4, { type: "session.ended", outcome: "error", reason: "boom" })] });
    await waitFor(() => getRun(url, a.id), (x) => x.state === "failed");

    const b = await createRun(url);
    const bId = await startOn(r, "m1");
    finish(r, bId, "m1");
    await waitFor(() => getRun(url, b.id), (x) => x.state === "discarded");
    await waitFor(() => sent.length, (n) => n >= 3);

    expect(sent.map((n) => [n.run.id, n.run.state, n.reason])).toEqual([
      [a.id, "to_evaluate", undefined],
      [a.id, "needs_attention", "turn ended with outcome max_turns"],
      [a.id, "failed", "boom"],
    ]);
    expect(sent[0]).not.toHaveProperty("url");
    expect(sent.every((n) => n.type === "run.state")).toBe(true);
    expect(Object.keys(sent[0]?.run ?? {}).sort()).toEqual(["id", "kind", "repo", "state", "updated_at"]);
    expect(sent.some((n) => "project" in n)).toBe(false);
    expect(JSON.stringify(sent)).not.toContain("a private prompt");
  });

  it("cuts a long reason", async () => {
    const sent: RunNotification[] = [];
    const { url } = await start({ notify: async (_url, n) => void sent.push(n) });
    const r = await runner(url);
    await api(url, "PUT", "/api/settings", { webhook_url: "http://hooks.example/brt" });
    await createRun(url);
    const id = await startOn(r, "m1");
    r.send({ type: "events", events: [runnerEvent(id, 1, { type: "session.ended", outcome: "error", reason: "x".repeat(500) })] });
    await waitFor(() => sent.length, (n) => n === 1);
    expect(sent[0]?.reason).toBe(`${"x".repeat(NOTIFICATION_REASON_MAX - 1)}…`);
    expect(RunNotification.safeParse(sent[0]).success).toBe(true);
  });

  it("names the project of the run with the projects of the moment it is sent, and none for Other", async () => {
    const sent: RunNotification[] = [];
    const { url } = await start({ notify: async (_url, n) => void sent.push(n) });
    const r = await runner(url);
    const alpha: Project = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [] };
    const beta: Project = { id: "beta-x1y2", name: "Beta", colour: "rose", repos: ["solar"], workspaces: [] };
    const putProjects = async (projects: Project[]) => {
      const version = (await api<Settings>(url, "GET", "/api/settings")).body.version;
      expect((await api(url, "PUT", "/api/settings", { repo_limits: {}, templates: [], webhook_url: "http://hooks.example/brt", version, projects })).status).toBe(200);
    };
    await putProjects([alpha, beta]);
    const run = await createRun(url, { project: beta.id });
    expect(run.project).toBe(beta.id);
    const id = await startOn(r, "m1");
    // Renamed after the run started: the name of now goes out.
    await putProjects([alpha, { ...beta, name: "Beta renamed" }]);
    r.send({ type: "events", events: [runnerEvent(id, 1, { type: "turn.ended", outcome: "success" })] });
    await waitFor(() => sent.length, (n) => n === 1);
    // Deleted: the stored id names no project now, so the run is derived again and is in Alpha.
    await putProjects([alpha]);
    r.send({ type: "events", events: [runnerEvent(id, 2, { type: "turn.ended", outcome: "max_turns" })] });
    await waitFor(() => sent.length, (n) => n === 2);
    // No project holds solar: the run is in Other.
    await putProjects([{ ...alpha, repos: ["web"] }]);
    r.send({ type: "events", events: [runnerEvent(id, 3, { type: "session.ended", outcome: "error", reason: "boom" })] });
    await waitFor(() => sent.length, (n) => n === 3);
    expect(sent.map((n) => [n.run.state, n.project])).toEqual([
      ["to_evaluate", { id: beta.id, name: "Beta renamed" }],
      ["needs_attention", { id: alpha.id, name: "Alpha" }],
      ["failed", undefined],
    ]);
    expect("project" in (sent[2] ?? {})).toBe(false);
    expect(sent.every((n) => RunNotification.safeParse(n).success)).toBe(true);
  });

  it("does not let a failed notification change the run", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { url } = await start({ notify: () => Promise.reject(new Error("connection refused")) });
    const r = await runner(url);
    await api(url, "PUT", "/api/settings", { webhook_url: "http://hooks.example/brt", public_url: "http://o:7400" });
    const run = await createRun(url);
    await startOn(r, "m1");
    r.send({ type: "events", events: [runnerEvent(run.id, 1, { type: "turn.ended", outcome: "success" })] });
    await waitFor(() => getRun(url, run.id), (x) => x.state === "to_evaluate");
    const warned = await waitFor(() => warn.mock.calls.map((call) => String(call[0])), (texts) => texts.some((t) => t.includes("connection refused")));
    expect(warned.filter((t) => t.includes("could not be sent")).map((t) => t.replace(/^\S+ \[(?:warn|error|info)\] (?:run=\S+ )?/, ""))).toEqual([`the notification of run ${run.id} (to_evaluate) to hooks.example could not be sent: connection refused`]);
    expect((await api(url, "POST", `/api/runs/${run.id}/messages`, { text: "more" })).status).toBe(202);
  });

  describe("over http", () => {
    type Hit = { path: string; body: string; type: string | undefined };
    async function hook(handle: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ hits: Hit[]; base: string }> {
      const hits: Hit[] = [];
      const server = createHttpServer((req, res) => {
        let body = "";
        req.on("data", (chunk: Buffer) => (body += chunk.toString()));
        req.on("end", () => {
          hits.push({ path: req.url ?? "", body, type: req.headers["content-type"] });
          // On Node 22.18 a kept connection to the hook of the test before outlives closeAllConnections, and fetch sends the next request there.
          res.setHeader("connection", "close");
          handle(req, res);
        });
      });
      hooks.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return { hits, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
    }
    const notification = { type: "run.state", run: { id: "r1" } } as unknown as RunNotification;

    it("posts the notification as JSON to a real server", async () => {
      const { hits, base } = await hook((_req, res) => res.writeHead(204).end());
      const { url } = await start();
      const r = await runner(url);
      await api(url, "PUT", "/api/settings", { webhook_url: `${base}/brt`, public_url: "http://o:7400/" });
      const run = await createRun(url);
      await startOn(r, "m1");
      r.send({ type: "events", events: [runnerEvent(run.id, 1, { type: "turn.ended", outcome: "success" })] });
      await waitFor(() => hits.length, (n) => n === 1);
      const hit = hits[0];
      expect(hit?.path).toBe("/brt");
      expect(hit?.type).toBe("application/json");
      expect(JSON.parse(hit?.body ?? "")).toMatchObject({ type: "run.state", run: { id: run.id, state: "to_evaluate" }, url: `http://o:7400/#/runs/${run.id}` });
    });

    it("adds the project; without it the bytes are the body of before, also for a name with quotes, markup and emoji", async () => {
      const { hits, base } = await hook((_req, res) => res.writeHead(204).end());
      const { url } = await start();
      const r = await runner(url);
      const odd: Project = { id: "odd-0001", name: 'Al"pha \\ </script><b>x</b> 🚀 é', colour: "blue", repos: ["solar"], workspaces: [] };
      expect((await api(url, "PUT", "/api/settings", { repo_limits: {}, templates: [], webhook_url: `${base}/brt`, public_url: "http://o:7400/", version: 0, projects: [odd] })).status).toBe(200);
      const created = await createRun(url);
      await startOn(r, "m1");
      r.send({ type: "events", events: [runnerEvent(created.id, 1, { type: "turn.ended", outcome: "success" })] });
      await waitFor(() => hits.length, (n) => n === 1);
      const raw = hits[0]?.body ?? "";
      const run = await getRun(url, created.id);
      // What a server without projects in the webhook sends for the same run.
      const before = JSON.stringify({ type: "run.state", run: notifiedRun(run), url: `http://o:7400/#/runs/${run.id}` });
      const field = `,"project":${JSON.stringify({ id: odd.id, name: odd.name })}`;
      expect(raw.replace(field, "")).toBe(before);
      const { project, ...rest } = JSON.parse(raw) as RunNotification;
      expect(JSON.stringify(rest)).toBe(before);
      expect(project).toEqual({ id: odd.id, name: odd.name });
      expect(raw).toContain(field);
      expect(raw).toContain('Al\\"pha \\\\ </script><b>x</b> 🚀 é');
      expect(RunNotification.safeParse(JSON.parse(raw)).success).toBe(true);
    });

    it("does not follow a redirect", async () => {
      const { hits, base } = await hook((req, res) => {
        if (req.url === "/brt") res.writeHead(307, { location: `${base}/elsewhere` }).end();
        else res.writeHead(204).end();
      });
      await expect(httpNotifier()(`${base}/brt`, notification)).rejects.toMatchObject({ cause: { message: "unexpected redirect" } });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(hits.map((h) => h.path)).toEqual(["/brt"]);
    });

    it("reaches a receiver that restarted since the last notification, once each", async () => {
      mkdirSync(CACHE, { recursive: true });
      const dir = mkdtempSync(join(CACHE, "receiver-"));
      dirs.push(dir);
      const hitsFile = join(dir, "hits");
      const script = `
        const { appendFileSync, renameSync, writeFileSync } = require("node:fs");
        const [hits, ready, port] = process.argv.slice(1);
        const server = require("node:http").createServer({ keepAliveTimeout: 60000 }, (req, res) => {
          let body = "";
          req.on("data", (chunk) => (body += chunk));
          req.on("end", () => {
            appendFileSync(hits, JSON.parse(body).run.id + " ");
            res.writeHead(204).end();
          });
        });
        server.listen(Number(port), "127.0.0.1", () => {
          writeFileSync(ready + ".tmp", String(server.address().port));
          renameSync(ready + ".tmp", ready);
        });
      `;
      const receivers: ChildProcess[] = [];
      // Blocks the event loop until the receiver listens, so this process has not yet seen the old connection close.
      const startReceiver = (port: number): number => {
        const ready = join(dir, `ready-${receivers.length}`);
        receivers.push(spawn(process.execPath, ["-e", script, hitsFile, ready, String(port)], { stdio: "ignore" }));
        for (let i = 0; i < 1000 && !existsSync(ready); i += 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        return Number(readFileSync(ready, "utf8"));
      };
      const named = (id: string) => ({ type: "run.state", run: { id } }) as unknown as RunNotification;
      const send = httpNotifier();
      try {
        const port = startReceiver(0);
        await send(`http://127.0.0.1:${port}/brt`, named("before"));
        // The server sends from the callback of a runner's frame. Only there does the request go out before the close is read.
        const { base } = await hook((_req, res) => res.writeHead(204).end());
        await new Promise<void>((resolve, reject) => {
          httpGet(base, (res) => {
            res.resume();
            receivers[0]?.kill("SIGKILL");
            startReceiver(port);
            send(`http://127.0.0.1:${port}/brt`, named("after")).then(resolve, reject);
          }).on("error", reject);
        });
        expect(readFileSync(hitsFile, "utf8")).toBe("before after ");
      } finally {
        for (const child of receivers) child.kill("SIGKILL");
      }
    }, 30_000);

    it("gives up after the timeout and fails on an error status", async () => {
      const { hits, base } = await hook((req, res) => {
        if (req.url === "/slow") return;
        res.writeHead(500).end("secret body");
      });
      const began = Date.now();
      await expect(httpNotifier(200)(`${base}/slow`, notification)).rejects.toThrow();
      expect(Date.now() - began).toBeLessThan(2000);
      await expect(httpNotifier()(`${base}/err`, notification)).rejects.toThrow("HTTP 500");
      await expect(httpNotifier()(`${base}/err`, notification)).rejects.not.toThrow("secret");
      expect(hits).toHaveLength(3);
    });
  });
});

describe("all events route", () => {
  it("pages over the events of all runs in cursor order and checks its parameters", async () => {
    const { url } = await start();
    await createRun(url);
    await createRun(url);
    await createRun(url);
    const all = await api<StoredEvent[]>(url, "GET", "/api/events");
    expect(all.status).toBe(200);
    expect(all.body).toHaveLength(3);
    expect(new Set(all.body.map((e) => e.envelope.run_id)).size).toBe(3);
    const cursors = all.body.map((e) => e.cursor);
    expect(cursors).toEqual([...cursors].sort((x, y) => x - y));

    const page = await api<StoredEvent[]>(url, "GET", "/api/events?limit=2");
    expect(page.body.map((e) => e.cursor)).toEqual(cursors.slice(0, 2));
    const rest = await api<StoredEvent[]>(url, "GET", `/api/events?after=${cursors[1]}&limit=2`);
    expect(rest.body.map((e) => e.cursor)).toEqual(cursors.slice(2));
    expect((await api<StoredEvent[]>(url, "GET", `/api/events?after=${cursors[2]}`)).body).toEqual([]);

    for (const query of ["limit=0", "limit=2001", "limit=x", "limit=1.5", "after=-1", "after=x"]) {
      expect((await api(url, "GET", `/api/events?${query}`)).status).toBe(400);
    }
    expect((await api(url, "GET", "/api/events?limit=2000")).status).toBe(200);
    expect((await api(url, "POST", "/api/events", {})).status).toBe(405);
  });

  describe("time window", () => {
    const seed = (): string => {
      const dbPath = tempDb();
      const store = new Store(dbPath);
      const at = (hour: number): string => `2026-03-01T${String(hour).padStart(2, "0")}:00:00.000Z`;
      const put = (run: string, seq: number, hour: number, event: Parameters<typeof runnerEvent>[2]): void => {
        store.appendEvent(runnerEvent(run, seq, event, { ts: at(hour) }));
      };
      put("old", 0, 1, { type: "log", level: "info", message: "first" });
      put("waiting", 0, 1, { type: "run.state_changed", state: "running" });
      put("waiting", 1, 2, { type: "stage.started", stage: "implement" });
      put("waiting", 2, 3, { type: "run.state_changed", state: "needs_attention", reason: "x" });
      put("done", 0, 1, { type: "run.state_changed", state: "running" });
      put("done", 1, 5, { type: "run.state_changed", state: "delivered" });
      put("early", 0, 2, { type: "run.state_changed", state: "running" });
      put("early", 1, 3, { type: "stage.started", stage: "implement" });
      put("early", 2, 4, { type: "log", level: "info", message: "noise" });
      put("early", 3, 10, { type: "stage.ended", stage: "implement", outcome: "passed" });
      put("late", 0, 11, { type: "run.state_changed", state: "queued" });
      put("late", 1, 12, { type: "log", level: "info", message: "last" });
      store.close();
      return dbPath;
    };
    const times = (list: StoredEvent[]): string[] => list.map((e) => e.envelope.ts.slice(11, 13));

    it("returns only the events inside since and until, inclusive, and pages by cursor", async () => {
      const { url } = await start({ dbPath: seed() });
      const win = await api<StoredEvent[]>(url, "GET", "/api/events?since=2026-03-01T03:00:00Z&until=2026-03-01T11:00:00Z");
      expect(win.status).toBe(200);
      expect(times(win.body)).toEqual(["03", "05", "03", "04", "10", "11"]);
      expect(times((await api<StoredEvent[]>(url, "GET", "/api/events?since=2026-03-01T11:00:00.000Z")).body)).toEqual(["11", "12"]);
      expect(times((await api<StoredEvent[]>(url, "GET", "/api/events?until=2026-03-01T02:00:00Z")).body)).toEqual(["01", "01", "02", "01", "02"]);
      const page = await api<StoredEvent[]>(url, "GET", `/api/events?since=2026-03-01T03:00:00Z&limit=2&after=${win.body[1]?.cursor}`);
      expect(times(page.body)).toEqual(["03", "04"]);
    });

    it("carries the state events of runs that have an event in the window when asked", async () => {
      const { url } = await start({ dbPath: seed() });
      const carried = await api<StoredEvent[]>(url, "GET", "/api/events?since=2026-03-01T10:00:00Z&carry=state");
      expect(carried.body.map((e) => `${e.envelope.run_id}:${e.envelope.event.type}`)).toEqual([
        "waiting:run.state_changed",
        "waiting:stage.started",
        "waiting:run.state_changed",
        "early:run.state_changed",
        "early:stage.started",
        "early:stage.ended",
        "late:run.state_changed",
        "late:log",
      ]);
      const plain = await api<StoredEvent[]>(url, "GET", "/api/events?since=2026-03-01T10:00:00Z");
      expect(times(plain.body)).toEqual(["10", "11", "12"]);
    });

    it("keeps the call without window parameters as it was", async () => {
      const { url } = await start({ dbPath: seed() });
      expect((await api<StoredEvent[]>(url, "GET", "/api/events")).body).toHaveLength(12);
    });

    it("refuses bad or reversed times and a carry without since", async () => {
      const { url } = await start();
      const bad = [
        "since=yesterday",
        "until=2026-13-01T00:00:00Z",
        "since=",
        "since=2026-03-01T12:00:00Z&until=2026-03-01T11:00:00Z",
        "carry=state",
        "carry=all&since=2026-03-01T12:00:00Z",
      ];
      for (const query of bad) {
        const res = await api<{ error: string }>(url, "GET", `/api/events?${query}`);
        expect(res.status, query).toBe(400);
        expect(res.body.error).toMatch(/since|until|carry/);
      }
      expect((await api(url, "GET", "/api/events?since=2026-03-01T12:00:00Z&until=2026-03-01T12:00:00Z")).status).toBe(200);
    });

    it("works out the carried run set once per load and keeps the pages equal to the statement without the cache", () => {
      const dbPath = seed();
      const store = new Store(dbPath);
      const raw = new DatabaseSync(dbPath);
      const window = { since: "2026-03-01T04:00:00.000Z", until: "2026-03-01T12:00:00.000Z", carry: true };
      const pages = (limit: number): string[] => {
        const out: string[] = [];
        for (let after = 0; ; ) {
          const page = store.allEventsInWindow(after, limit, window);
          if (page.length === 0) return out;
          out.push(...page.map((e) => e.cursor + ":" + e.envelope.run_id));
          after = page[page.length - 1]?.cursor ?? after;
        }
      };
      const reference = (limit: number): string[] => {
        const out: string[] = [];
        for (let after = 0; ; ) {
          const { sql, args } = windowQuery(after, limit, window);
          const rows = raw.prepare(sql).all(args) as { cursor: number; envelope: string }[];
          if (rows.length === 0) return out;
          out.push(...rows.map((r) => r.cursor + ":" + (JSON.parse(r.envelope) as { run_id: string }).run_id));
          after = rows[rows.length - 1]?.cursor ?? after;
        }
      };
      expect(pages(2)).toEqual(reference(2));
      expect(pages(2).length).toBeGreaterThan(3);
      expect(store.carriedRunsBuilds).toBe(1);
      const at = (hour: number): string => `2026-03-01T${String(hour).padStart(2, "0")}:00:00.000Z`;
      store.appendEvent(runnerEvent("fresh", 0, { type: "run.state_changed", state: "running" }, { ts: at(6) }));
      store.appendEvent(runnerEvent("fresh", 1, { type: "log", level: "info", message: "x" }, { ts: at(7) }));
      expect(pages(2)).toEqual(reference(2));
      expect(pages(500)).toEqual(reference(500));
      expect(store.carriedRunsBuilds).toBe(1);
      store.appendEvent(runnerEvent("backfill", 0, { type: "run.state_changed", state: "running" }, { ts: at(2) }));
      expect(pages(3)).toEqual(reference(3));
      expect(store.carriedRunsBuilds).toBe(2);
      store.appendEvent(runnerEvent("backfill", 1, { type: "run.state_changed", state: "delivered" }, { ts: at(3) }));
      expect(pages(3)).toEqual(reference(3));
      expect(store.carriedRunsBuilds).toBe(3);
      raw.close();
      store.close();
    });

    it("adds the run of a new in-window event, with its older events, to the carried set", () => {
      const dbPath = seed();
      const store = new Store(dbPath);
      const window = { since: "2026-03-01T06:00:00.000Z", carry: true };
      const at = (hour: number): string => `2026-03-01T${String(hour).padStart(2, "0")}:00:00.000Z`;
      const ids = (): string[] => store.allEventsInWindow(0, 500, window).map((e) => `${e.envelope.run_id}:${e.envelope.event.type}`);
      expect(ids()).not.toContain("done:run.state_changed");
      store.appendEvent(runnerEvent("done", 2, { type: "log", level: "info", message: "again" }, { ts: at(7) }));
      expect(ids()).toEqual(expect.arrayContaining(["done:run.state_changed", "done:log"]));
      expect(store.carriedRunsBuilds).toBe(1);
      store.close();
    });

    it("works the set out again when too many events came in since it was kept", () => {
      const store = new Store(seed(), { carriedCatchUpLimit: 2 });
      const window = { since: "2026-03-01T04:00:00.000Z", carry: true };
      const at = (hour: number): string => `2026-03-01T${String(hour).padStart(2, "0")}:00:00.000Z`;
      store.allEventsInWindow(0, 500, window);
      expect(store.carriedRunsBuilds).toBe(1);
      for (let seq = 10; seq < 12; seq += 1) store.appendEvent(runnerEvent("x", seq, { type: "log", level: "info", message: "m" }, { ts: at(6) }));
      store.allEventsInWindow(0, 500, window);
      expect(store.carriedRunsBuilds).toBe(1);
      for (let seq = 12; seq < 15; seq += 1) store.appendEvent(runnerEvent("y", seq, { type: "log", level: "info", message: "m" }, { ts: at(6) }));
      const after = store.allEventsInWindow(0, 500, window);
      expect(store.carriedRunsBuilds).toBe(2);
      expect(after.some((e) => e.envelope.run_id === "y")).toBe(true);
      store.close();
    });

    it("plans the production statement without a full scan of the events", () => {
      const db = new DatabaseSync(seed());
      for (const window of [
        { since: "2026-03-01T10:00:00.000Z" },
        { since: "2026-03-01T10:00:00.000Z", until: "2026-03-01T12:00:00.000Z", carry: true },
        { until: "2026-03-01T12:00:00.000Z" },
      ]) {
        for (const carried of window.carry === true ? [undefined, ["a", "b"]] : [undefined]) {
          const { sql, args } = windowQuery(0, 2000, window, carried);
          const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(args) as { detail: string }[]).map((row) => row.detail);
          const scans = plan.filter((d) => /^SCAN (events|e|l)\b/.test(d) && !d.includes("USING"));
          expect(scans, plan.join("\n")).toEqual([]);
          expect(plan.join("\n")).toContain("events_ts");
        }
      }
      db.close();
    });
  });

  it("cuts large patches as on the feed", async () => {
    const { url } = await start();
    const r = await runner(url);
    const run = await createRun(url);
    await startOn(r, "m1");
    const patch = "x".repeat(40 * 1024);
    r.send({
      type: "events",
      events: [runnerEvent(run.id, 1, { type: "diff.captured", round: 1, base_sha: "b", files: [], patch, truncated: false, tree: "t" })],
    });
    const events = await waitFor(
      async () => (await api<StoredEvent[]>(url, "GET", "/api/events")).body,
      (list) => list.some((e) => e.envelope.event.type === "diff.captured"),
    );
    const diff = events.find((e) => e.envelope.event.type === "diff.captured")?.envelope.event;
    expect(diff).toMatchObject({ truncated: true });
    expect(diff?.type === "diff.captured" && diff.patch.length).toBe(32 * 1024);
  });
});

// The schema of the store before slot_limit and settings existed.
const OLD_SCHEMA = `
CREATE TABLE runs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE events (
  cursor INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, origin TEXT NOT NULL, seq INTEGER NOT NULL,
  envelope TEXT NOT NULL, UNIQUE (run_id, origin, seq)
);
CREATE TABLE run_requests (run_id TEXT PRIMARY KEY, request TEXT NOT NULL);
CREATE TABLE machines (
  id TEXT PRIMARY KEY, created_at TEXT NOT NULL, labels TEXT NOT NULL, enabled INTEGER NOT NULL, draining INTEGER NOT NULL,
  token_hash TEXT
);
CREATE TABLE rejected_events (run_id TEXT NOT NULL, seq INTEGER NOT NULL, error TEXT NOT NULL, PRIMARY KEY (run_id, seq));
`;

describe("a database from before", () => {
  it("opens, lists old runs with priority 0 and stores a slot_limit", async () => {
    const dbPath = tempDb();
    const db = new DatabaseSync(dbPath);
    db.exec(OLD_SCHEMA);
    const at = "2026-12-01T10:00:00.000Z";
    const old = { id: "old-run", kind: "prompt", repo: "solar", prompt: "p", machine_id: "atlas", session_id: null, state: "to_evaluate", labels: [], limits: {}, created_at: at, updated_at: at };
    db.prepare("INSERT INTO runs (id, created_at, data) VALUES (?, ?, ?)").run(old.id, at, JSON.stringify(old));
    const envelope = { v: PROTOCOL_VERSION, origin: "orchestrator", machine_id: null, run_id: old.id, session_id: null, agent_id: null, seq: 0, ts: at, event: { type: "run.state_changed", state: "queued" } };
    db.prepare("INSERT INTO events (run_id, origin, seq, envelope) VALUES (?, ?, ?, ?)").run(old.id, "orchestrator", 0, JSON.stringify(envelope));
    db.prepare("INSERT INTO machines (id, created_at, labels, enabled, draining, token_hash) VALUES (?, ?, ?, ?, ?, ?)").run("atlas", at, "[]", 1, 0, null);
    db.close();

    const first = await createServer({ auth: { mode: "off" }, runnerToken: TOKEN, dbPath });
    const runs = await api<Run[]>(first.url, "GET", "/api/runs");
    expect(runs.body).toEqual([{ ...old, priority: 0 }]);
    expect((await api<StoredEvent[]>(first.url, "GET", "/api/events")).body).toHaveLength(1);
    expect((await api<Machine[]>(first.url, "GET", "/api/machines")).body[0]).not.toHaveProperty("slot_limit");
    expect((await api<Machine>(first.url, "PATCH", "/api/machines/atlas", { slot_limit: 2 })).body.slot_limit).toBe(2);
    expect((await api(first.url, "GET", "/api/settings")).body).toEqual(SETTINGS);
    await first.close();

    const second = await start({ dbPath });
    expect((await api<Machine[]>(second.url, "GET", "/api/machines")).body[0]?.slot_limit).toBe(2);
    expect((await api<Run[]>(second.url, "GET", "/api/runs")).body[0]?.priority).toBe(0);
  });

  it("shows a machine of a stored run that has no row, when the shared token is set", async () => {
    const dbPath = tempDb();
    const db = new DatabaseSync(dbPath);
    db.exec(OLD_SCHEMA);
    const at = "2026-12-01T10:00:00.000Z";
    const insert = db.prepare("INSERT INTO runs (id, created_at, data) VALUES (?, ?, ?)");
    for (const [id, machine] of [["r1", "ghost"], ["r2", "ghost"], ["r3", "atlas"], ["r4", null], ["r5", "done-box"]] as const) {
      insert.run(id, at, JSON.stringify({ id, kind: "prompt", repo: "solar", prompt: "p", machine_id: machine, session_id: null, state: id === "r5" ? "delivered" : "to_evaluate", labels: [], limits: {}, created_at: at, updated_at: at }));
    }
    db.prepare("INSERT INTO machines (id, created_at, labels, enabled, draining, token_hash) VALUES (?, ?, ?, ?, ?, ?)").run("atlas", at, '["gpu"]', 0, 1, "ab".repeat(32));
    db.close();

    const first = await createServer({ auth: { mode: "off" }, runnerToken: TOKEN, dbPath });
    const machines = (await api<Machine[]>(first.url, "GET", "/api/machines")).body;
    expect(machines.map((m) => m.id)).toEqual(["atlas", "done-box", "ghost"]);
    expect(machines[0]).toMatchObject({ id: "atlas", labels: ["gpu"], enabled: false, draining: true });
    expect(machines[2]).toMatchObject({ id: "ghost", online: false, enabled: true, draining: false, labels: [] });
    expect((await api<Run[]>(first.url, "GET", "/api/runs")).body).toHaveLength(5);
    await first.close();

    const checkDb = new DatabaseSync(dbPath);
    const row = checkDb.prepare("SELECT token_hash FROM machines WHERE id = 'ghost'").get() as { token_hash: string | null };
    expect(row.token_hash).toBeNull();
    checkDb.close();

    const second = await start({ dbPath });
    expect((await api<Machine[]>(second.url, "GET", "/api/machines")).body).toHaveLength(3);
    const ghost = await runner(second.url, { machine_id: "ghost" });
    expect(ghost.ws.readyState).toBe(1);
  });

  it("does not add a deleted machine back at the next start", async () => {
    const dbPath = tempDb();
    const db = new DatabaseSync(dbPath);
    db.exec(OLD_SCHEMA);
    const at = "2026-12-01T10:00:00.000Z";
    db.prepare("INSERT INTO runs (id, created_at, data) VALUES (?, ?, ?)").run("r1", at, JSON.stringify({ id: "r1", kind: "prompt", repo: "solar", prompt: "p", machine_id: "ghost", session_id: null, state: "delivered", labels: [], limits: {}, created_at: at, updated_at: at }));
    db.close();

    const first = await createServer({ auth: { mode: "off" }, runnerToken: TOKEN, dbPath });
    expect((await api<Machine[]>(first.url, "GET", "/api/machines")).body.map((m) => m.id)).toEqual(["ghost"]);
    expect((await api(first.url, "DELETE", "/api/machines/ghost")).status).toBe(204);
    await first.close();

    const second = await start({ dbPath });
    expect((await api<Machine[]>(second.url, "GET", "/api/machines")).body).toEqual([]);
  });

  it("adds no row without the shared token, so the machine can still be enrolled", async () => {
    const dbPath = tempDb();
    const db = new DatabaseSync(dbPath);
    db.exec(OLD_SCHEMA);
    const at = "2026-12-01T10:00:00.000Z";
    db.prepare("INSERT INTO runs (id, created_at, data) VALUES (?, ?, ?)").run("r1", at, JSON.stringify({ id: "r1", kind: "prompt", repo: "solar", prompt: "p", machine_id: "ghost", session_id: null, state: "to_evaluate", labels: [], limits: {}, created_at: at, updated_at: at }));
    db.close();

    const server = await createServer({ auth: { mode: "off" }, dbPath });
    servers.push(server);
    expect((await api<Machine[]>(server.url, "GET", "/api/machines")).body).toEqual([]);
    expect((await api(server.url, "POST", "/api/machines", { id: "ghost", labels: [] })).status).toBe(201);
  });
});
