import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { applySettingsUpdate, RunTemplate, SettingsUpdate, type CreateRunRequest, type Preset, type Settings } from "@brt/protocol";
import { dirs, Harness } from "../testing/test-support-delivery.ts";
import { callTool, makeToken, mcpServer } from "../testing/test-support-mcp.ts";
import { answer, DAILY, fire, makeSchedule, nextAsk, runsByTicket, world, type World } from "../testing/test-support-schedules.ts";
import { api } from "../testing/test-support.ts";

const CAPS = ["ticket", "merge", "change_request_check", "resume_session", "plan_step"];
const BASE = { review: true, fix_rounds: 3, review_rounds: 1 };
const CAREFUL: Preset = { id: "careful", name: "Careful", ...BASE, plan: true };
const PLAIN: Preset = { id: "plain", name: "Plain", ...BASE };
const PROJECT = { id: "shop", name: "Shop", colour: "teal" as const, repos: ["solar", "web-shop"], workspaces: [], default_preset: "careful" };

const fileDb = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "brt-plan-places-"));
  dirs.push(dir);
  return join(dir, "o.sqlite");
};

function harness(path = ":memory:"): Harness {
  const h = new Harness(path, { loginRequired: true }, CAPS);
  h.orchestrator.putSettings({ repo_limits: {}, templates: [], presets: [CAREFUL, PLAIN] });
  return h;
}

const create = (h: Harness, over: Partial<Extract<CreateRunRequest, { kind: "ticket" }>>) =>
  h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_number: 12, labels: [], limits: {}, priority: 0, ...over });

// As PUT /api/settings stores it.
const put = (h: Harness, presets: SettingsUpdate["presets"]) => h.orchestrator.putSettings(applySettingsUpdate(h.orchestrator.settings, { repo_limits: {}, templates: [], presets }));

describe("the plan step of a preset", () => {
  it("counts for a request that says nothing, and a request that says something wins", () => {
    const h = harness();
    expect(create(h, { preset: "careful" }).plan).toBe(true);
    expect(create(h, { preset: "careful", plan: false }).plan).toBeUndefined();
    expect(create(h, { preset: "plain" }).plan).toBeUndefined();
    expect(create(h, { preset: "plain", plan: true }).plan).toBe(true);
    // A request with no preset is as before, whatever a preset or a project default says.
    h.orchestrator.putSettings({ ...h.orchestrator.settings, projects: [PROJECT] });
    expect(create(h, {}).plan).toBeUndefined();
    expect(create(h, { mode: "verify" }).plan).toBeUndefined();
  });

  it("is off in every built-in preset and for a prompt run", () => {
    const h = harness();
    for (const preset of ["full", "quick", "verify"]) expect(create(h, { preset, ...(preset === "verify" ? { mode: "verify" as const } : {}) }).plan).toBeUndefined();
    expect(h.orchestrator.createRun({ kind: "prompt", repo: "solar", prompt: "p", labels: [], limits: {}, priority: 0 }).plan).toBeUndefined();
  });

  it("is in no copy a run keeps and in no data an older server reads as a preset", () => {
    const path = fileDb();
    const h = harness(path);
    const run = create(h, { preset: "careful" });
    expect(run.preset).toEqual({ id: "careful", name: "Careful", ...BASE });
    const db = new DatabaseSync(path);
    const stored = db.prepare("SELECT data FROM presets WHERE id = 'careful'").get() as { data: string };
    expect(JSON.parse(stored.data)).not.toHaveProperty("plan");
    expect(db.prepare("SELECT preset_id FROM preset_plans").all()).toEqual([{ preset_id: "careful" }]);
    db.close();
    h.restart();
    expect(h.orchestrator.settings.presets).toEqual([CAREFUL, PLAIN]);
  });

  it("is kept by a save that does not know it, removed by null, and gone with its preset", () => {
    const path = fileDb();
    const h = harness(path);
    const { plan, ...without } = CAREFUL;
    void plan;
    put(h, [without, PLAIN]);
    expect(h.orchestrator.settings.presets?.[0]).toEqual(CAREFUL);
    put(h, [{ ...without, plan: null }, { ...PLAIN, plan: true }]);
    expect(h.orchestrator.settings.presets?.map((p) => p.plan)).toEqual([undefined, true]);
    put(h, [without]);
    put(h, [without, PLAIN]);
    expect(h.orchestrator.settings.presets?.map((p) => p.plan)).toEqual([undefined, undefined]);
    expect(h.store.presetLog({ limit: 10 }).map((e) => [e.action, e.preset_id, e.new?.plan ?? e.old?.plan ?? false])).toContainEqual(["changed", "careful", true]);
  });

  it("reads a preset stored before it as one with no plan step", () => {
    const path = fileDb();
    const h = harness(path);
    const db = new DatabaseSync(path);
    db.exec("DELETE FROM preset_plans");
    db.close();
    h.restart();
    expect(h.orchestrator.settings.presets?.map((p) => p.plan)).toEqual([undefined, undefined]);
    expect(create(h, { preset: "careful" }).plan).toBeUndefined();
  });
});

describe("the plan box of a template", () => {
  const template: RunTemplate = { id: "t1", name: "t", kind: "ticket", repo: "solar", labels: [], limits: {}, priority: 0 };
  const stored = (plan?: boolean): Settings => ({ repo_limits: {}, templates: [plan === undefined ? template : { ...template, plan }] });
  const saved = (before: Settings, plan?: boolean | null) => applySettingsUpdate(before, SettingsUpdate.parse({ repo_limits: {}, templates: [plan === undefined ? template : { ...template, plan }] })).templates[0]?.plan;

  it("says nothing, on or off; absent keeps and null removes", () => {
    expect(RunTemplate.parse(template).plan).toBeUndefined();
    expect(saved(stored(), undefined)).toBeUndefined();
    expect(saved(stored(), true)).toBe(true);
    expect(saved(stored(), false)).toBe(false);
    expect(saved(stored(true), undefined)).toBe(true);
    expect(saved(stored(false), undefined)).toBe(false);
    expect(saved(stored(true), null)).toBeUndefined();
  });
});

const firstRun = (w: World) => {
  const [run] = runsByTicket(w);
  if (run === undefined) throw new Error("no run");
  return run;
};

describe("the plan step of a schedule", () => {
  const nightly = async (over: object, presets: Preset[] = [CAREFUL, PLAIN]) => {
    const w = await world({}, { capabilities: ["ticket", "ticket_list", "plan_step"] });
    w.server.orchestrator.putSettings({ ...w.server.orchestrator.settings, presets });
    const schedule = await makeSchedule(w, over);
    return { w, schedule };
  };

  it("is off also when the preset has it on", async () => {
    const { w, schedule } = await nightly({ preset: "careful" });
    expect(schedule.plan).toBeUndefined();
    await fire(w, [1], "2026-03-10T02:00:05Z");
    expect(runsByTicket(w)[0]?.plan).toBeUndefined();
  });

  it("starts every run with a plan step when its own box is on, and a waiting plan stops no new ticket", async () => {
    const { w, schedule } = await nightly({ preset: "plain", plan: true, daily_limit_usd: 100 });
    await fire(w, [1], "2026-03-10T02:00:05Z");
    const first = firstRun(w);
    expect(first.plan).toBe(true);
    // As when its plan is there.
    w.server.orchestrator.store.updateRun({ ...first, state: "needs_input" });
    await fire(w, [1, 2], "2026-03-11T02:00:00Z");
    expect(runsByTicket(w).map((r) => [r.ticket?.number, r.plan])).toEqual([[1, true], [2, true]]);
    const list = await api<{ schedules: { plans_waiting?: object[] }[] }>(w.url, "GET", "/api/schedules", undefined, w.cookie);
    expect(list.body.schedules[0]?.plans_waiting).toEqual([{ ticket: 1, run_id: first.id }]);
    expect(schedule.plan).toBe(true);
  });

  it("counts a waiting plan of today with its cost, not with its limit", async () => {
    const { w } = await nightly({ plan: true, max_runs: 1, daily_limit_usd: 6 });
    await fire(w, [1], "2026-03-10T02:00:05Z");
    const first = firstRun(w);
    const spent = async () => (await api<{ schedules: { spent_today_usd: number }[] }>(w.url, "GET", "/api/schedules", undefined, w.cookie)).body.schedules[0]?.spent_today_usd;
    expect(await spent()).toBe(5);
    const waiting = { ...first, state: "needs_input" as const, usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.3 } };
    w.server.orchestrator.store.updateRun(waiting);
    expect(await spent()).toBe(0.3);
  });

  it("keeps the box through a save that does not send it, and takes false as off", async () => {
    const { w, schedule } = await nightly({ plan: true });
    const { id, rev } = schedule;
    const without = { ...DAILY, max_runs: 2, preset: undefined };
    const replaced = await api<{ plan?: boolean; rev: number }>(w.url, "PUT", `/api/schedules/${id}`, { ...without, rev }, w.cookie);
    expect(replaced.body.plan).toBe(true);
    const off = await api<{ plan?: boolean }>(w.url, "PUT", `/api/schedules/${id}`, { ...without, plan: false, rev: replaced.body.rev }, w.cookie);
    expect(off.body.plan).toBe(false);
    w.clock.now = Date.parse("2026-03-10T02:00:05Z");
    w.server.schedules.tick();
    answer(w, await nextAsk(w), [1]);
    await w.server.schedules.settled();
    expect(runsByTicket(w)[0]?.plan).toBeUndefined();
  });

  it("refuses the box with the preset that writes no code", async () => {
    const w = await world();
    const refused = await api<{ error: string }>(w.url, "POST", "/api/schedules", { name: "n", repo: "web-shop", label: "brt", days: [1], time: "02:00", time_zone: "UTC", cost_limit_usd: 5, max_runs: 1, daily_limit_usd: 5, enabled: true, preset: "verify", plan: true }, w.cookie);
    expect([refused.status, refused.body.error]).toEqual([400, expect.stringContaining("no plan step")]);
  });
});

describe("a schedule whose preset writes no code", () => {
  const body = { ...DAILY, name: "n" };
  const readOnly = { id: "shop", name: "Shop", colour: "teal" as const, repos: ["web-shop"], workspaces: [], default_preset: "verify" };

  it("is not saved with the plan box on, also when the box is stored or the preset is the default of the project", async () => {
    const w = await world();
    const save = (method: string, path: string, over: object) => api<{ error: string; id: string; rev: number }>(w.url, method, path, { ...body, ...over }, w.cookie);
    const stored = await save("POST", "/api/schedules", { preset: "full", plan: true });
    expect(stored.status).toBe(201);
    const changed = await save("PUT", `/api/schedules/${stored.body.id}`, { preset: "verify", rev: stored.body.rev });
    expect([changed.status, changed.body.error]).toEqual([400, expect.stringContaining("no plan step")]);
    w.server.orchestrator.putSettings({ ...w.server.orchestrator.settings, projects: [readOnly] });
    const byDefault = await save("POST", "/api/schedules", { preset: undefined, plan: true, repo: "web-shop" });
    expect([byDefault.status, byDefault.body.error]).toEqual([400, expect.stringContaining("default preset of the project")]);
    expect((await save("POST", "/api/schedules", { preset: undefined, repo: "web-shop" })).status).toBe(201);
    expect((await save("PUT", `/api/schedules/${stored.body.id}`, { preset: "verify", plan: false, rev: stored.body.rev })).status).toBe(200);
  });
});

describe("start_run of MCP and the plan step", () => {
  async function tool() {
    const at = await mcpServer();
    at.server.orchestrator.putSettings({ repo_limits: {}, templates: [], presets: [CAREFUL, PLAIN] });
    const { token } = await makeToken(at.url, at.cookie, { name: "laptop", start: { runs_per_hour: 20, max_cost_usd: 2 } });
    const start = async (args: object) => {
      const made = await callTool(at.url, token, "start_run", { kind: "ticket", repo: "solar", ticket_number: 1, ...args });
      return { made, run: made.isError ? undefined : at.server.orchestrator.store.getRun(made.data.run_id as string) };
    };
    return { ...at, token, start };
  }

  it("may ask for a plan, and can never turn one off", async () => {
    const { start, server } = await tool();
    expect((await start({ preset: "plain" })).run?.plan).toBeUndefined();
    expect((await start({ preset: "plain", plan: true })).run?.plan).toBe(true);
    const asked = await start({ preset: "careful" });
    expect([asked.run?.plan, asked.made.data.plan]).toEqual([true, true]);
    const off = await start({ preset: "careful", plan: false });
    expect([off.made.isError, off.made.text]).toEqual([true, expect.stringContaining("cannot turn off")]);
    // The default of the project asks for a plan: naming another preset does not skip it.
    server.orchestrator.putSettings({ ...server.orchestrator.settings, projects: [PROJECT] });
    expect((await start({})).run?.plan).toBe(true);
    for (const preset of ["quick", "plain", "full"]) expect((await start({ preset })).run?.plan, preset).toBe(true);
    expect((await start({ preset: "verify", mode: "verify" })).run?.plan).toBeUndefined();
  });

  it("asks for a plan when any project that holds the target or a picked repo has one in its default preset", async () => {
    const { start, server } = await tool();
    const other = { id: "tools", name: "Tools", colour: "blue" as const, repos: ["solar"], workspaces: [] };
    const suite = { id: "suite", name: "Suite", colour: "amber" as const, repos: [], workspaces: ["mono"] };
    server.orchestrator.putSettings({ ...server.orchestrator.settings, projects: [other, PROJECT, suite] });
    // Naming the project without a plan step does not leave the other one out.
    for (const over of [{ project: "tools" }, { project: "tools", preset: "plain" }, {}]) expect((await start(over)).run?.plan, JSON.stringify(over)).toBe(true);
    for (const over of [{ workspace: "mono", picked_repos: ["web-shop"] }, { workspace: "mono", picked_repos: ["web-shop"], project: "suite" }, { workspace: "other", picked_repos: ["web-shop", "api"] }]) {
      const { made, run } = await start({ repo: "api", ...over });
      expect(run?.plan, `${JSON.stringify(over)} ${made.text}`).toBe(true);
    }
    expect((await start({ repo: "api", workspace: "mono", picked_repos: ["api"] })).run?.plan).toBeUndefined();
    expect((await start({ mode: "verify", project: "tools" })).run?.plan).toBeUndefined();
  });

  it("counts every repo of a workspace when the session picks none", async () => {
    const w = await world({}, { repos: ["mono"], workspace: "mono", workspace_repos: ["web-shop", "api"], capabilities: ["ticket", "workspace", "plan_step", "plan_workspace"] });
    w.server.orchestrator.putSettings({ ...w.server.orchestrator.settings, presets: [CAREFUL], projects: [PROJECT] });
    const { token } = await makeToken(w.url, w.cookie, { name: "laptop", start: { runs_per_hour: 5, max_cost_usd: 2 } });
    const made = await callTool(w.url, token, "start_run", { kind: "ticket", workspace: "mono", repo: "api", ticket_number: 1 });
    expect([made.isError, made.data.plan], made.text).toEqual([false, true]);
  });

  it("says that a plan waits and offers no way to decide it", async () => {
    const { start, server, url, token } = await tool();
    const { run } = await start({ plan: true });
    if (run === undefined) throw new Error("no run");
    server.orchestrator.store.updateRun({ ...run, state: "needs_input" });
    const got = await callTool(url, token, "get_run", { run_id: run.id });
    expect(got.data).toMatchObject({ state: "needs_input", needs_a_person: true, plan_waits: true, next: expect.stringContaining("No tool can do it") });
    const listed = await callTool(url, token, "list_runs", { needs_me: true });
    expect(listed.data.runs[0]).toMatchObject({ plan_waits: true });
    const targets = await callTool(url, token, "list_targets");
    expect(targets.data.presets).toContainEqual(expect.objectContaining({ id: "careful", plan: true }));
  });
});
