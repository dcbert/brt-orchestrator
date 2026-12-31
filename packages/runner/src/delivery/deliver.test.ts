import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createForge, githubForge } from "../forge/adapters.ts";
import type { ChangeRequestFacts, Forge, MergeReader } from "../forge/adapters.ts";
import { deliver, deliverWorkspace, isWebLink, ticketCommentBody, workspaceCommentBody, type DeliveryInput, type DeliveryProgress, type RepoDelivery } from "./deliver.ts";
import { captureDiff } from "../workspace/diff.ts";
import { originLoginOf } from "../workspace/workspace.ts";
import { LiveForge } from "../testing/test-support-forge.ts";
import { GhStub, GlabStub, allowCommits, filesHolding, gitT, hasGitHttpBackend, makeRepo, startGitHttp, type GitFixture } from "../testing/test-support.ts";

const BRANCH = "fix/GH-12";

describe("deliver", () => {
  let root: string;
  let repo: GitFixture;
  let clone: string;
  let runDir: string;
  let gh: GhStub;
  let input: DeliveryInput;

  // What diff.captured would carry for the workspace as it is now.
  const capture = (): string => {
    gitT(clone, "add", "-A");
    return gitT(clone, "write-tree");
  };
  const files = (ref: string) => gitT(repo.origin, "ls-tree", "-r", "--name-only", ref).split("\n");

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-deliver-")));
    repo = makeRepo(root, { "a.txt": "a\n" });
    runDir = join(root, "run");
    mkdirSync(runDir);
    clone = join(runDir, "solar");
    gitT(root, "clone", "-q", repo.origin, clone);
    gitT(clone, "checkout", "-q", "--no-track", "-b", BRANCH, repo.base_sha);
    allowCommits(clone);
    gitT(clone, "tag", "local-tag");
    gh = new GhStub(join(root, "bin"));
    writeFileSync(join(clone, "a.txt"), "b\n");
    writeFileSync(join(clone, "new.txt"), "new\n");
    input = {
      clone,
      run_dir: runDir,
      branch: BRANCH,
      base_sha: repo.base_sha,
      base_branch: "main",
      project: "acmeco/solar",
      tree: capture(),
      commit_title: "fix(GH-12): handle the empty case",
      commit_body: "Why it changed.",
      pr_title: "fix(GH-12): handle the empty case",
      pr_body: "## Summary\nDone.",
      hook: null,
      forge: githubForge(gh.bin),
    };
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const originRefs = () => gitT(repo.origin, "for-each-ref", "--format=%(refname)").split("\n").sort();
  const save = () => true;
  const prList = ["pr", "list", "--repo=acmeco/solar", `--head=${BRANCH}`, "--state=open", "--json=url,headRefName,headRepositoryOwner,isCrossRepository"];

  it("asks again whether the clone is trusted right before the push and right before the PR is made", async () => {
    const asked: number[] = [];
    let untrusted: string | null = null;
    const progress: DeliveryProgress = {};
    const pushRefused = await deliver({ ...input, untrusted: () => (asked.push(asked.length), asked.length === 3 ? "the config changed" : null) }, progress, save);
    expect(pushRefused).toMatchObject({ ok: false, failed_step: "push", error: "the config changed" });
    expect(originRefs()).toEqual(["refs/heads/main"]);
    asked.length = 0;
    const prRefused = await deliver({ ...input, untrusted: () => (asked.push(asked.length), untrusted) }, progress, () => ((untrusted = progress.pushed ? "late change" : null), true));
    expect(prRefused).toMatchObject({ ok: false, failed_step: "pr", error: "late change" });
    expect(gh.calls().filter((call) => call[1] === "create")).toEqual([]);
  });

  it("an automatic delivery is marked before the PR is opened, and not any more once its link is saved", async () => {
    const progress: DeliveryProgress = {};
    const saved: unknown[] = [];
    expect((await deliver({ ...input, automatic: true }, progress, () => saved.push([progress.create_open, progress.pr_url]) > 0)).ok).toBe(true);
    expect(saved.slice(-2)).toEqual([[true, undefined], [undefined, "https://github.com/acmeco/solar/pull/7"]]);
  });

  it.each<[string, string | null, string[]]>([["opened", null, ["pr list"]], ["edited, when the record does not know it", "https://github.com/acmeco/solar/pull/3", ["pr list"]]])("without the mark on disk no PR is %s, and a later try does it", async (_name, open, calls) => {
    gh.set("pr-url", open);
    const progress: DeliveryProgress = {};
    const refused = await deliver({ ...input, automatic: true }, progress, () => progress.create_open !== true);
    expect(refused).toMatchObject({ ok: false, failed_step: "pr", error: "the run record could not be saved, so no change request was opened or edited" });
    expect(gh.calls().map((call) => call.slice(0, 2).join(" "))).toEqual(calls);
    expect(progress).not.toHaveProperty("create_open");
    expect(await deliver({ ...input, automatic: true }, progress, save)).toMatchObject({ ok: true });
  });

  it.each<[string, number]>([["the commit", 1], ["the mark of the push", 2]])("without %s on disk nothing is pushed, and a later try does it", async (_name, failing) => {
    const progress: DeliveryProgress = {};
    let saves = 0;
    const refused = await deliver(input, progress, () => ++saves !== failing);
    expect(refused).toMatchObject({ ok: false, failed_step: "push", error: "the run record could not be saved, so nothing was pushed" });
    expect(saves).toBe(failing);
    expect(originRefs()).toEqual(["refs/heads/main"]);
    expect(progress).not.toHaveProperty("branch_pushed");
    expect(progress.commit_sha === undefined).toBe(failing === 1);
    expect(await deliver(input, progress, save)).toMatchObject({ ok: true });
    expect(progress.commits).toHaveLength(1);
  });

  it("a branch that an earlier try may have pushed is gone: only an approved delivery pushes it again", async () => {
    const progress: DeliveryProgress = { branch_pushed: true };
    const refused = await deliver({ ...input, automatic: true }, progress, save);
    expect(refused).toMatchObject({ ok: false, failed_step: "push", stopped: { code: "unreadable" }, error: expect.stringContaining("is not on the remote") });
    expect(originRefs()).toEqual(["refs/heads/main"]);
    expect(await deliver(input, progress, save)).toMatchObject({ ok: true });
  });

  it("an open PR is marked before the edit only when the record does not know it", async () => {
    gh.set("pr-url", "https://github.com/acmeco/solar/pull/3");
    const progress: DeliveryProgress = {};
    const marked: unknown[] = [];
    const told = () => marked.push(progress.create_open) > 0;
    expect(await deliver({ ...input, automatic: true }, progress, told)).toMatchObject({ ok: true });
    expect(marked.slice(-2)).toEqual([true, undefined]);
    delete progress.pr_url;
    marked.length = 0;
    expect(await deliver({ ...input, automatic: true }, progress, told)).toMatchObject({ ok: true });
    expect(marked).toEqual([undefined]);
  });

  it("commits exactly the tree on the base, pushes only the branch and opens the PR", async () => {
    const progress: DeliveryProgress = {};
    const result = await deliver(input, progress, save);
    const sha = gitT(repo.origin, "rev-parse", `refs/heads/${BRANCH}`);
    expect(result).toEqual({ type: "delivery.finished", ok: true, branch: BRANCH, commit_sha: sha, pr_url: "https://github.com/acmeco/solar/pull/7" });
    expect(originRefs()).toEqual(["refs/heads/fix/GH-12", "refs/heads/main"]);
    expect(gitT(repo.origin, "rev-parse", `${sha}^{tree}`)).toBe(input.tree);
    expect(gitT(repo.origin, "rev-parse", `${sha}^`)).toBe(repo.base_sha);
    expect(gitT(repo.origin, "log", "-1", "--format=%B", BRANCH)).toBe("fix(GH-12): handle the empty case\n\nWhy it changed.");
    expect(gitT(repo.origin, "show", "--name-status", "--format=", BRANCH).split("\n").sort()).toEqual(["A\tnew.txt", "M\ta.txt"]);
    // The local branch is not moved; only the push names the commit.
    expect(gitT(clone, "rev-parse", "HEAD")).not.toBe(sha);
    expect(gh.calls()).toEqual([
      prList,
      ["pr", "create", "--repo=acmeco/solar", `--head=${BRANCH}`, "--base=main", `--title=${input.pr_title}`, `--body-file=${join(runDir, "pr-body.md")}`],
    ]);
    expect(readFileSync(join(runDir, "pr-body.md"), "utf8")).toBe(input.pr_body);
    expect(progress).toEqual({ tree: input.tree, commit_sha: sha, commits: [sha], branch_pushed: true, pushed: true, pr_url: "https://github.com/acmeco/solar/pull/7", opened_url: "https://github.com/acmeco/solar/pull/7" });
  });

  it("delivers the captured tree, not a file written after the capture", async () => {
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(captured.tree).toBe(input.tree);
    writeFileSync(join(clone, "__snapshots__.snap"), "written by a gate after the capture\n");
    writeFileSync(join(clone, "a.txt"), "changed again\n");
    const result = await deliver({ ...input, tree: captured.tree as string }, {}, save);
    expect(result.ok).toBe(true);
    expect(files(BRANCH).sort()).toEqual(["a.txt", "new.txt"]);
    expect(gitT(repo.origin, "show", `${BRANCH}:a.txt`)).toBe("b");
    expect(readFileSync(join(clone, "__snapshots__.snap"), "utf8")).toContain("after the capture");
  });

  describe("to the change request of an earlier delivery", () => {
    const PR = "https://github.com/acmeco/solar/pull/7";
    let live: LiveForge;
    let progress: DeliveryProgress;
    let second: DeliveryInput;
    let first: string;

    beforeEach(async () => {
      live = new LiveForge(join(root, "live"), repo.origin, "acmeco/solar", BRANCH);
      progress = {};
      const forge = githubForge(live.bin);
      const done = await deliver({ ...input, forge }, progress, save);
      first = done.commit_sha as string;
      expect(done).toMatchObject({ ok: true, pr_url: PR });
      writeFileSync(join(clone, "a.txt"), "c\n");
      second = { ...input, forge, tree: capture(), earlier: { pr_url: PR, commit_sha: first } };
      progress = { commits: [first] };
    });
    const head = () => live.ref(BRANCH);

    it("pushes the new commit and edits that one", async () => {
      const done = await deliver(second, progress, save);
      expect(done).toMatchObject({ ok: true, pr_url: PR, commit_sha: head() });
      expect(head()).not.toBe(first);
      expect([live.calls("pr create").length, live.calls("pr edit").length]).toEqual([1, 1]);
    });

    it.each<[string, () => void, Record<string, unknown>]>([
      ["closed", () => live.close(), { code: "not_open", change_request: "closed" }],
      ["merged", () => live.merge(), { code: "not_open", change_request: "merged" }],
      ["a draft", () => live.change({ draft: true }), { code: "draft", change_request: "open" }],
      ["on another base", () => live.change({ base: "release" }), { code: "base_branch_differs", other_base: "release" }],
      ["set to merge by itself", () => live.change({ auto_merge: true }), { code: "auto_merge_on", change_request: "open" }],
      ["one commit further", () => live.commit(), { code: "head_moved", change_request: "open" }],
      ["open without its branch", () => live.deleteBranch(false), { code: "branch_deleted", change_request: "open" }],
      ["not readable", () => live.unreadable(true), { code: "unreadable" }],
    ])("%s: pushes nothing and touches no change request", async (_name, act, stopped) => {
      act();
      const before = head();
      const done = await deliver(second, progress, save);
      expect(done).toMatchObject({ ok: false, failed_step: "push", stopped });
      expect(done.stopped).not.toHaveProperty("pushed");
      expect(done).not.toHaveProperty("pr_url");
      expect(head()).toBe(before);
      expect([live.prs().length, live.calls("pr create").length, live.calls("pr edit").length]).toEqual([1, 1, 0]);
      expect(progress).not.toHaveProperty("pushed");
    });

    // The branch on the remote and the change request are two reads, and the forge can be behind the branch.
    it.each<[string, (now: ChangeRequestFacts | null) => ChangeRequestFacts | null, () => void, string]>([
      ["at another commit while the branch is not", (now) => now && { ...now, head_sha: "9".repeat(40) }, () => {}, "head_moved"],
      ["still at the old commit after the branch moved", (now) => now && { ...now, head_sha: first }, () => live.commit(), "head_moved"],
      ["not in the list of the branch", () => null, () => {}, "unreadable"],
    ])("%s: pushes nothing", async (_name, change, act, code) => {
      act();
      const before = head();
      const real = githubForge(live.bin);
      const forge: Forge = {
        ...real,
        mergeState: (project, branch) => {
          const reader = (real.mergeState as NonNullable<Forge["mergeState"]>)(project, branch);
          return { ...reader, changeRequest: async (number) => change(await reader.changeRequest(number)) };
        },
      };
      expect(await deliver({ ...second, forge }, progress, save)).toMatchObject({ ok: false, failed_step: "push", stopped: { code } });
      expect(head()).toBe(before);
    });

    it("says that a merge call of its own may have merged it", async () => {
      live.merge();
      expect((await deliver(second, progress, save)).stopped).toEqual({ code: "not_open", change_request: "merged", head_sha_now: first, error: expect.any(String) });
      const done = await deliver({ ...second, earlier: { pr_url: PR, commit_sha: first, may_be_merged: true } }, progress, save);
      expect(done.stopped).toMatchObject({ head_sha_now: first, earlier_call: true });
    });

    it("goes on after a crash between the push and the save", async () => {
      const cut = await deliver(second, progress, () => {
        if (progress.pushed) throw new Error("the disk is gone");
        return true;
      }).catch((err: unknown) => err);
      expect(cut).not.toMatchObject({ ok: true });
      const pushed = head();
      expect(pushed).not.toBe(first);
      delete progress.pushed;
      expect(await deliver(second, progress, save)).toMatchObject({ ok: true, pr_url: PR, commit_sha: pushed });
      expect(live.prs()).toHaveLength(1);
    });

    it("closed after the push: edits nothing, opens none, and says that the branch was pushed", async () => {
      const done = await deliver(second, progress, () => {
        if (progress.pushed && live.prs()[0]?.state === "OPEN") live.close();
        return true;
      });
      expect(done).toMatchObject({ ok: false, failed_step: "pr", stopped: { code: "not_open", change_request: "closed", pushed: true } });
      expect([live.prs().length, live.calls("pr edit").length]).toEqual([1, 0]);
    });

    it("merged with the new commit right after the push: that is this delivery, and nothing is edited", async () => {
      const done = await deliver(second, progress, () => {
        if (progress.pushed && live.prs()[0]?.state === "OPEN") live.merge();
        return true;
      });
      expect(done).toMatchObject({ ok: true, pr_url: PR, commit_sha: head() });
      expect(live.calls("pr edit")).toEqual([]);
    });

    it("never takes another open one of the branch", async () => {
      live.close();
      live.openAnother();
      expect(await deliver(second, progress, save)).toMatchObject({ ok: false, stopped: { code: "not_open", change_request: "closed" } });
      expect(live.calls("pr edit")).toEqual([]);
    });
  });

  it("never signs, whatever the clone's config says", async () => {
    gitT(clone, "config", "commit.gpgsign", "true");
    gitT(clone, "config", "gpg.program", "false");
    expect((await deliver(input, {}, save)).ok).toBe(true);
    expect(gitT(repo.origin, "cat-file", "commit", BRANCH)).not.toContain("gpgsig");
  });

  it("refuses a tree that is not a tree of the clone, and the base commit's tree", async () => {
    const missing = await deliver({ ...input, tree: "1".repeat(40) }, {}, save);
    expect(missing).toMatchObject({ ok: false, failed_step: "commit", error: `tree ${"1".repeat(40)} is not a tree in the run workspace (missing)` });
    const commit = await deliver({ ...input, tree: repo.base_sha }, {}, save);
    expect(commit).toMatchObject({ ok: false, failed_step: "commit", error: `tree ${repo.base_sha} is not a tree in the run workspace (commit)` });
    expect(await deliver({ ...input, tree: "--help" }, {}, save)).toMatchObject({ ok: false, error: "tree --help is not a full object id" });
    const baseTree = gitT(clone, "rev-parse", `${repo.base_sha}^{tree}`);
    expect(await deliver({ ...input, tree: baseTree }, {}, save)).toEqual({
      type: "delivery.finished",
      ok: false,
      branch: BRANCH,
      failed_step: "commit",
      error: "nothing to commit: the captured tree is the base commit's tree",
    });
    expect(originRefs()).toEqual(["refs/heads/main"]);
  });

  it("fails at commit with a clear error when the runner's user has no git identity", async () => {
    gitT(clone, "config", "user.name", "");
    const result = await deliver(input, {}, save);
    expect(result).toMatchObject({ ok: false, failed_step: "commit" });
    expect(result.error).toMatch(/^the runner's user has no git identity \(set user.name and user.email in its git config\)/);
    expect(originRefs()).toEqual(["refs/heads/main"]);
  });

  it("fails at commit with the same error for a fresh runner user with no global git config", async () => {
    gitT(clone, "config", "--unset", "user.name");
    gitT(clone, "config", "--unset", "user.email");
    // The runner reads its git environment when workspace.ts is loaded.
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.resetModules();
    try {
      const fresh = await import("./deliver.ts");
      const result = await fresh.deliver(input, {}, save);
      expect(result).toMatchObject({ ok: false, failed_step: "commit" });
      expect(result.error).toMatch(/^the runner's user has no git identity \(set user.name and user.email in its git config\)/);
      expect(originRefs()).toEqual(["refs/heads/main"]);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("stops at commit_msg when the hook refuses the message, with its output", async () => {
    const hook = join(root, "commit-msg");
    writeFileSync(hook, `#!/usr/bin/env bash\necho "commit-msg: branch $(git symbolic-ref --short HEAD) needs scope" >&2\nhead -1 "$1" >&2\nexit 1\n`);
    chmodSync(hook, 0o755);
    const result = await deliver({ ...input, hook }, {}, save);
    expect(result).toEqual({
      type: "delivery.finished",
      ok: false,
      branch: BRANCH,
      failed_step: "commit_msg",
      error: "commit-msg: branch fix/GH-12 needs scope\nfix(GH-12): handle the empty case",
    });
    expect(gitT(clone, "rev-parse", "HEAD")).toBe(repo.base_sha);
    expect(originRefs()).toEqual(["refs/heads/main"]);
  });

  it("runs an accepting hook and ignores one that is not executable", async () => {
    const hook = join(root, "commit-msg");
    writeFileSync(hook, `#!/usr/bin/env bash\nexit 1\n`);
    chmodSync(hook, 0o644);
    expect((await deliver({ ...input, hook }, {}, save)).ok).toBe(true);
  });

  it("fails at push when the branch exists on the remote with other history, and forces nothing", async () => {
    const other = join(root, "other");
    gitT(root, "clone", "-q", repo.origin, other);
    writeFileSync(join(other, "x.txt"), "x\n");
    gitT(other, "add", ".");
    gitT(other, "commit", "-q", "-m", "someone else");
    gitT(other, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
    const theirs = gitT(repo.origin, "rev-parse", `refs/heads/${BRANCH}`);

    const progress: DeliveryProgress = {};
    const result = await deliver(input, progress, save);
    expect(result).toMatchObject({ ok: false, failed_step: "push", commit_sha: progress.commit_sha });
    expect(result.error).toMatch(/rejected|fetch first|non-fast-forward/);
    expect(gitT(repo.origin, "rev-parse", `refs/heads/${BRANCH}`)).toBe(theirs);
    expect(gh.calls()).toEqual([]);
  });

  describe("a push that git would send elsewhere", () => {
    let other: string;
    const refsOf = (bare: string) => gitT(bare, "for-each-ref", "--format=%(refname)").split("\n").filter((line) => line !== "");
    beforeEach(() => {
      other = join(root, "other.git");
      gitT(root, "init", "-q", "--bare", other);
    });

    it("pushes nothing when origin has a push URL to another repo", async () => {
      gitT(clone, "config", "remote.origin.pushurl", other);
      const result = await deliver(input, {}, save);
      expect(result).toMatchObject({ ok: false, failed_step: "push" });
      expect(result.error).toMatch(/origin pushes to another address than it fetches from/);
      expect(refsOf(other)).toEqual([]);
      expect(originRefs()).toEqual(["refs/heads/main"]);
      expect(gh.calls()).toEqual([]);
    });

    it("pushes nothing when the runner's global git config rewrites the push URL", async () => {
      const global = join(root, "hostile-gitconfig");
      writeFileSync(global, `[url "${other}"]\n\tpushInsteadOf = ${repo.origin}\n`);
      vi.stubEnv("GIT_CONFIG_GLOBAL", global);
      vi.resetModules();
      try {
        const fresh = await import("./deliver.ts");
        const result = await fresh.deliver(input, {}, save);
        expect(result).toMatchObject({ ok: false, failed_step: "push" });
        expect(result.error).toMatch(/origin pushes to another address than it fetches from/);
        expect(refsOf(other)).toEqual([]);
        expect(originRefs()).toEqual(["refs/heads/main"]);
      } finally {
        vi.unstubAllEnvs();
        vi.resetModules();
      }
    });

    it("pushes nothing when origin was changed to another repo after the run was prepared", async () => {
      gitT(clone, "remote", "set-url", "origin", other);
      const result = await deliver({ ...input, reported_origin: repo.origin }, {}, save);
      expect(result).toMatchObject({ ok: false, failed_step: "push" });
      expect(result.error).toMatch(/origin now points to another address than when the run was prepared/);
      expect(refsOf(other)).toEqual([]);
    });

    it("pushes when the reported origin is the place origin pushes to", async () => {
      const result = await deliver({ ...input, reported_origin: repo.origin }, {}, save);
      expect(result).toMatchObject({ ok: true });
      expect(originRefs()).toContain(`refs/heads/${BRANCH}`);
    });
  });

  it("names the cause when a continued branch moved on the remote after the run was prepared, and forces nothing", async () => {
    const other = join(root, "other");
    gitT(root, "clone", "-q", repo.origin, other);
    writeFileSync(join(other, "x.txt"), "x\n");
    gitT(other, "add", ".");
    gitT(other, "commit", "-q", "-m", "earlier work");
    gitT(other, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
    const prepared = gitT(other, "rev-parse", "HEAD");
    gitT(clone, "fetch", "-q", "origin", `refs/heads/${BRANCH}`);
    writeFileSync(join(other, "y.txt"), "y\n");
    gitT(other, "add", ".");
    gitT(other, "commit", "-q", "-m", "moved later");
    gitT(other, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
    const moved = gitT(repo.origin, "rev-parse", `refs/heads/${BRANCH}`);

    const progress: DeliveryProgress = {};
    const result = await deliver({ ...input, base_sha: prepared }, progress, save);
    expect(result).toMatchObject({ ok: false, failed_step: "push" });
    expect(result.error).toMatch(
      /^the branch fix\/GH-12 on the remote has commits that this delivery does not have: it moved after the run was prepared, or it held other commits\. The push without force was refused, and the branch was not changed\. Approving again fails the same way: discard the run and start it again, or first change the branch on the remote\. \(.*(rejected|fetch first|non-fast-forward)/s,
    );
    expect(gitT(clone, "rev-parse", `${progress.commit_sha ?? ""}^`)).toBe(prepared);
    expect(gitT(repo.origin, "rev-parse", `refs/heads/${BRANCH}`)).toBe(moved);
    expect(await deliver({ ...input, base_sha: prepared }, progress, save)).toMatchObject({ ok: false, failed_step: "push", error: expect.stringContaining("discard the run and start it again") });
    expect(gitT(repo.origin, "rev-parse", `refs/heads/${BRANCH}`)).toBe(moved);
    expect(gh.calls()).toEqual([]);
  });

  it("continues after a failed PR without a second commit", async () => {
    gh.set("fail-pr", "HTTP 502");
    const progress: DeliveryProgress = {};
    const saved: DeliveryProgress[] = [];
    const first = await deliver(input, progress, () => saved.push({ ...progress }) > 0);
    expect(first).toMatchObject({ ok: false, failed_step: "pr", error: expect.stringContaining("HTTP 502") });
    const sha = progress.commit_sha;
    expect(saved).toEqual([
      { tree: input.tree, commit_sha: sha, commits: [sha] },
      { tree: input.tree, commit_sha: sha, commits: [sha], branch_pushed: true },
      { tree: input.tree, commit_sha: sha, commits: [sha], branch_pushed: true, pushed: true },
    ]);

    gh.set("fail-pr", null);
    const second = await deliver(input, progress, save);
    expect(second).toMatchObject({ ok: true, pr_url: "https://github.com/acmeco/solar/pull/7", commit_sha: first.commit_sha });
    expect(gitT(repo.origin, "rev-list", "--count", `${repo.base_sha}..${BRANCH}`)).toBe("1");
  });

  it("starts again from the commit for another tree; a new commit on top of the pushed one keeps the push a fast-forward", async () => {
    gh.set("fail-pr", "HTTP 502");
    const progress: DeliveryProgress = {};
    const first = await deliver(input, progress, save);
    expect(first).toMatchObject({ ok: false, failed_step: "pr" });
    const pushed = gitT(repo.origin, "rev-parse", `refs/heads/${BRANCH}`);

    writeFileSync(join(clone, "later.txt"), "later\n");
    const tree = capture();
    gh.set("fail-pr", null);
    const second = await deliver({ ...input, tree }, progress, save);
    expect(second).toMatchObject({ ok: true, pr_url: "https://github.com/acmeco/solar/pull/7" });
    const head = gitT(repo.origin, "rev-parse", `refs/heads/${BRANCH}`);
    expect(second.commit_sha).toBe(head);
    expect(head).not.toBe(pushed);
    expect(gitT(repo.origin, "rev-parse", `${head}^`)).toBe(pushed);
    expect(gitT(repo.origin, "rev-parse", `${head}^{tree}`)).toBe(tree);
    expect(files(BRANCH).sort()).toEqual(["a.txt", "later.txt", "new.txt"]);
    expect(progress).toMatchObject({ tree, commit_sha: head, commits: [pushed, head], pushed: true });
  });

  it.skipIf(!hasGitHttpBackend())("pushes with the login of the source checkout, and not without it (skipped when git http-backend is not installed)", async () => {
    const secret = "glpat-very-secret";
    gitT(repo.origin, "config", "http.receivepack", "true");
    const forge = await startGitHttp({ accept: `oauth2:${secret}`, project_root: root });
    try {
      gitT(clone, "remote", "set-url", "origin", `http://${forge.host}/solar-up.git`);
      const progress: DeliveryProgress = {};
      const refused = await deliver(input, progress, save);
      expect(refused).toMatchObject({ ok: false, failed_step: "push" });
      expect(originRefs()).toEqual(["refs/heads/main"]);

      const login = originLoginOf(`http://oauth2:${secret}@${forge.host}/solar-up.git`);
      const result = await deliver({ ...input, origin_login: login }, progress, save);
      expect(result).toMatchObject({ ok: true, commit_sha: gitT(repo.origin, "rev-parse", `refs/heads/${BRANCH}`) });
      expect(originRefs()).toEqual(["refs/heads/fix/GH-12", "refs/heads/main"]);
      expect(gitT(clone, "remote", "-v")).not.toContain(secret);
      expect(filesHolding(runDir, secret)).toEqual([]);
    } finally {
      await forge.close();
    }
  });

  it.each(["ghp_SECRETTOKEN", "tok!en*very(SECRET)"])("hides the login %s of the source checkout in the error of a refused push", async (secret) => {
    const forge = await startGitHttp({ accept: "another:login" });
    try {
      gitT(clone, "remote", "set-url", "origin", `http://${forge.host}/group/solar.git`);
      const login = originLoginOf(`http://${secret}@${forge.host}/group/solar.git`);
      const first = await deliver({ ...input, origin_login: login }, {}, save);
      expect(first).toMatchObject({ ok: false, failed_step: "push" });
      expect(forge.seen[0]).toBe(`/group/solar.git/info/refs?service=git-receive-pack ${secret}:`);
      expect(JSON.stringify(first)).not.toMatch(/SECRET|tok/);
      // A retry reads the branch on origin first.
      const progress: DeliveryProgress = { commits: ["0".repeat(40)] };
      const second = await deliver({ ...input, origin_login: login }, progress, save);
      expect(second).toMatchObject({ ok: false, failed_step: "commit" });
      expect(JSON.stringify(second)).not.toMatch(/SECRET|tok/);
    } finally {
      await forge.close();
    }
  });

  it("puts the commit of another tree on the base when the first commit never reached the remote", async () => {
    const progress: DeliveryProgress = {};
    const blocked = join(root, "blocked.git");
    gitT(clone, "remote", "set-url", "origin", blocked);
    expect(await deliver(input, progress, save)).toMatchObject({ ok: false, failed_step: "push" });
    gitT(clone, "remote", "set-url", "origin", repo.origin);

    writeFileSync(join(clone, "later.txt"), "later\n");
    const tree = capture();
    const result = await deliver({ ...input, tree }, progress, save);
    expect(result.ok).toBe(true);
    expect(gitT(repo.origin, "rev-parse", `${BRANCH}^`)).toBe(repo.base_sha);
    expect(gitT(repo.origin, "rev-parse", `${BRANCH}^{tree}`)).toBe(tree);
  });

  it("uses the open PR of the branch when there is one and gives it the approved title and body", async () => {
    gh.set("pr-url", "https://github.com/acmeco/solar/pull/3");
    expect(await deliver(input, {}, save)).toMatchObject({ ok: true, pr_url: "https://github.com/acmeco/solar/pull/3" });
    expect(gh.calls()).toEqual([
      prList,
      ["pr", "edit", `--title=${input.pr_title}`, `--body-file=${join(runDir, "pr-body.md")}`, "--", "https://github.com/acmeco/solar/pull/3"],
    ]);
    expect(readFileSync(join(gh.dir, "edited-body"), "utf8")).toBe(input.pr_body);
  });

  it("edits the PR of an earlier delivery when a new tree is delivered", async () => {
    const progress: DeliveryProgress = {};
    expect(await deliver(input, progress, save)).toMatchObject({ ok: true, pr_url: "https://github.com/acmeco/solar/pull/7" });
    writeFileSync(join(clone, "later.txt"), "later\n");
    const again = { ...input, tree: capture(), pr_title: "fix(GH-12): handle the empty case again", pr_body: "## Summary\nNew text." };
    expect(await deliver(again, progress, save)).toMatchObject({ ok: true, pr_url: "https://github.com/acmeco/solar/pull/7" });
    expect(gh.calls().map((call) => call.slice(0, 2).join(" "))).toEqual(["pr list", "pr create", "pr list", "pr edit"]);
    expect(gh.calls().at(-1)).toContain(`--title=${again.pr_title}`);
    expect(readFileSync(join(gh.dir, "edited-body"), "utf8")).toBe(again.pr_body);
  });

  it("fails the pr step when the open PR cannot be edited, and keeps no PR url", async () => {
    gh.set("pr-url", "https://github.com/acmeco/solar/pull/3");
    gh.set("fail-edit", "GraphQL: Resource not accessible");
    const progress: DeliveryProgress = {};
    expect(await deliver(input, progress, save)).toMatchObject({ ok: false, failed_step: "pr", error: expect.stringContaining("Resource not accessible") });
    expect(progress.pr_url).toBeUndefined();
  });

  it("does not adopt an open PR from a fork with a branch of the same name", async () => {
    gh.set(
      "pr-list.json",
      JSON.stringify([
        { url: "https://github.com/acmeco/solar/pull/9", headRefName: BRANCH, headRepositoryOwner: { login: "mallory" }, isCrossRepository: true },
        { url: "https://github.com/acmeco/solar/pull/10", headRefName: BRANCH, headRepositoryOwner: { login: "acmeco" }, isCrossRepository: true },
        { url: "https://github.com/acmeco/solar/pull/11", headRefName: BRANCH, headRepositoryOwner: { login: "mallory" }, isCrossRepository: false },
      ]),
    );
    expect(await deliver(input, {}, save)).toMatchObject({ ok: true, pr_url: "https://github.com/acmeco/solar/pull/7" });
    expect(gh.calls().map((call) => call.slice(0, 2).join(" "))).toEqual(["pr list", "pr create"]);
  });

  it("finishes the step at work and starts no other when it is stopped", async () => {
    const stop = new AbortController();
    const hook = join(root, "commit-msg");
    writeFileSync(hook, `#!/usr/bin/env bash\nexit 0\n`);
    chmodSync(hook, 0o755);
    stop.abort("stop");
    const result = await deliver({ ...input, hook, signal: stop.signal }, {}, save);
    expect(result).toEqual({ type: "delivery.finished", ok: false, branch: BRANCH, failed_step: "commit_msg", error: "the run was stopped during the delivery" });
    expect(originRefs()).toEqual(["refs/heads/main"]);
  });
});

describe("the comment after a delivery", () => {
  it("accepts plain web links only", () => {
    for (const ok of ["https://github.com/o/r/pull/7", "http://forge.example/o/r/-/merge_requests/3?x=1#y"]) expect(isWebLink(ok), ok).toBe(true);
    for (const bad of ["javascript:alert(1)", "https://", "https://a/b c", "https://a/(b)", "https://a/[b]", "https://a/<b>", "https://a/\"b", "ftp://a/b", " https://a/b", "https://a/b\n"]) {
      expect(isWebLink(bad), bad).toBe(false);
    }
  });

  it("names in the comment of a workspace run what brt did with each repo", () => {
    const links = ["api", "web", "docs"].map((repo, i) => ({ repo, url: `https://a/pull/${i}` }));
    const body = (...args: [("auto" | "unknown" | "none")?, Parameters<typeof workspaceCommentBody>[5]?]) => workspaceCommentBody("PROJ-1", "feature/PROJ-1", links, "r1", ...args);
    expect(body()).toContain("Nothing was merged.");
    expect(body()).not.toContain("merged automatically");
    const half = body("unknown", [{ repo: "api", merge: "auto" }, { repo: "web", merge: "unknown" }]);
    expect(half.split("\n")[0]).toMatch(/did or may have happened in some of the repos, not in all/);
    expect(half).toContain("- api: [https://a/pull/0](https://a/pull/0) (merged automatically)");
    expect(half).toContain("- web: [https://a/pull/1](https://a/pull/1) (may be merged: check it on the forge)");
    expect(half).toContain("- docs: [https://a/pull/2](https://a/pull/2) (not merged by BRT: check it on the forge)");
    expect(half).not.toMatch(/Nothing was merged|merged automatically in every repo/);
    expect(body("auto", links.map(({ repo }) => ({ repo, merge: "auto" as const }))).split("\n")[0]).toContain("merged automatically in every repo. No person approved it.");
  });

  it("is built from fixed text and the links only", () => {
    expect(ticketCommentBody("PROJ-1", ["https://a/pull/1", "javascript:x"], "r1")).toBe(
      "The change for PROJ-1 is delivered. Nothing was merged.\n\nChange requests:\n\n- [https://a/pull/1](https://a/pull/1)\n\nWritten by BRT, run r1.\n",
    );
    expect(ticketCommentBody("PROJ-1", ["https://a/pull/1"], "r1", "auto").split("\n")[0]).toBe("The change for PROJ-1 was merged automatically. No person approved it.");
    // After an automatic merge step a change of the run is or may be merged, by brt or by a person.
    for (const [merge, words] of [["unknown", "did or may have happened"], ["none", "BRT merged nothing. Check"]] as const) {
      const first = ticketCommentBody("PROJ-1", ["https://a/pull/1"], "r1", merge).split("\n")[0];
      expect(first).toContain(words);
      expect(first).not.toContain("Nothing was merged");
    }
    expect(ticketCommentBody("PROJ-1", ["https://a/pull/1"], "r1", "none", "forge").split("\n")[0]).toBe("The change for PROJ-1 is merged on the forge, not by BRT.");
  });
});

describe("the links of a workspace delivery", () => {
  // Every repo already pushed and with its change request: only the links phase is left.
  const setup = (edit: Forge["edit"], untrusted: () => string | null = () => null) => {
    const runDir = mkdtempSync(join(tmpdir(), "brt-links-"));
    const forge: Forge = { name: "fake", project_pattern: /./, project_hint: "", findOpen: async () => null, create: async () => "", edit, status: async () => null };
    const repos: RepoDelivery[] = ["api", "web"].map((repo) => ({
      repo,
      progress: { tree: `t-${repo}`, commit_sha: `c-${repo}`, commits: [`c-${repo}`], pushed: true, pr_url: `https://forge.example/o/${repo}/pull/1`, opened_url: `https://forge.example/o/${repo}/pull/1` },
      input: {
        clone: runDir,
        run_dir: runDir,
        branch: "feature/GH-1",
        base_sha: "b",
        base_branch: "main",
        project: `o/${repo}`,
        tree: `t-${repo}`,
        commit_title: "feat(GH-1): x",
        pr_title: "feat(GH-1): x",
        pr_body: `Body of ${repo}.`,
        pr_body_file: `pr-body-${repo}.md`,
        hook: null,
        forge,
        untrusted,
      } satisfies DeliveryInput,
    }));
    return { runDir, repos };
  };

  it("edits no description once the clone is not trusted, and fails at the links", async () => {
    const edits: string[] = [];
    const { runDir, repos } = setup(async (_project, url) => void edits.push(url), () => "the config changed");
    try {
      const result = await deliverWorkspace(repos, [], () => true);
      expect(edits).toEqual([]);
      expect(result.whole).toEqual({ type: "delivery.finished", ok: false, branch: "feature/GH-1", failed_at: "links", error: expect.stringContaining("the config changed") });
      expect(repos.map((r) => r.progress.links)).toEqual([undefined, undefined]);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("without a person: edits nothing when a person closes one after the last push, before the links", async () => {
    const edits: string[] = [];
    const { runDir, repos } = setup(async (_project, url) => void edits.push(url));
    const made = makeRepo(runDir, { "a.txt": "x\n" });
    gitT(made.source, "push", "-q", "origin", "HEAD:refs/heads/feature/GH-1");
    for (const { repo, input, progress } of repos) {
      Object.assign(progress, { commit_sha: made.base_sha, commits: [made.base_sha] });
      input.clone = made.source;
      input.automatic = true;
      let reads = 0;
      const changeRequest = async (): Promise<ChangeRequestFacts> => {
        reads += 1;
        return { url: `https://forge.example/o/${repo}/pull/1`, id: 1, state: repo === "web" && reads > 1 ? "closed" : "open", draft: false, head_sha: made.base_sha, base_branch: "main", mergeable: "yes", review: "ok", auto_merge: false };
      };
      input.forge = { ...input.forge, mergeState: () => ({ changeRequest }) as unknown as MergeReader };
    }
    try {
      const result = await deliverWorkspace(repos, [], () => true);
      expect(edits).toEqual([]);
      expect(result.whole).toMatchObject({ ok: false, failed_at: "repos", error: expect.stringContaining("is closed") });
      expect(result.repos[1]).toMatchObject({ ok: false, stopped: { code: "not_open", change_request: "closed", pushed: true } });
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("reports a failed edit and keeps the link written for the others", async () => {
    const { runDir, repos } = setup(async (project) => {
      if (project === "o/web") throw new Error("HTTP 502");
    });
    try {
      const result = await deliverWorkspace(repos, [], () => true);
      expect(result.whole).toMatchObject({ ok: false, failed_at: "links", error: expect.stringContaining("repo web: HTTP 502") });
      expect(repos[0]?.progress.links).toContain("- web: https://forge.example/o/web/pull/1");
      expect(repos[1]?.progress.links).toBeUndefined();
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});

describe("drafts of a workspace delivery on GitLab", () => {
  let root: string;
  let glab: GlabStub;
  let forge: Forge;
  const fixtures = new Map<string, { repo: GitFixture; clone: string }>();

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-drafts-")));
    glab = new GlabStub(join(root, "bin"));
    glab.track();
    forge = createForge("gitlab", { gh: "gh-unused", glab: glab.bin }, { host: "gitlab.example.com" }) as Forge;
    for (const name of ["api", "web"]) {
      const repo = makeRepo(root, { "a.txt": `${name}\n` }, name);
      const clone = join(root, "run", name);
      gitT(root, "clone", "-q", repo.origin, clone);
      allowCommits(clone);
      fixtures.set(name, { repo, clone });
    }
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const progress = new Map<string, DeliveryProgress>();
  const items = (text: string): RepoDelivery[] =>
    ["api", "web"].map((name) => {
      const { repo, clone } = fixtures.get(name) as { repo: GitFixture; clone: string };
      writeFileSync(join(clone, "a.txt"), `${name} ${text}\n`);
      gitT(clone, "add", "-A");
      if (!progress.has(name)) progress.set(name, {});
      return {
        repo: name,
        progress: progress.get(name) as DeliveryProgress,
        input: {
          clone,
          run_dir: join(root, "run"),
          branch: BRANCH,
          base_sha: repo.base_sha,
          base_branch: "main",
          project: `group/${name}`,
          tree: gitT(clone, "write-tree"),
          commit_title: "fix(GH-12): x",
          pr_title: "fix(GH-12): x",
          pr_body: `Body of ${name}.`,
          pr_body_file: `pr-body-${name}.md`,
          hook: null,
          forge,
        },
      };
    });
  const refusePushes = (name: string, on: boolean) => {
    const hook = join((fixtures.get(name) as { repo: GitFixture }).repo.origin, "hooks", "pre-receive");
    if (on) {
      writeFileSync(hook, "#!/usr/bin/env bash\nexit 1\n");
      chmodSync(hook, 0o755);
    } else rmSync(hook);
  };
  const titleEdits = () => glab.calls().filter((c) => c[1] === "update" && c.some((a) => a.startsWith("--title=")));

  beforeEach(() => progress.clear());

  it("keeps a draft a draft when a later try edits its title and body, until every repo is delivered", async () => {
    refusePushes("web", true);
    const first = await deliverWorkspace(items("one"), [], () => true);
    expect(first.whole).toMatchObject({ ok: false, failed_at: "repos" });
    expect(glab.isDraft("group/api")).toBe(true);

    // New work for the same run: the open draft of api gets the new title and body, and stays a draft.
    const second = await deliverWorkspace(items("two"), [], () => true);
    expect(second.whole).toMatchObject({ ok: false, failed_at: "repos" });
    expect(second.repos[0]).toMatchObject({ repo: "api", ok: true, draft: true });
    expect(glab.isDraft("group/api")).toBe(true);
    expect(titleEdits().length).toBeGreaterThan(0);
    for (const call of titleEdits()) expect(call).toContain("--draft");

    refusePushes("web", false);
    const third = await deliverWorkspace(items("two"), [], () => true);
    expect(third.whole).toEqual({ type: "delivery.finished", ok: true, branch: BRANCH });
    // The links were written on drafts, then both were marked ready.
    expect(titleEdits().slice(-2).every((call) => call.includes("--draft"))).toBe(true);
    expect([glab.isDraft("group/api"), glab.isDraft("group/web")]).toEqual([false, false]);
    expect(third.repos.map((e) => e.draft)).toEqual([undefined, undefined]);
  });

  it("marks ready a draft whose create failed after the forge made it", async () => {
    glab.set("create-fails.group_web", "");
    const first = await deliverWorkspace(items("one"), [], () => true);
    expect(first.repos[1]).toMatchObject({ repo: "web", ok: false, failed_step: "pr", error: expect.stringContaining("timeout") });
    expect(glab.isDraft("group/web")).toBe(true);
    expect(progress.get("web")?.draft_pending).toBe(true);

    glab.set("create-fails.group_web", null);
    const second = await deliverWorkspace(items("one"), [], () => true);
    expect(second.whole).toEqual({ type: "delivery.finished", ok: true, branch: BRANCH });
    expect(glab.calls().filter((c) => c[1] === "create")).toHaveLength(2);
    expect([glab.isDraft("group/api"), glab.isDraft("group/web")]).toEqual([false, false]);
    expect(progress.get("web")).not.toHaveProperty("draft_pending");
    expect(progress.get("web")).not.toHaveProperty("draft_url");
  });
});
