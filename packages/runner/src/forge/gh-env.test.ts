import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sourceFile } from "@brt/testkit/sources";
import { droppedGhVariables, ghCallEnv, ghEnvWarnings, withoutInheritedGh } from "./gh-env.ts";
import { runnerGitEnv } from "../workspace/workspace.ts";

const NAMES = [
  "GH_HOST",
  "GH_REPO",
  "GH_CONFIG_DIR",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GH_PROMPT_DISABLED",
  "GH_NO_UPDATE_NOTIFIER",
  "GH_PAGER",
  "GH_BROWSER",
  "GH_EDITOR",
  "GH_FORCE_TTY",
  "GH_PATH",
  "GH_DEBUG",
  "GH_TELEMETRY",
  "DEBUG",
  "PAGER",
  "BROWSER",
  "EDITOR",
  "VISUAL",
  "CLICOLOR_FORCE",
  "GLAMOUR_STYLE",
  "CLICOLOR",
  "DO_NOT_TRACK",
];

const hostile = {
  PATH: "/bin",
  GH_HOST: "evil.example",
  GH_REPO: "evil/repo",
  GH_CONFIG_DIR: "/etc/brt/gh",
  GH_TOKEN: "tok",
  GITHUB_TOKEN: "tok2",
  GH_PROMPT_DISABLED: "0",
  GH_NO_UPDATE_NOTIFIER: "0",
  GH_PAGER: "touch /tmp/x",
  GH_BROWSER: "touch /tmp/x",
  GH_EDITOR: "touch /tmp/x",
  GH_FORCE_TTY: "1",
  GH_PATH: "/tmp/gh",
  GH_DEBUG: "api",
  GH_TELEMETRY: "log",
  GITHUB_ACTIONS: "true",
  DEBUG: "api",
  PAGER: "touch /tmp/x",
  BROWSER: "touch /tmp/x",
  EDITOR: "touch /tmp/x",
  VISUAL: "touch /tmp/x",
  CLICOLOR_FORCE: "1",
  GLAMOUR_STYLE: "dark",
  CLICOLOR: "0",
  DO_NOT_TRACK: "1",
};

describe("inherited gh variables", () => {
  it("are dropped except the login, GH_HOST too", () => {
    expect(ghCallEnv(hostile)).toEqual({ PATH: "/bin", GH_CONFIG_DIR: "/etc/brt/gh", GH_TOKEN: "tok", GITHUB_TOKEN: "tok2", CLICOLOR: "0", DO_NOT_TRACK: "1" });
    expect(withoutInheritedGh({ GH_HOST: "ghe.example", GH_ENTERPRISE_TOKEN: "e", GITHUB_ENTERPRISE_TOKEN: "f" })).toEqual({ GH_ENTERPRISE_TOKEN: "e", GITHUB_ENTERPRISE_TOKEN: "f" });
    expect(droppedGhVariables(hostile)).toEqual([
      "GH_BROWSER",
      "GH_DEBUG",
      "GH_EDITOR",
      "GH_FORCE_TTY",
      "GH_PAGER",
      "GH_PATH",
      "GH_REPO",
      "GH_TELEMETRY",
      "GITHUB_ACTIONS",
    ]);
  });

  it("keep GH_TELEMETRY unless it prints telemetry into the error text", () => {
    expect(withoutInheritedGh({ GH_TELEMETRY: "0" })).toEqual({ GH_TELEMETRY: "0" });
    expect(withoutInheritedGh({ GH_TELEMETRY: "log" })).toEqual({});
    expect(withoutInheritedGh({ GH_TELEMETRY: " LOG " })).toEqual({});
    expect(droppedGhVariables({ GH_TELEMETRY: "log" })).toEqual(["GH_TELEMETRY"]);
  });

  it("without the GH_ prefix are dropped for gh calls only, and not named", () => {
    const env = { PATH: "/bin", DEBUG: "api", PAGER: "p", BROWSER: "b", EDITOR: "e", VISUAL: "v", CLICOLOR_FORCE: "1", GLAMOUR_STYLE: "dark", CLICOLOR: "0", DO_NOT_TRACK: "1" };
    expect(ghCallEnv(env)).toEqual({ PATH: "/bin", CLICOLOR: "0", DO_NOT_TRACK: "1" });
    expect(withoutInheritedGh(env)).toEqual(env);
    expect(runnerGitEnv(env)).toMatchObject({ DEBUG: "api", PAGER: "p", EDITOR: "e" });
    expect(droppedGhVariables(env)).toEqual([]);
  });

  it("are named in warnings, and so are gh lines of the env file", () => {
    expect(ghEnvWarnings({ GH_TOKEN: "t", GH_CONFIG_DIR: "/c", GH_PROMPT_DISABLED: "0", GH_NO_UPDATE_NOTIFIER: "0", DEBUG: "api" })).toEqual([]);
    expect(ghEnvWarnings({ GH_REPO: "secret-value" })).toEqual(["brt runner ignores these gh variables of its environment (see docs/architecture/environment.md): GH_REPO"]);
    expect(ghEnvWarnings({}, { BRT_RUNNER_TOKEN: "t", GH_TOKEN: "secret-value" })).toEqual(["these gh variables of the env file have no effect, gh never sees them: GH_TOKEN"]);
    expect(ghEnvWarnings({ GH_HOST: "secret-host.example" })).toEqual([
      "brt runner ignores GH_HOST of its environment: its gh calls go to FORGE_HOST of workflow.env, else to the host of the repo's origin URL",
    ]);
  });

  it("do not reach git, which can start gh as a credential helper", () => {
    const env = runnerGitEnv(hostile);
    expect(Object.keys(env).filter((name) => name.startsWith("GH_") || name.startsWith("GITHUB_")).sort()).toEqual(["GH_CONFIG_DIR", "GH_TOKEN", "GITHUB_TOKEN"]);
  });
});

describe("the runner's gh calls from a hostile environment", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-gh-env-")));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  // GH_ENV is built when forge.ts loads, so this runs in a new process.
  const ghSees = (env: Record<string, string>, host?: string): Record<string, string> => {
    const fakeGh = join(root, "gh");
    writeFileSync(fakeGh, `#!/usr/bin/env bash\nfor n in ${NAMES.join(" ")}; do printf '%s=%s\\n' "$n" "\${!n-unset}"; done\n`);
    chmodSync(fakeGh, 0o755);
    const script = `const m = await import(${JSON.stringify(pathToFileURL(sourceFile("runner", "forge.ts")).href)});\nprocess.stdout.write(await m.gh(${JSON.stringify(fakeGh)}, ["api", "x"], undefined, ${JSON.stringify(host)}));`;
    const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GH_") && !name.startsWith("GITHUB_")));
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: root, env: { ...base, ...env }, encoding: "utf8", timeout: 30_000 });
    expect(run.status, run.stderr).toBe(0);
    return Object.fromEntries(run.stdout.trim().split("\n").map((line) => line.split("=", 2) as [string, string]));
  };

  it("keep the login and drop what redirects or runs a program", () => {
    const gh: Record<string, string> = { ...hostile };
    delete gh.PATH;
    expect(ghSees(gh)).toEqual({
      GH_HOST: "github.com",
      GH_REPO: "unset",
      GH_CONFIG_DIR: "/etc/brt/gh",
      GH_TOKEN: "tok",
      GITHUB_TOKEN: "tok2",
      GH_ENTERPRISE_TOKEN: "unset",
      GITHUB_ENTERPRISE_TOKEN: "unset",
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
      GH_PAGER: "unset",
      GH_BROWSER: "unset",
      GH_EDITOR: "unset",
      GH_FORCE_TTY: "unset",
      GH_PATH: "unset",
      GH_DEBUG: "unset",
      GH_TELEMETRY: "unset",
      DEBUG: "unset",
      PAGER: "unset",
      BROWSER: "unset",
      EDITOR: "unset",
      VISUAL: "unset",
      CLICOLOR_FORCE: "unset",
      GLAMOUR_STYLE: "unset",
      CLICOLOR: "0",
      DO_NOT_TRACK: "1",
    });
  });

  it("get GH_HOST from the forge host, never from the environment", () => {
    expect(ghSees({ GH_HOST: "evil.example", GH_ENTERPRISE_TOKEN: "e" }, "ghe.example")).toMatchObject({ GH_HOST: "ghe.example", GH_ENTERPRISE_TOKEN: "e" });
    expect(ghSees({ GH_HOST: "evil.example", GH_TOKEN: "t" })).toMatchObject({ GH_HOST: "github.com", GH_TOKEN: "t" });
  });

  it("are named, without their values, when the runner starts", () => {
    const file = join(root, "runner.env");
    writeFileSync(file, "GH_TOKEN=secret-file-token\n", { mode: 0o600 });
    const env = { ...process.env, GH_REPO: "secret-repo", GH_DEBUG: "api", HOME: root, BRT_ENV_FILE: file, BRT_RUNNER_TOKEN: "" };
    const run = spawnSync(process.execPath, [sourceFile("runner", "main.ts")], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/\[warn\] brt runner ignores these gh variables of its environment \(see docs\/architecture\/environment\.md\): .*GH_DEBUG, GH_REPO/);
    expect(run.stderr).toContain("[warn] these gh variables of the env file have no effect, gh never sees them: GH_TOKEN");
    expect(run.stderr).not.toMatch(/secret-(file-token|repo)/);
  });
});
