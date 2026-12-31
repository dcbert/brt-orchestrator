import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { OTHER_PROJECT, projectIdOf, type FeedServerFrame, type Project, type Run, type Settings } from "@brt/protocol";
import { createServer, type RunningServer } from "../http/server.ts";
import { Store } from "../store/store.ts";
import { api, connectFeed } from "../testing/test-support.ts";

const servers: RunningServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), "brt-projects-"));
  dirs.push(dir);
  return join(dir, "orchestrator.sqlite");
};

async function start(dbPath = ":memory:"): Promise<RunningServer> {
  const server = await createServer({ auth: { mode: "off" }, runnerToken: "test-token", dbPath });
  servers.push(server);
  return server;
}

const alpha: Project = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar", "web"], workspaces: ["work"] };
const beta: Project = { id: "beta-x1y2", name: "Beta", colour: "violet", repos: ["solar"], workspaces: [] };
const get = async (url: string) => (await api<Settings>(url, "GET", "/api/settings")).body;
// Like the page: the version it read goes with every change of projects.
const put = async (url: string, body: Record<string, unknown>) =>
  api<Settings & { error?: string }>(url, "PUT", "/api/settings", { repo_limits: {}, templates: [], version: (await get(url)).version, ...body });

describe("projects in PUT /api/settings", () => {
  it("stores them in order, serves them, and keeps them for a PUT without projects", async () => {
    const { url } = await start();
    expect((await get(url)).projects).toBeUndefined();
    const saved = await put(url, { version: 0, projects: [beta, { ...alpha, name: "  Alpha  " }] });
    expect(saved.status).toBe(200);
    expect(saved.body.projects).toEqual([beta, alpha]);
    expect((await put(url, { webhook_url: "" })).body.projects).toEqual([beta, alpha]);
    expect((await get(url)).projects).toEqual([beta, alpha]);
    expect((await put(url, { projects: [alpha, beta] })).body.projects?.map((p) => p.id)).toEqual([alpha.id, beta.id]);
  });

  it("refuses a change of projects without the version (a script), and keeps the stored ones", async () => {
    const { url } = await start();
    await put(url, { projects: [alpha, beta] });
    const res = await api<{ error: string }>(url, "PUT", "/api/settings", { repo_limits: {}, templates: [], projects: [beta] });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/^projects: send the version of the settings you read/);
    expect((await get(url)).projects).toEqual([alpha, beta]);
    expect((await api(url, "PUT", "/api/settings", { repo_limits: {}, templates: [] })).status).toBe(200);
  });

  it("refuses a stale save with 409 and changes nothing", async () => {
    const { url } = await start();
    await put(url, { version: 0, projects: [alpha] });
    const stale = await put(url, { version: 0, projects: [beta] });
    expect(stale.status).toBe(409);
    expect((await get(url)).projects).toEqual([alpha]);
  });

  it("keeps the row of a deleted project and refuses its id for a new project", async () => {
    const path = tempDb();
    const first = await start(path);
    await put(first.url, { projects: [alpha, beta] });
    expect((await put(first.url, { projects: [beta] })).body.projects).toEqual([beta]);
    const again = await put(first.url, { projects: [beta, { ...alpha, name: "Alpha again" }] });
    expect(again.status).toBe(400);
    expect(again.body.error).toBe("projects: the id alpha-k3f9 was used by a deleted project; a new project needs a new id.");
    expect((await put(first.url, { projects: [] })).body.projects).toEqual([]);
    expect((await get(first.url)).projects).toEqual([]);
    await first.close();
    servers.splice(0);
    const raw = new DatabaseSync(path);
    const rows = raw.prepare("SELECT id, deleted_at FROM projects ORDER BY id").all() as { id: string; deleted_at: string | null }[];
    expect(rows.map((r) => [r.id, r.deleted_at !== null])).toEqual([
      ["alpha-k3f9", true],
      ["beta-x1y2", true],
    ]);
    expect(() => raw.prepare("DELETE FROM projects").run()).toThrow(/kept/);
    expect(() => raw.prepare("UPDATE projects SET deleted_at = NULL").run()).toThrow(/stays deleted/);
    expect(() => raw.prepare("UPDATE projects SET id = 'freed-0000' WHERE id = 'alpha-k3f9'").run()).toThrow(/stays deleted|never changes/);
    expect(() => raw.prepare("INSERT OR REPLACE INTO projects (id, position, name, colour, repos, workspaces, created_at) VALUES ('alpha-k3f9', 0, 'A', 'blue', '[]', '[]', 'x')").run()).toThrow(/used by a deleted project/);
    expect(() =>
      raw
        .prepare("INSERT INTO projects (id, position, name, colour, repos, workspaces, created_at) VALUES ('alpha-k3f9', 0, 'A', 'blue', '[]', '[]', 'x') ON CONFLICT (id) DO UPDATE SET name = excluded.name")
        .run(),
    ).toThrow(/used by a deleted project/);
    raw.prepare("INSERT INTO projects (id, position, name, colour, repos, workspaces, created_at) VALUES ('live-0000', 0, 'L', 'blue', '[]', '[]', 'x')").run();
    expect(() => raw.prepare("UPDATE projects SET id = 'moved-0000' WHERE id = 'live-0000'").run()).toThrow(/never changes/);
    raw.close();
    const store = new Store(path);
    expect(() => store.putSettings({ ...store.getSettings(), projects: [{ ...alpha }] })).toThrow(/the id alpha-k3f9 was used by a deleted project/);
    expect(store.getSettings().projects?.map((p) => p.id)).toEqual(["live-0000"]);
    store.close();
  });

  it("refuses a hostile or over-long value with 400 and a text that names the field", async () => {
    const { url } = await start();
    const cases: [Partial<Project>, RegExp][] = [
      [{ name: "Al\u202Epha" }, /projects: the project .*: its name has a control, bidi or zero-width character/],
      [{ name: "x".repeat(61) }, /its name is longer than 60/],
      [{ name: "Other" }, /is reserved/],
      [{ colour: "red; background:url(x)" }, /its colour must be one of/],
      [{ id: "../etc" }, /the id of the project .* must be/],
      [{ repos: ["a\u0000b"] }, /in its repos has a control/],
    ];
    for (const [over, text] of cases) {
      const res = await put(url, { projects: [{ ...alpha, ...over }] });
      expect(res.status, JSON.stringify(over)).toBe(400);
      expect(res.body.error).toMatch(text);
    }
    const twice = await put(url, { projects: [alpha, { ...beta, name: "ALPHA" }] });
    expect(twice.body.error).toMatch(/another project has the same name/);
    expect((await get(url)).projects).toBeUndefined();
  });

  it("sends the projects in the settings frame of the feed", async () => {
    const { url } = await start();
    const feed = await connectFeed(url);
    await put(url, { projects: [alpha] });
    const frame = (await feed.frames.take((f: FeedServerFrame) => f.type === "settings" && f.settings.projects !== undefined)) as Extract<FeedServerFrame, { type: "settings" }>;
    expect(frame.settings.projects).toEqual([alpha]);
    feed.ws.close();
  });
});

describe("the projects table", () => {
  it("keeps the projects across a restart and when an older server rewrites the settings document", () => {
    const path = tempDb();
    const store = new Store(path);
    store.putSettings({ ...store.getSettings(), projects: [alpha, beta] });
    store.close();
    const raw = new DatabaseSync(path);
    expect((raw.prepare("SELECT data FROM settings").get() as { data: string }).data).not.toContain("projects");
    raw.prepare("UPDATE settings SET data = ?").run(JSON.stringify({ repo_limits: {}, templates: [], version: 7, projects: [{ id: "x", name: "From the document", colour: "blue" }] }));
    raw.close();
    const again = new Store(path);
    expect(again.getSettings()).toMatchObject({ version: 7, projects: [alpha, beta] });
    expect(again.usedProjectIds()).toEqual(new Set([alpha.id, beta.id]));
    again.close();
  });

  it("loads a stored value that a later limit would refuse, and a database made before the table", () => {
    const path = tempDb();
    const old = new DatabaseSync(path);
    old.exec("CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)");
    old.prepare("INSERT INTO settings (id, data) VALUES (1, ?)").run(JSON.stringify({ repo_limits: { solar: 2 }, templates: [], version: 4 }));
    old.close();
    const store = new Store(path);
    expect(store.getSettings()).toMatchObject({ version: 4, repo_limits: { solar: 2 } });
    expect(store.getSettings().projects).toBeUndefined();
    const odd: Project = { id: "odd", name: "n".repeat(90), colour: "magenta", repos: ["r".repeat(300)], workspaces: [] };
    store.putSettings({ ...store.getSettings(), projects: [odd] });
    expect(store.getSettings().projects).toEqual([odd]);
    store.close();
  });

  it("adds the slot limit and the default preset to a table of an older server, and keeps them when an older server rewrites the row", () => {
    const path = tempDb();
    const old = new DatabaseSync(path);
    old.exec("CREATE TABLE projects (id TEXT PRIMARY KEY, position INTEGER NOT NULL, name TEXT NOT NULL, colour TEXT NOT NULL, repos TEXT NOT NULL, workspaces TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT)");
    old.prepare("INSERT INTO projects (id, position, name, colour, repos, workspaces, created_at) VALUES ('alpha-k3f9', 0, 'Alpha', 'blue', '[\"solar\"]', '[]', '2026-12-01T00:00:00.000Z')").run();
    old.close();
    const store = new Store(path);
    expect(store.getSettings().projects).toEqual([{ id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [] }]);
    store.putSettings({ ...store.getSettings(), projects: [{ id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [], slot_limit: 3, default_preset: "quick" }] });
    store.close();
    // The statement of an older server: it names no slot_limit and no default_preset.
    const older = new DatabaseSync(path);
    older
      .prepare(
        `INSERT INTO projects (id, position, name, colour, repos, workspaces, created_at) VALUES ('alpha-k3f9', 0, 'Renamed', 'blue', '["solar"]', '[]', 'x')
         ON CONFLICT (id) DO UPDATE SET position = excluded.position, name = excluded.name, colour = excluded.colour, repos = excluded.repos, workspaces = excluded.workspaces`,
      )
      .run();
    older.close();
    const again = new Store(path);
    expect(again.getSettings().projects).toEqual([{ id: "alpha-k3f9", name: "Renamed", colour: "blue", repos: ["solar"], workspaces: [], slot_limit: 3, default_preset: "quick" }]);
    again.close();
  });
});

describe("Run.project at creation", () => {
  const gamma: Project = { id: "gamma-q8w2", name: "Gamma", colour: "green", repos: ["recipe"], workspaces: ["lab"] };
  const create = async (url: string, body: Record<string, unknown>) => api<Run & { error?: string }>(url, "POST", "/api/runs", { kind: "prompt", prompt: "p", ...body });

  it("stores the named project, the one project that holds the repo, and nothing for several or none", async () => {
    const { url } = await start();
    expect((await put(url, { projects: [alpha, beta, gamma] })).status).toBe(200);
    expect((await create(url, { repo: "web" })).body.project).toBe(alpha.id);
    expect((await create(url, { repo: "solar" })).body).not.toHaveProperty("project");
    expect((await create(url, { repo: "solar", project: beta.id })).body.project).toBe(beta.id);
    expect((await create(url, { repo: "photobook" })).body).not.toHaveProperty("project");
    const ticket = { kind: "ticket", ticket_number: 3 };
    expect((await create(url, { ...ticket, workspace: "lab", repo: "solar", project: gamma.id })).body.project).toBe(gamma.id);
    expect((await create(url, { ...ticket, workspace: "lab", repo: "photobook" })).body.project).toBe(gamma.id);
    expect((await create(url, { ...ticket, workspace: "other-ws", repo: "x", picked_repos: ["recipe"], project: gamma.id })).body.project).toBe(gamma.id);
    // A picked repo makes no project for a run nobody chose one for: projectOf derives Other.
    expect((await create(url, { ...ticket, workspace: "other-ws", repo: "HelpDesk", picked_repos: ["web"] })).body).not.toHaveProperty("project");
  });

  it("refuses with 400 a project that does not hold the target, a deleted or unknown id, a reserved id and a string that is no id", async () => {
    const { url } = await start();
    await put(url, { projects: [alpha, beta, gamma] });
    await put(url, { projects: [alpha, beta] });
    const refused = async (body: Record<string, unknown>) => {
      const res = await create(url, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      return res.body.error;
    };
    expect(await refused({ repo: "recipe", project: alpha.id })).toBe("project: the project “Alpha” does not hold the repo recipe.");
    expect(await refused({ repo: "photobook", project: alpha.id })).toBe("project: the project “Alpha” does not hold the repo photobook.");
    expect(await refused({ repo: "recipe", project: gamma.id })).toBe("project: the project gamma-q8w2 was deleted.");
    expect(await refused({ repo: "solar", project: "nope-0000" })).toBe("project: no project has the id nope-0000.");
    expect(await refused({ repo: "solar", project: "other" })).toMatch(/^project: other is not a project/);
    for (const bad of ["Alpha", "alpha k3f9", "‮alpha", "x".repeat(41), 5]) await refused({ repo: "solar", project: bad });
    const listed = (await api<Run[]>(url, "GET", "/api/runs")).body;
    expect(listed).toEqual([]);
  });

  it("never changes the stored project: a priority change, a reorder and a removal keep it, and runs without one follow the members", async () => {
    const path = tempDb();
    const first = await start(path);
    await put(first.url, { projects: [alpha, beta] });
    const chosen = (await create(first.url, { repo: "solar", project: beta.id })).body;
    const derived = (await create(first.url, { repo: "solar" })).body;
    expect((await api<Run>(first.url, "PATCH", `/api/runs/${chosen.id}`, { priority: 5 })).body.project).toBe(beta.id);
    await put(first.url, { projects: [beta, { ...alpha, repos: ["web"] }] });
    await put(first.url, { projects: [{ ...beta, repos: [] }, { ...alpha, repos: ["web"] }] });
    const projects = (await get(first.url)).projects;
    const runs = (await api<Run[]>(first.url, "GET", "/api/runs")).body;
    expect(runs.find((r) => r.id === chosen.id)?.project).toBe(beta.id);
    expect(runs.find((r) => r.id === derived.id)).not.toHaveProperty("project");
    expect(projectIdOf(runs.find((r) => r.id === chosen.id) as Run, projects)).toBe(beta.id);
    expect(projectIdOf(runs.find((r) => r.id === derived.id) as Run, projects)).toBe(OTHER_PROJECT);
    await first.close();
    servers.splice(servers.indexOf(first), 1);
    const again = await start(path);
    expect((await api<Run>(again.url, "GET", `/api/runs/${chosen.id}`)).body.project).toBe(beta.id);
  });

  it("stores the project of a terminal session only when exactly one project holds its repo", async () => {
    const { orchestrator } = await start();
    orchestrator.putSettings({ ...orchestrator.settings, projects: [alpha, beta] });
    const frame = (id: string, repo?: string) => ({ type: "terminal.session", run_id: `term-${id}`, session_id: id, cwd: "/home/me/x", started_at: new Date().toISOString(), ...(repo !== undefined ? { repo } : {}) }) as never;
    orchestrator.runnerTerminalSession("m1", frame("web", "web"));
    orchestrator.runnerTerminalSession("m1", frame("solar", "solar"));
    orchestrator.runnerTerminalSession("m1", frame("none"));
    expect(orchestrator.store.getRun("term-web")?.project).toBe(alpha.id);
    expect(orchestrator.store.getRun("term-solar")).not.toHaveProperty("project");
    expect(orchestrator.store.getRun("term-none")).not.toHaveProperty("project");
  });
});
