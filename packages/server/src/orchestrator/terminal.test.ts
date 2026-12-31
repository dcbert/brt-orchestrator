import { afterEach, describe, expect, it, vi } from "vitest";
import type { Machine, Run, RunNotification, StoredEvent } from "@brt/protocol";
import { renderMetrics } from "./metrics.ts";
import { MAX_NEW_TERMINAL_RUNS, MAX_TERMINAL_RUNS, TERMINAL_IDLE_MS, TERMINAL_READ_ONLY, TERMINAL_START_WINDOW_MS } from "./orchestrator.ts";
import { createServer, type RunningServer, type ServerOptions } from "../http/server.ts";
import { api, connectRunner, login, runnerEvent, type FakeRunner } from "../testing/test-support.ts";

const RUNNER_TOKEN = "runner-token";
const UI_TOKEN = "ui-token-for-tests";
const METRICS_TOKEN = "metrics-token-for-tests";

const servers: RunningServer[] = [];
const sockets: { close(): void }[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0)) socket.close();
  for (const server of servers.splice(0)) await server.close();
});

async function start(over: Partial<ServerOptions> = {}): Promise<RunningServer> {
  const server = await createServer({ auth: { mode: "off" }, runnerToken: RUNNER_TOKEN, dbPath: ":memory:", ...over });
  servers.push(server);
  return server;
}

async function runner(url: string, hello: Parameters<typeof connectRunner>[2] = {}): Promise<FakeRunner> {
  const r = await connectRunner(url, RUNNER_TOKEN, { repos: ["solar"], capacity: 1, ...hello });
  sockets.push(r.ws);
  return r;
}

async function waitFor<T>(read: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const getRun = async (url: string, id: string): Promise<Run | undefined> => {
  const res = await api<Run>(url, "GET", `/api/runs/${id}`);
  return res.status === 200 ? res.body : undefined;
};
const getEvents = async (url: string, id: string): Promise<StoredEvent[]> => (await api<StoredEvent[]>(url, "GET", `/api/runs/${id}/events`)).body;
const states = (events: StoredEvent[]): string[] =>
  events.flatMap((e) => (e.envelope.event.type === "run.state_changed" ? [e.envelope.event.state] : []));
const runs = async (url: string): Promise<Run[]> => (await api<Run[]>(url, "GET", "/api/runs")).body;

function session(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "terminal.session", run_id: `term-${id}`, session_id: id, cwd: "/home/me/solar", repo: "solar", started_at: new Date().toISOString(), ...over };
}

// The server handles frames in order, so a later round trip proves the earlier frame was handled.
async function settle(r: FakeRunner): Promise<void> {
  r.send({ type: "events", events: [runnerEvent("settle-unknown", 0, { type: "log", level: "info", message: "x" })] });
  await r.frames.take((f) => f.type === "ack" && f.run_id === "settle-unknown");
}

const toolStarted = { type: "tool.started", tool_use_id: "t1", name: "Bash", input: { command: "ls" } } as const;

describe("terminal runs", () => {
  it("creates the run once from a terminal.session frame", async () => {
    const { url } = await start();
    const r = await runner(url);
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    r.send(session("s1", { started_at: startedAt }));
    const run = await waitFor(() => getRun(url, "term-s1"), (value) => value !== undefined);
    expect(run).toMatchObject({
      id: "term-s1",
      kind: "terminal",
      repo: "solar",
      machine_id: "m1",
      session_id: "s1",
      cwd: "/home/me/solar",
      state: "running",
      priority: 0,
      labels: [],
      created_at: startedAt,
    });
    r.send(session("s1", { started_at: startedAt }));
    r.send(session("s2", { repo: undefined }));
    await settle(r);
    expect((await runs(url)).map((x) => x.id).sort()).toEqual(["term-s1", "term-s2"]);
    expect(await getRun(url, "term-s2")).toMatchObject({ repo: "(other folder)" });
    expect(states(await getEvents(url, "term-s1"))).toEqual(["running"]);
  });

  it("ignores a bad id, a far future start, a clash with another machine, and more than the cap", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { url } = await start();
    const r1 = await runner(url);
    const r2 = await runner(url, { machine_id: "m2" });
    r1.send(session("bad", { run_id: "nope-1" }));
    r1.send(session("future", { started_at: new Date(Date.now() + 2 * 86_400_000).toISOString() }));
    r1.send(session("soon", { started_at: new Date(Date.now() + 3_600_000).toISOString() }));
    r1.send(session("mine"));
    await settle(r1);
    r2.send(session("mine", { session_id: "other" }));
    await settle(r2);
    expect((await runs(url)).map((x) => x.id).sort()).toEqual(["term-mine", "term-soon"]);
    expect(Date.parse((await getRun(url, "term-soon"))?.created_at ?? "")).toBeLessThanOrEqual(Date.now());
    expect(await getRun(url, "term-mine")).toMatchObject({ machine_id: "m1", session_id: "mine" });
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("the run belongs to m1");

    // m2 may not send events for a run of m1.
    r2.send({ type: "events", events: [runnerEvent("term-mine", 0, toolStarted, { machine_id: "m2" })] });
    await r2.frames.take((f) => f.type === "ack" && f.run_id === "term-mine");
    expect((await getEvents(url, "term-mine")).filter((e) => e.envelope.origin === "runner")).toEqual([]);

    for (let i = 0; i < MAX_TERMINAL_RUNS + 3; i++) r2.send(session(`many-${i}`));
    await settle(r2);
    const ofM2 = (await runs(url)).filter((x) => x.machine_id === "m2");
    expect(ofM2).toHaveLength(MAX_TERMINAL_RUNS);
    r2.send({ type: "events", events: [runnerEvent("term-many-0", 0, { type: "session.ended", outcome: "closed" }, { machine_id: "m2" })] });
    await r2.frames.take((f) => f.type === "ack" && f.run_id === "term-many-0");
    r2.send(session("many-99"));
    await settle(r2);
    expect(await getRun(url, "term-many-99")).toMatchObject({ state: "running" });
  });

  it("limits new terminal runs per machine and hour, ended ones included, and tells the runner", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { url, orchestrator } = await start();
    const r = await runner(url);
    await runner(url, { machine_id: "m2" });
    const t0 = Date.now();
    for (let i = 0; i <= MAX_NEW_TERMINAL_RUNS; i++) {
      orchestrator.runnerTerminalSession("m1", session(`loop-${i}`) as never, t0 + i);
      r.send({ type: "events", events: [runnerEvent(`term-loop-${i}`, 0, { type: "session.ended", outcome: "closed" })] });
      await r.frames.take((f) => f.type === "ack" && f.run_id === `term-loop-${i}`);
    }
    const ofM1 = (await runs(url)).filter((x) => x.machine_id === "m1");
    expect(ofM1).toHaveLength(MAX_NEW_TERMINAL_RUNS);
    expect(ofM1.every((x) => x.state === "ended")).toBe(true);
    expect(await getRun(url, `term-loop-${MAX_NEW_TERMINAL_RUNS}`)).toBeUndefined();
    const reason = `the machine already started ${MAX_NEW_TERMINAL_RUNS} terminal sessions in the last 60 minutes`;
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain(reason);
    expect(r.frames.seen.filter((f) => f.type === "terminal.refused")).toEqual([
      { type: "terminal.refused", run_id: `term-loop-${MAX_NEW_TERMINAL_RUNS}`, cause: "limit", reason },
    ]);
    expect(await (await fetch(`${url}/metrics`)).text()).toContain("brt_terminal_sessions_refused_total 1");

    orchestrator.runnerTerminalSession("m2", session("other-machine") as never, t0 + 100);
    expect(await getRun(url, "term-other-machine")).toMatchObject({ machine_id: "m2" });
    orchestrator.runnerTerminalSession("m1", session("later") as never, t0 + TERMINAL_START_WINDOW_MS);
    expect(await getRun(url, "term-later")).toMatchObject({ state: "running" });
  });

  it("after a session end, drops later events of the run and tells the runner to start a new run", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { url } = await start();
    const r = await runner(url);
    r.send(session("done"));
    await settle(r);
    r.send({
      type: "events",
      events: [
        runnerEvent("term-done", 0, toolStarted),
        runnerEvent("term-done", 1, { type: "session.ended", outcome: "closed" }),
        runnerEvent("term-done", 2, { type: "message.user", text: "late", source: "human" }),
      ],
    });
    await r.frames.take((f) => f.type === "ack" && f.run_id === "term-done" && f.seq === 2);
    for (const seq of [3, 4]) {
      r.send({ type: "events", events: [runnerEvent("term-done", seq, toolStarted)] });
      await r.frames.take((f) => f.type === "ack" && f.run_id === "term-done" && f.seq === seq);
    }
    r.send(session("done"));
    await settle(r);
    const fromRunner = (events: StoredEvent[]): string[] => events.filter((e) => e.envelope.origin === "runner").map((e) => e.envelope.event.type);
    expect(fromRunner(await getEvents(url, "term-done"))).toEqual(["tool.started", "session.ended"]);
    expect(states(await getEvents(url, "term-done"))).toEqual(["running", "ended"]);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("dropped events of terminal run term-done"))).toHaveLength(1);
    const refused = { type: "terminal.refused", run_id: "term-done", cause: "ended", reason: "the session of the run has ended" };
    expect(r.frames.seen.filter((f) => f.type === "terminal.refused")).toEqual([refused, refused]);

    // A new connection is told again, once.
    r.ws.close();
    const again = await runner(url);
    for (const seq of [5, 6]) {
      again.send({ type: "events", events: [runnerEvent("term-done", seq, toolStarted)] });
      await again.frames.take((f) => f.type === "ack" && f.run_id === "term-done" && f.seq === seq);
    }
    expect(again.frames.seen.filter((f) => f.type === "terminal.refused")).toEqual([refused]);
  });

  it("makes a new run for the part of a session after its end, linked to the earlier run", async () => {
    const { url } = await start();
    const r = await runner(url);
    r.send(session("res"));
    await settle(r);
    r.send({ type: "events", events: [runnerEvent("term-res", 0, { type: "session.ended", outcome: "closed" })] });
    await r.frames.take((f) => f.type === "ack" && f.run_id === "term-res");
    r.send(session("res", { run_id: "term-res-1", continues: "term-res" }));
    r.send(session("res", { run_id: "term-res-2", continues: "term-other" }));
    await settle(r);
    r.send({ type: "events", events: [runnerEvent("term-res-1", 0, toolStarted, { session_id: "res" })] });
    await r.frames.take((f) => f.type === "ack" && f.run_id === "term-res-1");
    expect(await getRun(url, "term-res-1")).toMatchObject({ state: "running", session_id: "res", continues_run_id: "term-res" });
    expect(await getRun(url, "term-res-2")).not.toHaveProperty("continues_run_id");
    expect((await getEvents(url, "term-res-1")).filter((e) => e.envelope.origin === "runner")).toHaveLength(1);
  });

  it("opens a run that it closed for being idle again on its next event", async () => {
    const { url, orchestrator } = await start();
    const r = await runner(url);
    r.send(session("idle"));
    await settle(r);
    orchestrator.closeIdleTerminalRuns(Date.now() + TERMINAL_IDLE_MS + 1000);
    expect(await getRun(url, "term-idle")).toMatchObject({ state: "ended" });
    r.send(session("idle"));
    r.send({ type: "events", events: [runnerEvent("term-idle", 0, toolStarted)] });
    await r.frames.take((f) => f.type === "ack" && f.run_id === "term-idle" && f.seq === 0);
    expect(await getRun(url, "term-idle")).toMatchObject({ state: "running" });
    const events = await getEvents(url, "term-idle");
    expect(states(events)).toEqual(["running", "ended", "running"]);
    expect(events.filter((e) => e.envelope.origin === "runner").map((e) => e.envelope.event.type)).toEqual(["tool.started"]);
    expect(r.frames.seen.filter((f) => f.type === "terminal.refused")).toEqual([]);

    // A resend of a stored event does not open the run again; a new one does.
    orchestrator.closeIdleTerminalRuns(Date.now() + TERMINAL_IDLE_MS + 1000);
    r.send({ type: "events", events: [runnerEvent("term-idle", 0, toolStarted)] });
    await settle(r);
    expect(await getRun(url, "term-idle")).toMatchObject({ state: "ended" });
    r.send({ type: "events", events: [runnerEvent("term-idle", 1, toolStarted)] });
    await r.frames.take((f) => f.type === "ack" && f.run_id === "term-idle" && f.seq === 1);
    expect(await getRun(url, "term-idle")).toMatchObject({ state: "running" });
    expect(states(await getEvents(url, "term-idle"))).toEqual(["running", "ended", "running", "ended", "running"]);
  });

  it("drops an event that names another session than its run, but keeps the spool's placeholder without one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { url } = await start();
    const r = await runner(url);
    r.send(session("mine"));
    await settle(r);
    const lost = { type: "log", level: "error", message: "brt runner: the spooled event with seq 2 was cut by a crash; it is lost" } as const;
    r.send({
      type: "events",
      events: [
        runnerEvent("term-mine", 0, toolStarted, { session_id: "someone-else" }),
        runnerEvent("term-mine", 1, toolStarted),
        runnerEvent("term-mine", 2, lost, { session_id: null }),
      ],
    });
    await r.frames.take((f) => f.type === "ack" && f.run_id === "term-mine" && f.seq === 2);
    const mine = (await getEvents(url, "term-mine")).filter((e) => e.envelope.origin === "runner");
    expect(mine.map((e) => [e.envelope.seq, e.envelope.session_id])).toEqual([
      [1, "mine"],
      [2, null],
    ]);
  });

  it("refuses a frame whose run id belongs to another session", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { url } = await start();
    const r = await runner(url);
    r.send(session("a-1"));
    await settle(r);
    r.send(session("a", { run_id: "term-a-1", continues: "term-a" }));
    await settle(r);
    expect(await getRun(url, "term-a-1")).toMatchObject({ session_id: "a-1", state: "running" });
    expect(r.frames.seen.filter((f) => f.type === "terminal.refused")).toMatchObject([{ run_id: "term-a-1", cause: "invalid" }]);
  });

  // 1001 terminal runs and about 3000 events through the real store, to pass the limit of 1000: about 1 s of CPU alone,
  // and more than 5 s on a machine busy with other test runs.
  it("logs the drop once per run and forgets the oldest runs it logged", { timeout: 30_000 }, async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { orchestrator } = await start();
    const conn = { send: () => true, close: () => {} } as never;
    const t0 = Date.now();
    const send = (id: string, seq: number, event: Parameters<typeof runnerEvent>[2]): void =>
      orchestrator.runnerEvents(conn, "m1", [{ envelope: runnerEvent(`term-${id}`, seq, event) }]);
    const logged = (id: string): number => warn.mock.calls.filter((c) => String(c[0]).replace(/^\S+ \[warn\] (?:run=\S+ )?/, "").startsWith(`dropped events of terminal run term-${id} `)).length;
    const total = 1001;
    for (let i = 0; i < total; i++) {
      orchestrator.runnerTerminalSession("m1", session(`d${i}`) as never, t0 + i * TERMINAL_START_WINDOW_MS);
      send(`d${i}`, 0, { type: "session.ended", outcome: "closed" });
      send(`d${i}`, 1, toolStarted);
    }
    send(`d${total - 1}`, 2, toolStarted);
    expect(logged(`d${total - 1}`)).toBe(1);
    send("d0", 2, toolStarted);
    expect(logged("d0")).toBe(2);
  });

  it("keeps only the folder name that the runner sent for a folder outside its repos", async () => {
    const { url } = await start();
    const r = await runner(url);
    r.send(session("s2", { repo: undefined, cwd: "other" }));
    const run = await waitFor(() => getRun(url, "term-s2"), (value) => value !== undefined);
    expect(run).toMatchObject({ repo: "(other folder)", cwd: "other" });
  });

  it("stores the kind of the run record when the runner sends another one", async () => {
    const { url } = await start();
    const r = await runner(url);
    r.send(session("s3"));
    await settle(r);
    r.send({ type: "events", events: [runnerEvent("term-s3", 0, toolStarted, { run_kind: "prompt" })] });
    await r.frames.take((f) => f.type === "ack" && f.run_id === "term-s3" && f.seq === 0);
    const mine = (await getEvents(url, "term-s3")).filter((e) => e.envelope.origin === "runner");
    expect(mine.map((e) => e.envelope.run_kind)).toEqual(["terminal"]);
  });

  it("stores its events, keeps running on turn end, and ends on session end", async () => {
    const { url, orchestrator } = await start();
    const r = await runner(url);
    r.send(session("s1"));
    await settle(r);
    const usage = { input_tokens: 5, output_tokens: 7, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.25 };
    r.send({
      type: "events",
      events: [
        runnerEvent("term-s1", 0, { type: "session.started", model: "m", cwd: "/home/me/solar", permission_mode: "default" }),
        runnerEvent("term-s1", 1, toolStarted),
        runnerEvent("term-s1", 2, { type: "turn.ended", outcome: "success" }),
        runnerEvent("term-s1", 3, { type: "usage.updated", usage }),
      ],
    });
    await r.frames.take((f) => f.type === "ack" && f.run_id === "term-s1" && f.seq === 3);
    expect(await getRun(url, "term-s1")).toMatchObject({ state: "running", usage });
    const stored = (await getEvents(url, "term-s1")).filter((e) => e.envelope.origin === "runner").map((e) => e.envelope.event.type);
    expect(stored).toEqual(["session.started", "tool.started", "turn.ended", "usage.updated"]);
    const all = await getEvents(url, "term-s1");
    expect(all.filter((e) => e.envelope.origin === "runner").every((e) => e.envelope.run_kind === "terminal")).toBe(true);
    expect(all.filter((e) => e.envelope.origin === "orchestrator").every((e) => e.envelope.run_kind === "terminal")).toBe(true);

    // A heartbeat that does not list the session does not end it.
    r.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [] });
    orchestrator.closeIdleTerminalRuns(Date.now() + TERMINAL_IDLE_MS - 60_000);
    expect(await getRun(url, "term-s1")).toMatchObject({ state: "running" });

    r.send({ type: "events", events: [runnerEvent("term-s1", 4, { type: "session.ended", outcome: "closed" })] });
    await r.frames.take((f) => f.type === "ack" && f.run_id === "term-s1" && f.seq === 4);
    expect(await getRun(url, "term-s1")).toMatchObject({ state: "ended" });
    const events = await getEvents(url, "term-s1");
    expect(states(events)).toEqual(["running", "ended"]);
    expect(events.at(-1)?.envelope.event).toEqual({ type: "run.state_changed", state: "ended", reason: "the session ended" });
  });

  it("ends a run without events for 12 hours, also with the periodic check", async () => {
    const { url, orchestrator } = await start();
    const r = await runner(url);
    r.send(session("idle"));
    await settle(r);
    orchestrator.closeIdleTerminalRuns(Date.now() + TERMINAL_IDLE_MS + 1000);
    expect(await getRun(url, "term-idle")).toMatchObject({ state: "ended" });
    expect((await getEvents(url, "term-idle")).at(-1)?.envelope.event).toEqual({
      type: "run.state_changed",
      state: "ended",
      reason: "no event from the session for 12 hours",
    });

    const timed = await start({ terminalCheckMs: 20 });
    const r2 = await runner(timed.url);
    r2.send(session("t"));
    await settle(r2);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + TERMINAL_IDLE_MS + 1000);
    expect(await waitFor(() => getRun(timed.url, "term-t"), (run) => run?.state === "ended")).toMatchObject({ state: "ended" });
  });

  it("is read-only", async () => {
    const { url } = await start();
    const r = await runner(url);
    r.send(session("ro"));
    await settle(r);
    for (const [method, path, body] of [
      ["POST", "messages", { text: "hi" }],
      ["POST", "interrupt", undefined],
      ["POST", "stop", undefined],
      ["POST", "evaluate", { decision: "approve" }],
      ["POST", "evaluate", { decision: "discard" }],
      ["PATCH", "", { priority: 5 }],
    ] as const) {
      const res = await api(url, method, `/api/runs/term-ro${path === "" ? "" : `/${path}`}`, body);
      expect([path, res.status, res.body]).toEqual([path, 409, { error: TERMINAL_READ_ONLY }]);
    }
    expect((await api(url, "GET", "/api/runs/term-ro/evidence")).status).toBe(404);
    expect((await api(url, "POST", "/api/runs", { kind: "terminal", repo: "solar" })).status).toBe(400);
    expect(await getRun(url, "term-ro")).toMatchObject({ state: "running" });
    expect(r.frames.seen.filter((f) => f.type === "command")).toEqual([]);
  });

  it("holds no slot, counts for no repo limit and sends no webhook", async () => {
    const notify = vi.fn<(url: string, n: RunNotification) => Promise<void>>(async () => {});
    const { url } = await start({ notify });
    expect((await api(url, "PUT", "/api/settings", { repo_limits: { solar: 1 }, webhook_url: "http://127.0.0.1:9/hook" })).status).toBe(200);
    const r = await runner(url, { capacity: 1 });
    r.send(session("a"));
    r.send(session("b"));
    await settle(r);
    const prompt = (await api<Run>(url, "POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "p" })).body;
    expect((await r.command("run.start")).command.run_id).toBe(prompt.id);

    r.send({ type: "events", events: [runnerEvent("term-a", 0, { type: "session.ended", outcome: "error", reason: "boom" })] });
    await r.frames.take((f) => f.type === "ack" && f.run_id === "term-a");
    expect(await getRun(url, "term-a")).toMatchObject({ state: "ended" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(notify.mock.calls.filter(([, n]) => n.run.kind === "terminal")).toEqual([]);
  });

  it("does not block deleting its machine and ends with it", async () => {
    const { url } = await start();
    const r = await runner(url);
    r.send(session("del"));
    await settle(r);
    r.ws.close();
    await waitFor(async () => (await api<Machine[]>(url, "GET", "/api/machines")).body[0]?.online, (online) => online === false);
    expect((await api(url, "DELETE", "/api/machines/m1")).status).toBe(204);
    const run = await getRun(url, "term-del");
    expect(run).toMatchObject({ state: "ended" });
    expect((await getEvents(url, "term-del")).at(-1)?.envelope.event).toMatchObject({ state: "ended", reason: "machine m1 was removed" });
  });
});

describe("sandbox report", () => {
  it("shows the sandbox of the hello and clears it when a later hello has none", async () => {
    const { url } = await start();
    const sandbox = { gates: true, sessions: false, dedicated_user: true };
    const first = await runner(url, { sandbox });
    expect((await api<Machine[]>(url, "GET", "/api/machines")).body[0]?.sandbox).toEqual(sandbox);
    first.ws.close();
    await runner(url);
    expect((await api<Machine[]>(url, "GET", "/api/machines")).body[0]).not.toHaveProperty("sandbox");
  });

  it("keeps how the gate sandbox reaches the network and the caches, with the fallback from the proxy", async () => {
    const { url } = await start();
    const sandbox = { gates: true, sessions: true, dedicated_user: true, gate_net: "host" as const, gate_net_fallback: true, gate_cache: "overlay" as const };
    await runner(url, { sandbox });
    expect((await api<Machine[]>(url, "GET", "/api/machines")).body[0]?.sandbox).toEqual(sandbox);
  });
});

describe("metrics", () => {
  const LINE = /^brt_[a-z_]+(\{[a-z_]+="[^"]*"(,[a-z_]+="[^"]*")*\})? -?[0-9.e+-]+$/;

  it("reports counts in the Prometheus text format without prompts, paths or host names", async () => {
    const { url } = await start({ auth: { mode: "on", uiToken: UI_TOKEN, metricsToken: METRICS_TOKEN } });
    const cookie = await login(url, UI_TOKEN);
    const r = await runner(url, { hostname: "secret-host", capacity: 2 });
    await api(url, "PATCH", "/api/machines/m1", { slot_limit: 1 }, cookie);
    const run = (await api<Run>(url, "POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "SECRET-PROMPT" }, cookie)).body;
    const runStart = await r.command("run.start");
    r.send({ type: "command.result", command_id: runStart.command_id, ok: true });
    await api(url, "POST", "/api/runs", { kind: "prompt", repo: "other-repo", prompt: "SECRET-PROMPT" }, cookie);
    r.send(session("m", { cwd: "/home/me/secret-path" }));
    r.send({
      type: "events",
      events: [runnerEvent(run.id, 0, { type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 1.5 } })],
    });
    await r.frames.take((f) => f.type === "ack" && f.run_id === run.id);
    await settle(r);

    const res = await fetch(`${url}/metrics`, { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    const text = await res.text();
    for (const secret of ["SECRET", "secret-host", "secret-path", "solar", "other-repo", "/home"]) expect(text).not.toContain(secret);
    for (const line of text.trimEnd().split("\n")) {
      if (line.startsWith("# HELP brt_") || line.startsWith("# TYPE brt_")) continue;
      expect(line).toMatch(LINE);
    }
    const value = (name: string): number => Number(new RegExp(`^${name.replace(/[{}"]/g, "\\$&")} (.+)$`, "m").exec(text)?.[1]);
    expect(value('brt_runs{kind="prompt",state="preparing"}')).toBe(1);
    expect(value('brt_runs{kind="prompt",state="queued"}')).toBe(1);
    expect(value('brt_runs{kind="terminal",state="running"}')).toBe(1);
    expect(value('brt_runs{kind="ticket",state="ended"}')).toBe(0);
    expect(value("brt_queue_length")).toBe(1);
    expect(value("brt_machines_enrolled")).toBe(1);
    expect(value("brt_machines_online")).toBe(1);
    expect(value("brt_machines_draining")).toBe(0);
    expect(value('brt_slots_used{machine="m1"}')).toBe(1);
    expect(value('brt_slots_offered{machine="m1"}')).toBe(1);
    expect(value("brt_events_stored")).toBeGreaterThan(3);
    expect(value("brt_cost_estimate_usd")).toBe(1.5);
    expect(value("brt_hub_connections")).toBe(1);
    expect(value("brt_logins_failed_total")).toBe(0);
    expect(value("brt_notifications_failed_total")).toBe(0);
    expect(text).toContain("# TYPE brt_logins_failed_total counter");
  });

  it("accepts the metrics bearer token only when one is set", async () => {
    const withToken = await start({ auth: { mode: "on", uiToken: UI_TOKEN, metricsToken: METRICS_TOKEN } });
    const bearer = (token: string): RequestInit => ({ headers: { authorization: `Bearer ${token}` } });
    expect((await fetch(`${withToken.url}/metrics`, bearer(METRICS_TOKEN))).status).toBe(200);
    expect((await fetch(`${withToken.url}/metrics`, bearer("wrong"))).status).toBe(401);
    expect((await fetch(`${withToken.url}/metrics`, bearer(UI_TOKEN))).status).toBe(401);
    expect((await fetch(`${withToken.url}/metrics`)).status).toBe(401);
    expect((await fetch(`${withToken.url}/api/runs`, bearer(METRICS_TOKEN))).status).toBe(401);
    await fetch(`${withToken.url}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: "x" }) });
    expect(await (await fetch(`${withToken.url}/metrics`, bearer(METRICS_TOKEN))).text()).toContain("brt_logins_failed_total 1");

    const without = await start({ auth: { mode: "on", uiToken: UI_TOKEN } });
    expect((await fetch(`${without.url}/metrics`, bearer(METRICS_TOKEN))).status).toBe(401);
    expect((await fetch(`${without.url}/metrics`, { headers: { cookie: await login(without.url, UI_TOKEN) } })).status).toBe(200);
  });

  it("escapes label values", () => {
    const text = renderMetrics({
      runs: [],
      machines: [{ id: 'a"b\\c\nd', online: true, draining: false, offered: 2 }],
      events: 0,
      notificationsFailed: 0,
      terminalSessionsRefused: 0,
      hubConnections: 0,
      loginsFailed: 0,
    });
    expect(text).toContain('brt_slots_offered{machine="a\\"b\\\\c\\nd"} 2');
  });
});
