import { chmodSync, copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AutoDeliveryActor, PROTOCOL_VERSION, redactTokens, type AutoDeliveryState, type BindingCandidate, type MachineToken, type Run, type Settings, type SettingsLogPage } from "@brt/protocol";
import { z } from "zod";
import { accessActorText, accessUser } from "./access-log.ts";
import { newUiToken } from "./auth.ts";
import { leftBehind } from "./left-behind.ts";
import { newToken } from "./machines.ts";
import type { RunnerConn } from "../orchestrator/orchestrator.ts";
import { command, openDb, processEnv, processFolder, startProcess, tokenOf, undo, undoAll, type ServerProcess } from "../testing/process-test-support.ts";
import { createServer, type RunningServer } from "../http/server.ts";
import type { Store } from "../store/store.ts";
import { api, connectRunner, login, runnerEvent } from "../testing/test-support.ts";
import { addUser } from "./users.ts";

vi.setConfig({ testTimeout: 60_000 });

afterEach(async () => {
  await undoAll();
  vi.restoreAllMocks();
});

const UI_TOKEN = "ui-token-for-access-log-tests";
const remote = { alias: "solar", forge: "github" as const, project: "acme/solar", origin: "git@github.com:acme/solar.git" };
const accessRows = (db: DatabaseSync): { actor: string; action: string; target: string; detail: string }[] =>
  db.prepare("SELECT actor, action, target, detail FROM access_log ORDER BY seq").all() as { actor: string; action: string; target: string; detail: string }[];

type Ctx = { url: string; server: RunningServer; store: Store; as: Record<string, string> };

// Ana and Bo are users; "shared" logs in with the shared token.
async function start(options: { machineCheckMs?: number; dbPath?: string } = {}): Promise<Ctx> {
  const server = await createServer({ auth: { mode: "on", uiToken: UI_TOKEN }, runnerToken: "runner-token", dbPath: ":memory:", ...options });
  undo.push(() => server.close());
  const { store } = server.orchestrator;
  const as: Record<string, string> = { shared: await login(server.url, UI_TOKEN) };
  for (const [id, name] of [["ana", "Ana"], ["bo", "Bo"]] as const) as[id] = await login(server.url, addUser(store, id, name).token);
  return { url: server.url, server, store, as };
}

async function call<T = unknown>(ctx: Ctx, who: string, method: string, path: string, body?: unknown): Promise<T> {
  const answer = await api<T>(ctx.url, method, path, body, ctx.as[who]);
  expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
}

const enrol = async (ctx: Ctx, who: string, id: string): Promise<string> => (await call<MachineToken>(ctx, who, "POST", "/api/machines", { id })).token;
const save = async (ctx: Ctx, who: string, over: Record<string, unknown>): Promise<Settings> => {
  const now = await call<Settings>(ctx, who, "GET", "/api/settings");
  return call<Settings>(ctx, who, "PUT", "/api/settings", { repo_limits: now.repo_limits, templates: now.templates, version: now.version, ...(now.public_url === undefined ? {} : { public_url: now.public_url }), ...over });
};
const startRun = (ctx: Ctx, who: string, repo = "solar"): Promise<Run> => call<Run>(ctx, who, "POST", "/api/runs", { kind: "prompt", repo, prompt: "a secret prompt" });
const what = (ctx: Ctx, user: string): string[] => leftBehind(ctx.store, user).map((item) => item.what);

// A machine with a token of its own that reports solar.
function report(ctx: Ctx, id: string): void {
  const conn: RunnerConn = { send: () => true, close: () => {} };
  const hello = { type: "hello", protocol: PROTOCOL_VERSION, machine_id: id, hostname: id, runner_version: "0", labels: [], repos: ["solar"], capacity: 1, capabilities: ["ticket"], repo_remotes: [remote] };
  expect(ctx.server.orchestrator.runnerHello(conn, hello as never, { kind: "machine", machineId: id, tokenHash: ctx.store.getMachine(id)?.token_hash ?? "" })).toBe(true);
}

async function switchOn(ctx: Ctx, who: string, over: Record<string, unknown> = {}): Promise<void> {
  const { bind } = await call<BindingCandidate>(ctx, who, "GET", "/api/auto-delivery/repos/solar/binding");
  const { auto_delivery } = await call<AutoDeliveryState>(ctx, who, "GET", "/api/auto-delivery");
  await call(ctx, who, "PUT", "/api/auto-delivery/repos/solar/enabled", { enabled: true, confirm: "solar", if_changed_at: auto_delivery.repos.solar?.changed_at ?? null, bind, ...over });
}

describe("what outlives a login", () => {
  it("machines: the token the user got, one the user only enabled, and nobody is blamed for one that is not recorded", async () => {
    const ctx = await start();
    for (const [who, id] of [["ana", "got"], ["bo", "enabled"], ["ana", "older"], ["ana", "renewed"], ["bo", "other"], ["ana", "again"]] as const) await enrol(ctx, who, id);
    await call(ctx, "ana", "PATCH", "/api/machines/enabled", { enabled: false });
    await call(ctx, "ana", "PATCH", "/api/machines/enabled", { enabled: true });
    await call(ctx, "bo", "POST", "/api/machines/renewed/token", {});
    // What an older server writes: it does not know the other column.
    const older = ctx.store.getMachine("older");
    if (older !== undefined) ctx.store.updateMachine({ ...older, token_hash: "0".repeat(64) });
    ctx.store.insertMachine({ id: "bare", labels: [], enabled: true, draining: false, token_hash: null, slot_limit: null, created_at: new Date().toISOString() });
    // Enabled by Ana before it was deleted; the new machine with this id is Bo's.
    await call(ctx, "ana", "PATCH", "/api/machines/again", { enabled: false });
    await call(ctx, "ana", "PATCH", "/api/machines/again", { enabled: true });
    await call(ctx, "ana", "DELETE", "/api/machines/again");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await enrol(ctx, "bo", "again");
    expect(what(ctx, "ana")).toEqual([
      "machine enabled: this user enabled it",
      "machine got: this user got its token",
      "machine bare has no token of its own: it connects with BRT_RUNNER_TOKEN, which this user may know",
      "machine older: who got its token is not recorded",
    ]);
    expect(leftBehind(ctx.store, "ana").map((item) => item.next).join("\n")).toMatch(/machine-disable enabled[\s\S]*machine-token got[\s\S]*machine-token bare[\s\S]*machine-token older/);
    await call(ctx, "bo", "PATCH", "/api/machines/enabled", { enabled: false });
    expect(what(ctx, "ana").join()).not.toContain("machine enabled");
  });

  it("the webhook URL and the public URL that the user changed last, also after a save of somebody else that did not change them", async () => {
    const ctx = await start();
    await save(ctx, "ana", { webhook_url: "https://hooks.example/secret-path", public_url: "http://brt.example" });
    await save(ctx, "bo", { repo_limits: { solar: 2 } });
    expect(what(ctx, "ana")).toEqual([expect.stringMatching(/^the webhook URL: this user changed it last/), expect.stringMatching(/^the public URL: this user changed it last/)]);
    expect(leftBehind(ctx.store, "ana")[0]?.next).toContain("set the URL again");
    expect(what(ctx, "bo")).toEqual([]);
    await save(ctx, "bo", { webhook_url: "https://hooks.example/other" });
    expect(what(ctx, "ana")).toEqual([expect.stringMatching(/^the public URL/)]);
  });

  it("automatic delivery: a switch, a condition, a release, a deleted project and a removed member, each while nobody changed it since", async () => {
    const ctx = await start();
    await enrol(ctx, "bo", "m1");
    report(ctx, "m1");
    await switchOn(ctx, "ana");
    expect(what(ctx, "ana")).toEqual(["automatic delivery of repo solar: this user changed the binding, the switch (now on) last"]);
    await call(ctx, "bo", "PUT", "/api/auto-delivery/repos/solar/enabled", { enabled: false });
    expect(what(ctx, "ana")).toEqual([]);
    const { auto_delivery } = await call<AutoDeliveryState>(ctx, "ana", "GET", "/api/auto-delivery");
    await call(ctx, "ana", "PUT", "/api/auto-delivery/repos/solar/condition", { max_files: 5, if_changed_at: auto_delivery.repos.solar?.changed_at });
    expect(what(ctx, "ana")).toEqual(["automatic delivery of repo solar: this user changed the file limit last"]);

    const release = async (who: string): Promise<void> => {
      const stopped = (await call<AutoDeliveryState>(ctx, "bo", "POST", "/api/auto-delivery/stop", {})).auto_delivery.stopped;
      await call(ctx, who, "POST", "/api/auto-delivery/release", { confirm: "start", if_stopped_at: stopped?.at, name: "x" });
    };
    await release("ana");
    expect(what(ctx, "ana")).toContainEqual(expect.stringMatching(/^"Stop all" of automatic delivery: this user released it last/));
    await release("bo");
    expect(what(ctx, "ana").join()).not.toContain("Stop all");

    const project = (id: string, repos: string[]) => ({ id, name: `Name ${id}`, colour: "blue", repos, workspaces: [] });
    let { version } = await save(ctx, "bo", { projects: [project("alpha-k3f9", ["solar"]), project("beta-k3f9", ["web"])] });
    ({ version } = await call<Settings>(ctx, "ana", "POST", "/api/projects/alpha-k3f9/members/remove", { repo: "solar", confirm: "solar", name: "x", version }));
    await call(ctx, "ana", "DELETE", "/api/projects/beta-k3f9", { confirm: "Name beta-k3f9", name: "x", version });
    expect(what(ctx, "ana").sort()).toEqual([
      "automatic delivery of repo solar: this user changed the file limit last",
      "project alpha-k3f9 (Name alpha-k3f9): this user removed the repo solar, which has one condition less for an automatic delivery",
      "project beta-k3f9 (Name beta-k3f9): this user deleted it, so its members have one condition less for an automatic delivery",
    ]);
    await save(ctx, "bo", { projects: [project("alpha-k3f9", ["solar"])] });
    expect(what(ctx, "ana").join()).not.toContain("alpha-k3f9");
  });

  it("runs that are not final and reverts that did not end, and nothing for the ones that are over", async () => {
    const ctx = await start();
    const [open, over, bos, message] = [await startRun(ctx, "ana"), await startRun(ctx, "ana"), await startRun(ctx, "bo"), await startRun(ctx, "bo")];
    const change = (run: Run, next: Partial<Run>): void => ctx.store.updateRun({ ...run, ...next });
    const by = (action: "run.evaluate" | "run.message" | "run.cost-limit", run: Run, detail: string[]): void => ctx.store.logAccess({ login: "0123abcd", name: "Ana", user: "ana" }, action, `run ${run.id}`, detail);
    change(over, { state: "delivered" });
    change(bos, { state: "delivering" });
    by("run.evaluate", bos, ["approve"]);
    by("run.message", message, []);
    const raised = await startRun(ctx, "bo");
    by("run.cost-limit", raised, ["5 USD"]);
    by("run.cost-limit", over, ["5 USD"]);
    const revert = (state: "open" | "merged", user: string): Partial<Run> => ({
      state: "delivered",
      revert: { state, attempt: 1, requested_at: new Date().toISOString(), requested_by: { login: "0123abcd", name: user, user }, merge_commit: "c".repeat(40), branch: "b" },
    });
    const [waits, ended, others] = [await startRun(ctx, "bo"), await startRun(ctx, "bo"), await startRun(ctx, "bo")];
    change(waits, revert("open", "ana"));
    change(ended, revert("merged", "ana"));
    change(others, revert("open", "bo"));
    expect(what(ctx, "ana").sort()).toEqual(
      [
        `run ${open.id} (prompt on solar) is queued: this user started it`,
        `run ${bos.id} (prompt on solar) is delivering: this user approved it`,
        `run ${message.id} (prompt on solar) is queued: this user wrote to it`,
        `run ${raised.id} (prompt on solar) is queued: this user changed its cost limit`,
        `run ${waits.id} (prompt on solar): this user asked for a revert that did not end`,
      ].sort(),
    );
  });
});

describe("who did it", () => {
  it("comes from the login: name, by and user in a body change no stored actor", async () => {
    const ctx = await start();
    await enrol(ctx, "ana", "m1");
    report(ctx, "m1");
    const forged = { name: "Bo", by: "bo", user: "bo", actor: { login: "orchestrator" } };
    await switchOn(ctx, "ana", { name: "Bo" });
    for (const [method, path, body] of [
      ["POST", "/api/machines", { id: "m2" }],
      ["PATCH", "/api/machines/m2", { labels: ["x"] }],
      ["PUT", "/api/settings", { repo_limits: { solar: 3 } }],
      ["POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "p" }],
      ["POST", "/api/auto-delivery/stop", {}],
    ] as const) await api(ctx.url, method, path, { ...body, ...forged }, ctx.as.ana);
    await call(ctx, "ana", "POST", "/api/auto-delivery/stop", { name: "Bo" });
    const { entries } = await call<SettingsLogPage>(ctx, "ana", "GET", "/api/auto-delivery/log");
    expect(entries.length).toBeGreaterThan(0);
    const ana = { login: expect.stringMatching(/^[0-9a-f]{8}$/), name: "Ana", user: "ana" };
    for (const entry of entries) expect(entry.actor).toEqual(ana);
    const made = ctx.store.accessLog().filter((l) => !("command" in l.actor));
    expect(made.map((l) => l.action)).toContain("machine.enrol");
    for (const line of made) expect(line.actor).toEqual(ana);
    // An older page does not know the user id: it reads the line without it.
    const old = z.object({ login: AutoDeliveryActor.shape.login, name: AutoDeliveryActor.shape.name });
    for (const entry of entries) expect(old.parse(entry.actor)).toEqual({ login: entry.actor.login, name: "Ana" });
  });

  it("a typed name of a shared login never looks like a user", async () => {
    const ctx = await start();
    await enrol(ctx, "ana", "m1");
    report(ctx, "m1");
    await switchOn(ctx, "shared", { name: "Ana" });
    const [line] = ctx.store.accessLog().slice(-1);
    expect(line?.actor).toEqual({ login: expect.any(String), name: "Ana" });
    expect(line === undefined ? "" : accessActorText(line.actor)).toMatch(/^shared login [0-9a-f]{8}, typed 'Ana', not checked$/);
    expect(what(ctx, "ana").join()).not.toContain("automatic delivery");
  });

  it("a token typed as a name is in no log, and the longer text it can become is still read back", async () => {
    const ctx = await start();
    await enrol(ctx, "ana", "m1");
    report(ctx, "m1");
    const token = `ghp_${"A".repeat(36)}`;
    await switchOn(ctx, "shared", { name: `Ana ${token}` });
    await call(ctx, "shared", "POST", "/api/auto-delivery/stop", { name: `${"a".repeat(50)}://b:cd@` });
    const lines = JSON.stringify([ctx.store.accessLog(), ctx.store.settingsLog({ limit: 100 }), ctx.store.getSettings().auto_delivery]);
    expect(lines).not.toContain(token);
    expect(lines).toContain("Ana [redacted]");
    const { entries } = await call<SettingsLogPage>(ctx, "bo", "GET", "/api/auto-delivery/log");
    expect(entries[0]?.actor.name).toMatch(/^a{50}:\/\/\[/);
    expect(entries[0]?.actor.login).toMatch(/^[0-9a-f]{8}$/);
  });

  it("a token of this server typed as a name is in no log", async () => {
    const ctx = await start();
    const tokens = [newToken(), newUiToken(), addUser(ctx.store, "eve", "Eve").token];
    for (const name of tokens) await call(ctx, "shared", "POST", "/api/auto-delivery/stop", { name });
    const lines = JSON.stringify([ctx.store.accessLog(), ctx.store.settingsLog({ limit: 100 }), ctx.store.getSettings().auto_delivery]);
    for (const token of tokens) expect(lines).not.toContain(token);
    expect(lines).toContain("[redacted]");
    // Random tokens can hold or end with "-" and "_".
    for (let i = 0; i < 500; i++) for (const token of [newToken(), newUiToken()]) expect(redactTokens(token)).toBe("[redacted]");
  });

  it("a hand-made person, or a named user who is not the one of the login, is refused by the store", async () => {
    const ctx = await start();
    const actor = { login: "0123abcd", name: "Ana", user: "ana" };
    expect(() => ctx.store.stopAutoDelivery({ kind: "person", check: () => {}, user: { id: "ana", name: "Ana" } }, actor)).toThrow(/only a logged-in person/);
    expect(ctx.store.getSettings().auto_delivery?.stopped).toBeUndefined();
  });
});

describe("the access log", () => {
  it("has one line for each action, with the names of the changed fields, and no token, hash, address or text", async () => {
    const ctx = await start();
    const token = await enrol(ctx, "ana", "m1");
    await call(ctx, "ana", "PATCH", "/api/machines/m1", { labels: ["gpu"], slot_limit: 2, enabled: false });
    await call(ctx, "ana", "PATCH", "/api/machines/m1", { labels: ["gpu"] });
    const renewed = (await call<MachineToken>(ctx, "ana", "POST", "/api/machines/m1/token", {})).token;
    await call(ctx, "ana", "DELETE", "/api/machines/m1");
    await save(ctx, "ana", { webhook_url: "https://hooks.example/secret-path", change_request_notice: true, presets: [{ id: "mine", name: "Mine", based_on: "standard" }] }).catch(() => undefined);
    await save(ctx, "ana", { webhook_url: "https://hooks.example/secret-path", change_request_notice: true });
    await save(ctx, "ana", {});
    const run = await startRun(ctx, "ana");
    await call(ctx, "ana", "POST", `/api/runs/${run.id}/stop`);
    const mine = ctx.store.accessLog().filter((l) => !("command" in l.actor));
    expect(mine.map((l) => [l.action, l.target, l.detail])).toEqual([
      ["machine.enrol", "machine m1", []],
      ["machine.disable", "machine m1", []],
      ["machine.change", "machine m1", ["labels", "slot_limit"]],
      ["machine.token", "machine m1", []],
      ["machine.delete", "machine m1", []],
      ["settings.save", "settings", ["change_request_notice", "webhook_url"]],
      ["settings.save", "settings", []],
      ["run.start", `run ${run.id}`, ["prompt"]],
      ["run.stop", `run ${run.id}`, []],
    ]);
    const text = JSON.stringify([ctx.store.accessLog(), leftBehind(ctx.store, "ana")]);
    for (const secret of [token, renewed, "hooks.example", "a secret prompt", "brt_"]) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/[0-9a-f]{64}/);
  });

  it("names the switches of the suggestions and a default preset in the line of the save, and has none for a suggestion", async () => {
    const ctx = await start();
    await save(ctx, "ana", { advice: { enabled: true, rules: { "cost.no_limit": false } } });
    const project = { id: "alpha", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [] };
    await save(ctx, "ana", { projects: [project] });
    await save(ctx, "bo", { projects: [{ ...project, default_preset: "quick" }] });
    const suggestion = { rule: "cost.no_limit", subject: "repo solar" };
    await call(ctx, "ana", "POST", "/api/advice/log", { ...suggestion, entry: "dismissed" });
    await call(ctx, "ana", "POST", "/api/advice/show-again", suggestion);
    const lines = ctx.store.accessLog().filter((l) => !("command" in l.actor));
    expect(lines.map((l) => [accessUser(l.actor), l.action, l.detail])).toEqual([
      ["ana", "settings.save", ["advice"]],
      ["ana", "settings.save", ["projects"]],
      ["bo", "settings.save", ["projects"]],
    ]);
    expect(ctx.store.presetLog({ limit: 5 })).toMatchObject([{ action: "default", preset_id: "quick" }]);
  });

  it("has a line for a message, an interrupt and an evaluation, and none for one that is refused", async () => {
    const ctx = await start();
    const token = await enrol(ctx, "ana", "m1");
    const runner = await connectRunner(ctx.url, token, { machine_id: "m1" });
    undo.push(() => runner.ws.terminate());
    const run = await startRun(ctx, "ana");
    await runner.command("run.start");
    runner.send({ type: "events", events: [runnerEvent(run.id, 0, { type: "session.started", cwd: "/w", model: "haiku", permission_mode: "dontAsk" })] });
    await vi.waitFor(() => expect(ctx.store.getRun(run.id)?.session_id).toBe("s1"));
    const line = () => ctx.store.accessLog().at(-1);
    await call(ctx, "ana", "POST", `/api/runs/${run.id}/messages`, { text: "a secret message" });
    expect(line()).toMatchObject({ action: "run.message", target: `run ${run.id}`, actor: { user: "ana" }, detail: [] });
    await call(ctx, "bo", "POST", `/api/runs/${run.id}/interrupt`);
    expect(line()).toMatchObject({ action: "run.interrupt", actor: { user: "bo" } });
    const lines = ctx.store.accessLog().length;
    expect((await api(ctx.url, "POST", `/api/runs/${run.id}/evaluate`, { decision: "approve" }, ctx.as.ana)).status).toBe(409);
    expect((await api(ctx.url, "POST", `/api/runs/${run.id}/cost-limit`, { max_cost_usd: 5 }, ctx.as.ana)).status).toBe(409);
    expect(ctx.store.accessLog()).toHaveLength(lines);
    const ticket = await call<Run>(ctx, "ana", "POST", "/api/runs", { kind: "ticket", repo: "other", ticket_number: 1 });
    ctx.store.updateRun({ ...ticket, state: "needs_attention", machine_id: "m1" });
    await call(ctx, "bo", "POST", `/api/runs/${ticket.id}/evaluate`, { decision: "discard" });
    expect(line()).toMatchObject({ action: "run.evaluate", actor: { user: "bo" }, detail: ["discard"] });
    expect(JSON.stringify(ctx.store.accessLog())).not.toContain("a secret message");
  });

  it("cannot be changed, and no route reads it", async () => {
    const env = processEnv(processFolder());
    expect(command(env, "user", "add", "ana", "Ana").code).toBe(0);
    const db = openDb({ db: env.BRT_DB ?? "" });
    for (const sql of ["UPDATE access_log SET actor = '{}'", "DELETE FROM access_log", "INSERT OR REPLACE INTO access_log (seq, at, actor, action, target, detail) VALUES (1, '', '', '', '', '')"]) expect(() => db.exec(sql), sql).toThrow(/append-only/);
    const ctx = await start();
    await enrol(ctx, "ana", "m1");
    for (const path of ["/api/access-log", "/api/access_log", "/api/users", "/api/log"]) expect((await api(ctx.url, "GET", path, undefined, ctx.as.ana)).status, path).toBe(404);
    for (const path of ["/api/settings", "/api/machines", "/api/session", "/api/auto-delivery/log", "/api/presets/log"]) expect(JSON.stringify((await api(ctx.url, "GET", path, undefined, ctx.as.ana)).body), path).not.toContain("machine.enrol");
  });

  it("holds back every change whose line cannot be written, but never Stop all or the stop of a run", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = processFolder();
    const ctx = await start({ dbPath: join(dir, "db.sqlite") });
    await enrol(ctx, "ana", "m1");
    await enrol(ctx, "ana", "gone");
    report(ctx, "m1");
    const { bind } = await call<BindingCandidate>(ctx, "ana", "GET", "/api/auto-delivery/repos/solar/binding");
    await save(ctx, "ana", { projects: [{ id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [] }] });
    const { version } = await call<Settings>(ctx, "ana", "GET", "/api/settings");
    const run = await startRun(ctx, "ana", "web");
    const db = openDb({ db: join(dir, "db.sqlite") });
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON access_log BEGIN SELECT RAISE(ABORT, 'broken'); END");
    const state = (): unknown => ["machines", "settings", "projects", "auto_delivery_scopes", "settings_log", "runs", "events", "run_requests", "memory_switches"].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
    const before = state();
    for (const [method, path, body] of [
      ["POST", "/api/machines", { id: "m2" }],
      ["POST", "/api/machines/m1/token", {}],
      ["PATCH", "/api/machines/m1", { enabled: false }],
      ["DELETE", "/api/machines/gone", undefined],
      ["PUT", "/api/settings", { repo_limits: { solar: 9 } }],
      ["PUT", "/api/auto-delivery/repos/solar/enabled", { enabled: true, confirm: "solar", if_changed_at: null, bind }],
      ["DELETE", "/api/projects/alpha-k3f9", { confirm: "Alpha", name: "x", version }],
      ["POST", "/api/projects/alpha-k3f9/members/remove", { repo: "solar", confirm: "solar", name: "x", version }],
      ["POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "p" }],
    ] as const) expect((await api(ctx.url, method, path, body, ctx.as.ana)).status, `${method} ${path}`).toBe(500);
    expect(state()).toEqual(before);
    expect((await call<AutoDeliveryState>(ctx, "ana", "POST", "/api/auto-delivery/stop", {})).auto_delivery.stopped).toBeDefined();
    await call(ctx, "ana", "POST", `/api/runs/${run.id}/stop`);
    expect(ctx.store.getRun(run.id)?.state).toBe("discarded");
  });
});

type Slow = { finish(): void; status: Promise<number> };

// The first byte of the body is sent at once and the rest at finish().
function slowRequest(url: string, method: string, path: string, body: unknown, cookie: string): Slow {
  const text = JSON.stringify(body);
  const req = httpRequest(`${url}${path}`, { method, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(text), cookie } });
  const status = new Promise<number>((resolve, reject) => {
    req.on("error", reject);
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
  });
  req.write(text.slice(0, 1));
  return { finish: () => void req.end(text.slice(1)), status };
}

const settle = (ms = 200): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const userToken = (text: string): string => /brt_user_[\w-]+/.exec(text)?.[0] ?? "";
const machineToken = (text: string): string => /brt_(?!user_|ui_)[\w-]{43}/.exec(text)?.[0] ?? "";
const loginUser = (server: ServerProcess, id: string): Promise<string> => login(server.url, userToken(command(server.env, "user", "add", id, id).text));

describe("a request that is open while a command ends the login", () => {
  it.each([
    ["user disable", (env: NodeJS.ProcessEnv) => command(env, "user", "disable", "ana"), "ana"],
    ["user token", (env: NodeJS.ProcessEnv) => command(env, "user", "token", "ana"), "ana"],
    ["shared-login off", (env: NodeJS.ProcessEnv) => command(env, "shared-login", "off"), "shared"],
  ] as const)("changes nothing after %s", async (_name, end, who) => {
    const server = await startProcess();
    const shared = await login(server.url, tokenOf(server.output()));
    const ana = await loginUser(server, "ana");
    const cookie = who === "ana" ? ana : shared;
    const { token } = (await api<MachineToken>(server.url, "POST", "/api/machines", { id: "m1" }, ana)).body;
    await api(server.url, "POST", "/api/machines", { id: "off" }, ana);
    await api(server.url, "PATCH", "/api/machines/off", { enabled: false }, ana);
    const runner = await connectRunner(server.url, token, { machine_id: "m1", repos: ["solar"], repo_remotes: [remote] });
    undo.push(() => runner.ws.terminate());
    const { bind } = (await api<BindingCandidate>(server.url, "GET", "/api/auto-delivery/repos/solar/binding", undefined, ana)).body;
    expect(bind).not.toBeNull();
    const db = openDb(server);
    const state = (): unknown => ["machines", "settings", "auto_delivery_scopes", "auto_delivery_stop", "settings_log", "runs"].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
    const before = state();
    const lines = accessRows(db).length;
    const changes = [
      ["POST", "/api/machines", { id: "ghost" }],
      ["POST", "/api/machines/off/token", {}],
      ["PATCH", "/api/machines/off", { enabled: true }],
      ["DELETE", "/api/machines/off", {}],
      ["PUT", "/api/settings", { repo_limits: { solar: 7 } }],
      ["PUT", "/api/auto-delivery/repos/solar/enabled", { enabled: true, confirm: "solar", name: "x", if_changed_at: null, bind }],
      ["POST", "/api/auto-delivery/stop", {}],
      ["POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "p" }],
    ] as const;
    const open = changes.map(([method, path, body]) => slowRequest(server.url, method, path, body, cookie));
    await settle();
    expect(end(server.env).code).toBe(0);
    for (const slow of open) slow.finish();
    for (const [i, slow] of open.entries()) expect(await slow.status, changes[i]?.[1]).toBe(401);
    expect(state()).toEqual(before);
    expect(accessRows(db).slice(lines).every((row) => row.actor === '{"command":true}')).toBe(true);
  });

  // The second check has passed already here: only the one in the write transaction can refuse.
  it.each([
    ["DELETE", "/api/machines/m1", undefined],
    ["POST", "/api/auto-delivery/stop", {}],
    ["POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "p" }],
  ] as const)("%s %s is refused when the login ends while the change waits for the database", async (method, path, body) => {
    const server = await startProcess();
    const cookie = await loginUser(server, "ana");
    await api(server.url, "POST", "/api/machines", { id: "m1" }, cookie);
    const db = openDb(server);
    const lines = accessRows(db).length;
    db.exec("BEGIN IMMEDIATE");
    db.exec("UPDATE users SET disabled_at = 'now'");
    const answer = api(server.url, method, path, body, cookie);
    await settle();
    db.exec("COMMIT");
    expect((await answer).status).toBe(401);
    expect(accessRows(db)).toHaveLength(lines);
    expect(db.prepare("SELECT (SELECT COUNT(*) FROM machines) AS machines, (SELECT COUNT(*) FROM runs) AS runs, (SELECT COUNT(*) FROM auto_delivery_stop) AS stops").get()).toEqual({ machines: 1, runs: 0, stops: 0 });
  });

  it.each([
    ["POST", "/api/memory/nodes", { repo: "solar", kind: "note", title: "new" }],
    ["PATCH", "/api/memory/nodes/ID?repo=solar", { title: "other" }],
    ["POST", "/api/memory/nodes/ID/retire?repo=solar", { reason: "old" }],
    ["DELETE", "/api/memory/nodes/ID?repo=solar", undefined],
  ] as const)("%s %s writes no memory when the login ends while it waits for the database", async (method, path, body) => {
    const server = await startProcess();
    const cookie = await loginUser(server, "ana");
    expect((await api(server.url, "PUT", "/api/settings", { repo_limits: {}, templates: [], memory: { repos: { solar: { enabled: true } }, workspaces: {} } }, cookie)).status).toBe(200);
    const { node } = (await api<{ node: { id: string } }>(server.url, "POST", "/api/memory/nodes", { repo: "solar", kind: "note", title: "kept" }, cookie)).body;
    const db = openDb(server);
    const stored = (): unknown => [db.prepare("SELECT * FROM memory_nodes").all(), db.prepare("SELECT * FROM memory_log").all()];
    const before = stored();
    db.exec("BEGIN IMMEDIATE");
    db.exec("UPDATE users SET disabled_at = 'now'");
    const answer = api(server.url, method, path.replace("ID", node.id), body, cookie);
    await settle();
    db.exec("COMMIT");
    expect((await answer).status).toBe(401);
    expect(stored()).toEqual(before);
  });

  it.each(["the check of a person", "the reads after a switch-on"])("a protection answer that comes after the end of the login is not stored: %s", async (kind) => {
    const server = await startProcess();
    const cookie = await loginUser(server, "ana");
    const { token } = (await api<MachineToken>(server.url, "POST", "/api/machines", { id: "m1" }, cookie)).body;
    const runner = await connectRunner(server.url, token, { machine_id: "m1", repos: ["solar"], repo_remotes: [remote], capabilities: ["ticket", "forge_protection"] });
    undo.push(() => runner.ws.terminate());
    const db = openDb(server);
    const stored = (): unknown => [db.prepare("SELECT protection FROM auto_delivery_scopes").all(), db.prepare("SELECT seq FROM settings_log").all()];
    const asked = async (): Promise<string> => ((await runner.frames.take((frame) => frame.type === "forge.protection")) as { request_id: string }).request_id;
    const reply = (request_id: string, state: "protected" | "unprotected"): void => runner.send({ type: "protection.read", request_id, state, ...(state === "protected" ? { required_checks: ["ci"] } : {}) });
    const { bind } = (await api<BindingCandidate>(server.url, "GET", "/api/auto-delivery/repos/solar/binding", undefined, cookie)).body;
    expect((await api(server.url, "PUT", "/api/auto-delivery/repos/solar/enabled", { enabled: true, confirm: "solar", if_changed_at: null, bind }, cookie)).status).toBe(200);
    const first = await asked();
    if (kind === "the reads after a switch-on") {
      const before = stored();
      expect(command(server.env, "user", "disable", "ana").code).toBe(0);
      reply(first, "protected");
      await vi.waitFor(() => expect(server.output()).toContain("could not be stored: login required"));
      expect(stored()).toEqual(before);
      return;
    }
    reply(first, "unprotected");
    await vi.waitFor(() => expect(JSON.stringify(stored())).toContain("unprotected"));
    const before = stored();
    const answer = api(server.url, "POST", "/api/auto-delivery/repos/solar/protection", {}, cookie);
    const second = await asked();
    expect(command(server.env, "user", "disable", "ana").code).toBe(0);
    reply(second, "protected");
    expect((await answer).status).toBe(401);
    expect(stored()).toEqual(before);
  });
});

describe("the printed text", () => {
  it("enrol prints the token once and an address that a worker can reach through the proxy", async () => {
    const server = await startProcess();
    const cookie = await loginUser(server, "ana");
    const env = { ...server.env, BRT_HOST: "0.0.0.0", BRT_ALLOWED_HOSTS: "brt.example", BRT_TRUST_PROXY: "1" };
    const first = command(env, "enrol", "m1").text;
    expect(first).toContain("BRT_SERVER_URL=wss://brt.example\n");
    expect(first).toContain("BRT_MACHINE_ID=m1\n");
    expect(first.split(machineToken(first))).toHaveLength(2);
    await api(server.url, "PUT", "/api/settings", { public_url: "https://team.example:8443" }, cookie);
    expect(command(env, "enrol", "m2").text).toContain("--server wss://team.example:8443 --token - ");
  });

  it("keeps a run with odd characters in its repo on one escaped line, in user token, user disable and access-log", async () => {
    const server = await startProcess();
    const cookie = await loginUser(server, "ana");
    const repo = "so\u001b[2Jryn\n- machine x\u202e\u200b\\";
    expect((await api(server.url, "POST", "/api/runs", { kind: "prompt", repo, prompt: "a secret prompt" }, cookie)).status).toBe(201);
    await api(server.url, "PUT", "/api/settings", { webhook_url: "https://hooks.example/secret-path" }, cookie);
    const escaped = "so\\u{1b}[2Jryn\\u{a}- machine x\\u{202e}\\u{200b}\\\\";
    for (const args of [["user", "token", "ana"], ["user", "disable", "ana"], ["access-log"], ["access-log", "--user", "ana"]]) {
      const { code, text } = command(server.env, ...args);
      expect(code, text).toBe(0);
      expect(text.split("\n").filter((line) => line.includes(escaped)), args.join(" ")).toHaveLength(1);
      expect([...text].filter((ch) => /[\p{Cc}\p{Cf}]/u.test(ch) && ch !== "\n" && ch !== "\t")).toEqual([]);
      expect(text).not.toMatch(/hooks\.example|secret prompt|[0-9a-f]{64}/);
      if (args[0] === "access-log") expect(text).not.toContain("brt_");
      if (args[0] === "user") expect(text).toContain("set the URL again");
    }
    expect(command(server.env, "access-log", "--user", "nobody")).toMatchObject({ code: 1 });
    expect(command(server.env, "access-log", "--user")).toMatchObject({ code: 2 });
  });

  it("user add says that a server without a login stays open", () => {
    expect(command(processEnv(processFolder()), "user", "add", "ana", "Ana").text).toContain("BRT_AUTH=off stays open to everybody until its restart");
  });
});

describe("the machine commands while a server runs", () => {
  it("close the connection of a changed machine and refuse its old token; another machine stays connected", async () => {
    const server = await startProcess();
    const cookie = await login(server.url, tokenOf(server.output()));
    const tokens: Record<string, string> = {};
    for (const id of ["renewed", "disabled", "same"]) tokens[id] = (await api<MachineToken>(server.url, "POST", "/api/machines", { id }, cookie)).body.token;
    const connect = async (id: string, token = tokens[id] ?? "") => {
      const runner = await connectRunner(server.url, token, { machine_id: id });
      undo.push(() => runner.ws.terminate());
      return runner;
    };
    const [renewed, disabled, same] = [await connect("renewed"), await connect("disabled"), await connect("same")];
    // A machine that connects with the shared token gets one of its own.
    const shared = await connect("shared", server.env.BRT_RUNNER_TOKEN);
    const made = command(server.env, "machine-token", "renewed");
    expect(made.code, made.text).toBe(0);
    expect(command(server.env, "machine-token", "shared").code).toBe(0);
    expect(command(server.env, "machine-disable", "disabled").code).toBe(0);
    expect(await renewed.closed).toMatchObject({ code: 4006 });
    expect(await shared.closed).toMatchObject({ code: 4006 });
    expect(await disabled.closed).toMatchObject({ code: 4005 });
    await expect(connect("renewed")).rejects.toThrow(/401/);
    await expect(connect("disabled")).rejects.toThrow(/403/);
    await connect("renewed", machineToken(made.text));
    await settle(5_500);
    expect(same.ws.readyState).toBe(same.ws.OPEN);
    expect(command(server.env, "enrol", "same").text).toContain("machine-token same");
    expect(command(server.env, "machine-token", "none")).toMatchObject({ code: 1, text: expect.stringContaining("no machine has the id none") });
    expect(accessRows(openDb(server)).filter((row) => row.actor === '{"command":true}').map((row) => [row.action, row.target])).toEqual([
      ["machine.token", "machine renewed"],
      ["machine.token", "machine shared"],
      ["machine.disable", "machine disabled"],
    ]);
  });
});

describe("after-restore", () => {
  it("ends every login of an old copy, stops automatic delivery, and names what to do again; the server starts after it", async () => {
    const server = await startProcess();
    const oldToken = tokenOf(server.output());
    const shared = await login(server.url, oldToken);
    const ana = await loginUser(server, "ana");
    await api(server.url, "POST", "/api/machines", { id: "m1" }, ana);
    await api(server.url, "PUT", "/api/settings", { webhook_url: "https://hooks.example/secret-path" }, ana);
    const dir = dirname(server.db);
    const copy = join(dir, "backup.sqlite");
    const db = openDb(server);
    db.exec(`VACUUM INTO '${copy}'`);
    // What the copy does not know.
    expect(command(server.env, "user", "disable", "ana").code).toBe(0);
    expect(command(server.env, "ui-token").code).toBe(0);
    expect(command(server.env, "machine-disable", "m1").code).toBe(0);
    db.close();
    const stopped = new Promise((resolve) => server.child.once("exit", resolve));
    server.child.kill("SIGTERM");
    await stopped;
    for (const end of ["", "-wal", "-shm"]) rmSync(server.db + end, { force: true });
    copyFileSync(copy, server.db);

    const { code, text } = command(server.env, "after-restore");
    expect(code, text).toBe(0);
    const restored = openDb(server);
    expect(restored.prepare("SELECT COUNT(*) AS n FROM logins").get()).toEqual({ n: 0 });
    expect(restored.prepare("SELECT COUNT(*) AS n FROM auto_delivery_stop").get()).toEqual({ n: 1 });
    const { created_at } = restored.prepare("SELECT created_at FROM ui_token").get() as { created_at: string };
    expect(text).toContain(`shared token\tmade ${created_at}`);
    expect(text).toContain("shared login\ton");
    expect(text).toMatch(/webhook URL\tchanged last \S+ by user ana \(ana\)/);
    expect(text).toMatch(/user\tana\tana\tenabled\ttoken of 20/);
    expect(text).toMatch(/machine\tm1\tenabled\ttoken of 20/);
    for (const again of ["ui-token", "shared-login off", "user token <id>", "user disable <id>", "machine-token <id>", "machine-disable <id>"]) expect(text).toContain(`main.ts ${again}`);
    expect(text).not.toMatch(/hooks\.example|brt_ui_|brt_user_|[0-9a-f]{64}/);
    expect(command({ ...server.env, BRT_UI_TOKEN: "a-shared-token-of-tests" }, "after-restore").text).toContain("shared token\tset by the variable BRT_UI_TOKEN");
    restored.close();

    const again = await startProcess({}, dir);
    for (const cookie of [shared, ana]) expect((await api(again.url, "GET", "/api/runs", undefined, cookie)).status).toBe(401);
    // As the text says: what was replaced since the copy counts again until it is replaced again.
    const cookie = await login(again.url, oldToken);
    expect((await api<AutoDeliveryState>(again.url, "GET", "/api/auto-delivery", undefined, cookie)).body.auto_delivery.stopped).toMatchObject({ by: { login: "orchestrator" } });
  });

  it("refuses a path without a database and makes none", () => {
    const env = processEnv(processFolder());
    expect(command(env, "after-restore")).toMatchObject({ code: 1, text: expect.stringContaining("there is no database") });
    expect(command(env, "machines").text).toContain("no machine is enrolled");
  });
});

describe("answers of the server", () => {
  it("413 for a body that is too large, also on a route that needs none and for a client that sends all of it", async () => {
    const ctx = await start();
    await enrol(ctx, "ana", "m1");
    const run = await startRun(ctx, "ana");
    for (const path of ["/api/machines/m1/token", "/api/logout", `/api/runs/${run.id}/stop`, "/api/runs", "/api/login"]) {
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`${ctx.url}${path}`, { method: "POST", headers: { connection: "close", cookie: ctx.as.ana ?? "", "content-type": "application/json" }, body: "x".repeat(8 * 1024 * 1024) });
        expect(res.status, path).toBe(413);
        expect(await res.json()).toEqual({ error: "body too large" });
      }
    }
    expect(ctx.store.getRun(run.id)?.state).toBe("queued");
  });

  it.skipIf(process.getuid?.() === 0)("logs a web file that cannot be read, and not a client that leaves early", async () => {
    const web = join(processFolder(), "web");
    mkdirSync(web);
    writeFileSync(join(web, "locked.js"), "x");
    chmodSync(join(web, "locked.js"), 0);
    writeFileSync(join(web, "large.js"), Buffer.alloc(20_000_000));
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args) => void errors.push(args.join(" ")));
    const server = await createServer({ auth: { mode: "off" }, webDist: web });
    undo.push(() => server.close());
    await expect(fetch(`${server.url}/locked.js`, { headers: { connection: "close" } }).then((res) => res.text())).rejects.toThrow();
    await vi.waitFor(() => expect(errors.join("\n")).toMatch(/a web file could not be read:.*EACCES/));
    errors.length = 0;
    await new Promise<void>((resolve) => {
      const req = httpRequest(`${server.url}/large.js`, (res) => res.once("data", () => (req.destroy(), resolve())));
      req.on("error", () => {});
      req.end();
    });
    await settle();
    expect(errors).toEqual([]);
  });
});

describe("a database path that is a link to a file that is not there yet", () => {
  it("makes the file where the link leads, and refuses a missing folder with a clear text", () => {
    const dir = processFolder();
    const env = processEnv(dir, { BRT_DB: join(dir, "link.sqlite") });
    symlinkSync(join(dir, "data", "real.sqlite"), join(dir, "link.sqlite"));
    const refused = command(env, "machines");
    expect(refused).toMatchObject({ code: 1, text: expect.stringContaining("BRT_DB is a link that leads to a folder that does not exist") });
    expect(refused.text).not.toMatch(/ENOENT|node:/);
    mkdirSync(join(dir, "data"));
    expect(command(env, "machines")).toMatchObject({ code: 0 });
    expect(command(env, "enrol", "m1").code).toBe(0);
    const db = new DatabaseSync(join(dir, "data", "real.sqlite"));
    expect(db.prepare("SELECT id FROM machines").all()).toEqual([{ id: "m1" }]);
    db.close();
  });
});
