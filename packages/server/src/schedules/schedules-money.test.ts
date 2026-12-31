import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { Event, Run, Schedule } from "@brt/protocol";
import { DAILY, LISTS, RUNNER_TOKEN, answer, fire, history, makeSchedule, nextAsk, runsByTicket, tickets, world, type World } from "../testing/test-support-schedules.ts";
import { api, connectRunner, runnerEvent } from "../testing/test-support.ts";

const NIGHT = "2026-03-10T02:00:05Z";

const listed = async (w: World): Promise<Schedule[]> => (await api<{ schedules: Schedule[] }>(w.url, "GET", "/api/schedules", undefined, w.cookie)).body.schedules;
const spent = async (w: World): Promise<number | undefined> => (await listed(w))[0]?.spent_today_usd;

const usage = (cost: number): Event => ({ type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: cost } });
const started: Event = { type: "session.started", model: "m", cwd: "/w/web-shop", permission_mode: "dontAsk", stage: "implement" };

let seq = 0;
async function emit(w: World, run: Run, session_id: string, event: Event): Promise<void> {
  const before = w.server.orchestrator.store.eventsAfter(run.id, 0).length;
  w.runner.send({ type: "events", events: [runnerEvent(run.id, seq++, event, { session_id })] });
  await expect.poll(() => w.server.orchestrator.store.eventsAfter(run.id, 0).length).toBeGreaterThan(before);
}

// The person discards the run and the runner stops it.
async function discard(w: World, run: Run): Promise<void> {
  w.server.orchestrator.stop(run.id);
  const stop = await w.runner.command("run.stop");
  w.runner.send({ type: "command.result", command_id: stop.command_id, ok: true });
  await expect.poll(() => w.server.orchestrator.store.getRun(run.id)?.state).toBe("discarded");
}

describe("the money of a day", () => {
  it("counts what a run cost after midnight on the new day", async () => {
    const w = await world();
    await makeSchedule(w, { time: "23:59", daily_limit_usd: 5, max_runs: 1 });
    await fire(w, [1], "2026-03-10T23:59:05Z");
    const [run] = runsByTicket(w) as [Run];
    w.clock.now = Date.parse("2026-03-11T00:20:00Z");
    await emit(w, run, "s1", started);
    await emit(w, run, "s1", usage(4.5));
    await discard(w, run);
    expect(await spent(w)).toBe(4.5);
    w.clock.now = Date.parse("2026-03-12T09:00:00Z");
    expect(await spent(w)).toBe(0);
  });

  it("counts the whole limit when a session never said what it cost", async () => {
    const w = await world();
    await makeSchedule(w, { max_runs: 1 });
    await fire(w, [1], NIGHT);
    const [run] = runsByTicket(w) as [Run];
    await emit(w, run, "s1", started);
    await emit(w, run, "s1", usage(1));
    // A second session is lost before it reports.
    await emit(w, run, "s2", { ...started, stage: "review", read_only: true });
    await discard(w, run);
    expect(await spent(w)).toBe(5);
  });

  it("keeps what the runs of a deleted schedule cost for a new one with the same repo and label", async () => {
    const w = await world();
    const first = await makeSchedule(w, { daily_limit_usd: 10 });
    await fire(w, [1, 2], NIGHT);
    expect((await api(w.url, "DELETE", `/api/schedules/${first.id}`, undefined, w.cookie)).status).toBe(204);
    // The forge does not see capitals in a label.
    const second = await makeSchedule(w, { daily_limit_usd: 10, label: "BRT" });
    expect(second.spent_today_usd).toBe(10);
    expect((await api<{ outcome: string }>(w.url, "POST", `/api/schedules/${second.id}/run`, undefined, w.cookie)).body.outcome).toBe("skipped");
    expect((await makeSchedule(w, { label: "other" })).spent_today_usd).toBe(0);
  });

  it("reads the runs at work and of today, never all of them", async () => {
    const w = await world();
    await makeSchedule(w);
    await fire(w, [1], NIGHT);
    const all = vi.spyOn(w.server.orchestrator.store, "listRuns");
    await listed(w);
    w.clock.now = Date.parse("2026-03-11T02:00:00Z");
    w.server.schedules.tick();
    const ask = await nextAsk(w);
    all.mockClear();
    answer(w, ask, [1]);
    await w.server.schedules.settled();
    expect(all).not.toHaveBeenCalled();
  });
});

describe("the machines a schedule asks and uses", () => {
  const remote = { alias: "web-shop", forge: "github", project: "acme/web-shop", origin: "https://github.com/acme/web-shop.git" };

  it("asks one machine for one schedule after the other, each with its own time limit", async () => {
    const w = await world();
    const a = await makeSchedule(w, { name: "a" });
    const b = await makeSchedule(w, { name: "b", label: "bug" });
    w.clock.now = Date.parse(NIGHT);
    w.server.schedules.tick();
    const first = await nextAsk(w);
    await listed(w);
    expect(w.runner.frames.seen.filter((frame) => frame.type === "ticket.list")).toHaveLength(1);
    answer(w, first, [1]);
    answer(w, await nextAsk(w), [2]);
    await w.server.schedules.settled();
    for (const { id } of [a, b]) expect((await history(w, id))[0]).toMatchObject({ outcome: "started" });
  });

  it("places a run only on a machine with the forge project of the machine that listed its ticket", async () => {
    const w = await world({}, { repo_remotes: [remote], capacity: 1 });
    const other = await connectRunner(w.url, RUNNER_TOKEN, { machine_id: "m9", repos: ["web-shop"], capacity: 20, capabilities: LISTS });
    await makeSchedule(w);
    await fire(w, [1, 2], NIGHT);
    expect(runsByTicket(w).map((run) => run.schedule?.forge)).toEqual(["github.com/acme/web-shop", "github.com/acme/web-shop"]);
    // The second waits: the machine with no known project is free.
    expect(runsByTicket(w).map((run) => run.machine_id)).toEqual(["m1", null]);
    other.ws.close();
  });

  it("pins the run to the machine that listed it when no machine names its project", async () => {
    const w = await world({}, { capacity: 1 });
    const other = await connectRunner(w.url, RUNNER_TOKEN, { machine_id: "m9", repos: ["web-shop"], capacity: 20, capabilities: ["ticket"] });
    await makeSchedule(w);
    await fire(w, [1, 2], NIGHT);
    expect(runsByTicket(w).map((run) => run.machine_id)).toEqual(["m1", null]);
    other.ws.close();
  });

  it("takes two aliases of one forge project for one ticket", async () => {
    const w = await world({}, { repos: ["web-shop", "shop-copy"], repo_remotes: [remote, { ...remote, alias: "shop-copy" }] });
    await makeSchedule(w);
    const copy = await makeSchedule(w, { repo: "shop-copy", time: "03:00" });
    await fire(w, [7], NIGHT);
    await fire(w, [7], "2026-03-10T03:00:05Z");
    expect(tickets(w)).toEqual([7]);
    expect((await history(w, copy.id))[0]).toMatchObject({ outcome: "nothing_new" });
  });
});

describe("a schedule that needs attention", () => {
  it("still shows, can be switched off and deleted with a time zone the server does not know", async () => {
    const w = await world();
    const { id } = await makeSchedule(w);
    await makeSchedule(w, { name: "fine", label: "bug" });
    const db = new DatabaseSync(w.dbPath);
    db.prepare("UPDATE schedules SET data = json_set(data, '$.time_zone', 'Mars/Olympus') WHERE id = ?").run(id);
    db.close();
    w.clock.now = Date.parse(NIGHT);
    const answered = await api<{ schedules: Schedule[] }>(w.url, "GET", "/api/schedules", undefined, w.cookie);
    expect(answered.status).toBe(200);
    expect(answered.body.schedules[0]).toMatchObject({ unavailable: expect.stringContaining("time zone Mars/Olympus") });
    w.server.schedules.tick();
    w.server.schedules.tick();
    answer(w, await nextAsk(w), []);
    await w.server.schedules.settled();
    expect(await history(w, id)).toMatchObject([{ outcome: "failed" }]);
    expect(w.told).toHaveLength(1);
    expect((await api(w.url, "PATCH", `/api/schedules/${id}`, { enabled: false }, w.cookie)).status).toBe(200);
    expect((await api(w.url, "PATCH", `/api/schedules/${id}`, { enabled: true }, w.cookie)).status).toBe(409);
    expect((await api(w.url, "DELETE", `/api/schedules/${id}`, undefined, w.cookie)).status).toBe(204);
  });

  it("counts the next time again after the clock jumped forward and back", async () => {
    const w = await world();
    const { id } = await makeSchedule(w);
    w.clock.now = Date.parse("2027-03-10T12:00:00Z");
    w.server.schedules.tick();
    await w.server.schedules.settled();
    w.clock.now = Date.parse("2026-03-10T01:00:00Z");
    w.server.schedules.tick();
    // The time of the 10th was already taken as missed; the next one is not a year away.
    expect((await listed(w))[0]?.next_at).toBe("2026-03-11T02:00:00.000Z");
    await fire(w, [1], "2026-03-11T02:00:05Z");
    expect(tickets(w)).toEqual([1]);
    expect((await history(w, id))[0]).toMatchObject({ outcome: "started" });
  });

  it("sends one message for missed times, and again after a check that went well", async () => {
    const w = await world();
    await makeSchedule(w);
    for (const day of ["11", "12"]) {
      w.clock.now = Date.parse(`2026-03-${day}T09:00:00Z`);
      w.server.schedules.tick();
    }
    await expect.poll(() => w.told).toMatchObject([{ outcome: "missed" }]);
    await fire(w, [], "2026-03-13T02:00:00Z");
    w.clock.now = Date.parse("2026-03-14T09:00:00Z");
    w.server.schedules.tick();
    await expect.poll(() => w.told).toHaveLength(2);
  });

  it("sends one message for a check that a restart cut off", async () => {
    const first = await world();
    await makeSchedule(first);
    first.clock.now = Date.parse(NIGHT);
    first.server.schedules.tick();
    await nextAsk(first);
    await first.server.close();
    const second = await world({ dbPath: first.dbPath }, {}, first.clock);
    await expect.poll(() => second.told).toMatchObject([{ outcome: "interrupted" }]);
  });

  it("refuses a name with a hidden or no visible character", async () => {
    const w = await world();
    for (const name of ["a\u0000b", "a\u202Eb", "\u200B"]) expect((await api(w.url, "POST", "/api/schedules", { ...DAILY, name }, w.cookie)).status, JSON.stringify(name)).toBe(400);
  });
});

describe("the preset of a scheduled run", () => {
  it("is the default preset of the project when the schedule names none", async () => {
    const w = await world();
    w.server.orchestrator.putSettings({ ...w.server.orchestrator.settings, projects: [{ id: "shop", name: "Shop", repos: ["web-shop"], workspaces: [], colour: "blue", default_preset: "quick" }] });
    await makeSchedule(w, { max_runs: 1 });
    await fire(w, [1], NIGHT);
    expect(runsByTicket(w)[0]).toMatchObject({ preset: { id: "quick" }, limits: { max_cost_usd: 5 } });
  });
});
