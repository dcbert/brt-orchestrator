import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GateSpec } from "@brt/protocol";
import { CaptureRefusedError, MAX_CHANGED_DURING, MAX_WALK_DEPTH, NestedRepositoryError, captureDiff, changedSince, findNestedGit, ignoredPaths } from "./diff.ts";
import { runGate } from "../gates/gates.ts";
import { sessionOptions } from "../session/sdk-driver.ts";
import { gitT, makeRepo, type GitFixture } from "../testing/test-support.ts";
import { GIT_ENV, withSafeGitConfig } from "./workspace.ts";

describe("a workspace with a planted nested repository", () => {
  let root: string;
  let repo: GitFixture;
  let clone: string;
  let marker: string;

  // A nested repo whose config runs a command as fsmonitor: git status in the outer repo would run it.
  const plant = (dir: string, gitdirFile: boolean) => {
    const nested = join(clone, dir);
    mkdirSync(nested, { recursive: true });
    const gitDir = gitdirFile ? join(nested, "realgit") : join(nested, ".git");
    gitT(root, "init", "-q", "--separate-git-dir", gitDir, join(root, "seed-nested"));
    rmSync(join(root, "seed-nested"), { recursive: true, force: true });
    if (gitdirFile) writeFileSync(join(nested, ".git"), "gitdir: ./realgit\n");
    writeFileSync(join(nested, "f"), "f\n");
    gitT(nested, "add", "f");
    gitT(nested, "commit", "-q", "-m", "nested");
    gitT(nested, "config", "core.fsmonitor", `touch ${marker}; false`);
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-nested-")));
    repo = makeRepo(root, { "a.txt": "a\n" });
    clone = repo.source;
    marker = join(root, "PWNED");
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const sessionEnv = () => sessionOptions({ cwd: clone, limits: {}, prompt: "x", workspace: { root: clone, protected: [] } }).env as NodeJS.ProcessEnv;
  const git = (env: NodeJS.ProcessEnv, ...args: string[]) => execFileSync("git", args, { cwd: clone, env, encoding: "utf8" });

  it.each([
    ["a .git directory", false],
    ["a gitdir file", true],
  ])("runs nothing planted when a session runs git status and git diff (%s)", (_name, gitdirFile) => {
    plant("vendor/sub", gitdirFile);
    gitT(clone, "add", "-A");
    expect(gitT(clone, "ls-files", "-s", "vendor/sub")).toMatch(/^160000 /);
    rmSync(marker, { force: true });

    git(sessionEnv(), "status");
    git(sessionEnv(), "diff", "--cached");
    git(sessionEnv(), "diff", "HEAD");
    expect(existsSync(marker)).toBe(false);

    git({ ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" }, "status");
    expect(existsSync(marker)).toBe(true);
  });

  it("gives gate commands and the runner's own git calls the same config", async () => {
    plant("sub", false);
    gitT(clone, "add", "-A");
    rmSync(marker, { force: true });
    const gate = GateSpec.parse({ id: "g", cmd: 'git status >/dev/null; echo "CI=$CI"' });
    const result = await runGate(gate, { clone, out_root: join(root, "out"), round: 1 });
    expect(result.output_tail).toBe("CI=1\n");
    git(GIT_ENV, "status");
    expect(existsSync(marker)).toBe(false);
  });

  it("ignores a planted replace ref: the captured diff still shows the file that the fake base holds", async () => {
    writeFileSync(join(clone, "hidden.txt"), "h\n");
    gitT(clone, "add", "-A");
    const tree = gitT(clone, "write-tree");
    const fake = gitT(clone, "-c", "user.name=x", "-c", "user.email=x@x", "commit-tree", tree, "-p", repo.base_sha, "-m", "fake");
    gitT(clone, "replace", repo.base_sha, fake);
    expect(gitT(clone, "diff", "--name-only", repo.base_sha, tree)).toBe("");
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(captured.files.map((f) => f.path)).toEqual(["hidden.txt"]);
    expect(withSafeGitConfig({}).GIT_NO_REPLACE_OBJECTS).toBe("1");
    expect(GIT_ENV.GIT_NO_REPLACE_OBJECTS).toBe("1");
  });

  it("appends to GIT_CONFIG entries already in the environment", () => {
    const env = withSafeGitConfig({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "x" });
    expect(env).toMatchObject({ GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_KEY_1: "core.fsmonitor", GIT_CONFIG_VALUE_1: "false" });
    expect(Number(env.GIT_CONFIG_COUNT)).toBeGreaterThan(2);
    expect(withSafeGitConfig(withSafeGitConfig({})).GIT_CONFIG_COUNT).toBe(String(2 * Number(withSafeGitConfig({}).GIT_CONFIG_COUNT)));
  });

  it.each([
    ["a .git directory", false],
    ["a gitdir file", true],
  ])("refuses to capture a round with a nested repository (%s) and stages nothing", async (_name, gitdirFile) => {
    plant("vendor/sub", gitdirFile);
    writeFileSync(join(clone, "b.txt"), "b\n");
    // A separate git directory is itself the layout of a bare repository.
    const at = gitdirFile ? "vendor/sub, vendor/sub/realgit" : "vendor/sub";
    await expect(captureDiff(clone, repo.base_sha, 1)).rejects.toThrow(
      new NestedRepositoryError(`the workspace holds a nested git repository at ${at}; the round cannot be captured`),
    );
    expect(gitT(clone, "diff", "--cached", "--name-only")).toBe("");
    expect(existsSync(join(clone, "vendor", "sub", "f"))).toBe(true);
    expect(findNestedGit(clone)).toEqual(gitdirFile ? ["vendor/sub/.git", "vendor/sub/realgit/HEAD"] : ["vendor/sub/.git"]);
  });

  it("refuses the layout of a bare repository, and git of a session or gate does not use it", async () => {
    const front = join(clone, "front");
    for (const dir of ["objects/x", "refs/x"]) mkdirSync(join(front, dir), { recursive: true });
    writeFileSync(join(front, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(front, "config"), `[core]\n\tbare = true\n\tfsmonitor = touch ${marker}; false\n`);
    writeFileSync(join(front, "objects", "x", "k"), "");
    writeFileSync(join(front, "refs", "x", "k"), "");
    expect(findNestedGit(clone)).toEqual(["front/HEAD"]);
    await expect(captureDiff(clone, repo.base_sha, 1)).rejects.toThrow(
      new NestedRepositoryError("the workspace holds a nested git repository at front; the round cannot be captured"),
    );
    const inFront = (env: NodeJS.ProcessEnv) => {
      try {
        return execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: front, env, encoding: "utf8", stdio: "pipe" }).trim();
      } catch (err) {
        return String((err as { stderr?: unknown }).stderr);
      }
    };
    expect(inFront({ ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" })).toBe(front);
    expect(inFront(sessionEnv())).toContain("safe.bareRepository");
    expect(inFront(GIT_ENV)).toContain("safe.bareRepository");
  });

  it("stops the walk at a depth limit with an error", () => {
    const deep = Array.from({ length: MAX_WALK_DEPTH + 1 }, () => "d").join("/");
    mkdirSync(join(clone, deep), { recursive: true });
    expect(() => findNestedGit(clone)).toThrow(CaptureRefusedError);
    expect(() => findNestedGit(clone)).toThrow(`the workspace is deeper than ${MAX_WALK_DEPTH} directories`);
  });

  it("walks ignored directories too", () => {
    writeFileSync(join(clone, ".gitignore"), "node_modules/\n");
    mkdirSync(join(clone, "node_modules", "dep", ".git"), { recursive: true });
    expect(findNestedGit(clone)).toEqual(["node_modules/dep/.git"]);
  });

  it("does not take a gitlink that only the index has", async () => {
    mkdirSync(join(clone, "lib"));
    gitT(clone, "update-index", "--add", "--cacheinfo", `160000,${repo.base_sha},lib`);
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(captured.files).toEqual([]);
    expect(gitT(clone, "ls-files", "-s")).not.toContain("160000");
  });

  it("returns the tree id of what it staged", async () => {
    writeFileSync(join(clone, "b.txt"), "b\n");
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(captured.tree).toBe(gitT(clone, "write-tree"));
    expect(gitT(clone, "ls-tree", "--name-only", must(captured.tree))).toBe("a.txt\nb.txt");
  });

  it("lists what changed after the capture without touching the index", async () => {
    writeFileSync(join(clone, "b.txt"), "b\n");
    const { tree } = await captureDiff(clone, repo.base_sha, 1);
    const scratch = join(root, "scratch");
    mkdirSync(scratch);
    expect(await changedSince(clone, must(tree), scratch)).toEqual([]);
    writeFileSync(join(clone, "snap.txt"), "s\n");
    writeFileSync(join(clone, "a.txt"), "changed\n");
    rmSync(join(clone, "b.txt"));
    expect(await changedSince(clone, must(tree), scratch)).toEqual(["a.txt", "b.txt", "snap.txt"]);
    expect(gitT(clone, "write-tree")).toBe(tree);
    expect(gitT(clone, "diff", "--cached", "--name-only", repo.base_sha)).toBe("b.txt");

    for (let i = 0; i < MAX_CHANGED_DURING + 5; i++) writeFileSync(join(clone, `n${i}.txt`), "x");
    expect(await changedSince(clone, must(tree), scratch)).toHaveLength(MAX_CHANGED_DURING);
  });
});

describe("change capture with submodules, repositories in dependencies and ignored files", () => {
  let root: string;
  let clone: string;
  let base: string;
  let scratch: string;

  // A base commit with the submodule `sub`, cloned without --recurse-submodules: `sub` is an empty folder.
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-capture-")));
    const library = makeRepo(root, { "lib.txt": "lib\n" }, "library");
    const app = makeRepo(root, { "a.txt": "a\n" }, "app");
    gitT(app.source, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library.origin, "sub");
    gitT(app.source, "commit", "-q", "-m", "submodule");
    clone = join(root, "clone");
    gitT(root, "clone", "-q", app.source, clone);
    base = gitT(clone, "rev-parse", "HEAD");
    scratch = join(root, "scratch");
    mkdirSync(scratch);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const write = (path: string, text: string) => {
    mkdirSync(join(clone, path, ".."), { recursive: true });
    writeFileSync(join(clone, path), text);
  };

  it("captures a run that leaves the folder of an uninitialised submodule empty", async () => {
    expect(gitT(clone, "ls-files", "-s", "sub")).toMatch(/^160000 /);
    write("b.txt", "b\n");
    const captured = await captureDiff(clone, base, 1);
    expect(captured.files.map((f) => f.path)).toEqual(["b.txt"]);
  });

  it("refuses a round with files in the folder of an uninitialised submodule, which git add -A does not see", async () => {
    write("sub/x.txt", "x\n");
    write("b.txt", "b\n");
    gitT(clone, "add", "-A");
    expect(gitT(clone, "diff", "--cached", "--name-only", base)).toBe("b.txt");
    gitT(clone, "reset", "-q");
    await expect(captureDiff(clone, base, 1)).rejects.toThrow(
      new CaptureRefusedError("the workspace has files in the folder of the submodule sub; git does not record them, so the round cannot be captured"),
    );
    expect(gitT(clone, "diff", "--cached", "--name-only")).toBe("");
  });

  it("captures a submodule folder that the change removes or replaces with a file", async () => {
    rmSync(join(clone, "sub"), { recursive: true });
    write("sub", "now a file\n");
    const captured = await captureDiff(clone, base, 1);
    expect(captured.files).toMatchObject([{ path: "sub", status: "modified" }]);
    expect(gitT(clone, "ls-tree", must(captured.tree), "sub")).toMatch(/^100644 blob /);
  });

  it("captures and lists a submodule folder whose parent folder the change replaces with a file", async () => {
    const commit = gitT(clone, "ls-files", "-s", "sub").split(" ")[1] as string;
    gitT(clone, "update-index", "--add", "--cacheinfo", `160000,${commit},lib/sub`);
    gitT(clone, "commit", "-q", "-m", "nested submodule");
    const withLib = gitT(clone, "rev-parse", "HEAD");
    mkdirSync(join(clone, "lib", "sub"), { recursive: true });
    rmSync(join(clone, "lib"), { recursive: true });
    write("lib", "now a file\n");
    const captured = await captureDiff(clone, withLib, 1);
    expect(captured.files.map((f) => [f.path, f.status])).toEqual([
      ["lib", "added"],
      ["lib/sub", "deleted"],
    ]);
    rmSync(join(clone, "lib"));
    mkdirSync(join(clone, "lib", "sub"), { recursive: true });
    const { tree } = await captureDiff(clone, withLib, 1);
    rmSync(join(clone, "lib"), { recursive: true });
    write("lib", "now a file\n");
    expect(await changedSince(clone, must(tree), scratch)).toEqual(["lib", "lib/sub"]);
  });

  it("lists the submodule folder in changed_during when a gate writes into it", async () => {
    write("b.txt", "b\n");
    const { tree } = await captureDiff(clone, base, 1);
    expect(await changedSince(clone, must(tree), scratch)).toEqual([]);
    write("sub/out/build.js", "x\n");
    expect(await changedSince(clone, must(tree), scratch)).toEqual(["sub"]);
  });

  it("refuses a submodule that a step initialised: its .git file points into the clone's git directory", async () => {
    gitT(clone, "submodule", "init", "-q");
    // A file:// URL, as from a remote: a local path would hard-link its objects, which the check of .git refuses first.
    gitT(clone, "config", "submodule.sub.url", `file://${gitT(clone, "config", "submodule.sub.url")}`);
    gitT(clone, "-c", "protocol.file.allow=always", "submodule", "update", "-q");
    expect(findNestedGit(clone)).toEqual(["sub/.git"]);
    await expect(captureDiff(clone, base, 1)).rejects.toThrow(new NestedRepositoryError("the workspace holds a nested git repository at sub; the round cannot be captured"));
  });

  it("refuses a submodule that a step initialised from a local path: its objects are hard links into the clone's .git", async () => {
    gitT(clone, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q");
    const capture = captureDiff(clone, base, 1);
    await expect(capture).rejects.toBeInstanceOf(CaptureRefusedError);
    await expect(capture).rejects.toThrow(/^\.git\/modules\/sub\/objects\/.* in the clone can lead a write of git out of the clone; the round cannot be captured$/);
    expect(gitT(clone, "diff", "--cached", "--name-only")).toBe("");
    expect(gitT(clone, "write-tree")).toBe(gitT(clone, "rev-parse", `${base}^{tree}`));
  });

  it("captures a round with a dependency that ships a .git directory in an ignored folder, without its files", async () => {
    write(".gitignore", "node_modules/\n");
    write("node_modules/dep/index.js", "module.exports = 1;\n");
    gitT(join(clone, "node_modules", "dep"), "init", "-q");
    gitT(join(clone, "node_modules", "dep"), "add", "-A");
    gitT(join(clone, "node_modules", "dep"), "commit", "-q", "-m", "dep");
    for (const dir of ["objects/x", "refs/x"]) mkdirSync(join(clone, "node_modules", "bare-like", dir), { recursive: true });
    write("node_modules/bare-like/HEAD", "ref: refs/heads/main\n");
    write("b.txt", "b\n");
    expect(findNestedGit(clone)).toEqual(["node_modules/bare-like/HEAD", "node_modules/dep/.git"]);
    const captured = await captureDiff(clone, base, 1);
    expect(captured.files.map((f) => f.path)).toEqual([".gitignore", "b.txt"]);
    expect(gitT(clone, "ls-tree", "-r", "--name-only", must(captured.tree))).not.toContain("node_modules");
  });

  it("refuses a .git file or link in an ignored folder: it can point outside the clone", async () => {
    const outside = join(root, "outside");
    gitT(root, "init", "-q", outside);
    write(".gitignore", "node_modules/\n");
    write("node_modules/a/.git", `gitdir: ${join(outside, ".git")}\n`);
    mkdirSync(join(clone, "node_modules", "b"), { recursive: true });
    symlinkSync(join(outside, ".git"), join(clone, "node_modules", "b", ".git"));
    await expect(captureDiff(clone, base, 1)).rejects.toThrow(
      new NestedRepositoryError("the workspace holds a nested git repository at node_modules/a, node_modules/b; the round cannot be captured"),
    );
  });

  it("refuses a repository in an ignored folder that holds a tracked file, or in an ignored submodule folder", async () => {
    write("vendor/dep/kept.txt", "k\n");
    gitT(clone, "add", "vendor/dep/kept.txt");
    gitT(clone, "commit", "-q", "-m", "vendor");
    const withVendor = gitT(clone, "rev-parse", "HEAD");
    write(".gitignore", "vendor/\nsub/\n");
    mkdirSync(join(clone, "vendor", "dep", ".git"));
    gitT(join(clone, "sub"), "init", "-q");
    await expect(captureDiff(clone, withVendor, 1)).rejects.toThrow(
      new NestedRepositoryError("the workspace holds a nested git repository at sub, vendor/dep; the round cannot be captured"),
    );
    expect(gitT(clone, "diff", "--cached", "--name-only")).toBe("");
  });

  it("refuses a repository in a folder that a later rule takes out of the ignore list", async () => {
    write(".gitignore", "node_modules/*\n!node_modules/dep\n");
    gitT(clone, "init", "-q", join(clone, "node_modules", "dep"));
    gitT(clone, "init", "-q", join(clone, "node_modules", "other"));
    expect(await ignoredPaths(clone, ["node_modules/dep", "node_modules/other"])).toEqual(new Set(["node_modules/other"]));
    await expect(captureDiff(clone, base, 1)).rejects.toThrow("nested git repository at node_modules/dep;");
  });

  it("does not list an ignored file that a gate changed (a known limit: ignored files are never captured)", async () => {
    write(".gitignore", "dist/\n");
    write("dist/out.js", "old\n");
    const { tree } = await captureDiff(clone, base, 1);
    write("dist/out.js", "changed by a gate\n");
    write("dist/new.js", "new\n");
    expect(await changedSince(clone, must(tree), scratch)).toEqual([]);
  });

  it("reads every folder name as a plain path: a bare repository at ':(top)node_modules/b' is refused", async () => {
    write(".gitignore", "node_modules/\n");
    const trap = join(clone, ":(top)node_modules", "b");
    for (const dir of ["objects/x", "refs/heads", "hooks"]) mkdirSync(join(trap, dir), { recursive: true });
    writeFileSync(join(trap, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(trap, "config"), "[core]\n\tbare = true\n");
    writeFileSync(join(trap, "hooks", "pre-commit"), "#!/bin/sh\n");
    mkdirSync(join(clone, "node_modules", "b"), { recursive: true });
    expect(await ignoredPaths(clone, [":(top)node_modules/b", "node_modules/b"])).toEqual(new Set(["node_modules/b"]));
    const capture = captureDiff(clone, base, 1);
    await expect(capture).rejects.toBeInstanceOf(NestedRepositoryError);
    await expect(capture).rejects.toThrow("nested git repository at :(top)node_modules/b;");
    expect(gitT(clone, "diff", "--cached", "--name-only")).toBe("");
  });

  it("accepts a repository in an ignored folder named ':' and refuses it when the folder is not ignored", async () => {
    gitT(clone, "init", "-q", join(clone, ":", "dep"));
    await expect(captureDiff(clone, base, 1)).rejects.toThrow(new NestedRepositoryError("the workspace holds a nested git repository at :/dep; the round cannot be captured"));
    write(".gitignore", ":/\n");
    expect(await ignoredPaths(clone, [":/dep"])).toEqual(new Set([":/dep"]));
    expect((await captureDiff(clone, base, 1)).files.map((f) => f.path)).toEqual([".gitignore"]);
  });

  it("refuses a repository deeper in an ignored submodule folder or below a tracked file's folder", async () => {
    write("vendor/dep/lib/kept.txt", "k\n");
    gitT(clone, "add", "vendor/dep/lib/kept.txt");
    gitT(clone, "commit", "-q", "-m", "vendor");
    const withVendor = gitT(clone, "rev-parse", "HEAD");
    write(".gitignore", "vendor/\nsub/\n");
    mkdirSync(join(clone, "vendor", "dep", ".git"));
    mkdirSync(join(clone, "sub", "deep", ".git"), { recursive: true });
    const capture = captureDiff(clone, withVendor, 1);
    await expect(capture).rejects.toBeInstanceOf(NestedRepositoryError);
    await expect(capture).rejects.toThrow("the workspace holds a nested git repository at sub/deep, vendor/dep; the round cannot be captured");
    expect(gitT(clone, "diff", "--cached", "--name-only")).toBe("");
  });

  it.skipIf(process.getuid?.() === 0)("refuses a round whose submodule folder cannot be listed", async () => {
    write("b.txt", "b\n");
    chmodSync(join(clone, "sub"), 0o000);
    try {
      const capture = captureDiff(clone, base, 1);
      await expect(capture).rejects.toBeInstanceOf(CaptureRefusedError);
      await expect(capture).rejects.toThrow("files in the folder of the submodule sub;");
    } finally {
      chmodSync(join(clone, "sub"), 0o755);
    }
    expect(gitT(clone, "diff", "--cached", "--name-only")).toBe("");
  });

  it("pins the known limit: a .gitignore that ignores itself hides a folder from the capture without a trace", async () => {
    write("hid/.gitignore", "*\n");
    write("hid/helper.js", "module.exports = () => true;\n");
    expect((await captureDiff(clone, base, 1)).files).toEqual([]);
  });

  it("judges submodules and tracked folders by the base, not by an index that the session staged", async () => {
    write("vendor/dep/kept.txt", "k\n");
    gitT(clone, "add", "vendor/dep/kept.txt");
    gitT(clone, "commit", "-q", "-m", "vendor");
    const withVendor = gitT(clone, "rev-parse", "HEAD");
    rmSync(join(clone, "sub"), { recursive: true });
    gitT(clone, "add", "-A");
    gitT(clone, "rm", "-q", "-r", "--cached", "vendor");
    expect(gitT(clone, "ls-files", "sub", "vendor")).toBe("");
    write("sub/x.txt", "x\n");
    write(".gitignore", "vendor/\n");
    mkdirSync(join(clone, "vendor", "dep", ".git"));
    expect(await ignoredPaths(clone, ["vendor/dep"])).toEqual(new Set(["vendor/dep"]));
    await expect(captureDiff(clone, withVendor, 1)).rejects.toThrow(
      new NestedRepositoryError("the workspace holds a nested git repository at vendor/dep; the round cannot be captured"),
    );
    rmSync(join(clone, "vendor", "dep", ".git"), { recursive: true });
    await expect(captureDiff(clone, withVendor, 1)).rejects.toThrow(
      new CaptureRefusedError("the workspace has files in the folder of the submodule sub; git does not record them, so the round cannot be captured"),
    );
  });

  it("asks check-ignore with the index built from the base, not with a .gitignore that only the session's index holds", async () => {
    for (const dir of ["objects/x", "refs/x"]) mkdirSync(join(clone, "dep", dir), { recursive: true });
    write("dep/HEAD", "ref: refs/heads/main\n");
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: clone, input: "dep/\n", encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
    gitT(clone, "update-index", "--add", "--cacheinfo", `100644,${blob},.gitignore`);
    gitT(clone, "update-index", "--skip-worktree", ".gitignore");
    expect(gitT(clone, "check-ignore", "./dep")).toBe("./dep");
    await expect(captureDiff(clone, base, 1)).rejects.toThrow(new NestedRepositoryError("the workspace holds a nested git repository at dep; the round cannot be captured"));
  });

  it("judges each clone of a workspace by its own ignore rules and submodules", async () => {
    const ws = join(root, "ws");
    mkdirSync(ws);
    writeFileSync(join(ws, ".gitignore"), "*\n");
    const first = join(ws, "first");
    const second = join(ws, "second");
    gitT(root, "clone", "-q", clone, first);
    gitT(root, "clone", "-q", clone, second);
    writeFileSync(join(first, ".gitignore"), "node_modules/\n");
    for (const dir of [first, second]) {
      mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
      gitT(join(dir, "node_modules", "dep"), "init", "-q");
    }
    writeFileSync(join(second, "sub", "x.txt"), "x\n");
    expect((await captureDiff(first, base, 1)).files.map((f) => f.path)).toEqual([".gitignore"]);
    await expect(captureDiff(second, base, 1)).rejects.toThrow("nested git repository at node_modules/dep;");
    rmSync(join(second, "node_modules"), { recursive: true });
    await expect(captureDiff(second, base, 1)).rejects.toThrow("files in the folder of the submodule sub;");
  });
});

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing");
  return value;
}
