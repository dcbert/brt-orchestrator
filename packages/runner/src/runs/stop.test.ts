import { existsSync, readFileSync, readdirSync, lstatSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SHUTTING_DOWN, type Command, type MachineToken, type Run, type StoredEvent } from "@brt/protocol";
import { FIXTURES, createFakeDriver, loadFixture } from "@brt/testkit";
import { createServer as createOrchestrator } from "../../../server/src/http/server.ts";
import { api } from "../../../server/src/testing/test-support.ts";
import type { Tracker } from "../forge/adapters.ts";
import type * as Deliver from "../delivery/deliver.ts";
import type * as RepoRemote from "../workspace/repo-remote.ts";
import { createRunner, type Runner } from "./runner.ts";
import { GATES, gh, hub, makeRunner, ofType, prReports, repo, restartRunner, root, runners, stateDir, stopRunner, ticketStart, useTicketFixture, WORKFLOW_ENV, writeGates, ws } from "../testing/ticket-test-support.ts";
import { gitT, must, waitFor } from "../testing/test-support.ts";

// The two short git reads after the clone. A test holds one of them to stop the runner exactly there.
const held = vi.hoisted(() => ({ at: null as "identity" | "origin" | null, reached: false, go: (): void => {} }));
const hold = vi.hoisted(() => async (at: "identity" | "origin"): Promise<void> => {
  if (held.at !== at) return;
  held.at = null;
  held.reached = true;
  await new Promise<void>((resolve) => (held.go = resolve));
});
vi.mock("../delivery/deliver.ts", async (original) => {
  const real = await original<typeof Deliver>();
  return { ...real, gitIdentityProblem: async (...args: Parameters<typeof real.gitIdentityProblem>) => (await hold("identity"), real.gitIdentityProblem(...args)) };
});
vi.mock("../workspace/repo-remote.ts", async (original) => {
  const real = await original<typeof RepoRemote>();
  return { ...real, readEffectiveOrigin: async (cwd: string) => (await hold("origin"), real.readEffectiveOrigin(cwd)) };
});

const promptStart = (run_id: string): Command => ({ type: "run.start", kind: "prompt", run_id, repo: "solar", prompt: "look", limits: {} });

const send = (command_id: string, command: Command): void => must(hub.open).send(JSON.stringify({ type: "command", command_id, command }));

const connected = () => waitFor(() => hub.frames.some((f) => f.type === "heartbeat"));

// Every entry of the state folder with its size and times.
const stateNow = (dir = stateDir): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    const { size, mtimeMs } = lstatSync(path);
    return [`${path} ${size} ${mtimeMs}`, ...(entry.isDirectory() ? stateNow(path) : [])];
  });

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("stop of the runner", () => {
  useTicketFixture();

  let origin: Server | null = null;
  let release = () => {};

  afterEach(() => {
    held.at = null;
    release();
    origin?.closeAllConnections();
    origin?.close();
    origin = null;
  });

  // An origin that takes the connection of git fetch and never answers. Returns whether git asked it.
  const slowOrigin = async (): Promise<() => boolean> => {
    let asked = false;
    origin = createServer(() => {
      asked = true;
    });
    await new Promise<void>((resolve) => must(origin).listen(0, "127.0.0.1", resolve));
    // The host of this origin is not a GitHub host.
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `FORGE_HOST="github.com"\n${WORKFLOW_ENV}`);
    gitT(repo.source, "remote", "set-url", "origin", `http://127.0.0.1:${(origin.address() as AddressInfo).port}/solar.git`);
    return () => asked;
  };

  // A tracker that ignores the abort signal, so stop waits for it.
  const slowTracker = (): { slow: Tracker; asked: () => boolean } => {
    let asked = false;
    const reading = new Promise<void>((resolve) => (release = resolve));
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `TRACKER="slow"\n${WORKFLOW_ENV}`);
    const slow: Tracker = {
      name: "slow",
      reads_keys: false,
      label: (ref) => `#${ref.number}`,
      read: async (ref) => {
        if (ref.number === 99) {
          asked = true;
          await reading;
        }
        return { title: "Slow", body: "", labels: [] };
      },
      comment: async () => null,
    };
    return { slow, asked: () => asked };
  };

  it.each([
    ["a prompt run", promptStart("r1")],
    ["a ticket run", ticketStart("r1")],
  ])("writes nothing to the state folder after it returned while %s was cloned", async (_name, command) => {
    const asked = await slowOrigin();
    const { runner, fake } = makeRunner(undefined, null, { fetch_timeout_ms: 60_000 });
    await connected();
    send("c1", command);
    await waitFor(asked, 20_000);
    const started = Date.now();
    await stopRunner(runner);
    const took = Date.now() - started;
    const before = stateNow();
    must(origin).closeAllConnections();
    await pause(700);
    expect(stateNow()).toEqual(before);
    expect(readdirSync(join(stateDir, "runs"))).toEqual([]);
    expect(took).toBeLessThan(4_000);
    expect(fake.started).toHaveLength(0);
  }, 40_000);

  it("writes nothing after it returned when a step of the prepare ignores the signal", async () => {
    const { slow, asked } = slowTracker();
    const { runner } = makeRunner(undefined, null, { trackers: { slow } });
    await connected();
    send("c1", ticketStart("r1", { ticket: { number: 99 } }));
    await waitFor(asked, 20_000);
    await stopRunner(runner);
    const before = stateNow();
    release();
    await pause(300);
    expect(stateNow()).toEqual(before);
  }, 40_000);

  it("answers a new command with shutting_down, writes nothing for it, and takes the same command after a restart", async () => {
    const { slow, asked } = slowTracker();
    writeGates({ solar: { setup: [], gates: [{ id: "unit", cmd: "sleep 30" }] } });
    const { runner, fake } = makeRunner(undefined, null, { trackers: { slow }, capacity: 9 });
    expect(await hub.command("c0", ticketStart("r0"))).toMatchObject({ ok: true });
    expect(await hub.command("c1", { type: "gates.run", run_id: "r0", round: 0 })).toMatchObject({ ok: true });
    await waitFor(() => ofType("r0", "gate.started").length === 1);
    send("c2", ticketStart("r1", { ticket: { number: 99 } }));
    await waitFor(asked, 20_000);
    const stopping = stopRunner(runner);

    const refused = { ok: false, code: SHUTTING_DOWN, error: expect.stringContaining("shutting down") };
    expect(await hub.command("c3", promptStart("r2"))).toMatchObject(refused);
    expect(await hub.command("c4", ticketStart("r3"))).toMatchObject(refused);
    expect(await hub.command("c5", { type: "run.stop", run_id: "r0" })).toMatchObject(refused);
    expect(await hub.command("c6", { type: "pr.status", run_id: "r0", repo: "acmeco/solar", branch: "feature/GH-12" })).toMatchObject(refused);
    // The round was accepted and then cut: an ok would tell the server that it still runs.
    expect(await hub.command("c1", { type: "gates.run", run_id: "r0", round: 0 })).toMatchObject(refused);
    // Its work is done, so the kept answer is still true.
    expect(await hub.command("c0", ticketStart("r0"))).toMatchObject({ ok: true });
    release();
    await stopping;
    expect(hub.results.get("c2")).toMatchObject([refused]);
    expect(fake.started).toHaveLength(0);
    expect(hub.events("r2")).toEqual([]);
    expect(hub.events("r3")).toEqual([]);
    // Cut before its ticket was read: an event here would take the seq of the first event of another machine.
    expect(hub.events("r1")).toEqual([]);
    expect(prReports()).toEqual([]);
    // A runner from before the code would read a line with the command id as the final answer of that command.
    const lines = readFileSync(join(stateDir, "commands.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.filter((line) => line.code === SHUTTING_DOWN)).toEqual([{ ok: false, code: SHUTTING_DOWN, error: expect.any(String), run_id: "r1" }]);

    writeGates(GATES);
    const second = await restartRunner(undefined, null, { trackers: { slow } });
    expect(await hub.command("c3", promptStart("r2"))).toMatchObject({ ok: true });
    await waitFor(() => second.fake.started.length === 1);
    expect(await hub.command("c2", ticketStart("r1", { ticket: { number: 99 } }))).toMatchObject({ ok: true });
    expect(await hub.command("c1", { type: "gates.run", run_id: "r0", round: 0 })).toMatchObject({ ok: true });
    await waitFor(() => ofType("r0", "gate.started").length === 2);
  }, 60_000);

  it("prepares a run again under the same command after a stop in the clone or in the setup", async () => {
    const good = gitT(repo.source, "remote", "get-url", "origin");
    const asked = await slowOrigin();
    const first = makeRunner(undefined, null, { fetch_timeout_ms: 60_000 });
    await connected();
    send("c1", ticketStart("r1"));
    await waitFor(asked, 20_000);
    await stopRunner(first.runner);
    expect(hub.results.get("c1")).toMatchObject([{ ok: false, code: SHUTTING_DOWN }]);
    expect(ofType("r1", "ticket.fetched")).toHaveLength(1);

    gitT(repo.source, "remote", "set-url", "origin", good);
    writeGates({ solar: { setup: [{ cmd: "sleep 30" }], gates: [] } });
    const second = await restartRunner();
    send("c1", ticketStart("r1"));
    await waitFor(() => ofType("r1", "workspace.prepared").length === 1, 20_000);
    await stopRunner(second.runner);
    expect(hub.results.get("c1")?.at(-1)).toMatchObject({ ok: false, code: SHUTTING_DOWN });
    // A failed setup would stop the run for a person.
    expect(ofType("r1", "setup.finished")).toEqual([]);
    expect(readdirSync(join(stateDir, "runs"))).toEqual([]);

    writeGates(GATES);
    await restartRunner();
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    expect(ofType("r1", "setup.finished")).toMatchObject([{ ok: true }]);
    expect(readFileSync(join(gh.dir, "calls"), "utf8").match(/issue/g)?.length).toBeGreaterThanOrEqual(3);
    expect(runners).toHaveLength(1);
  }, 60_000);

  it.each([
    ["one repo", "origin", {}],
    ["a workspace", "identity", { workspace: "ws", picked_repos: ["solar"] }],
  ] as const)("removes a run of %s that is stopped in the last check of its clone, and takes it again", async (_name, at, over) => {
    held.at = at;
    held.reached = false;
    const command = ticketStart("r1", { ...over, ...("picked_repos" in over ? { picked_repos: [...over.picked_repos] } : {}) } as Parameters<typeof ticketStart>[1]);
    const { runner } = makeRunner();
    await connected();
    send("c1", command);
    await waitFor(() => held.reached || hub.results.has("c1"), 20_000);
    expect(hub.results.get("c1")).toBeUndefined();
    const stopping = stopRunner(runner);
    await pause(100);
    held.go();
    await stopping;
    expect(hub.results.get("c1")).toMatchObject([{ ok: false, code: SHUTTING_DOWN }]);
    expect(ofType("r1", "workspace.prepared")).toEqual([]);
    expect(readdirSync(join(stateDir, "runs"))).toEqual([]);
    await restartRunner();
    expect(await hub.command("c1", command)).toMatchObject({ ok: true });
  }, 40_000);

  it("moves a ticket run cut by the stop to another machine with all its events", async () => {
    const { slow, asked } = slowTracker();
    const server = await createOrchestrator({ auth: { mode: "off" }, dbPath: ":memory:" });
    const start = async (id: string, tracker: Tracker): Promise<Runner> => {
      const { token } = (await api<MachineToken>(server.url, "POST", "/api/machines", { id, labels: [] })).body;
      const runner = createRunner({
        config: { server_url: server.url.replace(/^http/, "ws"), token, machine_id: id, hostname: id, labels: [], state_dir: join(stateDir, id), capacity: 1, workspace_ttl_days: 7, fetch_timeout_ms: 5000 },
        repos: new Map([["solar", repo.source]]),
        workspace_root: ws,
        sandbox: null,
        trackers: { slow: tracker },
        gh: gh.bin,
        driver: createFakeDriver({ messages: loadFixture(FIXTURES.toolUse) }),
        hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
        log: () => {},
      });
      runners.push(runner);
      runner.start();
      return runner;
    };
    try {
      const first = await start("a1", slow);
      const run = (await api<Run>(server.url, "POST", "/api/runs", { kind: "ticket", repo: "solar", ticket_number: 99 })).body;
      await waitFor(asked, 20_000);
      const stopping = stopRunner(first);
      await pause(200);
      release();
      await stopping;
      await start("a2", { ...slow, read: async () => ({ title: "From the second machine", body: "", labels: [] }) });
      const events = async () => (await api<StoredEvent[]>(server.url, "GET", `/api/runs/${run.id}/events`)).body.map((e) => e.envelope);
      let types: string[] = [];
      for (const until = Date.now() + 20_000; !types.includes("session.started") && Date.now() < until; await pause(50)) types = (await events()).map((e) => e.event.type);
      const fromRunner = (await events()).filter((e) => e.origin === "runner");
      expect(new Set(fromRunner.map((e) => e.machine_id))).toEqual(new Set(["a2"]));
      expect(fromRunner[0]).toMatchObject({ seq: 0, event: { type: "ticket.fetched", title: "From the second machine" } });
      expect(types).toContain("session.started");
      expect(types).not.toContain("needs_attention");
    } finally {
      await Promise.all(runners.splice(0).map((r) => r.stop()));
      await server.close();
    }
  }, 60_000);

  it.each([
    ["the baseline", 0],
    ["the round after the work", 1],
  ])("finishes a cut gate round of a running server when only the runner restarts: %s", async (_name, round) => {
    const waits = join(root, "waits");
    const calls = join(root, "calls");
    // The gate hangs in one round as long as the file is there.
    writeFileSync(waits, "");
    writeGates({ solar: { setup: [], gates: [{ id: "unit", cmd: `echo x >> ${calls}; if [ "$(wc -l < ${calls})" -gt ${round} ] && [ -e ${waits} ]; then sleep 30; fi` }] } });
    const server = await createOrchestrator({ auth: { mode: "off" }, dbPath: ":memory:" });
    const { token } = (await api<MachineToken>(server.url, "POST", "/api/machines", { id: "a1", labels: [] })).body;
    const start = (): Runner => {
      const runner = createRunner({
        config: { server_url: server.url.replace(/^http/, "ws"), token, machine_id: "a1", hostname: "a1", labels: [], state_dir: stateDir, capacity: 1, workspace_ttl_days: 7, fetch_timeout_ms: 5000 },
        repos: new Map([["solar", repo.source]]),
        workspace_root: ws,
        sandbox: null,
        gh: gh.bin,
        driver: createFakeDriver({ messages: loadFixture(FIXTURES.toolUse), distinctSessionIds: true }),
        hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
        log: () => {},
      });
      runners.push(runner);
      runner.start();
      return runner;
    };
    try {
      const first = start();
      const run = (await api<Run>(server.url, "POST", "/api/runs", { kind: "ticket", repo: "solar", ticket_number: 12 })).body;
      const events = () => server.orchestrator.store.eventsAfter(run.id, 0).map((e) => e.envelope.event);
      const ended = () => events().filter((e) => e.type === "gates.finished" && e.round === round).length;
      const called = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").length : 0);
      await waitFor(() => events().some((e) => e.type === "gate.started" && e.round === round), 20_000);
      // The event comes before the command writes its line.
      await waitFor(() => called() === round + 1, 20_000);
      await stopRunner(first);
      expect(ended()).toBe(0);
      unlinkSync(waits);
      start();
      await waitFor(() => ended() === 1, 20_000);
      await pause(300);
      expect(ended()).toBe(1);
      expect(events().filter((e) => e.type === "gate.finished" && e.round === round)).toHaveLength(1);
      expect(events().filter((e) => e.type === "gates.verdict" && e.round === round)).toHaveLength(round);
      expect(called()).toBeGreaterThanOrEqual(round + 2);
    } finally {
      await Promise.all(runners.splice(0).map((r) => r.stop()));
      await server.close();
    }
  }, 60_000);

  it("does not run a gate round again whose end was spooled before a crash", async () => {
    const { runner } = makeRunner();
    await connected();
    await hub.command("c1", ticketStart("r1"));
    hub.ack = false;
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    await stopRunner(runner);
    // As a crash leaves it: the event is in the spool, the round is not in the record.
    const path = join(stateDir, "runs", "r1", "brt-run.json");
    const record = JSON.parse(readFileSync(path, "utf8")) as { rounds_done: number[] };
    expect(record.rounds_done).toEqual([0]);
    writeFileSync(path, JSON.stringify({ ...record, rounds_done: [] }));
    const seen = ofType("r1", "gate.started").length;
    await restartRunner();
    expect(await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 })).toMatchObject({ ok: true });
    await pause(500);
    expect(ofType("r1", "gate.started")).toHaveLength(seen);
  }, 40_000);

  it("keeps the answer of a run that a person stopped while it was prepared", async () => {
    const asked = await slowOrigin();
    makeRunner(undefined, null, { fetch_timeout_ms: 60_000 });
    await connected();
    send("c1", ticketStart("r1"));
    await waitFor(asked, 20_000);
    expect(await hub.command("c2", { type: "run.stop", run_id: "r1" })).toMatchObject({ ok: true });
    await waitFor(() => (hub.results.get("c1")?.length ?? 0) === 1);
    expect(hub.results.get("c1")?.[0]).not.toHaveProperty("code");
    expect(readFileSync(join(stateDir, "commands.jsonl"), "utf8")).toContain('"command_id":"c1"');
    await waitFor(() => readdirSync(join(stateDir, "runs")).length === 0);
  }, 40_000);
});
