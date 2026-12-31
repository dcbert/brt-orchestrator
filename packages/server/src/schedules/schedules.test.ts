import { describe, expect, it } from "vitest";
import { DAILY, answer, fire, history, issue, makeSchedule, nextAsk, runsByTicket, tickets, world } from "../testing/test-support-schedules.ts";
import { api } from "../testing/test-support.ts";

const NIGHT = "2026-03-10T02:00:05Z";

describe("a schedule at its time", () => {
  it("starts the oldest tickets as runs a person approves, and nothing when there is nothing new", async () => {
    const w = await world();
    const schedule = await makeSchedule(w);
    expect(schedule.next_at).toBe("2026-03-10T02:00:00.000Z");
    // Not yet.
    w.server.schedules.tick();

    w.clock.now = Date.parse(NIGHT);
    w.server.schedules.tick();
    const ask = await nextAsk(w);
    expect(ask).toMatchObject({ repo: "web-shop", label: "brt" });
    answer(w, ask, [31, 12, 12, 20]);
    await w.server.schedules.settled();

    expect(tickets(w)).toEqual([12, 20]);
    expect(runsByTicket(w)[0]).toMatchObject({ kind: "ticket", repo: "web-shop", limits: { max_cost_usd: 5 }, started_through: "schedule", schedule: { id: schedule.id, name: "nightly" } });
    expect(runsByTicket(w)[0]?.started_by).toBeUndefined();
    expect((await history(w, schedule.id))[0]).toMatchObject({ outcome: "started", trigger: "time", runs: [{ ticket: 12 }, { ticket: 20 }] });

    // Next night: 31 is new, the other two have a run of this schedule.
    await fire(w, [12, 20, 31], "2026-03-11T02:00:00Z");
    expect(tickets(w)).toEqual([12, 20, 31]);
    await fire(w, [12, 20, 31], "2026-03-12T02:00:00Z");
    expect(tickets(w)).toEqual([12, 20, 31]);
    expect((await history(w, schedule.id))[0]).toMatchObject({ outcome: "nothing_new", runs: [] });

    // Also after their runs ended.
    for (const run of runsByTicket(w)) w.server.orchestrator.stop(run.id);
    await fire(w, [12, 20, 31], "2026-03-13T02:00:00Z");
    expect(tickets(w)).toEqual([12, 20, 31]);
    expect(w.told).toEqual([]);
  });

  it("starts each ticket once with two timers, a clock that goes back, and a second timer", async () => {
    const w = await world();
    const schedule = await makeSchedule(w, { max_runs: 10 });
    w.clock.now = Date.parse(NIGHT);
    w.server.schedules.tick();
    w.server.schedules.tick();
    answer(w, await nextAsk(w), [1]);
    await w.server.schedules.settled();

    w.clock.now = Date.parse("2026-03-10T01:00:00Z");
    w.server.schedules.tick();
    w.clock.now = Date.parse(NIGHT);
    w.server.schedules.tick();
    await w.server.schedules.settled();

    expect(tickets(w)).toEqual([1]);
    expect((await history(w, schedule.id)).length).toBe(1);
    expect(w.runner.frames.seen.filter((frame) => frame.type === "ticket.list")).toHaveLength(1);
  });

  it("is not made up when it is noticed late, and writes it down once", async () => {
    const w = await world();
    const schedule = await makeSchedule(w);
    w.clock.now = Date.parse("2026-03-14T09:00:00Z");
    w.server.schedules.tick();
    w.server.schedules.tick();
    await w.server.schedules.settled();

    expect(tickets(w)).toEqual([]);
    expect(await history(w, schedule.id)).toMatchObject([{ outcome: "missed" }]);
    expect((await api<{ schedules: { next_at: string }[] }>(w.url, "GET", "/api/schedules", undefined, w.cookie)).body.schedules[0]?.next_at).toBe("2026-03-15T02:00:00.000Z");
  });

  it("does not run a time twice after a restart, and says that the check was cut off", async () => {
    const first = await world();
    const schedule = await makeSchedule(first);
    first.clock.now = Date.parse(NIGHT);
    first.server.schedules.tick();
    await nextAsk(first);
    await first.server.close();

    const again = await world({ dbPath: first.dbPath }, {}, first.clock);
    again.server.schedules.tick();
    await again.server.schedules.settled();
    expect(tickets(again)).toEqual([]);
    expect(await history(again, schedule.id)).toMatchObject([{ outcome: "interrupted", trigger: "time" }]);
    // The next time finds the tickets.
    await fire(again, [4], "2026-03-11T02:00:00Z");
    expect(tickets(again)).toEqual([4]);
  });

  it("runs after a restart that ends shortly after the set time", async () => {
    const first = await world();
    await makeSchedule(first);
    await first.server.close();
    first.clock.now = Date.parse("2026-03-10T02:03:00Z");
    const again = await world({ dbPath: first.dbPath }, {}, first.clock);
    await fire(again, [4]);
    expect(tickets(again)).toEqual([4]);
  });
});

describe("Run now and a person", () => {
  it("refuses a second Run now while the first is at work, and starts nothing twice after it", async () => {
    const w = await world();
    const { id } = await makeSchedule(w, { enabled: false });
    const run = () => api<{ outcome: string }>(w.url, "POST", `/api/schedules/${id}/run`, undefined, w.cookie);
    const first = run();
    const ask = await nextAsk(w);
    expect((await run()).status).toBe(409);
    answer(w, ask, [7]);
    expect((await first).body).toMatchObject({ outcome: "started", trigger: "run_now", runs: [{ ticket: 7 }] });
    expect(runsByTicket(w)[0]?.started_by?.name).toBe("Ana");

    const second = run();
    answer(w, await nextAsk(w), [7]);
    expect((await second).body).toMatchObject({ outcome: "nothing_new" });
    expect(tickets(w)).toEqual([7]);
  });

  it("skips a ticket that a person started while the schedule was checking", async () => {
    const w = await world();
    const { id } = await makeSchedule(w);
    w.clock.now = Date.parse(NIGHT);
    w.server.schedules.tick();
    const ask = await nextAsk(w);
    const manual = await api(w.url, "POST", "/api/runs", { kind: "ticket", repo: "web-shop", ticket_number: 7 }, w.cookie);
    expect(manual.status).toBe(201);
    answer(w, ask, [7, 8]);
    await w.server.schedules.settled();
    expect(tickets(w)).toEqual([7, 8]);
    expect((await history(w, id))[0]).toMatchObject({ runs: [{ ticket: 8 }] });
    // A person can always start it again.
    expect((await api(w.url, "POST", "/api/runs", { kind: "ticket", repo: "web-shop", ticket_number: 8 }, w.cookie)).status).toBe(201);
  });

  it("starts nothing when the schedule is changed or switched off while it checks", async () => {
    const w = await world();
    const { id } = await makeSchedule(w);
    w.clock.now = Date.parse(NIGHT);
    w.server.schedules.tick();
    const ask = await nextAsk(w);
    expect((await api(w.url, "PATCH", `/api/schedules/${id}`, { enabled: false }, w.cookie)).status).toBe(200);
    answer(w, ask, [7]);
    await w.server.schedules.settled();
    expect(tickets(w)).toEqual([]);
    expect((await history(w, id))[0]).toMatchObject({ outcome: "skipped", reason: "the schedule was changed while it checked" });
  });
});

describe("the limit per day", () => {
  it("holds a run whose cost limit does not fit, sends one message, and starts again the next day", async () => {
    const w = await world();
    const { id } = await makeSchedule(w, { max_runs: 10, daily_limit_usd: 12 });
    await fire(w, [1, 2, 3], NIGHT);
    expect(tickets(w)).toEqual([1, 2]);
    expect((await history(w, id))[0]).toMatchObject({ outcome: "started", reason: expect.stringContaining("$10 of $12") });
    expect((await api<{ schedules: { spent_today_usd: number }[] }>(w.url, "GET", "/api/schedules", undefined, w.cookie)).body.schedules[0]?.spent_today_usd).toBe(10);

    // The same day, again by hand: no runner is asked.
    const again = await api<{ outcome: string }>(w.url, "POST", `/api/schedules/${id}/run`, undefined, w.cookie);
    expect(again.body.outcome).toBe("skipped");
    expect(w.told).toHaveLength(1);
    expect(w.told[0]).toMatchObject({ type: "schedule", schedule: { id, name: "nightly" }, reason: expect.stringContaining("limit per day") });

    // The runs of yesterday still count while they work.
    w.clock.now = Date.parse("2026-03-11T02:00:00Z");
    w.server.schedules.tick();
    await w.server.schedules.settled();
    expect((await history(w, id))[0]).toMatchObject({ outcome: "skipped" });

    for (const command of w.runner.frames.seen.filter((frame) => frame.type === "command")) w.runner.send({ type: "command.result", command_id: command.command_id, ok: false, error: "no" });
    await expect.poll(() => runsByTicket(w).map((run) => run.state)).toEqual(["failed", "failed"]);
    await fire(w, [3], "2026-03-12T02:00:00Z");
    expect(tickets(w)).toEqual([1, 2, 3]);
  });
});

describe("what a runner answers", () => {
  it("takes only the first answer to its own question, and only numbers and URLs", async () => {
    const w = await world();
    const { id } = await makeSchedule(w);
    w.clock.now = Date.parse(NIGHT);
    w.server.schedules.tick();
    const ask = await nextAsk(w);
    w.runner.send({ type: "ticket.list", list_id: "other", tickets: [issue(99)] });
    w.runner.send({ type: "ticket.list", list_id: ask.list_id, tickets: [{ ...issue(3), title: "x", limits: { max_cost_usd: 999 }, preset: "quick" }], preset: "quick" });
    answer(w, ask, [55]);
    await w.server.schedules.settled();
    expect(tickets(w)).toEqual([3]);
    expect(runsByTicket(w)[0]).toMatchObject({ limits: { max_cost_usd: 5 } });
    expect(runsByTicket(w)[0]?.preset).toBeUndefined();
    expect((await history(w, id))[0]).toMatchObject({ runs: [{ ticket: 3 }] });
  });

  it("closes the connection of a runner that sends thousands of tickets, and starts nothing", async () => {
    const w = await world();
    const { id } = await makeSchedule(w);
    w.clock.now = Date.parse(NIGHT);
    w.server.schedules.tick();
    const ask = await nextAsk(w);
    answer(w, ask, Array.from({ length: 5000 }, (_, i) => i + 1));
    expect((await w.runner.closed).code).toBe(1008);
    await w.server.schedules.settled();
    expect(tickets(w)).toEqual([]);
    expect((await history(w, id))[0]).toMatchObject({ outcome: "failed", reason: expect.stringContaining("went offline") });
  });

  it("writes down an error and a late answer, without a second message", async () => {
    const w = await world({ ticketListTimeoutMs: 50 });
    const { id } = await makeSchedule(w);
    w.clock.now = Date.parse(NIGHT);
    w.server.schedules.tick();
    const ask = await nextAsk(w);
    await w.server.schedules.settled();
    answer(w, ask, [1]);
    w.clock.now = Date.parse("2026-03-11T02:00:00Z");
    w.server.schedules.tick();
    const second = await nextAsk(w);
    w.runner.send({ type: "ticket.list", list_id: second.list_id, error: "gh is not logged in" });
    await w.server.schedules.settled();
    expect(tickets(w)).toEqual([]);
    expect(await history(w, id)).toMatchObject([{ outcome: "failed", reason: expect.stringContaining("gh is not logged in") }, { outcome: "failed", reason: expect.stringContaining("did not list") }]);
    expect(w.told).toHaveLength(1);
  });
});

describe("what holds a schedule back", () => {
  it("says why when no machine can list, without asking one", async () => {
    for (const [capabilities, words] of [
      [["ticket"], "Upgrade the runner"],
      [["ticket", "ticket_key"], "Jira"],
    ] as const) {
      const w = await world({}, { capabilities: [...capabilities] });
      const made = await makeSchedule(w);
      expect(made.unavailable).toContain(words);
      w.clock.now = Date.parse(NIGHT);
      w.server.schedules.tick();
      await w.server.schedules.settled();
      expect((await history(w, made.id))[0]).toMatchObject({ outcome: "skipped", reason: expect.stringContaining(words) });
      expect(w.runner.frames.seen.filter((frame) => frame.type === "ticket.list")).toEqual([]);
    }
  });

  it("says it when the machine is offline", async () => {
    const w = await world();
    const { id } = await makeSchedule(w);
    w.runner.ws.close();
    await w.runner.closed;
    await expect.poll(() => w.server.orchestrator.listMachines()[0]?.online).toBe(false);
    w.clock.now = Date.parse(NIGHT);
    w.server.schedules.tick();
    await w.server.schedules.settled();
    expect((await history(w, id))[0]).toMatchObject({ outcome: "skipped", reason: "no online machine with the repo web-shop takes new work" });
    expect(w.told).toHaveLength(1);
  });

  it("stops while Stop all is pressed, and when the preset or the project is gone", async () => {
    const w = await world();
    w.server.orchestrator.putSettings({ ...w.server.orchestrator.settings, projects: [{ id: "shop", name: "Shop", repos: ["web-shop"], workspaces: [], colour: "blue" }] });
    const { id } = await makeSchedule(w, { project: "shop" });
    w.server.orchestrator.putSettings({ ...w.server.orchestrator.settings, projects: [] });
    w.clock.now = Date.parse(NIGHT);
    w.server.schedules.tick();
    await w.server.schedules.settled();
    expect((await history(w, id))[0]).toMatchObject({ outcome: "skipped", reason: expect.stringContaining("shop") });

    expect((await api(w.url, "PUT", `/api/schedules/${id}`, { ...DAILY, rev: 1 }, w.cookie)).status).toBe(200);
    expect((await api(w.url, "POST", "/api/auto-delivery/stop", {}, w.cookie)).status).toBe(200);
    w.clock.now = Date.parse("2026-03-11T02:00:00Z");
    w.server.schedules.tick();
    await w.server.schedules.settled();
    expect((await history(w, id))[0]).toMatchObject({ outcome: "skipped", reason: expect.stringContaining("Stop all") });
    expect(tickets(w)).toEqual([]);
  });

  it("pauses when the user who switched it on is disabled", async () => {
    const w = await world();
    const { id } = await makeSchedule(w);
    w.server.orchestrator.store.disableUser("ana");
    w.clock.now = Date.parse(NIGHT);
    w.server.schedules.tick();
    w.server.schedules.tick();
    await w.server.schedules.settled();
    expect(w.server.schedules.list()[0]).toMatchObject({ enabled: false });
    expect(w.server.schedules.list()[0]?.next_at).toBeUndefined();
    expect(w.server.schedules.history(id)).toMatchObject([{ outcome: "paused" }]);
    expect(w.told).toHaveLength(1);
    expect(tickets(w)).toEqual([]);
  });

  it("is switched off after a restore", async () => {
    const w = await world();
    await makeSchedule(w);
    w.server.orchestrator.store.afterRestore();
    expect(w.server.schedules.list()[0]).toMatchObject({ enabled: false });
  });
});

describe("the routes", () => {
  it("lets only a person change a schedule, and logs it", async () => {
    const w = await world();
    const schedule = await makeSchedule(w);
    const { id } = schedule;
    for (const [method, path, body] of [
      ["POST", "/api/schedules", DAILY],
      ["PATCH", `/api/schedules/${id}`, { enabled: false }],
      ["DELETE", `/api/schedules/${id}`, undefined],
      ["POST", `/api/schedules/${id}/run`, undefined],
    ] as const) {
      expect((await api(w.url, method, path, body)).status, `${method} ${path} without a login`).toBe(401);
      for (const [token, status] of [
        ["runner-token", 401],
        ["brt_mcp_00000000_x", 403],
      ] as const) {
        const res = await fetch(w.url + path, { method, headers: { connection: "close", cookie: w.cookie, authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        expect(res.status, `${method} ${path} with ${token}`).toBe(status);
      }
    }
    expect((await api(w.url, "PATCH", `/api/schedules/${id}`, { enabled: false }, w.cookie)).status).toBe(200);
    expect((await api(w.url, "PUT", `/api/schedules/${id}`, { ...DAILY, rev: 1 }, w.cookie)).status).toBe(409);
    expect((await api(w.url, "DELETE", `/api/schedules/${id}`, undefined, w.cookie)).status).toBe(204);
    expect(w.server.orchestrator.store.accessLog().filter((line) => line.action.startsWith("schedule.")).map((line) => [line.action, line.target])).toEqual([
      ["schedule.add", `schedule ${id}`],
      ["schedule.off", `schedule ${id}`],
      ["schedule.delete", `schedule ${id}`],
    ]);
  });

  it("refuses a schedule that could start a run without a limit, or a time or zone that is none", async () => {
    const w = await world();
    for (const over of [{ cost_limit_usd: undefined }, { daily_limit_usd: undefined }, { daily_limit_usd: 1 }, { time: "24:00" }, { time_zone: "Mars/Olympus" }, { label: "a,b" }, { days: [] }, { max_runs: 100 }, { preset: "nothing" }, { instructions: "x" }]) {
      expect((await api(w.url, "POST", "/api/schedules", { ...DAILY, ...over }, w.cookie)).status, JSON.stringify(over)).toBe(400);
    }
  });
});
