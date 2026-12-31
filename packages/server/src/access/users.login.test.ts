import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionInfo } from "@brt/protocol";
import { MAX_FAILURES, SECURE_COOKIE, SESSION_COOKIE } from "./auth.ts";
import { command, openDb, processEnv, processFolder, startProcess, tokenOf, uiToken, undo, undoAll, type ServerProcess } from "../testing/process-test-support.ts";
import { FEED_LOGIN_ENDED, createServer } from "../http/server.ts";
import { Store } from "../store/store.ts";
import { connectFeed } from "../testing/test-support.ts";
import { addUser, CLOSE, postLogin, loginAs, statusWith, sessionOf, feedOf, loginRows, hashOf, cookieWith, makeOld, oldLogin, HTTPS, PROXY } from "../testing/test-support-users.ts";

// Logins of users: their end, the upgrade, the feeds and the cookies.

vi.setConfig({ testTimeout: 60_000 });

afterEach(async () => {
  await undoAll();
  vi.restoreAllMocks();
});

describe("a login of a user", () => {
  it("gives one answer for a wrong, an old and a disabled token, and each counts for the limit", async () => {
    const server = await startProcess();
    const old = addUser(server.env, "ana");
    command(server.env, "user", "token", "ana");
    const disabled = addUser(server.env, "ben");
    command(server.env, "user", "disable", "ben");
    const wrong = `brt_user_${"x".repeat(43)}`;
    const answers = [];
    for (let i = 0; i < MAX_FAILURES; i += 1) answers.push(await postLogin(server, [wrong, old, disabled][i % 3] ?? ""));
    for (const answer of answers) expect(answer).toEqual({ status: 401, cookies: [], text: answers[0]?.text });
    expect((await postLogin(server, disabled)).status).toBe(429);
  });

  it("answers a wrong token while the database is locked, and a good one with 503", async () => {
    const server = await startProcess();
    const token = addUser(server.env, "ana");
    const db = openDb(server);
    db.exec("BEGIN IMMEDIATE");
    const start = Date.now();
    expect((await postLogin(server, "wrong")).status).toBe(401);
    expect(Date.now() - start).toBeLessThan(1_500);
    expect((await postLogin(server, token)).status).toBe(503);
    db.exec("ROLLBACK");
    expect((await postLogin(server, token)).status).toBe(204);
  });

  it("ends the login that the browser had", async () => {
    const server = await startProcess();
    const [ana, ben] = [addUser(server.env, "ana"), addUser(server.env, "ben")];
    const first = await loginAs(server, ana);
    const other = await loginAs(server, ana);
    const second = await loginAs(server, ben, { cookie: first });
    expect(await Promise.all([first, other, second].map((cookie) => statusWith(server, cookie)))).toEqual([401, 200, 200]);
    // A wrong token ends nothing.
    await postLogin(server, "wrong", { cookie: second });
    expect(await statusWith(server, second)).toBe(200);
  });

  // The command is another process; the hook puts it exactly between the two checks of the login.
  it.each([
    ["user disable", ["user", "disable", "ana"], false],
    ["user token", ["user", "token", "ana"], false],
    ["shared-login off", ["shared-login", "off"], true],
    ["ui-token", ["ui-token"], true],
  ] as const)("is refused when %s runs between the read and the transaction", async (_, args, shared) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const env = processEnv(processFolder());
    const token = addUser(env, "ana");
    const sharedToken = tokenOf(command(env, "ui-token").text);
    const server = await createServer({ auth: { mode: "on" }, dbPath: env.BRT_DB ?? "" });
    undo.push(() => server.close());
    const { transaction } = Store.prototype;
    let ran = 0;
    vi.spyOn(Store.prototype, "transaction").mockImplementation(function (this: Store, fn) {
      ran += 1;
      expect(command(env, ...args).code).toBe(0);
      return transaction.call(this, fn);
    });
    const answer = await postLogin(server, shared ? sharedToken : token);
    expect([ran, answer.status, answer.cookies]).toEqual([1, 401, []]);
    expect(loginRows(openDb({ db: env.BRT_DB ?? "" }))).toEqual([]);
  });

  it("does not count after user token or user disable when its row is still there", async () => {
    const server = await startProcess();
    const db = openDb(server);
    for (const args of [["user", "token", "ana"], ["user", "disable", "ben"]]) {
      const cookie = await loginAs(server, addUser(server.env, args[2] ?? ""));
      const row = db.prepare("SELECT * FROM logins WHERE hash = ?").get(hashOf(cookie)) as Record<string, string | number>;
      command(server.env, ...args);
      db.prepare("INSERT INTO logins (hash, expires_ms, user_id, token_hash) VALUES (?, ?, ?, ?)").run(row.hash ?? "", row.expires_ms ?? 0, row.user_id ?? "", row.token_hash ?? "");
      expect(await statusWith(server, cookie), args.join(" ")).toBe(401);
    }
  });

  it("stays when the shared token changes with ui-token or with another BRT_UI_TOKEN; the shared logins end", async () => {
    const server = await startProcess();
    const token = addUser(server.env, "ana");
    const ana = await loginAs(server, token);
    let shared = await loginAs(server, tokenOf(server.output()));
    const next = await uiToken(server);
    expect([await statusWith(server, ana), await statusWith(server, shared)]).toEqual([200, 401]);
    shared = await loginAs(server, next);
    for (const value of ["first-shared-token-in-env", "other-shared-token-in-env"]) {
      const again = await startProcess({ BRT_DB: server.db, BRT_UI_TOKEN: value });
      expect([await statusWith(again, ana), await statusWith(again, shared)]).toEqual([200, 401]);
      shared = await loginAs(again, value);
      expect(await statusWith(again, shared)).toBe(200);
      again.child.kill("SIGKILL");
    }
  });
});

describe("the upgrade and a downgrade", () => {
  it("keep the shared token and the open logins of a database without users, also over https", async () => {
    const dir = processFolder();
    const first = await startProcess({}, dir);
    const token = tokenOf(first.output());
    const cookie = await loginAs(first, token);
    first.child.kill("SIGKILL");
    makeOld(openDb(first));
    const server = await startProcess(PROXY, dir);
    expect(server.output()).not.toContain("brt_ui_");
    expect([await statusWith(server, cookie), await statusWith(server, cookie, HTTPS)]).toEqual([200, 200]);
    expect(await sessionOf(server, cookie)).toEqual({ required: true, authenticated: true });
    expect((await postLogin(server, token)).status).toBe(204);
  });

  it("refuse a login that the older server made on the new database, with the shared login off and on, and close its feed", async () => {
    const dir = processFolder();
    const before = await startProcess({}, dir);
    command(before.env, "shared-login", "off");
    before.child.kill("SIGKILL");
    const db = openDb(before);
    const fromOld = oldLogin(db, "o".repeat(43));
    const server = await startProcess({}, dir);
    expect(await statusWith(server, fromOld)).toBe(401);
    command(server.env, "shared-login", "on");
    // The command ended it; the older server makes another one.
    const second = oldLogin(db, "p".repeat(43));
    expect(await statusWith(server, second)).toBe(401);
    // A feed that is open already closes at the next check.
    const cookie = await loginAs(server, await uiToken(server));
    const feed = await feedOf(server, cookie);
    db.prepare("UPDATE logins SET token_hash = NULL WHERE hash = ?").run(hashOf(cookie));
    expect(await feed.closed).toBe(FEED_LOGIN_ENDED);
    // The step that fills the column runs only once.
    const again = await startProcess({}, dir);
    expect([await statusWith(again, second), await statusWith(again, cookie)]).toEqual([401, 401]);
  });
});

describe("the feeds", () => {
  it("close after three checks in a row that could not read the login, and not before", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const env = processEnv(processFolder());
    const token = addUser(env, "ana");
    const server = await createServer({ auth: { mode: "on", uiToken: "shared-token-for-tests" }, dbPath: env.BRT_DB ?? "", feedCheckMs: 20, heartbeatCheckMs: 3_600_000 });
    undo.push(() => server.close());
    const feed = await feedOf(server, await loginAs(server, token));
    const { loginOf } = Store.prototype;
    let failures = 0;
    let checks = 0;
    // Two failures, one good read, then only failures.
    vi.spyOn(Store.prototype, "loginOf").mockImplementation(function (this: Store, ...args) {
      checks += 1;
      if (checks === 3) return loginOf.apply(this, args);
      failures += 1;
      throw new Error("disk I/O error");
    });
    expect(await feed.closed).toBe(1011);
    expect([checks, failures]).toEqual([6, 5]);
  });
});

describe("the cookies over https", () => {
  async function proxied(): Promise<{ server: ServerProcess; token: string; shared: string; db: DatabaseSync }> {
    const server = await startProcess(PROXY);
    return { server, token: addUser(server.env, "ana"), shared: tokenOf(server.output()), db: openDb(server) };
  }

  it("a login gets the __Host- cookie and clears the old one; over plain HTTP nothing changed", async () => {
    const { server, token } = await proxied();
    const secure = (await postLogin(server, token, HTTPS)).cookies;
    expect(secure[0]).toMatch(/^__Host-brt_session=[\w-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000; Secure$/);
    expect(secure.slice(1)).toEqual(["brt_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0; Secure"]);
    const plain = (await postLogin(server, token)).cookies;
    expect(plain).toHaveLength(1);
    expect(plain[0]).toMatch(/^brt_session=[\w-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000$/);
  });

  it("refuse the login of a user under the old name, and take the one of the shared login", async () => {
    const { server, token, shared } = await proxied();
    const ana = await loginAs(server, token, HTTPS);
    const sharedCookie = await loginAs(server, shared, HTTPS);
    expect(await statusWith(server, ana, HTTPS)).toBe(200);
    expect(await statusWith(server, cookieWith(SESSION_COOKIE, ana), HTTPS)).toBe(401);
    expect(await statusWith(server, cookieWith(SESSION_COOKIE, sharedCookie), HTTPS)).toBe(200);
    // Made over plain HTTP, so under the old name.
    expect(await statusWith(server, await loginAs(server, token), HTTPS)).toBe(401);
    await expect(connectFeed(server.url, cookieWith(SESSION_COOKIE, ana), HTTPS)).rejects.toThrow(/401/);
  });

  it("count only the new cookie when both are there, also when only the old one is valid", async () => {
    const { server, token, shared } = await proxied();
    const old = cookieWith(SESSION_COOKIE, await loginAs(server, shared, HTTPS));
    const ana = await loginAs(server, token, HTTPS);
    const session = async (cookie: string): Promise<SessionInfo> => (await (await fetch(`${server.url}/api/session`, { headers: { ...CLOSE, cookie, ...HTTPS } })).json()) as SessionInfo;
    for (const cookie of [`${old}; ${ana}`, `${ana}; ${old}`]) expect((await session(cookie)).user?.id).toBe("ana");
    for (const value of ["x".repeat(43), "", "short", "%zz"]) expect(await statusWith(server, `${old}; ${SECURE_COOKIE}=${value}`, HTTPS), value).toBe(401);
  });

  it("a login and a logout end the rows of both cookies and clear both", async () => {
    const { server, token, shared, db } = await proxied();
    const both = async (): Promise<string> => `${cookieWith(SESSION_COOKIE, await loginAs(server, shared, HTTPS))}; ${await loginAs(server, token, HTTPS)}`;
    const next = await postLogin(server, token, { ...HTTPS, cookie: await both() });
    expect(next.cookies.map((cookie) => cookie.split("=")[0])).toEqual([SECURE_COOKIE, SESSION_COOKIE]);
    expect(loginRows(db)).toHaveLength(1);
    const res = await fetch(`${server.url}/api/logout`, { method: "POST", headers: { ...CLOSE, ...HTTPS, cookie: await both() } });
    expect(res.headers.getSetCookie()).toEqual([SECURE_COOKIE, SESSION_COOKIE].map((name) => `${name}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0; Secure`));
    expect(loginRows(db)).toHaveLength(1);
  });
});
