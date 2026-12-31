import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_PREFLIGHT_RUN_ERROR, Machine as MachineSchema, PROTOCOL_VERSION, PREFLIGHT_RUN, PREFLIGHT_RUN_GAP_MS, preflightRunError, type Machine, type MachineToken, type Preflight, type ServerFrame } from "@brt/protocol";
import { Orchestrator, type RunnerConn } from "./orchestrator.ts";
import { createServer, type RunningServer, type ServerOptions } from "../http/server.ts";
import { Store } from "../store/store.ts";
import { api, connectFeed, connectRunner, login, type FakeFeed, type FakeRunner } from "../testing/test-support.ts";

const servers: RunningServer[] = [];
const sockets: { close(): void }[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const socket of sockets.splice(0)) socket.close();
  for (const server of servers.splice(0)) await server.close();
});

type Ask = Extract<ServerFrame, { type: "preflight.run" }>;
type MachineFrame = { type: "machine"; machine: Machine; preflight_unchanged?: true };

const preflight = (finishedAt: string, status: "ok" | "failed" = "failed"): Preflight => ({
  finished_at: finishedAt,
  duration_ms: 40,
  checks: [{ id: "git_identity", status, message: status === "ok" ? "git has an identity" : "git has no identity" }],
});

async function setup(hello: Parameters<typeof connectRunner>[2] = {}, over: Partial<ServerOptions> = {}): Promise<{ url: string; runner: FakeRunner; feed: FakeFeed }> {
  const server = await createServer({ auth: { mode: "off" }, dbPath: ":memory:", ...over });
  servers.push(server);
  const res = await api<MachineToken>(server.url, "POST", "/api/machines", { id: "m1", labels: [] });
  const runner = await connectRunner(server.url, res.body.token, { capabilities: ["ticket", PREFLIGHT_RUN], preflight: preflight("2026-12-20T10:00:00.000Z"), ...hello });
  runner.ws.on("error", () => {});
  const feed = await connectFeed(server.url);
  sockets.push(runner.ws, feed.ws);
  return { url: server.url, runner, feed };
}

const ask = (url: string, id = "m1") => api<Machine | { error: string }>(url, "POST", `/api/machines/${id}/preflight`);
const asked = (r: FakeRunner) => r.frames.take<Ask>((f) => f.type === "preflight.run");
const machineFrame = (feed: FakeFeed, match: (frame: MachineFrame) => boolean) =>
  feed.frames.take<MachineFrame>((f) => f.type === "machine" && f.machine.id === "m1" && match(f as MachineFrame));

describe("POST /api/machines/:id/preflight", () => {
  it("asks the runner, shows the run in the feed, and the new preflight with a fresh time when it ends", async () => {
    const { url, runner, feed } = await setup();
    const res = await ask(url);
    expect(res.status).toBe(202);
    expect((res.body as Machine).preflight_run).toEqual({ started_at: expect.any(String), wait_ms: expect.any(Number) });
    const frame = await asked(runner);
    await machineFrame(feed, (f) => f.machine.preflight_run !== undefined && f.machine.preflight_run.finished_at === undefined);

    // The same checks as before: only the time is new.
    runner.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [], preflight: preflight("2026-12-20T10:30:00.000Z") });
    runner.send({ type: "preflight.run", request_id: frame.request_id, ok: true });
    const done = await machineFrame(feed, (f) => f.machine.preflight_run?.finished_at !== undefined);
    expect(done.preflight_unchanged).toBeUndefined();
    expect(done.machine.preflight?.finished_at).toBe("2026-12-20T10:30:00.000Z");
    expect(done.machine.preflight_run).toMatchObject({ changed: false });
    expect(done.machine.preflight_run).not.toHaveProperty("error");
  });

  it("says when the checks changed", async () => {
    const { url, runner, feed } = await setup();
    await ask(url);
    const frame = await asked(runner);
    runner.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [], preflight: preflight("2026-12-20T10:30:00.000Z", "ok") });
    runner.send({ type: "preflight.run", request_id: frame.request_id, ok: true });
    const done = await machineFrame(feed, (f) => f.machine.preflight_run?.finished_at !== undefined);
    expect(done.machine.preflight_run?.changed).toBe(true);
    expect(done.machine.preflight?.checks[0]?.status).toBe("ok");
  });

  it("refuses a second request while one runs, and starts nothing", async () => {
    const { url, runner } = await setup();
    expect((await ask(url)).status).toBe(202);
    await asked(runner);
    const second = await ask(url);
    expect(second).toEqual({ status: 409, body: { error: "The preflight of machine worker-1 is running. Its result shows here when it ends." } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(runner.frames.seen.filter((f) => f.type === "preflight.run")).toHaveLength(1);
  });

  it("refuses a new request within the minimum gap, with Retry-After", async () => {
    const { url, runner } = await setup();
    await ask(url);
    const frame = await asked(runner);
    runner.send({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [], preflight: preflight("2026-12-20T10:30:00.000Z") });
    runner.send({ type: "preflight.run", request_id: frame.request_id, ok: true });
    await vi.waitFor(async () => expect(((await api<Machine[]>(url, "GET", "/api/machines")).body[0] as Machine).preflight_run?.finished_at).toBeDefined());
    const listed = ((await api<Machine[]>(url, "GET", "/api/machines")).body[0] as Machine).preflight_run;
    expect(listed?.error).toBeUndefined();
    expect(listed?.wait_ms).toBeGreaterThan(0);
    expect(listed?.wait_ms).toBeLessThanOrEqual(PREFLIGHT_RUN_GAP_MS);
    const res = await fetch(`${url}/api/machines/m1/preflight`, { method: "POST" });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(res.headers.get("retry-after"))).toBeLessThanOrEqual(PREFLIGHT_RUN_GAP_MS / 1000);
    expect(((await res.json()) as { error: string }).error).toMatch(/^The preflight of machine worker-1 ran less than 30 s ago\. Run it again in \d+ s\.$/);
  });

  it("gives an older runner without the capability a 409 and sends it nothing", async () => {
    const { url, runner } = await setup({ capabilities: ["ticket"] });
    const res = await ask(url);
    expect(res.status).toBe(409);
    expect((res.body as { error: string }).error).toBe(
      "The runner of machine worker-1 cannot run the preflight on demand. Upgrade the runner. Until then it runs the preflight at its start and every BRT_PREFLIGHT_INTERVAL_MIN minutes.",
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(runner.frames.seen.some((f) => f.type === "preflight.run")).toBe(false);
  });

  it("refuses an offline, a disabled, a draining and an unknown machine", async () => {
    const { url, runner } = await setup();
    await api(url, "PATCH", "/api/machines/m1", { draining: true });
    expect(await ask(url)).toEqual({ status: 409, body: { error: "Machine worker-1 is draining. Resume it to run its preflight now." } });
    await api(url, "PATCH", "/api/machines/m1", { draining: false });
    runner.ws.close();
    await runner.closed;
    await vi.waitFor(async () => expect(((await api<Machine[]>(url, "GET", "/api/machines")).body[0] as Machine).online).toBe(false));
    expect(await ask(url)).toEqual({ status: 409, body: { error: "Machine worker-1 is offline. Its runner runs the preflight when it connects." } });
    await api(url, "PATCH", "/api/machines/m1", { enabled: false });
    expect(await ask(url)).toEqual({ status: 409, body: { error: "Machine worker-1 is disabled. Enable it to run its preflight." } });
    expect((await ask(url, "nope")).status).toBe(404);
    expect((await api(url, "GET", "/api/machines/m1/preflight")).status).toBe(405);
  });

  it("ends the run with the reason when the runner fails, goes offline, or does not answer in time", async () => {
    const { url, runner, feed } = await setup({}, { preflightRunTimeoutMs: 1000 });
    await ask(url);
    let frame = await asked(runner);
    runner.send({ type: "preflight.run", request_id: frame.request_id, ok: false, code: "stopped", error: "the preflight stopped on the runner; the runner's log says why" });
    let done = await machineFrame(feed, (f) => f.machine.preflight_run?.finished_at !== undefined);
    expect(done.machine.preflight_run?.error).toBe("The preflight of machine worker-1 did not finish: the preflight stopped on the runner; the runner's log says why");

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + PREFLIGHT_RUN_GAP_MS);
    await ask(url);
    frame = await asked(runner);
    done = await machineFrame(feed, (f) => f.machine.preflight_run?.error?.includes("did not finish the preflight in") === true);
    expect(done.machine.preflight_run?.error).toBe("Machine worker-1 did not finish the preflight in 1 s. The runner's log says why.");
    // A late answer changes nothing.
    runner.send({ type: "preflight.run", request_id: frame.request_id, ok: true });

    vi.setSystemTime(Date.now() + PREFLIGHT_RUN_GAP_MS);
    await ask(url);
    await asked(runner);
    runner.ws.close();
    done = await machineFrame(feed, (f) => f.machine.preflight_run?.error?.includes("offline") === true);
    expect(done.machine.preflight_run?.error).toBe("Machine worker-1 went offline before the preflight ended.");
  });

  it("ignores an answer with another request id", async () => {
    const { url, runner } = await setup();
    await ask(url);
    await asked(runner);
    runner.send({ type: "preflight.run", request_id: "forged", ok: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(((await api<Machine[]>(url, "GET", "/api/machines")).body[0] as Machine).preflight_run?.finished_at).toBeUndefined();
  });

  it("needs a login", async () => {
    const server = await createServer({ auth: { mode: "on", uiToken: "ui-token-for-tests" }, runnerToken: "runner-token", dbPath: ":memory:" });
    servers.push(server);
    const runner = await connectRunner(server.url, "runner-token", { capabilities: ["ticket", PREFLIGHT_RUN] });
    sockets.push(runner.ws);
    expect(await ask(server.url)).toEqual({ status: 401, body: { error: "login required" } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(runner.frames.seen.some((f) => f.type === "preflight.run")).toBe(false);
    const cookie = await login(server.url, "ui-token-for-tests");
    expect((await api(server.url, "POST", "/api/machines/m1/preflight", undefined, cookie)).status).toBe(202);
    await asked(runner);
  });

  it("ends with an error when the runner answers ok without a new preflight", async () => {
    const { url, runner, feed } = await setup();
    await ask(url);
    const frame = await asked(runner);
    runner.send({ type: "preflight.run", request_id: frame.request_id, ok: true });
    const done = await machineFrame(feed, (f) => f.machine.preflight_run?.finished_at !== undefined);
    expect(done.machine.preflight_run?.error).toBe("Machine worker-1: the runner answered but sent no new result.");
    expect(done.machine.preflight_run).not.toHaveProperty("changed");
  });

  it("shows only known runner reasons: a free text or an unknown code becomes one generic text", async () => {
    const { url, runner, feed } = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const answer of [{ error: "rm -rf /home/someone/secret-path failed" }, { code: "toString", error: "x" }, { code: "new_code", error: "y" }]) {
      vi.setSystemTime(Date.now() + PREFLIGHT_RUN_GAP_MS);
      await ask(url);
      const frame = await asked(runner);
      runner.send({ type: "preflight.run", request_id: frame.request_id, ok: false, ...answer });
      const done = await machineFrame(feed, (f) => f.machine.preflight_run?.finished_at !== undefined);
      expect(done.machine.preflight_run?.error).toBe("The preflight of machine worker-1 did not finish: the runner gave no known reason; the runner's log says why");
    }
  });

  it("keeps every error within the schema for a very long host name, so the machine list still parses", async () => {
    const hostname = "h".repeat(400);
    const { url, runner, feed } = await setup({ hostname }, { preflightRunTimeoutMs: 1000 });
    const list = async () => MachineSchema.array().safeParse((await api(url, "GET", "/api/machines")).body);
    const shortName = `${"h".repeat(59)}…`;
    vi.useFakeTimers({ toFake: ["Date"] });

    await ask(url);
    const frame = await asked(runner);
    runner.send({ type: "preflight.run", request_id: frame.request_id, ok: false, error: "e".repeat(300) });
    let done = await machineFrame(feed, (f) => f.machine.preflight_run?.finished_at !== undefined);
    expect(done.machine.preflight_run?.error).toBe(`The preflight of machine ${shortName} did not finish: the runner gave no known reason; the runner's log says why`);
    expect((await list()).success).toBe(true);

    vi.setSystemTime(Date.now() + PREFLIGHT_RUN_GAP_MS);
    await ask(url);
    await asked(runner);
    done = await machineFrame(feed, (f) => f.machine.preflight_run?.error?.includes("did not finish the preflight in") === true);
    expect(done.machine.preflight_run?.error).toBe(`Machine ${shortName} did not finish the preflight in 1 s. The runner's log says why.`);
    expect((await list()).success).toBe(true);

    vi.setSystemTime(Date.now() + PREFLIGHT_RUN_GAP_MS);
    await ask(url);
    await asked(runner);
    runner.ws.close();
    done = await machineFrame(feed, (f) => f.machine.preflight_run?.error?.includes("offline") === true);
    expect(done.machine.preflight_run?.error).toBe(`Machine ${shortName} went offline before the preflight ended.`);
    expect((await list()).success).toBe(true);
    expect(preflightRunError("x".repeat(900))).toHaveLength(MAX_PREFLIGHT_RUN_ERROR);
  });

  it("leaves no timer and no waiting request when the machine is removed before its socket closes", () => {
    vi.useFakeTimers();
    const orchestrator = new Orchestrator({ store: new Store(":memory:") });
    const { token } = orchestrator.enrolMachine({ id: "m1", labels: [] });
    const auth = orchestrator.authenticateHub(`Bearer ${token}`);
    if (typeof auth === "number") throw new Error(`hub auth failed: ${auth}`);
    const sent: unknown[] = [];
    const conn: RunnerConn = { send: (frame) => (sent.push(frame), true), close: () => {} };
    orchestrator.runnerHello(conn, { type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m1", hostname: "w", runner_version: "0", labels: [], repos: [], capacity: 1, capabilities: [PREFLIGHT_RUN] }, auth);
    const before = vi.getTimerCount();
    orchestrator.runPreflight("m1");
    expect(vi.getTimerCount()).toBe(before + 1);
    // Disabling marks the machine offline; this fake socket never reports its close.
    orchestrator.updateMachine("m1", { enabled: false });
    orchestrator.deleteMachine("m1");
    expect(vi.getTimerCount()).toBe(before);
    orchestrator.runnerClosed(conn, "m1");
    vi.runOnlyPendingTimers();
    orchestrator.close();
  });
});
