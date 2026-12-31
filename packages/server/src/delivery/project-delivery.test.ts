import { afterEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type AutoDeliveryState, type Project, type ProjectBinding, type ProjectBindingCandidate, type Settings, type SettingsLogPage } from "@brt/protocol";
import type { RunnerConn } from "../orchestrator/orchestrator.ts";
import { createServer, type RunningServer, type ServerOptions } from "../http/server.ts";
import { api, login } from "../testing/test-support.ts";

const UI_TOKEN = "ui-token-for-project-delivery-tests";
const RUNNER_TOKEN = "runner-token-for-project-delivery-tests";

const servers: RunningServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

const alpha: Project = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar", "web"], workspaces: ["ws"] };
const beta: Project = { id: "beta-x1y2", name: "Beta", colour: "teal", repos: [], workspaces: [] };

type Ctx = { url: string; cookie: string | undefined; server: RunningServer };
type Answer<T> = T & { error?: string; code?: string };

// A server with the projects alpha and beta, and one machine that reports solar, web and the workspace ws.
async function start(options: Partial<ServerOptions> = {}): Promise<Ctx> {
  const server = await createServer({ auth: { mode: "on", uiToken: UI_TOKEN }, runnerToken: RUNNER_TOKEN, dbPath: ":memory:", ...options });
  servers.push(server);
  const ctx = { url: server.url, cookie: options.auth?.mode === "off" ? undefined : await login(server.url, UI_TOKEN), server };
  const o = server.orchestrator;
  o.enrolMachine({ id: "m1", labels: [] });
  const conn: RunnerConn = { send: () => true, close: () => {} };
  const repos = ["solar", "web"];
  const hello = { type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m1", hostname: "h", runner_version: "0", labels: [], repos, capacity: 1, capabilities: ["ticket", "workspace"], workspace: "ws", repo_remotes: repos.map((alias) => ({ alias, forge: "github", project: `acme/${alias}`, origin: `git@github.com:acme/${alias}.git` })) };
  expect(o.runnerHello(conn, hello as never, { kind: "machine", machineId: "m1", tokenHash: o.store.getMachine("m1")?.token_hash ?? "" })).toBe(true);
  expect((await save(ctx, { projects: [alpha, beta] })).status).toBe(200);
  return ctx;
}

const call = <T = AutoDeliveryState>(ctx: Ctx, method: string, path: string, body?: unknown) => api<Answer<T>>(ctx.url, method, path, body, ctx.cookie);
const settings = async (ctx: Ctx): Promise<Settings> => (await call<Settings>(ctx, "GET", "/api/settings")).body;
// Like the page: the whole form with the version it read.
const save = async (ctx: Ctx, over: Record<string, unknown>) => call<Settings>(ctx, "PUT", "/api/settings", { repo_limits: {}, templates: [], version: (await settings(ctx)).version, ...over });
const log = async (ctx: Ctx, query: string) => (await call<SettingsLogPage>(ctx, "GET", `/api/auto-delivery/log${query}`)).body.entries;
const lines = async (ctx: Ctx, id = alpha.id) => (await log(ctx, `?project=${id}`)).map((e) => [e.actor.name ?? e.actor.login, e.field, e.old_value, e.new_value]);

async function repoOn(ctx: Ctx, name: string, scope: "repos" | "workspaces" = "repos") {
  const { bind } = (await call<{ bind: unknown }>(ctx, "GET", `/api/auto-delivery/${scope}/${name}/binding`)).body;
  return call(ctx, "PUT", `/api/auto-delivery/${scope}/${name}/enabled`, { enabled: true, confirm: name, name: "Ada", if_changed_at: null, bind });
}
const candidate = async (ctx: Ctx, id = alpha.id) => (await call<ProjectBindingCandidate>(ctx, "GET", `/api/auto-delivery/projects/${id}/binding`)).body;
const enabledPath = (id = alpha.id) => `/api/auto-delivery/projects/${id}/enabled`;
const entryOf = async (ctx: Ctx, id = alpha.id) => (await call(ctx, "GET", "/api/auto-delivery")).body.auto_delivery.projects?.[id];
const projectOn = async (ctx: Ctx, over: Record<string, unknown> = {}) =>
  call(ctx, "PUT", enabledPath(), { enabled: true, confirm: "Alpha", name: "Ada", if_changed_at: (await entryOf(ctx))?.changed_at ?? null, bind: (await candidate(ctx)).bind, ...over });
const remove = async (ctx: Ctx, over: Record<string, unknown> = {}, id = alpha.id) =>
  call<Settings>(ctx, "POST", `/api/projects/${id}/members/remove`, { repo: "solar", confirm: "solar", name: "Ada", version: (await settings(ctx)).version, ...over });
const drop = async (ctx: Ctx, over: Record<string, unknown> = {}, id = alpha.id) => call<Settings>(ctx, "DELETE", `/api/projects/${id}`, { confirm: "Alpha", name: "Ada", version: (await settings(ctx)).version, ...over });

const BOUND: ProjectBinding = { repos: ["solar", "web"], workspaces: ["ws"] };

it("names the repos of a machine that are on no forge", async () => {
  const { server } = await start();
  const o = server.orchestrator;
  const local = () => o.listMachines().find((m) => m.id === "m1")?.local_repos;
  expect(local()).toBeUndefined();
  const hello = { type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m1", hostname: "h", runner_version: "0", labels: [], repos: ["solar", "churn"], capacity: 1, capabilities: ["ticket"], repo_remotes: [{ alias: "solar", project: "acme/solar" }, { alias: "churn", project: "local/churn" }] };
  o.runnerHello({ send: () => true, close: () => {} }, hello as never, { kind: "machine", machineId: "m1", tokenHash: o.store.getMachine("m1")?.token_hash ?? "" });
  expect(local()).toEqual(["churn"]);
});

describe("the switch of a project", () => {
  it("binds the members the person saw, needs what the switch of a repo needs, and off needs nothing", async () => {
    const ctx = await start();
    expect(await candidate(ctx)).toEqual({ scope: "project", id: alpha.id, name: "Alpha", bind: BOUND });
    for (const over of [{ confirm: "alpha-k3f9" }, { confirm: undefined }, { name: undefined }, { if_changed_at: undefined }, { bind: undefined }]) {
      expect((await projectOn(ctx, over)).status, JSON.stringify(over)).toBe(400);
    }
    for (const over of [{ if_changed_at: "2026-01-01T00:00:00.000Z" }, { bind: { repos: ["solar"], workspaces: ["ws"] } }, { bind: { repos: ["solar", "web"], workspaces: [] } }]) {
      expect((await projectOn(ctx, over)).status, JSON.stringify(over)).toBe(409);
    }
    expect(await entryOf(ctx)).toBeUndefined();
    const on = await projectOn(ctx);
    expect(on.status).toBe(200);
    expect(on.body.auto_delivery.projects?.[alpha.id]).toMatchObject({ enabled: true, changed_by: { name: "Ada" }, binding: BOUND });
    const off = await call(ctx, "PUT", enabledPath(), { enabled: false });
    expect(off.body.auto_delivery.projects?.[alpha.id]).toMatchObject({ enabled: false });
    expect(off.body.auto_delivery.projects?.[alpha.id]).not.toHaveProperty("binding");
    expect(await lines(ctx)).toEqual([
      [expect.stringMatching(/^[0-9a-f]{8}$/), "binding", BOUND, null],
      [expect.stringMatching(/^[0-9a-f]{8}$/), "enabled", true, false],
      ["Ada", "binding", null, BOUND],
      ["Ada", "enabled", null, true],
    ]);
  });

  it("refuses an empty project, an unknown one, and any change without the login or with a token", async () => {
    const ctx = await start();
    expect((await call(ctx, "PUT", enabledPath(beta.id), { enabled: true, confirm: "Beta", name: "Ada", if_changed_at: null, bind: { repos: [], workspaces: [] } })).status).toBe(409);
    expect((await call(ctx, "PUT", enabledPath("nobody"), { enabled: false })).status).toBe(404);
    const routes: [string, string][] = [["PUT", enabledPath()], ["POST", `/api/projects/${alpha.id}/members/remove`], ["DELETE", `/api/projects/${alpha.id}`]];
    const status = (method: string, path: string, headers: Record<string, string>) =>
      fetch(`${ctx.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(path.endsWith("enabled") ? { enabled: false } : { ...(method === "POST" ? { repo: "web", confirm: "web" } : { confirm: "Alpha" }), name: "Ada", version: 1 }) }).then((r) => r.status);
    const machine = ctx.server.orchestrator.rotateToken("m1").token;
    for (const [method, path] of routes) {
      expect(await status(method, path, {}), path).toBe(401);
      for (const token of [RUNNER_TOKEN, UI_TOKEN, machine]) {
        expect(await status(method, path, { authorization: `Bearer ${token}` }), path).toBe(401);
        expect(await status(method, path, { authorization: `Bearer ${token}`, cookie: ctx.cookie ?? "" }), path).toBe(401);
      }
    }
    expect((await settings(ctx)).projects).toEqual([alpha, beta]);

    const open = await start({ auth: { mode: "off" } });
    expect((await projectOn(open)).status).toBe(409);
    expect((await remove(open)).status).toBe(409);
    expect((await drop(open)).status).toBe(409);
    expect((await call(open, "PUT", enabledPath(), { enabled: false })).status).toBe(200);
  });
});

describe("the guard of PUT /api/settings", () => {
  const without = (repo: string): Project => ({ ...alpha, repos: alpha.repos.filter((r) => r !== repo) });

  it.each<[string, Project[], RegExp]>([
    ["a removal", [without("solar"), beta], /^Removing solar from the project Alpha can make delivery less strict, because automatic delivery is on for solar\. Remove it in Settings, Projects, with a confirmation\.$/],
    ["a move to another project", [without("solar"), { ...beta, repos: ["solar"] }], /^Removing solar from the project Alpha/],
    ["a removal behind a new name", [{ ...without("solar"), name: "Omega" }, beta], /^Removing solar from the project Alpha/],
    ["a delete", [beta], /^Deleting the project Alpha can make/],
    ["the same project under a new id", [{ ...alpha, id: "alpha-0000" }, beta], /^Deleting the project Alpha can make/],
    ["an empty list", [], /^Deleting the project Alpha can make/],
  ])("refuses %s while the repo is on, and changes nothing", async (_what, projects, text) => {
    const ctx = await start();
    await repoOn(ctx, "solar");
    const before = await settings(ctx);
    const refused = await save(ctx, { projects, repo_limits: { web: 3 }, webhook_url: "https://example.com/hook", memory: { repos: { web: { enabled: true } }, workspaces: {} } });
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: expect.stringMatching(text), code: "project_guard" });
    expect(await settings(ctx)).toEqual(before);
    expect(ctx.server.orchestrator.store.getSettings()).toEqual(before);
  });

  it("guards a workspace that is on, and a member whatever its binding and the stop switch", async () => {
    const ctx = await start();
    await repoOn(ctx, "ws", "workspaces");
    expect((await save(ctx, { projects: [{ ...alpha, workspaces: [] }, beta] })).body.error).toMatch(/^Removing the workspace ws from the project Alpha/);
    await repoOn(ctx, "web");
    await call(ctx, "DELETE", "/api/auto-delivery/repos/web/machines/m1");
    await call(ctx, "POST", "/api/auto-delivery/stop", {});
    expect((await save(ctx, { projects: [without("web"), beta] })).status).toBe(409);
  });

  it("refuses a list without a version, or with an old one, before it looks at the members", async () => {
    const ctx = await start();
    await repoOn(ctx, "solar");
    expect((await save(ctx, { projects: [beta], version: undefined })).status).toBe(400);
    const old = await save(ctx, { projects: [beta], version: 0 });
    expect([old.status, old.body.code]).toEqual([409, undefined]);
    // Without a list the projects stay.
    expect((await call<Settings>(ctx, "PUT", "/api/settings", { repo_limits: {}, templates: [] })).body.projects).toEqual([alpha, beta]);
  });

  it("looks at the switch of the moment of the save, also when both come at the same time", async () => {
    const ctx = await start();
    // The version does not change when a repo is switched on, so only the guard sees it.
    const version = (await settings(ctx)).version;
    const [on, saved] = await Promise.all([repoOn(ctx, "solar"), new Promise((r) => setTimeout(r, 0)).then(() => save(ctx, { version, projects: [without("solar"), beta] }))]);
    expect(on.status).toBe(200);
    const holds = (await settings(ctx)).projects?.[0]?.repos.includes("solar");
    // Either the save came first, while solar was off, or it is refused.
    expect([saved.status, holds]).toEqual(saved.status === 200 ? [200, false] : [409, true]);
    const again = await start();
    const read = (await settings(again)).version;
    await repoOn(again, "solar");
    expect((await save(again, { version: read, projects: [without("solar"), beta] })).status).toBe(409);
    const two = await Promise.all([save(again, { version: read, projects: [alpha, { ...beta, repos: ["web"] }] }), save(again, { version: read, projects: [{ ...alpha, name: "Omega" }, beta] })]);
    expect(two.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it("leaves everything else plain: a new member, a name, the order, a member that is off", async () => {
    const ctx = await start();
    await repoOn(ctx, "solar");
    const next = [{ ...beta, repos: ["solar"] }, { ...without("web"), name: "Omega", colour: "rose" }];
    expect((await save(ctx, { projects: next })).body.projects).toEqual(next);
    expect(await lines(ctx)).toEqual([]);
  });
});

describe("the binding of a project after a plain save", () => {
  it("an added member is not bound; one that left and came back is not bound either", async () => {
    const ctx = await start();
    await save(ctx, { projects: [{ ...alpha, repos: ["solar"] }, beta] });
    await projectOn(ctx);
    await save(ctx, { projects: [alpha, beta] });
    expect((await entryOf(ctx))?.binding).toEqual({ repos: ["solar"], workspaces: ["ws"] });
    const since = (await entryOf(ctx))?.changed_at;
    await save(ctx, { projects: [{ ...alpha, repos: ["web"], workspaces: [] }, beta] });
    await save(ctx, { projects: [alpha, beta] });
    expect(await entryOf(ctx)).toMatchObject({ enabled: true, changed_at: since, binding: { repos: [], workspaces: [] } });
    expect((await settings(ctx)).auto_delivery?.projects?.[alpha.id]?.binding).toEqual({ repos: [], workspaces: [] });
    expect((await lines(ctx))[0]).toEqual(["orchestrator", "binding", { repos: ["solar"], workspaces: ["ws"] }, { repos: [], workspaces: [] }]);
    await projectOn(ctx);
    expect((await entryOf(ctx))?.binding).toEqual(BOUND);
  });

  it("a plain delete, with every member off, takes the entry of the project with it", async () => {
    const ctx = await start();
    await projectOn(ctx);
    expect((await save(ctx, { projects: [beta] })).status).toBe(200);
    expect(await entryOf(ctx)).toBeUndefined();
    expect((await settings(ctx)).auto_delivery?.projects).toBeUndefined();
    expect((await lines(ctx)).slice(0, 2)).toEqual([["orchestrator", "binding", BOUND, null], ["orchestrator", "enabled", true, null]]);
  });
});

describe("the person-only changes of a project", () => {
  it("removes a member with the name typed again, a name and the version read; one line, and an open form is stale", async () => {
    const ctx = await start();
    await repoOn(ctx, "solar");
    await projectOn(ctx);
    const before = await settings(ctx);
    for (const over of [{ confirm: "Alpha" }, { name: undefined }, { version: undefined }, { workspace: "ws" }, { repo: undefined }]) expect((await remove(ctx, over)).status, JSON.stringify(over)).toBe(400);
    expect((await remove(ctx, { repo: "other", confirm: "other" })).status).toBe(404);
    expect((await remove(ctx, {}, "nobody")).status).toBe(404);
    expect((await remove(ctx, { version: 0 })).status).toBe(409);
    expect(await settings(ctx)).toEqual(before);
    const removed = await remove(ctx);
    expect(removed.status).toBe(200);
    expect(removed.body.projects).toEqual([{ ...alpha, repos: ["web"] }, beta]);
    expect(removed.body.version).toBe((before.version ?? 0) + 1);
    expect(removed.body.auto_delivery?.projects?.[alpha.id]).toMatchObject({ enabled: true, binding: { repos: ["web"], workspaces: ["ws"] } });
    expect((await lines(ctx)).slice(0, 2)).toEqual([["Ada", "binding", BOUND, { repos: ["web"], workspaces: ["ws"] }], ["Ada", "members", { repo: "solar" }, null]]);
    expect((await save(ctx, { version: before.version, projects: [alpha, beta] })).status).toBe(409);
    expect((await remove(ctx, { repo: undefined, workspace: "ws", confirm: "ws" })).body.projects?.[0]?.workspaces).toEqual([]);
  });

  it("deletes a project with its entry, and its id never comes back", async () => {
    const ctx = await start();
    await repoOn(ctx, "solar");
    await projectOn(ctx);
    expect((await drop(ctx, { confirm: "alpha-k3f9" })).status).toBe(400);
    expect((await drop(ctx, { version: 0 })).status).toBe(409);
    expect((await call(ctx, "DELETE", `/api/projects/${alpha.id}`)).status).toBe(400);
    const deleted = await drop(ctx);
    expect(deleted.status).toBe(200);
    expect(deleted.body.projects).toEqual([beta]);
    expect(deleted.body.auto_delivery?.projects).toBeUndefined();
    expect((await lines(ctx)).slice(0, 3)).toEqual([
      ["Ada", "binding", BOUND, null],
      ["Ada", "enabled", true, null],
      ["Ada", "deleted", { name: "Alpha", repos: alpha.repos, workspaces: alpha.workspaces }, null],
    ]);
    expect((await drop(ctx)).status).toBe(404);
    expect((await save(ctx, { projects: [alpha, beta] })).body.error).toMatch(/was used by a deleted project/);
    expect((await call(ctx, "GET", `/api/projects/${alpha.id}`)).status).toBe(405);
  });
});
