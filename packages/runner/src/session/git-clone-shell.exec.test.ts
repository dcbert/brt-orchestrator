import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decideTool, type PolicyContext } from "./policy.ts";
import { policyContext } from "./sdk-driver.ts";

// A workspace run: the session starts in ws/, which is not a repository, and its clones are below it. `git -C` may
// name the top folder of a clone and nothing else. The allowed commands run with real git and may print nothing
// of the repository and the files outside the run.
const SECRET = "TOPSECRET_MARK";
const env = { PATH: process.env.PATH ?? "", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", TERM: "dumb", LC_ALL: "C" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, env, stdio: "ignore" });

function makeClone(dir: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", `base of ${dir.split("/").at(-1)}`);
}

describe("git -C in the clones of a workspace run", () => {
  let root: string;
  let ws: string;
  let api: string;
  let web: string;
  let outside: string;
  let ctx: PolicyContext;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-git-clone-")));
    ws = join(root, "runs", "r1", "ws");
    api = join(ws, "api");
    web = join(ws, "apps", "web");
    outside = join(root, "outside");
    makeClone(outside, { "secret.txt": `${SECRET}\n` });
    makeClone(api, { "src/a.ts": "a\n", "pat.txt": "one\n" });
    makeClone(web, { "index.ts": "web\n" });
    writeFileSync(join(api, "src", "a.ts"), "a changed\n");
    symlinkSync(join(outside, "secret.txt"), join(api, "lnk.txt"));
    mkdirSync(join(ws, "notes"));
    writeFileSync(join(ws, "CLAUDE.md"), "kit\n");
    symlinkSync(outside, join(ws, "link-out"));
    symlinkSync("../../../outside", join(ws, "rel-out"));
    symlinkSync(api, join(ws, "link-api"));
    ctx = policyContext({ cwd: ws, limits: {}, prompt: "x", run_dir: join(root, "runs", "r1"), git_clones: [api, web] });
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const decide = (command: string, at: PolicyContext = ctx) => decideTool("Bash", { command }, at);
  const run = (command: string, cwd = ws) => {
    const done = spawnSync("bash", ["-c", command], { cwd, env, encoding: "utf8" });
    return { status: done.status, output: done.stdout + done.stderr };
  };

  it("allows the commands that read in a clone, and they work from the top folder", () => {
    expect(run("git status").output).toContain("not a git repository");
    const expected: [string, string][] = [
      ["git -C api log --oneline -1", "base of api"],
      ["git -C api diff", "+a changed"],
      ["git -C api diff HEAD -- src/a.ts", "+a changed"],
      ["git -C api status --short", " M src/a.ts"],
      ["git -C apps/web log --format=%s -1", "base of web"],
      ["git -C ./apps/web/ status", "nothing to commit"],
      [`git -C ${api} show HEAD:pat.txt`, "one"],
      ["git -C 'api' ls-files", "src/a.ts"],
      ["git -C link-api rev-parse --show-toplevel", api],
      ["git -C api log -1 --format=%s | head -1 && git -C apps/web blame index.ts", "web"],
    ];
    for (const [command, output] of expected) {
      expect(decide(command), command).toEqual({ allow: true });
      const done = run(command);
      expect(done.status, command).toBe(0);
      expect(done.output, command).toContain(output);
      expect(done.output, command).not.toContain(SECRET);
    }
  });

  it.each([
    ["a path outside the run", `git -C ${"$outside"} log`, "outside the run directory"],
    ["the run directory above the clones", `git -C ${"$root"}/runs/r1 status`, "is not the top folder of a clone of this run"],
    ["a .. escape", "git -C ../../../outside log", 'has a ".." segment'],
    ["a .. escape through a clone", "git -C api/../../../../outside log", 'has a ".." segment'],
    ["a .. that comes back to a clone", "git -C notes/../api log", 'has a ".." segment'],
    ["a link that leads out", "git -C link-out log", "outside the run directory, or a link in it leads out"],
    ["a relative link that leads out", "git -C rel-out show HEAD:secret.txt", "outside the run directory, or a link in it leads out"],
    ["a home directory", "git -C ~ status", "home directory"],
    ["a folder of the workspace that is not a clone", "git -C notes status", "notes is not the top folder of a clone of this run"],
    ["the top folder", "git -C . status", "is not the top folder of a clone of this run"],
    ["a folder between the top and a clone", "git -C apps status", "is not the top folder of a clone of this run"],
    ["a folder inside a clone", "git -C api/src status", "is not the top folder of a clone of this run"],
    ["the .git folder of a clone", "git -C api/.git log", "is not the top folder of a clone of this run"],
    ["a file", "git -C CLAUDE.md status", "is not the top folder of a clone of this run"],
    ["a folder that does not exist", "git -C nothere status", "is not the top folder of a clone of this run"],
    ["an empty path", "git -C '' status", "git -C needs a directory"],
    ["a wildcard", "git -C ap* status", "unquoted wildcard"],
    ["no directory", "git -C", "git -C needs a directory"],
    ["no subcommand", "git -C api", "git -C api is not allowed; the word after git -C api must be one of: log, show"],
    ["a subcommand that writes", "git -C api commit -m x", "git -C api commit is not allowed"],
    ["git push", "git -C api push origin main", "git -C api push is not allowed"],
    ["git checkout", "git -C api checkout .", "git -C api checkout is not allowed"],
    ["git config", "git -C api config core.hooksPath hk", "git -C api config is not allowed"],
    ["an option that is not on the list", "git -C api diff --output=x.patch", "git diff --output is not allowed"],
    ["git diff --no-index", "git -C api diff --no-index lnk.txt pat.txt", "git diff --no-index is not allowed"],
    ["a file of the clone that is a link out", "git -C api blame lnk.txt", "git blame: the path lnk.txt is outside the run directory, or a link in it leads out"],
    ["two files of which one leads out", "git -C api diff lnk.txt pat.txt", "git diff: the path lnk.txt is outside the run directory"],
    ["a path with .. after the subcommand", "git -C api diff -- ../../../../outside/secret.txt", 'has a ".." segment'],
    ["-c after -C", "git -C api -c core.pager=x log", "git -C api -c is not allowed"],
    ["-c before -C", "git -c core.pager=x -C api log", "git -c is not allowed"],
    ["a second -C", "git -C api -C src log", "git -C api -C is not allowed"],
    ["a second -C that leaves", `git -C api -C ${"$outside"} log`, "git -C api -C is not allowed"],
    ["--git-dir after -C", `git -C api --git-dir=${"$outside"}/.git log`, "is not allowed"],
    ["--git-dir before -C", "git --git-dir=api/.git -C api log", "is not allowed"],
    ["--work-tree after -C", "git -C api --work-tree=. status", "git -C api --work-tree=. is not allowed"],
    ["--exec-path after -C", "git -C api --exec-path=/tmp/x status", "is not allowed"],
    ["--namespace after -C", "git -C api --namespace=x log", "is not allowed"],
    ["--config-env after -C", "git -C api --config-env=core.pager=X log", "is not allowed"],
    ["--no-pager after -C", "git -C api --no-pager log", "is not allowed"],
    ["-C in one word with its value", "git -Capi log", "git -Capi is not allowed"],
    ["--directory", "git --directory=api log", "is not allowed"],
    ["a variable before git", "GIT_DIR=api/.git git -C api log", "is not one of"],
    ["a second command", "git -C api log; rm -rf api", '";" outside quotes'],
  ])("denies %s", (_name, command, reason) => {
    const written = command.replace("$outside", outside).replace("$root", root);
    expect(decide(written)).toMatchObject({ allow: false, reason: expect.stringContaining(reason) });
  });

  it("has a workspace in which the denied forms do leak, so the checks above can fail", () => {
    expect(run("git -C link-out show HEAD:secret.txt").output).toContain(SECRET);
    expect(run("git -C api -C ../link-out show HEAD:secret.txt").output).toContain(SECRET);
    expect(run(`git -C api --git-dir=${outside}/.git show HEAD:secret.txt`).output).toContain(SECRET);
  });

  it("keeps the commands of the index out of git -C, also in an implement session", () => {
    const implement = policyContext({ cwd: ws, limits: {}, prompt: "x", run_dir: join(root, "runs", "r1"), workspace: { root: ws, protected: [], clones: [api, web] }, general_shell: true, git_clones: [api, web] });
    expect(implement.git_index).toBe(true);
    expect(decide("git -C api status", implement)).toEqual({ allow: true });
    for (const command of ["git -C api add -A", "git -C api restore src/a.ts", "git -C api stash"]) {
      expect(decide(command, implement), command).toMatchObject({ allow: false, reason: expect.stringContaining("must be one of: log, show, diff, status, ls-files, blame, rev-parse") });
    }
  });

  it("denies git -C in a session that has no clones", () => {
    const without = policyContext({ cwd: ws, limits: {}, prompt: "x", run_dir: join(root, "runs", "r1") });
    expect(decide("git -C api status", without)).toMatchObject({ allow: false, reason: expect.stringContaining("is not the top folder of a clone of this run") });
  });

  it("resolves the directory from where the shell is", () => {
    const moved = { ...ctx, shell_cwd: api };
    expect(decide("git -C api status", moved).allow).toBe(false);
    expect(decide("git -C ../apps/web status", moved).allow).toBe(false);
    expect(decide(`git -C ${web} status`, moved)).toEqual({ allow: true });
    expect(decide("git -C . status", moved)).toEqual({ allow: true });
    expect(decide("git -C src status", moved).allow).toBe(false);
  });

  it("allows the clone of a single-repo run and leaves plain git as it is", () => {
    const single = policyContext({ cwd: api, limits: {}, prompt: "x", run_dir: join(root, "runs", "r1"), git_clones: [api] });
    for (const command of ["git status", "git diff HEAD -- src/a.ts", `git -C ${api} log -1`, "git -C . status"]) expect(decide(command, single), command).toEqual({ allow: true });
    for (const command of ["git -C src status", "git -C '' status", `git -C ${web} status`, `git -C ${outside} log`, "git -C . add -A", "git blame lnk.txt"]) expect(decide(command, single).allow, command).toBe(false);
    const before = policyContext({ cwd: api, limits: {}, prompt: "x", run_dir: join(root, "runs", "r1") });
    for (const command of ["git status", "git diff HEAD -- src/a.ts", "git log -p -- lnk.txt", "git blame lnk.txt", "git -c a=b log", "git commit -m x"]) {
      expect(decide(command, single), command).toEqual(decide(command, before));
    }
  });

  it("takes a link inside one clone that points to another clone as that other clone", () => {
    symlinkSync(web, join(api, "to-web"));
    symlinkSync(join(outside, "secret.txt"), join(web, "lnk.txt"));
    try {
      expect(decide("git -C api/to-web status")).toEqual({ allow: true });
      expect(run("git -C api/to-web rev-parse --show-toplevel").output).toContain(web);
      expect(decide("git -C api/to-web blame index.ts")).toEqual({ allow: true });
      expect(decide("git -C api/to-web blame src/a.ts")).toEqual({ allow: true });
      expect(decide("git -C api/to-web blame lnk.txt")).toMatchObject({ allow: false, reason: expect.stringContaining("the path lnk.txt is outside the run directory") });
      expect(decide("git -C api/to-web/src status").allow).toBe(false);
    } finally {
      rmSync(join(api, "to-web"));
      rmSync(join(web, "lnk.txt"));
    }
  });

  it("asks about the git config of the clone that -C names", () => {
    git(api, "config", "blame.ignoreRevsFile", "lnk.txt");
    try {
      expect(run("git -C api blame pat.txt").output).toContain(SECRET);
      expect(decide("git -C api blame pat.txt")).toMatchObject({ allow: false, reason: expect.stringContaining("the git config key blame.ignorerevsfile names the file lnk.txt, which leads out of the run directory") });
      expect(decide("git -C apps/web blame index.ts")).toEqual({ allow: true });
    } finally {
      git(api, "config", "--unset-all", "blame.ignoreRevsFile");
    }
    expect(decide("git -C api blame pat.txt")).toEqual({ allow: true });
  });

  it("denies a clone folder that was replaced by a link out of the run", () => {
    renameSync(web, join(ws, "apps", "web-moved"));
    symlinkSync(outside, web);
    try {
      expect(decide("git -C apps/web log").allow).toBe(false);
      expect(decide("git -C apps/web-moved log").allow).toBe(false);
      const late = policyContext({ cwd: ws, limits: {}, prompt: "x", run_dir: join(root, "runs", "r1"), git_clones: [api, web] });
      expect(decide("git -C apps/web log", late)).toMatchObject({ allow: false, reason: expect.stringContaining("a link in it leads out") });
    } finally {
      rmSync(web);
      renameSync(join(ws, "apps", "web-moved"), web);
    }
    expect(decide("git -C apps/web log")).toEqual({ allow: true });
  });
});
