import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StartSessionOptions } from "@brt/testkit";
import { captureDiff } from "../workspace/diff.ts";
import { GIT_GUARDED, snapshot } from "../workspace/guard.ts";
import { decideTool } from "./policy.ts";
import { policyContext, sessionOptions } from "./sdk-driver.ts";
import { gitT, makeRepo, type GitFixture } from "../testing/test-support.ts";

// Without the session sandbox the policy is the only layer. These commands pass it, and run with real git and the
// environment of a session: they change the index, the stash and the working tree, and nothing that runs code or
// that the runner reads.
describe("git add, git restore and git stash of an implement session without the session sandbox", () => {
  let root: string;
  let repo: GitFixture;
  let clone: string;
  let options: StartSessionOptions;
  let marker: string;
  const outputs = new Map<string, string>();

  const refs = () => gitT(clone, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter((line) => !line.startsWith("refs/stash "));

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-git-index-")));
    repo = makeRepo(root, { "a.txt": "a\n", "b.txt": "b\n" });
    clone = repo.source;
    gitT(clone, "switch", "-q", "-c", "feature/GH-1");
    marker = join(root, "RAN");
    // A hook and a filter a session could hope for: the hook of the clone, and a driver the attributes name.
    const hook = join(clone, ".git", "hooks", "post-index-change");
    writeFileSync(hook, `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(hook, 0o755);
    writeFileSync(join(clone, ".gitattributes"), "*.txt filter=evil diff=evil\n");
    options = { cwd: clone, limits: {}, prompt: "x", run_dir: root, workspace: { root: clone, protected: [] }, general_shell: true };
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const run = (command: string): string => {
    const decision = decideTool("Bash", { command }, policyContext(options));
    if (!decision.allow) throw new Error(`denied: ${command}: ${decision.reason}`);
    const env = { ...(sessionOptions(options).env as Record<string, string>), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
    try {
      return execFileSync("bash", ["-c", command], { cwd: clone, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      return String((err as { stdout?: unknown }).stdout ?? "") + String((err as { stderr?: unknown }).stderr ?? "");
    }
  };

  it("stages, restores and stashes, and leaves history, refs, config and hooks alone", async () => {
    const guarded = snapshot(clone, GIT_GUARDED);
    const head = gitT(clone, "rev-parse", "HEAD");
    const before = refs();
    writeFileSync(join(clone, "a.txt"), "a2\n");
    writeFileSync(join(clone, "c.txt"), "c\n");
    outputs.set("add", run("git add a.txt c.txt && git status --short"));
    outputs.set("restore", run("git restore --staged a.txt && git status --short"));
    outputs.set("stash", run("git stash -u && git status --short && git stash list"));
    outputs.set("pop", run("git stash pop && git status --short"));
    writeFileSync(join(clone, "b.txt"), "junk\n");
    run("git restore b.txt");
    expect(outputs.get("add")).toMatch(/^M {2}a\.txt$/m);
    expect(outputs.get("restore")).toMatch(/^ M a\.txt$/m);
    expect(outputs.get("stash")).toMatch(/stash@\{0\}/);
    expect(outputs.get("pop")).toMatch(/^A {2}c\.txt$/m);
    expect(readFileSync(join(clone, "b.txt"), "utf8")).toBe("b\n");
    expect(gitT(clone, "rev-parse", "HEAD")).toBe(head);
    expect(gitT(clone, "symbolic-ref", "HEAD")).toBe("refs/heads/feature/GH-1");
    expect(refs()).toEqual(before);
    expect(snapshot(clone, GIT_GUARDED)).toEqual(guarded);
    expect(existsSync(marker)).toBe(false);
    // What is delivered is the files of the working tree, whatever is staged.
    run("git restore --staged c.txt");
    // The capture refuses a filter in the attributes on its own.
    rmSync(join(clone, ".gitattributes"));
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(captured.files.map((file) => file.path).sort()).toEqual(["a.txt", "c.txt"]);
  });

  it("denies the commands that would change history, refs, config or hooks, or point git elsewhere", () => {
    const ctx = policyContext(options);
    for (const command of [
      "git commit -qm x",
      "git -c core.hooksPath=.git/hooks add a.txt",
      "git config core.hooksPath .git/hooks",
      "git update-ref refs/heads/main HEAD",
      "git -c alias.x='!touch ran' x",
      "GIT_DIR=../other git add a.txt",
      "GIT_INDEX_FILE=.git/config git add a.txt",
      "git --git-dir=../other add a.txt",
      "git -c filter.evil.clean='touch ran' add a.txt",
      "git -c diff.evil.textconv='touch ran' diff",
      "git stash branch x",
      "git add -f ignored.txt",
    ]) {
      expect(decideTool("Bash", { command }, ctx).allow, command).toBe(false);
    }
  });
});
