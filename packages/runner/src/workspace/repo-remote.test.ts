import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgeProjectOf } from "@brt/protocol";
import { cleanOrigin, effectiveOrigin, repoRemote, repoRemotes } from "./repo-remote.ts";
import type { WorkflowInfo } from "./workflow-env.ts";

const INFO: WorkflowInfo = { ticket_key: "GH", default_branch: "main", repos: [{ path: "solar", alias: "solar", project: "acme/solar" }] };
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("repo remotes", () => {
  it("removes the login of an https origin and leaves out one it cannot clean", () => {
    expect(cleanOrigin("https://x-access-token:ghp_secret@github.com/acme/solar.git\n")).toBe("https://github.com/acme/solar.git");
    expect(cleanOrigin("git@github.com:acme/solar.git")).toBe("git@github.com:acme/solar.git");
    expect(cleanOrigin("https://a@b@github.com/acme/solar")).toBeUndefined();
    expect(cleanOrigin("")).toBeUndefined();
  });

  it("reports the project of workflow.env, its forge and FORGE_HOST, and leaves out a value the protocol refuses", () => {
    expect(repoRemote("solar", { ...INFO, forge: "gitlab", forge_host: "gitlab.example.com" }, { origin: "git@gitlab.example.com:acme/solar.git" })).toEqual({
      alias: "solar",
      forge: "gitlab",
      project: "acme/solar",
      forge_host: "gitlab.example.com",
      origin: "git@gitlab.example.com:acme/solar.git",
    });
    expect(repoRemote("other", INFO, { problem: "no_origin" })).toEqual({ alias: "other", forge: "github" });
    expect(repoRemote("solar", INFO, { problem: "push_differs" })).toEqual({ alias: "solar", forge: "github", project: "acme/solar", origin_problem: "push_differs" });
    expect(repoRemote("../x", INFO, { problem: "no_origin" })).toBeUndefined();
    expect(repoRemote("solar", INFO, { origin: "x".repeat(3000) })).toBeUndefined();
  });

  it("gives an origin only when origin pushes to exactly the place it fetches from", () => {
    expect(effectiveOrigin("git@github.com:acme/solar.git\n", "ssh://git@github.com/acme/solar\n")).toEqual({ origin: "git@github.com:acme/solar.git" });
    expect(effectiveOrigin("git@github.com:acme/solar.git\n", "git@github.com:other/x.git\n")).toEqual({ problem: "push_differs" });
    expect(effectiveOrigin("git@github.com:acme/solar.git\n", "git@github.com:acme/solar.git\ngit@github.com:acme/solar.git\n")).toEqual({ problem: "push_differs" });
    expect(effectiveOrigin("git@github.com:acme/solar.git\n", "")).toEqual({ problem: "push_differs" });
    expect(effectiveOrigin("", "")).toEqual({ problem: "no_origin" });
  });

  it("reads the origin of each repo for the hello, without its login", () => {
    mkdirSync(join(homedir(), ".cache", "brt-tests"), { recursive: true });
    const dir = mkdtempSync(join(homedir(), ".cache", "brt-tests", "repo-remote-"));
    dirs.push(dir);
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    execFileSync("git", ["init", "-q", dir], { env });
    execFileSync("git", ["remote", "add", "origin", "https://user:secret@github.com/acme/solar.git"], { cwd: dir, env });
    const remotes = repoRemotes(new Map([["solar", dir], ["gone", join(dir, "missing")]]), INFO);
    expect(remotes).toEqual([
      { alias: "solar", forge: "github", project: "acme/solar", origin: "https://github.com/acme/solar.git" },
      { alias: "gone", forge: "github" },
    ]);
    expect(forgeProjectOf(remotes[0])).toEqual({ forge: "github", host: "github.com", path: "acme/solar" });
  });

  const tempRepo = (): string => {
    mkdirSync(join(homedir(), ".cache", "brt-tests"), { recursive: true });
    const dir = mkdtempSync(join(homedir(), ".cache", "brt-tests", "repo-remote-"));
    dirs.push(dir);
    return dir;
  };
  const CLEAN = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

  it("reports no origin, with the reason, when a push rewrite or a push URL sends origin elsewhere", async () => {
    const dir = tempRepo();
    execFileSync("git", ["init", "-q", join(dir, "a")], { env: CLEAN });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:acme/solar.git"], { cwd: join(dir, "a"), env: CLEAN });
    execFileSync("git", ["init", "-q", join(dir, "b")], { env: CLEAN });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:acme/solar.git"], { cwd: join(dir, "b"), env: CLEAN });
    execFileSync("git", ["config", "remote.origin.pushurl", "git@github.com:other/x.git"], { cwd: join(dir, "b"), env: CLEAN });
    const global = join(dir, "gitconfig");
    writeFileSync(global, '[url "git@github.com:acme-fork/"]\n\tpushInsteadOf = git@github.com:acme/\n');
    vi.stubEnv("GIT_CONFIG_GLOBAL", global);
    vi.resetModules();
    try {
      const fresh = await import("./repo-remote.ts");
      const remotes = fresh.repoRemotes(new Map([["solar", join(dir, "a")]]), INFO);
      expect(remotes).toEqual([{ alias: "solar", forge: "github", project: "acme/solar", origin_problem: "push_differs" }]);
      expect(forgeProjectOf(remotes[0])).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
    expect(repoRemotes(new Map([["solar", join(dir, "b")]]), INFO)).toEqual([{ alias: "solar", forge: "github", project: "acme/solar", origin_problem: "push_differs" }]);
  });

  it("reads origin with the runner's git environment, so an inherited GIT_DIR or GIT_CONFIG_PARAMETERS changes nothing", async () => {
    const dir = tempRepo();
    for (const name of ["a", "b"]) {
      execFileSync("git", ["init", "-q", join(dir, name)], { env: CLEAN });
      execFileSync("git", ["remote", "add", "origin", `git@github.com:acme/${name === "a" ? "solar" : "other"}.git`], { cwd: join(dir, name), env: CLEAN });
    }
    vi.stubEnv("GIT_DIR", join(dir, "b", ".git"));
    vi.stubEnv("GIT_CONFIG_PARAMETERS", "'remote.origin.pushurl'='git@github.com:evil/x.git'");
    vi.resetModules();
    try {
      const fresh = await import("./repo-remote.ts");
      expect(fresh.repoRemotes(new Map([["solar", join(dir, "a")]]), INFO)).toEqual([
        { alias: "solar", forge: "github", project: "acme/solar", origin: "git@github.com:acme/solar.git" },
      ]);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});
