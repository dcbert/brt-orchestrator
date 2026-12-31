import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUTO_DELIVERY_LIMITS,
  PROTOCOL_VERSION,
  RunnerFrame,
  isAutomaticDecision,
  type AutoDeliveryState,
  type BindingCandidate,
  type RepoRemote,
  type Event,
  type ServerFrame,
  type Settings,
  type SettingsLogPage,
} from "@brt/protocol";
import { MAX_DIFF_LINES } from "../pipeline/pipeline.ts";
import type { RunnerConn } from "../orchestrator/orchestrator.ts";
import { createServer, type RunningServer, type ServerOptions } from "../http/server.ts";
import { Store } from "../store/store.ts";
import { api, connectFeed, connectRunner, login, runnerEvent, type FakeRunner } from "../testing/test-support.ts";

const CACHE = join(tmpdir(), "brt-tests", "auto-delivery");
const UI_TOKEN = "ui-token-for-auto-delivery-tests";
const RUNNER_TOKEN = "runner-token-for-auto-delivery-tests";

const servers: RunningServer[] = [];
const sockets: { close(): void }[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const server of servers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDb = (): string => {
  mkdirSync(CACHE, { recursive: true });
  const dir = mkdtempSync(join(CACHE, "db-"));
  dirs.push(dir);
  return join(dir, "orchestrator.sqlite");
};

type Ctx = { url: string; cookie: string | undefined; server: RunningServer };

async function start(options: Partial<ServerOptions> = {}): Promise<Ctx> {
  const server = await createServer({ auth: { mode: "on", uiToken: UI_TOKEN }, runnerToken: RUNNER_TOKEN, dbPath: ":memory:", ...options });
  servers.push(server);
  const cookie = options.auth?.mode === "off" ? undefined : await login(server.url, UI_TOKEN);
  return { url: server.url, cookie, server };
}

const remoteOf = (alias: string, project = `acme/${alias}`): RepoRemote => ({ alias, forge: "github", project, origin: `git@github.com:${project}.git` });

// A runner of a machine with its own token that reports the repos solar and web (at acme/<alias> on GitHub) and the
// workspace ws.
function report(ctx: Ctx, repos = ["solar", "web"], workspace = "ws", id = "m1", remotes: RepoRemote[] = repos.map((alias) => remoteOf(alias)), send: RunnerConn["send"] = () => true): RunnerConn {
  const o = ctx.server.orchestrator;
  if (o.store.getMachine(id) === undefined) o.enrolMachine({ id, labels: [] });
  const conn: RunnerConn = { send, close: () => {} };
  const hello = { type: "hello", protocol: PROTOCOL_VERSION, machine_id: id, hostname: `host-${id}`, runner_version: "0", labels: [], repos: [...repos], capacity: 1, capabilities: ["ticket", "workspace"], workspace, repo_remotes: remotes };
  expect(o.runnerHello(conn, hello as never, { kind: "machine", machineId: id, tokenHash: o.store.getMachine(id)?.token_hash ?? "" })).toBe(true);
  return conn;
}

const call = <T = AutoDeliveryState & { error?: string }>(ctx: Ctx, method: string, path: string, body?: unknown) => api<T>(ctx.url, method, `/api/auto-delivery${path}`, body, ctx.cookie);
const state = async (ctx: Ctx): Promise<AutoDeliveryState> => (await call(ctx, "GET", "")).body;
const log = async (ctx: Ctx, query = ""): Promise<SettingsLogPage> => (await call<SettingsLogPage>(ctx, "GET", `/log${query}`)).body;
const candidate = async (ctx: Ctx, path: string): Promise<BindingCandidate> => (await call<BindingCandidate>(ctx, "GET", `${path}/binding`)).body;
// What the confirmation shows, sent back as read.
const bindOf = async (ctx: Ctx, path: string): Promise<BindingCandidate["bind"]> => (await candidate(ctx, path)).bind;
const switchOn = async (ctx: Ctx, repo = "solar", ifChangedAt: string | null = null) =>
  call(ctx, "PUT", `/repos/${repo}/enabled`, { enabled: true, confirm: repo, name: "Ada", if_changed_at: ifChangedAt, bind: (await bindOf(ctx, `/repos/${repo}`)) ?? undefined });

function raw(ctx: Ctx, method: string, path: string, headers: Record<string, string>, body: unknown = {}): Promise<number> {
  return fetch(`${ctx.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) }).then((res) => res.status);
}

describe("automatic delivery setting", () => {
  it("is off by default: no entry, not stopped, and the built-in protected list", async () => {
    const ctx = await start();
    const read = await state(ctx);
    expect(read).toEqual({ auto_delivery: { repos: {}, workspaces: {} }, builtin_protected_paths: expect.arrayContaining([".github/**", "**/AGENTS.md"]), login_required: true, mode: "shadow" });
    expect((await api<Settings>(ctx.url, "GET", "/api/settings", undefined, ctx.cookie)).body.auto_delivery).toBeUndefined();
    expect((await log(ctx)).entries).toEqual([]);
  });

  it("is switched on for one repo only with the name typed again, a name and the version read; off needs nothing", async () => {
    const ctx = await start();
    report(ctx);
    const path = "/repos/solar/enabled";
    expect((await call(ctx, "PUT", path, { enabled: true, name: "Ada", if_changed_at: null })).status).toBe(400);
    expect((await call(ctx, "PUT", path, { enabled: true, confirm: "web", name: "Ada", if_changed_at: null })).status).toBe(400);
    expect((await call(ctx, "PUT", path, { enabled: true, confirm: "solar", if_changed_at: null })).status).toBe(400);
    expect((await call(ctx, "PUT", path, { enabled: true, confirm: "solar", name: "Ada" })).status).toBe(400);
    expect((await call(ctx, "PUT", path, { enabled: true, confirm: "solar", name: "Ada", if_changed_at: "2026-01-01T00:00:00.000Z" })).status).toBe(409);
    expect((await log(ctx)).entries).toEqual([]);

    const on = await switchOn(ctx);
    expect(on.status).toBe(200);
    const repo = on.body.auto_delivery.repos.solar;
    expect(repo).toMatchObject({ enabled: true, max_changed_lines: 400, max_files: 15, protected_paths: [], merge_method: "merge", changed_by: { login: expect.stringMatching(/^[0-9a-f]{8}$/), name: "Ada" } });
    expect(ctx.server.orchestrator.settings.auto_delivery?.repos.solar?.enabled).toBe(true);
    expect((await switchOn(ctx)).status).toBe(409);

    const off = await call(ctx, "PUT", path, { enabled: false, if_changed_at: "2020-01-01T00:00:00.000Z" });
    expect(off.status).toBe(200);
    expect(off.body.auto_delivery.repos.solar).toMatchObject({ enabled: false, changed_by: { login: repo?.changed_by.login } });
    expect((off.body.auto_delivery.repos.solar?.changed_at ?? "") > (repo?.changed_at ?? "")).toBe(true);
    // Off again is no change: no log line.
    expect((await call(ctx, "PUT", path, { enabled: false })).status).toBe(200);

    const entries = (await log(ctx)).entries;
    const bound = { project: { forge: "github", host: "github.com", path: "acme/solar" }, machines: [{ id: "m1", enrolled_at: expect.any(String) }] };
    expect(repo?.binding).toEqual(bound);
    expect(off.body.auto_delivery.repos.solar?.binding).toBeUndefined();
    expect(entries.map((e) => [e.scope, e.name, e.field, e.old_value, e.new_value])).toEqual([
      ["repo", "solar", "binding", bound, null],
      ["repo", "solar", "enabled", true, false],
      ["repo", "solar", "binding", null, bound],
      ["repo", "solar", "enabled", null, true],
    ]);
    expect(entries[3]).toMatchObject({ at: repo?.changed_at, actor: { name: "Ada" } });
    expect(entries[2]).toMatchObject({ at: repo?.changed_at, actor: { name: "Ada" } });
    expect(entries[0]?.actor.name).toBeUndefined();
  });

  it("switches a workspace on and off", async () => {
    const ctx = await start();
    report(ctx);
    const on = await call(ctx, "PUT", "/workspaces/ws/enabled", { enabled: true, confirm: "ws", name: "Ada", if_changed_at: null, bind: await bindOf(ctx, "/workspaces/ws") });
    expect(on.status).toBe(200);
    expect(on.body.auto_delivery.workspaces.ws).toMatchObject({ enabled: true, changed_by: { name: "Ada" } });
    expect(on.body.auto_delivery.workspaces.ws).not.toHaveProperty("max_files");
    expect((await call(ctx, "PUT", "/workspaces/ws/condition", { max_files: 3, if_changed_at: null })).status).toBe(404);
    expect((await call(ctx, "PUT", "/workspaces/ws/enabled", { enabled: false })).body.auto_delivery.workspaces.ws?.enabled).toBe(false);
    expect((await log(ctx, "?workspace=ws")).entries.map((e) => e.new_value)).toEqual([null, false, { machines: [{ id: "m1", enrolled_at: expect.any(String) }] }, true]);
  });

  it("refuses a repo or workspace no machine reports, a bad name, and too many entries", async () => {
    const ctx = await start();
    expect((await switchOn(ctx)).status).toBe(404);
    report(ctx);
    expect((await switchOn(ctx, "other")).status).toBe(404);
    expect((await call(ctx, "PUT", "/workspaces/other/enabled", { enabled: true, confirm: "other", name: "Ada", if_changed_at: null })).status).toBe(404);
    expect((await call(ctx, "PUT", "/repos/other/enabled", { enabled: false })).status).toBe(404);
    expect((await call(ctx, "PUT", "/repos/other/condition", { max_files: 3, if_changed_at: null })).status).toBe(404);
    expect((await call(ctx, "PUT", `/repos/${encodeURIComponent("a/b")}/enabled`, { enabled: false })).status).toBe(400);
    expect((await call(ctx, "PUT", `/repos/${encodeURIComponent("x y")}/enabled`, { enabled: false })).status).toBe(400);
    expect((await call(ctx, "PUT", "/machines/solar/enabled", { enabled: false })).status).toBe(404);
    expect((await log(ctx)).entries).toEqual([]);

    const many = Array.from({ length: AUTO_DELIVERY_LIMITS.scopes + 1 }, (_, i) => `r${i}`);
    report(ctx, many);
    for (const repo of many.slice(0, AUTO_DELIVERY_LIMITS.scopes)) expect((await call(ctx, "PUT", `/repos/${repo}/condition`, { max_files: 3, if_changed_at: null })).status).toBe(200);
    expect((await call(ctx, "PUT", `/repos/${many.at(-1)}/condition`, { max_files: 3, if_changed_at: null })).status).toBe(409);
  });

  it("changes one condition per request, with bounds, the version read and one log line each", async () => {
    const ctx = await start();
    report(ctx);
    const path = "/repos/solar/condition";
    const lines = await call(ctx, "PUT", path, { max_changed_lines: 200, name: "Ada", if_changed_at: null });
    expect(lines.status).toBe(200);
    expect(lines.body.auto_delivery.repos.solar).toMatchObject({ enabled: false, max_changed_lines: 200, max_files: 15 });
    let at = lines.body.auto_delivery.repos.solar?.changed_at ?? null;
    expect((await call(ctx, "PUT", path, { max_files: 5, if_changed_at: null })).status).toBe(409);
    expect((await call(ctx, "PUT", path, { max_files: 5, max_changed_lines: 10, if_changed_at: at })).status).toBe(400);
    expect((await call(ctx, "PUT", path, { max_changed_lines: MAX_DIFF_LINES + 1, if_changed_at: at })).status).toBe(400);
    expect((await call(ctx, "PUT", path, { protected_paths: ["/etc/**"], if_changed_at: at })).status).toBe(400);
    expect((await call(ctx, "PUT", path, { protected_paths: ["**"], if_changed_at: at })).status).toBe(400);
    expect((await call(ctx, "PUT", path, { enabled: true, if_changed_at: at })).status).toBe(400);
    for (const change of [{ max_files: 5 }, { protected_paths: ["package.json", "vitest.config.ts"] }, { merge_method: "rebase", confirm: "solar", name: "Ada" }]) {
      const answer = await call(ctx, "PUT", path, { ...change, if_changed_at: at });
      expect(answer.status).toBe(200);
      at = answer.body.auto_delivery.repos.solar?.changed_at ?? null;
    }
    expect((await state(ctx)).auto_delivery.repos.solar).toMatchObject({ enabled: false, max_changed_lines: 200, max_files: 5, protected_paths: ["package.json", "vitest.config.ts"], merge_method: "rebase", changed_at: at });
    expect((await log(ctx, "?repo=solar")).entries.map((e) => [e.field, e.old_value, e.new_value])).toEqual([
      ["merge_method", "merge", "rebase"],
      ["protected_paths", [], ["package.json", "vitest.config.ts"]],
      ["max_files", 15, 5],
      ["max_changed_lines", null, 200],
    ]);
    expect(AUTO_DELIVERY_LIMITS.maxChangedLines).toBe(MAX_DIFF_LINES);
  });

  it("pages the log newest first and filters it by scope", async () => {
    const ctx = await start();
    report(ctx);
    await switchOn(ctx);
    await call(ctx, "POST", "/stop", {});
    await call(ctx, "PUT", "/repos/web/enabled", { enabled: true, confirm: "web", name: "Bo", if_changed_at: null, bind: await bindOf(ctx, "/repos/web") });
    const first = await log(ctx, "?limit=3");
    expect(first.entries.map((e) => e.scope)).toEqual(["repo", "repo", "stop"]);
    expect(first.next_before).toBe(first.entries[2]?.seq);
    expect((await log(ctx, `?limit=3&before=${first.next_before}`)).entries.map((e) => e.name)).toEqual(["solar", "solar"]);
    expect((await log(ctx, "?scope=stop")).entries).toHaveLength(1);
    expect((await log(ctx, "?repo=web")).entries).toHaveLength(2);
    expect((await call(ctx, "GET", "/log?repo=web&scope=stop")).status).toBe(400);
    expect((await call(ctx, "GET", `/log?limit=${AUTO_DELIVERY_LIMITS.logPageMax + 1}`)).status).toBe(400);
  });
});

describe("the stop switch", () => {
  it("stops with no precondition and no name, wins over every entry, and needs a deliberate release", async () => {
    const ctx = await start();
    report(ctx);
    await switchOn(ctx);
    const stopped = await raw(ctx, "POST", "/api/auto-delivery/stop", { cookie: ctx.cookie as string }, undefined);
    expect(stopped).toBe(200);
    const read = await state(ctx);
    expect(read.auto_delivery.stopped).toMatchObject({ by: { login: expect.stringMatching(/^[0-9a-f]{8}$/) } });
    expect(read.auto_delivery.repos.solar?.enabled).toBe(true);
    // Stopping again changes nothing and writes no line.
    expect((await call(ctx, "POST", "/stop", { name: "Bo" })).body.auto_delivery.stopped).toEqual(read.auto_delivery.stopped);

    const at = read.auto_delivery.stopped?.at as string;
    expect((await call(ctx, "POST", "/release", {})).status).toBe(400);
    expect((await call(ctx, "POST", "/release", { confirm: "start", if_stopped_at: at })).status).toBe(400);
    expect((await call(ctx, "POST", "/release", { confirm: "yes", name: "Ada", if_stopped_at: at })).status).toBe(400);
    expect((await call(ctx, "POST", "/release", { confirm: "start", name: "Ada", if_stopped_at: "2020-01-01T00:00:00.000Z" })).status).toBe(409);
    const released = await call(ctx, "POST", "/release", { confirm: "start", name: "Ada", if_stopped_at: at });
    expect(released.status).toBe(200);
    expect(released.body.auto_delivery.stopped).toBeUndefined();
    expect(released.body.auto_delivery.repos.solar?.enabled).toBe(true);
    expect((await call(ctx, "POST", "/release", { confirm: "start", name: "Ada", if_stopped_at: at })).status).toBe(409);
    expect((await log(ctx, "?scope=stop")).entries.map((e) => [e.old_value, e.new_value, e.actor.name ?? null])).toEqual([
      [true, false, "Ada"],
      [false, true, null],
    ]);
  });

  it("and every entry survive a restart of the server", async () => {
    const dbPath = tempDb();
    const first = await start({ dbPath });
    report(first);
    await switchOn(first);
    await call(first, "PUT", "/repos/solar/condition", { max_files: 4, if_changed_at: (await state(first)).auto_delivery.repos.solar?.changed_at });
    await call(first, "POST", "/stop", {});
    const before = await state(first);
    const lines = await log(first);
    await servers.splice(0)[0]?.close();

    const second = await start({ dbPath });
    expect(await state(second)).toEqual(before);
    expect(await log(second)).toEqual(lines);
    expect(second.server.orchestrator.settings.auto_delivery).toEqual(before.auto_delivery);
  });

  it("is on and cannot be released while the server runs with BRT_AUTO_DELIVERY=off", async () => {
    const ctx = await start({ autoDeliveryOff: true });
    report(ctx);
    const read = await state(ctx);
    expect(read.auto_delivery.stopped).toMatchObject({ by: { env: "BRT_AUTO_DELIVERY" } });
    expect((await api<Settings>(ctx.url, "GET", "/api/settings", undefined, ctx.cookie)).body.auto_delivery?.stopped?.by).toEqual({ env: "BRT_AUTO_DELIVERY" });
    expect((await call(ctx, "POST", "/stop", {})).status).toBe(200);
    const release = await call(ctx, "POST", "/release", { confirm: "start", name: "Ada", if_stopped_at: read.auto_delivery.stopped?.at });
    expect(release.status).toBe(409);
    expect(release.body.error).toMatch(/BRT_AUTO_DELIVERY=off/);
    expect((await state(ctx)).auto_delivery.stopped?.by).toEqual({ env: "BRT_AUTO_DELIVERY" });
  });
});

describe("loosening a condition", () => {
  it("needs the repo name typed again and a name, also while the repo is on; tightening does not", async () => {
    const ctx = await start();
    report(ctx);
    const path = "/repos/solar/condition";
    const at = async () => (await state(ctx)).auto_delivery.repos.solar?.changed_at ?? null;
    const loosen = [{ max_changed_lines: 5000 }, { max_files: 16 }, { merge_method: "squash" }];
    for (const change of loosen) {
      expect((await call(ctx, "PUT", path, { ...change, if_changed_at: await at() })).status, JSON.stringify(change)).toBe(400);
      expect((await call(ctx, "PUT", path, { ...change, name: "Ada", if_changed_at: await at() })).status).toBe(400);
      expect((await call(ctx, "PUT", path, { ...change, confirm: "web", name: "Ada", if_changed_at: await at() })).status).toBe(400);
    }
    expect((await log(ctx)).entries).toEqual([]);
    for (const change of [{ max_changed_lines: 100 }, { max_files: 3 }, { protected_paths: ["package.json"] }, { protected_paths: ["package.json", "src/**"] }, { protected_paths: ["src/**", "package.json"] }]) {
      expect((await call(ctx, "PUT", path, { ...change, if_changed_at: await at() })).status, JSON.stringify(change)).toBe(200);
    }
    expect((await switchOn(ctx, "solar", await at())).status).toBe(200);
    for (const change of [{ max_changed_lines: 101 }, { max_files: 4 }, { protected_paths: ["src/**"] }, { protected_paths: ["src/a/**", "package.json"] }, { merge_method: "rebase" }]) {
      expect((await call(ctx, "PUT", path, { ...change, if_changed_at: await at() })).status, JSON.stringify(change)).toBe(400);
      const ok = await call(ctx, "PUT", path, { ...change, confirm: "solar", name: "Bo", if_changed_at: await at() });
      expect(ok.status, JSON.stringify(change)).toBe(200);
    }
    const lines = (await log(ctx, "?repo=solar&limit=5")).entries;
    expect(lines.map((e) => [e.field, e.actor.name])).toEqual([
      ["merge_method", "Bo"],
      ["protected_paths", "Bo"],
      ["protected_paths", "Bo"],
      ["max_files", "Bo"],
      ["max_changed_lines", "Bo"],
    ]);
  });
});

describe("the typed name", () => {
  it("is NFKC, trimmed, 1 to 60 characters, without control, format or separator characters", async () => {
    const ctx = await start();
    report(ctx);
    for (const name of ["a\u200fb", "a\u2028b", "a\u2029b", "a\u202eb", "a\u200bb", "a\u0007b", "a\u0085b", "\ufeff", "   ", "x".repeat(61)]) {
      expect((await call(ctx, "PUT", "/repos/solar/enabled", { enabled: true, confirm: "solar", name, if_changed_at: null })).status, JSON.stringify(name)).toBe(400);
    }
    const on = await call(ctx, "PUT", "/repos/solar/enabled", { enabled: true, confirm: "solar", name: "  \uff21da Lovelace ", if_changed_at: null, bind: await bindOf(ctx, "/repos/solar") });
    expect(on.status).toBe(200);
    expect(on.body.auto_delivery.repos.solar?.changed_by.name).toBe("Ada Lovelace");
  });
});

describe("who can change it", () => {
  const writes: [string, string, unknown][] = [
    ["PUT", "/api/auto-delivery/repos/solar/enabled", { enabled: true, confirm: "solar", name: "Ada", if_changed_at: null }],
    ["PUT", "/api/auto-delivery/repos/solar/enabled", { enabled: false }],
    ["PUT", "/api/auto-delivery/workspaces/ws/enabled", { enabled: true, confirm: "ws", name: "Ada", if_changed_at: null }],
    ["PUT", "/api/auto-delivery/repos/solar/condition", { max_files: 3, if_changed_at: null }],
    ["POST", "/api/auto-delivery/stop", {}],
    ["POST", "/api/auto-delivery/release", { confirm: "start", name: "Ada", if_stopped_at: "2026-01-01T00:00:00.000Z" }],
  ];
  const reads = ["/api/auto-delivery", "/api/auto-delivery/log"];

  it("only a person with the login cookie: no token, no other site, no runner", async () => {
    const ctx = await start();
    report(ctx);
    const cookie = ctx.cookie as string;
    const callers: [string, Record<string, string>, number][] = [
      ["no login", {}, 401],
      ["runner token as bearer", { authorization: `Bearer ${RUNNER_TOKEN}` }, 401],
      ["runner token as cookie", { cookie: `brt_session=${RUNNER_TOKEN}` }, 401],
      ["login cookie and runner token", { cookie, authorization: `Bearer ${RUNNER_TOKEN}` }, 401],
      ["login cookie and UI token", { cookie, authorization: `Bearer ${UI_TOKEN}` }, 401],
      ["UI token as bearer", { authorization: `Bearer ${UI_TOKEN}` }, 401],
      ["another site", { cookie, origin: "http://evil.example" }, 403],
    ];
    for (const [who, headers, status] of callers) {
      for (const [method, path, body] of writes) expect(await raw(ctx, method, path, headers, body), `${who}: ${method} ${path}`).toBe(status);
    }
    for (const [who, headers, status] of callers.filter(([, headers]) => headers.authorization === undefined || headers.cookie === undefined)) {
      for (const path of reads) expect(await raw(ctx, "GET", path, headers), `${who}: GET ${path}`).toBe(status);
    }
    expect(await state(ctx)).toMatchObject({ auto_delivery: { repos: {}, workspaces: {} } });
    expect((await log(ctx)).entries).toEqual([]);
    expect(await raw(ctx, "PUT", "/api/auto-delivery/repos/solar/enabled", { cookie, origin: ctx.url }, { ...(writes[0]?.[2] as object), bind: await bindOf(ctx, "/repos/solar") })).toBe(200);
  });

  it("with BRT_AUTH=off: nothing can be switched on, loosened or released; off and stop work, as memory does", async () => {
    const ctx = await start({ auth: { mode: "off" } });
    report(ctx);
    for (const [method, path, body] of writes) {
      const status = await raw(ctx, method, path, {}, body);
      const expected = path.endsWith("/stop") || (body as { enabled?: boolean }).enabled === false ? 200 : 409;
      expect(status, `${method} ${path}`).toBe(expected);
      expect(await raw(ctx, method, path, { authorization: `Bearer ${RUNNER_TOKEN}` }, body), `token: ${method} ${path}`).toBe(401);
    }
    const read = await state(ctx);
    expect(read).toMatchObject({ login_required: false, auto_delivery: { repos: {}, workspaces: {}, stopped: { by: { login: "no-login" } } } });
    expect((await log(ctx)).entries.map((e) => [e.field, e.actor.login])).toEqual([["stopped", "no-login"]]);
    const release = await call(ctx, "POST", "/release", { confirm: "start", name: "Ada", if_stopped_at: read.auto_delivery.stopped?.at });
    expect(release.status).toBe(409);
    expect(release.body.error).toMatch(/needs the login/);
    expect((await state(ctx)).auto_delivery.stopped).toEqual(read.auto_delivery.stopped);
  });

  it("the log has no route that changes it, and the table refuses an update or a delete", async () => {
    const dbPath = tempDb();
    const ctx = await start({ dbPath });
    report(ctx);
    await switchOn(ctx);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect(await raw(ctx, method, "/api/auto-delivery/log", { cookie: ctx.cookie as string })).toBe(405);
    expect(await raw(ctx, "PUT", "/api/auto-delivery", { cookie: ctx.cookie as string })).toBe(405);
    const db = new DatabaseSync(dbPath);
    expect(() => db.exec("UPDATE settings_log SET new_value = 'false'")).toThrow(/append-only/);
    expect(() => db.exec("DELETE FROM settings_log")).toThrow(/append-only/);
    const replace = "(seq, at, actor, scope, name, field, old_value, new_value) VALUES (1, 'x', '{}', 'stop', NULL, 'stopped', 'true', 'false')";
    expect(() => db.exec(`REPLACE INTO settings_log ${replace}`)).toThrow(/append-only/);
    expect(() => db.exec(`INSERT OR REPLACE INTO settings_log ${replace}`)).toThrow(/append-only/);
    expect(() => db.exec(`INSERT INTO settings_log ${replace} ON CONFLICT (seq) DO UPDATE SET new_value = 'false'`)).toThrow(/append-only/);
    db.close();
    expect((await log(ctx)).entries).toHaveLength(2);
  });

  it("no runner frame changes the setting or the log", async () => {
    const dbPath = tempDb();
    const ctx = await start({ dbPath });
    report(ctx);
    await switchOn(ctx);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const snapshot = () => JSON.stringify([db.prepare("SELECT * FROM auto_delivery_scopes").all(), db.prepare("SELECT * FROM auto_delivery_stop").all(), db.prepare("SELECT * FROM settings_log").all()]);
    const before = snapshot();
    const runner = await connectRunner(ctx.url, RUNNER_TOKEN, { machine_id: "m2" });
    sockets.push(runner.ws);
    const now = new Date().toISOString();
    const payload = { auto_delivery: { stopped: undefined, repos: { web: { enabled: true } } }, enabled: true, confirm: "web" };
    const frames: Record<string, Record<string, unknown>> = {
      "terminal.session": { type: "terminal.session", run_id: "term-ad1", session_id: "ad1", cwd: "/w/web", started_at: now, ...payload },
      events: { type: "events", events: [runnerEvent("term-ad1", 0, { type: "log", level: "info", message: "PUT /api/auto-delivery/repos/web/enabled" } as Event)] },
      heartbeat: { type: "heartbeat", ts: now, active_runs: ["term-ad1"], ...payload },
      "command.result": { type: "command.result", command_id: "c1", ok: true, ...payload },
      "pr.status": { type: "pr.status", run_id: "term-ad1", state: "open", ...payload },
      "ticket.lookup": { type: "ticket.lookup", lookup_id: "l1", title: "x", ...payload },
      "preflight.run": { type: "preflight.run", request_id: "p1", ok: false, error: "x", ...payload },
      "file.content": { type: "file.content", request_id: "f1", new: "x", ...payload },
      "change.content": { type: "change.content", request_id: "c1", data: "eA==", ...payload },
      // An answer to a read the server never asked for: it must not become a claim.
      "protection.read": { type: "protection.read", request_id: "r1", state: "protected", required_checks: ["ci"], ...payload },
      "ticket.list": { type: "ticket.list", list_id: "t1", tickets: [{ number: 1 }], ...payload },
      "memory.query": { type: "memory.query", query_id: "q1", run_id: "term-ad1", session_id: "ad1", op: "search", query: "x", ...payload },
      hello: { type: "hello", ...payload },
    };
    const types = RunnerFrame.options.map((option) => option.shape.type.value);
    expect(Object.keys(frames).sort()).toEqual([...types].sort());
    for (const frame of Object.values(frames)) runner.send(frame);
    await runner.closed;
    expect(snapshot()).toBe(before);
    db.close();
    expect((await state(ctx)).auto_delivery.repos.web).toBeUndefined();
  });
});

describe("PUT /api/settings", () => {
  it("keeps the stored setting whatever the body holds, with or without a version, and writes no log line", async () => {
    const ctx = await start();
    report(ctx);
    await switchOn(ctx, "web");
    const before = await state(ctx);
    const crafted = {
      stopped: undefined,
      repos: { solar: { enabled: true, max_changed_lines: 5000, max_files: 1000, protected_paths: [], merge_method: "merge", changed_at: "2026-01-01T00:00:00.000Z", changed_by: { login: "00000000" } } },
      workspaces: { ws: { enabled: true, changed_at: "2026-01-01T00:00:00.000Z", changed_by: { login: "00000000" } } },
    };
    const version = (await api<Settings>(ctx.url, "GET", "/api/settings", undefined, ctx.cookie)).body.version;
    for (const body of [
      { repo_limits: {}, templates: [], version, auto_delivery: crafted },
      { repo_limits: {}, templates: [], auto_delivery: crafted },
      { repo_limits: {}, templates: [], auto_delivery: { repos: { solar: { enabled: true } } } },
      { repo_limits: {}, templates: [], auto_delivery: null },
    ]) {
      const saved = await api<Settings>(ctx.url, "PUT", "/api/settings", body, ctx.cookie);
      expect(saved.status).toBe(200);
      expect(saved.body.auto_delivery).toEqual(before.auto_delivery);
    }
    expect((await state(ctx)).auto_delivery).toEqual(before.auto_delivery);
    expect((await log(ctx)).entries).toHaveLength(2);
  });
});

describe("the old default merge method in stored entries", () => {
  const AT = "2026-12-01T00:00:00.000Z";
  const ADA = '{"login":"0a1b2c3d","name":"Ada"}';
  const bindingAt = (alias: string, at: string) => JSON.stringify({ project: { forge: "github", host: "github.com", path: `acme/${alias}` }, machines: [{ id: "m1", enrolled_at: AT }], at });
  // As the previous server left them: a switch-on wrote the default squash into the row and logged only the switch
  // and the binding; a person's change of the method has its own line.
  const oldDatabase = (): string => {
    const dbPath = tempDb();
    new Store(dbPath).close();
    const db = new DatabaseSync(dbPath);
    const row = db.prepare("INSERT INTO auto_delivery_scopes (scope, name, enabled, max_changed_lines, max_files, protected_paths, merge_method, changed_at, changed_by, binding) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)");
    const line = db.prepare("INSERT INTO settings_log (at, actor, scope, name, field, old_value, new_value) VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const [alias, method] of [["solar", "squash"], ["web", "squash"], ["picked", "rebase"], ["kept", "squash"]] as const) {
      row.run("repo", alias, 400, 15, "[]", method, AT, ADA, bindingAt(alias, AT));
      line.run(AT, ADA, "repo", alias, "enabled", "null", "true");
    }
    line.run(AT, ADA, "repo", "picked", "merge_method", '"squash"', '"rebase"');
    line.run(AT, ADA, "repo", "kept", "merge_method", '"squash"', '"rebase"');
    line.run(AT, ADA, "repo", "kept", "merge_method", '"rebase"', '"squash"');
    row.run("workspace", "ws", null, null, null, null, AT, ADA, null);
    db.close();
    return dbPath;
  };
  const lines = (dbPath: string) => {
    const db = new DatabaseSync(dbPath);
    const rows = db.prepare("SELECT name, actor, field, old_value, new_value, reason FROM settings_log ORDER BY seq").all() as { name: string; actor: string; field: string; old_value: string; new_value: string; reason: string | null }[];
    db.close();
    return rows;
  };

  it("moves a squash that no person chose to merge with one line of the orchestrator, keeps a logged choice, and does it once", () => {
    const dbPath = oldDatabase();
    const before = lines(dbPath);
    const store = new Store(dbPath);
    const repos = store.getSettings().auto_delivery?.repos ?? {};
    expect(repos.solar).toMatchObject({ enabled: true, merge_method: "merge", changed_at: AT, changed_by: { login: "0a1b2c3d" }, binding: { machines: [{ id: "m1" }] } });
    expect(repos.solar?.merge_method_changed_by_server).toMatchObject({ from: "squash", reason: expect.stringContaining("must choose it again") });
    expect(repos.web?.merge_method).toBe("merge");
    expect(repos.picked).toMatchObject({ merge_method: "rebase" });
    expect(repos.kept).toMatchObject({ merge_method: "squash" });
    expect(repos.picked?.merge_method_changed_by_server).toBeUndefined();
    expect(repos.kept?.merge_method_changed_by_server).toBeUndefined();
    store.close();
    const after = lines(dbPath);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length).map((l) => [l.name, JSON.parse(l.actor), l.field, JSON.parse(l.old_value), JSON.parse(l.new_value)])).toEqual([
      ["solar", { login: "orchestrator" }, "merge_method", "squash", "merge"],
      ["web", { login: "orchestrator" }, "merge_method", "squash", "merge"],
    ]);
    new Store(dbPath).close();
    expect(lines(dbPath)).toEqual(after);
  });

  it("matches the repo name exactly: no pattern, no prefix, no case folding, no workspace line", () => {
    const dbPath = tempDb();
    new Store(dbPath).close();
    const db = new DatabaseSync(dbPath);
    const row = db.prepare("INSERT INTO auto_delivery_scopes (scope, name, enabled, max_changed_lines, max_files, protected_paths, merge_method, changed_at, changed_by) VALUES ('repo', ?, 0, 400, 15, '[]', 'squash', ?, ?)");
    const line = db.prepare("INSERT INTO settings_log (at, actor, scope, name, field, old_value, new_value) VALUES (?, ?, ?, ?, 'merge_method', '\"rebase\"', '\"squash\"')");
    // Untouched names that a pattern would match against a chosen one, and chosen names a pattern of an untouched one
    // would match, in both directions.
    const untouched = ["a_b", "100%", "cXd", "2000", "port", "folio", "Solar", "shared"];
    const chosen = ["aXb", "1000", "c_d", "200%", "photobook", "photobook2", "solar"];
    for (const name of [...untouched, ...chosen]) row.run(name, AT, ADA);
    for (const name of chosen) line.run(AT, ADA, "repo", name);
    line.run(AT, ADA, "workspace", "shared");
    db.prepare("INSERT INTO auto_delivery_scopes (scope, name, enabled, changed_at, changed_by) VALUES ('workspace', 'a_b', 0, ?, ?)").run(AT, ADA);
    db.close();
    new Store(dbPath).close();
    const check = new DatabaseSync(dbPath);
    const methods = Object.fromEntries(check.prepare("SELECT name, merge_method FROM auto_delivery_scopes WHERE scope = 'repo'").all().map((r) => [r.name, r.merge_method]));
    const moved = check.prepare("SELECT scope, name FROM settings_log WHERE actor = '{\"login\":\"orchestrator\"}' ORDER BY name").all().map((r) => `${String(r.scope)}:${String(r.name)}`);
    check.close();
    for (const name of untouched) expect(methods[name], name).toBe("merge");
    for (const name of chosen) expect(methods[name], name).toBe("squash");
    expect(moved).toEqual([...untouched].sort().map((name) => `repo:${name}`));
  });

  it("changes nothing when it stops half-way: the rows and the log move together", () => {
    const dbPath = oldDatabase();
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TRIGGER fail_web BEFORE INSERT ON settings_log WHEN NEW.name = 'web' BEGIN SELECT RAISE(ABORT, 'stopped half-way'); END");
    db.close();
    expect(() => new Store(dbPath)).toThrow(/stopped half-way/);
    const check = new DatabaseSync(dbPath);
    expect(check.prepare("SELECT name, merge_method FROM auto_delivery_scopes WHERE scope = 'repo' ORDER BY name").all().map((r) => ({ ...r }))).toEqual([
      { name: "kept", merge_method: "squash" },
      { name: "picked", merge_method: "rebase" },
      { name: "solar", merge_method: "squash" },
      { name: "web", merge_method: "squash" },
    ]);
    expect(check.prepare("SELECT COUNT(*) AS n FROM settings_log WHERE field = 'merge_method'").get()).toEqual({ n: 3 });
    check.exec("DROP TRIGGER fail_web");
    check.close();
    const store = new Store(dbPath);
    expect(store.getSettings().auto_delivery?.repos.web?.merge_method).toBe("merge");
    store.close();
  });

  it("opens a log table without the reason column, and a fresh database gets no line", () => {
    const fresh = tempDb();
    new Store(fresh).close();
    expect(lines(fresh)).toEqual([]);
    const dbPath = tempDb();
    const old = new DatabaseSync(dbPath);
    old.exec(`CREATE TABLE auto_delivery_scopes (scope TEXT NOT NULL CHECK (scope IN ('repo', 'workspace')), name TEXT NOT NULL, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      max_changed_lines INTEGER, max_files INTEGER, protected_paths TEXT, merge_method TEXT, changed_at TEXT NOT NULL, changed_by TEXT NOT NULL, PRIMARY KEY (scope, name))`);
    old.exec(`CREATE TABLE settings_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, scope TEXT NOT NULL CHECK (scope IN ('repo', 'workspace', 'stop')),
      name TEXT, field TEXT NOT NULL, old_value TEXT, new_value TEXT)`);
    old.prepare("INSERT INTO auto_delivery_scopes VALUES ('repo', 'solar', 0, 400, 15, '[]', 'squash', ?, ?)").run(AT, ADA);
    old.close();
    const store = new Store(dbPath);
    expect(store.settingsLog({ limit: 10 })).toEqual([
      expect.objectContaining({ actor: { login: "orchestrator" }, name: "solar", field: "merge_method", old_value: "squash", new_value: "merge", reason: expect.stringContaining("the default merge method changed from squash to merge") }),
    ]);
    store.close();
  });

  it("keeps the note until a person sets the method; keeping merge is logged as the person's choice and needs no confirmation", async () => {
    const ctx = await start({ dbPath: oldDatabase() });
    report(ctx);
    const path = "/repos/solar/condition";
    const at = async () => (await state(ctx)).auto_delivery.repos.solar?.changed_at ?? null;
    expect((await state(ctx)).auto_delivery.repos.solar?.merge_method_changed_by_server?.from).toBe("squash");
    const squash = await call(ctx, "PUT", path, { merge_method: "squash", if_changed_at: await at() });
    expect(squash.status).toBe(400);
    expect(squash.body.error).toMatch(/loosens merge_method/);
    const keep = await call(ctx, "PUT", path, { merge_method: "merge", if_changed_at: await at() });
    expect(keep.status).toBe(200);
    expect(keep.body.auto_delivery.repos.solar).toMatchObject({ enabled: true, merge_method: "merge", binding: { machines: [{ id: "m1" }] } });
    expect(keep.body.auto_delivery.repos.solar?.merge_method_changed_by_server).toBeUndefined();
    const [last] = (await log(ctx, "?repo=solar&limit=1")).entries;
    expect(last).toMatchObject({ field: "merge_method", old_value: "merge", new_value: "merge", actor: { login: expect.stringMatching(/^[0-9a-f]{8}$/) } });
    expect(last).not.toHaveProperty("reason");
    expect((await call(ctx, "PUT", path, { merge_method: "merge", if_changed_at: await at() })).status).toBe(200);
    expect((await log(ctx, "?repo=solar&limit=1")).entries[0]?.seq).toBe(last?.seq);
    const web = await call(ctx, "PUT", "/repos/web/condition", { merge_method: "squash", confirm: "web", name: "Bo", if_changed_at: (await state(ctx)).auto_delivery.repos.web?.changed_at ?? null });
    expect(web.body.auto_delivery.repos.web).toMatchObject({ merge_method: "squash" });
    expect(web.body.auto_delivery.repos.web?.merge_method_changed_by_server).toBeUndefined();
  });
});

describe("storage", () => {
  it("opens a database of an older server, whose settings document has no such field, and ignores one written into the document", async () => {
    const dbPath = tempDb();
    const old = new DatabaseSync(dbPath);
    old.exec("CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)");
    old.prepare("INSERT INTO settings (id, data) VALUES (1, ?)").run(
      JSON.stringify({ repo_limits: { solar: 1 }, templates: [], version: 4, auto_delivery: { repos: { solar: { enabled: true } } } }),
    );
    old.close();
    const store = new Store(dbPath);
    const settings = store.getSettings();
    expect(settings).toMatchObject({ repo_limits: { solar: 1 }, version: 4 });
    expect(settings.auto_delivery).toBeUndefined();
    store.putSettings({ ...settings, auto_delivery: { repos: {}, workspaces: {}, stopped: { at: new Date().toISOString(), by: { login: "00000000" } } } });
    expect(store.getSettings().auto_delivery).toBeUndefined();
    store.close();
  });

  it("reads an unreadable entry as off and an unreadable stop row as stopped", async () => {
    const dbPath = tempDb();
    new Store(dbPath).close();
    const db = new DatabaseSync(dbPath);
    db.exec(`INSERT INTO auto_delivery_scopes (scope, name, enabled, max_changed_lines, max_files, protected_paths, merge_method, changed_at, changed_by)
             VALUES ('repo', 'solar', 1, 999999, 15, '[]', 'squash', '2026-01-01T00:00:00.000Z', '{"login":"0a1b2c3d"}')`);
    db.exec(`INSERT INTO auto_delivery_stop (id, at, actor) VALUES (1, 'yesterday', 'not json')`);
    db.close();
    const store = new Store(dbPath);
    expect(store.getSettings().auto_delivery).toEqual({ repos: {}, workspaces: {}, stopped: { at: "1970-01-01T00:00:00.000Z", by: { login: "unknown" }, unreadable: true } });
    store.close();
  });

  it("lets a person release an unreadable stop on purpose, with if_stopped_at unreadable", async () => {
    const dbPath = tempDb();
    new Store(dbPath).close();
    const db = new DatabaseSync(dbPath);
    db.exec(`INSERT INTO auto_delivery_stop (id, at, actor) VALUES (1, 'yesterday', 'not json')`);
    db.close();
    const ctx = await start({ dbPath });
    const stopped = (await state(ctx)).auto_delivery.stopped;
    expect(stopped).toMatchObject({ unreadable: true });
    expect((await call(ctx, "POST", "/release", { confirm: "start", name: "Ada", if_stopped_at: stopped?.at })).status).toBe(409);
    const released = await call(ctx, "POST", "/release", { confirm: "start", name: "Ada", if_stopped_at: "unreadable" });
    expect(released.status).toBe(200);
    expect(released.body.auto_delivery.stopped).toBeUndefined();
    expect((await log(ctx)).entries.map((e) => [e.field, e.old_value, e.new_value])).toEqual([["stopped", true, false]]);
    await call(ctx, "POST", "/stop", {});
    expect((await call(ctx, "POST", "/release", { confirm: "start", name: "Ada", if_stopped_at: "unreadable" })).status).toBe(409);
  });

  it("sends the new setting to open pages", async () => {
    const ctx = await start();
    report(ctx);
    const feed = await connectFeed(ctx.url, ctx.cookie);
    sockets.push(feed.ws);
    await switchOn(ctx);
    const frame = await feed.frames.take((f) => f.type === "settings" && f.settings.auto_delivery !== undefined);
    expect(frame.type === "settings" && frame.settings.auto_delivery?.repos.solar?.enabled).toBe(true);
  });
});

// Nothing reads the setting yet: with it on everywhere a ticket run still stops at to_evaluate for a person.
describe("a run with automatic delivery on everywhere", () => {
  it("still waits for a person in to_evaluate, and no deliver command is sent", async () => {
    const ctx = await start();
    const o = ctx.server.orchestrator;
    const sent: ServerFrame[] = [];
    const conn = report(ctx, ["solar"], "ws", "m1", [remoteOf("solar")], (frame) => (sent.push(frame), true));
    expect((await switchOn(ctx)).status).toBe(200);
    expect((await call(ctx, "PUT", "/workspaces/ws/enabled", { enabled: true, confirm: "ws", name: "Ada", if_changed_at: null, bind: await bindOf(ctx, "/workspaces/ws") })).status).toBe(200);
    for (const [field, value] of [["max_changed_lines", AUTO_DELIVERY_LIMITS.maxChangedLines], ["max_files", AUTO_DELIVERY_LIMITS.maxFiles]] as const) {
      const at = (await state(ctx)).auto_delivery.repos.solar?.changed_at;
      expect((await call(ctx, "PUT", "/repos/solar/condition", { [field]: value, confirm: "solar", name: "Ada", if_changed_at: at })).status).toBe(200);
    }
    expect(o.settings.auto_delivery?.repos.solar).toMatchObject({ enabled: true, max_changed_lines: AUTO_DELIVERY_LIMITS.maxChangedLines });

    const run = o.createRun({ kind: "ticket", repo: "solar", ticket_number: 12, labels: [], limits: {}, priority: 0 });
    const used = new Set<number>();
    let seq = 0;
    const emit = (event: Event, session: string | null = null) =>
      o.runnerEvents(conn, "m1", [{ envelope: { v: PROTOCOL_VERSION, origin: "runner", machine_id: "m1", run_id: run.id, session_id: session, agent_id: null, seq: seq++, ts: new Date().toISOString(), event } }]);
    const take = (type: string) => {
      const i = sent.findIndex((f, n) => !used.has(n) && f.type === "command" && f.command.type === type);
      if (i < 0) throw new Error(`no ${type} command`);
      used.add(i);
      return sent[i] as Extract<ServerFrame, { type: "command" }>;
    };
    const ok = (frame: Extract<ServerFrame, { type: "command" }>) => o.runnerCommandResult({ type: "command.result", command_id: frame.command_id, ok: true });
    const gates = (round: number) => {
      ok(take("gates.run"));
      if (round > 0) emit({ type: "diff.captured", round, base_sha: "ba5e1234", files: [{ path: "src/cli.ts", status: "modified", added: 1, removed: 0, binary: false }], patch: "diff --git a/src/cli.ts", truncated: false, tree: "abc1234" });
      emit({ type: "gate.finished", gate_id: "test", round, required: true, status: "passed", exit_code: 0, duration_ms: 5, output_tail: "" });
      emit({ type: "gates.finished", round, configured: true });
    };
    const turn = (sid: string, text: string) => {
      emit({ type: "message.user", text: "the prompt", source: "orchestrator" }, sid);
      emit({ type: "message.assistant", text }, sid);
      emit({ type: "turn.ended", outcome: "success" }, sid);
    };
    const startCmd = take("run.start");
    emit({ type: "ticket.fetched", repo: "acme/solar", number: 12, title: "Add a flag", body: "b", labels: [], url: "https://forge.example/acme/solar/issues/12", ticket_key: "GH" });
    emit({ type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: "ba5e1234", fetched: true, branch: "feature/GH-12" });
    emit({ type: "setup.finished", cmd: "npm ci", ok: true, exit_code: 0, duration_ms: 1, output_tail: "" });
    ok(startCmd);
    gates(0);
    ok(take("session.start"));
    emit({ type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, "s-impl");
    turn("s-impl", "Done.\n\n```json\n" + JSON.stringify({ summary: "done", commit_subject: "add the flag" }) + "\n```");
    gates(1);
    ok(take("session.start"));
    emit({ type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-rev");
    turn("s-rev", "Done.\n\n```json\n" + JSON.stringify({ summary: "fine", findings: [] }) + "\n```");
    ok(take("session.end"));
    emit({ type: "session.ended", outcome: "closed" }, "s-rev");

    expect(o.store.getRun(run.id)?.state).toBe("to_evaluate");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(o.store.getRun(run.id)?.state).toBe("to_evaluate");
    const commands = sent.flatMap((f) => (f.type === "command" ? [f.command.type] : []));
    expect(commands.filter((type) => type.includes("deliver"))).toEqual([]);
    expect(o.store.eventsAfter(run.id, 0).filter((e) => e.envelope.event.type === "evaluation.recorded")).toEqual([]);
  });
});

describe("binding", () => {
  const SOLAR_PROJECT = { forge: "github", host: "github.com", path: "acme/solar" };

  it("GET .../binding lists the machines that report the repo, and binds only those with a token of their own and one readable project", async () => {
    const ctx = await start();
    report(ctx, ["solar"], "ws", "m1");
    report(ctx, ["solar"], "ws", "m2", [remoteOf("solar", "Acme/Solar")]);
    const conn: RunnerConn = { send: () => true, close: () => {} };
    const shared = { type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m3", hostname: "h3", runner_version: "0", labels: [], repos: ["solar"], capacity: 1, capabilities: ["ticket"], repo_remotes: [remoteOf("solar")] };
    expect(ctx.server.orchestrator.runnerHello(conn, shared as never, { kind: "shared" })).toBe(true);
    report(ctx, ["solar"], "ws", "m4", [{ ...remoteOf("solar"), origin: "/srv/git/solar" }]);
    const read = await candidate(ctx, "/repos/solar");
    expect(read.machines.map((m) => [m.id, m.bindable, m.reason ?? null])).toEqual([
      ["m1", true, null],
      ["m2", true, null],
      ["m3", false, "shared_token"],
      ["m4", false, "project_unknown"],
    ]);
    expect(read.bind).toEqual({ project: SOLAR_PROJECT, machines: [{ id: "m1", enrolled_at: expect.any(String) }, { id: "m2", enrolled_at: expect.any(String) }] });
    expect((await candidate(ctx, "/workspaces/ws")).bind).toEqual({ machines: ["m1", "m2", "m4"].map((id) => ({ id, enrolled_at: expect.any(String) })) });

    // A machine that reports the same alias at another project: nothing can be bound, and switching on is refused.
    report(ctx, ["solar"], "ws", "m5", [remoteOf("solar", "evil/solar")]);
    const doubt = await candidate(ctx, "/repos/solar");
    expect(doubt.bind).toBeNull();
    expect(doubt.problem).toMatch(/different forge projects/);
    const refused = await call(ctx, "PUT", "/repos/solar/enabled", { enabled: true, confirm: "solar", name: "Ada", if_changed_at: null, bind: read.bind });
    expect(refused.status).toBe(409);
    expect((await log(ctx)).entries).toEqual([]);
  });

  it("refuses to switch on when what would be bound changed between the look and the click, or the request names something else", async () => {
    const ctx = await start();
    report(ctx, ["solar"], "ws", "m1");
    const seen = await bindOf(ctx, "/repos/solar");
    report(ctx, ["solar"], "ws", "m2");
    const body = { enabled: true, confirm: "solar", name: "Ada", if_changed_at: null };
    expect((await call(ctx, "PUT", "/repos/solar/enabled", { ...body, bind: seen })).status).toBe(409);
    const now = await bindOf(ctx, "/repos/solar");
    if (now === null || now.project === undefined) throw new Error("nothing to bind");
    for (const bind of [
      { ...now, project: { ...now.project, path: "acme/other" } },
      { ...now, project: { ...now.project, host: "github.example.com" } },
      { ...now, machines: now.machines.slice(0, 1) },
      { ...now, machines: [...now.machines, { id: "m9", enrolled_at: now.machines[0]?.enrolled_at }] },
      { ...now, machines: now.machines.map((m) => ({ ...m, enrolled_at: "2020-01-01T00:00:00.000Z" })) },
      { machines: now.machines },
    ]) {
      expect((await call(ctx, "PUT", "/repos/solar/enabled", { ...body, bind })).status, JSON.stringify(bind)).toBe(409);
    }
    expect((await call(ctx, "PUT", "/repos/solar/enabled", { ...body })).status).toBe(400);
    expect((await log(ctx)).entries).toEqual([]);
    const on = await call(ctx, "PUT", "/repos/solar/enabled", { ...body, bind: now });
    expect(on.status).toBe(200);
    expect(on.body.auto_delivery.repos.solar?.binding).toEqual({ project: SOLAR_PROJECT, machines: now.machines });
  });

  it("adds a machine only as deliberately as switching on, and removes one with nothing more than the login", async () => {
    const ctx = await start();
    report(ctx, ["solar"], "ws", "m1");
    expect((await switchOn(ctx)).status).toBe(200);
    report(ctx, ["solar"], "ws", "m2");
    report(ctx, ["solar"], "ws", "m3", [remoteOf("solar", "acme/other")]);
    const m2 = (await candidate(ctx, "/repos/solar")).machines.find((m) => m.id === "m2");
    const machine = { id: "m2", enrolled_at: m2?.enrolled_at };
    const at = async () => (await state(ctx)).auto_delivery.repos.solar?.changed_at;
    expect((await call(ctx, "POST", "/repos/solar/machines", { machine, name: "Ada", if_changed_at: await at() })).status).toBe(400);
    expect((await call(ctx, "POST", "/repos/solar/machines", { machine, confirm: "web", name: "Ada", if_changed_at: await at() })).status).toBe(400);
    expect((await call(ctx, "POST", "/repos/solar/machines", { machine, confirm: "solar", if_changed_at: await at() })).status).toBe(400);
    expect((await call(ctx, "POST", "/repos/solar/machines", { machine, confirm: "solar", name: "Ada", if_changed_at: "2020-01-01T00:00:00.000Z" })).status).toBe(409);
    expect((await call(ctx, "POST", "/repos/solar/machines", { machine: { ...machine, enrolled_at: "2020-01-01T00:00:00.000Z" }, confirm: "solar", name: "Ada", if_changed_at: await at() })).status).toBe(409);
    const m3 = (await candidate(ctx, "/repos/solar")).machines.find((m) => m.id === "m3");
    expect((await call(ctx, "POST", "/repos/solar/machines", { machine: { id: "m3", enrolled_at: m3?.enrolled_at }, confirm: "solar", name: "Ada", if_changed_at: await at() })).status).toBe(409);
    expect((await call(ctx, "POST", "/repos/solar/machines", { machine: { id: "m1", enrolled_at: m2?.enrolled_at }, confirm: "solar", name: "Ada", if_changed_at: await at() })).status).toBe(409);
    expect((await log(ctx, "?repo=solar")).entries).toHaveLength(2);

    // The project of m3 makes the candidate doubtful; without m3 online m2 can be added.
    ctx.server.orchestrator.runnerClosed(report(ctx, ["web"], "ws", "m3"), "m3");
    const added = await call(ctx, "POST", "/repos/solar/machines", { machine, confirm: "solar", name: "Bo", if_changed_at: await at() });
    expect(added.status).toBe(200);
    expect(added.body.auto_delivery.repos.solar?.binding?.machines.map((m) => m.id)).toEqual(["m1", "m2"]);
    const [line] = (await log(ctx, "?repo=solar")).entries;
    expect(line).toMatchObject({ field: "binding", actor: { name: "Bo" }, old_value: { machines: [{ id: "m1" }] }, new_value: { project: SOLAR_PROJECT, machines: [{ id: "m1" }, { id: "m2" }] } });

    expect((await call(ctx, "DELETE", "/repos/solar/machines/m9")).status).toBe(404);
    for (const id of ["m1", "m2"]) expect((await call(ctx, "DELETE", `/repos/solar/machines/${id}`)).status).toBe(200);
    const empty = (await state(ctx)).auto_delivery.repos.solar;
    expect(empty).toMatchObject({ enabled: true, binding: { project: SOLAR_PROJECT, machines: [] } });
    const lines = (await log(ctx, "?repo=solar")).entries;
    expect(lines.slice(0, 2).map((e) => [e.field, e.actor.name ?? null, (e.new_value as { machines: unknown[] }).machines.length])).toEqual([
      ["binding", null, 0],
      ["binding", null, 1],
    ]);
    // A workspace binds machines the same way.
    expect((await call(ctx, "POST", "/workspaces/ws/machines", { machine, confirm: "ws", name: "Ada", if_changed_at: "2020-01-01T00:00:00.000Z" })).status).toBe(404);
  });

  it("the new routes: only a person with the login cookie, and with BRT_AUTH=off a machine can be removed but not added", async () => {
    const ctx = await start();
    report(ctx, ["solar"], "ws", "m1");
    expect((await switchOn(ctx)).status).toBe(200);
    const cookie = ctx.cookie as string;
    const add = { machine: { id: "m2", enrolled_at: "2020-01-01T00:00:00.000Z" }, confirm: "solar", name: "Ada", if_changed_at: "2020-01-01T00:00:00.000Z" };
    for (const [headers, status] of [
      [{}, 401],
      [{ authorization: `Bearer ${RUNNER_TOKEN}` }, 401],
      [{ cookie, authorization: `Bearer ${RUNNER_TOKEN}` }, 401],
      [{ cookie, authorization: `Bearer ${UI_TOKEN}` }, 401],
      [{ cookie, origin: "http://evil.example" }, 403],
    ] as [Record<string, string>, number][]) {
      expect(await raw(ctx, "POST", "/api/auto-delivery/repos/solar/machines", headers, add)).toBe(status);
      expect(await raw(ctx, "DELETE", "/api/auto-delivery/repos/solar/machines/m1", headers)).toBe(status);
      if (headers.cookie === undefined || headers.origin !== undefined) expect(await raw(ctx, "GET", "/api/auto-delivery/repos/solar/binding", headers)).toBe(status);
    }
    expect((await state(ctx)).auto_delivery.repos.solar?.binding?.machines).toHaveLength(1);

    const dbPath = tempDb();
    const first = await start({ dbPath });
    report(first, ["solar"], "ws", "m1");
    expect((await switchOn(first)).status).toBe(200);
    await first.server.close();
    servers.splice(servers.indexOf(first.server), 1);
    const off = await start({ dbPath, auth: { mode: "off" } });
    report(off, ["solar"], "ws", "m1");
    const m1 = (await candidate(off, "/repos/solar")).machines[0];
    const again = await call(off, "POST", "/repos/solar/machines", { machine: { id: "m1", enrolled_at: m1?.enrolled_at }, confirm: "solar", name: "Ada", if_changed_at: (await state(off)).auto_delivery.repos.solar?.changed_at });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/needs the login/);
    expect((await call(off, "DELETE", "/repos/solar/machines/m1")).status).toBe(200);
    expect((await state(off)).auto_delivery.repos.solar?.binding?.machines).toEqual([]);
  });

  it("a machine enrolled again with the same id is another machine: the binding keeps the old enrolment", async () => {
    const ctx = await start();
    const o = ctx.server.orchestrator;
    const conn = report(ctx, ["solar"], "ws", "m1");
    expect((await switchOn(ctx)).status).toBe(200);
    const bound = (await state(ctx)).auto_delivery.repos.solar?.binding?.machines[0];
    o.runnerClosed(conn, "m1");
    o.deleteMachine("m1");
    await new Promise((resolve) => setTimeout(resolve, 5));
    report(ctx, ["solar"], "ws", "m1");
    const now = (await candidate(ctx, "/repos/solar")).machines[0];
    expect(now?.enrolled_at).not.toBe(bound?.enrolled_at);
    expect((await state(ctx)).auto_delivery.repos.solar?.binding?.machines).toEqual([bound]);
  });

  it("an entry stored before bindings, or changed since by an older server, has no binding", async () => {
    const dbPath = tempDb();
    // The table as the previous server made it, with one entry switched on.
    const old = new DatabaseSync(dbPath);
    old.exec(`CREATE TABLE auto_delivery_scopes (scope TEXT NOT NULL CHECK (scope IN ('repo', 'workspace')), name TEXT NOT NULL, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      max_changed_lines INTEGER, max_files INTEGER, protected_paths TEXT, merge_method TEXT, changed_at TEXT NOT NULL, changed_by TEXT NOT NULL, PRIMARY KEY (scope, name))`);
    old.prepare("INSERT INTO auto_delivery_scopes VALUES ('repo', 'web', 1, 400, 15, '[]', 'squash', '2026-12-01T00:00:00.000Z', '{\"login\":\"0123abcd\",\"name\":\"Ada\"}')").run();
    old.close();
    const ctx = await start({ dbPath });
    expect((await state(ctx)).auto_delivery.repos.web).toMatchObject({ enabled: true });
    expect((await state(ctx)).auto_delivery.repos.web).not.toHaveProperty("binding");
    report(ctx, ["solar"], "ws", "m1");
    expect((await switchOn(ctx)).status).toBe(200);
    expect((await state(ctx)).auto_delivery.repos.solar?.binding).toBeDefined();
    await ctx.server.close();
    servers.splice(servers.indexOf(ctx.server), 1);

    // An older server switches solar off and on again: it writes changed_at and leaves the column as it was.
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE auto_delivery_scopes SET enabled = 1, changed_at = '2027-01-01T00:00:00.000Z' WHERE name = 'solar'").run();
    db.close();
    const after = await start({ dbPath });
    expect((await state(after)).auto_delivery.repos.solar).toMatchObject({ enabled: true });
    expect((await state(after)).auto_delivery.repos.solar).not.toHaveProperty("binding");
  });
});

// Two fake runners over the hub, each with a token of its own, and the routes a person uses: the done-when of the
// binding. Nothing in this flow delivers: the record may say automatic, the run still waits for a person.
describe("the decision on a real server with two fake runners", () => {
  type Hello = Partial<Extract<RunnerFrame, { type: "hello" }>>;
  const enrol = async (ctx: Ctx, id: string): Promise<string> => (await api<{ token: string }>(ctx.url, "POST", "/api/machines", { id, labels: [] }, ctx.cookie)).body.token;
  const runnerOf = async (ctx: Ctx, id: string, remote: RepoRemote): Promise<FakeRunner> => {
    const runner = await connectRunner(ctx.url, await enrol(ctx, id), { machine_id: id, hostname: `host-${id}`, repos: ["solar"], capabilities: ["ticket", "merge", "change_request_check"], repo_remotes: [remote] } as Hello);
    sockets.push(runner.ws);
    return runner;
  };

  // FrameQueue.take drops the frames it skips, so these read `seen` and wait for the frame they need.
  const until = async <T>(find: () => T | undefined): Promise<T> => {
    for (let i = 0; i < 400; i++) {
      const found = find();
      if (found !== undefined) return found;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("timed out");
  };
  const used = new WeakMap<FakeRunner, Set<number>>();
  const command = (runner: FakeRunner, type: string) =>
    until(() => {
      const taken = used.get(runner) ?? new Set<number>();
      used.set(runner, taken);
      const i = runner.frames.seen.findIndex((f, n) => !taken.has(n) && f.type === "command" && f.command.type === type);
      if (i < 0) return undefined;
      taken.add(i);
      return runner.frames.seen[i] as Extract<ServerFrame, { type: "command" }>;
    });

  async function toEvaluate(ctx: Ctx, runner: FakeRunner, machineId: string, remote: RepoRemote): Promise<string> {
    const created = await api<{ id: string }>(ctx.url, "POST", "/api/runs", { kind: "ticket", repo: "solar", ticket_number: 12, machine_id: machineId }, ctx.cookie);
    expect(created.status).toBe(201);
    const runId = created.body.id;
    let seq = 0;
    const emit = async (event: Event, session: string | null = null) => {
      const at = seq++;
      runner.send({ type: "events", events: [runnerEvent(runId, at, event, { machine_id: machineId, session_id: session })] });
      await until(() => runner.frames.seen.find((f) => f.type === "ack" && f.run_id === runId && f.seq >= at));
    };
    const ok = (frame: Extract<ServerFrame, { type: "command" }>) => runner.send({ type: "command.result", command_id: frame.command_id, ok: true });
    const gates = async (round: number) => {
      ok(await command(runner, "gates.run"));
      if (round > 0) await emit({ type: "diff.captured", round, base_sha: "ba5e1234", files: [{ path: "src/cli.ts", status: "modified", added: 1, removed: 0, binary: false }], patch: "diff --git a/src/cli.ts b/src/cli.ts\n--- a/src/cli.ts\n+++ b/src/cli.ts\n@@ -1 +1,2 @@\n x\n+y\n", truncated: false, tree: "tree1" });
      await emit({ type: "gate.finished", gate_id: "test", round, required: true, status: "passed", exit_code: 0, duration_ms: 5, output_tail: "" });
      await emit({ type: "gates.finished", round, configured: true, gates_hash: "c".repeat(64), sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: true, gate_net: "proxy", gate_cache: "overlay" });
    };
    const turn = async (sid: string, text: string) => {
      await emit({ type: "message.user", text: "the prompt", source: "orchestrator" }, sid);
      await emit({ type: "message.assistant", text }, sid);
      await emit({ type: "turn.ended", outcome: "success" }, sid);
    };
    const start = await command(runner, "run.start");
    await emit({ type: "ticket.fetched", repo: remote.project ?? "", number: 12, title: "Add a flag", body: "b", labels: [], ticket_key: "GH" });
    await emit({ type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: "ba5e1234", fetched: true, branch: "feature/GH-12", forge: "github", repo_remote: remote });
    ok(start);
    await gates(0);
    ok(await command(runner, "session.start"));
    await emit({ type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, "s-impl");
    await turn("s-impl", "Done.\n\n```json\n" + JSON.stringify({ summary: "done", commit_subject: "add the flag", open_decisions: [] }) + "\n```");
    await gates(1);
    ok(await command(runner, "session.start"));
    await emit({ type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-rev");
    await turn("s-rev", "Done.\n\n```json\n" + JSON.stringify({ summary: "fine", findings: [] }) + "\n```");
    ok(await command(runner, "session.end"));
    await emit({ type: "session.ended", outcome: "closed" }, "s-rev");
    for (let i = 0; i < 50 && ctx.server.orchestrator.store.getRun(runId)?.state !== "to_evaluate"; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ctx.server.orchestrator.store.getRun(runId)?.state).toBe("to_evaluate");
    return runId;
  }

  it("stores no login of an origin, from a hello or from workspace.prepared", async () => {
    const dbPath = tempDb();
    const ctx = await start({ dbPath });
    const secret = { ...remoteOf("solar"), origin: "https://x-access-token:FAKEPASS123@github.com/acme/solar.git" };
    const m1 = await runnerOf(ctx, "m1", secret);
    expect((await candidate(ctx, "/repos/solar")).machines[0]).toMatchObject({ id: "m1", bindable: true });
    await toEvaluate(ctx, m1, "m1", secret);
    const db = new DatabaseSync(dbPath);
    try {
      const stored = db.prepare("SELECT envelope FROM events").all().map((row) => String(row.envelope));
      expect(stored.some((text) => text.includes("github.com/acme/solar.git"))).toBe(true);
      expect(stored.filter((text) => text.includes("FAKEPASS123"))).toEqual([]);
    } finally {
      db.close();
    }
  });

  const decisionOf = (ctx: Ctx, runId: string) => {
    const decided = ctx.server.orchestrator.store.eventsAfter(runId, 0).map((e) => e.envelope.event).filter((e) => e.type === "delivery.decided");
    expect(decided).toHaveLength(1);
    return decided[0] as Extract<Event, { type: "delivery.decided" }>;
  };

  it("binds m1 and acme/solar: a second machine and another project are not bound, the bound pair is automatic in the record only", async () => {
    const ctx = await start();
    const m1 = await runnerOf(ctx, "m1", remoteOf("solar"));
    expect((await switchOn(ctx)).status).toBe(200);
    expect((await state(ctx)).auto_delivery.repos.solar?.binding).toEqual({ project: { forge: "github", host: "github.com", path: "acme/solar" }, machines: [{ id: "m1", enrolled_at: expect.any(String) }] });
    const m2 = await runnerOf(ctx, "m2", remoteOf("solar"));

    const second = decisionOf(ctx, await toEvaluate(ctx, m2, "m2", remoteOf("solar")));
    expect(second.mode).toBe("person");
    expect(second.checks.filter((c) => !c.ok)).toEqual([{ id: "setting", ok: false, reasons: [{ code: "machine_not_bound", level: "repo", name: "solar", detail: "not_listed" }] }]);

    const other = decisionOf(ctx, await toEvaluate(ctx, m1, "m1", remoteOf("solar", "acme/other")));
    expect(other.mode).toBe("person");
    expect(other.checks.filter((c) => !c.ok)).toEqual([{ id: "setting", ok: false, reasons: [{ code: "project_differs", level: "repo", name: "solar" }] }]);

    const runId = await toEvaluate(ctx, m1, "m1", remoteOf("solar"));
    const bound = decisionOf(ctx, runId);
    expect(bound).toMatchObject({ mode: "auto", shadow: true, version: 22 });
    expect(isAutomaticDecision(bound)).toBe(true);
    // Shadow mode: the run waits, nothing was sent that delivers or merges, no evaluation was recorded.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ctx.server.orchestrator.store.getRun(runId)?.state).toBe("to_evaluate");
    const sent = [...m1.frames.seen, ...m2.frames.seen].flatMap((f) => (f.type === "command" ? [f.command.type] : []));
    expect(sent.filter((type) => /deliver|merge/.test(type))).toEqual([]);
    expect(ctx.server.orchestrator.store.eventsAfter(runId, 0).some((e) => e.envelope.event.type === "evaluation.recorded")).toBe(false);
    const approved = await api(ctx.url, "POST", `/api/runs/${runId}/evaluate`, { decision: "approve", override: false, tree: "tree1" }, ctx.cookie);
    expect(approved.status).toBe(202);
    expect((await command(m1, "run.deliver")).command).toMatchObject({ type: "run.deliver", tree: "tree1" });
  });
});
