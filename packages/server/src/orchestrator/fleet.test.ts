import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { AT_CAPACITY, FEED_PATH, PROTOCOL_VERSION, runExistsError, type Event, type Machine, type MachineToken, type Run, type RunnerFrame, type ServerFrame, type StoredEvent } from "@brt/protocol";
import { Orchestrator, type RunnerConn } from "./orchestrator.ts";
import { createServer, type RunningServer, type ServerOptions } from "../http/server.ts";
import { Store } from "../store/store.ts";
import { api, connectFeed, connectRunner, openRunnerSocket, runnerEvent, type FakeRunner } from "../testing/test-support.ts";

const servers: RunningServer[] = [];
const sockets: { close(): void }[] = [];
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0)) socket.close();
  for (const server of servers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(over: Partial<ServerOptions> = {}): Promise<RunningServer> {
  const server = await createServer({ auth: { mode: "off" }, dbPath: ":memory:", ...over });
  servers.push(server);
  return server;
}

const tempDb = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "brt-fleet-"));
  dirs.push(dir);
  return join(dir, "orchestrator.sqlite");
};

async function enrol(url: string, id: string, labels: string[] = []): Promise<string> {
  const res = await api<MachineToken>(url, "POST", "/api/machines", { id, labels });
  expect(res.status).toBe(201);
  return res.body.token;
}

type Hello = Parameters<typeof connectRunner>[2];

async function runner(url: string, token: string, hello: Hello = {}): Promise<FakeRunner> {
  const r = await connectRunner(url, token, { repos: ["solar"], capacity: 1, ...hello });
  sockets.push(r.ws);
  r.ws.on("error", () => {});
  return r;
}

// Sends hello and waits for the server to close the connection.
async function refused(url: string, token: string, hello: Hello): Promise<{ code: number; reason: string }> {
  const ws = openRunnerSocket(url, token);
  sockets.push(ws);
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
  await new Promise((resolve) => ws.once("open", resolve));
  ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, hostname: "h", runner_version: "0", capacity: 1, ...hello }));
  return closed;
}

async function upgradeStatus(url: string, token: string): Promise<number | "open"> {
  const ws = openRunnerSocket(url, token);
  ws.on("error", () => {});
  return new Promise((resolve) => {
    ws.on("unexpected-response", (req, res) => {
      resolve(res.statusCode ?? 0);
      req.destroy();
    });
    ws.on("open", () => {
      resolve("open");
      ws.close();
    });
  });
}

async function waitFor<T>(read: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const createRun = async (url: string, body: Record<string, unknown> = {}): Promise<Run> => {
  const res = await api<Run>(url, "POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "p", ...body });
  expect(res.status).toBe(201);
  return res.body;
};
const getRun = async (url: string, id: string): Promise<Run> => (await api<Run>(url, "GET", `/api/runs/${id}`)).body;
const machines = async (url: string): Promise<Machine[]> => (await api<Machine[]>(url, "GET", "/api/machines")).body;
const machineOf = async (url: string, id: string): Promise<Machine | undefined> => (await machines(url)).find((m) => m.id === id);
const getEvents = async (url: string, id: string): Promise<StoredEvent[]> =>
  (await api<StoredEvent[]>(url, "GET", `/api/runs/${id}/events`)).body;
const runnerSeqs = (events: StoredEvent[]): number[] =>
  events.filter((e) => e.envelope.origin === "runner").map((e) => e.envelope.seq);

const started = { type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk" } as const;
const ended = { type: "session.ended", outcome: "stopped", reason: "done" } as const;

// Accepts run.start for the run and ends its session, so the run becomes final and frees the slot.
async function finish(r: FakeRunner, runId: string, machineId: string): Promise<void> {
  const command = await r.command("run.start");
  expect(command.command.run_id).toBe(runId);
  r.send({ type: "command.result", command_id: command.command_id, ok: true });
  r.send({
    type: "events",
    events: [runnerEvent(runId, 0, started, { machine_id: machineId }), runnerEvent(runId, 1, ended, { machine_id: machineId })],
  });
}

describe("enrolment", () => {
  it("shows the token once and stores only its hash", async () => {
    const dbPath = tempDb();
    const { url } = await start({ dbPath });
    const res = await api<MachineToken>(url, "POST", "/api/machines", { id: "w1", labels: ["gpu", "gpu"] });
    expect(res.status).toBe(201);
    expect(res.body.token).toMatch(/^brt_[\w-]{43}$/);
    expect(res.body.machine).toEqual({
      id: "w1",
      hostname: "",
      labels: ["gpu"],
      repos: [],
      capacity: 1,
      online: false,
      enabled: true,
      draining: false,
      last_seen: null,
      runner_version: "",
      capabilities: [],
      active_runs: [],
    });
    expect((await api(url, "POST", "/api/machines", { id: "w1" })).status).toBe(409);
    expect((await api(url, "POST", "/api/machines", { id: "bad id" })).status).toBe(400);

    const listed = await api(url, "GET", "/api/machines");
    expect(JSON.stringify(listed.body)).not.toContain(res.body.token);
    expect(listed.body).toEqual([res.body.machine]);

    const files = [dbPath, `${dbPath}-wal`].filter((path) => existsSync(path)).map((path) => readFileSync(path).toString("latin1"));
    const hash = createHash("sha256").update(res.body.token).digest("hex");
    expect(files.some((text) => text.includes(hash))).toBe(true);
    expect(files.some((text) => text.includes(res.body.token))).toBe(false);
  });

  it("joins enrolment labels and runner labels, and keeps an enrolled machine listed while offline", async () => {
    const { url } = await start();
    const token = await enrol(url, "w1", ["gpu"]);
    const r = await runner(url, token, { machine_id: "w1", labels: ["linux", "gpu"], hostname: "box" });
    expect(await machineOf(url, "w1")).toMatchObject({ labels: ["gpu", "linux"], online: true, hostname: "box", capacity: 1 });
    r.ws.close();
    const offline = await waitFor(() => machineOf(url, "w1"), (m) => m?.online === false);
    expect(offline).toMatchObject({ online: false, hostname: "box", repos: ["solar"] });
  });

  it("shows the last preflight of a runner, from its hello or a heartbeat, and keeps it over a reconnect", async () => {
    const { url } = await start();
    const token = await enrol(url, "w1");
    const first = { finished_at: "2026-12-15T10:00:00.000Z", duration_ms: 12, checks: [{ id: "git_identity", status: "failed", message: "no identity" }] };
    const r = await runner(url, token, { machine_id: "w1", preflight: first } as Hello);
    expect((await machineOf(url, "w1"))?.preflight).toEqual(first);
    const second = { finished_at: "2026-12-15T11:00:00.000Z", duration_ms: 9, checks: [{ id: "fetch", repo: "solar", status: "some-new-status", message: "m" }] };
    r.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [], preflight: second } as unknown as RunnerFrame);
    const updated = await waitFor(() => machineOf(url, "w1"), (m) => m?.preflight?.finished_at === second.finished_at);
    expect(updated?.preflight?.checks).toEqual([{ id: "fetch", repo: "solar", status: "warn", message: "m" }]);
    r.ws.close();
    await waitFor(() => machineOf(url, "w1"), (m) => m?.online === false);
    await runner(url, token, { machine_id: "w1" });
    expect((await machineOf(url, "w1"))?.preflight?.finished_at).toBe(second.finished_at);
  });

  it("shows what the gates doctor of a runner found, from its hello or a heartbeat, and nothing for an older runner", async () => {
    const { url } = await start();
    const token = await enrol(url, "w1");
    const off = { enabled: false, repos: [] };
    const on = { enabled: true, repos: [{ repo: "solar", state: "failed", failing_gates: ["unit"], finished_at: "2026-12-22T10:00:00.000Z" }] };
    const r = await runner(url, token, { machine_id: "w1", doctor: off } as Hello);
    expect((await machineOf(url, "w1"))?.doctor).toEqual(off);
    r.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [], doctor: on } as unknown as RunnerFrame);
    await waitFor(() => machineOf(url, "w1"), (m) => m?.doctor?.enabled === true);
    r.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: ["x"] } as unknown as RunnerFrame);
    const kept = await waitFor(() => machineOf(url, "w1"), (m) => m?.active_runs.includes("x") === true);
    expect(kept?.doctor).toEqual(on);
    await runner(url, token, { machine_id: "w1" } as Hello);
    expect((await machineOf(url, "w1"))?.doctor).toBeUndefined();
  });

  it("leaves an unchanged preflight out of the feed frame of a heartbeat, and sends it in a snapshot", async () => {
    const { url } = await start();
    const token = await enrol(url, "w1");
    const first = { finished_at: "2026-12-15T10:00:00.000Z", duration_ms: 12, checks: [{ id: "git_identity", status: "ok", message: "ok" }] };
    const r = await runner(url, token, { machine_id: "w1", preflight: first } as Hello);
    const feed = await connectFeed(url);
    sockets.push(feed.ws);
    const snapshot = feed.frames.seen.find((frame) => frame.type === "machine" && frame.machine.id === "w1");
    expect(snapshot).toMatchObject({ machine: { preflight: first } });
    expect(snapshot).not.toHaveProperty("preflight_unchanged");
    r.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [] });
    const beat = await feed.frames.take((frame) => frame.type === "machine");
    expect(beat).toMatchObject({ preflight_unchanged: true, machine: { id: "w1", online: true } });
    expect(beat.type === "machine" && beat.machine.preflight).toBeUndefined();
    const second = { ...first, finished_at: "2026-12-15T11:00:00.000Z" };
    r.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [], preflight: second });
    const changed = await feed.frames.take((frame) => frame.type === "machine");
    expect(changed).toMatchObject({ machine: { preflight: second } });
    expect(changed).not.toHaveProperty("preflight_unchanged");
    const later = await connectFeed(url);
    sockets.push(later.ws);
    expect(later.frames.seen.find((frame) => frame.type === "machine")).toMatchObject({ machine: { preflight: second } });
  });

  it("updates, refuses to delete a machine in use, then deletes it", async () => {
    const { url } = await start();
    const token = await enrol(url, "w1");
    expect((await api(url, "PATCH", "/api/machines/nope", { draining: true })).status).toBe(404);
    expect((await api(url, "PATCH", "/api/machines/w1", { enabled: "yes" })).status).toBe(400);
    const patched = await api<Machine>(url, "PATCH", "/api/machines/w1", { draining: true, labels: ["a", "b"] });
    expect(patched).toMatchObject({ status: 200, body: { draining: true, enabled: true, labels: ["a", "b"] } });

    const r = await runner(url, token, { machine_id: "w1" });
    const del = () => fetch(`${url}/api/machines/w1`, { method: "DELETE" });
    expect((await del()).status).toBe(409);
    r.ws.close();
    await waitFor(() => machineOf(url, "w1"), (m) => m?.online === false);

    const pinned = await createRun(url, { machine_id: "w1" });
    expect((await del()).status).toBe(409);
    expect((await api(url, "POST", `/api/runs/${pinned.id}/stop`)).status).toBe(202);
    const gone = await del();
    expect([gone.status, await gone.text()]).toEqual([204, ""]);
    expect(await machines(url)).toEqual([]);
    expect(await upgradeStatus(url, token)).toBe(401);
    expect((await fetch(`${url}/api/machines/w1`, { method: "DELETE" })).status).toBe(404);
  });

  it("sends a machine_removed frame to the feed and keeps the pinned machine on the run", async () => {
    const { url } = await start();
    await enrol(url, "w1");
    const pinned = await createRun(url, { machine_id: "w1" });
    expect(pinned.pinned_machine_id).toBe("w1");
    expect((await getRun(url, pinned.id)).pinned_machine_id).toBe("w1");
    expect((await createRun(url)).pinned_machine_id).toBeUndefined();
    const feed = await connectFeed(url);
    sockets.push(feed.ws);
    expect((await api(url, "POST", `/api/runs/${pinned.id}/stop`)).status).toBe(202);
    expect((await fetch(`${url}/api/machines/w1`, { method: "DELETE" })).status).toBe(204);
    expect(await feed.frames.take((f) => f.type === "machine_removed")).toEqual({ type: "machine_removed", id: "w1" });
  });

  it("sends a machine frame to the feed on enrolment", async () => {
    const { url } = await start();
    const feed = await connectFeed(url);
    sockets.push(feed.ws);
    await enrol(url, "w1");
    expect(await feed.frames.take((f) => f.type === "machine")).toMatchObject({ machine: { id: "w1", online: false } });
  });
});

describe("hub authentication", () => {
  it("refuses a hello for another machine than the token's", async () => {
    const { url } = await start();
    const token = await enrol(url, "w1");
    await enrol(url, "w2");
    expect(await refused(url, token, { machine_id: "w2" })).toEqual({
      code: 4004,
      reason: "this token belongs to machine w1, not w2",
    });
    expect((await machineOf(url, "w2"))?.online).toBe(false);
  });

  it("refuses an unknown token and a disabled machine, and closes a machine when it is disabled", async () => {
    const { url } = await start();
    const token = await enrol(url, "w1");
    expect(await upgradeStatus(url, "brt_unknown")).toBe(401);
    const r = await runner(url, token, { machine_id: "w1" });
    const res = await api<Machine>(url, "PATCH", "/api/machines/w1", { enabled: false });
    expect(res.body).toMatchObject({ enabled: false, online: false });
    expect(await r.closed).toEqual({ code: 4005, reason: "machine w1 is disabled" });
    expect(await upgradeStatus(url, token)).toBe(403);
    await api(url, "PATCH", "/api/machines/w1", { enabled: true });
    await runner(url, token, { machine_id: "w1" });
  });

  it("closes the connection of a rotated token and accepts only the new one", async () => {
    const { url } = await start();
    const old = await enrol(url, "w1");
    const r = await runner(url, old, { machine_id: "w1" });
    const rotated = await api<MachineToken>(url, "POST", "/api/machines/w1/token");
    expect(rotated.status).toBe(200);
    expect(rotated.body.token).not.toBe(old);
    expect(await r.closed).toEqual({ code: 4006, reason: "the token of machine w1 was replaced" });
    expect(await upgradeStatus(url, old)).toBe(401);
    await runner(url, rotated.body.token, { machine_id: "w1" });
    expect((await api(url, "POST", "/api/machines/nope/token")).status).toBe(404);
  });

  describe("dev shared token", () => {
    it("enrols a new machine on first connect, but not under the id of a machine with its own token", async () => {
      const { url } = await start({ runnerToken: "shared" });
      await runner(url, "shared", { machine_id: "dev1" });
      expect(await machineOf(url, "dev1")).toMatchObject({ enabled: true, draining: false, online: true });

      await enrol(url, "w1");
      expect(await refused(url, "shared", { machine_id: "w1" })).toEqual({
        code: 4004,
        reason: "machine w1 has its own token; the shared token is not accepted for it",
      });

      await api(url, "PATCH", "/api/machines/dev1", { enabled: false });
      expect((await refused(url, "shared", { machine_id: "dev1" })).code).toBe(4005);

      // After a rotation dev1 has its own token, so the shared one no longer works for it.
      await api(url, "PATCH", "/api/machines/dev1", { enabled: true });
      const own = await api<MachineToken>(url, "POST", "/api/machines/dev1/token");
      expect((await refused(url, "shared", { machine_id: "dev1" })).code).toBe(4004);
      await runner(url, own.body.token, { machine_id: "dev1" });
    });

    it("is refused when the server runs without it", async () => {
      const { url } = await start();
      expect(await upgradeStatus(url, "shared")).toBe(401);
    });
  });
});

describe("event ownership and validation", () => {
  it("stores events only for runs assigned to the machine, and acks the others", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { url } = await start();
    const ta = await enrol(url, "a");
    const tb = await enrol(url, "b");
    const a = await runner(url, ta, { machine_id: "a" });
    const b = await runner(url, tb, { machine_id: "b" });
    const run = await createRun(url, { machine_id: "a" });
    expect(run.machine_id).toBe("a");

    b.send({ type: "events", events: [runnerEvent(run.id, 0, started, { machine_id: "b" }), runnerEvent(run.id, 1, ended)] });
    expect(await b.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: run.id, seq: 1 });
    b.send({ type: "events", events: [runnerEvent(run.id, 2, ended)] });
    expect(await b.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: run.id, seq: 2 });
    b.send({ type: "events", events: [runnerEvent("nope", 4, started)] });
    expect(await b.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: "nope", seq: 4 });

    expect(runnerSeqs(await getEvents(url, run.id))).toEqual([]);
    expect((await getRun(url, run.id)).state).toBe("queued");
    expect(warn.mock.calls.map((call) => String(call[0]).replace(/^\S+ \[(?:warn|error|info)\] (?:run=\S+ )?/, ""))).toEqual([
      `dropped events of run ${run.id} from machine b: the run belongs to a`,
      "dropped events of run nope from machine b: the run is unknown",
    ]);

    a.send({ type: "events", events: [runnerEvent(run.id, 0, started, { machine_id: "a" })] });
    expect(await a.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: run.id, seq: 0 });
    expect(runnerSeqs(await getEvents(url, run.id))).toEqual([0]);
  });

  it("drops an event of a known type with a bad body, keeps the others and acks past it", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const dbPath = tempDb();
    const first = await createServer({ auth: { mode: "off" }, dbPath, runnerToken: "t" });
    const r = await connectRunner(first.url, "t", { machine_id: "m1" });
    const run = await createRun(first.url);
    r.send({
      type: "events",
      events: [
        runnerEvent(run.id, 0, started),
        { ...runnerEvent(run.id, 1, started), event: { type: "message.assistant", text: 42 } },
        runnerEvent(run.id, 2, { type: "message.assistant", text: "after" }),
      ],
    });
    expect(await r.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: run.id, seq: 2 });
    const events = await getEvents(first.url, run.id);
    expect(runnerSeqs(events)).toEqual([0, 2]);
    expect(events.some((e) => e.envelope.event.type === "log" && e.envelope.event.message.includes("seq 1 failed validation"))).toBe(true);
    expect(error).toHaveBeenCalledTimes(1);

    // The same bad event again changes nothing; the rejection survives a restart, so the ack does not fall back.
    r.send({ type: "events", events: [{ ...runnerEvent(run.id, 1, started), event: { type: "message.assistant" } }] });
    expect(await r.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: run.id, seq: 2 });
    expect(error).toHaveBeenCalledTimes(1);
    r.ws.close();
    await first.close();

    const second = await start({ dbPath, runnerToken: "t" });
    const again = await runner(second.url, "t", { machine_id: "m1", capacity: 2 });
    again.send({ type: "events", events: [runnerEvent(run.id, 3, { type: "message.assistant", text: "x" })] });
    expect(await again.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: run.id, seq: 3 });
  });

  it.each([
    ["an unknown event type", { type: "verify.finished" }, "bad frame: unknown event type verify.finished; upgrade the orchestrator"],
    ["an event that is not an object", "nope", "bad frame: event 1"],
  ])("closes the connection and stores nothing of a frame with %s", async (_name, badEvent, reason) => {
    const { url } = await start({ runnerToken: "t" });
    const r = await runner(url, "t", { machine_id: "m1" });
    const run = await createRun(url);
    r.send({ type: "events", events: [runnerEvent(run.id, 0, started), { ...runnerEvent(run.id, 1, started), event: badEvent }] });
    const closed = await r.closed;
    expect(closed.code).toBe(1008);
    expect(closed.reason.startsWith(reason)).toBe(true);
    expect(runnerSeqs(await getEvents(url, run.id))).toEqual([]);
  });

  it("refuses from a runner each event only the orchestrator may write, alone in its frame, and shows the browser none of it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { url } = await start({ runnerToken: "t" });
    const r = await runner(url, "t", { machine_id: "m1" });
    const run = await createRun(url);
    const feed = await connectFeed(url);
    sockets.push(feed.ws);
    feed.send({ type: "subscribe", run_id: run.id });
    const verdict: Event = { type: "gates.verdict", round: 1, passed: true, verdicts: [] };
    r.send({
      type: "events",
      events: [
        runnerEvent(run.id, 0, started),
        runnerEvent(run.id, 1, verdict),
        runnerEvent(run.id, 2, { type: "run.state_changed", state: "delivered", reason: "line\ninjected" }),
        runnerEvent(run.id, 3, { type: "message.assistant", text: "after" }, { machine_id: "other" }),
      ],
    });
    expect(await r.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: run.id, seq: 3 });
    const events = await getEvents(url, run.id);
    expect(runnerSeqs(events)).toEqual([0, 3]);
    expect(events.filter((e) => e.envelope.origin === "runner").map((e) => e.envelope.machine_id)).toEqual(["m1", "m1"]);
    expect((await getRun(url, run.id)).state).toBe("running");
    expect(events.filter((e) => e.envelope.event.type === "log" && e.envelope.event.level === "warn").map((e) => e.envelope)).toMatchObject([
      { origin: "orchestrator", event: { level: "warn", message: "runner event seq 1 was refused: a runner may not write gates.verdict" } },
      { origin: "orchestrator", event: { level: "warn", message: "runner event seq 2 was refused: a runner may not write run.state_changed" } },
    ]);
    const lines = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("refused"));
    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).not.toContain("injected");

    // A replay of a refused seq, now with an allowed type, stays refused; the same frame again logs nothing more.
    r.send({ type: "events", events: [runnerEvent(run.id, 1, { type: "message.assistant", text: "late" }), runnerEvent(run.id, 2, verdict)] });
    expect(await r.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: run.id, seq: 3 });
    expect(runnerSeqs(await getEvents(url, run.id))).toEqual([0, 3]);
    expect(warn.mock.calls.filter((call) => String(call[0]).includes("refused"))).toHaveLength(2);

    await feed.frames.take((f) => f.type === "event" && f.event.envelope.event.type === "message.assistant");
    const fed = feed.frames.seen.flatMap((f) => (f.type === "event" ? [f.event.envelope] : []));
    expect(fed.filter((e) => e.origin === "runner").map((e) => e.event.type)).toEqual(["session.started", "message.assistant"]);
    expect(fed.some((e) => e.event.type === "gates.verdict")).toBe(false);
  });

  it("ignores a command result from another machine than the one the command went to", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { url } = await start();
    const a = await runner(url, await enrol(url, "a"), { machine_id: "a" });
    const b = await runner(url, await enrol(url, "b"), { machine_id: "b" });
    const run = await createRun(url, { machine_id: "a" });
    const command = await a.command("run.start");
    b.send({ type: "command.result", command_id: command.command_id, ok: false, error: "forged" });
    await waitFor(() => warn.mock.calls.length, (n) => n > 0);
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain("ignored a command result from machine b: the command was sent to machine a");
    expect((await getRun(url, run.id)).state).toBe("queued");
    a.send({ type: "command.result", command_id: command.command_id, ok: true });
    expect((await waitFor(() => getRun(url, run.id), (r) => r.state === "preparing")).state).toBe("preparing");
  });

  it("closes a frame whose envelope is broken", async () => {
    const { url } = await start({ runnerToken: "t" });
    const r = await runner(url, "t", { machine_id: "m1" });
    const run = await createRun(url);
    r.send({ type: "events", events: [{ ...runnerEvent(run.id, 0, started), seq: "zero" }] });
    expect((await r.closed).code).toBe(1008);
  });
});

describe("queue", () => {
  it("places runs by capacity and labels, says why others wait, and moves on as runs finish", async () => {
    const { url } = await start();
    const a = await runner(url, await enrol(url, "a", ["linux"]), { machine_id: "a" });
    const b = await runner(url, await enrol(url, "b"), { machine_id: "b", labels: ["gpu"] });

    const r1 = await createRun(url);
    const r2 = await createRun(url);
    const r3 = await createRun(url);
    const r4 = await createRun(url, { labels: ["gpu"] });
    expect([r1.machine_id, r2.machine_id, r3.machine_id, r4.machine_id]).toEqual(["a", "b", null, null]);
    expect(r3.queued_reason).toBe("all machines with the repo solar are busy (2 of 2 slots used)");
    expect(r4.queued_reason).toBe("machine b is busy (1 of 1 slot used)");

    // r4 only fits on b, so r3 takes the slot a frees.
    await finish(a, r1.id, "a");
    const r3Placed = await waitFor(() => getRun(url, r3.id), (run) => run.machine_id !== null);
    expect(r3Placed.machine_id).toBe("a");
    expect(r3Placed.queued_reason).toBeUndefined();
    expect((await getRun(url, r4.id)).machine_id).toBeNull();

    await finish(b, r2.id, "b");
    expect((await waitFor(() => getRun(url, r4.id), (run) => run.machine_id !== null)).machine_id).toBe("b");
  });

  it("starts a second run while the only slot's run waits for the human, and queues it again when the runner is at capacity", async () => {
    const { url } = await start();
    const a = await runner(url, await enrol(url, "a"), { machine_id: "a" });
    const first = await createRun(url);
    const firstStart = await a.command("run.start");
    a.send({ type: "command.result", command_id: firstStart.command_id, ok: true });
    a.send({
      type: "events",
      events: [runnerEvent(first.id, 0, started, { machine_id: "a" }), runnerEvent(first.id, 1, { type: "turn.ended", outcome: "success" }, { machine_id: "a" })],
    });
    await waitFor(() => getRun(url, first.id), (run) => run.state === "to_evaluate");

    const second = await createRun(url);
    expect(second.machine_id).toBe("a");
    const refused = await a.command("run.start");
    expect(refused.command.run_id).toBe(second.id);
    a.send({ type: "command.result", command_id: refused.command_id, ok: false, error: "machine a is at capacity (1)", code: AT_CAPACITY });
    expect(await waitFor(() => getRun(url, second.id), (run) => run.machine_id === null)).toMatchObject({ state: "queued", machine_id: null });

    a.send({ type: "events", events: [runnerEvent(first.id, 2, ended, { machine_id: "a" })] });
    const again = await a.command("run.start");
    expect(again.command_id).toBe(refused.command_id);
    a.send({ type: "command.result", command_id: again.command_id, ok: true });
    expect((await waitFor(() => getRun(url, second.id), (run) => run.state === "preparing")).machine_id).toBe("a");
  });

  it("does not let an old run that cannot be placed block a young one", async () => {
    const { url } = await start();
    const a = await runner(url, await enrol(url, "a"), { machine_id: "a" });
    const busy = await createRun(url);
    const old = await createRun(url, { labels: ["nope"] });
    const young = await createRun(url);
    expect(old.queued_reason).toBe("no machine with the repo solar has the labels nope");
    expect(young.queued_reason).toBe("machine a is busy (1 of 1 slot used)");
    await finish(a, busy.id, "a");
    expect((await waitFor(() => getRun(url, young.id), (run) => run.machine_id !== null)).machine_id).toBe("a");
    expect(await getRun(url, old.id)).toMatchObject({ machine_id: null, queued_reason: "no machine with the repo solar has the labels nope" });
  });

  it("gives nothing to a draining machine and keeps a pinned run for its machine", async () => {
    const { url } = await start();
    const a = await runner(url, await enrol(url, "a"), { machine_id: "a" });
    const b = await runner(url, await enrol(url, "b"), { machine_id: "b" });
    await api(url, "PATCH", "/api/machines/a", { draining: true });
    const onB = await createRun(url);
    expect(onB.machine_id).toBe("b");
    const pinned = await createRun(url, { machine_id: "a" });
    expect(pinned.queued_reason).toBe("machine a is draining");
    const open = await createRun(url);
    expect(open.queued_reason).toBe("all available machines with the repo solar are busy (1 of 1 slot used); a is draining");

    const feed = await connectFeed(url);
    sockets.push(feed.ws);
    await api(url, "PATCH", "/api/machines/a", { draining: false });
    expect(await waitFor(() => getRun(url, pinned.id), (run) => run.machine_id !== null)).toMatchObject({ machine_id: "a" });
    // The open run is younger than the pinned one, so a's only slot went to the pinned run.
    expect((await getRun(url, open.id)).queued_reason).toBe("all machines with the repo solar are busy (2 of 2 slots used)");
    const frame = await feed.frames.take((f) => f.type === "run" && f.run.id === open.id);
    expect(frame).toMatchObject({ run: { queued_reason: "all machines with the repo solar are busy (2 of 2 slots used)" } });
    expect((await a.command("run.start")).command.run_id).toBe(pinned.id);
    expect(b.frames.seen.filter((f) => f.type === "command")).toHaveLength(1);
  });

  it("answers 409 for a pinned machine that is unknown or disabled", async () => {
    const { url } = await start();
    await enrol(url, "a");
    await api(url, "PATCH", "/api/machines/a", { enabled: false });
    expect(await api(url, "POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "p", machine_id: "a" })).toEqual({
      status: 409,
      body: { error: "machine a is disabled" },
    });
    expect((await api(url, "POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "p", machine_id: "zz" })).status).toBe(409);
    expect(await api<Run[]>(url, "GET", "/api/runs")).toEqual({ status: 200, body: [] });
  });

  it("moves a run to preparing on run.start ok and to running on session.started", async () => {
    const { url } = await start();
    const a = await runner(url, await enrol(url, "a"), { machine_id: "a" });
    const run = await createRun(url, { limits: { max_turns: 3 }, model: "opus" });
    const command = await a.command("run.start");
    expect(command.command).toMatchObject({ run_id: run.id, limits: { max_turns: 3 }, model: "opus" });
    expect((await getRun(url, run.id)).started_at).toBeUndefined();
    a.send({ type: "command.result", command_id: command.command_id, ok: true });
    const preparing = await waitFor(() => getRun(url, run.id), (x) => x.state === "preparing");
    const change = (await getEvents(url, run.id)).find((e) => e.envelope.event.type === "run.state_changed" && e.envelope.event.state === "preparing");
    expect(preparing.started_at).toBe(change?.envelope.ts);
    const prepared = { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "abc", fetched: true } as const;
    a.send({ type: "events", events: [runnerEvent(run.id, 0, prepared, { machine_id: "a" })] });
    await a.frames.take((f) => f.type === "ack");
    expect((await getRun(url, run.id)).state).toBe("preparing");
    a.send({ type: "events", events: [runnerEvent(run.id, 1, started, { machine_id: "a" })] });
    expect((await waitFor(() => getRun(url, run.id), (x) => x.state === "running")).started_at).toBe(preparing.started_at);
  });

  it("discards a queued run on stop without sending any command", async () => {
    const { url } = await start();
    const a = await runner(url, await enrol(url, "a"), { machine_id: "a", repos: ["other"] });
    const run = await createRun(url);
    expect((await api(url, "POST", `/api/runs/${run.id}/stop`)).status).toBe(202);
    const stopped = await getRun(url, run.id);
    expect(stopped.state).toBe("discarded");
    expect(stopped.started_at).toBeUndefined();
    expect((await getEvents(url, run.id)).at(-1)?.envelope.event).toEqual({
      type: "run.state_changed",
      state: "discarded",
      by: { login: "no-login" },
      reason: "stopped by the user before it started",
    });
    expect((await api(url, "POST", `/api/runs/${run.id}/stop`)).status).toBe(409);
    expect(a.frames.seen.filter((f) => f.type === "command")).toEqual([]);
  });

  it("schedules queued runs again after a restart when a machine connects", async () => {
    const dbPath = tempDb();
    const first = await createServer({ auth: { mode: "off" }, dbPath });
    const token = await enrol(first.url, "a");
    const run = await createRun(first.url, { prompt: "after restart" });
    expect(run.queued_reason).toBe("no enrolled machine has the repo solar (1 offline machine has not reported their repos yet)");
    await first.close();

    const second = await start({ dbPath });
    expect(await getRun(second.url, run.id)).toMatchObject({ state: "queued", machine_id: null });
    const a = await runner(second.url, token, { machine_id: "a" });
    expect((await a.command("run.start")).command).toMatchObject({ run_id: run.id, prompt: "after restart" });
    expect((await getRun(second.url, run.id)).machine_id).toBe("a");
  });
});

describe("server restart while run.start is pending", () => {
  it("sends run.start again with the same id and moves the run on when the runner answers", async () => {
    const dbPath = tempDb();
    const first = await createServer({ auth: { mode: "off" }, dbPath });
    const token = await enrol(first.url, "a");
    const a1 = await runner(first.url, token, { machine_id: "a" });
    const run = await createRun(first.url, { prompt: "pending" });
    const sent = await a1.command("run.start");
    expect(await getRun(first.url, run.id)).toMatchObject({ state: "queued", machine_id: "a" });
    await first.close();

    const second = await start({ dbPath });
    expect(await getRun(second.url, run.id)).toMatchObject({ state: "queued", machine_id: "a" });
    const a2 = await runner(second.url, token, { machine_id: "a" });
    const again = await a2.command("run.start");
    expect(again.command_id).toBe(sent.command_id);
    expect(again.command).toMatchObject({ run_id: run.id, prompt: "pending" });
    a2.send({ type: "command.result", command_id: again.command_id, ok: true });
    expect((await waitFor(() => getRun(second.url, run.id), (x) => x.state === "preparing")).machine_id).toBe("a");
  });

  it("fails the run when the runner refuses the repeated run.start", async () => {
    const dbPath = tempDb();
    const first = await createServer({ auth: { mode: "off" }, dbPath });
    const token = await enrol(first.url, "a");
    const a1 = await runner(first.url, token, { machine_id: "a" });
    const run = await createRun(first.url, { prompt: "pending" });
    await a1.command("run.start");
    await first.close();

    const second = await start({ dbPath });
    const a2 = await runner(second.url, token, { machine_id: "a" });
    const again = await a2.command("run.start");
    a2.send({ type: "command.result", command_id: again.command_id, ok: false, error: "no such repo" });
    expect(await waitFor(() => getRun(second.url, run.id), (x) => x.state === "failed")).toMatchObject({ state: "failed" });
  });

  it("keeps the run when the runner already has it and lets its events move it on", async () => {
    const dbPath = tempDb();
    const first = await createServer({ auth: { mode: "off" }, dbPath });
    const token = await enrol(first.url, "a");
    const a1 = await runner(first.url, token, { machine_id: "a" });
    const run = await createRun(first.url, { prompt: "pending" });
    await a1.command("run.start");
    await first.close();

    const second = await start({ dbPath });
    const a2 = await runner(second.url, token, { machine_id: "a" });
    const again = await a2.command("run.start");
    a2.send({ type: "command.result", command_id: again.command_id, ok: false, error: runExistsError(run.id) });
    const logged = await waitFor(
      () => getEvents(second.url, run.id),
      (events) => events.some((e) => e.envelope.event.type === "log" && e.envelope.event.message.includes("already has this run")),
    );
    expect(logged.at(-1)?.envelope.event).toMatchObject({ type: "log", level: "warn" });
    expect(await getRun(second.url, run.id)).toMatchObject({ state: "queued", machine_id: "a" });

    a2.send({ type: "events", events: [runnerEvent(run.id, 0, started, { machine_id: "a" })] });
    expect((await waitFor(() => getRun(second.url, run.id), (x) => x.state === "running")).state).toBe("running");
    expect(a2.frames.seen.filter((f) => f.type === "command" && f.command.type === "run.stop")).toEqual([]);
  });

  it("keeps the run queued when the connection drops before the repeated run.start is answered, and sends it again", async () => {
    const dbPath = tempDb();
    const first = await createServer({ auth: { mode: "off" }, dbPath });
    const token = await enrol(first.url, "a");
    const a1 = await runner(first.url, token, { machine_id: "a" });
    const run = await createRun(first.url, { prompt: "pending" });
    const sent = await a1.command("run.start");
    await first.close();

    const second = await start({ dbPath, commandTimeoutMs: 100 });
    const a2 = await runner(second.url, token, { machine_id: "a" });
    await a2.command("run.start");
    a2.ws.close();
    await waitFor(() => machineOf(second.url, "a"), (m) => m?.online === false);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await getRun(second.url, run.id)).toMatchObject({ state: "queued", machine_id: "a" });

    const a3 = await runner(second.url, token, { machine_id: "a" });
    const third = await a3.command("run.start");
    expect(third.command_id).toBe(sent.command_id);
    a3.send({ type: "command.result", command_id: third.command_id, ok: true });
    expect((await waitFor(() => getRun(second.url, run.id), (x) => x.state === "preparing")).state).toBe("preparing");
  });

  it("fails the run when the repeated run.start gets no result", async () => {
    const dbPath = tempDb();
    const first = await createServer({ auth: { mode: "off" }, dbPath });
    const token = await enrol(first.url, "a");
    const a1 = await runner(first.url, token, { machine_id: "a" });
    const run = await createRun(first.url, { prompt: "pending" });
    await a1.command("run.start");
    await first.close();

    const second = await start({ dbPath, commandTimeoutMs: 100 });
    const a2 = await runner(second.url, token, { machine_id: "a" });
    await a2.command("run.start");
    const failed = await waitFor(() => getRun(second.url, run.id), (x) => x.state === "failed");
    expect(failed).toMatchObject({ state: "failed", machine_id: "a" });
    expect((await getEvents(second.url, run.id)).at(-1)?.envelope.event).toEqual({
      type: "run.state_changed",
      state: "failed",
      reason: "no result from the runner within 0.1 s",
    });
  });
});

describe("lost connection before run.start", () => {
  it("puts the run back in the queue and gives it to the next machine that connects", () => {
    const store = new Store(":memory:");
    const orchestrator = new Orchestrator({ store, sharedToken: "t" });
    const conn = (open: { value: boolean }, sent: ServerFrame[]): RunnerConn => ({
      send: (frame) => {
        if (!open.value) return false;
        sent.push(frame);
        return true;
      },
      close: () => {},
    });
    const hello: Extract<RunnerFrame, { type: "hello" }> = {
      type: "hello",
      protocol: PROTOCOL_VERSION,
      machine_id: "a",
      hostname: "h",
      runner_version: "0",
      labels: [],
      repos: ["solar"],
      capacity: 1,
      capabilities: [],
    };
    const open = { value: true };
    const firstSent: ServerFrame[] = [];
    expect(orchestrator.runnerHello(conn(open, firstSent), hello, { kind: "shared" })).toBe(true);
    open.value = false;

    const run = orchestrator.createRun({ kind: "prompt", repo: "solar", prompt: "p", labels: [], limits: {}, priority: 0 });
    expect(run).toMatchObject({ state: "queued", machine_id: null, queued_reason: "machine a is offline" });
    expect(run.started_at).toBeUndefined();
    expect(store.getRun(run.id)?.started_at).toBeUndefined();
    expect(store.eventsAfter(run.id, 0).map((e) => e.envelope.event.type === "log" && e.envelope.event.level)).toEqual([false, "info", "warn"]);
    expect(orchestrator.listMachines()[0]?.online).toBe(false);

    const sent: ServerFrame[] = [];
    orchestrator.runnerHello(conn({ value: true }, sent), hello, { kind: "shared" });
    expect(sent.map((f) => (f.type === "command" ? f.command.type : f.type))).toEqual(["welcome", "run.start"]);
    expect(store.getRun(run.id)?.machine_id).toBe("a");
    orchestrator.close();
    store.close();
  });
});

describe("feed limits", () => {
  it("closes a feed connection that sends a frame over 64 kB", async () => {
    const { url } = await start();
    const ws = new WebSocket(url.replace(/^http/, "ws") + FEED_PATH);
    sockets.push(ws);
    await new Promise((resolve) => ws.once("open", resolve));
    const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
    ws.send(JSON.stringify({ type: "subscribe", run_id: "x".repeat(70 * 1024) }));
    expect(await closed).toBe(1009);
  });
});
