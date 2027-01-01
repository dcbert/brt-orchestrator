import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ResolvedSandbox } from "../sandbox/sandbox.ts";
import { agentChecks } from "../setup/preflight.ts";
import { createAgentCheck, findProgram } from "./agent-check.ts";
import { createGrokLogin, readGrokLogin } from "./agent-login.ts";

const HOUR = 3_600_000;
const KEY = `key-${"a".repeat(30)}`;
const NEW = `new-${"b".repeat(30)}`;

describe("the coding agents of a worker", () => {
  let root: string;
  let home: string;
  let state: string;
  let file: string;
  const sandbox = { gates: {}, context: {} } as unknown as ResolvedSandbox;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-agents-")));
    home = join(root, "home");
    state = join(root, "state");
    file = join(home, ".grok", "auth.json");
    mkdirSync(join(home, ".grok", "bin"), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const program = (script: string, path = join(home, ".grok", "bin", "grok")): string => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, `#!/bin/bash\n${script}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const login = (left: number | null = 3 * HOUR, over: Record<string, unknown> = {}, name = "https://auth.x.ai::c") =>
    writeFileSync(file, JSON.stringify({ [name]: { key: KEY, user_id: "u", refresh_token: "r", ...(left === null ? {} : { expires_at: new Date(Date.now() + left).toISOString() }), ...over } }));
  const check = (env: NodeJS.ProcessEnv = {}, box: ResolvedSandbox | null = sandbox) => createAgentCheck({ sandbox: box, env: { PATH: "/usr/bin:/bin", ...env }, home, state_dir: state, version_timeout_ms: 1_000 })();

  it("lists nothing, and has no check, on a worker without another agent", async () => {
    expect(await check()).toEqual([]);
    expect(agentChecks([])).toEqual([]);
  });

  it("is ready with a program, a version, the sandbox and a login, also one that the program can renew", async () => {
    program('[ "$1" = --version ] && [ -n "$GROK_DISABLE_AUTOUPDATER" ] && echo "grok 1.0.122 (abc)"');
    login();
    expect(await check()).toEqual([{ name: "grok", version: "1.0.122", ready: true }]);
    login(-HOUR);
    expect(await check()).toEqual([{ name: "grok", version: "1.0.122", ready: true }]);
    expect(agentChecks(await check())).toEqual([{ id: "agent_grok", status: "ok", message: "Grok Build 1.0.122 is ready" }]);
    expect(readdirSync(state)).toEqual([]);
  });

  it("says what is missing, with the command that fixes it", async () => {
    program("echo 1.0.122");
    const problem = async (...args: Parameters<typeof check>) => (await check(...args))[0];
    expect(await problem()).toEqual({ name: "grok", version: "1.0.122", ready: false, problem: "Grok Build on the worker has no login. As the runner's user, run `grok login --device-auth`." });
    expect((await problem({ BRT_COMPOSE: "1" }))?.problem).toContain("`docker compose run --rm --no-deps --entrypoint grok worker login --device-auth`");
    login(-HOUR, { refresh_token: undefined });
    expect((await problem())?.problem).toContain("has ended or was not accepted");
    login();
    expect((await problem({}, { ...sandbox, gates: null }))?.problem).toContain("runs only in the gate sandbox");
    expect((await problem({}, null))?.ready).toBe(false);
    expect((await problem({ BRT_GROK_BIN: "/nowhere/grok" }))?.problem).toContain("BRT_GROK_BIN does not name a program");
    program("sleep 5");
    expect((await problem())?.problem).toContain("gave no answer to --version");
    expect(agentChecks(await check({ BRT_GROK_BIN: "/nowhere" }))).toMatchObject([{ id: "agent_grok", status: "warn" }]);
  });

  it("is ready with opencode when its model service answers and has the model, and says what to set before", async () => {
    program('[ -n "$OPENCODE_DISABLE_AUTOUPDATER$OPENCODE_DISABLE_AUTOUPDATE" ] && echo 2.7.0', join(home, ".opencode", "bin", "opencode"));
    expect(await check()).toEqual([{ name: "opencode", version: "2.7.0", ready: false, problem: expect.stringContaining("set BRT_OPENCODE_URL, BRT_OPENCODE_MODEL, BRT_OPENCODE_PRICES") }]);
    const server = createServer((_req, res) => void res.end('{"data":[{"id":"m1"}]}'));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const env = { BRT_OPENCODE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, BRT_OPENCODE_MODEL: "m1", BRT_OPENCODE_PRICES: "free" };
      expect(await check(env)).toEqual([{ name: "opencode", version: "2.7.0", ready: true }]);
      expect((await check({ ...env, BRT_OPENCODE_MODEL: "m2" }))[0]?.problem).toContain('has no model "m2"');
      expect((await check(env, { ...sandbox, gates: null }))[0]?.problem).toContain("runs only in the gate sandbox");
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });

  it("finds the program by its variable, then on PATH, then where its installer puts it, never in a relative folder", () => {
    const own = program("");
    const onPath = program("", join(root, "bin", "grok"));
    const named = program("", join(root, "named"));
    expect(findProgram("grok", { PATH: `bin:${join(root, "bin")}`, BRT_GROK_BIN: named }, home)).toEqual({ path: named });
    expect(findProgram("grok", { PATH: `bin:${join(root, "bin")}` }, home)).toEqual({ path: onPath });
    expect(findProgram("grok", { PATH: "bin:." }, home)).toEqual({ path: own });
  });

  it("reads only a login of xAI, and never throws on a broken file", () => {
    login();
    expect(readGrokLogin(file)).toMatchObject({ key: KEY, ids: { user: "u" }, renewable: true });
    login(HOUR, {}, "https://sso.company.example::c");
    expect(readGrokLogin(file)).toBeNull();
    login(HOUR, { key: `bad\nkey-${"x".repeat(30)}` });
    expect(readGrokLogin(file)).toBeNull();
    for (const text of ["{", "null", "[1]", '"x"']) {
      writeFileSync(file, text);
      expect(readGrokLogin(file)).toBeNull();
    }
    rmSync(file);
    expect(readGrokLogin(file)).toBeNull();
  });

  describe("the renewal", () => {
    // Writes the login as the program does, and notes how it was called.
    const renewing = () =>
      program(
        `echo "$* $PWD $(ls -A | wc -l) $GROK_DISABLE_AUTOUPDATER $GROK_AUTH_EARLY_INVALIDATION_SECS \${BRT_RUNNER_TOKEN:-none}" >> ${join(root, "calls")}\nsleep 0.1\necho '${JSON.stringify({ "https://auth.x.ai::c": { key: NEW, refresh_token: "r2", expires_at: new Date(Date.now() + 6 * HOUR).toISOString() } })}' > $HOME/.grok/auth.json`,
      );
    const calls = () => (existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").trim().split("\n") : []);
    const source = (path: string | null, over = {}) => createGrokLogin({ home, state_dir: state, env: { PATH: "/usr/bin:/bin", BRT_RUNNER_TOKEN: "secret" }, program: () => path, ...over });

    it("does nothing while the login is good", async () => {
      login();
      expect(await source(renewing()).current()).toMatchObject({ login: { key: KEY } });
      login(null);
      expect(await source(renewing()).current()).toMatchObject({ login: { key: KEY } });
      expect(calls()).toEqual([]);
    });

    it("runs the program once for all who wait, in an empty folder and without the variables of the runner", async () => {
      login(1_000);
      const logins = source(renewing());
      const answers = await Promise.all([logins.current(), logins.current(), logins.refused(KEY)]);
      for (const answer of answers) expect(answer).toMatchObject({ login: { key: NEW } });
      expect(calls()).toHaveLength(1);
      expect(calls()[0]).toMatch(/^models .*\/state\/agent-login-\w+ 0 1 900 none$/);
      expect(readdirSync(state)).toEqual([]);
    });

    it("uses a login that still has some minutes, while the program renews it", async () => {
      login(5 * 60_000);
      const logins = source(renewing());
      expect(await logins.current()).toMatchObject({ login: { key: KEY } });
      await expect.poll(() => readGrokLogin(file)?.key).toBe(NEW);
    });

    it("renews a key that the host refused, with more than it has left, and takes a newer one without a renewal", async () => {
      login(2 * HOUR);
      expect(await source(renewing()).refused(KEY)).toMatchObject({ login: { key: NEW } });
      expect(calls()[0]).toMatch(/ 72\d\d none$/);
      expect(await source(renewing()).refused(KEY)).toMatchObject({ login: { key: NEW } });
      expect(calls()).toHaveLength(1);
    });

    it("renews a refused key at most once", async () => {
      login(2 * HOUR);
      const logins = source(program(`echo x >> ${join(root, "calls")}`), { retry_ms: 0 });
      for (let i = 0; i < 3; i += 1) expect(await logins.refused(KEY)).toHaveProperty("problem");
      expect(calls()).toHaveLength(1);
    });

    it("renews a refused key again when the first try did not work", async () => {
      login(2 * HOUR);
      let now = Date.now();
      const logins = source(program(`echo x >> ${join(root, "calls")}; exit 3`), { now: () => now });
      await logins.refused(KEY);
      await logins.refused(KEY);
      expect(calls()).toHaveLength(1);
      now += 61_000;
      await logins.refused(KEY);
      expect(calls()).toHaveLength(2);
    });

    it("asks the person to log in when the program cannot renew it, and does not try again at each request", async () => {
      const logs: string[] = [];
      login(-HOUR);
      const logins = source(program(`echo x >> ${join(root, "calls")}; exit 3`), { log: (line: string) => logs.push(line) });
      expect(await logins.current()).toEqual({ problem: expect.stringContaining("Log in again: As the runner's user, run `grok login --device-auth`") });
      await logins.current();
      expect(calls()).toHaveLength(1);
      expect(logs).toEqual([expect.stringContaining("it ended with 3")]);
    });

    it("stops a program that hangs", async () => {
      login(-HOUR);
      const logs: string[] = [];
      expect(await source(program("exec sleep 30"), { renew_timeout_ms: 50, log: (line: string) => logs.push(line) }).current()).toHaveProperty("problem");
      expect(logs).toEqual([expect.stringContaining("it took too long")]);
    });
  });
});
