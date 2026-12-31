import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { Command } from "@brt/protocol";
import { FIXTURES, createFakeDriver, loadFixture, type FakeDriver } from "@brt/testkit";
import { mergeBase, type BaseMergeInput } from "./base-merge.ts";
import { RUN_RECORD, readRecord } from "../runs/run-record.ts";
import { gitT, must, waitFor } from "../testing/test-support.ts";
import { clonePath, deliverOf, gh, hub, implementStart, makeRunner, ofType, repo, restartRunner, root, runners, stateDir, stopRunner, throughRoundOne, ticketStart, useTicketFixture, writeGates, ws } from "../testing/ticket-test-support.ts";

// The runner reads its git environment once, when its module is loaded: so before the imports.
const hostile = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const dir = fs.mkdtempSync(`${(await import("node:os")).tmpdir()}/brt-hostile-`);
  const ran = `${dir}/RAN`;
  const hooked = `${dir}/HOOKED`;
  fs.mkdirSync(`${dir}/hooks`);
  for (const hook of ["reference-transaction", "post-index-change", "post-checkout", "post-merge"]) fs.writeFileSync(`${dir}/hooks/${hook}`, `#!/bin/sh\ntouch ${hooked}\n`, { mode: 0o755 });
  fs.writeFileSync(`${dir}/config`, `[user]\n\tname = u\n\temail = u@example.invalid\n[merge "evil"]\n\tdriver = touch ${ran}\n[merge]\n\tdefault = evil\n[core]\n\thooksPath = ${dir}/hooks\n`);
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = `${dir}/config`;
  return { dir, ran, hooked, before };
});
afterAll(() => {
  if (hostile.before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = hostile.before;
  rmSync(hostile.dir, { recursive: true, force: true });
});
afterEach(() => expect(existsSync(hostile.ran)).toBe(false));

type MergeBase = Extract<Command, { type: "run.merge_base" }>;
const BRANCH = "feature/GH-12";
const HEX = /^[0-9a-f]{40}$/;

describe("the base merge step", { timeout: 30_000 }, () => {
  useTicketFixture();

  const clone = () => clonePath("r1");
  const runDir = () => join(stateDir, "runs", "r1");
  const record = () => must(readRecord(runDir()));
  const refsOf = (dir: string) => gitT(dir, "for-each-ref", "--format=%(refname) %(objectname)");
  const remote = (ref: string) => gitT(repo.origin, "rev-parse", ref);

  // Somebody else pushes to main, from a checkout of their own.
  function pushBase(change: (dir: string) => void, ...push: string[]): string {
    const dir = join(root, "colleague");
    if (!existsSync(dir)) gitT(root, "clone", "-q", repo.origin, dir);
    change(dir);
    gitT(dir, "add", "-A");
    gitT(dir, "commit", "-q", "--allow-empty", "-m", "base work");
    gitT(dir, "push", "-q", ...push, "origin", "HEAD:main");
    return gitT(dir, "rev-parse", "HEAD");
  }
  const put = (dir: string, path: string, text: string | Buffer) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  };

  // A run whose change (ok.txt, and what `more` does) is delivered on its first base.
  async function delivered(more: (dir: string) => void = () => {}, options: Parameters<typeof makeRunner>[2] = {}, fake?: FakeDriver): Promise<{ tree: string; commit: string }> {
    makeRunner(fake, null, options);
    await hub.command("c1", ticketStart("r1"));
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    writeFileSync(join(clone(), "ok.txt"), "ok\n");
    more(clone());
    await hub.command("c3", { type: "gates.run", run_id: "r1", round: 1 });
    await waitFor(() => ofType("r1", "gates.finished").length === 2);
    const tree = must(ofType("r1", "diff.captured")[0]?.tree);
    await hub.command("c4", deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 1);
    const done = must(ofType("r1", "delivery.finished")[0]);
    expect(done).toMatchObject({ ok: true });
    return { tree, commit: must(done.commit_sha) };
  }

  const command = (commit: string, base: string, n = 1, over: Partial<MergeBase> = {}): MergeBase => ({
    type: "run.merge_base",
    run_id: "r1",
    command_id: `r1:merge-base:${n}`,
    repo: "acmeco/solar",
    branch: BRANCH,
    commit_sha: commit,
    from_base_sha: repo.base_sha,
    base_sha: base,
    ...over,
  });
  function inputOf(commit: string, tree: string, base: string): BaseMergeInput {
    const { path, run_dir, origin, protected: kit } = record();
    return {
      clone: path,
      run_dir,
      run_id: "r1",
      target: { repo: "acmeco/solar", branch: BRANCH, commit_sha: commit, from_base_sha: repo.base_sha, base_sha: base },
      base_branch: "main",
      base_sha: repo.base_sha,
      delivered: { commit_sha: commit, tree },
      hook: null,
      origin_login: null,
      reported_origin: origin,
      kit_files: kit.map((file) => file.slice(path.length + 1)),
      removal: { run_dir, quarantine: join(stateDir, "quarantine") },
      signal: new AbortController().signal,
      untrusted: () => null,
      checkout: { starts: () => {}, ended: () => {} },
    };
  }
  const answers = () => ofType("r1", "base.merged");
  async function merge(cmd: MergeBase, id = cmd.command_id) {
    const before = answers().length;
    // The push to the bare repo of an earlier step runs hooks there, as a forge does.
    rmSync(hostile.hooked, { force: true });
    expect(await hub.command(id, cmd)).toMatchObject({ ok: true });
    await waitFor(() => answers().length > before);
    expect(existsSync(hostile.hooked)).toBe(false);
    return must(answers().at(-1));
  }

  it("makes one commit of the delivered commit and the new base, checks it out, and pushes nothing", async () => {
    const { commit } = await delivered();
    gitT(repo.source, "worktree", "add", "-q", "-b", "mine", join(root, "mine"));
    writeFileSync(join(repo.source, "draft.txt"), "draft\n");
    const base = pushBase((dir) => put(dir, "base.txt", "base\n"));
    const userRefs = refsOf(repo.source);
    const userStatus = gitT(repo.source, "status", "--porcelain");
    const forge = refsOf(repo.origin);
    const calls = gh.calls().length;

    const answer = await merge(command(commit, base));
    expect(answer).toMatchObject({ ok: true, commit_sha: commit, from_base_sha: repo.base_sha, base_sha: base, base_commits: 1 });
    const made = must(answer.merge_commit_sha);
    expect(gitT(clone(), "show", "-s", "--format=%P", made)).toBe(`${commit} ${base}`);
    expect(gitT(clone(), "rev-parse", `${made}^{tree}`)).toBe(answer.tree);
    expect(gitT(clone(), "ls-tree", "-r", "--name-only", made).split("\n")).toEqual(["README.md", "base.txt", "ok.txt", "src/app.py"]);
    expect(gitT(clone(), "show", "-s", "--format=%B", made)).toContain("Merge branch 'main' into feature/GH-12");
    expect(readFileSync(join(clone(), "base.txt"), "utf8")).toBe("base\n");
    expect(gitT(clone(), "rev-parse", "HEAD")).toBe(base);
    // Nothing outside the clone moved: the forge, the user's checkout and its worktree.
    expect(refsOf(repo.origin)).toBe(forge);
    expect(gh.calls().slice(calls).map((call) => call.slice(0, 2))).toEqual([["pr", "list"]]);
    expect(refsOf(repo.source)).toBe(userRefs);
    expect(gitT(repo.source, "status", "--porcelain")).toBe(userStatus);
    expect(gitT(join(root, "mine"), "status", "--porcelain")).toBe("");
    expect(record()).toMatchObject({ base_sha: base, delivery: { commit_sha: made, base_merge_commit: made, commits: [commit, made] } });
    expect(record().base_checkout_open).toBeUndefined();
  });

  it("runs the setup and the gates again: round 0 on the new base alone, then the run's own change on it, and delivers the merge commit", async () => {
    writeGates({ solar: { setup: [{ cmd: "ls > .git/setup-files" }], gates: [{ id: "files", cmd: "echo; ls; cat .git/setup-files; pwd" }] } });
    const { commit } = await delivered();
    const base = pushBase((dir) => put(dir, "base.txt", "base\n"));
    const answer = await merge(command(commit, base));
    const seen = ofType("r1", "gate.finished").length;
    expect((await hub.command("g0", { type: "gates.run", run_id: "r1", round: 0, base_merge: 1 })).ok).toBe(true);
    await waitFor(() => ofType("r1", "gates.finished").length === 3);
    expect((await hub.command("g2", { type: "gates.run", run_id: "r1", round: 2 })).ok).toBe(true);
    await waitFor(() => ofType("r1", "gates.finished").length === 4);
    const [baseline, merged] = ofType("r1", "gate.finished").slice(seen);
    expect(baseline).toMatchObject({ round: 0, status: "passed" });
    expect(baseline?.output_tail).toContain("base.txt");
    expect(baseline?.output_tail).not.toContain("ok.txt");
    expect(baseline?.output_tail).not.toContain(clone());
    expect(merged).toMatchObject({ round: 2, status: "passed" });
    // Once from the gate's own listing and once from the setup that ran again in the clone.
    expect(merged?.output_tail.split("base.txt")).toHaveLength(3);
    expect(ofType("r1", "diff.captured").at(-1)).toMatchObject({ round: 2, base_sha: base, tree: answer.tree, files: [{ path: "ok.txt", status: "added" }] });
    expect(record().setup_again).toBeUndefined();
    expect(readdirSync(runDir()).filter((name) => name.startsWith("base"))).toEqual(["base-merge-msg.txt"]);

    await hub.command("d2", deliverOf(must(answer.tree)));
    await waitFor(() => ofType("r1", "delivery.finished").length === 2);
    expect(ofType("r1", "delivery.finished")[1]).toMatchObject({ ok: true, commit_sha: answer.merge_commit_sha });
    expect(remote(`refs/heads/${BRANCH}`)).toBe(answer.merge_commit_sha);
    expect(remote("refs/heads/main")).toBe(base);
  });

  it("never commits the change of before on the new base", async () => {
    const { commit, tree } = await delivered();
    await merge(command(commit, pushBase((dir) => put(dir, "base.txt", "base\n"))));
    expect(await hub.command("d2", deliverOf(tree))).toMatchObject({ ok: false, error: expect.stringContaining("before the base merge") });
    expect(remote(`refs/heads/${BRANCH}`)).toBe(commit);
  });

  it("puts later work of a person on top of the merge commit when that was never pushed", async () => {
    const { commit } = await delivered();
    const answer = await merge(command(commit, pushBase((dir) => put(dir, "base.txt", "base\n"))));
    writeFileSync(join(clone(), "more.txt"), "more\n");
    await hub.command("g2", { type: "gates.run", run_id: "r1", round: 2 });
    await waitFor(() => ofType("r1", "gates.finished").length === 3);
    await hub.command("d2", deliverOf(must(ofType("r1", "diff.captured").at(-1)?.tree)));
    await waitFor(() => ofType("r1", "delivery.finished").length === 2);
    expect(ofType("r1", "delivery.finished")[1]).toMatchObject({ ok: true });
    expect(gitT(repo.origin, "show", "-s", "--format=%P", `refs/heads/${BRANCH}`)).toBe(answer.merge_commit_sha);
  });

  it("removes what a gate left in the clone, so the next captured change is the merged one", async () => {
    const { commit } = await delivered();
    writeFileSync(join(clone(), "snap.txt"), "left by a gate\n");
    put(clone(), "out/deep/report.txt", "left\n");
    const answer = await merge(command(commit, pushBase((dir) => put(dir, "base.txt", "base\n"))));
    expect(answer).toMatchObject({ ok: true });
    expect(existsSync(join(clone(), "snap.txt"))).toBe(false);
    expect(existsSync(join(clone(), "out/deep/report.txt"))).toBe(false);
    await hub.command("g2", { type: "gates.run", run_id: "r1", round: 2 });
    await waitFor(() => ofType("r1", "gates.finished").length === 3);
    expect(ofType("r1", "diff.captured").at(-1)).toMatchObject({ tree: answer.tree });
  });

  it("reports the paths of a conflict and leaves the clone as it was", async () => {
    const { commit } = await delivered((dir) => put(dir, "src/app.py", "print(2)\n"));
    const base = pushBase((dir) => put(dir, "src/app.py", "print(3)\n"));
    const before = { refs: gitT(clone(), "for-each-ref", "refs/heads"), status: gitT(clone(), "status", "--porcelain") };
    expect(await merge(command(commit, base))).toMatchObject({ ok: false, code: "conflict", paths: ["src/app.py"] });
    expect({ refs: gitT(clone(), "for-each-ref", "refs/heads"), status: gitT(clone(), "status", "--porcelain") }).toEqual(before);
    expect(readFileSync(join(clone(), "src/app.py"), "utf8")).toBe("print(2)\n");
    expect(record()).toMatchObject({ base_sha: repo.base_sha, delivery: { commit_sha: commit } });
  });

  it("names only the first conflicting paths and counts the rest", async () => {
    const many = (text: string) => (dir: string) => {
      for (let i = 0; i < 25; i++) put(dir, `f/${String(i).padStart(2, "0")}.txt`, text);
    };
    const { commit } = await delivered(many("ours\n"));
    const answer = await merge(command(commit, pushBase(many("theirs\n"))));
    expect(answer).toMatchObject({ ok: false, code: "conflict", paths_left_out: 5 });
    expect(answer.paths).toHaveLength(20);
  });

  it("merges renames, a binary file, a file mode, a symlink and a submodule as git does", async () => {
    const body = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    const first = pushBase((dir) => put(dir, "old.txt", `${body}\n`));
    gitT(repo.source, "pull", "-q");
    const { commit } = await delivered((dir) => writeFileSync(join(dir, "old.txt"), `${body}\nours\n`));
    const base = pushBase((dir) => {
      gitT(dir, "mv", "old.txt", "new.txt");
      put(dir, "bin.dat", Buffer.from([0, 1, 2, 255, 0]));
      put(dir, "run.sh", "#!/bin/sh\n");
      chmodSync(join(dir, "run.sh"), 0o755);
      symlinkSync("/etc/passwd", join(dir, "link"));
      put(dir, ".gitmodules", '[submodule "lib"]\n\tpath = lib\n\turl = file:///nowhere\n');
      gitT(dir, "add", "-A");
      gitT(dir, "update-index", "--add", "--cacheinfo", `160000,${repo.base_sha},lib`);
      gitT(dir, "commit", "-q", "-m", "submodule");
      mkdirSync(join(dir, "lib"), { recursive: true });
    });
    const answer = await merge(command(commit, base, 1, { from_base_sha: first }));
    expect(answer).toMatchObject({ ok: true });
    expect(gitT(clone(), "show", `${answer.tree}:new.txt`)).toBe(`${body}\nours`);
    const entries = gitT(clone(), "ls-tree", must(answer.tree));
    expect(entries).toMatch(/^100755 blob \w+\trun\.sh$/m);
    expect(entries).toMatch(/^120000 blob \w+\tlink$/m);
    expect(entries).not.toMatch(/\told\.txt$/m);
    expect(readFileSync(join(clone(), "bin.dat"))).toEqual(Buffer.from([0, 1, 2, 255, 0]));
  });

  it("runs no merge driver of the user's git config, and reads the attributes of the delivered commit only", async () => {
    // Every test of this file has a config that sets a driver for all files; afterEach checks that it never ran.
    const { commit } = await delivered((dir) => put(dir, "src/app.py", "print(2)\n"));
    // An untracked file of a gate would otherwise turn the conflict into a silent union.
    writeFileSync(join(clone(), ".gitattributes"), "*.py merge=union\n");
    const base = pushBase((dir) => put(dir, "src/app.py", "print(3)\n"));
    expect(await merge(command(commit, base))).toMatchObject({ ok: false, code: "conflict", paths: ["src/app.py"] });
  });

  it("runs no driver that an attribute of the repo names", async () => {
    const { commit } = await delivered((dir) => {
      put(dir, "src/app.py", "print(2)\n");
      put(dir, ".gitattributes", "*.py merge=evil\n");
    });
    const base = pushBase((dir) => put(dir, "src/app.py", "print(3)\n"));
    expect(await merge(command(commit, base))).toMatchObject({ ok: false, code: "conflict", paths: ["src/app.py"] });
  });

  it("refuses a clone whose own config names a merge driver", async () => {
    const { commit, tree } = await delivered();
    const base = pushBase((dir) => put(dir, "base.txt", "base\n"));
    gitT(clone(), "config", "merge.other.driver", `touch ${hostile.ran}`);
    const answer = await mergeBase(inputOf(commit, tree, base), () => {});
    expect(answer).toMatchObject({ ok: false, code: "failed", error: expect.stringContaining("merge.other.driver") });
    // Through the runner the changed config is found before that.
    expect(await merge(command(commit, base))).toMatchObject({ ok: false, code: "run_untrusted" });
  });

  it("refuses a base that moved again, and names its commit now", async () => {
    const { commit } = await delivered();
    const asked = pushBase((dir) => put(dir, "a.txt", "a\n"));
    const now = pushBase((dir) => put(dir, "b.txt", "b\n"));
    expect(await merge(command(commit, asked))).toMatchObject({ ok: false, code: "base_moved", base_sha_now: now });
    expect(record().base_sha).toBe(repo.base_sha);
  });

  it("refuses a base branch that was rewritten", async () => {
    const { commit } = await delivered();
    const base = pushBase((dir) => {
      gitT(dir, "checkout", "-q", "--orphan", "fresh");
      put(dir, "other.txt", "x\n");
    }, "--force");
    expect(await merge(command(commit, base))).toMatchObject({ ok: false, code: "base_rewritten" });
  });

  it.each([
    ["another commit", (c: MergeBase) => ({ ...c, commit_sha: "a".repeat(40) })],
    ["another old base", (c: MergeBase) => ({ ...c, from_base_sha: "a".repeat(40) })],
    ["another branch", (c: MergeBase) => ({ ...c, branch: "feature/GH-13" })],
    ["another project", (c: MergeBase) => ({ ...c, repo: "acmeco/other" })],
  ])("refuses %s than the one it delivered", async (_name, change) => {
    const { commit } = await delivered();
    const base = pushBase((dir) => put(dir, "base.txt", "base\n"));
    expect(await merge(change(command(commit, base)))).toMatchObject({ ok: false, code: "not_delivered" });
    expect(existsSync(join(clone(), "base.txt"))).toBe(false);
  });

  it("refuses a change that was never delivered", async () => {
    makeRunner();
    await throughRoundOne();
    const base = pushBase((dir) => put(dir, "base.txt", "base\n"));
    expect(await merge(command("a".repeat(40), base))).toMatchObject({ ok: false, code: "not_delivered" });
  });

  it("refuses when the new base already holds the change, or brings a file the runner put there", async () => {
    put(ws, ".claude/agents/scout.md", "scout\n");
    const { commit } = await delivered(undefined, { kit_root: ws });
    const same = pushBase((dir) => put(dir, "ok.txt", "ok\n"));
    expect(await merge(command(commit, same))).toMatchObject({ ok: false, code: "nothing_left" });
    const kit = must(record().protected[0]).slice(clone().length + 1);
    const base = pushBase((dir) => {
      rmSync(join(dir, "ok.txt"));
      put(dir, kit, "theirs\n");
    });
    expect(await merge(command(commit, base, 2))).toMatchObject({ ok: false, code: "kit_file", paths: [kit] });
  });

  it("refuses when the kit hook refuses the message", async () => {
    const { commit } = await delivered();
    const hook = join(ws, "agent-docs", "hooks", "commit-msg");
    mkdirSync(join(hook, ".."), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho no merges; exit 1\n", { mode: 0o755 });
    const base = pushBase((dir) => put(dir, "base.txt", "base\n"));
    expect(await merge(command(commit, base))).toMatchObject({ ok: false, code: "message_refused", error: expect.stringContaining("no merges") });
  });

  it("refuses a clone that was tampered with", async () => {
    const { commit } = await delivered();
    const base = pushBase((dir) => put(dir, "base.txt", "base\n"));
    writeFileSync(join(clone(), ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch ${join(root, "RAN")}\n`, { mode: 0o755 });
    expect(await merge(command(commit, base))).toMatchObject({ ok: false, code: "run_untrusted" });
    expect(existsSync(join(root, "RAN"))).toBe(false);
  });

  it("answers a repeated command with its first result, also after a restart", async () => {
    const { commit } = await delivered();
    const cmd = command(commit, pushBase((dir) => put(dir, "base.txt", "base\n")));
    const first = await merge(cmd);
    await stopRunner(must(runners[0]));
    pushBase((dir) => put(dir, "later.txt", "later\n"));
    await restartRunner();
    expect(await merge(cmd)).toEqual(first);
    expect(await merge(cmd, "another-frame")).toEqual(first);
    expect(record().base_merges).toHaveLength(1);
  });

  it("refuses a used id for another base, commit or branch, and leaves the clone and the record as they are", async () => {
    const { commit } = await delivered();
    const cmd = command(commit, pushBase((dir) => put(dir, "base.txt", "base\n")));
    const first = await merge(cmd);
    const [head, kept] = [gitT(clone(), "rev-parse", "HEAD"), record()];
    for (const other of [{ base_sha: pushBase((dir) => put(dir, "later.txt", "later\n")) }, { commit_sha: "9".repeat(40) }, { branch: "feature/GH-13" }]) {
      expect(await merge({ ...cmd, ...other }), JSON.stringify(other)).toEqual({ type: "base.merged", command_id: cmd.command_id, ok: false, commit_sha: cmd.commit_sha, from_base_sha: cmd.from_base_sha, base_sha: cmd.base_sha, ...("branch" in other ? {} : other), code: "command_seen", error: "nothing was merged" });
    }
    expect([gitT(clone(), "rev-parse", "HEAD"), record()]).toEqual([head, kept]);
    expect(await merge(cmd)).toEqual(first);
  });

  it("puts the clone back when a crash left it in the middle of the checkout", async () => {
    const { tree } = await delivered();
    const base = pushBase((dir) => put(dir, "base.txt", "base\n"));
    await stopRunner(must(runners[0]));
    gitT(clone(), "fetch", "-q", "origin");
    gitT(clone(), "update-ref", `refs/heads/${BRANCH}`, base);
    gitT(clone(), "read-tree", "--reset", "-u", base);
    const cut = JSON.parse(readFileSync(join(runDir(), RUN_RECORD), "utf8")) as Record<string, unknown>;
    const guards = ["settings_guard", "instructions_guard", "claude_nested", "claude_top"];
    const kept = Object.fromEntries(Object.entries(cut).filter(([key]) => guards.includes(key)));
    expect(Object.keys(kept).length).toBeGreaterThan(0);
    // As the runner stores it before the checkout: without the guards of the files that the checkout changes.
    writeFileSync(join(runDir(), RUN_RECORD), JSON.stringify({ ...Object.fromEntries(Object.entries(cut).filter(([key]) => !guards.includes(key))), base_checkout_open: true }));
    await restartRunner();
    await waitFor(() => record().base_checkout_open === undefined);
    expect(record()).toMatchObject(kept);
    expect(existsSync(join(clone(), "base.txt"))).toBe(false);
    await hub.command("g2", { type: "gates.run", run_id: "r1", round: 2 });
    await waitFor(() => ofType("r1", "gates.finished").length === 3);
    expect(ofType("r1", "diff.captured").at(-1)).toMatchObject({ base_sha: repo.base_sha, tree, files: [{ path: "ok.txt" }] });
  });

  it("puts the clone back when the new state of the run cannot be saved", async () => {
    const { commit, tree } = await delivered();
    const base = pushBase((dir) => put(dir, "base.txt", "base\n"));
    const steps: string[] = [];
    const input = { ...inputOf(commit, tree, base), checkout: { starts: () => void steps.push("starts"), ended: () => void steps.push("ended") } };
    const answer = await mergeBase(input, () => {
      steps.push(existsSync(join(clone(), "base.txt")) ? "checked out" : "not checked out");
      throw new Error("disk full");
    });
    expect(answer).toMatchObject({ ok: false, code: "failed", error: "disk full" });
    expect(steps).toEqual(["starts", "checked out", "ended"]);
    expect(existsSync(join(clone(), "base.txt"))).toBe(false);
    expect(readFileSync(join(clone(), "ok.txt"), "utf8")).toBe("ok\n");
    expect(gitT(clone(), "rev-parse", "HEAD")).toBe(repo.base_sha);
  });

  it("refuses while a session is at work in the clone", async () => {
    const messages = loadFixture(FIXTURES.toolUse).filter((message) => message.type !== "result");
    const { commit } = await delivered(undefined, {}, createFakeDriver({ messages, distinctSessionIds: true }));
    expect(await hub.command("s1", implementStart)).toMatchObject({ ok: true });
    const base = pushBase((dir) => put(dir, "base.txt", "base\n"));
    expect(await merge(command(commit, base))).toMatchObject({ ok: false, code: "session_at_work" });
    expect(existsSync(join(clone(), "base.txt"))).toBe(false);
  });

  it("starts no session while the base merge is at work, and refuses round 0 on a new base without one", async () => {
    const { commit } = await delivered();
    const base = pushBase((dir) => put(dir, "base.txt", "base\n"));
    expect(await hub.command("g", { type: "gates.run", run_id: "r1", round: 0, base_merge: 1 })).toMatchObject({ ok: false });
    const cmd = command(commit, base);
    const [accepted, session] = await Promise.all([hub.command(cmd.command_id, cmd), hub.command("s1", implementStart)]);
    expect(accepted.ok).toBe(true);
    expect(session).toMatchObject({ ok: false, error: expect.stringContaining("new base is being merged") });
    await waitFor(() => answers().length === 1);
    expect(must(answers()[0]).merge_commit_sha).toMatch(HEX);
  });

  // A gate that takes the write permission from a folder; the clean-up of the test needs it back.
  async function withLocked(folder: string, act: () => Promise<void>): Promise<void> {
    chmodSync(join(clone(), folder), 0o555);
    try {
      await act();
    } finally {
      chmodSync(join(clone(), folder), 0o755);
    }
  }

  it.skipIf(process.getuid?.() === 0).each<[string, string, string]>([
    ["with a file the base changed", "src", "src/app.py"],
    ["with a file that a gate left", "out/deep", "base.txt"],
    // The checkout writes the file all the same: the index of the clone holds the delivered one.
    ["with a file that a gate changed as the base did", "src", "src/app.py"],
  ])("a folder without write permission %s is a plain failure, and the delivered change stays", async (name, folder, changed) => {
    const { commit, tree } = await delivered();
    if (name.includes("as the base did")) put(clone(), changed, "print(3)\n");
    if (folder !== "src") put(clone(), `${folder}/report.txt`, "left\n");
    const base = pushBase((dir) => put(dir, changed, "print(3)\n"));
    const cmd = command(commit, base);
    await withLocked(folder, async () => {
      expect(await merge(cmd)).toMatchObject({ ok: false, code: "failed", error: expect.stringContaining(`"${folder}" of the clone cannot be changed`) });
    });
    expect(record()).toMatchObject({ base_sha: repo.base_sha });
    expect(record().tampered).toBeUndefined();
    expect(readFileSync(join(clone(), "ok.txt"), "utf8")).toBe("ok\n");
    expect(await hub.command("d2", deliverOf(tree))).toMatchObject({ ok: true });
    await waitFor(() => ofType("r1", "delivery.finished").length === 2);
    expect(ofType("r1", "delivery.finished")[1]).toMatchObject({ ok: true, commit_sha: commit });
  });

  it("runs round 0 on the new base also when the runner restarted after the base merge", async () => {
    const { commit } = await delivered();
    await merge(command(commit, pushBase((dir) => put(dir, "base.txt", "base\n"))));
    const before = ofType("r1", "gates.finished").length;
    await stopRunner(must(runners[0]));
    await restartRunner();
    expect(await hub.command("g0", { type: "gates.run", run_id: "r1", round: 0, base_merge: 1 })).toMatchObject({ ok: true });
    await waitFor(() => ofType("r1", "gates.finished").length > before);
    expect(ofType("r1", "gates.finished").at(-1)).toMatchObject({ round: 0 });
  });

  it("says that the base merge is at work, not that the clone was tampered with, to a session and to a delivery", async () => {
    const { commit, tree } = await delivered();
    const base = pushBase((dir) => put(dir, "base.txt", "base\n"));
    await hub.command("s1", implementStart);
    await waitFor(() => ofType("r1", "turn.ended").length === 1);
    const session_id = must(hub.events("r1").find((e) => e.event.type === "session.started")?.session_id);
    // A clone that reads as tampered while the merge is at work.
    writeFileSync(join(clone(), ".git", "hooks", "post-checkout"), "#!/bin/sh\n", { mode: 0o755 });
    const cmd = command(commit, base);
    const [, ...others] = await Promise.all([
      hub.command(cmd.command_id, cmd),
      hub.command("s2", { ...implementStart, stage: "review" } as Command),
      hub.command("s3", { type: "session.send", run_id: "r1", session_id, text: "go on" }),
      hub.command("d2", deliverOf(tree)),
    ]);
    for (const result of others) expect(result).toMatchObject({ ok: false, error: expect.stringContaining("new base is being merged") });
    await waitFor(() => answers().length === 1);
  });
});
