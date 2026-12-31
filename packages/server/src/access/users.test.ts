import { once } from "node:events";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { databaseWarnings } from "../store/db-files.ts";
import { hashToken } from "./machines.ts";
import { command, openDb, processEnv, processFolder, startProcess, tokenOf, uiToken, undo, undoAll, type ServerProcess } from "../testing/process-test-support.ts";
import { FEED_LOGIN_ENDED } from "../http/server.ts";
import { Store } from "../store/store.ts";
import { api, connectFeed } from "../testing/test-support.ts";
import { UserRefusedError, addUser as addUserTo, printable } from "./users.ts";
import { userTokenOf, addUser, postLogin, loginAs, statusWith, sessionOf, feedOf, hashOf, HTTPS, PROXY } from "../testing/test-support-users.ts";

// The user commands, the start of the server and the files of the database.

vi.setConfig({ testTimeout: 60_000 });

afterEach(async () => {
  await undoAll();
  vi.restoreAllMocks();
});

describe("the user commands on a running server", () => {
  it("add users who log in with their own token, and say who is logged in", async () => {
    const server = await startProcess();
    const ana = await loginAs(server, addUser(server.env, "ana", "Ana Rossi"));
    const shared = await loginAs(server, tokenOf(server.output()));
    expect(await sessionOf(server, ana)).toEqual({ required: true, authenticated: true, user: { id: "ana", name: "Ana Rossi" } });
    expect(await sessionOf(server, shared)).toEqual({ required: true, authenticated: true });
    expect(await sessionOf(server, "brt_session=nothing")).toEqual({ required: true, authenticated: false });
    expect(await statusWith(server, ana)).toBe(200);
  });

  it("list the users on one line each, with the state of the shared login and no token or hash", async () => {
    const server = await startProcess();
    const token = addUser(server.env, "ana", "Ana");
    addUser(server.env, "ben", "Ben");
    command(server.env, "user", "disable", "ben");
    const list = command(server.env, "user", "list");
    expect(list.code).toBe(0);
    const lines = list.text.trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("the shared login is on");
    expect(lines[1]).toMatch(/^ana\tAna\tenabled\ttoken of \S+Z\tadded \S+Z$/);
    expect(lines[2]).toMatch(/^ben\tBen\tdisabled \S+Z\t/);
    expect(list.text).not.toContain(token);
    expect(list.text).not.toMatch(/[0-9a-f]{32}/);
  });

  it("disable ends the requests and the feed of that user, and nobody else's", async () => {
    const server = await startProcess();
    const tokens = [addUser(server.env, "ana"), addUser(server.env, "ben"), tokenOf(server.output())];
    const [ana = "", ben = "", shared = ""] = await Promise.all(tokens.map((token) => loginAs(server, token)));
    const feeds = await Promise.all([ana, ben, shared].map((cookie) => feedOf(server, cookie)));
    const printed = command(server.env, "user", "disable", "ana");
    expect(printed.code).toBe(0);
    expect(printed.text).toContain("this person can still get in with the shared token");
    expect(printed.text).toContain("shared-login off");
    expect(await Promise.all([ana, ben, shared].map((cookie) => statusWith(server, cookie)))).toEqual([401, 200, 200]);
    expect(await feeds[0]?.closed).toBe(FEED_LOGIN_ENDED);
    expect([feeds[1]?.ws.readyState, feeds[2]?.ws.readyState]).toEqual([1, 1]);
    expect((await postLogin(server, tokens[0] ?? "")).status).toBe(401);
    // For good: neither a new token nor the same id.
    for (const args of [["token", "ana"], ["add", "ana", "Another"]]) expect(command(server.env, "user", ...args).code).toBe(1);
  });

  it("token ends the logins of that user, and the old token", async () => {
    const server = await startProcess();
    const old = addUser(server.env, "ana");
    const [ana, ben] = [await loginAs(server, old), await loginAs(server, addUser(server.env, "ben"))];
    const printed = command(server.env, "user", "token", "ana");
    expect(printed.text).toContain("this person can still get in with the shared token");
    const next = userTokenOf(printed);
    expect(next).not.toBe(old);
    expect([await statusWith(server, ana), await statusWith(server, ben)]).toEqual([401, 200]);
    expect((await postLogin(server, old)).status).toBe(401);
    expect(await statusWith(server, await loginAs(server, next))).toBe(200);
    command(server.env, "shared-login", "off");
    expect(command(server.env, "user", "token", "ana").text).not.toContain("shared token");
  });

  it("shared-login off refuses the shared token and its logins; on brings none of them back", async () => {
    const server = await startProcess();
    const token = tokenOf(server.output());
    const [shared, ana] = [await loginAs(server, token), await loginAs(server, addUser(server.env, "ana"))];
    const feed = await feedOf(server, shared);
    expect(command(server.env, "shared-login", "off").text).toContain("the shared login is off");
    expect([await statusWith(server, shared), await statusWith(server, ana)]).toEqual([401, 200]);
    expect((await postLogin(server, token)).status).toBe(401);
    expect(await feed.closed).toBe(FEED_LOGIN_ENDED);
    expect(command(server.env, "user", "list").text).toContain("the shared login is off");
    expect(command(server.env, "ui-token").text).toContain("the shared login is off, so this token is refused");
    expect(command(server.env, "shared-login", "on").text).toContain("the shared login is on");
    expect([await statusWith(server, shared), await statusWith(server, ana)]).toEqual([401, 200]);
    expect(await statusWith(server, await loginAs(server, await uiToken(server)))).toBe(200);
  });

  it("shared-login off also refuses the token of BRT_UI_TOKEN, and warns when no user is left", async () => {
    const server = await startProcess({ BRT_UI_TOKEN: "a-shared-token-for-tests" });
    await vi.waitFor(() => expect(server.output()).toContain("the shared login is on"));
    const shared = await loginAs(server, "a-shared-token-for-tests");
    expect(command(server.env, "shared-login", "off").text).toContain("there is no user who can log in");
    expect(await statusWith(server, shared)).toBe(401);
    expect((await postLogin(server, "a-shared-token-for-tests")).status).toBe(401);
    const again = await startProcess({ BRT_DB: server.db, BRT_UI_TOKEN: "a-shared-token-for-tests" });
    await vi.waitFor(() => expect(again.output()).toContain("the shared login is off"));
    command(server.env, "shared-login", "on");
    expect(await statusWith(server, await loginAs(server, "a-shared-token-for-tests"))).toBe(200);
  });

  it("refuse odd ids and names, and a wrong use", () => {
    const env = processEnv(processFolder());
    addUser(env, "ana", "Ana Strauß");
    const store = new Store(env.BRT_DB ?? "");
    undo.push(() => store.close());
    for (const [id, name] of [
      ["", "X"], ["Ana", "X"], ["a b", "X"], ["a_b", "X"], ["-a", "X"], ["é", "X"], ["a\n", "X"], ["a".repeat(41), "X"],
      ["shared", "X"], ["unknown", "X"], ["orchestrator", "X"], ["no-login", "X"], ["auto", "X"], ["server", "X"],
      ["ana", "Somebody"],
      ["b", ""], ["b", "  "], ["b", "a\u001b[2J"], ["b", "a\nb"], ["b", "a\u202eb"], ["b", "a\u200bb"], ["b", "x".repeat(500)], ["b", "\u3164"],
      ["b", "Ana Strauß"], ["b", "ANA STRAUSS"], ["b", " ana strauß "], ["b", "Ａna Strauß"], ["b", "Ana\u3164 Strauß"],
    ] as const) {
      expect(() => addUserTo(store, id, name), JSON.stringify([id, name])).toThrow(UserRefusedError);
    }
    const refused = command(env, "user", "add", "b", "ana strauss");
    expect(refused).toEqual({ code: 1, text: "refused: another user has this name\n" });
    for (const args of [[], ["add", "b"], ["add", "b", "Two", "words"], ["list", "x"], ["token"], ["disable"], ["remove", "ana"]]) expect(command(env, "user", ...args).code, args.join(" ")).toBe(2);
    for (const args of [[], ["maybe"], ["on", "x"]]) expect(command(env, "shared-login", ...args).code).toBe(2);
    for (const action of ["token", "disable"]) expect(command(env, "user", action, "nobody").code).toBe(1);
    expect(command(env, "user", "list").text.trim().split("\n")).toHaveLength(2);
  });

  it("print a stored value on one line with its control and invisible characters escaped", () => {
    const env = processEnv(processFolder());
    addUser(env, "ana");
    openDb({ db: env.BRT_DB ?? "" }).prepare("UPDATE users SET name = ?").run("A\u001b[2K\r\nben\tBen\u202e\u3164\\u{1b}");
    const escaped = "A\\u{1b}[2K\\u{d}\\u{a}ben\\u{9}Ben\\u{202e}\\u{3164}\\\\u{1b}";
    expect(command(env, "user", "list").text.trim().split("\n")[1]).toContain(`ana\t${escaped}\tenabled`);
    expect(command(env, "user", "token", "ana").text).toContain(escaped);
    expect(command(env, "user", "disable", "ana").text).toContain(escaped);
    expect(printable("a b é 日本 🙂 -_")).toBe("a b é 日本 🙂 -_");
    expect(printable("\u0085\u00a0\u2028\u2066\ufeff\ud800")).toBe("\\u{85}\\u{a0}\\u{2028}\\u{2066}\\u{feff}\\u{d800}");
  });
});

describe("the start of the server", () => {
  it("is refused with BRT_AUTH=off while a user is not disabled, and says the way out", async () => {
    const dir = processFolder();
    const env = processEnv(dir, { BRT_AUTH: "off" });
    addUser(env, "ana");
    const refused = command(env);
    expect(refused.code).toBe(1);
    expect(refused.text).toContain("Remove BRT_AUTH=off, or disable each user with: node packages/server/src/main.ts user disable <id>");
    expect(refused.text).toContain("(ana)");
    expect(refused.text).not.toContain("    at ");
    command(env, "user", "disable", "ana");
    const server = await startProcess({ BRT_AUTH: "off" }, dir);
    expect((await api(server.url, "GET", "/api/runs")).status).toBe(200);
  });

  it("warns once per address when a login comes over plain HTTP from another machine", async () => {
    const server = await startProcess(PROXY);
    const count = (): number => server.output().split("a login came over plain HTTP").length - 1;
    const token = tokenOf(server.output());
    await postLogin(server, token);
    await postLogin(server, token, { ...HTTPS, "x-forwarded-for": "192.0.2.7" });
    expect(count()).toBe(0);
    for (let i = 0; i < 2; i += 1) await postLogin(server, token, { "x-forwarded-for": "192.0.2.7" });
    await vi.waitFor(() => expect(count()).toBe(1));
    await postLogin(server, token, { "x-forwarded-for": "198.51.100.4" });
    await vi.waitFor(() => expect(count()).toBe(2));
    expect(server.output()).not.toContain("192.0.2.7");
    expect(server.output()).not.toContain("Docker");
  });

  it("warns only for a login that worked, and says once when it stops warning", async () => {
    const server = await startProcess(PROXY);
    const count = (text: string): number => server.output().split(text).length - 1;
    const token = tokenOf(server.output());
    for (let i = 1; i <= 25; i += 1) await postLogin(server, "wrong-token", { "x-forwarded-for": `192.0.2.${i}` });
    expect(count("a login came over plain HTTP")).toBe(0);
    for (let i = 1; i <= 25; i += 1) await postLogin(server, token, { "x-forwarded-for": `198.51.100.${i}` });
    await vi.waitFor(() => expect(count("more of them are not logged")).toBe(1));
    expect(count("a login came over plain HTTP")).toBe(20);
  });
});

describe("the files of the database", () => {
  const mode = (path: string): string => (statSync(path).mode & 0o777).toString(8);
  // The warnings and "listening" come through two pipes: only after the end is all of both here.
  const allOutput = async (server: ServerProcess): Promise<string> => {
    const closed = once(server.child, "close");
    server.child.kill("SIGKILL");
    await closed;
    return server.output();
  };
  const modes = (db: string): string[] => ["", "-wal", "-shm"].map((end) => mode(db + end));

  it("are made with mode 600 in a folder with 700", async () => {
    const dir = processFolder();
    const server = await startProcess({ BRT_DB: join(dir, "new", "data", "o.sqlite") }, dir);
    expect(modes(server.db)).toEqual(["600", "600", "600"]);
    expect([mode(dirname(server.db)), mode(join(dir, "new"))]).toEqual(["700", "700"]);
    expect(await allOutput(server)).not.toContain("another Unix user");
  });

  it("are corrected at the start, and a folder that exists keeps its mode", async () => {
    const dir = processFolder();
    const folder = join(dir, "data");
    mkdirSync(folder);
    chmodSync(folder, 0o755);
    const over = { BRT_DB: join(folder, "o.sqlite") };
    const first = await startProcess(over, dir);
    for (const end of ["", "-wal", "-shm"]) chmodSync(first.db + end, 0o644);
    first.child.kill("SIGKILL");
    const server = await startProcess(over, dir);
    expect(modes(server.db)).toEqual(["600", "600", "600"]);
    expect(mode(folder)).toBe("755");
    expect(await allOutput(server)).not.toContain("another Unix user");
  });

  it("give a warning when another Unix user can write the folder or read a file", async () => {
    const dir = processFolder();
    const folder = join(dir, "data");
    mkdirSync(folder);
    chmodSync(folder, 0o777);
    const server = await startProcess({ BRT_DB: join(folder, "o.sqlite") }, dir);
    await vi.waitFor(() => expect(server.output()).toContain(`another Unix user can write the folder ${folder}`));
    expect(mode(folder)).toBe("777");
    const file = join(dir, "other.sqlite");
    writeFileSync(file, "", { mode: 0o600 });
    chmodSync(dir, 0o700);
    expect(databaseWarnings(file)).toEqual([]);
    chmodSync(file, 0o640);
    expect(databaseWarnings(file)).toEqual([expect.stringContaining(`another Unix user can read ${file}`)]);
  });
});

describe("what the users and their tokens never do", () => {
  it("no route makes, changes or lists users or the shared login", async () => {
    const server = await startProcess();
    const cookie = await loginAs(server, addUser(server.env, "ana"));
    const db = openDb(server);
    const state = (): unknown => [db.prepare("SELECT * FROM users").all(), db.prepare("SELECT * FROM auth_state ORDER BY key").all(), db.prepare("SELECT hash FROM ui_token").all()];
    const before = state();
    const body = { id: "eve", name: "Eve", on: false, users: [{ id: "eve" }], disabled: true, token: "x".repeat(40) };
    for (const path of ["users", "users/ana", "users/ana/token", "users/ana/disable", "user", "shared-login", "login/users", "session/users", "ui-token"]) {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
        expect([401, 404, 405], `${method} ${path}`).toContain((await api(server.url, method, `/api/${path}`, method === "GET" ? undefined : body, cookie)).status);
      }
    }
    for (const method of ["POST", "PUT", "PATCH"]) await api(server.url, method, "/api/session", body, cookie);
    expect(state()).toEqual(before);
  });

  it("no token and no hash is in the log, an answer, the feed or the files", async () => {
    const server = await startProcess();
    const token = addUser(server.env, "ana");
    const wrong = `brt_user_${"w".repeat(43)}`;
    await postLogin(server, wrong);
    const { ws } = await connectFeed(server.url, await loginAs(server, addUser(server.env, "ben")));
    const seen: string[] = [];
    ws.on("message", (data: Buffer) => seen.push(data.toString()));
    undo.push(() => ws.terminate());
    const cookie = await loginAs(server, token);
    ws.send(JSON.stringify({ type: "subscribe_all", after: 0 }));
    for (const path of ["/api/session", "/api/runs", "/api/machines", "/api/settings", "/api/auto-delivery", "/api/auto-delivery/log", "/metrics"]) {
      const res = await fetch(server.url + path, { headers: { cookie } });
      expect(res.status, path).toBe(200);
      seen.push(await res.text());
    }
    command(server.env, "user", "disable", "ana");
    await new Promise((resolve) => setTimeout(resolve, 300));
    seen.push(server.output());
    const db = openDb(server);
    const hashes = [...db.prepare("SELECT token_hash AS h FROM users UNION SELECT hash FROM logins UNION SELECT hash FROM ui_token").all().map((row) => String(row.h)), hashToken(wrong), hashOf(cookie)];
    expect(hashes.length).toBeGreaterThan(4);
    for (const secret of [token, wrong, cookie.split("=")[1] ?? "", ...hashes]) expect(seen.join("\n")).not.toContain(secret);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const stored = readFileSync(server.db).toString("latin1");
    for (const secret of [token, wrong, cookie.split("=")[1] ?? ""]) expect(stored).not.toContain(secret);
  });
});
