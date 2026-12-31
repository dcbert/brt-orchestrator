import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MEMORY_LIMITS,
  RunnerFrame,
  Settings,
  applySettingsUpdate,
  type MemoryLogPage,
  type MemoryNode,
  type MemoryNodeAnswer,
  type MemoryNodeList,
  MemoryScopes,
} from "@brt/protocol";
import { sourceFile, sourceFiles } from "@brt/testkit/sources";
import { Auth } from "../access/auth.ts";
import { ftsQuery, newMemoryNodeId } from "./memory.ts";
import { personFromRequest, type PersonActor } from "../access/memory-actor.ts";
import { createServer, type RunningServer } from "../http/server.ts";
import { Store } from "../store/store.ts";
import { api, connectRunner, login, runnerEvent } from "../testing/test-support.ts";

const CACHE = join(tmpdir(), "brt-tests", "memory");
const UI_TOKEN = "ui-token-for-memory-tests";
const RUNNER_TOKEN = "runner-token-for-memory-tests";
const GITHUB_TOKEN = `ghp_${"A1b2C3d4E5".repeat(3)}abcdef`;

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

type Ctx = { url: string; cookie: string; server: RunningServer };

async function start(memory: Settings["memory"] | null = { repos: { alpha: { enabled: true }, beta: { enabled: true } }, workspaces: { ws: { enabled: true } } }, dbPath = ":memory:"): Promise<Ctx> {
  const server = await createServer({ auth: { mode: "on", uiToken: UI_TOKEN }, runnerToken: RUNNER_TOKEN, dbPath });
  servers.push(server);
  const cookie = await login(server.url, UI_TOKEN);
  if (memory !== null) {
    const saved = await api(server.url, "PUT", "/api/settings", { repo_limits: {}, templates: [], memory }, cookie);
    expect(saved.status).toBe(200);
  }
  return { url: server.url, cookie, server };
}

const create = (ctx: Ctx, body: Record<string, unknown>) => api<MemoryNodeAnswer & { error?: string }>(ctx.url, "POST", "/api/memory/nodes", { repo: "alpha", kind: "note", title: "a note", ...body }, ctx.cookie);
const list = (ctx: Ctx, query: string) => api<MemoryNodeList & { error?: string }>(ctx.url, "GET", `/api/memory/nodes?${query}`, undefined, ctx.cookie);

const request = (headers: Record<string, string> = {}): IncomingMessage => ({ headers }) as IncomingMessage;
const openAuth = (): Auth => new Auth(new Store(":memory:"), { mode: "off" });
const person = (): PersonActor => {
  const actor = personFromRequest(openAuth(), request());
  if (actor === null) throw new Error("no actor");
  return actor;
};

describe("full-text search in node:sqlite", () => {
  it("has FTS5 with contentless_delete on this Node", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE VIRTUAL TABLE t USING fts5(a, content='', contentless_delete=1)");
    db.prepare("INSERT INTO t (rowid, a) VALUES (1, 'retry queue spool')").run();
    expect(db.prepare("SELECT rowid, bm25(t) AS r FROM t WHERE t MATCH ?").all('"spool"')).toHaveLength(1);
    db.close();
  });
});

describe("ftsQuery", () => {
  it("keeps only words, each quoted, so the FTS5 syntax cannot be used", () => {
    expect(ftsQuery('title:secret OR "x" NEAR(a b) * -c')).toBe('"title" "secret" "OR" "x" "NEAR" "a" "b" "c"*');
    expect(ftsQuery('" * ^ ( ) :')).toBeUndefined();
    expect(ftsQuery("w ".repeat(100))?.split(" ")).toHaveLength(MEMORY_LIMITS.queryWords);
  });
});

describe("memory routes: login and origin", () => {
  it("refuse every route without the login cookie, with the runner token, and from another site", async () => {
    const ctx = await start();
    const node = (await create(ctx, {})).body.node;
    const routes: [string, string, unknown?][] = [
      ["GET", "/api/memory/nodes?repo=alpha"],
      ["POST", "/api/memory/nodes", { repo: "alpha", kind: "note", title: "x" }],
      ["GET", `/api/memory/nodes/${node.id}?repo=alpha`],
      ["PATCH", `/api/memory/nodes/${node.id}?repo=alpha`, { title: "y" }],
      ["POST", `/api/memory/nodes/${node.id}/retire?repo=alpha`, { reason: "r" }],
      ["POST", `/api/memory/nodes/${node.id}/restore?repo=alpha`],
      ["POST", `/api/memory/nodes/${node.id}/confirm?repo=alpha`, { touched_since: 0 }],
      ["DELETE", `/api/memory/nodes/${node.id}?repo=alpha`],
      ["GET", "/api/memory/log?repo=alpha"],
    ];
    for (const [method, path, body] of routes) {
      const init = (headers: Record<string, string>): RequestInit => ({
        method,
        headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect((await fetch(ctx.url + path, init({}))).status, `${method} ${path} without login`).toBe(401);
      expect((await fetch(ctx.url + path, init({ authorization: `Bearer ${RUNNER_TOKEN}` }))).status, `${method} ${path} with the runner token`).toBe(401);
      expect((await fetch(ctx.url + path, init({ cookie: ctx.cookie, origin: "https://evil.example" }))).status, `${method} ${path} from another site`).toBe(403);
    }
    const after = await api<MemoryNodeAnswer>(ctx.url, "GET", `/api/memory/nodes/${node.id}?repo=alpha`, undefined, ctx.cookie);
    expect(after.body.node).toEqual(node);
    expect(after.body.log.map((l) => l.action)).toEqual(["created"]);
  });

  it("has no route that changes or removes a log line", async () => {
    const ctx = await start();
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect((await api(ctx.url, method, "/api/memory/log?repo=alpha", undefined, ctx.cookie)).status).toBe(405);
    }
    const source = readFileSync(sourceFile("server", "store.ts"), "utf8");
    expect(source).not.toMatch(/UPDATE\s+memory_log|DELETE\s+FROM\s+memory_log/i);
  });

  it("refuses an update, a delete and a replace of a log line in the database itself", async () => {
    const dbPath = tempDb();
    const ctx = await start(undefined, dbPath);
    await create(ctx, { title: "a note", body: "b" });
    const db = new DatabaseSync(dbPath);
    const before = JSON.stringify(db.prepare("SELECT * FROM memory_log").all());
    const row = "(seq, node_id, repo, workspace, action, at, actor, detail) VALUES (1, 'x', 'alpha', NULL, 'deleted', 'x', 'person', '{}')";
    for (const sql of ["UPDATE memory_log SET action = 'deleted'", "DELETE FROM memory_log", `REPLACE INTO memory_log ${row}`, `INSERT OR REPLACE INTO memory_log ${row}`, `INSERT INTO memory_log ${row} ON CONFLICT (seq) DO UPDATE SET action = 'deleted'`]) {
      expect(() => db.exec(sql), sql).toThrow(/append-only/);
    }
    expect(JSON.stringify(db.prepare("SELECT * FROM memory_log").all())).toBe(before);
    db.close();
  });
});

describe("only a person writes memory", () => {
  it("refuses a store write without an actor made from a logged-in request", () => {
    const store = new Store(":memory:");
    const now = new Date().toISOString();
    const node: MemoryNode = { id: newMemoryNodeId(), repo: "alpha", kind: "note", status: "active", title: "t", body: "", anchors: [], source: {}, text_origin: "person", level: 0, created_at: now, updated_at: now };
    const forged = { kind: "person" } as PersonActor;
    expect(() => store.insertMemoryNode(forged, node, 10)).toThrow("only a logged-in person can change memory");
    expect(() => store.insertMemoryNode(undefined as unknown as PersonActor, node, 10)).toThrow("only a logged-in person");
    expect(personFromRequest({ isLoggedIn: () => true } as unknown as Auth, request())).toBeNull();
    expect(personFromRequest(Object.create(Auth.prototype) as Auth, request())).toBeNull();
    expect(personFromRequest(new Auth(new Store(":memory:"), { mode: "on", uiToken: UI_TOKEN }), request())).toBeNull();
    expect(personFromRequest(openAuth(), request({ authorization: `Bearer ${RUNNER_TOKEN}` }))).toBeNull();
    store.insertMemoryNode(person(), node, 10);
    expect(() => store.deleteMemoryNode(forged, { repo: "alpha" }, node.id)).toThrow("only a logged-in person");
    expect(() => store.logMemorySwitch(forged, { repo: "alpha" }, true)).toThrow("only a logged-in person");
    expect(store.listMemoryNodes({ repo: "alpha" }, { status: "all", kinds: [], limit: 10, offset: 0 }).total).toBe(1);
    store.close();
  });

  it("asks for the login again inside the transaction of every write, and an ended login changes nothing", () => {
    const path = tempDb();
    const store = new Store(path);
    const other = new DatabaseSync(path, { timeout: 0 });
    const auth = new Auth(store, { mode: "off" });
    const actor = personFromRequest(auth, request()) as PersonActor;
    const scope = { repo: "alpha" };
    const now = new Date().toISOString();
    const node = (title: string): MemoryNode => ({ id: newMemoryNodeId(), ...scope, kind: "note", status: "active", title, body: "", anchors: [], source: {}, text_origin: "person", level: 0, created_at: now, updated_at: now });
    const kept = node("kept");
    store.insertMemoryNode(actor, kept, 10);
    const all = (): string => JSON.stringify(["memory_nodes", "memory_log", "memory_touches", "memory_suggestions_done"].map((table) => other.prepare(`SELECT * FROM ${table}`).all()));
    const before = all();
    const locked: boolean[] = [];
    vi.spyOn(auth, "isLoggedIn").mockImplementation(() => {
      // Another connection cannot write now, so no command can end the login between this check and the change.
      try {
        other.exec("BEGIN IMMEDIATE");
        other.exec("ROLLBACK");
        locked.push(false);
      } catch {
        locked.push(true);
      }
      return false;
    });
    const writes: (() => unknown)[] = [
      () => store.insertMemoryNode(actor, node("new"), 10),
      () => store.insertMemoryNode(actor, { ...node("new"), supersedes: kept.id }, 10, "by_hand", { id: kept.id, reason: "r", updatedAt: now }),
      ...(["edited", "retired", "restored"] as const).map((action) => () => store.replaceMemoryNode(actor, { ...kept, title: "other" }, action, {})),
      () => store.deleteMemoryNode(actor, scope, kept.id),
      () => store.confirmMemoryNode(actor, scope, kept.id, now, true, {}),
      () => store.dismissMemorySuggestion(actor, "r1:0"),
      () => store.logMemoryRepeat(actor, scope, kept.id, "r1", 1),
      () => store.logMemoryMark(actor, scope, kept.id, "r1", "useful"),
    ];
    for (const [i, write] of writes.entries()) expect(write, String(i)).toThrow("login required");
    expect(locked).toEqual(writes.map(() => true));
    expect(all()).toBe(before);
    other.close();
    store.close();
  });

  it("with login off, a request with a token is still not a person", async () => {
    const server = await createServer({ auth: { mode: "off" }, runnerToken: RUNNER_TOKEN, dbPath: ":memory:" });
    servers.push(server);
    const settings = { repo_limits: {}, templates: [], memory: { repos: { alpha: { enabled: true } }, workspaces: {} } };
    expect((await api(server.url, "PUT", "/api/settings", settings, undefined)).status).toBe(200);
    const bearer = { authorization: `Bearer ${RUNNER_TOKEN}`, "content-type": "application/json" };
    const post = (headers: Record<string, string>) => fetch(`${server.url}/api/memory/nodes`, { method: "POST", headers, body: JSON.stringify({ repo: "alpha", kind: "note", title: "t" }) });
    expect((await post(bearer)).status).toBe(401);
    const off = await fetch(`${server.url}/api/settings`, { method: "PUT", headers: bearer, body: JSON.stringify({ ...settings, memory: { repos: {}, workspaces: {} } }) });
    expect(off.status).toBe(401);
    expect(server.orchestrator.settings.memory?.repos.alpha?.enabled).toBe(true);
    expect((await post({ "content-type": "application/json" })).status).toBe(201);
  });

  it("makes actors only in the HTTP routes: no other server file can reach a memory write", () => {
    const files = sourceFiles("server");
    const named = (...names: string[]): string[] => names.map((name) => sourceFile("server", name)).sort();
    const matching = (pattern: RegExp): string[] => files.filter((path) => pattern.test(readFileSync(path, "utf8")));
    const importing = (name: string): string[] => matching(new RegExp(`from "\\.\\.?/(?:[^"]*/)?${name}`));
    expect(matching(/personFromRequest\(/)).toEqual(named("memory-actor.ts", "request-login.ts", "routes-runs.ts", "test-support-delivery.ts"));
    expect(importing('test-support[^"]*"').filter((path) => !basename(path).startsWith("test-support"))).toEqual([]);
    expect(importing('memory(-actor)?\\.ts"')).toEqual(
      named("http-helpers.ts", "memory-suggestions.ts", "memory.ts", "request-login.ts", "routes-memory.ts", "routes-runs.ts", "routes.ts", "server.ts", "store.ts", "test-support-delivery.ts"),
    );
    expect(importing('memory-suggestions\\.ts"')).toEqual(named("memory.ts", "routes-memory.ts", "routes.ts"));
    // request-login.ts hands out person actors, so its importers are part of the same border, and fewer of them may
    // take the two functions that return one.
    const routes = ["routes-auto-delivery.ts", "routes-mcp-tokens.ts", "routes-memory.ts", "routes-projects.ts", "routes-runs.ts", "routes-schedules.ts", "routes.ts"];
    expect(importing('request-login\\.ts"')).toEqual(named(...routes, "server.ts"));
    expect(matching(/(?:\*\s*as\s+\w+|\{[^}]*\bperson(?:Who)?\b[^}]*\})\s*from "[^"]*\/request-login\.ts"/)).toEqual(named(...routes));
  });

  // The route functions check no login and no origin themselves: server.ts does that before it calls handleApi. Only
  // handleMcp checks a login itself, its own kind, after the Host and Origin check of server.ts.
  it("reaches the route functions only through the checks of server.ts", () => {
    const files = sourceFiles("server");
    const naming = (word: string): string[] => files.filter((path) => new RegExp(`\\b${word}\\b`).test(readFileSync(path, "utf8")));
    const handlers = [
      ["handleApi", "routes.ts", "server.ts"],
      ["handleAdvice", "routes-advice.ts", "routes.ts"],
      ["handleAutoDelivery", "routes-auto-delivery.ts", "routes.ts"],
      ["handleMcp", "routes-mcp.ts", "server.ts"],
      ["handleMcpTokens", "routes-mcp-tokens.ts", "routes.ts"],
      ["handleMemory", "routes-memory.ts", "routes.ts"],
      ["handleProjects", "routes-projects.ts", "routes.ts"],
      ["handleRuns", "routes-runs.ts", "routes.ts"],
      ["handleSchedules", "routes-schedules.ts", "routes.ts"],
    ] as const;
    for (const [handler, home, caller] of handlers) expect(naming(handler), handler).toEqual([sourceFile("server", home), sourceFile("server", caller)].sort());
    const exported = files.flatMap((path) => [...readFileSync(path, "utf8").matchAll(/^export (?:async )?(?:function|const) (handle\w+)/gm)].map((m) => m[1]));
    expect(exported.sort()).toEqual(handlers.map(([handler]) => handler).sort());
    const routeFiles = files.filter((path) => /^routes(-[\w-]+)?\.ts$/.test(basename(path)));
    const importers = files.filter((path) => /(?:from|import\()\s*"[^"]*\/routes(-[\w-]+)?\.ts"/.test(readFileSync(path, "utf8")));
    expect(routeFiles).toHaveLength(handlers.length);
    expect(importers).toEqual([sourceFile("server", "routes.ts"), sourceFile("server", "server.ts")].sort());

    const server = readFileSync(sourceFile("server", "server.ts"), "utf8");
    expect(server.match(/\bhandleApi\b/g)).toHaveLength(2);
    expect(server.match(/\bhandleMcp\b/g)).toHaveLength(2);
    expect(server).toMatch(/url\.pathname === MCP_PATH\) \{\s*const problem = requestProblem\(req, allowedHosts\);\s*if \(problem !== null\) return [^;]*403[^;]*;\s*return handleMcp\(/);
    const before = server.slice(server.indexOf("const answerApi = "), server.indexOf("await handleApi("));
    expect(before).toMatch(/requestProblem\([\s\S]*throw new HttpError\(403[\s\S]*requireLogin\(auth, req\)[\s\S]*await readBody\([\s\S]*requireLogin\(auth, req\)/);
    expect(before).not.toContain("\n  };");
    const first = before.slice(before.indexOf("=> {") + 4).split("\n").map((line) => line.trim()).find((line) => line !== "" && !line.startsWith("//"));
    expect(first).toBe("const problem = requestProblem(req, allowedHosts);");
  });

  it("no runner frame creates or changes a node or a log line", async () => {
    const ctx = await start();
    await create(ctx, { title: "kept as it is", body: "body" });
    const db = (): unknown => ctx.server.orchestrator.store.listMemoryNodes({ repo: "alpha" }, { status: "all", kinds: [], limit: 100, offset: 0 });
    const log = async (): Promise<MemoryLogPage> => (await api<MemoryLogPage>(ctx.url, "GET", "/api/memory/log?repo=alpha", undefined, ctx.cookie)).body;
    const before = [JSON.stringify(db()), JSON.stringify(await log())];

    const runner = await connectRunner(ctx.url, RUNNER_TOKEN, { repos: ["alpha"] });
    sockets.push(runner.ws);
    const now = new Date().toISOString();
    const nodeText = { repo: "alpha", kind: "constraint", title: "agent wrote this", body: "remember me" };
    const frames: Record<string, Record<string, unknown>> = {
      "terminal.session": { type: "terminal.session", run_id: "term-mem1", session_id: "mem1", cwd: "/w/alpha", started_at: now, ...nodeText },
      events: {
        type: "events",
        events: [
          runnerEvent("term-mem1", 0, { type: "message.assistant", text: JSON.stringify({ memory: nodeText }) } as never),
          runnerEvent("term-mem1", 1, { type: "log", level: "info", message: "POST /api/memory/nodes" } as never),
        ],
      },
      heartbeat: { type: "heartbeat", ts: now, active_runs: ["term-mem1"], memory: nodeText },
      "command.result": { type: "command.result", command_id: "c1", ok: true, memory: nodeText },
      "pr.status": { type: "pr.status", run_id: "term-mem1", state: "open", memory: nodeText },
      "ticket.lookup": { type: "ticket.lookup", lookup_id: "l1", title: "remember me", memory: nodeText },
      "preflight.run": { type: "preflight.run", request_id: "p1", ok: false, error: "remember me", memory: nodeText },
      "file.content": { type: "file.content", request_id: "f1", new: "remember me", memory: nodeText },
      "change.content": { type: "change.content", request_id: "c1", data: "cmVtZW1iZXIgbWU=", memory: nodeText },
      "protection.read": { type: "protection.read", request_id: "r1", state: "unknown", reason: "failed", detail: "remember me", memory: nodeText },
      "ticket.list": { type: "ticket.list", list_id: "t1", tickets: [{ number: 1 }], memory: nodeText },
      "memory.query": { type: "memory.query", query_id: "q1", run_id: "term-mem1", session_id: "mem1", op: "search", query: "remember me", memory: nodeText },
      hello: { type: "hello", ...nodeText },
    };
    const types = RunnerFrame.options.map((option) => option.shape.type.value);
    expect(Object.keys(frames).sort()).toEqual([...types].sort());
    for (const frame of Object.values(frames)) runner.send(frame);
    await runner.closed;
    expect(JSON.stringify(db())).toBe(before[0]);
    expect(JSON.stringify(await log())).toBe(before[1]);
  });
});

describe("memory nodes", () => {
  it("are created, edited, retired, restored and deleted, with one log line per action", async () => {
    const ctx = await start();
    const made = await create(ctx, { kind: "rejection", title: "No second queue", body: "We tried a second retry queue; it lost events.", anchors: [{ path: "packages/server/src/" }], concept: "retry-queue", source: { run_id: "r-1", decision: "discard", base_sha: "abc1234" } });
    expect(made.status).toBe(201);
    const { node } = made.body;
    expect(node).toMatchObject({ repo: "alpha", kind: "rejection", status: "active", text_origin: "person", level: 0, concept: "retry-queue", source: { run_id: "r-1", decision: "discard" } });
    expect(node.id).toMatch(/^mem_[a-z0-9]{20}$/);
    const path = `/api/memory/nodes/${node.id}?repo=alpha`;

    const edited = await api<MemoryNodeAnswer>(ctx.url, "PATCH", path, { title: "No second retry queue", concept: null }, ctx.cookie);
    expect(edited.status).toBe(200);
    expect(edited.body.node.title).toBe("No second retry queue");
    expect(edited.body.node.concept).toBeUndefined();
    expect(edited.body.log[0]).toMatchObject({ action: "edited", detail: { fields: ["title", "concept"] }, actor: "person" });

    const retired = await api<MemoryNodeAnswer>(ctx.url, "POST", `/api/memory/nodes/${node.id}/retire?repo=alpha`, { reason: "the queue was rewritten" }, ctx.cookie);
    expect(retired.body.node).toMatchObject({ status: "retired", retired_reason: "the queue was rewritten" });
    expect((await list(ctx, "repo=alpha")).body.nodes).toEqual([]);
    expect((await list(ctx, "repo=alpha&status=retired")).body.nodes.map((n) => n.id)).toEqual([node.id]);
    expect((await list(ctx, "repo=alpha&status=all")).body.total).toBe(1);
    expect((await api(ctx.url, "POST", `/api/memory/nodes/${node.id}/retire?repo=alpha`, { reason: "again" }, ctx.cookie)).status).toBe(409);

    const restored = await api<MemoryNodeAnswer>(ctx.url, "POST", `/api/memory/nodes/${node.id}/restore?repo=alpha`, undefined, ctx.cookie);
    expect(restored.body.node.status).toBe("active");
    expect(restored.body.node.retired_reason).toBeUndefined();

    expect((await api(ctx.url, "DELETE", path, undefined, ctx.cookie)).status).toBe(204);
    expect((await api(ctx.url, "GET", path, undefined, ctx.cookie)).status).toBe(404);
    expect((await api(ctx.url, "DELETE", path, undefined, ctx.cookie)).status).toBe(404);
    const log = (await api<MemoryLogPage>(ctx.url, "GET", `/api/memory/log?repo=alpha&node=${node.id}`, undefined, ctx.cookie)).body.entries;
    expect(log.map((l) => l.action)).toEqual(["deleted", "restored", "retired", "edited", "created"]);
    expect(log[0]).toMatchObject({ node_id: node.id, repo: "alpha", actor: "person", detail: {} });
    expect(JSON.stringify(log)).not.toMatch(/queue|events|rewritten/);
  });

  it("are found by a word of the body and by an anchor path, never in another scope", async () => {
    const ctx = await start();
    const a = (await create(ctx, { title: "Spool order", body: "The spool keeps the order of frames.", anchors: [{ path: "packages/runner/src/hub/spool.ts", symbol: "Spool.flush" }] })).body.node;
    const folder = (await create(ctx, { title: "Hub rules", body: "nothing else", anchors: [{ path: "packages/server/" }] })).body.node;
    const b = (await create(ctx, { repo: "beta", title: "Spool order in beta", body: "The spool of beta.", anchors: [{ path: "packages/runner/src/hub/spool.ts" }] })).body.node;
    const w = (await create(ctx, { repo: undefined, workspace: "ws", title: "Spool for the workspace", body: "spool" })).body.node;

    const ids = async (query: string): Promise<string[]> => (await list(ctx, query)).body.nodes.map((n) => n.id);
    expect(await ids("repo=alpha&q=frames")).toEqual([a.id]);
    expect(await ids("repo=alpha&q=spoo")).toEqual([a.id]);
    expect(await ids("repo=beta&q=spool")).toEqual([b.id]);
    expect(await ids("workspace=ws&q=spool")).toEqual([w.id]);
    expect(await ids("repo=alpha&path=packages/runner/src/hub/spool.ts")).toEqual([a.id]);
    expect(await ids("repo=alpha&path=packages/runner/")).toEqual([a.id]);
    expect(await ids("repo=alpha&path=packages/server/src/store/store.ts")).toEqual([folder.id]);
    expect(await ids("repo=alpha&path=packages/runner/src/spool.tsx")).toEqual([]);
    expect(await ids("repo=alpha&kind=constraint")).toEqual([]);
    expect(await ids("repo=alpha&kind=note,rejection")).toHaveLength(2);

    expect((await api(ctx.url, "GET", `/api/memory/nodes/${b.id}?repo=alpha`, undefined, ctx.cookie)).status).toBe(404);
    expect((await api(ctx.url, "PATCH", `/api/memory/nodes/${b.id}?repo=alpha`, { title: "x" }, ctx.cookie)).status).toBe(404);
    expect((await api(ctx.url, "DELETE", `/api/memory/nodes/${b.id}?repo=alpha`, undefined, ctx.cookie)).status).toBe(404);
    expect((await api(ctx.url, "GET", `/api/memory/nodes/${w.id}?repo=alpha`, undefined, ctx.cookie)).status).toBe(404);
    const alphaLog = (await api<MemoryLogPage>(ctx.url, "GET", `/api/memory/log?repo=alpha&node=${b.id}`, undefined, ctx.cookie)).body.entries;
    expect(alphaLog).toEqual([]);
    expect((await list(ctx, "repo=alpha&workspace=ws")).status).toBe(400);
    expect((await list(ctx, "q=spool")).status).toBe(400);
  });

  it("take FTS5 syntax in the search text as plain words: no error, no other scope", async () => {
    const ctx = await start();
    await create(ctx, { title: "secret plan", body: "alpha body near the end" });
    await create(ctx, { repo: "beta", title: "secret plan of beta", body: "beta body" });
    for (const q of ['"', "*", '"secret', "secret*", "NEAR(secret plan)", "secret AND plan", "secret OR beta", "NOT secret", "title:secret", "body:beta", "{title body}: secret", "^secret", "a".repeat(MEMORY_LIMITS.query), "secret ".repeat(70)]) {
      const res = await list(ctx, `repo=alpha&q=${encodeURIComponent(q)}`);
      expect(res.status, q).toBe(200);
      for (const node of res.body.nodes) expect(node.repo, q).toBe("alpha");
    }
    for (const q of ['"', "*", "!!!", "\u{1F600}", " "]) {
      expect((await list(ctx, `repo=alpha&q=${encodeURIComponent(q)}`)).body, q).toEqual({ enabled: true, no_search_terms: true, nodes: [], total: 0, next_offset: null });
    }
    expect((await list(ctx, `repo=alpha&q=${"a".repeat(MEMORY_LIMITS.query + 1)}`)).status).toBe(400);
  });

  it("page with a hard maximum", async () => {
    const ctx = await start();
    for (let i = 0; i < 3; i++) await create(ctx, { title: `note ${i}` });
    const first = await list(ctx, "repo=alpha&limit=2");
    expect(first.body).toMatchObject({ total: 3, next_offset: 2 });
    expect((await list(ctx, "repo=alpha&limit=2&offset=2")).body).toMatchObject({ next_offset: null });
    expect((await list(ctx, `repo=alpha&limit=${MEMORY_LIMITS.pageMax + 1}`)).status).toBe(400);
    expect((await list(ctx, "repo=alpha&limit=abc")).status).toBe(400);
    expect((await list(ctx, "repo=alpha&status=gone")).status).toBe(400);
  });
});

describe("memory input", () => {
  it("redacts a token in the title and body and says so", async () => {
    const ctx = await start();
    const res = await create(ctx, { title: `token ${GITHUB_TOKEN}`, body: `use ${GITHUB_TOKEN} and https://user:pw@example.com/x` });
    expect(res.status).toBe(201);
    expect(res.body.node.title).toBe("token [redacted]");
    expect(res.body.node.body).toBe("use [redacted] and https://[redacted]@example.com/x");
    expect(res.body.notice).toMatch(/credential/);
    const edited = await api<MemoryNodeAnswer>(ctx.url, "PATCH", `/api/memory/nodes/${res.body.node.id}?repo=alpha`, { body: `again ${GITHUB_TOKEN}` }, ctx.cookie);
    expect(edited.body.node.body).toBe("again [redacted]");
    expect(JSON.stringify(ctx.server.orchestrator.store.listMemoryNodes({ repo: "alpha" }, { status: "all", kinds: [], limit: 10, offset: 0 }))).not.toContain(GITHUB_TOKEN);
  });

  it("refuses bad anchors, a credential outside the text, fields over their limit and control characters", async () => {
    const ctx = await start();
    const refused: Record<string, unknown>[] = [
      { anchors: [{ path: "../etc/passwd" }] },
      { anchors: [{ path: "src/../../x" }] },
      { anchors: [{ path: "/etc/passwd" }] },
      { anchors: [{ path: "C:/x" }] },
      { anchors: [{ path: "src\\x" }] },
      { anchors: [{ path: "src/a\u0000b" }] },
      { anchors: [{ path: `src/${GITHUB_TOKEN}` }] },
      { anchors: Array.from({ length: MEMORY_LIMITS.anchors + 1 }, (_, i) => ({ path: `f${i}` })) },
      { source: { ticket: GITHUB_TOKEN } },
      { source: { change_request_url: "https://user:pw@example.com/pr/1" } },
      { title: "x".repeat(MEMORY_LIMITS.title + 1) },
      { title: "line\nbreak" },
      { title: "  " },
      { title: "rtl \u202e text" },
      { title: "\u200b\u200b\u200b" },
      { title: "\u200d \ufeff\u00ad" },
      { body: "\u200b\u2060" },
      { body: "x".repeat(MEMORY_LIMITS.body + 1) },
      { body: "bell \u0007" },
      { concept: "Not Valid" },
      { kind: "plan" },
      { repo: "../x" },
      { repo: "alpha", workspace: "ws" },
      { status: "retired" },
    ];
    for (const body of refused) {
      const res = await create(ctx, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error).not.toContain(GITHUB_TOKEN);
    }
    expect((await create(ctx, { body: "two\nlines\tand a tab" })).status).toBe(201);
    expect((await list(ctx, "repo=alpha&path=../x")).status).toBe(400);
  });

  it("checks every limit after redaction, because a redaction can make a text longer", async () => {
    const ctx = await start();
    const grows = (max: number): string => "a://b:c@ ".repeat(Math.floor(max / 9));
    for (const [field, max] of [["title", MEMORY_LIMITS.title], ["body", MEMORY_LIMITS.body]] as const) {
      const text = grows(max).trimEnd();
      expect(text.length).toBeLessThanOrEqual(max);
      const res = await create(ctx, { [field]: text });
      expect(res.status, field).toBe(400);
      expect(res.body.error).toMatch(/after credentials were replaced by \[redacted\]/);
    }
    const node = (await create(ctx, {})).body.node;
    const reason = grows(MEMORY_LIMITS.retiredReason).trimEnd();
    const retired = await api<{ error: string }>(ctx.url, "POST", `/api/memory/nodes/${node.id}/retire?repo=alpha`, { reason }, ctx.cookie);
    expect(retired.status).toBe(400);
    expect(retired.body.error).toMatch(/reason/);
    const patched = await api(ctx.url, "PATCH", `/api/memory/nodes/${node.id}?repo=alpha`, { body: grows(MEMORY_LIMITS.body).trimEnd() }, ctx.cookie);
    expect(patched.status).toBe(400);
    expect((await create(ctx, { anchors: [{ path: "a://b:c@x/y" }] })).status).toBe(400);
    expect((await create(ctx, { title: "a://b:c@ x" })).body.node.title).toBe("a://[redacted]@ x");
  });

  it("confirm a node, filter by review date and supersede with if_updated_at of the older node", async () => {
    const ctx = await start();
    const old = (await create(ctx, { review_after: "2020-01-01" })).body.node;
    const send = <T,>(path: string, body: unknown) => api<T>(ctx.url, "POST", path, body, ctx.cookie);
    expect((await list(ctx, "repo=alpha&needs_review=1&sort=touched")).body.nodes.map((n) => n.id)).toEqual([old.id]);
    expect((await list(ctx, "repo=alpha&needs_review=0")).status).toBe(400);
    expect((await create(ctx, { review_after: "2026-02-30" })).body.error).toMatch(/review date/);
    const confirm = `/api/memory/nodes/${old.id}/confirm?repo=alpha`;
    expect((await send(confirm, {})).status).toBe(400);
    expect((await send(confirm, { touched_since: 1 })).status).toBe(409);
    expect((await api(ctx.url, "GET", confirm, undefined, ctx.cookie)).status).toBe(405);
    const confirmed = await send<MemoryNodeAnswer>(`${confirm}&if_updated_at=${encodeURIComponent(old.updated_at)}`, { touched_since: 0 });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.node.review_after).toBeUndefined();
    const next = { repo: "alpha", kind: "note", title: "newer", supersedes: old.id };
    expect((await send(`/api/memory/nodes?if_updated_at=${encodeURIComponent(old.updated_at)}`, next)).status).toBe(409);
    const made = await send<MemoryNodeAnswer>(`/api/memory/nodes?if_updated_at=${encodeURIComponent(confirmed.body.node.updated_at)}`, next);
    expect(made.status).toBe(201);
    const after = await api<MemoryNodeAnswer>(ctx.url, "GET", `/api/memory/nodes/${old.id}?repo=alpha`, undefined, ctx.cookie);
    expect(after.body).toMatchObject({ node: { status: "retired", retired_reason: `superseded by ${made.body.node.id}` }, superseded_by: [made.body.node.id] });
  });

  it("accept supersedes and parent_id only for a node of the same scope, never itself, and without a loop", async () => {
    const ctx = await start();
    const a = (await create(ctx, { title: "a" })).body.node;
    const other = (await create(ctx, { repo: "beta", title: "b" })).body.node;
    const ws = (await create(ctx, { repo: undefined, workspace: "ws", title: "w" })).body.node;
    const missing = newMemoryNodeId();
    const texts = new Set<string>();
    for (const target of [other.id, ws.id, missing]) {
      for (const field of ["supersedes", "parent_id"]) {
        const res = await create(ctx, { [field]: target });
        expect(res.status, `${field} ${target}`).toBe(400);
        texts.add(`${field}:${res.body.error}`);
      }
    }
    expect(texts.size).toBe(2);
    const b = (await create(ctx, { title: "b", parent_id: a.id, supersedes: a.id })).body.node;
    expect(b).toMatchObject({ parent_id: a.id, supersedes: a.id });
    const patch = (id: string, body: unknown) => api<{ error: string }>(ctx.url, "PATCH", `/api/memory/nodes/${id}?repo=alpha`, body, ctx.cookie);
    expect((await patch(a.id, { parent_id: a.id })).body.error).toMatch(/itself/);
    expect((await patch(a.id, { parent_id: b.id })).body.error).toMatch(/loop/);
    expect((await patch(a.id, { supersedes: b.id })).body.error).toMatch(/loop/);
    expect((await patch(b.id, { parent_id: other.id })).status).toBe(400);
    expect((await patch(b.id, { parent_id: null })).status).toBe(200);
  });

  it("answer 409 when if_updated_at is not the node's last change", async () => {
    const ctx = await start();
    const node = (await create(ctx, {})).body.node;
    const stale = "2020-01-01T00:00:00.000Z";
    const at = (t: string) => `repo=alpha&if_updated_at=${encodeURIComponent(t)}`;
    expect((await api(ctx.url, "PATCH", `/api/memory/nodes/${node.id}?${at(stale)}`, { title: "x" }, ctx.cookie)).status).toBe(409);
    expect((await api(ctx.url, "POST", `/api/memory/nodes/${node.id}/retire?${at(stale)}`, { reason: "r" }, ctx.cookie)).status).toBe(409);
    expect((await api(ctx.url, "DELETE", `/api/memory/nodes/${node.id}?${at(stale)}`, undefined, ctx.cookie)).status).toBe(409);
    expect((await api(ctx.url, "PATCH", `/api/memory/nodes/${node.id}?repo=alpha&if_updated_at=yesterday`, { title: "x" }, ctx.cookie)).status).toBe(400);
    const first = await api<MemoryNodeAnswer>(ctx.url, "PATCH", `/api/memory/nodes/${node.id}?${at(node.updated_at)}`, { title: "first" }, ctx.cookie);
    expect(first.status).toBe(200);
    expect(first.body.node.updated_at > node.updated_at).toBe(true);
    expect((await api(ctx.url, "PATCH", `/api/memory/nodes/${node.id}?${at(node.updated_at)}`, { title: "second" }, ctx.cookie)).status).toBe(409);
    const retired = await api<MemoryNodeAnswer>(ctx.url, "POST", `/api/memory/nodes/${node.id}/retire?${at(first.body.node.updated_at)}`, { reason: "r" }, ctx.cookie);
    expect(retired.status).toBe(200);
    expect((await api(ctx.url, "POST", `/api/memory/nodes/${node.id}/restore?${at(first.body.node.updated_at)}`, undefined, ctx.cookie)).status).toBe(409);
    const restored = await api<MemoryNodeAnswer>(ctx.url, "POST", `/api/memory/nodes/${node.id}/restore?${at(retired.body.node.updated_at)}`, undefined, ctx.cookie);
    expect(restored.status).toBe(200);
    expect((await api(ctx.url, "DELETE", `/api/memory/nodes/${node.id}?${at(restored.body.node.updated_at)}`, undefined, ctx.cookie)).status).toBe(204);
  });

  it("refuses a node for a repo or workspace with memory off, and reads nothing there", async () => {
    const ctx = await start({ repos: { alpha: { enabled: true }, off: { enabled: false } }, workspaces: {} });
    expect((await create(ctx, { repo: "off" })).status).toBe(409);
    expect((await create(ctx, { repo: "unknown" })).status).toBe(409);
    expect((await create(ctx, { repo: undefined, workspace: "ws" })).status).toBe(409);
    expect((await list(ctx, "repo=off")).body).toEqual({ enabled: false, nodes: [], total: 0, next_offset: null });
  });

  it("names at most MEMORY_LIMITS.scopes repos, the first by name", () => {
    const store = new Store(":memory:");
    const actor = person();
    const names = Array.from({ length: MEMORY_LIMITS.scopes + 5 }, (_, i) => `r${String(i).padStart(5, "0")}`).reverse();
    for (const name of names) store.logMemorySwitch(actor, { repo: name }, true);
    store.logMemorySwitch(actor, { workspace: "ws" }, true);
    const scopes = store.memoryScopes();
    expect(scopes.repos).toHaveLength(MEMORY_LIMITS.scopes);
    expect(scopes.repos[0]).toBe("r00000");
    expect(scopes.repos.at(-1)).toBe(`r${String(MEMORY_LIMITS.scopes - 1).padStart(5, "0")}`);
    expect(scopes.workspaces).toEqual(["ws"]);
    expect(MemoryScopes.safeParse(scopes).success).toBe(true);
  });

  it("names every repo and workspace with a switch, a node or a log line", async () => {
    const ctx = await start({ repos: { alpha: { enabled: true }, off: { enabled: false } }, workspaces: { ws: { enabled: true } } });
    await create(ctx, { title: "kept" });
    await create(ctx, { repo: undefined, workspace: "ws", title: "kept too" });
    const answer = await api<MemoryScopes>(ctx.url, "GET", "/api/memory/scopes", undefined, ctx.cookie);
    expect(answer.body).toEqual({ repos: ["alpha", "off"], workspaces: ["ws"] });
    expect((await fetch(`${ctx.url}/api/memory/scopes`)).status).toBe(401);
    expect((await api(ctx.url, "POST", "/api/memory/scopes", {}, ctx.cookie)).status).toBe(405);
  });

  it("lists the nodes of a scope with memory off without their words, for a person who wants to delete one", async () => {
    const ctx = await start({ repos: { alpha: { enabled: true } }, workspaces: {} });
    const kept = (await create(ctx, { kind: "constraint", title: "secret-ish title", body: "the words", anchors: [{ path: "src/secret.py" }] })).body.node;
    const retired = (await create(ctx, { title: "other words" })).body.node;
    await api(ctx.url, "POST", `/api/memory/nodes/${retired.id}/retire`, { reason: "gone" }, ctx.cookie);
    await api(ctx.url, "PUT", "/api/settings", { repo_limits: {}, templates: [], memory: { repos: { alpha: { enabled: false } }, workspaces: {} } }, ctx.cookie);
    expect((await list(ctx, "repo=alpha")).body).toEqual({ enabled: false, nodes: [], total: 0, next_offset: null });
    const hidden = await list(ctx, "repo=alpha&hidden=1&status=all&q=secret&path=src/x.py&limit=1");
    expect(hidden.status).toBe(200);
    expect(hidden.body.total).toBe(2);
    expect(hidden.body.next_offset).toBe(1);
    expect(hidden.body.nodes).toEqual([]);
    const text = JSON.stringify(hidden.body);
    for (const word of ["secret", "words", "src/"]) expect(text).not.toContain(word);
    expect(Object.keys(hidden.body.hidden?.[0] ?? {}).sort()).toEqual(["created_at", "id", "kind", "status", "updated_at"]);
    expect((await list(ctx, "repo=alpha&hidden=1&kind=constraint")).body.hidden?.map((n) => n.id)).toEqual([kept.id]);
    expect((await list(ctx, "repo=beta&hidden=1")).body).toEqual({ enabled: false, nodes: [], hidden: [], total: 0, next_offset: null });
    expect((await list(ctx, "repo=alpha&hidden=yes")).status).toBe(400);
    const token = await fetch(`${ctx.url}/api/memory/nodes?repo=alpha&hidden=1`, { headers: { cookie: ctx.cookie, authorization: `Bearer ${RUNNER_TOKEN}` } });
    expect(token.status).toBe(401);
    expect((await api(ctx.url, "DELETE", `/api/memory/nodes/${kept.id}?repo=alpha&if_updated_at=${encodeURIComponent(kept.updated_at)}`, undefined, ctx.cookie)).status).toBe(204);
    expect((await list(ctx, "repo=alpha&hidden=1&status=all")).body.total).toBe(1);
  });

  it("stops at the active nodes limit of a repo", () => {
    const store = new Store(":memory:");
    const actor = person();
    const node = (title: string): MemoryNode => {
      const now = new Date().toISOString();
      return { id: newMemoryNodeId(), repo: "alpha", kind: "note", status: "active", title, body: "", anchors: [], source: {}, text_origin: "person", level: 0, created_at: now, updated_at: now };
    };
    for (let i = 0; i < MEMORY_LIMITS.activeNodes; i++) store.insertMemoryNode(actor, node(`n${i}`), MEMORY_LIMITS.activeNodes);
    expect(() => store.insertMemoryNode(actor, node("one more"), MEMORY_LIMITS.activeNodes)).toThrow(`already has ${MEMORY_LIMITS.activeNodes} active memory nodes`);
    store.insertMemoryNode(actor, { ...node("other repo"), repo: "beta" }, MEMORY_LIMITS.activeNodes);
    store.close();
  });
});

describe("memory switch in Settings", () => {
  it("is off when absent, logs switched_on and switched_off, and survives a save that does not know it", async () => {
    const ctx = await start(null);
    expect((await create(ctx, {})).status).toBe(409);
    const put = (memory: unknown) => api<Settings>(ctx.url, "PUT", "/api/settings", { repo_limits: {}, templates: [], ...(memory === undefined ? {} : { memory }) }, ctx.cookie);
    expect((await put({ repos: { alpha: { enabled: true } } })).body.memory).toEqual({ repos: { alpha: { enabled: true } }, workspaces: {} });
    expect((await put(undefined)).body.memory?.repos.alpha?.enabled).toBe(true);
    await put({ repos: { alpha: { enabled: false } }, workspaces: { ws: { enabled: true } } });
    const alpha = (await api<MemoryLogPage>(ctx.url, "GET", "/api/memory/log?repo=alpha", undefined, ctx.cookie)).body.entries;
    expect(alpha.map((l) => l.action)).toEqual(["switched_off", "switched_on"]);
    const ws = (await api<MemoryLogPage>(ctx.url, "GET", "/api/memory/log?workspace=ws", undefined, ctx.cookie)).body.entries;
    expect(ws.map((l) => l.action)).toEqual(["switched_on"]);
    expect((await put({ repos: { "a/b": { enabled: true } } })).status).toBe(400);
  });

  it("keeps the switches when an older server rewrites the settings document without them", () => {
    const path = tempDb();
    const store = new Store(path);
    store.putSettings({ ...store.getSettings(), memory: { repos: { alpha: { enabled: true } }, workspaces: { ws: { enabled: false } } } });
    store.close();
    const raw = new DatabaseSync(path);
    expect((raw.prepare("SELECT data FROM settings").get() as { data: string }).data).not.toContain("memory");
    raw.prepare("UPDATE settings SET data = ?").run(JSON.stringify({ repo_limits: { alpha: 1 }, templates: [], version: 9 }));
    raw.close();
    const again = new Store(path);
    expect(again.getSettings()).toMatchObject({ version: 9, memory: { repos: { alpha: { enabled: true } }, workspaces: { ws: { enabled: false } } } });
    again.close();
  });

  it("keeps an older stored Settings document without memory readable", () => {
    const stored = Settings.parse({ repo_limits: { solar: 2 }, templates: [] });
    expect(stored.memory).toBeUndefined();
    expect(applySettingsUpdate({ ...stored, memory: { repos: { solar: { enabled: true } }, workspaces: {} } }, { repo_limits: {}, templates: [] }).memory?.repos.solar?.enabled).toBe(true);
  });
});

describe("memory tables", () => {
  it("are added in place to a database made before them", () => {
    const path = tempDb();
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE runs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE events (cursor INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, origin TEXT NOT NULL, seq INTEGER NOT NULL, envelope TEXT NOT NULL, UNIQUE (run_id, origin, seq));
      CREATE TABLE machines (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, labels TEXT NOT NULL, enabled INTEGER NOT NULL, draining INTEGER NOT NULL, token_hash TEXT, slot_limit INTEGER);
      CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
    `);
    old.prepare("INSERT INTO settings (id, data) VALUES (1, ?)").run(JSON.stringify({ repo_limits: { solar: 2 }, templates: [], version: 3 }));
    old.close();
    const store = new Store(path);
    expect(store.getSettings()).toMatchObject({ repo_limits: { solar: 2 }, version: 3 });
    expect(store.getSettings().memory).toBeUndefined();
    const now = new Date().toISOString();
    store.insertMemoryNode(person(), { id: newMemoryNodeId(), repo: "solar", kind: "note", status: "active", title: "after upgrade", body: "", anchors: [], source: {}, text_origin: "person", level: 0, created_at: now, updated_at: now }, 10);
    expect(store.listMemoryNodes({ repo: "solar" }, { status: "active", kinds: [], fts: ftsQuery("upgrade") ?? "", limit: 10, offset: 0 }).total).toBe(1);
    store.close();
  });

  const word = "zebracornflux";
  const patch = (ctx: Ctx, id: string, body: unknown) => api(ctx.url, "PATCH", `/api/memory/nodes/${id}?repo=alpha`, body, ctx.cookie);
  const cases: [string, Record<string, unknown>, (ctx: Ctx, id: string) => Promise<unknown>][] = [
    ["a delete", { title: `Title ${word}`, body: `Body ${word}`, anchors: [{ path: `src/${word}.ts`, symbol: `${word}Fn` }], concept: `${word}-x` }, (ctx, id) => api(ctx.url, "DELETE", `/api/memory/nodes/${id}?repo=alpha`, undefined, ctx.cookie)],
    ["an edit of the title", { title: `Title ${word}` }, (ctx, id) => patch(ctx, id, { title: "Plain title" })],
    ["an edit of the body", { body: `Body ${word} words` }, (ctx, id) => patch(ctx, id, { body: "Plain body" })],
    ["an edit of the anchors", { anchors: [{ path: `src/${word}.ts`, symbol: `${word}Fn` }] }, (ctx, id) => patch(ctx, id, { anchors: [{ path: "src/plain.ts" }] })],
    ["an edit of the concept", { concept: `${word}-x` }, (ctx, id) => patch(ctx, id, { concept: null })],
    [
      "a restore that drops the retire reason",
      {},
      async (ctx, id) => {
        await api(ctx.url, "POST", `/api/memory/nodes/${id}/retire?repo=alpha`, { reason: `Reason ${word}` }, ctx.cookie);
        return api(ctx.url, "POST", `/api/memory/nodes/${id}/restore?repo=alpha`, undefined, ctx.cookie);
      },
    ],
  ];
  for (const [name, fields, operation] of cases) {
    it(`keep no old text after ${name}: no table, no search index, no log row, not in the files`, async () => {
      const dbPath = tempDb();
      const ctx = await start({ repos: { alpha: { enabled: true } }, workspaces: {} }, dbPath);
      const made = (await create(ctx, { title: "A node", ...fields })).body.node;
      await create(ctx, { title: "another node stays", body: "plain words" });
      await operation(ctx, made.id);
      expect((await list(ctx, `repo=alpha&status=all&q=${word}`)).body.total).toBe(0);
      expect((await list(ctx, "repo=alpha&q=another")).body.total).toBe(1);

      const db = new DatabaseSync(dbPath, { readOnly: true });
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
      expect(tables).toEqual(expect.arrayContaining(["memory_nodes", "memory_log", "memory_fts", "memory_fts_data"]));
      for (const table of tables) {
        for (const row of db.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[]) {
          for (const value of Object.values(row)) {
            const text = value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : String(value);
            expect(text.toLowerCase(), `table ${table}`).not.toContain(word);
          }
        }
      }
      db.close();
      for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        if (existsSync(file)) expect(readFileSync(file).toString("latin1").toLowerCase(), `${file} while the server runs`).not.toContain(word);
      }
      servers.splice(0);
      await ctx.server.close();
      for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        if (existsSync(file)) expect(readFileSync(file).toString("latin1").toLowerCase(), file).not.toContain(word);
      }
    });
  }
});
