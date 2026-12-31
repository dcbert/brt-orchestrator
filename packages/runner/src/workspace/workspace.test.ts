import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BaseNotFetchedError,
  checkPathSegment,
  checkRemoteBranch,
  createWorkspaceManager,
  decodeUrlPart,
  excludeLine,
  git as workspaceGit,
  gitUrlEncode,
  hideUrlLogins,
  inlineImports,
  isInside,
  originLoginOf,
  pickDefaultBranch,
  planKitCopy,
  selectExpired,
  splitRemoteUrl,
  type GitOptions,
  type WorkspaceManager,
  cloneLocal,
} from "./workspace.ts";
import { filesHolding, hasGitHttpBackend, startGitHttp, type GitHttpServer } from "../testing/test-support.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();

function commit(repo: string, file: string, content: string, message: string): string {
  mkdirSync(join(repo, file, ".."), { recursive: true });
  writeFileSync(join(repo, file), content);
  git(repo, "add", file);
  git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

// Everything about a checkout that the runner must never change.
function fingerprint(repo: string) {
  return {
    status: git(repo, "status", "--porcelain", "--untracked-files=all"),
    refs: git(repo, "for-each-ref", "--format=%(refname) %(objectname)"),
    config: readFileSync(join(repo, ".git", "config"), "utf8"),
    worktrees: git(repo, "worktree", "list", "--porcelain"),
    head: readFileSync(join(repo, ".git", "HEAD"), "utf8"),
  };
}

describe("pure workspace rules", () => {
  it.each(["r1", "run-2026.12.13_a", "0f3c"])("accepts the path segment %s", (value) => {
    expect(checkPathSegment("run id", value)).toBeNull();
  });

  it.each(["", "..", ".", "a/b", "a\\b", "../x", "a..b", ".hidden", "-flag", "a b", "x".repeat(201), "ü"])("refuses the path segment %j", (value) => {
    expect(checkPathSegment("run id", value)).toMatch(/not safe for a path/);
  });

  it("tells inside from outside", () => {
    expect(isInside("/s/runs", "/s/runs/r1")).toBe(true);
    expect(isInside("/s/runs", "/s/runs")).toBe(false);
    expect(isInside("/s/runs", "/s/runs2/r1")).toBe(false);
    expect(isInside("/s/runs", "/s/other")).toBe(false);
    expect(isInside("/s/runs", "/s/runs/..x")).toBe(true);
  });

  it("picks origin/HEAD, then main, then master", () => {
    expect(pickDefaultBranch("refs/remotes/origin/trunk", new Set(["main"]))).toBe("trunk");
    expect(pickDefaultBranch(null, new Set(["master", "main"]))).toBe("main");
    expect(pickDefaultBranch(null, new Set(["master"]))).toBe("master");
    expect(pickDefaultBranch(null, new Set())).toBe("main");
  });

  it("copies only kit files the repo does not have", () => {
    const kit = [".claude/agents/a.md", ".claude/agents/b.md", ".claude/skills/s/SKILL.md"];
    expect(planKitCopy(kit, new Set([".claude/agents/a.md"]), new Set([".claude/skills/s/SKILL.md"]))).toEqual([".claude/agents/b.md"]);
  });

  it("writes an exclude line that matches exactly one path", () => {
    expect(excludeLine(".claude/agents/a.md")).toBe("/.claude/agents/a.md");
    expect(excludeLine(".claude/skills/x/[a]*?.md")).toBe("/.claude/skills/x/\\[a\\]\\*\\?.md");
    expect(excludeLine(".claude/skills/x/notes  ")).toBe("/.claude/skills/x/notes\\ \\ ");
    expect(excludeLine(".claude/skills/x/a b.md")).toBe("/.claude/skills/x/a b.md");
  });

  it("inlines one level of whole-line @imports", () => {
    const files: Record<string, string> = { "AGENTS.md": "# rules\n@nested.md\n", "nested.md": "deep\n" };
    const read = (name: string) => files[name] ?? null;
    expect(inlineImports("@AGENTS.md\nsee @AGENTS.md inline\n@missing.md\n@../x.md\n", read)).toBe(
      "# rules\n@nested.md\nsee @AGENTS.md inline\n@missing.md\n@../x.md\n",
    );
  });

  it("takes the user name and the password out of a remote URL, on any host", () => {
    expect(splitRemoteUrl("https://oauth2:glpat-secret@gitlab.example.com/group/repo.git")).toEqual({
      url: "https://gitlab.example.com/group/repo.git",
      username: "oauth2",
      password: "glpat-secret",
    });
    expect(splitRemoteUrl("https://ghp_token@github.com/o/r.git")).toEqual({ url: "https://github.com/o/r.git", username: "ghp_token" });
    expect(splitRemoteUrl("HTTP://u:p%40ss%3Aw@[::1]:8080/r.git?x=a#b")).toEqual({ url: "HTTP://[::1]:8080/r.git?x=a#b", username: "u", password: "p%40ss%3Aw" });
    expect(splitRemoteUrl("https://:only-token@host/r.git")).toEqual({ url: "https://host/r.git", password: "only-token" });
    expect(splitRemoteUrl("https://u:@host")).toEqual({ url: "https://host", username: "u", password: "" });
    expect(splitRemoteUrl("https://@host/r.git")).toEqual({ url: "https://host/r.git" });
    expect(splitRemoteUrl("ssh://git:secret@host:2222/o/r.git")).toEqual({ url: "ssh://git@host:2222/o/r.git", username: "git", password: "secret" });
    expect(splitRemoteUrl("ssh://:secret@host/o/r.git").url).toBe("ssh://host/o/r.git");
    expect(splitRemoteUrl("ftp://u:p@host/r.git").url).toBe("ftp://host/r.git");
    const unchanged = [
      "https://github.com/o/r.git",
      "ssh://git@host/o/r.git",
      "git@github.com:o/r.git",
      "/srv/git/user:pw@x/r.git",
      "../r.git",
      "file:///srv/my repos/r.git",
      "https://host/group/my repo.git",
      "git://host/a b.git",
      "https://host/@scope/r.git",
      "https://host:8443/@scope/r.git",
      "https://[::1]:8443/team@x/r.git",
      "ssh://git@host/~u/r@v2.git",
      "https://host/r.git?ref=a@b#c\\d",
    ];
    for (const same of unchanged) expect(splitRemoteUrl(same).url, same).toBe(same);
    expect(splitRemoteUrl("https://u:tok@host/@scope/my repo.git").url).toBe("https://host/@scope/my repo.git");
  });

  it("refuses a URL in which a login could stay, and does not print it", () => {
    const unreadable = [
      "https://u:p@ss-SECRET@host/r.git",
      "https://u:p/SECRET@host/r.git",
      "https://u:p?SECRET@host/r.git",
      "https://u:p#SECRET@host/r.git",
      "https://u:SECRET@host\\@other/r.git",
      "https://u:SECRET@ho st/r.git",
      "https://u:SECRET@host\nother/r.git",
      "https://u:SECRET@host?x/r.git",
      "ext::https://u:SECRET@host/r.git",
      "codecommit::https://u:SECRET@host/r.git",
    ];
    for (const url of unreadable) {
      expect(() => splitRemoteUrl(url), url).toThrow(/cannot clean of a login/);
      expect(() => originLoginOf(url), url).toThrow(/^(?!.*SECRET)/s);
    }
  });

  it("decodes a URL part as git does", () => {
    expect(decodeUrlPart("p%40ss%3Aw")).toBe("p@ss:w");
    expect(decodeUrlPart("100%sure%40x")).toBe("100%sure@x");
    expect(decodeUrlPart("a%2")).toBe("a%2");
    expect(decodeUrlPart("a%00b%C3%A9")).toBe("a%00bé");
    expect(gitUrlEncode(Buffer.from("tok!en*very(secret)'~-._ é"))).toBe("tok%21en%2Avery%28secret%29%27~-._%20%C3%A9");
  });

  it("makes a login only for an http origin URL that has one, and only for that URL", () => {
    expect(originLoginOf("https://github.com/o/r.git")).toBeNull();
    expect(originLoginOf("https://@github.com/o/r.git")).toBeNull();
    expect(originLoginOf("ssh://git:secret@host/o/r.git")).toBeNull();
    expect(originLoginOf("git@github.com:o/r.git")).toBeNull();
    expect(originLoginOf("https://oauth2:glpat-secret@gitlab.example.com:8443/group/repo.git")).toEqual({
      config: [["url.https://oauth2:glpat-secret@gitlab.example.com:8443/group/repo.git.insteadOf", "https://gitlab.example.com:8443/group/repo.git"]],
      secrets: ["glpat-secret", "oauth2@"],
    });
    expect(originLoginOf("https://ghp_token123@github.com/o/r.git")?.secrets).toEqual(["ghp_token123@", "ghp_token123"]);
    expect(originLoginOf("https://:100%sure%40x@host/r.git")?.secrets).toEqual(["100%25sure%40x", "100%sure%40x", "100%sure@x"]);
    expect(originLoginOf("https://:only-token@host/r.git")).toEqual({
      config: [
        ["url.https://:only-token@host/r.git.insteadOf", "https://host/r.git"],
        ["http.https://host/r.git.proactiveAuth", "basic"],
      ],
      secrets: ["only-token"],
    });
    expect(originLoginOf("https://:@host/r.git")?.config).toEqual([["url.https://:@host/r.git.insteadOf", "https://host/r.git"]]);
    expect(originLoginOf("https://tok!en*very(secret)@host/r.git")?.secrets).toContain("tok%21en%2Avery%28secret%29");
    expect(originLoginOf("https://tok%E9n-secret@host/r.git")?.secrets).toContain("tok%E9n-secret");
  });

  it("hides the login part of every URL in a text", () => {
    expect(hideUrlLogins("could not read Password for 'http://tok%21en@127.0.0.1:80': x; From https://a:b@host/p and ssh://git@h/r")).toBe(
      "could not read Password for 'http://***@127.0.0.1:80': x; From https://***@host/p and ssh://***@h/r",
    );
    expect(hideUrlLogins("https://host/team@x/r.git 'https://host' a@b")).toBe("https://host/team@x/r.git 'https://host' a@b");
  });

  it("expires old run directories without a live session", () => {
    const day = 86_400_000;
    const now = 100 * day;
    const entries = [
      { name: "old", mtimeMs: now - 8 * day },
      { name: "old-live", mtimeMs: now - 30 * day },
      { name: "new", mtimeMs: now - day },
    ];
    expect(selectExpired(entries, new Set(["old-live"]), 7 * day, now)).toEqual(["old"]);
  });
});

describe("workspace manager with real git repos", () => {
  let root: string;
  let upstream: string;
  let source: string;
  let kit: string;
  let stateDir: string;
  let logs: string[];
  let manager: WorkspaceManager;
  let upstreamHead: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-ws-")));
    upstream = join(root, "upstream.git");
    source = join(root, "checkouts", "solar");
    kit = join(root, "kit");
    stateDir = join(root, "state");
    logs = [];

    const seed = join(root, "seed");
    mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    commit(seed, "README.md", "hello\n", "first");
    commit(seed, ".claude/agents/repo-scout.md", "the repo's own scout\n", "own agent");
    git(root, "clone", "-q", "--bare", seed, upstream);

    git(root, "clone", "-q", upstream, source);
    // The user's state: an unpushed commit on a branch, a staged change, an edit and an untracked file.
    git(source, "switch", "-q", "-c", "feature/x");
    commit(source, "feature.txt", "unpushed\n", "local work");
    writeFileSync(join(source, "README.md"), "edited, not committed\n");
    writeFileSync(join(source, "untracked.txt"), "untracked\n");
    writeFileSync(join(source, "staged.txt"), "staged\n");
    git(source, "add", "staged.txt");

    // Upstream moves on after the user's last fetch.
    commit(seed, "upstream.txt", "new upstream\n", "upstream work");
    git(seed, "push", "-q", upstream, "main");
    upstreamHead = git(seed, "rev-parse", "HEAD");

    mkdirSync(join(kit, ".claude", "agents"), { recursive: true });
    mkdirSync(join(kit, ".claude", "skills", "ticket"), { recursive: true });
    writeFileSync(join(kit, ".claude", "agents", "repo-scout.md"), "workspace scout\n");
    writeFileSync(join(kit, ".claude", "agents", "reviewer.md"), "workspace reviewer\n");
    writeFileSync(join(kit, ".claude", "skills", "ticket", "SKILL.md"), "ticket skill\n");
    writeFileSync(join(kit, "AGENTS.md"), "# workspace rules\n");
    writeFileSync(join(kit, "CLAUDE.md"), "@AGENTS.md\n");

    manager = createWorkspaceManager({ state_dir: stateDir, kit_root: kit, log: (level, message) => logs.push(`${level}: ${message}`) });
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("refuses to clone a repo of a workspace run through a link that an earlier clone holds", async () => {
    const linked = join(root, "linked");
    mkdirSync(linked);
    git(linked, "init", "-q", "-b", "main");
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(linked, "l"));
    git(linked, "add", "l");
    git(linked, "commit", "-q", "-m", "link");
    git(root, "clone", "-q", "--bare", linked, join(root, "linked.git"));
    git(linked, "remote", "add", "origin", join(root, "linked.git"));
    git(linked, "fetch", "-q", "origin");
    await expect(
      manager.prepareRun("w1", [
        { alias: "a", source: linked, rel: "a" },
        { alias: "c", source, rel: "a/l/c" },
      ]),
    ).rejects.toThrow('repo "c" could not be cloned');
    expect(existsSync(join(outside, "c"))).toBe(false);
    expect(existsSync(join(stateDir, "runs", "w1"))).toBe(false);
  });

  it("clones the default branch from the real origin and leaves the user's checkout untouched", async () => {
    const before = fingerprint(source);
    const ws = await manager.prepare("r1", source);
    expect(fingerprint(source)).toEqual(before);

    expect(ws).toMatchObject({
      path: join(stateDir, "runs", "r1", "solar"),
      run_dir: join(stateDir, "runs", "r1"),
      repo: "solar",
      base_ref: "origin/main",
      base_sha: upstreamHead,
      fetched: true,
    });
    expect(git(ws.path, "rev-parse", "HEAD")).toBe(upstreamHead);
    expect(readFileSync(join(ws.path, ".git", "HEAD"), "utf8").trim()).toBe(upstreamHead);
  });

  it("copies none of the user's uncommitted or local work and keeps git status clean", async () => {
    const ws = await manager.prepare("r1", source);
    expect(readFileSync(join(ws.path, "README.md"), "utf8")).toBe("hello\n");
    for (const file of ["untracked.txt", "staged.txt", "feature.txt"]) expect(existsSync(join(ws.path, file))).toBe(false);
    expect(git(ws.path, "status", "--porcelain", "--untracked-files=all", "--ignored=no")).toBe("");
    expect(git(ws.path, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("");
    expect(git(ws.path, "for-each-ref", "--format=%(refname)", "refs/remotes")).toBe("refs/remotes/origin/HEAD\nrefs/remotes/origin/main");
    expect(git(ws.path, "remote", "get-url", "origin")).toBe(upstream);
    expect(git(ws.path, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(1);
  });

  it("never links the workspace into the source with a symlink or alternates", async () => {
    const ws = await manager.prepare("r1", source);
    expect(existsSync(join(ws.path, ".git", "objects", "info", "alternates"))).toBe(false);
    expect(statSync(join(ws.path, ".git")).isDirectory()).toBe(true);
    expect(execFileSync("find", [ws.path, "-type", "l"], { encoding: "utf8" })).toBe("");
  });

  it("copies the kit without overwriting what the repo tracks, and excludes every copied path", async () => {
    const ws = await manager.prepare("r1", source);
    expect(readFileSync(join(ws.path, ".claude", "agents", "repo-scout.md"), "utf8")).toBe("the repo's own scout\n");
    expect(readFileSync(join(ws.path, ".claude", "agents", "reviewer.md"), "utf8")).toBe("workspace reviewer\n");
    expect(readFileSync(join(ws.path, ".claude", "skills", "ticket", "SKILL.md"), "utf8")).toBe("ticket skill\n");
    expect(readFileSync(join(ws.run_dir, "AGENTS.md"), "utf8")).toBe("# workspace rules\n");
    expect(readFileSync(join(ws.run_dir, "CLAUDE.md"), "utf8")).toBe("# workspace rules\n");
    expect(ws.kit_files).toEqual([
      join(ws.path, ".claude", "agents", "reviewer.md"),
      join(ws.path, ".claude", "skills", "ticket", "SKILL.md"),
      join(ws.run_dir, "AGENTS.md"),
      join(ws.run_dir, "CLAUDE.md"),
    ]);
    const exclude = readFileSync(join(ws.path, ".git", "info", "exclude"), "utf8");
    expect(exclude).toContain("/.claude/agents/reviewer.md\n");
    expect(exclude).toContain("/.claude/skills/ticket/SKILL.md\n");
    expect(git(ws.path, "status", "--porcelain", "--untracked-files=all")).toBe("");
    git(ws.path, "add", "-A");
    expect(git(ws.path, "diff", "--cached", "--name-only")).toBe("");
  });

  it("falls back to the source's local copy of the branch when the remote cannot be reached", async () => {
    const localOriginMain = git(source, "rev-parse", "refs/remotes/origin/main");
    git(source, "remote", "set-url", "origin", join(root, "gone.git"));
    const before = fingerprint(source);
    const ws = await manager.prepare("r1", source);
    expect(fingerprint(source)).toEqual(before);
    expect(ws).toMatchObject({ base_ref: "origin/main", base_sha: localOriginMain, fetched: false });
    expect(ws.fetch_error).toMatch(/git fetch/);
    expect(localOriginMain).not.toBe(upstreamHead);
  });

  describe("a base that must be fetched", () => {
    it("stops when origin cannot be reached, removes the run directory and leaves the source untouched", async () => {
      git(source, "remote", "set-url", "origin", join(root, "gone.git"));
      const before = fingerprint(source);
      const err = await manager.prepare("r1", source, { branch: "feature/GH-7", require_fetched_base: true }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BaseNotFetchedError);
      expect((err as BaseNotFetchedError).failures).toEqual([{ base_ref: "origin/main", error: expect.stringMatching(/git fetch/) }]);
      expect((err as Error).message).toMatch(/^could not fetch origin\/main \(git fetch/);
      expect(existsSync(join(stateDir, "runs", "r1"))).toBe(false);
      expect(fingerprint(source)).toEqual(before);
    });

    it("stops when the default branch was deleted on the remote, although the source still has a local copy of it", async () => {
      git(upstream, "symbolic-ref", "HEAD", "refs/heads/other");
      git(upstream, "branch", "-q", "-D", "main");
      const err = await manager.prepare("r1", source, { require_fetched_base: true }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BaseNotFetchedError);
      expect((err as Error).message).toMatch(/could not fetch origin\/main .*(couldn't find remote ref|main)/);
      expect(existsSync(join(stateDir, "runs", "r1"))).toBe(false);
    });

    it("starts from the local copy when it is not required, and says so", async () => {
      git(upstream, "symbolic-ref", "HEAD", "refs/heads/other");
      git(upstream, "branch", "-q", "-D", "main");
      const ws = await manager.prepare("r1", source, { branch: "feature/GH-7" });
      expect(ws.fetched).toBe(false);
      expect(ws.fetch_error).toBeDefined();
    });

    it("prepares as before when the base is fetched", async () => {
      const ws = await manager.prepare("r1", source, { branch: "feature/GH-7", require_fetched_base: true });
      expect(ws).toMatchObject({ base_ref: "origin/main", base_sha: upstreamHead, fetched: true });
      expect(ws.fetch_error).toBeUndefined();
    });

    it("names every repo of a workspace run whose base cannot be fetched, and removes the run directory", async () => {
      const second = join(root, "checkouts", "web");
      const seed = join(root, "seed-web");
      mkdirSync(seed);
      git(seed, "init", "-q", "-b", "main");
      commit(seed, "web.txt", "web\n", "web");
      git(root, "clone", "-q", "--bare", seed, join(root, "web.git"));
      git(root, "clone", "-q", join(root, "web.git"), second);
      const third = join(root, "checkouts", "docs");
      git(root, "clone", "-q", join(root, "web.git"), third);
      git(source, "remote", "set-url", "origin", join(root, "gone.git"));
      git(third, "remote", "set-url", "origin", join(root, "gone-too.git"));
      const specs = [
        { alias: "api", source, rel: "api" },
        { alias: "web", source: second, rel: "web" },
        { alias: "docs", source: third, rel: "docs" },
      ];
      const err = await manager.prepareRun("w1", specs, { branch: "feature/GH-7", require_fetched_base: true }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BaseNotFetchedError);
      expect((err as BaseNotFetchedError).failures.map((f) => [f.repo, f.base_ref])).toEqual([
        ["api", "origin/main"],
        ["docs", "origin/main"],
      ]);
      expect((err as Error).message).toMatch(/of repo api .*; could not fetch origin\/main of repo docs/);
      expect(existsSync(join(stateDir, "runs", "w1"))).toBe(false);
      const ok = await manager.prepareRun("w2", [specs[1] as (typeof specs)[number]], { branch: "feature/GH-7", require_fetched_base: true });
      expect(ok.repos[0]).toMatchObject({ alias: "web", fetched: true });
    });

    it("still refuses a source that has no origin, with or without the requirement", async () => {
      const local = join(root, "checkouts", "local-only");
      mkdirSync(local);
      git(local, "init", "-q", "-b", "main");
      commit(local, "a.txt", "a\n", "a");
      await expect(manager.prepare("r1", local, { require_fetched_base: true })).rejects.toThrow(/has no "origin" remote/);
      await expect(manager.prepare("r2", local)).rejects.toThrow(/has no "origin" remote/);
    });
  });

  it("reports that the run branch is not on the remote", async () => {
    const ws = await manager.prepare("r1", source, { branch: "feature/GH-7" });
    expect(ws.remote_branch).toEqual({ found: false });
    expect(git(ws.path, "for-each-ref", "--format=%(refname)", "refs/remotes")).toBe("refs/remotes/origin/HEAD\nrefs/remotes/origin/main");
  });

  it("finds the run branch on the remote, fetches it for reading and still starts the run at the base", async () => {
    const other = join(root, "other");
    git(root, "clone", "-q", upstream, other);
    git(other, "switch", "-q", "-c", "feature/GH-7");
    const remoteSha = commit(other, "earlier.txt", "earlier work\n", "earlier work");
    git(other, "push", "-q", "origin", "feature/GH-7");
    const before = fingerprint(source);

    const ws = await manager.prepare("r1", source, { branch: "feature/GH-7" });

    expect(fingerprint(source)).toEqual(before);
    expect(ws.remote_branch).toEqual({ found: true, sha: remoteSha, fetched: true, fast_forward: false, ahead: 1 });
    expect(git(ws.path, "rev-parse", "refs/remotes/origin/feature/GH-7")).toBe(remoteSha);
    expect(git(ws.path, "rev-parse", "HEAD")).toBe(upstreamHead);
    expect(git(ws.path, "symbolic-ref", "HEAD")).toBe("refs/heads/feature/GH-7");
    expect(git(ws.path, "log", "--format=%s", "HEAD..origin/feature/GH-7")).toBe("earlier work");
  });

  it("checks the run branch in every repo of a workspace run", async () => {
    const other = join(root, "other");
    git(root, "clone", "-q", upstream, other);
    git(other, "switch", "-q", "-c", "feature/GH-7");
    const remoteSha = commit(other, "earlier.txt", "earlier work\n", "earlier work");
    git(other, "push", "-q", "origin", "feature/GH-7");
    const second = join(root, "checkouts", "web");
    const seed = join(root, "seed-web");
    mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    commit(seed, "web.txt", "web\n", "web");
    git(root, "clone", "-q", "--bare", seed, join(root, "web.git"));
    git(root, "clone", "-q", join(root, "web.git"), second);

    const run = await manager.prepareRun(
      "w1",
      [
        { alias: "api", source, rel: "api" },
        { alias: "web", source: second, rel: "web" },
      ],
      { branch: "feature/GH-7" },
    );

    expect(run.repos.map((repo) => [repo.alias, repo.remote_branch])).toEqual([
      ["api", { found: true, sha: remoteSha, fetched: true, fast_forward: false, ahead: 1 }],
      ["web", { found: false }],
    ]);
  });

  it("says that a run branch at the base or behind it moves forward with the push", async () => {
    const other = join(root, "other");
    git(root, "clone", "-q", upstream, other);
    git(other, "push", "-q", "origin", "main:feature/GH-7");
    const ws = await manager.prepare("r1", source, { branch: "feature/GH-7" });
    expect(ws.remote_branch).toEqual({ found: true, sha: upstreamHead, fetched: true, fast_forward: true, ahead: 0 });
    git(other, "push", "-q", "origin", "main~1:refs/heads/feature/GH-8");
    const behind = await manager.prepare("r2", source, { branch: "feature/GH-8" });
    expect(behind.remote_branch).toMatchObject({ found: true, fast_forward: true });
  });

  it("does not ask origin for the run branch when the fetch of the base failed, and does not stop the prepare", async () => {
    git(source, "remote", "set-url", "origin", join(root, "gone.git"));
    const ws = await manager.prepare("r1", source, { branch: "feature/GH-7" });
    expect(ws.fetched).toBe(false);
    expect(ws.remote_branch).toEqual({ found: false, error: "not checked: origin not reachable (the fetch of origin/main failed)" });
  });

  it("says why the run branch could not be checked", async () => {
    const ws = await manager.prepare("r1", source, { branch: "feature/GH-7" });
    git(ws.path, "remote", "set-url", "origin", join(root, "gone.git"));
    const check = await checkRemoteBranch(ws.path, "feature/GH-7", null, 5000);
    expect(check.found).toBe(false);
    expect(check.error).toMatch(/^could not look for feature\/GH-7 on origin: git ls-remote/);
  });

  describe("with a token in the origin URL of the source checkout", () => {
    const SECRET = "glpat-very-secret";
    let forge: GitHttpServer | undefined;

    const holders = (dir: string): string[] => filesHolding(dir, SECRET);
    const serve = async (options: Parameters<typeof startGitHttp>[0]): Promise<GitHttpServer> => (forge = await startGitHttp(options));

    afterEach(async () => {
      await forge?.close();
      forge = undefined;
    });

    it("keeps the token out of the clone and of the result when the forge has no such repo", async () => {
      const { host, seen } = await serve({});
      git(source, "remote", "set-url", "origin", `http://oauth2:${SECRET}@${host}/group/solar.git`);
      const before = fingerprint(source);
      const ws = await manager.prepare("run-token", source);

      expect(git(ws.path, "remote", "get-url", "origin")).toBe(`http://${host}/group/solar.git`);
      expect(git(ws.path, "remote", "get-url", "--push", "origin")).toBe(`http://${host}/group/solar.git`);
      expect(seen.map((line) => line.split(" ")[1])).toEqual([`oauth2:${SECRET}`]);
      expect(ws.fetched).toBe(false);
      expect(JSON.stringify(ws)).not.toContain(SECRET);
      expect(logs.join("\n")).not.toContain(SECRET);
      expect(holders(ws.run_dir)).toEqual([]);
      expect(fingerprint(source)).toEqual(before);
    });

    // What git itself sends for each form of the URL, and so what the runner must send too.
    it.each([
      ["a user name and a password", `oauth2:${SECRET}`, `oauth2:${SECRET}`],
      ["the token as the user name", SECRET, `${SECRET}:`],
      ["an empty user name", `:${SECRET}`, `:${SECRET}`],
      ["percent signs in the password", `oauth2:100%sure%40${SECRET}`, `oauth2:100%sure@${SECRET}`],
      ["a user name that git prints encoded", `tok!en*(${SECRET})`, `tok!en*(${SECRET}):`],
      ["a user name with a byte that is not UTF-8", `tok%E9${SECRET}`, null],
    ])("sends the same login as the source checkout for %s, and hides it when the forge refuses it", async (_form, userinfo, sent) => {
      const { host, seen } = await serve({ accept: "another:login" });
      git(source, "remote", "set-url", "origin", `http://${userinfo}@${host}/group/solar.git`);
      const ws = await manager.prepare("run-form", source);

      if (sent !== null) expect(seen[0]?.split(" ")[1]).toBe(sent);
      expect(seen.length).toBeGreaterThan(0);
      expect(ws.fetched).toBe(false);
      expect(ws.fetch_error).toMatch(/^git fetch: /);
      expect(ws.fetch_error).not.toMatch(/tok|%28|%E9/);
      expect(JSON.stringify(ws)).not.toContain(SECRET);
      expect(git(ws.path, "remote", "get-url", "origin")).toBe(`http://${host}/group/solar.git`);
      expect(holders(ws.run_dir)).toEqual([]);
    });

    it("sends no login to another host than the one of the origin URL", async () => {
      const { host, seen } = await serve({});
      git(source, "remote", "set-url", "origin", `http://oauth2:${SECRET}@${host}/group/solar.git`);
      const ws = await manager.prepare("run-token-2", source);
      seen.length = 0;
      const other = host.replace("127.0.0.1", "localhost");
      const login = originLoginOf(git(source, "remote", "get-url", "origin"));
      await expect(workspaceGit(["ls-remote", `http://${other}/group/solar.git`], { cwd: ws.path, ...login })).rejects.toThrow();
      expect(seen).toEqual([]);
    });

    it("prepares from a URL with a space and an @ in its path", async () => {
      const spaced = join(root, "my repos", "r@v2.git");
      mkdirSync(join(root, "my repos"));
      git(root, "clone", "-q", "--bare", upstream, spaced);
      git(source, "remote", "set-url", "origin", `file://${spaced}`);
      const ws = await manager.prepare("run-space", source);
      expect(ws).toMatchObject({ fetched: true, base_sha: upstreamHead });
      expect(git(ws.path, "remote", "get-url", "origin")).toBe(`file://${spaced}`);
    });

    it("does not prepare a run when the URL has a form that could keep the token", async () => {
      git(source, "remote", "set-url", "origin", `https://oauth2:p/${SECRET}@forge.invalid/group/solar.git`);
      const error = await manager.prepare("run-odd", source).then(
        () => null,
        (err: Error) => err,
      );
      expect(error?.message).toMatch(/cannot clean of a login/);
      expect(error?.message).not.toContain(SECRET);
      expect(existsSync(join(manager.runs_dir, "run-odd"))).toBe(false);
    });

    it.skipIf(!hasGitHttpBackend())("fetches and pushes for real with the login (skipped when git http-backend is not installed)", async () => {
      for (const [form, userinfo, sent] of [
        ["pair", `oauth2:${SECRET}`, `oauth2:${SECRET}`],
        ["user-only", SECRET, `${SECRET}:`],
        ["empty-user", `:${SECRET}`, `:${SECRET}`],
      ] as const) {
        git(upstream, "config", "http.receivepack", "true");
        const { host } = await serve({ accept: sent, project_root: root });
        git(source, "remote", "set-url", "origin", `http://${userinfo}@${host}/upstream.git`);
        const ws = await manager.prepare(`run-real-${form}`, source, { branch: `fix/${form}` });
        expect(ws, form).toMatchObject({ fetched: true, base_sha: upstreamHead });
        expect(ws.fetch_error, form).toBeUndefined();

        git(ws.path, "commit", "-q", "--allow-empty", "-m", "work");
        const head = git(ws.path, "rev-parse", "HEAD");
        const push = ["push", "--no-verify", "origin", `${head}:refs/heads/fix/${form}`];
        const refused = await workspaceGit(push, { cwd: ws.path }).then(
          () => null,
          (err: Error) => err,
        );
        expect(refused?.message, form).toMatch(/^git push: /);
        expect(git(upstream, "for-each-ref", "--format=%(refname)", "refs/heads/fix"), form).not.toContain(form);
        await workspaceGit(push, { cwd: ws.path, ...originLoginOf(git(source, "remote", "get-url", "origin")) });
        expect(git(upstream, "rev-parse", `refs/heads/fix/${form}`), form).toBe(head);

        expect(holders(ws.run_dir), form).toEqual([]);
        expect(git(ws.path, "remote", "-v"), form).toBe(`origin\thttp://${host}/upstream.git (fetch)\norigin\thttp://${host}/upstream.git (push)`);
        expect(JSON.stringify(ws) + logs.join("\n"), form).not.toContain(SECRET);
        await forge?.close();
        forge = undefined;
      }
    });
  });

  it("uses origin/HEAD of the source for the default branch", async () => {
    const seed = join(root, "seed");
    git(seed, "switch", "-q", "-c", "trunk");
    const trunk = commit(seed, "trunk.txt", "t\n", "trunk work");
    git(seed, "push", "-q", upstream, "trunk");
    git(source, "fetch", "-q", "origin");
    git(source, "remote", "set-head", "origin", "trunk");
    const ws = await manager.prepare("r1", source);
    expect(ws).toMatchObject({ base_ref: "origin/trunk", base_sha: trunk, fetched: true });
  });

  it("refuses unsafe ids, a second prepare of the same run, and a source that is not a checkout", async () => {
    await expect(manager.prepare("../escape", source)).rejects.toThrow(/not safe for a path/);
    await expect(manager.prepare("a/b", source)).rejects.toThrow(/not safe for a path/);
    await manager.prepare("r1", source);
    await expect(manager.prepare("r1", source)).rejects.toThrow(/already exists/);
    mkdirSync(join(root, "plain"));
    await expect(manager.prepare("r2", join(root, "plain"))).rejects.toThrow(/not the top of a git checkout/);
    const bad = join(root, "bad name");
    mkdirSync(bad);
    await expect(manager.prepare("r3", bad)).rejects.toThrow(/repo directory name/);
    expect(existsSync(join(stateDir, "runs", "r2"))).toBe(false);
  });

  it("removes the run directory it created when the preparation fails", async () => {
    git(source, "remote", "set-url", "origin", join(root, "gone.git"));
    git(source, "update-ref", "-d", "refs/remotes/origin/main");
    git(source, "update-ref", "-d", "refs/remotes/origin/HEAD");
    await expect(manager.prepare("r1", source)).rejects.toThrow(/no base/);
    expect(existsSync(join(stateDir, "runs", "r1"))).toBe(false);
  });

  it("removes a run directory and logs it first", async () => {
    const ws = await manager.prepare("r1", source);
    expect(manager.remove("r1", "run stopped")).toBe(true);
    expect(existsSync(ws.run_dir)).toBe(false);
    expect(logs).toContain(`info: removing run directory ${ws.run_dir} (run stopped)`);
    expect(manager.remove("r1", "again")).toBe(false);
  });

  it("tells the runner the folder of a run it removed, so the run's proxy socket closes", async () => {
    const removed: string[] = [];
    const told = createWorkspaceManager({ state_dir: stateDir, kit_root: kit, log: () => undefined, on_removed: (runDir) => removed.push(runDir) });
    const ws = await told.prepare("r1", source);
    expect(told.remove("r1", "run stopped")).toBe(true);
    expect(removed).toEqual([ws.run_dir]);
    expect(told.remove("r1", "again")).toBe(false);
    expect(removed).toEqual([ws.run_dir]);
  });

  it("passes the run id to the log when it removes a run directory", async () => {
    const ids: (string | undefined)[] = [];
    const logged = createWorkspaceManager({ state_dir: stateDir, kit_root: kit, log: (_level, _message, runId) => ids.push(runId) });
    await logged.prepare("r1", source);
    expect(logged.remove("r1", "run stopped")).toBe(true);
    expect(ids).toContain("r1");
  });

  it("removes a run directory in which a command left folders it cannot list or write", async () => {
    const ws = await manager.prepare("r1", source);
    const cache = join(ws.path, "node_modules", ".cache");
    mkdirSync(join(cache, "inner"), { recursive: true });
    writeFileSync(join(cache, "inner", "f"), "x");
    chmodSync(join(cache, "inner"), 0o500);
    chmodSync(cache, 0);
    expect(manager.remove("r1", "run stopped")).toBe(true);
    expect(existsSync(ws.run_dir)).toBe(false);
  });

  it("never removes anything outside the runs directory", () => {
    const outside = join(root, "precious");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "keep\n");
    symlinkSync(outside, join(stateDir, "runs", "link"));
    expect(manager.remove("link", "test")).toBe(false);
    expect(manager.remove("..", "test")).toBe(false);
    expect(manager.remove("../precious", "test")).toBe(false);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep\n");
    expect(logs.filter((l) => l.startsWith("error: not removing"))).toHaveLength(3);
  });

  it("removes a run directory without blocking, also one with a folder that has no rights", async () => {
    const runs = join(root, "state-async");
    const removed: string[] = [];
    const manager = createWorkspaceManager({ state_dir: runs, kit_root: null, log: () => {}, on_removed: (dir) => removed.push(dir) });
    const dir = join(manager.runs_dir, "r1");
    mkdirSync(join(dir, "locked", "deep"), { recursive: true });
    chmodSync(join(dir, "locked"), 0o000);
    const done = manager.removeAsync("r1", "test");
    expect(existsSync(dir)).toBe(true);
    expect(await done).toBe(true);
    expect(existsSync(dir)).toBe(false);
    expect(removed).toEqual([dir]);
    expect(await manager.removeAsync("r1", "again")).toBe(false);
    expect(await manager.removeAsync("../precious", "test")).toBe(false);
  });

  it("sweeps run directories older than the TTL, but not live ones or new ones", () => {
    const runs = join(stateDir, "runs");
    const old = Date.now() / 1000 - 8 * 86_400;
    for (const name of ["old", "old-live", "new"]) mkdirSync(join(runs, name, "repo"), { recursive: true });
    utimesSync(join(runs, "old"), old, old);
    utimesSync(join(runs, "old-live"), old, old);
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(runs, "old-link"));
    const removed = manager.sweep(new Set(["old-live"]), 7 * 86_400_000);
    expect(removed).toEqual(["old"]);
    expect(existsSync(join(runs, "old"))).toBe(false);
    expect(existsSync(join(runs, "old-live"))).toBe(true);
    expect(existsSync(join(runs, "new"))).toBe(true);
    expect(existsSync(outside)).toBe(true);
  });

  it("keeps a run directory of the doctor for a day, even with a shorter TTL", () => {
    const runs = join(stateDir, "runs");
    const hours = (n: number) => Date.now() / 1000 - n * 3_600;
    for (const [name, at] of [["doctor-young", hours(2)], ["doctor-old", hours(25)], ["r-young", hours(2)]] as const) {
      mkdirSync(join(runs, name));
      utimesSync(join(runs, name), at, at);
    }
    expect(manager.sweep(new Set(), 3_600_000).sort()).toEqual(["doctor-old", "r-young"]);
    expect(existsSync(join(runs, "doctor-young"))).toBe(true);
  });

  it("restarts the retention clock when a run is touched", () => {
    const runs = join(stateDir, "runs");
    mkdirSync(join(runs, "r1"));
    const old = Date.now() / 1000 - 8 * 86_400;
    utimesSync(join(runs, "r1"), old, old);
    manager.touch("r1");
    expect(manager.sweep(new Set(), 7 * 86_400_000)).toEqual([]);
  });
});

describe("cloneLocal", () => {
  it("retries with --no-hardlinks in a clean folder after a cross-device error", async () => {
    const root = mkdtempSync(join(tmpdir(), "brt-clone-"));
    const clone = join(root, "clone");
    const calls: string[][] = [];
    const seen: boolean[] = [];
    const envs: unknown[] = [];
    try {
      await cloneLocal("/src", clone, root, async (args, options) => {
        calls.push(args);
        envs.push(options.env);
        seen.push(existsSync(clone));
        if (calls.length === 1) {
          mkdirSync(clone);
          throw new Error("git clone: fatal: failed to create link '/x': Invalid cross-device link");
        }
        return "";
      });
      expect(calls).toHaveLength(2);
      expect(calls[0]).not.toContain("--no-hardlinks");
      expect(calls[1]).toContain("--no-hardlinks");
      expect(envs[0]).toEqual({ LC_ALL: "C" });
      expect(seen).toEqual([false, false]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not retry on a path that contains exdev", async () => {
    let count = 0;
    await expect(
      cloneLocal("/srv/exdev", "/nowhere/clone", "/", async () => {
        count++;
        throw new Error("git clone: fatal: repository '/srv/exdev' does not exist");
      }),
    ).rejects.toThrow(/does not exist/);
    expect(count).toBe(1);
  });

  it("does not retry on another error", async () => {
    let count = 0;
    await expect(
      cloneLocal("/src", "/nowhere/clone", "/", async () => {
        count++;
        throw new Error("git clone: fatal: repository '/src' does not exist");
      }),
    ).rejects.toThrow(/does not exist/);
    expect(count).toBe(1);
  });
});

describe("git with an abort signal", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "brt-git-group-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("kills the helpers git started too, so nothing is written after the call failed", async () => {
    const stop = new AbortController();
    const file = join(dir, "ticks");
    const call = workspaceGit(["-c", `alias.tick=!while :; do echo x >>'${file}'; sleep 0.02; done`, "tick"], { cwd: dir, signal: stop.signal });
    const failed = expect(call).rejects.toThrow("the work was stopped");
    while (!existsSync(file)) await new Promise((resolve) => setTimeout(resolve, 5));
    stop.abort();
    await failed;
    const size = statSync(file).size;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(statSync(file).size).toBe(size);
    await expect(workspaceGit(["version"], { cwd: dir, signal: stop.signal })).rejects.toThrow("not run");
  });

  it("gives the same output and errors as a call without a signal", async () => {
    const signal = new AbortController().signal;
    expect(await workspaceGit(["version"], { cwd: dir, signal })).toBe(await workspaceGit(["version"], { cwd: dir }));
    const failure = (options: GitOptions) => workspaceGit(["rev-parse", "--verify", "nope"], options).then(() => "", (err: Error) => err.message);
    expect(await failure({ cwd: dir, signal })).toBe(await failure({ cwd: dir }));
    await expect(workspaceGit(["version"], { cwd: join(dir, "missing"), signal })).rejects.toThrow("ENOENT");
    await expect(workspaceGit(["-c", "alias.wait=!sleep 30", "wait"], { cwd: dir, signal, timeoutMs: 100 })).rejects.toThrow("timed out after 100 ms");
  });
});
