import { mkdtempSync, rmSync } from "node:fs";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, type Machine, type Run, type ServerFrame, type StoredEvent } from "@brt/protocol";
import { Orchestrator, type RunnerConn } from "../orchestrator/orchestrator.ts";
import { closeClass } from "../../../runner/src/hub/hub-client.ts";
import { FLOOD_CLOSE, type TrafficClock, type TrafficLimits } from "./runner-traffic.ts";
import { createServer, type RunningServer, type ServerOptions } from "./server.ts";
import { Store } from "../store/store.ts";
import { api, connectFeed, connectRunner, openRunnerSocket, runnerEvent } from "../testing/test-support.ts";

const servers: RunningServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const start = async (over: Partial<ServerOptions> = {}): Promise<RunningServer> => {
  const server = await createServer({ auth: { mode: "off" }, runnerToken: "t", dbPath: ":memory:", ...over });
  servers.push(server);
  return server;
};
const quiet = () => (["log", "warn", "error"] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
const log = (message: string) => ({ type: "log", level: "info", message }) as const;
const createRun = async (url: string, machine_id: string): Promise<Run> => (await api<Run>(url, "POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "x", machine_id })).body;
const until = async (done: () => boolean | Promise<boolean>, what: string): Promise<void> => {
  const deadline = Date.now() + 30_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

// Time moves by one at each look, so a slice holds the same few events on every machine.
const countingClock = (restMs: number): TrafficClock => {
  let time = 0;
  return {
    now: () => (time += 1),
    defer: (_ms, run) => {
      const timer = setTimeout(run, restMs);
      return () => clearTimeout(timer);
    },
  };
};
// The next slice runs only when the test says so.
const manualClock = () => {
  let time = 0;
  let next: (() => void) | null = null;
  const rests: number[] = [];
  const clock: TrafficClock = {
    now: () => (time += 1),
    defer: (ms, run) => {
      rests.push(ms);
      next = run;
      return () => (next = null);
    },
  };
  const slice = (): boolean => {
    const run = next;
    next = null;
    run?.();
    return run !== null;
  };
  return { clock, rests, slice };
};
// Each check ends a window, and a machine with frames left is slowed at once.
const strict = (disconnectEvents: number, holdMs: number): Partial<TrafficLimits> => ({ sliceMs: 10, windowMs: 1, slowedShare: 0, disconnectEvents, holdMs, maxHoldMs: holdMs });

describe("a runner with a long spool", () => {
  it("gets every event stored once and in order, over the disconnects that the limits cause, and the fleet shows why", async () => {
    quiet();
    const total = 400;
    const { url } = await start({
      trafficLimits: strict(100, 5),
      trafficClock: countingClock(5),
      trafficCheckMs: 10,
    });
    (await connectRunner(url, "t")).ws.close();
    const run = await createRun(url, "m1");
    const feed = await connectFeed(url);
    let acked = -1;
    const closes: number[] = [];
    // As a runner does: everything without an ack at each connect, and a new connect after each close.
    const connect = (): void => {
      const ws = openRunnerSocket(url, "t");
      ws.on("open", () =>
        ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m1", hostname: "h", runner_version: "0", labels: [], repos: ["solar"], capacity: 1, capabilities: [] })),
      );
      ws.on("message", (data) => {
        const frame = JSON.parse(data.toString()) as ServerFrame;
        if (frame.type === "ack") acked = Math.max(acked, frame.seq);
        if (frame.type !== "welcome") return;
        for (let from = acked + 1; from < total; from += 200) {
          const events = Array.from({ length: Math.min(200, total - from) }, (_, i) => runnerEvent(run.id, from + i, log(`e${from + i}`)));
          ws.send(JSON.stringify({ type: "events", events }));
        }
      });
      ws.on("close", (code) => {
        closes.push(code);
        if (acked < total - 1 && servers.length > 0) setTimeout(connect, 20);
      });
    };
    connect();
    await until(() => acked === total - 1, "the last ack");
    const stored = (await api<StoredEvent[]>(url, "GET", `/api/runs/${run.id}/events?after=0`)).body.filter((e) => e.envelope.origin === "runner");
    expect(stored.map((e) => e.envelope.seq)).toEqual(Array.from({ length: total }, (_, i) => i));
    expect(closes.length).toBeGreaterThan(0);
    expect(new Set(closes)).toEqual(new Set([FLOOD_CLOSE]));
    const states = feed.frames.seen.flatMap((f) => (f.type === "machine" && f.machine.traffic !== undefined ? [f.machine] : []));
    expect(states.find((m) => m.traffic?.state === "slowed")?.online).toBe(true);
    expect(states.some((m) => !m.online && m.traffic?.state === "disconnected" && m.traffic.ended_at === undefined)).toBe(true);
    expect(states.some((m) => m.traffic?.reason.includes("without a pause"))).toBe(true);
    feed.ws.close();
  }, 40_000);

  it("is online as long as frames of it arrive, and for a limited time while the server works on them", async () => {
    quiet();
    const { clock, slice } = manualClock();
    const server = await start({ trafficClock: clock, heartbeatCheckMs: 3_600_000 });
    const { url } = server;
    const r = await connectRunner(url, "t");
    const run = await createRun(url, "m1");
    const real = Date.now;
    let ahead = 40_000;
    vi.spyOn(Date, "now").mockImplementation(() => real() + ahead);
    r.send({ type: "events", events: [runnerEvent(run.id, 0, log("x"))] });
    await r.frames.take((f) => f.type === "ack");
    while (slice());
    ahead = 80_000;
    server.orchestrator.checkHeartbeats(Date.now());
    const machine = (): Machine | undefined => server.orchestrator.listMachines()[0];
    expect(machine()?.online).toBe(true);
    expect(Date.parse(machine()?.last_seen ?? "")).toBeLessThan(real() + 45_000);

    r.send({ type: "events", events: Array.from({ length: 100 }, (_, i) => runnerEvent(run.id, i + 1, log("x"))) });
    await until(() => server.orchestrator.store.hasRunnerSeq(run.id, 1) || (slice(), false), "the first slice");
    const heard = Date.now();
    server.orchestrator.checkHeartbeats(heard + 60_000);
    expect(machine()?.online).toBe(true);
    server.orchestrator.checkHeartbeats(heard + 91_000);
    expect(machine()?.online).toBe(false);
    expect(await r.closed).toMatchObject({ code: 4003 });

    // Closed by the server: what was left of the frame is not taken any more.
    const taken = server.orchestrator.store.contiguousRunnerSeq(run.id);
    while (slice());
    expect(server.orchestrator.store.contiguousRunnerSeq(run.id)).toBe(taken);
    expect(taken).toBeLessThan(100);
  }, 40_000);

  it("gets nothing after a failed write stored, also when a later slice fails, and sends it again", async () => {
    quiet();
    const { clock, slice } = manualClock();
    const server = await start({ trafficClock: clock });
    const { url } = server;
    const { store } = server.orchestrator;
    const r = await connectRunner(url, "t");
    const run = await createRun(url, "m1");
    const append = store.appendEvent.bind(store);
    store.appendEvent = (envelope) => {
      if (envelope.origin === "runner" && envelope.seq === 60) throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
      return append(envelope);
    };
    const events = Array.from({ length: 100 }, (_, i) => runnerEvent(run.id, i, log(`e${i}`)));
    r.send({ type: "events", events: events.slice(0, 80) });
    r.send({ type: "events", events: events.slice(80) });
    await until(() => store.contiguousRunnerSeq(run.id) >= 0 || (slice(), false), "the first events");
    expect(store.contiguousRunnerSeq(run.id)).toBeLessThan(59);
    while (slice());
    expect(await r.closed).toMatchObject({ code: 1011 });
    expect(server.orchestrator.listMachines()[0]?.online).toBe(false);
    expect([59, 60, 61, 80, 99].map((seq) => store.hasRunnerSeq(run.id, seq))).toEqual([true, false, false, false, false]);
    expect(r.frames.seen.filter((f) => f.type === "ack")).toEqual([{ type: "ack", run_id: run.id, seq: 59 }]);

    store.appendEvent = append;
    const again = await connectRunner(url, "t");
    again.send({ type: "events", events });
    await until(() => store.contiguousRunnerSeq(run.id) === 99 || (slice(), false), "the rest");
    again.ws.close();
  }, 40_000);

  it("sends the answer to a command again when the server could not store it", async () => {
    quiet();
    const server = await start();
    const { url } = server;
    const { store } = server.orchestrator;
    const r = await connectRunner(url, "t");
    const run = await createRun(url, "m1");
    const first = await r.command("run.start");
    const update = store.updateRun.bind(store);
    store.updateRun = () => {
      throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    };
    r.send({ type: "command.result", command_id: first.command_id, ok: true });
    expect(await r.closed).toMatchObject({ code: 1011 });
    store.updateRun = update;
    const again = await connectRunner(url, "t");
    again.send({ type: "command.result", command_id: (await again.command("run.start")).command_id, ok: true });
    await until(() => store.getRun(run.id)?.state === "preparing", "the answer");

    // Also for an error that repeating may not end: only a reconnect gets the answer again.
    vi.spyOn(server.orchestrator, "runnerCommandResult").mockImplementation(() => {
      throw new TypeError("a bug");
    });
    again.send({ type: "command.result", command_id: "x", ok: true });
    expect(await again.closed).toMatchObject({ code: 1011 });
  }, 40_000);

  it("is taken without a rest, except while a request is open", async () => {
    const { clock, rests, slice } = manualClock();
    const server = await start({ trafficClock: clock });
    const { url } = server;
    const r = await connectRunner(url, "t");
    const run = await createRun(url, "m1");
    let seq = 0;
    const take = async (): Promise<number[]> => {
      rests.length = 0;
      const last = seq + 49;
      r.send({ type: "events", events: Array.from({ length: 50 }, () => runnerEvent(run.id, seq++, log("x"))) });
      await until(() => server.orchestrator.store.contiguousRunnerSeq(run.id) === last || (slice(), false), "the events");
      while (slice());
      return rests;
    };
    expect(new Set(await take())).toEqual(new Set([0]));
    // A request whose body never comes.
    const { hostname, port } = new URL(url);
    const socket = connectSocket(Number(port), hostname);
    socket.on("error", () => {});
    socket.write(`POST /api/runs HTTP/1.1\r\nhost: ${hostname}\r\ncontent-type: application/json\r\ncontent-length: 10\r\n\r\n`);
    await until(async () => Math.min(...(await take())) > 0, "a rest");
    socket.destroy();
    await until(async () => Math.max(...(await take())) === 0, "no rest");
    r.ws.close();
  }, 40_000);

  it("gets more time for its answer to a command, which may wait behind the events", async () => {
    quiet();
    const { clock, slice } = manualClock();
    const server = await start({ trafficClock: clock, trafficLimits: { ...strict(1_000_000, 5), busyShare: 0.1 }, trafficCheckMs: 5, commandTimeoutMs: 2_000 });
    const { url } = server;
    const r = await connectRunner(url, "t");
    const run = await createRun(url, "m1");
    r.send({ type: "events", events: Array.from({ length: 100 }, (_, i) => runnerEvent(run.id, i, log("x"))) });
    const { store } = server.orchestrator;
    const says = (text: string): boolean => store.eventsAfter(run.id, 0).some((e) => e.envelope.event.type === "log" && e.envelope.event.message.includes(text));
    await until(() => says("no result for run.start"), "the end of the time limit");
    expect(says("the server has not read all events of machine m1 yet")).toBe(true);
    expect(store.getRun(run.id)?.state).not.toBe("failed");
    while (slice());
    r.ws.close();
  }, 40_000);

  it("gets one ack per run and frame, after the last event", async () => {
    const { url } = await start();
    const r = await connectRunner(url, "t");
    const run = await createRun(url, "m1");
    r.send({ type: "events", events: Array.from({ length: 50 }, (_, i) => runnerEvent(run.id, i, log("x"))) });
    r.send({ type: "events", events: [runnerEvent(run.id, 50, log("x"))] });
    await r.frames.take((f) => f.type === "ack" && f.seq === 50);
    expect(r.frames.seen.filter((f) => f.type === "ack")).toEqual([49, 50].map((seq) => ({ type: "ack", run_id: run.id, seq })));
    r.ws.close();
  });

  it("never gets an ack that goes back, whatever the order of its events", async () => {
    quiet();
    const { url } = await start();
    const r = await connectRunner(url, "t");
    r.send({ type: "events", events: [5, 3].map((seq) => runnerEvent("unknown", seq, log("x"))) });
    expect(await r.frames.take((f) => f.type === "ack")).toEqual({ type: "ack", run_id: "unknown", seq: 5 });
    r.ws.close();
  });
});

describe("a flooding machine", () => {
  it("is offline as soon as it is disconnected, is refused while it is kept away, and another machine connects as usual", async () => {
    quiet();
    const { url } = await start({ trafficLimits: strict(50, 600_000), trafficClock: countingClock(5), trafficCheckMs: 10 });
    const r = await connectRunner(url, "t");
    const run = await createRun(url, "m1");
    r.send({ type: "events", events: Array.from({ length: 1_000 }, (_, i) => runnerEvent(run.id, i, log("x"))) });
    // It never answers the close of the server.
    r.ws.pause();
    let machine: Machine | undefined;
    await until(async () => {
      machine = (await api<Machine[]>(url, "GET", "/api/machines")).body[0];
      return machine?.traffic?.state === "disconnected";
    }, "the disconnect");
    expect(machine?.online).toBe(false);
    r.ws.terminate();

    const again = openRunnerSocket(url, "t");
    const frames: string[] = [];
    again.on("message", (data) => frames.push(data.toString()));
    again.on("open", () =>
      again.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m1", hostname: "h", runner_version: "0", labels: [], repos: [], capacity: 1, capabilities: [] })),
    );
    const close = await new Promise<{ code: number; reason: string }>((resolve) => again.on("close", (code, reason) => resolve({ code, reason: reason.toString() })));
    expect(close).toEqual({ code: FLOOD_CLOSE, reason: expect.stringMatching(/^too many events without a pause; this machine may connect again in \d+ s$/) });
    expect(frames).toEqual([]);
    // Every runner version tries again soon, not as after a refused token.
    expect(closeClass(close)).toBe("retry");
    (await connectRunner(url, "t", { machine_id: "m2" })).ws.close();
    // A token of another machine is told so, not to come back later.
    const { token } = (await api<{ token: string }>(url, "POST", "/api/machines", { id: "m3", labels: [] })).body;
    const wrong = openRunnerSocket(url, token);
    wrong.on("open", () =>
      wrong.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m1", hostname: "h", runner_version: "0", labels: [], repos: [], capacity: 1, capabilities: [] })),
    );
    expect(await new Promise((resolve) => wrong.on("close", resolve))).toBe(4004);
  }, 40_000);
});

describe("a machine the server is behind", () => {
  const setup = (over: { commandTimeoutMs?: number } = {}) => {
    quiet();
    const store = new Store(":memory:");
    const orchestrator = new Orchestrator({ store, sharedToken: "t", ...over });
    const sent: ServerFrame[] = [];
    const state = { behind: true, waiting: true, atMs: 0 };
    const conn: RunnerConn = { send: (frame) => (sent.push(frame), true), close: () => {}, behind: () => state.behind, heard: () => ({ atMs: state.atMs, waiting: state.waiting }) };
    orchestrator.runnerHello(conn, { type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m1", hostname: "h", runner_version: "0", labels: [], repos: ["solar"], capacity: 1, capabilities: [] }, { kind: "shared" });
    const create = (): Run => orchestrator.createRun({ kind: "prompt", repo: "solar", prompt: "x", priority: 0, labels: [], limits: {} });
    const messages = (id: string): string[] => store.eventsAfter(id, 0).flatMap((e) => (e.envelope.event.type === "log" ? [e.envelope.event.message] : []));
    const commandId = (type: string): string => {
      const frame = sent.findLast((f) => f.type === "command" && f.command.type === type);
      if (frame?.type !== "command") throw new Error(`no ${type}`);
      return frame.command_id;
    };
    return { store, orchestrator, conn, sent, state, create, messages, commandId };
  };

  it("does not make a person wait longer for a stop: the run says where the answer is, and a late one counts", () => {
    vi.useFakeTimers();
    const h = setup({ commandTimeoutMs: 1_000 });
    const run = h.create();
    h.orchestrator.runnerCommandResult({ type: "command.result", command_id: h.commandId("run.start"), ok: true }, "m1");
    h.orchestrator.stop(run.id);
    expect(h.messages(run.id)).toContainEqual(expect.stringMatching(/^the stop was sent to machine m1; its answer waits behind events/));
    vi.advanceTimersByTime(1_001);
    expect(h.messages(run.id).filter((m) => /^the stop has no answer from machine m1 after 1 s: .* still ends the run when it comes$/.test(m))).toHaveLength(1);
    expect(h.messages(run.id).filter((m) => m.includes("failed"))).toEqual([]);
    vi.advanceTimersByTime(10_000);
    expect(h.store.getRun(run.id)?.state).toBe("preparing");
    h.orchestrator.runnerCommandResult({ type: "command.result", command_id: h.commandId("run.stop"), ok: true }, "m1");
    expect(h.store.getRun(run.id)?.state).toBe("discarded");
  });

  it("does not say that the answer to a stop waits once the backlog is over", () => {
    vi.useFakeTimers();
    const h = setup({ commandTimeoutMs: 1_000 });
    const stop = (): string[] => {
      const run = h.create();
      h.orchestrator.runnerCommandResult({ type: "command.result", command_id: h.commandId("run.start"), ok: true }, "m1");
      h.orchestrator.stop(run.id);
      const { id } = run;
      const said = h.messages(id).filter((m) => m.startsWith("the stop was sent"));
      h.orchestrator.runnerCommandResult({ type: "command.result", command_id: h.commandId("run.stop"), ok: true }, "m1");
      return said;
    };
    h.state.waiting = false;
    h.state.atMs = Date.now() - 5_000;
    expect(stop()).toEqual([]);
    // Between two frames of a backlog.
    h.state.atMs = Date.now();
    expect(stop()).toHaveLength(1);
    h.state.behind = false;
    expect(stop()).toEqual([]);
  });

  it("does not keep a command waiting once it disconnected", () => {
    vi.useFakeTimers();
    const h = setup({ commandTimeoutMs: 1_000 });
    const run = h.create();
    h.orchestrator.runnerClosed(h.conn, "m1");
    vi.advanceTimersByTime(1_001);
    expect(h.store.getRun(run.id)?.state).toBe("failed");
  });

  it("gets more time for the answer to a command, and the run says so once", () => {
    vi.useFakeTimers();
    const h = setup({ commandTimeoutMs: 1_000 });
    const run = h.create();
    const warnings = () => h.messages(run.id).filter((message) => message.startsWith("no result"));
    vi.advanceTimersByTime(5_500);
    expect(h.store.getRun(run.id)?.state).not.toBe("failed");
    expect(warnings()).toEqual([expect.stringContaining("the server has not read all events of machine m1 yet")]);
    h.state.behind = false;
    vi.advanceTimersByTime(1_000);
    expect(h.store.getRun(run.id)?.state).toBe("failed");
  });

  it("loses what the fleet shows of its traffic when it is removed", () => {
    const h = setup();
    const traffic = { state: "slowed", since: new Date().toISOString(), reason: "r" } as const;
    const shown = (): Machine["traffic"] => h.orchestrator.listMachines()[0]?.traffic;
    h.orchestrator.setMachineTraffic("m1", traffic);
    expect(shown()).toEqual(traffic);
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.orchestrator.deleteMachine("m1");
    h.orchestrator.enrolMachine({ id: "m1", labels: [] });
    expect(shown()).toBeUndefined();
  });

  it("fills neither the log nor the memory with run ids it invents", () => {
    const h = setup();
    const warn = vi.mocked(console.warn);
    warn.mockClear();
    const send = (id: string) => h.orchestrator.runnerEvents(h.conn, "m1", [{ envelope: runnerEvent(id, 0, log("x")) }]);
    for (let i = 0; i < 1_000; i++) send(`invented-${i}`);
    expect(warn).toHaveBeenCalledTimes(12);
    for (let i = 0; i < 1_000; i++) send(`invented-${i}`);
    expect(warn).toHaveBeenCalledTimes(12);
    // Past the ids it remembers, the server counts and forgets.
    for (let i = 0; i < 9_000; i++) send("one-more");
    expect(warn).toHaveBeenCalledTimes(13);
    expect(h.sent.filter((f) => f.type === "ack")).toHaveLength(11_000);
  });
});

describe("rejected events", () => {
  const file = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "brt-flood-"));
    dirs.push(dir);
    return join(dir, "o.sqlite");
  };
  const rows = (path: string): number => {
    const db = new DatabaseSync(path);
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM rejected_events").get() as { n: number };
    db.close();
    return n;
  };

  it("leave a mark instead of a row each, which survives a restart", () => {
    const path = file();
    const store = new Store(path);
    store.appendEvent(runnerEvent("r", 0, log("kept")));
    for (let from = 1; from <= 250; from += 50) {
      store.transaction(() => {
        for (let seq = from; seq < from + 50; seq++) expect(store.rejectRunnerSeq("r", seq, "bad")).toBe(true);
      });
      expect(store.contiguousRunnerSeq("r")).toBe(from + 49);
    }
    store.close();
    expect(rows(path)).toBeLessThan(100);

    const again = new Store(path);
    expect([0, 1, 250, 251].map((seq) => again.hasRejectedSeq("r", seq))).toEqual([false, true, true, false]);
    expect([0, 1, 250, 251].map((seq) => again.hasRunnerSeq("r", seq))).toEqual([true, true, true, false]);
    expect(again.rejectRunnerSeq("r", 1, "bad")).toBe(false);
    expect(again.refuseRunnerType("r", 1, "stage.ended", "bad", new Date().toISOString())).toBeNull();
    again.appendEvent(runnerEvent("r", 251, log("next")));
    expect(again.contiguousRunnerSeq("r")).toBe(251);
    again.close();
  }, 40_000);

  it("are not kept without end above a gap, and one frame with many of them has no gap", () => {
    const path = file();
    const store = new Store(path);
    store.transaction(() => {
      for (let seq = 1; seq <= 1_500; seq++) store.rejectRunnerSeq("gap", seq, "bad");
    });
    expect(store.contiguousRunnerSeq("gap")).toBe(-1);
    expect(rows(path)).toBe(1_000);
    store.close();
    const memory = new Store(":memory:");
    for (let seq = 0; seq < 1_500; seq++) memory.rejectRunnerSeq("full", seq, "bad");
    expect(memory.contiguousRunnerSeq("full")).toBe(1_499);
    memory.close();
  }, 40_000);
});
