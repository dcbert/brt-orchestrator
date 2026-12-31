import { TICKET_KEY_PATTERN, type Schedule } from "@brt/protocol";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { runnerCapabilities } from "../../../runner/src/runs/capabilities.ts";
import { history, makeSchedule, nextAsk, runsByTicket, world, type Ask, type World } from "../testing/test-support-schedules.ts";
import { api, connectRunner } from "../testing/test-support.ts";

const JIRA = runnerCapabilities({ ticket: true, reads_keys: true, lists_tickets: true, workspace: false, preflight: true });
const jira = () => world({}, { capabilities: JIRA });
const keys = (w: World): (string | undefined)[] => runsByTicket(w).map((run) => run.ticket?.key);
const shown = async (w: World): Promise<Schedule[]> => (await api<{ schedules: Schedule[] }>(w.url, "GET", "/api/schedules", undefined, w.cookie)).body.schedules;

const listed = (numbers: number[]) => numbers.map((number) => ({ number, key: `PROJ-${number}` }));

async function runNow(w: World, schedule: Schedule, numbers: number[]): Promise<void> {
  const done = api(w.url, "POST", `/api/schedules/${schedule.id}/run`, undefined, w.cookie);
  const ask: Ask = await nextAsk(w);
  w.runner.send({ type: "ticket.list", list_id: ask.list_id, tickets: listed(numbers) });
  expect((await done).status).toBe(200);
}

describe("a schedule of Jira tickets", () => {
  it("says a capability of its own, so that a server without keys does not ask it", () => {
    expect(JIRA).toContain("ticket_list_keys");
    expect(JIRA).not.toContain("ticket_list");
  });

  it("starts runs by key, the oldest first, up to the limit", async () => {
    const w = await jira();
    const schedule = await makeSchedule(w);
    expect(schedule.unavailable).toBeUndefined();
    await runNow(w, schedule, [31, 12, 20]);

    expect(keys(w)).toHaveLength(2);
    expect(keys(w).sort()).toEqual(["PROJ-12", "PROJ-20"]);
    for (const key of keys(w)) expect(key).toMatch(TICKET_KEY_PATTERN);
    expect((await history(w, schedule.id))[0]).toMatchObject({ outcome: "started", runs: [{ ticket: 12, key: "PROJ-12" }, { ticket: 20, key: "PROJ-20" }] });
  });

  it("starts a ticket once for two schedules on two repos, also after its run ended and after a restart", async () => {
    const first = await world({}, { capabilities: JIRA, repos: ["web-shop", "billing"] });
    const one = await makeSchedule(first);
    const two = await makeSchedule(first, { repo: "billing", name: "other" });
    await runNow(first, one, [1]);
    await runNow(first, two, [1]);
    expect(keys(first)).toEqual(["PROJ-1"]);
    expect((await history(first, two.id))[0]).toMatchObject({ outcome: "nothing_new" });

    for (const run of runsByTicket(first)) first.server.orchestrator.stop(run.id);
    await runNow(first, two, [1]);
    await first.server.close();
    const again = await world({ dbPath: first.dbPath }, { capabilities: JIRA, repos: ["web-shop", "billing"] });
    await runNow(again, one, [1]);
    await runNow(again, two, [1]);
    expect(keys(again)).toEqual(["PROJ-1"]);
  });

  it("keeps the number of a GitHub issue and the key of a Jira ticket apart", async () => {
    const w = await jira();
    const schedule = await makeSchedule(w, { max_runs: 10 });
    const byHand = (body: object) => api(w.url, "POST", "/api/runs", { kind: "ticket", repo: "web-shop", ...body }, w.cookie);
    expect((await byHand({ ticket_number: 1 })).status).toBe(201);
    expect((await byHand({ ticket_key: "OPS-2" })).status).toBe(201);
    expect((await byHand({ ticket_key: "PROJ-3" })).status).toBe(201);
    await runNow(w, schedule, [1, 2, 3]);
    expect((await history(w, schedule.id))[0]?.runs.map((run) => run.key)).toEqual(["PROJ-1", "PROJ-2"]);
  });

  it("starts nothing for an answer without keys", async () => {
    const w = await jira();
    const schedule = await makeSchedule(w);
    const done = api(w.url, "POST", `/api/schedules/${schedule.id}/run`, undefined, w.cookie);
    const ask = await nextAsk(w);
    w.runner.send({ type: "ticket.list", list_id: ask.list_id, tickets: [{ number: 4 }] });
    expect((await done).body).toMatchObject({ outcome: "failed", reason: expect.stringContaining("without its key") });
    expect(runsByTicket(w)).toEqual([]);
  });

  it("says before the first time why it cannot list", async () => {
    const w = await jira();
    expect((await makeSchedule(w, { label: "two words" })).unavailable).toContain("no space, quote or backslash");

    w.runner.send({ type: "heartbeat", ts: "2026-03-10T00:00:00Z", active_runs: [], preflight: { finished_at: "2026-03-10T00:00:00Z", duration_ms: 1, checks: [{ id: "tracker", status: "warn", message: "twg cannot search the project PROJ" }] } });
    const schedule = await makeSchedule(w, { name: "second" });
    await expect.poll(async () => (await shown(w)).find((s) => s.id === schedule.id)?.tracker_check).toEqual({ machine_id: "m1", at: "2026-03-10T00:00:00Z", message: "twg cannot search the project PROJ" });
    expect((await shown(w)).find((s) => s.id === schedule.id)?.unavailable).toBeUndefined();
  });

  it("asks an older Jira runner nothing and says to upgrade it", async () => {
    const old = runnerCapabilities({ ticket: true, reads_keys: true, workspace: false, preflight: false });
    const w = await world({}, { capabilities: old });
    expect((await makeSchedule(w)).unavailable).toContain("older and cannot list Jira tickets");
  });

  it("says that newer tickets are not reached when the whole list was started already", async () => {
    const w = await jira();
    const schedule = await makeSchedule(w, { max_runs: 10 });
    await runNow(w, schedule, [1, 2]);
    const done = api(w.url, "POST", `/api/schedules/${schedule.id}/run`, undefined, w.cookie);
    const ask = await nextAsk(w);
    w.runner.send({ type: "ticket.list", list_id: ask.list_id, tickets: listed([1, 2]), truncated: true });
    expect((await done).body).toMatchObject({ outcome: "skipped", reason: expect.stringContaining("newer tickets are not reached") });
    expect(w.told).toHaveLength(1);
  });
});

const GITHUB = runnerCapabilities({ ticket: true, reads_keys: false, lists_tickets: true, workspace: false, preflight: false });
const REMOTE = { alias: "web-shop", forge: "github", project: "acme/web-shop", origin: "https://github.com/acme/web-shop.git" };

describe("a repo with a GitHub machine and a Jira machine", () => {
  // The Jira machine has the smaller id and more free slots, so it wins every choice that does not look at the tracker.
  const connect = (w: World, id: "a-jira" | "m-github", known: boolean) =>
    connectRunner(w.url, "runner-token", { machine_id: id, repos: ["web-shop"], capacity: id === "a-jira" ? 20 : 2, capabilities: id === "a-jira" ? JIRA : GITHUB, ...(known ? { repo_remotes: [REMOTE] } : {}) });

  async function check(w: World, github: Awaited<ReturnType<typeof connect>>, schedule: Schedule, numbers: number[]): Promise<void> {
    const done = api(w.url, "POST", `/api/schedules/${schedule.id}/run`, undefined, w.cookie);
    const ask = (await github.frames.take((frame) => frame.type === "ticket.list")) as Ask;
    github.send({ type: "ticket.list", list_id: ask.list_id, tickets: numbers.map((number) => ({ number })) });
    expect((await done).body).toMatchObject({ outcome: "started" });
  }

  for (const known of [true, false]) {
    for (const first of ["github", "jira"] as const) {
      it(`keeps a GitHub schedule with GitHub: ${first} comes online first, project ${known ? "known" : "unknown"}`, async () => {
        const w = await world({}, { machine_id: "m-github", capabilities: GITHUB, capacity: 2, ...(known ? { repo_remotes: [REMOTE] } : {}) });
        const schedule = await makeSchedule(w, { max_runs: 1 });
        await check(w, w.runner, schedule, [1]);
        let github = w.runner;
        if (first === "jira") {
          w.runner.ws.close();
          await w.runner.closed;
          await connect(w, "a-jira", known);
          expect((await shown(w))[0]?.unavailable).toContain("lists GitHub issues");
          github = await connect(w, "m-github", known);
        } else await connect(w, "a-jira", known);

        expect((await shown(w))[0]?.unavailable).toBeUndefined();
        await check(w, github, schedule, [1, 2]);
        const second = runsByTicket(w).find((run) => run.ticket?.number === 2);
        expect(second?.machine_id).toBe("m-github");
        expect(second?.schedule?.forge === undefined).toBe(!known);
      });
    }
  }

  const runNowWith = async (w: World, github: Awaited<ReturnType<typeof connect>>, schedule: Schedule, numbers: number[], extra: object = {}) => {
    const done = api(w.url, "POST", `/api/schedules/${schedule.id}/run`, undefined, w.cookie);
    const ask = (await github.frames.take((frame) => frame.type === "ticket.list")) as Ask;
    github.send({ type: "ticket.list", list_id: ask.list_id, tickets: numbers.map((number) => ({ number })), ...extra });
    return (await done).body;
  };
  const githubWorld = () => world({}, { machine_id: "m-github", capabilities: GITHUB, capacity: 2 });

  it("starts nothing for a schedule that has listed nothing, until one check of one tracker worked", async () => {
    const w = await jira();
    const github = await connectRunner(w.url, "runner-token", { machine_id: "m2", repos: ["web-shop"], capabilities: GITHUB });
    const schedule = await makeSchedule(w);
    expect(schedule.unavailable).toContain("different trackers: Jira on m1, GitHub on m2");
    expect(schedule.unavailable).toContain("press Run now once");
    await api(w.url, "PATCH", "/api/machines/m1", { draining: true }, w.cookie);
    expect(await runNowWith(w, github, schedule, [])).toMatchObject({ outcome: "nothing_new" });
    await api(w.url, "PATCH", "/api/machines/m1", { draining: false }, w.cookie);
    expect((await shown(w))[0]?.unavailable).toBeUndefined();
  });

  it("keeps a schedule that only ever found nothing with its tracker, and forgets it for another repo", async () => {
    const w = await githubWorld();
    const schedule = await makeSchedule(w);
    expect(await runNowWith(w, w.runner, schedule, [])).toMatchObject({ outcome: "nothing_new" });
    await connect(w, "a-jira", false);
    expect((await shown(w))[0]?.unavailable).toBeUndefined();
    expect(await runNowWith(w, w.runner, schedule, [1])).toMatchObject({ outcome: "started" });

    const other = await makeSchedule(w, { name: "moves", label: "bug" });
    expect(other.unavailable).toContain("different trackers");
    await api(w.url, "PATCH", "/api/machines/a-jira", { draining: true }, w.cookie);
    await runNowWith(w, w.runner, other, []);
    await api(w.url, "PATCH", "/api/machines/a-jira", { draining: false }, w.cookie);
    const now = (await shown(w)).find((s) => s.id === other.id) as Schedule;
    const { name, project, label, days, time, time_zone, cost_limit_usd, max_runs, daily_limit_usd, enabled, rev } = now;
    const body = { name, project, repo: "billing", label, days, time, time_zone, cost_limit_usd, max_runs, daily_limit_usd, enabled, rev };
    expect((await api(w.url, "PUT", `/api/schedules/${other.id}`, body, w.cookie)).status).toBe(200);
    await connectRunner(w.url, "runner-token", { machine_id: "b-jira", repos: ["billing"], capabilities: JIRA });
    expect((await shown(w)).find((s) => s.id === other.id)?.unavailable).toBeUndefined();
  });

  it("counts a schedule from before the update that found nothing new as GitHub", async () => {
    const w = await githubWorld();
    const schedule = await makeSchedule(w);
    await runNowWith(w, w.runner, schedule, []);
    // As the version before stored it.
    const db = new DatabaseSync(w.dbPath);
    db.prepare("UPDATE schedules SET data = json_remove(data, '$.tracker') WHERE id = ?").run(schedule.id);
    db.close();
    await connect(w, "a-jira", false);
    expect((await shown(w))[0]?.unavailable).toBeUndefined();
  });

  it("says that a cut list without a ticket holds none, and not that each one has a run", async () => {
    const w = await githubWorld();
    const schedule = await makeSchedule(w);
    const entry = await runNowWith(w, w.runner, schedule, [], { truncated: true });
    expect(entry).toMatchObject({ outcome: "skipped", reason: expect.stringContaining("there is no ticket in it") });
    expect(entry).not.toMatchObject({ reason: expect.stringContaining("has a run") });
  });
});
