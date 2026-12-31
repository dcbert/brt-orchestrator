import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { WebSocket } from "ws";
import { FEED_PATH, HUB_PATH, MAX_INSTRUCTIONS_LENGTH, PROTOCOL_VERSION, type Event, type EventEnvelope, type FeedServerFrame, type Machine, type Run, type RunStats, type StoredEvent } from "@brt/protocol";
import { DatabaseSync } from "node:sqlite";
import { createServer, type RunningServer, type ServerOptions } from "./server.ts";
import { Store } from "../store/store.ts";
import { api, connectFeed, connectRunner, openRunnerSocket, runnerEvent, type FakeRunner } from "../testing/test-support.ts";

const TOKEN = "test-token";
const servers: RunningServer[] = [];
const sockets: { close(): void }[] = [];

async function start(over: Partial<ServerOptions> = {}): Promise<RunningServer> {
  const server = await createServer({ auth: { mode: "off" }, runnerToken: TOKEN, dbPath: ":memory:", ...over });
  servers.push(server);
  return server;
}

async function runner(url: string, hello: Parameters<typeof connectRunner>[2] = {}): Promise<FakeRunner> {
  const r = await connectRunner(url, TOKEN, hello);
  sockets.push(r.ws);
  return r;
}

async function createRun(url: string, body: Record<string, unknown> = {}): Promise<Run> {
  const res = await api<Run>(url, "POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "list tests", ...body });
  expect(res.status).toBe(201);
  return res.body;
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const getRun = async (url: string, id: string): Promise<Run> => (await api<Run>(url, "GET", `/api/runs/${id}`)).body;
const getEvents = async (url: string, id: string, after = 0): Promise<StoredEvent[]> =>
  (await api<StoredEvent[]>(url, "GET", `/api/runs/${id}/events?after=${after}`)).body;
const runnerSeqs = (events: StoredEvent[]): number[] =>
  events.filter((e) => e.envelope.origin === "runner").map((e) => e.envelope.seq);
const states = (events: StoredEvent[]): string[] =>
  events.flatMap((e) => (e.envelope.event.type === "run.state_changed" ? [e.envelope.event.state] : []));

// The error of a real lock, not a copy of its fields.
function busyError(): unknown {
  const dir = mkdtempSync(join(tmpdir(), "brt-tests-busy-"));
  const path = join(dir, "db.sqlite");
  const store = new Store(path, { busyTimeoutMs: 1 });
  const other = new DatabaseSync(path);
  other.exec("BEGIN IMMEDIATE");
  try {
    store.transaction(() => undefined);
  } catch (error) {
    return error;
  } finally {
    other.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
  throw new Error("the lock did not hold");
}

const started = { type: "session.started", model: "claude-opus-5-5", cwd: "/w/solar", permission_mode: "dontAsk" } as const;
const assistant = (text: string) => ({ type: "message.assistant", text }) as const;
const turnSuccess = {
  type: "turn.ended",
  outcome: "success",
  usage: { input_tokens: 10, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.01 },
} as const;
const usageUpdated = {
  type: "usage.updated",
  usage: { input_tokens: 30, output_tokens: 25, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.02 },
} as const;

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const server of servers.splice(0)) await server.close();
});

describe("runner hub", () => {
  it.each([
    ["no token", null],
    ["a wrong token", "nope"],
  ])("rejects an upgrade with %s", async (_name, token) => {
    const { url } = await start();
    const ws = openRunnerSocket(url, token);
    ws.on("error", () => {});
    const status = await new Promise<number | undefined>((resolve) => {
      ws.on("unexpected-response", (req, res) => {
        resolve(res.statusCode);
        req.destroy();
      });
      ws.on("open", () => {
        resolve(undefined);
        ws.close();
      });
    });
    expect(status).toBe(401);
  });

  it("closes the connection on a protocol mismatch", async () => {
    const { url } = await start();
    const ws = openRunnerSocket(url, TOKEN);
    sockets.push(ws);
    await new Promise((resolve) => ws.once("open", resolve));
    const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
    ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION + 1, machine_id: "m1", hostname: "h", runner_version: "0", capacity: 1 }));
    expect(await closed).toBe(4001);
  });

  it("closes the connection when the first frame is not hello", async () => {
    const { url } = await start();
    const ws = openRunnerSocket(url, TOKEN);
    sockets.push(ws);
    await new Promise((resolve) => ws.once("open", resolve));
    const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
    ws.send(JSON.stringify({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [] }));
    expect(await closed).toBe(1008);
  });

  it("lists the machine and replaces an older connection of the same machine", async () => {
    const { url } = await start();
    const first = await runner(url);
    const second = await runner(url);
    expect((await first.closed).code).toBe(4000);
    const machines = await waitFor(
      () => api<Machine[]>(url, "GET", "/api/machines"),
      (res) => res.body[0]?.online === true,
    );
    expect(machines.body).toMatchObject([{ id: "m1", online: true, repos: ["solar"], capacity: 2 }]);
    second.ws.close();
    const offline = await waitFor(
      () => api<Machine[]>(url, "GET", "/api/machines"),
      (res) => res.body[0]?.online === false,
    );
    expect(offline.body[0]?.online).toBe(false);
  });

  it("does not close a runner whose heartbeats waited while the server itself was stopped", async () => {
    const server = await start({ heartbeatTimeoutMs: 400, heartbeatCheckMs: 100 });
    const runner = await connectRunner(server.url, TOKEN);
    const beat = () => runner.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [] });
    beat();
    // A busy disk, a suspended machine: no timer runs and no socket is read, and then all are due at once.
    const until = Date.now() + 700;
    while (Date.now() < until);
    const beats = setInterval(beat, 50);
    await new Promise((resolve) => setTimeout(resolve, 300));
    clearInterval(beats);
    expect(server.orchestrator.listMachines()[0]?.online).toBe(true);
    // A runner that really says nothing is still closed.
    expect(await runner.closed).toMatchObject({ code: 4003 });
  });

  it("does not close a runner after a suspend, during which only the wall clock went on", async () => {
    const server = await start({ heartbeatTimeoutMs: 5_000, heartbeatCheckMs: 600 });
    const runner = await connectRunner(server.url, TOKEN);
    const beat = () => runner.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [] });
    beat();
    await new Promise((resolve) => setTimeout(resolve, 150));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    onTestFinished(() => void vi.useRealTimers());
    // The next heartbeat is on its way when the machine wakes up.
    await new Promise((resolve) => setTimeout(resolve, 700));
    beat();
    const beats = setInterval(beat, 30);
    await new Promise((resolve) => setTimeout(resolve, 700));
    clearInterval(beats);
    expect(server.orchestrator.listMachines()[0]?.online).toBe(true);
  });

  it("marks a machine offline when heartbeats stop", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { url } = await start({ heartbeatTimeoutMs: 100, heartbeatCheckMs: 20 });
    const r = await runner(url);
    expect((await r.closed).code).toBe(4003);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z \[warn\] machine \S+ closed: no heartbeat for \d+ s/));
    warn.mockRestore();
    const machines = await api<Machine[]>(url, "GET", "/api/machines");
    expect(machines.body[0]?.online).toBe(false);
  });
});

function lanIPv4(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  return undefined;
}

// A client bound to a non-loopback address of this machine. The server then sees that address as the peer.
async function upgradeFrom(url: string, path: string, peer: string, headers: Record<string, string> = {}): Promise<number | undefined> {
  const ws = new WebSocket(`${url.replace(/^http/, "ws")}${path}`, { localAddress: peer, headers });
  sockets.push(ws);
  ws.on("error", () => {});
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no upgrade result from ${peer} ${path}`)), 3000);
    const done = (status: number | undefined) => {
      clearTimeout(timer);
      resolve(status);
    };
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      done(res.statusCode);
    });
    ws.on("open", () => done(undefined));
  });
}

describe("plaintext sockets", () => {
  const peer = lanIPv4();
  if (peer === undefined) console.warn("[server.test] skipping the plaintext socket tests: this machine has no non-loopback IPv4 address to connect from");

  it.skipIf(peer === undefined)("allows a loopback client, refuses a remote client, and allows that client with the opt-in", async () => {
    const from = peer ?? "127.0.0.1";
    const { url } = await start();
    expect(await upgradeFrom(url, FEED_PATH, "127.0.0.1")).toBeUndefined();
    expect(await upgradeFrom(url, FEED_PATH, from)).toBe(403);
    expect(await upgradeFrom(url, HUB_PATH, from)).toBe(403);

    const open = await start({ allowInsecureWs: true });
    expect(await upgradeFrom(open.url, FEED_PATH, from)).toBeUndefined();
    expect(await upgradeFrom(open.url, HUB_PATH, from)).toBe(401);
  });

  it.skipIf(peer === undefined)("allows a remote client when a trusted proxy says the connection is https", async () => {
    const { url } = await start({ auth: { mode: "on", uiToken: "0123456789abcdef", trustProxy: true } });
    const from = peer ?? "127.0.0.1";
    expect(await upgradeFrom(url, FEED_PATH, from)).toBe(403);
    expect(await upgradeFrom(url, FEED_PATH, from, { "x-forwarded-proto": "https" })).toBe(401);
  });
});

describe("runs", () => {
  it("runs the happy path from create to to_evaluate and feeds it live", async () => {
    const { url } = await start();
    const r = await runner(url);
    const feed = await connectFeed(url);
    sockets.push(feed.ws);

    const run = await createRun(url);
    expect(run).toMatchObject({ state: "queued", machine_id: "m1", session_id: null, repo: "solar" });
    expect(run.queued_reason).toBeUndefined();
    const command = await r.command("run.start");
    expect(command.command).toMatchObject({ type: "run.start", kind: "prompt", run_id: run.id, repo: "solar", prompt: "list tests" });
    r.send({ type: "command.result", command_id: command.command_id, ok: true });

    feed.send({ type: "subscribe", run_id: run.id });
    r.send({
      type: "events",
      events: [
        runnerEvent(run.id, 0, started),
        runnerEvent(run.id, 1, assistant("There are 4 test files.")),
        runnerEvent(run.id, 2, usageUpdated),
        runnerEvent(run.id, 3, turnSuccess),
      ],
    });
    expect(await r.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: run.id, seq: 3 });

    const final = await waitFor(() => getRun(url, run.id), (x) => x.state === "to_evaluate");
    expect(final).toMatchObject({ state: "to_evaluate", session_id: "s1", usage: { output_tokens: 25 } });

    const stored = await getEvents(url, run.id);
    expect(stored.map((e) => [e.envelope.origin, e.envelope.event.type])).toEqual([
      ["orchestrator", "run.state_changed"],
      ["orchestrator", "log"],
      ["orchestrator", "run.state_changed"],
      ["runner", "session.started"],
      ["orchestrator", "run.state_changed"],
      ["runner", "message.assistant"],
      ["runner", "usage.updated"],
      ["runner", "turn.ended"],
      ["orchestrator", "run.state_changed"],
    ]);
    expect(states(stored)).toEqual(["queued", "preparing", "running", "to_evaluate"]);
    expect(stored.filter((e) => e.envelope.origin === "orchestrator").map((e) => e.envelope.seq)).toEqual([0, 1, 2, 3, 4]);

    const feedEvents: StoredEvent[] = [];
    while (feedEvents.length < stored.length) {
      const frame = await feed.frames.take<Extract<FeedServerFrame, { type: "event" }>>((f) => f.type === "event");
      feedEvents.push(frame.event);
    }
    expect(feedEvents).toEqual(stored);
    const runFrames = feed.frames.seen.flatMap((f) => (f.type === "run" ? [f.run.state] : []));
    // The second "running" frame carries the session total from usage.updated.
    expect(runFrames).toEqual(["queued", "queued", "preparing", "running", "running", "to_evaluate"]);

    const list = await api<Run[]>(url, "GET", "/api/runs");
    expect(list.body.map((x) => x.id)).toEqual([run.id]);
  });

  it("sends follow-up messages, interrupts and stops", async () => {
    const { url } = await start();
    const r = await runner(url);
    const run = await createRun(url);
    const startCmd = await r.command("run.start");
    r.send({ type: "command.result", command_id: startCmd.command_id, ok: true });

    expect((await api(url, "POST", `/api/runs/${run.id}/messages`, { text: "more" })).status).toBe(409);

    r.send({ type: "events", events: [runnerEvent(run.id, 0, started), runnerEvent(run.id, 1, turnSuccess)] });
    await waitFor(() => getRun(url, run.id), (x) => x.state === "to_evaluate");

    expect((await api(url, "POST", `/api/runs/${run.id}/messages`, { text: "" })).status).toBe(400);
    const sent = await api(url, "POST", `/api/runs/${run.id}/messages`, { text: "and the docs?" });
    expect(sent).toEqual({ status: 202, body: {} });
    const send = await r.command("session.send");
    expect(send.command).toEqual({ type: "session.send", run_id: run.id, session_id: "s1", text: "and the docs?" });
    r.send({ type: "command.result", command_id: send.command_id, ok: true });
    await waitFor(() => getRun(url, run.id), (x) => x.state === "running");

    expect((await api(url, "POST", `/api/runs/${run.id}/interrupt`)).status).toBe(202);
    expect((await r.command("session.interrupt")).command).toEqual({ type: "session.interrupt", run_id: run.id, session_id: "s1" });

    expect((await api(url, "POST", `/api/runs/${run.id}/stop`)).status).toBe(202);
    const stop = await r.command("run.stop");
    r.send({ type: "command.result", command_id: stop.command_id, ok: true });
    const stopped = await waitFor(() => getRun(url, run.id), (x) => x.state === "discarded");
    expect(stopped.state).toBe("discarded");
    expect((await api(url, "POST", `/api/runs/${run.id}/stop`)).status).toBe(409);
  });

  it("answers a request to comment again with the reason it is refused", async () => {
    const { url } = await start();
    const run = await createRun(url);
    expect(await api(url, "POST", `/api/runs/${run.id}/retry-comment`)).toEqual({ status: 409, body: { error: "Only a ticket run comments on its ticket." } });
    expect((await api(url, "POST", "/api/runs/nope/retry-comment")).status).toBe(404);
  });

  it("stops a session that starts after its run was marked failed", async () => {
    const { url } = await start({ commandTimeoutMs: 100 });
    const r = await runner(url);
    const run = await createRun(url);
    await r.command("run.start");
    await waitFor(() => getRun(url, run.id), (x) => x.state === "failed");

    r.send({ type: "events", events: [runnerEvent(run.id, 0, started)] });
    expect((await r.command("run.stop")).command).toEqual({ type: "run.stop", run_id: run.id });
    r.send({ type: "events", events: [runnerEvent(run.id, 1, assistant("late"))] });
    r.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [] });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(r.frames.seen.filter((f) => f.type === "command" && f.command.type === "run.stop")).toHaveLength(1);
    expect((await getRun(url, run.id)).state).toBe("failed");
  });

  it("stops an idle session of a run that was stopped while its machine was offline, once the machine reports it", async () => {
    const { url } = await start();
    const r1 = await runner(url);
    const run = await createRun(url);
    const startCmd = await r1.command("run.start");
    r1.send({ type: "command.result", command_id: startCmd.command_id, ok: true });
    r1.send({ type: "events", events: [runnerEvent(run.id, 0, started)] });
    await waitFor(() => getRun(url, run.id), (x) => x.state === "running");
    r1.ws.close();
    await waitFor(() => api<Machine[]>(url, "GET", "/api/machines"), (res) => res.body[0]?.online === false);
    expect((await api(url, "POST", `/api/runs/${run.id}/stop`)).status).toBe(202);
    expect((await getRun(url, run.id)).state).toBe("discarded");

    const r2 = await runner(url);
    r2.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [run.id] });
    expect((await r2.command("run.stop")).command).toEqual({ type: "run.stop", run_id: run.id });
    r2.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [run.id] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(r2.frames.seen.filter((f) => f.type === "command" && f.command.type === "run.stop")).toHaveLength(1);
    expect((await getRun(url, run.id)).state).toBe("discarded");
  });

  it("closes a run whose session ends without a user stop", async () => {
    const { url } = await start();
    const r = await runner(url);
    const run = await createRun(url);
    const startCmd = await r.command("run.start");
    r.send({ type: "command.result", command_id: startCmd.command_id, ok: true });
    r.send({
      type: "events",
      events: [
        runnerEvent(run.id, 0, started),
        runnerEvent(run.id, 1, { type: "session.ended", outcome: "stopped", reason: "runner shut down" }),
      ],
    });
    const closed = await waitFor(() => getRun(url, run.id), (x) => x.state === "discarded");
    expect(closed.state).toBe("discarded");
    expect((await getEvents(url, run.id)).at(-1)?.envelope.event).toMatchObject({ state: "discarded", reason: "runner shut down" });
  });

  it("fails a run that the runner no longer reports after the grace time", async () => {
    const { url } = await start({ lostRunGraceMs: 50 });
    const r = await runner(url);
    const run = await createRun(url);
    const startCmd = await r.command("run.start");
    r.send({ type: "command.result", command_id: startCmd.command_id, ok: true });
    r.send({ type: "events", events: [runnerEvent(run.id, 0, started)] });
    await waitFor(() => getRun(url, run.id), (x) => x.state === "running");

    r.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await getRun(url, run.id)).state).toBe("running");

    r.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [run.id] });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect((await getRun(url, run.id)).state).toBe("running");

    r.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [] });
    const lost = await waitFor(() => getRun(url, run.id), (x) => x.state === "failed");
    expect(lost.state).toBe("failed");
  });

  it("ends a run that had answered when its runner lost the session, and keeps the answer", async () => {
    const { url } = await start({ lostRunGraceMs: 0 });
    const r = await runner(url);
    const run = await createRun(url);
    const startCmd = await r.command("run.start");
    r.send({ type: "command.result", command_id: startCmd.command_id, ok: true });
    r.send({ type: "events", events: [runnerEvent(run.id, 0, started), runnerEvent(run.id, 1, { type: "message.assistant", text: "It is in cli.ts." }), runnerEvent(run.id, 2, { type: "turn.ended", outcome: "success" })] });
    await waitFor(() => getRun(url, run.id), (x) => x.state === "to_evaluate");
    await new Promise((resolve) => setTimeout(resolve, 5));
    r.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [] });
    await waitFor(() => getRun(url, run.id), (x) => x.state === "discarded");
    expect((await getEvents(url, run.id)).at(-1)?.envelope.event).toMatchObject({ state: "discarded", reason: expect.stringMatching(/no longer has this session\. The answer is still here$/) });
  });

  it("fails a run at once, with the cause, when the runner cannot read its event numbers", async () => {
    const { url } = await start({ lostRunGraceMs: 60_000 });
    const r = await runner(url);
    const run = await createRun(url);
    const startCmd = await r.command("run.start");
    r.send({ type: "command.result", command_id: startCmd.command_id, ok: true });
    r.send({ type: "events", events: [runnerEvent(run.id, 0, started)] });
    await waitFor(() => getRun(url, run.id), (x) => x.state === "running");
    r.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [], unreadable: [run.id, "unknown"] });
    await waitFor(() => getRun(url, run.id), (x) => x.state === "failed");
    expect((await getEvents(url, run.id)).at(-1)?.envelope.event).toMatchObject({ state: "failed", reason: expect.stringContaining("cannot read the event numbers of the run on its disk") });
  });

  it("fails the run when run.start is rejected or gets no result", async () => {
    const { url } = await start({ commandTimeoutMs: 100 });
    const r = await runner(url);
    const rejected = await createRun(url);
    const command = await r.command("run.start");
    r.send({ type: "command.result", command_id: command.command_id, ok: false, error: "repo not found" });
    const failed = await waitFor(() => getRun(url, rejected.id), (x) => x.state === "failed");
    expect(failed.state).toBe("failed");
    expect(failed.started_at).toBeUndefined();
    const events = await getEvents(url, rejected.id);
    expect(events.at(-1)?.envelope.event).toEqual({ type: "run.state_changed", state: "failed", reason: "repo not found" });

    const silent = await createRun(url);
    const timedOut = await waitFor(() => getRun(url, silent.id), (x) => x.state === "failed");
    expect(timedOut.state).toBe("failed");
    expect(states(await getEvents(url, silent.id))).toEqual(["queued", "failed"]);
  });

  it("queues a run that no machine can take and answers 409 only for an unknown pinned machine", async () => {
    const { url } = await start();
    const none = await createRun(url);
    expect(none).toMatchObject({ state: "queued", machine_id: null, queued_reason: "no enrolled machine has the repo solar" });
    expect((await api(url, "POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "x", machine_id: "m9" })).status).toBe(409);

    const r = await runner(url, { capacity: 1 });
    await r.command("run.start");
    expect((await getRun(url, none.id)).machine_id).toBe("m1");
    const waiting = await createRun(url);
    expect(waiting).toMatchObject({ machine_id: null, queued_reason: "machine m1 is busy (1 of 1 slot used)" });

    r.ws.close();
    await waitFor(() => api<Machine[]>(url, "GET", "/api/machines"), (res) => res.body[0]?.online === false);
    expect((await api(url, "POST", `/api/runs/${none.id}/stop`)).status).toBe(202);
    expect((await getRun(url, none.id)).state).toBe("discarded");
  });

  it("answers the health route and applies the Host and Origin rules", async () => {
    const { url } = await start();
    expect(await api(url, "GET", "/api/health")).toEqual({ status: 200, body: { ok: true, protocol: PROTOCOL_VERSION } });
    expect((await fetch(`${url}/api/health`, { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await fetch(`${url}/api/health`, { method: "POST" })).status).not.toBe(200);
  });

  it("refuses requests that come from another web site", async () => {
    const { url } = await start();
    await runner(url);
    const body = JSON.stringify({ kind: "prompt", repo: "solar", prompt: "read .env" });
    const post = (headers: Record<string, string>) => fetch(`${url}/api/runs`, { method: "POST", body, headers });

    expect((await post({ "content-type": "application/json", origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ "content-type": "text/plain" })).status).toBe(415);
    expect((await fetch(`${url}/api/runs`, { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await api<Run[]>(url, "GET", "/api/runs")).body).toEqual([]);

    expect((await post({ "content-type": "application/json", origin: url })).status).toBe(201);
  });

  it("refuses a host name that is not allowed, which stops DNS rebinding", async () => {
    const { url, port } = await start();
    const status = (host: string) =>
      new Promise<number>((resolve, reject) => {
        httpRequest({ host: "127.0.0.1", port, path: "/api/runs", headers: { host } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
          .on("error", reject)
          .end();
      });
    expect(await status("evil.example")).toBe(403);
    expect(await status(`localhost:${port}`)).toBe(200);
    expect(url).toContain("127.0.0.1");
  });

  it.each([
    ["another site", { origin: "https://evil.example" }, 403],
    ["the same site", {}, undefined],
  ])("feed upgrade from %s", async (_name, headers, expected) => {
    const { url } = await start();
    const ws = new WebSocket(`${url.replace("http", "ws")}/api/feed`, { headers });
    sockets.push(ws);
    ws.on("error", () => {});
    const status = await new Promise<number | undefined>((resolve) => {
      ws.on("unexpected-response", (req, res) => {
        resolve(res.statusCode);
        req.destroy();
      });
      ws.on("open", () => resolve(undefined));
    });
    expect(status).toBe(expected);
  });

  it("answers the evidence and evaluate routes of ticket runs, and refuses them for prompt runs", async () => {
    const { url } = await start();
    const ticket = await api<Run>(url, "POST", "/api/runs", { kind: "ticket", repo: "solar", ticket_number: 12, change_type: "fix" });
    expect(ticket).toMatchObject({ status: 201, body: { kind: "ticket", ticket: { number: 12 }, change_type: "fix", state: "queued" } });
    const evidence = await api(url, "GET", `/api/runs/${ticket.body.id}/evidence`);
    expect(evidence).toMatchObject({ status: 200, body: { run_id: ticket.body.id, gates_configured: false, gates_passed: false } });
    expect((await api(url, "POST", `/api/runs/${ticket.body.id}/evaluate`, { decision: "request_changes" })).status).toBe(400);
    expect((await api(url, "POST", `/api/runs/${ticket.body.id}/evaluate`, { decision: "maybe" })).status).toBe(400);
    expect((await api(url, "POST", `/api/runs/${ticket.body.id}/evaluate`, { decision: "discard" })).status).toBe(409);

    const prompt = await createRun(url);
    expect((await api(url, "GET", `/api/runs/${prompt.id}/evidence`)).status).toBe(404);
    expect((await api(url, "POST", `/api/runs/${prompt.id}/evaluate`, { decision: "approve" })).status).toBe(409);
    expect((await api(url, "GET", "/api/runs/nope/evidence")).status).toBe(404);
  });

  it("takes answers to open decisions on a ticket run that waits for a person, and on no other", async () => {
    const { url } = await start();
    const ticket = await api<Run>(url, "POST", "/api/runs", { kind: "ticket", repo: "solar", ticket_number: 12, change_type: "fix" });
    const body = { report: 1, answers: [{ entry: 0, decision: "d", answer: "accept" }] };
    expect((await api(url, "POST", `/api/runs/${ticket.body.id}/answers`, { report: 1, answers: [] })).status).toBe(400);
    expect((await api(url, "POST", `/api/runs/${ticket.body.id}/answers`, body)).status).toBe(409);
    const prompt = await createRun(url);
    expect((await api(url, "POST", `/api/runs/${prompt.id}/answers`, body)).status).toBe(409);
    expect((await api(url, "POST", "/api/runs/nope/answers", body)).status).toBe(404);
  });

  it("answers the statistics of a run from its stored events, numbers only", async () => {
    const { url } = await start();
    const prompt = await createRun(url);
    const fresh = await api<RunStats>(url, "GET", `/api/runs/${prompt.id}/stats`);
    expect(fresh).toMatchObject({ status: 200, body: { stages: [], turns: 0, tools: [] } });
    expect((await api(url, "GET", "/api/runs/nope/stats")).status).toBe(404);
    expect((await api(url, "POST", `/api/runs/${prompt.id}/stats`)).status).toBe(405);
  });

  it("answers 405 with an Allow header for a known path with the wrong method", async () => {
    const { url } = await start();
    const raw = async (method: string, path: string, headers: Record<string, string> = {}) => {
      const res = await fetch(`${url}${path}`, { method, headers });
      const text = await res.text();
      return { status: res.status, allow: res.headers.get("allow"), body: text === "" ? null : (JSON.parse(text) as unknown) };
    };
    const refused = { error: "method not allowed" };
    const routes: [string, string][] = [
      ["/api/health", "GET"],
      ["/api/session", "GET"],
      ["/api/login", "POST"],
      ["/api/logout", "POST"],
      ["/api/machines", "GET, POST"],
      ["/api/machines/m1", "PATCH, DELETE"],
      ["/api/machines/m1/token", "POST"],
      ["/api/settings", "GET, PUT"],
      ["/api/events", "GET"],
      ["/api/runs", "GET, POST"],
      ["/api/runs/r1", "GET, PATCH"],
      ["/api/runs/r1/events", "GET"],
      ["/api/runs/r1/evidence", "GET"],
      ["/api/runs/r1/messages", "POST"],
      ["/api/runs/r1/interrupt", "POST"],
      ["/api/runs/r1/stop", "POST"],
      ["/api/runs/r1/evaluate", "POST"],
      ["/api/runs/r1/retry-comment", "POST"],
    ];
    for (const [path, allow] of routes) {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
        const answer = await raw(method, path);
        if (allow.split(", ").includes(method)) expect(answer.status, `${method} ${path}`).not.toBe(405);
        else expect(answer, `${method} ${path}`).toEqual({ status: 405, allow, body: refused });
      }
    }
    expect(await raw("GET", "/api/nothing")).toMatchObject({ status: 404, allow: null });
    expect(await raw("DELETE", "/api/runs/a/b/c")).toMatchObject({ status: 404, allow: null });
    expect(await raw("POST", "/api/runs/r1/nothing")).toMatchObject({ status: 404, allow: null });
    expect(await raw("DELETE", "/api/health", { origin: "https://evil.example" })).toMatchObject({ status: 403, allow: null });
  });

  it("validates input and returns ApiError", async () => {
    const { url } = await start();
    expect(await api(url, "POST", "/api/runs", { kind: "ticket" })).toEqual({ status: 400, body: { error: expect.any(String) } });
    const long = { kind: "ticket", repo: "solar", ticket_number: 12, instructions: "x".repeat(MAX_INSTRUCTIONS_LENGTH + 1) };
    expect((await api(url, "POST", "/api/runs", long)).status).toBe(400);
    for (const ticket of [{ ticket_number: 12, ticket_key: "PROJ-12" }, { ticket_key: "PROJ-12;id" }, { ticket_key: "proj-12" }]) {
      expect((await api(url, "POST", "/api/runs", { kind: "ticket", repo: "solar", ...ticket })).status).toBe(400);
    }
    const keyed = await api<Run>(url, "POST", "/api/runs", { kind: "ticket", repo: "solar", ticket_key: "PROJ-12" });
    expect(keyed).toMatchObject({ status: 201, body: { ticket: { key: "PROJ-12" } } });
    expect((await api(url, "GET", "/api/runs/nope")).status).toBe(404);
    expect((await api(url, "GET", "/api/runs/nope/events")).status).toBe(404);
    expect((await api(url, "GET", "/api/nothing")).status).toBe(404);
  });
});

describe("workspace runs", () => {
  it("creates a workspace run, never places it as a run on one repo, and places it on a machine with the workspace", async () => {
    const { url } = await start();
    const r = await runner(url, { repos: ["solar", "work"], capabilities: ["ticket"] });
    const numbered = await api<Run>(url, "POST", "/api/runs", { kind: "ticket", workspace: "work", repo: "solar", ticket_number: 12 });
    expect(numbered).toMatchObject({ status: 201, body: { workspace: "work", repo: "solar", ticket: { number: 12 }, state: "queued" } });
    const keyed = await api<Run>(url, "POST", "/api/runs", { kind: "ticket", workspace: "work", ticket_key: "PROJ-12" });
    expect(keyed).toMatchObject({ status: 201, body: { workspace: "work", repo: "work", ticket: { key: "PROJ-12" } } });
    expect((await api(url, "POST", "/api/runs", { kind: "ticket", workspace: "work", repo: "a/b", ticket_number: 12 })).status).toBe(400);

    const single = await createRun(url);
    expect((await r.command("run.start")).command).toMatchObject({ run_id: single.id });
    for (const id of [numbered.body.id, keyed.body.id]) {
      expect((await api<Run>(url, "GET", `/api/runs/${id}`)).body).toMatchObject({
        state: "queued",
        machine_id: null,
        queued_reason: "no machine that can do workspace runs has the workspace work",
      });
    }
    expect((await api<Run>(url, "GET", `/api/runs/${single.id}`)).body.machine_id).not.toBeNull();

    const keys = await runner(url, { machine_id: "m3", repos: ["solar"], capabilities: ["ticket", "ticket_key", "workspace"], workspace: "work" });
    const keyedStart = (await keys.command("run.start")).command;
    // The Jira worker has the workspace and a free slot, and leaves the issue number to the other one.
    expect((await api<Run>(url, "GET", `/api/runs/${numbered.body.id}`)).body).toMatchObject({ state: "queued", queued_reason: "no machine with the workspace work reads issue numbers; m3 is a Jira worker, so start the run with the ticket key, such as PROJ-123" });
    const w = await runner(url, { machine_id: "m2", repos: ["solar"], capabilities: ["ticket", "workspace"], workspace: "work" });
    const starts = [keyedStart, (await w.command("run.start")).command];
    expect(starts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ run_id: numbered.body.id, repo: "solar", ticket: { number: 12 }, workspace: "work" }),
        expect.objectContaining({ run_id: keyed.body.id, repo: "work", ticket: { key: "PROJ-12" }, workspace: "work" }),
      ]),
    );
    expect((await api<Machine[]>(url, "GET", "/api/machines")).body.find((m) => m.id === "m2")).toMatchObject({ workspace: "work" });
  });

  it("takes picked repos of a workspace run, refuses a repo no machine of the workspace has, and sends them only to a runner that can clone only them", async () => {
    const { url } = await start();
    const body = { kind: "ticket", workspace: "work", ticket_key: "PROJ-12" };
    // No machine of the workspace has reported its repos yet: the runner checks them.
    expect((await api(url, "POST", "/api/runs", { ...body, picked_repos: ["docs"] })).status).toBe(201);
    for (const picked of [[], ["web", "web"], ["../web"], ["a/b"]]) {
      expect((await api(url, "POST", "/api/runs", { ...body, picked_repos: picked })).status, JSON.stringify(picked)).toBe(400);
    }
    const old = await runner(url, { machine_id: "m2", repos: ["solar", "web"], capabilities: ["ticket", "ticket_key", "workspace"], workspace: "work" });
    const unknown = await api<{ error: string }>(url, "POST", "/api/runs", { ...body, picked_repos: ["web", "docs", "lib"] });
    expect(unknown).toMatchObject({ status: 400, body: { error: "no machine of the workspace work has the repos docs, lib" } });
    const picked = await api<Run>(url, "POST", "/api/runs", { ...body, picked_repos: ["web"] });
    expect(picked).toMatchObject({ status: 201, body: { workspace: "work", picked_repos: ["web"], state: "queued" } });
    const all = await api<Run>(url, "POST", "/api/runs", body);
    expect(all.body).not.toHaveProperty("picked_repos");
    // The old runner gets the run on every repo, and not the one with picked repos.
    const first = (await old.command("run.start")).command;
    expect(first).toMatchObject({ run_id: all.body.id });
    expect(first).not.toHaveProperty("picked_repos");
    expect((await api<Run>(url, "GET", `/api/runs/${picked.body.id}`)).body).toMatchObject({
      machine_id: null,
      queued_reason: "no machine that can do workspace runs with picked repos has the workspace work and the repos web",
    });
    const able = await runner(url, { machine_id: "m3", repos: ["solar", "web", "scratch"], workspace_repos: ["solar", "web"], capabilities: ["ticket", "ticket_key", "workspace", "workspace_pick"], workspace: "work" });
    expect((await able.command("run.start")).command).toMatchObject({ run_id: picked.body.id, workspace: "work", picked_repos: ["web"] });
    expect((await api<Machine[]>(url, "GET", "/api/machines")).body.find((m) => m.id === "m3")).toMatchObject({ workspace_repos: ["solar", "web"] });
    // scratch is a repo of m3 but not of its REPOS: its runner would refuse it. m2 is an older runner without
    // workspace_repos, so its repos (solar, web) count.
    const scratch = await api<{ error: string }>(url, "POST", "/api/runs", { ...body, picked_repos: ["solar", "scratch"] });
    expect(scratch).toMatchObject({ status: 400, body: { error: "no machine of the workspace work has the repo scratch" } });
  });
});

describe("events", () => {
  it("does not ack an event it could not store, closes the connection and goes on when the runner sends it again", async () => {
    const server = await start();
    const { url } = server;
    const r = await runner(url);
    const run = await createRun(url);
    const { store } = server.orchestrator;
    const append = store.appendEvent.bind(store);
    store.appendEvent = () => {
      throw busyError();
    };
    r.send({ type: "events", events: [runnerEvent(run.id, 0, started)] });
    expect(await r.closed).toMatchObject({ code: 1011 });
    store.appendEvent = append;
    expect(r.frames.seen.some((f) => f.type === "ack")).toBe(false);
    const again = await runner(url);
    again.send({ type: "events", events: [runnerEvent(run.id, 0, started)] });
    expect(await again.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: run.id, seq: 0 });
    expect((await getRun(url, run.id)).state).toBe("running");
  });

  // The store throws for this one event, once.
  const failOnce = (server: RunningServer, match: (event: EventEnvelope) => boolean): void => {
    const { store } = server.orchestrator;
    const append = store.appendEvent.bind(store);
    let failed = false;
    store.appendEvent = (envelope) => {
      if (failed || !match(envelope)) return append(envelope);
      failed = true;
      throw busyError();
    };
  };

  it("handles none of the frames that wait behind one it could not store, so the events keep their order", async () => {
    const server = await start();
    const { url } = server;
    const r = await runner(url);
    const run = await createRun(url);
    failOnce(server, (e) => e.seq === 1);
    const events = [runnerEvent(run.id, 0, started), ...["a", "b", "c"].map((text, i) => runnerEvent(run.id, i + 1, assistant(text)))];
    for (const event of events) r.send({ type: "events", events: [event] });
    expect(await r.closed).toMatchObject({ code: 1011 });
    expect(runnerSeqs(await getEvents(url, run.id))).toEqual([0]);
    const again = await runner(url);
    for (const event of events) again.send({ type: "events", events: [event] });
    await again.frames.take((f) => f.type === "ack" && f.seq === 3);
    expect(runnerSeqs(await getEvents(url, run.id))).toEqual([0, 1, 2, 3]);
  });

  it("a gate result that was not stored at first is not missing in the verdict of its round", async () => {
    const server = await start();
    const { url } = server;
    let r = await runner(url);
    const { id } = (await api<Run>(url, "POST", "/api/runs", { kind: "ticket", repo: "solar", ticket_number: 12 })).body;
    const sent: EventEnvelope[] = [];
    const emit = (event: Event, session_id: string | null = null): void => {
      const envelope = runnerEvent(id, sent.length, event, { session_id });
      sent.push(envelope);
      r.send({ type: "events", events: [envelope] });
    };
    const ok = async (type: string): Promise<void> => {
      const { command_id } = await r.command(type);
      r.send({ type: "command.result", command_id, ok: true });
    };
    const gate = (round: number): Event => ({ type: "gate.finished", gate_id: "test", round, required: true, status: "passed", exit_code: 0, duration_ms: 1, output_tail: "" });
    const start_ = await r.command("run.start");
    emit({ type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "b", labels: [], ticket_key: "GH" });
    emit({ type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "ba5e1234", fetched: true, branch: "feature/GH-12", forge: "github" });
    r.send({ type: "command.result", command_id: start_.command_id, ok: true });
    await ok("gates.run");
    emit(gate(0));
    emit({ type: "gates.finished", round: 0, configured: true });
    await ok("session.start");
    emit({ ...started, stage: "implement" }, "s1");
    emit({ type: "message.user", text: "p", source: "orchestrator" }, "s1");
    emit(assistant('Done.\n\n```json\n{"summary":"s","commit_subject":"add it","open_decisions":[]}\n```'), "s1");
    emit({ type: "turn.ended", outcome: "success" }, "s1");
    await ok("gates.run");
    failOnce(server, (e) => e.event.type === "gate.finished");
    emit({ type: "diff.captured", round: 1, base_sha: "ba5e1234", files: [{ path: "a.ts", status: "modified", added: 1, removed: 0, binary: false }], patch: "x", truncated: false, tree: "abc1234" });
    emit({ type: "gate.started", gate_id: "test", round: 1 });
    emit(gate(1));
    emit({ type: "gates.finished", round: 1, configured: true });
    expect(await r.closed).toMatchObject({ code: 1011 });
    r = await runner(url);
    for (const envelope of sent) r.send({ type: "events", events: [envelope] });
    await r.frames.take((f) => f.type === "ack" && f.seq === sent.length - 1);
    const verdicts = (await getEvents(url, id)).flatMap((e) => (e.envelope.event.type === "gates.verdict" ? [e.envelope.event] : []));
    expect(verdicts).toMatchObject([{ round: 1, passed: true }]);
    expect(verdicts[0]?.verdicts).toContainEqual(expect.objectContaining({ gate_id: "test", verdict: "passed" }));
  });

  it("a run whose step fails each time does not take its machine offline, now or at the next hello", async () => {
    const server = await start();
    const { url } = server;
    const r = await runner(url);
    const bad = await createRun(url);
    const good = await createRun(url);
    const { store } = server.orchestrator;
    const update = store.updateRun.bind(store);
    store.updateRun = (next) => {
      if (next.id === bad.id) throw new TypeError("a bug");
      update(next);
    };
    r.send({ type: "events", events: [runnerEvent(bad.id, 0, started)] });
    r.send({ type: "events", events: [runnerEvent(good.id, 0, started)] });
    expect(await r.frames.take((f) => f.type === "ack")).toMatchObject({ run_id: bad.id, seq: 0 });
    expect(await r.frames.take((f) => f.type === "ack")).toMatchObject({ run_id: good.id, seq: 0 });
    const again = await runner(url);
    again.send({ type: "events", events: [runnerEvent(good.id, 1, assistant("a"))] });
    expect(await again.frames.take((f) => f.type === "ack")).toMatchObject({ run_id: good.id, seq: 1 });
    expect((await api<Machine[]>(url, "GET", "/api/machines")).body[0]).toMatchObject({ online: true });
  });

  it("a hello that cannot be handled closes the connection and leaves the machine offline", async () => {
    const server = await start();
    const { url } = server;
    await runner(url);
    const { store } = server.orchestrator;
    const list = store.listRuns.bind(store);
    store.listRuns = () => {
      throw busyError();
    };
    const second = await runner(url);
    expect(await second.closed).toMatchObject({ code: 1011 });
    store.listRuns = list;
    expect((await api<Machine[]>(url, "GET", "/api/machines")).body[0]).toMatchObject({ id: "m1", online: false });
  });

  it("answers 503 with what to do when the database is locked, and an error in a timer does not end the server", async () => {
    const server = await start({ mergeCheckMs: 5, heartbeatCheckMs: 5 });
    const { url } = server;
    const { store } = server.orchestrator;
    const stop = store.stopAutoDelivery.bind(store);
    const list = store.listRuns.bind(store);
    store.stopAutoDelivery = () => {
      throw busyError();
    };
    const refused = await api<{ error: string }>(url, "POST", "/api/auto-delivery/stop", {});
    expect(refused.status).toBe(503);
    expect(refused.body.error).toMatch(/^automatic delivery may still be on: .*press Stop all again/);
    const insert = store.insertRun.bind(store);
    store.insertRun = () => {
      throw busyError();
    };
    const run = await api<{ error: string }>(url, "POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "x" });
    expect(run).toMatchObject({ status: 503, body: { error: expect.stringMatching(/locked by another program.*retry/) } });
    store.insertRun = insert;
    store.stopAutoDelivery = stop;
    let calls = 0;
    store.listRuns = () => {
      calls += 1;
      throw busyError();
    };
    await waitFor(() => Promise.resolve(calls), (n) => n > 2);
    store.listRuns = list;
    expect(calls).toBeGreaterThan(2);
    expect((await api(url, "POST", "/api/auto-delivery/stop", {})).status).toBe(200);
  });

  it("stores a duplicate events frame once and acks it again", async () => {
    const { url } = await start();
    const r = await runner(url);
    const run = await createRun(url);
    const frame = { type: "events", events: [runnerEvent(run.id, 0, started), runnerEvent(run.id, 1, assistant("a"))] } as const;
    r.send(frame);
    expect(await r.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: run.id, seq: 1 });
    r.send(frame);
    expect(await r.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: run.id, seq: 1 });
    expect(runnerSeqs(await getEvents(url, run.id))).toEqual([0, 1]);
  });

  it("does not ack past a gap", async () => {
    const { url } = await start();
    const r = await runner(url);
    const run = await createRun(url);
    r.send({ type: "events", events: [runnerEvent(run.id, 0, started), runnerEvent(run.id, 2, assistant("c"))] });
    expect(await r.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: run.id, seq: 0 });
    r.send({ type: "events", events: [runnerEvent(run.id, 1, assistant("b"))] });
    expect(await r.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: run.id, seq: 2 });
  });

  it("sends no ack while seq 0 is missing", async () => {
    const { url } = await start();
    const r = await runner(url);
    const run = await createRun(url);
    r.send({ type: "events", events: [runnerEvent(run.id, 1, assistant("b"))] });
    r.send({ type: "events", events: [runnerEvent(run.id, 0, started)] });
    expect(await r.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: run.id, seq: 1 });
  });

  it("replays only events after the cursor on subscribe, then streams new ones", async () => {
    const { url } = await start();
    const r = await runner(url);
    const run = await createRun(url);
    r.send({ type: "events", events: [runnerEvent(run.id, 0, started), runnerEvent(run.id, 1, assistant("a"))] });
    await r.frames.take((f) => f.type === "ack");
    const stored = await getEvents(url, run.id);
    const cut = stored.find((e) => e.envelope.event.type === "session.started")?.cursor ?? 0;

    const feed = await connectFeed(url);
    sockets.push(feed.ws);
    expect(feed.frames.seen.some((f) => f.type === "run" && f.run.id === run.id)).toBe(true);
    expect(feed.frames.seen.some((f) => f.type === "machine" && f.machine.id === "m1")).toBe(true);
    feed.send({ type: "subscribe", run_id: run.id, after: cut });
    r.send({ type: "events", events: [runnerEvent(run.id, 2, assistant("b"))] });
    await r.frames.take((f) => f.type === "ack");

    const expected = (await getEvents(url, run.id)).filter((e) => e.cursor > cut);
    const got: StoredEvent[] = [];
    while (got.length < expected.length) {
      got.push((await feed.frames.take<Extract<FeedServerFrame, { type: "event" }>>((f) => f.type === "event")).event);
    }
    expect(got).toEqual(expected);
    expect(got.map((e) => e.envelope.event.type)).toEqual(["run.state_changed", "message.assistant", "message.assistant"]);
  });

  it("answers an error frame for an unknown run or a bad frame", async () => {
    const { url } = await start();
    const feed = await connectFeed(url);
    sockets.push(feed.ws);
    feed.send({ type: "subscribe", run_id: "nope" });
    expect((await feed.frames.take((f) => f.type === "error")).type).toBe("error");
    feed.send({ type: "dance" });
    expect((await feed.frames.take((f) => f.type === "error")).type).toBe("error");
  });
});

describe("static web files", () => {
  it("serves index.html at / and for app routes, and files by path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-web-"));
    try {
      writeFileSync(join(dir, "index.html"), "<h1>brt</h1>");
      writeFileSync(join(dir, "app.js"), "console.log(1)");
      const { url } = await start({ webDist: dir });
      const root = await fetch(url + "/");
      expect([root.status, root.headers.get("content-type"), await root.text()]).toEqual([200, "text/html; charset=utf-8", "<h1>brt</h1>"]);
      expect(await (await fetch(url + "/runs/abc")).text()).toBe("<h1>brt</h1>");
      expect(await (await fetch(url + "/app.js")).text()).toBe("console.log(1)");
      expect((await fetch(url + "/missing.js")).status).toBe(404);
      expect((await fetch(url + "/..%2f..%2f..%2fetc%2fpasswd")).status).toBe(404);
    } finally {
      for (const server of servers.splice(0)) await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the headers of every answer", () => {
  it("allow no inline script, no frame and no other host", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-web-"));
    writeFileSync(join(dir, "index.html"), "<p>ok</p>");
    const { url } = await start({ webDist: dir });
    for (const path of ["/", "/missing.js", "/api/health", "/api/nothing", "/metrics"]) {
      const { headers } = await fetch(url + path);
      const policy = new Map((headers.get("content-security-policy") ?? "").split("; ").map((part) => [part.split(" ")[0], part.split(" ").slice(1).join(" ")]));
      expect([path, policy.get("default-src"), policy.get("script-src"), policy.get("frame-ancestors"), policy.get("connect-src")]).toEqual([path, "'self'", "'self'", "'none'", "'self'"]);
      expect(headers.get("content-security-policy-report-only")).toBeNull();
      expect([headers.get("x-frame-options"), headers.get("x-content-type-options"), headers.get("referrer-policy")]).toEqual(["DENY", "nosniff", "same-origin"]);
    }
    rmSync(dir, { recursive: true });
  });
});

describe("the build of the page", () => {
  it("is named in the ready frame as it is on the disk now, and only a file with a hash in its name is kept", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-web-"));
    const build = (id: string) => writeFileSync(join(dir, "index.html"), `<meta name="brt-build" content="${id}">`);
    build("one");
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "assets", "a-1234.js"), "1");
    const { url } = await start({ webDist: dir });
    const ready = async () => (await connectFeed(url)).frames.seen.find((f) => f.type === "ready");
    expect(await ready()).toEqual({ type: "ready", web_build: "one" });
    build("two");
    expect(await ready()).toEqual({ type: "ready", web_build: "two" });
    expect((await fetch(`${url}/runs/x`)).headers.get("cache-control")).toBe("no-cache");
    expect((await fetch(`${url}/assets/a-1234.js`)).headers.get("cache-control")).toContain("immutable");
    rmSync(dir, { recursive: true });
  });
});

describe("persistence", () => {
  it("answers 400 to a malformed path and keeps running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-web-"));
    writeFileSync(join(dir, "index.html"), "<p>ok</p>");
    const { url } = await start({ webDist: dir });
    expect((await fetch(`${url}/%E0%A4%A`)).status).toBe(400);
    expect((await fetch(`${url}/`)).status).toBe(200);
    rmSync(dir, { recursive: true });
  });

  it("keeps runs and events across a restart on a file database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-server-"));
    try {
      const dbPath = join(dir, "nested", "orchestrator.sqlite");
      const first = await createServer({ auth: { mode: "off" }, runnerToken: TOKEN, dbPath });
      const r = await connectRunner(first.url, TOKEN);
      const run = await createRun(first.url);
      r.send({ type: "events", events: [runnerEvent(run.id, 0, started), runnerEvent(run.id, 1, assistant("a"))] });
      await r.frames.take((f) => f.type === "ack");
      const before = await getEvents(first.url, run.id);
      r.ws.close();
      await first.close();

      const second = await createServer({ auth: { mode: "off" }, runnerToken: TOKEN, dbPath });
      servers.push(second);
      expect(await getRun(second.url, run.id)).toMatchObject({ id: run.id, state: "running", session_id: "s1" });
      expect(await getEvents(second.url, run.id)).toEqual(before);

      const again = await connectRunner(second.url, TOKEN);
      sockets.push(again.ws);
      again.send({ type: "events", events: [runnerEvent(run.id, 1, assistant("a")), runnerEvent(run.id, 2, assistant("b"))] });
      expect(await again.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: run.id, seq: 2 });
      expect(runnerSeqs(await getEvents(second.url, run.id))).toEqual([0, 1, 2]);
    } finally {
      for (const server of servers.splice(0)) await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps waits_since of a waiting run through a usage update and a restart, from the server's own event time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-server-"));
    try {
      const dbPath = join(dir, "orchestrator.sqlite");
      const first = await createServer({ auth: { mode: "off" }, runnerToken: TOKEN, dbPath });
      const r = await connectRunner(first.url, TOKEN);
      const run = await createRun(first.url);
      const startCmd = await r.command("run.start");
      r.send({ type: "command.result", command_id: startCmd.command_id, ok: true });
      const runnerTs = "2001-01-01T00:00:00.000Z";
      r.send({ type: "events", events: [runnerEvent(run.id, 0, started), runnerEvent(run.id, 1, turnSuccess, { ts: runnerTs })] });
      const waiting = await waitFor(() => getRun(first.url, run.id), (x) => x.state === "to_evaluate");
      const stateTs = (events: StoredEvent[]) => events.findLast((e) => e.envelope.event.type === "run.state_changed")?.envelope.ts;
      expect(waiting.waits_since).toBe(stateTs(await getEvents(first.url, run.id)));
      expect(waiting.waits_since).not.toBe(runnerTs);

      await new Promise((resolve) => setTimeout(resolve, 5));
      r.send({ type: "events", events: [runnerEvent(run.id, 2, usageUpdated)] });
      const used = await waitFor(() => getRun(first.url, run.id), (x) => x.usage?.output_tokens === 25);
      expect(used.updated_at).not.toBe(waiting.updated_at);
      expect(used).toMatchObject({ state: "to_evaluate", waits_since: waiting.waits_since });
      r.ws.close();
      await first.close();

      const second = await createServer({ auth: { mode: "off" }, runnerToken: TOKEN, dbPath });
      servers.push(second);
      expect((await getRun(second.url, run.id)).waits_since).toBe(waiting.waits_since);
      const again = await connectRunner(second.url, TOKEN);
      sockets.push(again.ws);
      await api(second.url, "POST", `/api/runs/${run.id}/messages`, { text: "and the docs?" });
      const send = await again.command("session.send");
      again.send({ type: "command.result", command_id: send.command_id, ok: true });
      const working = await waitFor(() => getRun(second.url, run.id), (x) => x.state === "running");
      expect(working.waits_since).toBeUndefined();

      again.send({ type: "events", events: [runnerEvent(run.id, 3, turnSuccess)] });
      const back = await waitFor(() => getRun(second.url, run.id), (x) => x.state === "to_evaluate");
      expect(back.waits_since).toBe(stateTs(await getEvents(second.url, run.id)));
      expect((back.waits_since ?? "") > (waiting.waits_since ?? "")).toBe(true);
    } finally {
      for (const server of servers.splice(0)) await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
