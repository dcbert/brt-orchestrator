import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultEnvFile, loadConfig, loadEnvFile, parseEnvFile, serverDatabase, shownHostname } from "./config.ts";

it("shows a container, whose host name is its id, by its machine id; another machine by its host name", () => {
  expect(shownHostname("fe212c778356", "local-worker")).toBe("local-worker");
  expect(shownHostname("gpu-box", "worker-1")).toBe("gpu-box");
});

describe("env file", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "brt-config-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const writeEnv = (text: string, mode = 0o600, path = defaultEnvFile(home)) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
    chmodSync(path, mode);
    return path;
  };

  it("parses KEY=value lines and comments without shell expansion", () => {
    expect(parseEnvFile('# token\nBRT_RUNNER_TOKEN=abc=def\n\n  BRT_MACHINE_ID = "w 1" \nX=\'$HOME\'\nY=$HOME\n', "f")).toEqual({
      BRT_RUNNER_TOKEN: "abc=def",
      BRT_MACHINE_ID: "w 1",
      X: "$HOME",
      Y: "$HOME",
    });
    expect(() => parseEnvFile("export A=1\n", "f")).toThrow("f:1: expected KEY=value");
  });

  it("reads ~/.config/brt/runner.env when it exists; the process environment wins", () => {
    writeEnv("BRT_RUNNER_TOKEN=from-file\nBRT_MACHINE_ID=w1\n");
    const { env, file } = loadEnvFile({ BRT_MACHINE_ID: "from-env" }, home);
    expect(file).toBe(defaultEnvFile(home));
    expect(env).toMatchObject({ BRT_RUNNER_TOKEN: "from-file", BRT_MACHINE_ID: "from-env" });
  });

  it("works without a file and refuses a missing BRT_ENV_FILE", () => {
    expect(loadEnvFile({ A: "1" }, home)).toEqual({ env: { A: "1" }, file: null });
    expect(() => loadEnvFile({ BRT_ENV_FILE: join(home, "nope.env") }, home)).toThrow(/does not exist/);
  });

  it.each([0o640, 0o604, 0o644, 0o660])("refuses a file with mode %o", (mode) => {
    const path = writeEnv("BRT_RUNNER_TOKEN=t\n", mode, join(home, "r.env"));
    expect(() => loadEnvFile({ BRT_ENV_FILE: path }, home)).toThrow(`can be read by group or others (mode ${mode.toString(8)}). Run: chmod 600 ${path}`);
  });

  it("accepts mode 600 and 400", () => {
    const path = writeEnv("BRT_RUNNER_TOKEN=t\n", 0o400, join(home, "r.env"));
    expect(loadEnvFile({ BRT_ENV_FILE: path }, home).env.BRT_RUNNER_TOKEN).toBe("t");
  });
});

describe("config", () => {
  it("listens on the hook socket unless BRT_HOOK_SOCKET is off, and keeps the HTTP port for older hooks", () => {
    expect(loadConfig({ BRT_RUNNER_TOKEN: "t" })).toMatchObject({ hook_socket: true, hook_port: 7411 });
    expect(loadConfig({ BRT_RUNNER_TOKEN: "t", BRT_HOOK_SOCKET: "off", BRT_HOOK_PORT: "off" })).toMatchObject({ hook_socket: false, hook_port: null });
    expect(loadConfig({ BRT_RUNNER_TOKEN: "t", BRT_HOOK_SOCKET: "0", BRT_HOOK_PORT: "0" })).toMatchObject({ hook_socket: false, hook_port: null });
    expect(loadConfig({ BRT_RUNNER_TOKEN: "t", BRT_HOOK_SOCKET: "1" })).toMatchObject({ hook_socket: true });
    expect(() => loadConfig({ BRT_RUNNER_TOKEN: "t", BRT_HOOK_SOCKET: "yes" })).toThrow(/BRT_HOOK_SOCKET/);
  });

  it("removes the files of kept changes after 90 days unless the setting says otherwise", () => {
    const days = (value?: string) => loadConfig({ BRT_RUNNER_TOKEN: "t", ...(value === undefined ? {} : { BRT_KEPT_CHANGE_DAYS: value }) }).kept_change_days;
    expect([days(), days(""), days("7"), days("0"), days("off")]).toEqual([90, 90, 7, null, null]);
    for (const bad of ["-1", "1.5", "soon", "99999999"]) expect(() => days(bad)).toThrow(/BRT_KEPT_CHANGE_DAYS/);
  });

  it("has a 7 day workspace TTL by default and checks it", () => {
    expect(loadConfig({ BRT_RUNNER_TOKEN: "t" }).workspace_ttl_days).toBe(7);
    expect(loadConfig({ BRT_RUNNER_TOKEN: "t", BRT_WORKSPACE_TTL_DAYS: "0.5" }).workspace_ttl_days).toBe(0.5);
    expect(() => loadConfig({ BRT_RUNNER_TOKEN: "t", BRT_WORKSPACE_TTL_DAYS: "0" })).toThrow(/TTL/);
  });
});

describe("serverDatabase", () => {
  it("is the absolute path of BRT_DB, and nothing without a file", () => {
    expect(serverDatabase({ BRT_DB: "/data/o.sqlite" })).toBe("/data/o.sqlite");
    expect(serverDatabase({ BRT_DB: "db/o.sqlite" })).toBe(join(process.cwd(), "db/o.sqlite"));
    for (const env of [{}, { BRT_DB: "" }, { BRT_DB: ":memory:" }]) expect(serverDatabase(env)).toBeNull();
  });
});

it("takes github or jira as BRT_TRACKER, nothing when it is empty, and refuses the rest", () => {
  const tracker = (value?: string) => loadConfig({ BRT_RUNNER_TOKEN: "t", ...(value === undefined ? {} : { BRT_TRACKER: value }) }).tracker;
  expect([tracker(), tracker(""), tracker(" Jira "), tracker("github")]).toEqual([undefined, undefined, "jira", "github"]);
  expect(() => tracker("jra")).toThrow('BRT_TRACKER must be github or jira (got "jra")');
});

it("knows whether it runs in a container, and in which install", () => {
  const install = (container: boolean, value?: string) => loadConfig({ BRT_RUNNER_TOKEN: "t", ...(value === undefined ? {} : { BRT_COMPOSE: value }) }, { container }).install;
  expect([install(false), install(true), install(true, "1"), install(true, "runner")]).toEqual([undefined, "container", "compose", "compose_runner"]);
});
