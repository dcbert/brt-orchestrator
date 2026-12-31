import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { postHook, type PostHookOptions } from "../testing/test-support.ts";
import {
  MAX_SOCKET_PATH,
  SOCKET_LOCK_STALE_MS,
  ensureHookSecret,
  hookSecretPath,
  hookSocketPath,
  secretMatches,
  startHookListener,
  startHookSocket,
  type HookListener,
  type HookRequest,
} from "./hook-listener.ts";

const SECRET = "0123456789abcdef0123456789abcdef";

const post = (port: number, options: PostHookOptions = {}) => postHook(port, { ...options, headers: { "x-brt-hook-secret": SECRET, ...options.headers } });

describe("hook listener", () => {
  let listener: HookListener;
  let received: HookRequest[];

  beforeEach(async () => {
    received = [];
    listener = await startHookListener({ port: 0, secret: SECRET, onHook: (r) => received.push(r), log: () => {} });
  });
  afterEach(() => listener.close());

  it("answers 200 with an empty object and hands the payload on", async () => {
    const res = await post(listener.port, { body: JSON.stringify({ hook_event_name: "Stop", session_id: "s1" }), headers: { "x-brt-run-id": "" } });
    expect(res).toMatchObject({ status: 200, body: "{}" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(received).toEqual([{ payload: { hook_event_name: "Stop", session_id: "s1" }, brt_run_id: "" }]);
    const own = await post(listener.port, { headers: { "x-brt-run-id": "run-7" } });
    expect(own.status).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));
    expect(received[1]?.brt_run_id).toBe("run-7");
  });

  it("accepts localhost as Host too", async () => {
    expect((await post(listener.port, { host: `localhost:${listener.port}` })).status).toBe(200);
  });

  it("refuses requests without the secret, with a wrong one, a wrong Host, an Origin, a large body, or no JSON, all at once", async () => {
    const port = listener.port;
    const cases: [string, Parameters<typeof post>[1], number][] = [
      ["no secret", { headers: { "x-brt-hook-secret": "" } }, 401],
      ["wrong secret", { headers: { "x-brt-hook-secret": `${SECRET}x` } }, 401],
      ["wrong Host", { host: `evil.example:${port}` }, 403],
      ["Host with another port", { host: `127.0.0.1:${port + 1}` }, 403],
      ["Origin present", { headers: { origin: "http://127.0.0.1" } }, 403],
      ["big body", { body: JSON.stringify({ text: "x".repeat(1024 * 1024 + 10) }) }, 413],
      ["not JSON", { body: "hello" }, 400],
      ["JSON that is not an object", { body: "[1]" }, 400],
      ["other content type", { headers: { "content-type": "text/plain" } }, 415],
      ["GET", { method: "GET", body: "" }, 404],
      ["other path", { path: "/" }, 404],
    ];
    for (const [name, options, status] of cases) {
      const res = await post(port, options);
      expect(res.status, name).toBe(status);
      expect(res.ms, name).toBeLessThan(2000);
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(received).toEqual([]);
  });

  it("listens on the loopback address only", async () => {
    const other = Object.values(networkInterfaces())
      .flat()
      .find((info) => info && info.family === "IPv4" && !info.internal)?.address;
    if (!other) return;
    await expect(post(listener.port, { address: other })).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe("hook socket", () => {
  let dir: string;
  let path: string;
  let received: HookRequest[];
  const start = () => startHookSocket({ path, onHook: (r) => received.push(r), log: () => {} });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "brt-hook-socket-"));
    path = hookSocketPath(dir);
    received = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("takes hooks without a secret in a folder of mode 700, and removes the socket when it closes", async () => {
    mkdirSync(join(dir, "hooks"), { mode: 0o755 });
    chmodSync(join(dir, "hooks"), 0o755);
    const socket = await start();
    expect(socket.path).toBe(join(dir, "hooks", "hook.sock"));
    expect(statSync(join(dir, "hooks")).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(path).isSocket()).toBe(true);
    const res = await postHook(0, { socket: path, host: "localhost", body: JSON.stringify({ hook_event_name: "Stop", session_id: "s1" }), headers: { "x-brt-run-id": "run-2" } });
    expect(res).toMatchObject({ status: 200, body: "{}" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(received).toEqual([{ payload: { hook_event_name: "Stop", session_id: "s1" }, brt_run_id: "run-2" }]);
    for (const [name, options, status] of [
      ["Origin present", { headers: { origin: "http://localhost" } }, 403],
      ["not JSON", { body: "hello" }, 400],
      ["other path", { path: "/" }, 404],
    ] as const) {
      expect((await postHook(0, { socket: path, ...options })).status, name).toBe(status);
    }
    await socket.close();
    expect(existsSync(path)).toBe(false);
  });

  it("replaces a stale socket, and refuses a live one, a file that is not a socket and a path that is too long", async () => {
    mkdirSync(join(dir, "hooks"), { mode: 0o700 });
    const stale = createServer();
    await new Promise<void>((resolve) => stale.listen(path, resolve));
    await expect(start()).rejects.toThrow(/another process listens/);
    await new Promise<void>((resolve) => stale.close(() => resolve()));
    // A process that died leaves its socket file behind.
    execFileSync("python3", ["-I", "-c", "import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])", path]);
    expect(statSync(path).isSocket()).toBe(true);
    const live = await start();
    expect((await postHook(0, { socket: path })).status).toBe(200);
    await live.close();

    writeFileSync(path, "not a socket");
    await expect(start()).rejects.toThrow(/is not a socket/);
    expect(readFileSync(path, "utf8")).toBe("not a socket");

    path = join(dir, "x".repeat(MAX_SOCKET_PATH), "hook.sock");
    await expect(start()).rejects.toThrow(/longer than 107 bytes/);
  });

  it("removes the group and other write rights of its own state folder, as a umask of 002 leaves it", async () => {
    chmodSync(dir, 0o775);
    const warnings: string[] = [];
    const socket = await startHookSocket({ path, onHook: () => {}, log: (_level, message) => warnings.push(message) });
    await socket.close();
    expect(statSync(dir).mode & 0o777).toBe(0o755);
    expect(warnings).toEqual([`${realpathSync(dir)} could be changed by other users; its group and other write rights were removed`]);
  });

  it("starts on a socket path of exactly 107 bytes", async () => {
    const pad = MAX_SOCKET_PATH - Buffer.byteLength(join(dir, "s", "hooks", "hook.sock"));
    path = hookSocketPath(join(dir, `s${"x".repeat(pad)}`));
    expect(Buffer.byteLength(path)).toBe(MAX_SOCKET_PATH);
    const socket = await start();
    expect((await postHook(0, { socket: path })).status).toBe(200);
    await socket.close();
  });

  it("follows a state folder that is a link to a private folder", async () => {
    const real = join(dir, "real");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, join(dir, "link"));
    path = hookSocketPath(join(dir, "link"));
    const socket = await start();
    expect(statSync(join(real, "hooks", "hook.sock")).isSocket()).toBe(true);
    expect((await postHook(0, { socket: path })).status).toBe(200);
    await socket.close();
  });

  it("refuses a state folder of another user before it changes anything", async () => {
    mkdirSync(join(dir, "hooks"), { mode: 0o755 });
    chmodSync(join(dir, "hooks"), 0o755);
    const other = (process.getuid?.() ?? 1000) + 1;
    await expect(startHookSocket({ path, uid: other, onHook: () => {}, log: () => {} })).rejects.toThrow(`${realpathSync(dir)} belongs to another user`);
    expect(statSync(join(dir, "hooks")).mode & 0o777).toBe(0o755);
  });

  it("removes its socket name on close only under the lock, so a socket another runner renamed there stays", async () => {
    const first = await start();
    const lock = join(dir, "hooks", "hook.lock");
    writeFileSync(lock, "");
    const closing = first.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The first runner waits for the lock before it looks at the name.
    expect(existsSync(path)).toBe(true);
    // Meanwhile a second runner, holding the lock, renames its socket over the name.
    const other = createServer();
    const otherPath = join(dir, "hooks", ".other");
    await new Promise<void>((resolve) => other.listen(otherPath, resolve));
    renameSync(otherPath, path);
    rmSync(lock);
    await closing;
    expect(statSync(path).isSocket()).toBe(true);
    expect(existsSync(lock)).toBe(false);
    await new Promise<void>((resolve) => other.close(() => resolve()));
  });

  it("takes over a lock that a crashed runner left behind", async () => {
    mkdirSync(join(dir, "hooks"), { mode: 0o700 });
    const lock = join(dir, "hooks", "hook.lock");
    writeFileSync(lock, "");
    const old = (Date.now() - SOCKET_LOCK_STALE_MS - 1000) / 1000;
    utimesSync(lock, old, old);
    const started = Date.now();
    const socket = await start();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(existsSync(lock)).toBe(false);
    await socket.close();
    expect(existsSync(path)).toBe(false);
  });

  it("keeps the socket of a second runner when the first one closes", async () => {
    const first = await start();
    // The second runner starts after the first one's socket name was removed, for example by an older runner.
    rmSync(path);
    const second = await start();
    await first.close();
    expect(statSync(path).isSocket()).toBe(true);
    expect((await postHook(0, { socket: path })).status).toBe(200);
    await second.close();
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(join(dir, "hooks"))).toEqual([]);
  });
});

describe("hook secret", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "brt-hook-secret-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("is made once with mode 600 and kept", () => {
    const first = ensureHookSecret(dir);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(hookSecretPath(dir)).mode & 0o777).toBe(0o600);
    expect(ensureHookSecret(dir)).toBe(first);
    chmodSync(hookSecretPath(dir), 0o644);
    ensureHookSecret(dir);
    expect(statSync(hookSecretPath(dir)).mode & 0o777).toBe(0o600);
    expect(readFileSync(hookSecretPath(dir), "utf8").trim()).toBe(first);
  });

  it("refuses a file without a usable secret", () => {
    writeFileSync(hookSecretPath(dir), "short\n", { mode: 0o600 });
    expect(() => ensureHookSecret(dir)).toThrow(/no usable secret/);
  });

  it("compares in constant time and never accepts an empty value", () => {
    expect(secretMatches(SECRET, SECRET)).toBe(true);
    expect(secretMatches(undefined, SECRET)).toBe(false);
    expect(secretMatches("", SECRET)).toBe(false);
    expect(secretMatches(SECRET.slice(1), SECRET)).toBe(false);
  });
});
