import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REVERT, type Event, type ForgeProject, type RunnerFrame } from "@brt/protocol";
import { createFakeDriver } from "@brt/testkit";
import { createForge, type Forge } from "../forge/adapters.ts";
import { mergeBase } from "./base-merge.ts";
import type { MergeCommand } from "./merge.ts";
import { Harness, toDecision } from "../../../server/src/testing/test-support-delivery.ts";
import { Auth } from "../../../server/src/access/auth.ts";
import { personFromRequest } from "../../../server/src/access/memory-actor.ts";
import { Reverts, revertInputs, type RevertCommand, type RevertRecord } from "./revert.ts";
import { createRunner, type Runner } from "../runs/runner.ts";
import { FakeHub, GhStub, MERGE_SHAS, MergeForgeStub, TOKEN, githubMergeAnswers, gitT, must, waitFor } from "../testing/test-support.ts";
import { createWorkspaceManager, removeTree } from "../workspace/workspace.ts";

// ssh to github.com runs git on the bare repositories below this folder. The runner reads its environment once, when
// its modules load.
const ssh = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join((await import("node:os")).tmpdir(), "brt-revert-ssh-"));
  fs.writeFileSync(path.join(dir, "ssh.sh"), `cmd="\${@: -1}"\ncd "${dir}" && eval "$cmd"\n`);
  process.env.GIT_SSH_COMMAND = `bash ${path.join(dir, "ssh.sh")}`;
  process.env.GIT_SSH_VARIANT = "simple";
  process.env.GIT_CONFIG_GLOBAL = path.join(dir, "gitconfig");
  return dir;
});

afterAll(() => rmSync(ssh, { recursive: true, force: true }));

const PROJECT: ForgeProject = { forge: "github", host: "github.com", path: "acme/solar" };
const ORIGIN = "git@github.com:acme/solar.git";
const PR = "https://github.com/acme/solar/pull/8";
type Finished = Extract<Event, { type: "revert.finished" }>;
type Merged = Extract<Event, { type: "merge.finished" }>;

describe("the revert step of the runner", () => {
  let root: string;
  let bare: string;
  let source: string;
  let seed: string;
  let merge: string;
  let events: Event[];
  let forge: Forge & { created: unknown[]; open: string | null; state: "open" | "closed" | "merged" | null };
  let own: ForgeProject | null;
  let hook: string | null;

  const stateDir = (): string => join(root, "state");
  const dir = (): string => join(stateDir(), "runs", "r1", "revert");
  const record = (): RevertRecord => JSON.parse(readFileSync(join(dir(), "revert.json"), "utf8")) as RevertRecord;
  const branchOf = (sha: string): string => `chore/GH-12-revert-${sha.slice(0, 7)}`;
  const command = (sha = merge, over: Partial<RevertCommand> = {}): RevertCommand => ({
    type: "change_request.revert",
    run_id: "r1",
    command_id: "r1:revert:1",
    repo: "solar",
    project: PROJECT,
    merge_commit: sha,
    delivered_commit: gitT(seed, "rev-list", "--parents", "-n", "1", sha).split(" ").at(-1) as string,
    branch: branchOf(sha),
    title: 'chore(GH-12): revert "feat(GH-12): add the flag"',
    body: "Fixed text.",
    ...over,
  });
  const remoteHeads = (): string => gitT(bare, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
  const commitFile = (path: string, text: string, msg = "change"): string => {
    writeFileSync(join(seed, path), text);
    gitT(seed, "add", ".");
    gitT(seed, "commit", "-q", "-m", msg);
    return gitT(seed, "rev-parse", "HEAD");
  };
  // The git config of the user of the machine.
  const userConfig = (text = ""): void => writeFileSync(join(ssh, "gitconfig"), `[user]\n\tname = t\n\temail = t@example.invalid\n${text}`);
  const pushMain = (): void => void gitT(seed, "push", "-q", "origin", "HEAD:refs/heads/main");

  const reverts = (over: Partial<ConstructorParameters<typeof Reverts>[0]> = {}): Reverts =>
    new Reverts({
      workspaces: createWorkspaceManager({ state_dir: stateDir(), kit_root: null, log: () => {} }),
      source: (alias) => (alias === "solar" ? source : undefined),
      own: async () => (own === null ? null : { project: own, origin: ORIGIN }),
      forge: async () => forge,
      hook,
      emit: (_runId, event) => events.push(event),
      log: () => {},
      ...over,
    });
  const make = async (cmd = command(), r = reverts()): Promise<Finished> => {
    const before = events.length;
    expect(r.make(cmd)).toEqual({ ok: true });
    await waitFor(() => events.length > before && r.busy().length === 0);
    return events.at(-1) as Finished;
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-revert-")));
    mkdirSync(join(ssh, "acme"), { recursive: true });
    userConfig();
    bare = join(ssh, "acme", "solar.git");
    seed = join(root, "seed");
    mkdirSync(seed);
    gitT(seed, "init", "-q", "-b", "main");
    commitFile("a.txt", "one\n", "first");
    gitT(root, "clone", "-q", "--bare", seed, bare);
    gitT(seed, "remote", "add", "origin", bare);
    // The delivery: a branch with one commit, merged with a merge commit; then one more change on main.
    gitT(seed, "checkout", "-q", "-b", "feat/GH-12");
    commitFile("flag.txt", "flag\n", "feat(GH-12): add the flag");
    gitT(seed, "checkout", "-q", "main");
    gitT(seed, "merge", "-q", "--no-ff", "-m", "Merge pull request #7", "feat/GH-12");
    merge = gitT(seed, "rev-parse", "HEAD");
    pushMain();
    source = join(root, "solar");
    gitT(root, "clone", "-q", bare, source);
    gitT(source, "remote", "set-url", "origin", ORIGIN);
    commitFile("later.txt", "later\n");
    pushMain();
    events = [];
    own = PROJECT;
    hook = null;
    forge = {
      name: "github",
      project_pattern: /./,
      project_hint: "",
      created: [],
      open: null,
      state: null,
      findOpen: async () => forge.open,
      create: async (input) => {
        forge.created.push({ ...input, body: readFileSync(input.body_file, "utf8") });
        return (forge.open = PR);
      },
      edit: async () => {
        throw new Error("never edited");
      },
      status: async () => (forge.state === null ? null : { url: PR, state: forge.state, checks: "none" }),
    };
  });
  afterEach(() => {
    removeTree(root);
    rmSync(bare, { recursive: true, force: true });
  });

  it("reverts a merge commit on the current default branch, pushes it once and opens the change request", async () => {
    const base = gitT(seed, "rev-parse", "HEAD");
    const done = await make();
    expect(done).toMatchObject({ ok: true, command_id: "r1:revert:1", branch: branchOf(merge), base_sha: base, pr_url: PR });
    const sha = must(done.commit_sha);
    expect(gitT(bare, "rev-parse", `refs/heads/${branchOf(merge)}`)).toBe(sha);
    expect(gitT(bare, "rev-list", "--parents", "-n", "1", sha)).toBe(`${sha} ${base}`);
    expect(gitT(bare, "rev-parse", `${sha}^{tree}`)).toBe(done.tree);
    expect(gitT(bare, "ls-tree", "--name-only", sha).split("\n")).toEqual(["a.txt", "later.txt"]);
    expect(gitT(bare, "log", "-1", "--format=%s%n%b", sha)).toBe(`chore(GH-12): revert "feat(GH-12): add the flag"\nThis reverts commit ${merge}, which BRT run r1 delivered automatically.`);
    expect(gitT(bare, "rev-parse", "refs/heads/main")).toBe(base);
    expect(forge.created).toMatchObject([{ project: "acme/solar", branch: branchOf(merge), base: "main", title: command().title, body: "Fixed text." }]);
    expect(existsSync(join(dir(), "repo"))).toBe(false);
  });

  it("takes the commands of the real server, and the server merges only what the runner pushed", async () => {
    const h = new Harness(":memory:", { loginRequired: true, autoDeliveryOn: true }, ["ticket", "merge", "change_request_check", REVERT]);
    h.base = "b".repeat(40);
    h.tree = () => "1".repeat(40);
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    const delivered = gitT(seed, "rev-parse", `${merge}^2`);
    h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: delivered, pr_url: "https://github.com/acme/solar/pull/7" });
    h.orchestrator.checkMerges(Date.now() + 61_000);
    const first = h.take("change_request.merge").command as MergeCommand;
    const target = must(first.repos[0]);
    h.emit(id, { type: "merge.finished", command_id: must(first.command_id), kind: "delivery", state: "merged", repos: [{ repo: target.repo, commit_sha: delivered, state: "merged", method: "merge", merge_commit_sha: merge, parents: [target.base_sha, delivered], tree: h.tree(1) }] });
    const person = must(personFromRequest(new Auth(h.store, { mode: "off" }), { headers: {} } as Parameters<typeof personFromRequest>[1]) ?? undefined);
    h.orchestrator.requestRevert(id, { person, actor: { login: "0123abcd" } });

    const done = await make(h.take("change_request.revert").command as RevertCommand);
    expect(done).toMatchObject({ ok: true, pr_url: PR });
    h.emit(id, done);
    expect(h.store.getRun(id)?.revert).toMatchObject({ state: "waiting", commit: done.commit_sha, pr_url: PR });
    h.orchestrator.checkMerges(Date.now() + 61_000);
    const command = h.take("change_request.merge").command as MergeCommand;
    const stored = JSON.parse(readFileSync(join(stateDir(), "runs", id, "revert", "revert.json"), "utf8")) as RevertRecord;
    const [input] = await revertInputs(stored, command, async () => forge);
    expect(input).toMatchObject({ target: { commit_sha: done.commit_sha, base_sha: done.base_sha }, tree: done.tree, base_branch: "main" });
    expect(input).not.toHaveProperty("refused");
  });

  describe("a workspace run", () => {
    const of = (repo: string, over: Partial<RevertCommand> = {}): RevertCommand => command(merge, { repo, command_id: `r1:revert:${repo}:1`, per_repo: true, ...over });
    const both = (): Reverts => reverts({ source: (alias) => (alias === "solar" || alias === "web" ? source : undefined) });
    const folder = (repo: string): string => join(stateDir(), "runs", "r1", `revert-${repo}`);

    it("keeps one revert per repo: the second does not see the first, and a repeated command gives the answer of its own", async () => {
      const r = both();
      const first = await make(of("solar"), r);
      expect(first).toMatchObject({ ok: true, command_id: "r1:revert:solar:1" });
      const second = await make(of("web", { branch: "chore/GH-12-revert-abcdef0" }), r);
      expect(second).toMatchObject({ ok: true, command_id: "r1:revert:web:1", branch: "chore/GH-12-revert-abcdef0" });
      expect(existsSync(dir())).toBe(false);
      expect([folder("solar"), folder("web")].map((path) => (JSON.parse(readFileSync(join(path, "revert.json"), "utf8")) as RevertRecord).branch)).toEqual([branchOf(merge), "chore/GH-12-revert-abcdef0"]);
      expect(both().make(of("solar"), true)).toEqual({ ok: true });
      expect(events.at(-1)).toEqual(first);
    });

    it("two reverts of one run at the same time both end", async () => {
      const r = both();
      expect(r.make(of("solar"))).toEqual({ ok: true });
      expect(r.make(of("web", { branch: "chore/GH-12-revert-abcdef0" }))).toEqual({ ok: true });
      expect(r.busy()).toEqual(["r1"]);
      await waitFor(() => events.length === 2 && r.busy().length === 0);
      expect(events.map((e) => (e as Finished).ok)).toEqual([true, true]);
    });
  });

  it("reverts a commit with one parent", async () => {
    const squash = commitFile("b.txt", "b\n");
    commitFile("c.txt", "c\n");
    pushMain();
    const done = await make(command(squash));
    expect(done).toMatchObject({ ok: true });
    expect(gitT(bare, "ls-tree", "--name-only", must(done.commit_sha)).split("\n")).toEqual(["a.txt", "c.txt", "flag.txt", "later.txt"]);
  });

  it("fails on a conflict with the paths, and leaves no branch on origin", async () => {
    commitFile("flag.txt", "changed later\n");
    pushMain();
    const heads = remoteHeads();
    const done = await make();
    expect(done).toMatchObject({ ok: false, failed_step: "revert", error: expect.stringContaining("conflict with the revert in flag.txt") });
    expect(done).not.toHaveProperty("commit_sha");
    expect(remoteHeads()).toBe(heads);
    expect(forge.created).toEqual([]);
  });

  describe("whatever git attributes and settings say", () => {
    const ran = (): string => join(root, "ran");
    const run = (exit = 0): string => `"touch ${ran()}; exit ${exit}"`;
    // A delivered line in the file, and then a change of another person: beside that line, or far from it.
    const deliverLine = (path: string, attributes: string, later: "beside" | "far" | "none" = "beside"): string => {
      const lines = Array.from({ length: 12 }, (_, i) => `line ${i}`);
      if (attributes !== "") writeFileSync(join(seed, ".gitattributes"), attributes);
      commitFile(path, `${lines.join("\n")}\n`);
      gitT(seed, "checkout", "-q", "-b", "feat/GH-13");
      commitFile(path, `${["delivered", ...lines].join("\n")}\n`);
      gitT(seed, "checkout", "-q", "main");
      gitT(seed, "merge", "-q", "--no-ff", "-m", "Merge pull request #9", "feat/GH-13");
      const sha = gitT(seed, "rev-parse", "HEAD");
      if (later === "beside") commitFile(path, `${["later", "delivered", ...lines].join("\n")}\n`);
      if (later === "far") commitFile(path, `${["delivered", ...lines, "later"].join("\n")}\n`);
      pushMain();
      return sha;
    };
    const conflicts = async (sha: string, path: string): Promise<void> => {
      const heads = remoteHeads();
      expect(await make(command(sha))).toMatchObject({ ok: false, failed_step: "revert", error: `later changes on the default branch conflict with the revert in ${path}` });
      expect(remoteHeads()).toBe(heads);
      expect(existsSync(ran())).toBe(false);
      expect(existsSync(join(dir(), "repo-merge.git"))).toBe(false);
    };

    it.each<[string, string, string]>([
      ["union for the changelog", "CHANGELOG", "CHANGELOG merge=union\n"],
      ["union for code", "a.ts", "*.ts merge=union\n"],
      ["a driver of the user that keeps our side", "a.ts", "*.ts merge=ours\n"],
      ["no merge", "a.ts", "*.ts -merge\n"],
      ["binary", "a.ts", "*.ts binary\n"],
      ["nothing", "a.ts", ""],
    ])("a later change beside the delivered line is a conflict with %s", async (_name, path, attributes) => {
      userConfig(`[merge "ours"]\n\tdriver = ${run()}\n[merge "union"]\n\tdriver = ${run()}\n[merge]\n\tconflictStyle = diff3\n[rerere]\n\tenabled = true\n\tautoUpdate = true\n`);
      await conflicts(deliverLine(path, attributes), path);
    });

    it.each<[string, () => string]>([
      ["merge.default", () => `[merge]\n\tdefault = mine\n[merge "mine"]\n\tdriver = ${run()}\n`],
      ["core.attributesFile", () => (writeFileSync(join(root, "attributes"), "* merge=union\n"), `[core]\n\tattributesFile = ${join(root, "attributes")}\n`)],
      ["info/attributes of a git template", () => (mkdirSync(join(root, "template", "info"), { recursive: true }), writeFileSync(join(root, "template", "info", "attributes"), "* merge=union\n"), `[init]\n\ttemplateDir = ${join(root, "template")}\n`)],
      ["the config of a git template", () => (mkdirSync(join(root, "template"), { recursive: true }), writeFileSync(join(root, "template", "config"), `[merge]\n\tdefault = mine\n[merge "mine"]\n\tdriver = ${run()}\n`), `[init]\n\ttemplateDir = ${join(root, "template")}\n`)],
    ])("%s of the user does not count", async (_name, config) => {
      userConfig(config());
      await conflicts(deliverLine("a.ts", ""), "a.ts");
    });

    it("a change far from the delivered line stays, and no driver of the user runs", async () => {
      userConfig(`[merge "ours"]\n\tdriver = ${run()}\n`);
      const done = await make(command(deliverLine("a.ts", "*.ts merge=ours\n", "far")));
      expect(done).toMatchObject({ ok: true });
      expect(gitT(bare, "show", `${done.commit_sha}:a.ts`)).toMatch(/^line 0\n[^]*line 11\nlater$/);
      expect(existsSync(ran())).toBe(false);
    });

    it.each(["*.ts -merge\n", "*.ts binary\n", "*.ts merge=union\n"])("a later change anywhere in the file is a conflict with %j", async (attributes) => {
      await conflicts(deliverLine("a.ts", attributes, "far"), "a.ts");
    });

    it("finds a delivered file that was moved later, also when the user switched renames off", async () => {
      userConfig("[merge]\n\trenames = false\n\tdirectoryRenames = true\n[diff]\n\trenames = false\n");
      gitT(seed, "mv", "flag.txt", "moved.txt");
      gitT(seed, "commit", "-q", "-m", "move");
      pushMain();
      expect(await make()).toMatchObject({ ok: false, failed_step: "revert", error: expect.stringContaining("conflict with the revert in") });
    });

    it("runs no filter of the user", async () => {
      userConfig(`[filter "mine"]\n\tclean = ${run()}\n\tsmudge = ${run()}\n\trequired = true\n`);
      expect(await make(command(deliverLine("a.ts", "* filter=mine\n", "far")))).toMatchObject({ ok: true });
      expect(existsSync(ran())).toBe(false);
    });
  });

  it("reverts only a merge of the delivered commit", async () => {
    const heads = remoteHeads();
    const other = "d".repeat(40);
    expect(await make(command(merge, { delivered_commit: other }))).toMatchObject({ ok: false, failed_step: "revert", error: `the commit ${merge} merged ${command().delivered_commit}, not the delivered commit ${other}` });
    expect(remoteHeads()).toBe(heads);
  });

  it("says that the checkout may be shallow when the merge commit has no parent there", async () => {
    rmSync(source, { recursive: true, force: true });
    gitT(seed, "push", "-q", "-f", "origin", `${merge}:refs/heads/main`);
    gitT(root, "clone", "-q", "--depth=1", `file://${bare}`, source);
    gitT(source, "remote", "set-url", "origin", ORIGIN);
    expect(await make()).toMatchObject({ ok: false, failed_step: "revert", error: expect.stringContaining("may be a shallow clone") });
  });

  it("after a base merge it takes back exactly the change of the run, and keeps what the base merge brought in", async () => {
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i}`);
    const base = commitFile("shared.txt", `${lines.join("\n")}\n`);
    pushMain();
    gitT(seed, "checkout", "-q", "-b", "feat/GH-14");
    commitFile("mine.txt", "mine\n");
    const first = commitFile("shared.txt", `${["delivered", ...lines].join("\n")}\n`);
    gitT(seed, "push", "-q", "origin", "feat/GH-14");
    gitT(seed, "checkout", "-q", "main");
    commitFile("other.txt", "other\n");
    const moved = commitFile("shared.txt", `${[...lines, "other"].join("\n")}\n`);
    pushMain();

    // The clone of the run, as after a delivery: at the base, with the delivered tree checked out.
    const clone = join(root, "run", "repo");
    mkdirSync(join(root, "run"));
    gitT(root, "clone", "-q", "-b", "feat/GH-14", bare, clone);
    gitT(clone, "reset", "-q", "--soft", base);
    gitT(clone, "remote", "set-url", "origin", ORIGIN);
    const answer = await mergeBase(
      {
        clone,
        run_dir: join(root, "run"),
        run_id: "r1",
        target: { repo: "acme/solar", branch: "feat/GH-14", commit_sha: first, from_base_sha: base, base_sha: moved },
        base_branch: "main",
        base_sha: base,
        delivered: { commit_sha: first, tree: gitT(seed, "rev-parse", `${first}^{tree}`) },
        hook: null,
        origin_login: null,
        reported_origin: ORIGIN,
        kit_files: [],
        removal: { run_dir: join(root, "run"), quarantine: join(root, "quarantine") },
        signal: new AbortController().signal,
        untrusted: () => null,
        checkout: { starts: () => {}, ended: () => {} },
      },
      () => {},
    );
    expect(answer).toMatchObject({ ok: true });
    const delivered = must(answer.merge_commit_sha);

    gitT(seed, "fetch", "-q", clone, delivered);
    gitT(seed, "merge", "-q", "--no-ff", "-m", "Merge pull request #10", delivered);
    const merged = gitT(seed, "rev-parse", "HEAD");
    commitFile("even-later.txt", "x\n");
    pushMain();
    expect(await make(command(merged, { delivered_commit: first }))).toMatchObject({ ok: false, failed_step: "revert", error: expect.stringContaining("not the delivered commit") });
    const done = await make(command(merged, { delivered_commit: delivered, command_id: "r1:revert:2" }));
    expect(done).toMatchObject({ ok: true });
    // Against the new base, only the later change of another person is left.
    expect(gitT(bare, "diff", "--name-status", moved, must(done.commit_sha))).toBe("A\teven-later.txt");
  });

  it("says that the change request is open when its record cannot be saved after it", async () => {
    const create = forge.create;
    forge.create = async (input, cwd) => {
      mkdirSync(join(dir(), "revert.json.tmp"));
      return create(input, cwd);
    };
    expect(await make()).toMatchObject({ ok: false, failed_step: "record", pr_url: PR, commit_sha: expect.any(String) });
  });

  it("says so when the delivery was taken back already, and when the merge commit left the default branch", async () => {
    gitT(seed, "revert", "--no-edit", "-m", "1", merge);
    pushMain();
    expect(await make()).toMatchObject({ ok: false, failed_step: "revert", error: expect.stringContaining("may be taken back already") });

    gitT(seed, "checkout", "-q", "-B", "main", `${merge}^1`);
    commitFile("other.txt", "x\n");
    gitT(seed, "push", "-q", "-f", "origin", "HEAD:refs/heads/main");
    expect(await make()).toMatchObject({ ok: false, failed_step: "revert", error: expect.stringContaining("not on the default branch any more") });
    expect(remoteHeads()).not.toContain("revert");
  });

  it("refuses a branch that is on origin with other commits, and does not change it", async () => {
    gitT(seed, "push", "-q", "origin", `${merge}^2:refs/heads/${branchOf(merge)}`);
    const heads = remoteHeads();
    expect(await make()).toMatchObject({ ok: false, failed_step: "push", error: expect.stringContaining("already with other commits") });
    expect(remoteHeads()).toBe(heads);
    expect(forge.created).toEqual([]);
  });

  it("changes nothing in the user's checkout, its worktrees and refs, also with work in it", async () => {
    gitT(source, "worktree", "add", "-q", "-b", "mine", join(root, "tree"));
    writeFileSync(join(source, "a.txt"), "not committed\n");
    writeFileSync(join(source, "new.txt"), "new\n");
    const look = (): string =>
      [source, join(root, "tree")].map((at) => gitT(at, "status", "--porcelain")).join("\n") + gitT(source, "for-each-ref") + gitT(source, "worktree", "list") + gitT(source, "stash", "list") + readFileSync(join(source, ".git", "config"), "utf8");
    const before = look();
    expect(await make()).toMatchObject({ ok: true });
    expect(look()).toBe(before);
  });

  it("refuses when the repo of the runner is another project, and does nothing", async () => {
    for (const other of [null, { ...PROJECT, path: "acme/other" }]) {
      own = other;
      const checkout = vi.fn();
      const done = await make(command(), reverts({ workspaces: { runs_dir: join(stateDir(), "runs"), touch: () => {}, checkout } }));
      expect(done).toMatchObject({ ok: false, failed_step: "checkout", error: expect.stringContaining("not github.com/acme/solar") });
      expect(checkout).not.toHaveBeenCalled();
    }
  });

  it("pushes nothing when origin of the clone pushes to another address than the one it compared", async () => {
    const done = await make(command(), reverts({ own: async () => ({ project: PROJECT, origin: "git@github.com:acme/elsewhere.git" }) }));
    expect(done).toMatchObject({ ok: false, failed_step: "push", error: expect.stringContaining("nothing was pushed") });
    expect(remoteHeads()).not.toContain("revert");
  });

  it("lets the kit hook refuse the title on the revert branch, before the push", async () => {
    hook = join(root, "commit-msg");
    writeFileSync(hook, `#!/usr/bin/env bash\necho "refused on $(git symbolic-ref --short HEAD): $(head -1 "$1")" >&2\nexit 1\n`);
    chmodSync(hook, 0o755);
    expect(await make()).toMatchObject({ ok: false, failed_step: "commit_msg", error: `refused on ${branchOf(merge)}: ${command().title}` });
    expect(remoteHeads()).not.toContain("revert");
  });

  it("after a crash behind the push it opens the change request of the pushed commit, and makes no second commit", async () => {
    forge.create = async () => {
      throw new Error("the forge is away");
    };
    const first = await make();
    expect(first).toMatchObject({ ok: false, failed_step: "pr", error: expect.stringContaining("the forge is away") });
    const heads = remoteHeads();
    const kept = record();
    delete kept.finished;
    writeFileSync(join(dir(), "revert.json"), JSON.stringify(kept));
    commitFile("even-later.txt", "x\n");
    pushMain();
    forge.create = async () => (forge.open = PR);
    const r = reverts();
    r.make(command(), true);
    await waitFor(() => events.length === 2);
    expect(events[1]).toMatchObject({ ok: true, commit_sha: first.commit_sha, base_sha: first.base_sha, pr_url: PR });
    expect(remoteHeads().replace(/^refs\/heads\/main .*$/m, "")).toBe(heads.replace(/^refs\/heads\/main .*$/m, ""));
  });

  it("finds the open change request after a lost answer, and repeats a stored answer without any work", async () => {
    forge.create = async () => {
      forge.open = PR;
      throw new Error("timed out");
    };
    const first = await make();
    expect(first).toMatchObject({ ok: true, pr_url: PR });
    const source = vi.fn();
    const r = reverts({ source });
    r.make(command(), true);
    expect(events[1]).toEqual(first);
    expect(source).not.toHaveBeenCalled();
    // A new request of a person: the same branch and change request.
    expect(await make(command(merge, { command_id: "r1:revert:2" }))).toEqual({ ...first, command_id: "r1:revert:2" });
  });

  it("a revert command with a used id: a revert that is made is the answer, and another one is refused without any work", async () => {
    const id = (n: number) => `r1:revert:${n}`;
    const again = async (cmd: RevertCommand): Promise<Finished> => {
      const before = events.length;
      const r = reverts({ source: () => { throw new Error("no work"); } });
      expect(r.make(cmd, true)).toEqual({ ok: true });
      expect(r.busy()).toEqual([]);
      expect(events).toHaveLength(before + 1);
      return events.at(-1) as Finished;
    };
    const cmd = command(merge, { command_id: id(2) });
    const done = await make(cmd);
    expect(done).toMatchObject({ ok: true });
    expect(await again({ ...cmd, command_id: id(1) })).toEqual({ ...done, command_id: id(1) });
    const other = { ...cmd, merge_commit: "9".repeat(40) };
    for (const n of [1, 2]) expect(await again({ ...other, command_id: id(n) })).toMatchObject({ ok: false, command_id: id(n), error: expect.stringContaining("for another revert, so it did nothing") });
  });

  it("opens no second change request when the one of the branch was closed", async () => {
    await make();
    forge.open = null;
    forge.state = "closed";
    expect(await make(command(merge, { command_id: "r1:revert:2" }))).toMatchObject({ ok: false, failed_step: "pr", error: expect.stringContaining("no second one is opened") });
    expect(forge.created).toHaveLength(1);
  });

  it("answers nothing when a shutdown cuts it, and pushes nothing after it", async () => {
    const r = reverts();
    r.make(command());
    await r.stop();
    expect(events).toEqual([]);
    expect(remoteHeads()).not.toContain("revert");
  });

  it("pushes nothing when it cannot save the commit before", async () => {
    mkdirSync(join(dir(), "revert.json.tmp"), { recursive: true });
    const done = await make();
    expect(done).toMatchObject({ ok: false });
    expect(remoteHeads()).not.toContain("revert");
  });

  describe("change_request.merge with kind revert", () => {
    const { base: BASE, commit: COMMIT, merge: MERGE_SHA, tree: TREE } = MERGE_SHAS;
    // The head of the change request in the answers of the fake forge.
    const BRANCH = "feat/GH-12";
    let gh: MergeForgeStub;
    const mergeCommand = (over: Partial<MergeCommand["repos"][number]> = {}): MergeCommand => ({
      type: "change_request.merge",
      run_id: "r1",
      command_id: "m1",
      kind: "revert",
      repos: [{ repo: "acme/solar", branch: BRANCH, commit_sha: COMMIT, base_sha: BASE, method: "merge", require_protection: false, limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] }, ...over }],
    });
    const pushed = (over: Partial<RevertRecord> = {}): void => {
      mkdirSync(dir(), { recursive: true });
      const finished: Finished = { type: "revert.finished", command_id: "r1:revert:1", ok: true, branch: BRANCH, commit_sha: COMMIT, base_sha: BASE, tree: TREE, pr_url: PR };
      writeFileSync(join(dir(), "revert.json"), JSON.stringify({ project: PROJECT, merge_commit: merge, branch: BRANCH, base_branch: "main", commits: [{ sha: COMMIT, base_sha: BASE, tree: TREE }], finished, ...over } satisfies RevertRecord));
    };
    const mergeWith = async (cmd = mergeCommand(), again = false, r = realForge()): Promise<Merged> => {
      const before = events.length;
      expect(r.merge(cmd, cmd.command_id ?? "", again)).toEqual({ ok: true });
      await waitFor(() => events.length > before && r.busy().length === 0);
      return events.at(-1) as Merged;
    };
    const realForge = (): Reverts =>
      reverts({ forge: async () => createForge("github", { gh: gh.bin } as Parameters<typeof createForge>[1], { host: "github.com", host_source: "origin" }) });

    beforeEach(() => {
      gh = new MergeForgeStub(join(root, "bin"), "gh");
      githubMergeAnswers(gh, "acme/solar");
      pushed();
    });

    it("finds the revert of a workspace run by the project and the branch of the command, and never another one", async () => {
      const ofRepo = (repo: string, path: string): void => {
        pushed({ project: { ...PROJECT, path } });
        renameSync(dir(), join(stateDir(), "runs", "r1", `revert-${repo}`));
      };
      ofRepo("api", "acme/api");
      ofRepo("web", "acme/solar");
      expect(await mergeWith()).toMatchObject({ state: "merged", repos: [{ repo: "acme/solar", state: "merged" }] });
      const stored = (repo: string) => JSON.parse(readFileSync(join(stateDir(), "runs", "r1", `revert-${repo}`, "revert.json"), "utf8")) as RevertRecord;
      expect(JSON.stringify(stored("web"))).toContain(MERGE_SHA);
      expect(JSON.stringify(stored("api"))).not.toContain(MERGE_SHA);
      expect(await mergeWith({ ...mergeCommand({ repo: "acme/docs" }), command_id: "m2" })).toMatchObject({ state: "refused" });
      expect(gh.merges()).toHaveLength(1);
    });

    it("merges the pushed commit with a merge commit bound to it, once", async () => {
      expect(await mergeWith()).toMatchObject({ kind: "revert", command_id: "m1", state: "merged", repos: [{ state: "merged", merge_commit_sha: MERGE_SHA, parents: [BASE, COMMIT], tree: TREE }] });
      expect(gh.merges()).toEqual([["pr", "merge", "--merge", `--match-head-commit=${COMMIT}`, "--", "https://github.com/acme/solar/pull/7"]]);
      expect(record()).not.toHaveProperty("merge_open");
      expect(await mergeWith(mergeCommand())).toMatchObject({ state: "merged" });
      expect(gh.merges()).toHaveLength(1);
    });

    it.each<[string, string, Partial<MergeCommand["repos"][number]>]>([
      ["another commit", "not_delivered", { commit_sha: "9".repeat(40) }],
      ["another base", "not_delivered", { base_sha: "9".repeat(40) }],
      ["another branch", "not_delivered", { branch: "feat/GH-13" }],
      ["another project", "not_delivered", { repo: "acme/other" }],
      ["a squash", "method_unsupported", { method: "squash" }],
    ])("refuses %s, and asks the forge nothing", async (_name, code, over) => {
      expect(await mergeWith(mergeCommand(over))).toMatchObject({ state: "refused", repos: [{ state: "refused", code }] });
      expect(gh.calls()).toEqual([]);
    });

    it.each<[string, () => void]>([
      ["no revert", () => rmSync(join(dir(), "revert.json"))],
      ["a revert that failed", () => pushed({ finished: { type: "revert.finished", command_id: "x", ok: false, branch: BRANCH, commit_sha: COMMIT, failed_step: "pr" } })],
      ["a revert whose answer is not stored", () => (pushed(), writeFileSync(join(dir(), "revert.json"), JSON.stringify({ ...record(), finished: undefined })))],
    ])("refuses with %s of this runner", async (_name, prepare) => {
      prepare();
      expect(await mergeWith()).toMatchObject({ state: "refused", repos: [{ code: "not_delivered" }] });
      expect(gh.calls()).toEqual([]);
    });

    it("waits while the forge has no check on the commit, and refuses when the base moved", async () => {
      gh.api(`repos/acme/solar/commits/${COMMIT}/check-runs?filter=latest&per_page=100`, '{"total_count":0,"check_runs":[]}');
      gh.api(`repos/acme/solar/commits/${COMMIT}/check-suites?per_page=100`, '{"total_count":0,"check_suites":[]}');
      expect(await mergeWith()).toMatchObject({ state: "waiting", repos: [{ code: "no_checks" }] });
      const main = readFileSync(join(gh.dir, "answers", "api", "repos_acme_solar_branches_main"), "utf8");
      gh.api("repos/acme/solar/branches/main", main.replaceAll(BASE, "8".repeat(40)));
      expect(await mergeWith()).toMatchObject({ state: "refused", repos: [{ code: "base_moved" }] });
      expect(gh.merges()).toEqual([]);
    });

    it.each(["MERGED", "CLOSED"])("says that the change request is %s", async (state) => {
      const answers = join(gh.dir, "answers");
      const files = readdirSync(answers, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
      for (const file of files) writeFileSync(file, readFileSync(file, "utf8").replaceAll('"OPEN"', `"${state}"`));
      expect(await mergeWith()).toMatchObject({ state: "refused", repos: [{ code: "not_open", change_request: state.toLowerCase() }] });
      expect(gh.merges()).toEqual([]);
    });

    it("a merge command with a used id: only the same command gets the stored result, and no other one merges", async () => {
      const id = (n: number) => `r1:revert-merge:${n}:1`;
      const key = (cmd: MergeCommand) => JSON.stringify(["revert", cmd.repos.map((r) => [r.repo, r.branch, r.commit_sha, r.base_sha, r.method])]);
      const cmd = { ...mergeCommand(), command_id: id(2) };
      const event: Merged = { type: "merge.finished", command_id: id(2), kind: "revert", state: "waiting", repos: [{ repo: "acme/solar", commit_sha: COMMIT, state: "waiting", code: "checks_pending" }] };
      pushed({ merge_last: { id: id(2), key: key(cmd), event } });
      expect(await mergeWith(cmd, true)).toEqual(event);
      const seen = { state: "refused", last_attempt: 2, repos: [{ code: "command_seen" }] };
      expect(await mergeWith({ ...cmd, command_id: id(1) }, true)).toMatchObject({ ...seen, command_id: id(1) });
      expect(await mergeWith({ ...mergeCommand({ method: "squash" }), command_id: id(2) }, true)).toMatchObject({ state: "refused", repos: [{ code: "method_unsupported" }] });
      expect(gh.calls()).toEqual([]);
      expect(await mergeWith({ ...cmd, command_id: id(3) })).toMatchObject({ state: "merged" });
      expect(await mergeWith({ ...cmd, command_id: id(1) }, true)).toMatchObject({ command_id: id(1), state: "merged" });
      expect(gh.merges()).toHaveLength(1);
    });

    it("a command that asks for the result only merges nothing, new or cut short, and finds what is merged", async () => {
      const cmd = mergeCommand();
      const only: MergeCommand = { ...cmd, result_only: true };
      const seen = { state: "refused", repos: [{ code: "command_seen" }] };
      expect(await mergeWith(only)).toMatchObject(seen);
      const key = JSON.stringify(["revert", cmd.repos.map((r) => [r.repo, r.branch, r.commit_sha, r.base_sha, r.method])]);
      pushed({ merge_open: key, merge_last: { id: "m1", key } });
      for (const again of [false, true]) expect(await mergeWith(only, again)).toMatchObject(seen);
      expect(gh.merges()).toEqual([]);
      const merged = await mergeWith({ ...cmd, command_id: "m2" });
      expect(merged).toMatchObject({ state: "merged" });
      expect(await mergeWith({ ...only, command_id: "m2" })).toEqual(merged);
      expect(await mergeWith({ ...only, command_id: "m3" })).toMatchObject({ command_id: "m3", state: "merged" });
      expect(gh.merges()).toHaveLength(1);
    });

    it("runs a step again that a restart cut short, and merges once", async () => {
      const cmd = mergeCommand();
      expect(await mergeWith(cmd)).toMatchObject({ state: "merged" });
      // As a runner leaves it when it stops during the merge call.
      const { merges, ...kept } = record();
      writeFileSync(join(dir(), "revert.json"), JSON.stringify({ ...kept, merge_open: JSON.stringify(["revert", cmd.repos.map((r) => [r.repo, r.branch, r.commit_sha, r.base_sha, r.method])]), merges: [{ kind: "revert", project: "acme/solar", commit_sha: COMMIT, started: true, base_branch: "main", tree: TREE }] }));
      expect(merges).toHaveLength(1);
      expect(await mergeWith(cmd, true)).toMatchObject({ state: "refused", repos: [{ code: "not_open", change_request: "merged", earlier_call: true }] });
      expect(gh.merges()).toHaveLength(1);
      // Done: a repeat of the command starts nothing.
      const r = realForge();
      expect(r.merge(cmd, cmd.command_id ?? "", true)).toEqual({ ok: true });
      expect(r.busy()).toEqual([]);
    });
  });

  describe("in the runner", () => {
    let hub: FakeHub;
    let gh: GhStub;
    let runner: Runner | undefined;
    let ws: string;

    const start = async ({ sweep_ms, ttl = 7, lines }: { sweep_ms?: number; ttl?: number; lines?: string[] } = {}): Promise<Runner> => {
      const seen = hub.frames.length;
      runner = createRunner({
        config: { server_url: hub.url, token: TOKEN, machine_id: "m1", hostname: "h", labels: [], state_dir: stateDir(), capacity: 1, workspace_ttl_days: ttl, fetch_timeout_ms: 5000, ...(lines ? { idle_doctor: true } : {}) },
        repos: new Map([["solar", source]]),
        workspace_root: ws,
        gh: gh.bin,
        driver: createFakeDriver({ messages: [] }),
        hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
        doctor_check_ms: 30,
        log: (_level, message) => void lines?.push(message),
        ...(sweep_ms === undefined ? {} : { sweep_ms }),
      });
      runner.start();
      await waitFor(() => hub.frames.slice(seen).some((f) => f.type === "heartbeat"));
      return runner;
    };
    const finished = (): Finished[] => hub.events("r1").flatMap((e) => (e.event.type === "revert.finished" ? [e.event] : []));

    beforeEach(() => {
      ws = join(root, "ws");
      mkdirSync(join(ws, "agent-docs"), { recursive: true });
      writeFileSync(join(ws, "agent-docs", "workflow.env"), 'REPOS=( "solar|solar|acme/solar" )\n');
      gh = new GhStub(join(root, "gh"));
      hub = new FakeHub();
    });
    afterEach(async () => {
      await runner?.stop();
      await hub.close();
    });

    it("says the capability, makes the revert of a run whose folder is gone, and reads the state of its change request", async () => {
      await start();
      const hello = hub.frames.find((f): f is Extract<RunnerFrame, { type: "hello" }> => f.type === "hello");
      expect(hello?.capabilities).toContain(REVERT);
      expect(await hub.command("r1:revert:1", command())).toMatchObject({ ok: true });
      await waitFor(() => finished().length === 1);
      expect(finished()[0]).toMatchObject({ ok: true, pr_url: "https://github.com/acme/solar/pull/7" });
      expect(gitT(bare, "rev-parse", `refs/heads/${branchOf(merge)}`)).toBe(finished()[0]?.commit_sha);

      gh.set("pr-status.json", JSON.stringify([{ url: PR, state: "OPEN", isCrossRepository: false, headRepositoryOwner: { login: "acme" }, statusCheckRollup: [] }]));
      await hub.command("p1", { type: "pr.status", run_id: "r1", repo: "acme/solar", branch: branchOf(merge) });
      await waitFor(() => hub.frames.some((f) => f.type === "pr.status"));
      expect(hub.frames.find((f) => f.type === "pr.status")).toMatchObject({ branch: branchOf(merge), state: "open" });

      await must(runner).stop();
      await start();
      await hub.command("r1:revert:1", command());
      await waitFor(() => finished().length === 2);
      expect(finished()[1]).toEqual(finished()[0]);
      expect(gh.calls().filter((c) => c[1] === "create")).toHaveLength(1);
    });

    it("stops a revert at work when it shuts down: nothing is made or answered after the stop, and the next start makes it", async () => {
      const started = join(root, "started");
      const bash = (text: string): void => writeFileSync(join(ws, "agent-docs", "hooks", "commit-msg"), `#!/usr/bin/env bash\n${text}\n`, { mode: 0o755 });
      mkdirSync(join(ws, "agent-docs", "hooks"), { recursive: true });
      bash(`touch "${started}"; sleep 1`);
      await start();
      await hub.command("r1:revert:1", command());
      await waitFor(() => existsSync(started));
      await must(runner).stop();
      // The stop waited for the step at work, so its clone is gone and nothing goes on behind it.
      expect(existsSync(join(dir(), "repo"))).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect(finished()).toEqual([]);
      expect(remoteHeads()).not.toContain("revert");
      expect(gh.calls().filter((c) => c[1] === "create")).toEqual([]);

      bash("exit 0");
      await start();
      await hub.command("r1:revert:1", command());
      await waitFor(() => finished().length === 1);
      expect(finished()[0]).toMatchObject({ ok: true });
    });

    it("keeps the folder of a revert at work in the retention sweep, and removes it later", async () => {
      const release = join(root, "release");
      const hookFile = join(ws, "agent-docs", "hooks", "commit-msg");
      mkdirSync(join(ws, "agent-docs", "hooks"), { recursive: true });
      const hookRan = join(root, "started");
      writeFileSync(hookFile, `#!/usr/bin/env bash\ntouch "${hookRan}"; while [ ! -e "${release}" ]; do sleep 0.05; done\n`, { mode: 0o755 });
      await start({ sweep_ms: 20, ttl: 0 });
      await hub.command("r1:revert:1", command());
      await waitFor(() => existsSync(hookRan));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(existsSync(join(dir(), "repo"))).toBe(true);
      writeFileSync(release, "");
      await waitFor(() => finished().length === 1);
      expect(finished()[0]).toMatchObject({ ok: true });
      await waitFor(() => !existsSync(dir()));
    });

    it("holds the idle doctor back while a revert is at work", async () => {
      const release = join(root, "release");
      const hookRan = join(root, "started");
      mkdirSync(join(ws, "agent-docs", "hooks"), { recursive: true });
      writeFileSync(join(ws, "agent-docs", "hooks", "commit-msg"), `#!/usr/bin/env bash\ntouch "${hookRan}"; while [ ! -e "${release}" ]; do sleep 0.05; done\n`, { mode: 0o755 });
      const lines: string[] = [];
      const started = () => lines.some((line) => line.startsWith("doctor solar: running"));
      await start({ lines });
      await hub.command("r1:revert:1", command());
      await waitFor(() => existsSync(hookRan));
      writeFileSync(join(ws, "agent-docs", "gates.json"), JSON.stringify({ solar: { gates: [{ id: "unit", cmd: "true" }] } }));
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(started()).toBe(false);
      writeFileSync(release, "");
      await waitFor(started);
    });

    it("routes a merge of kind revert to the revert it pushed, never to the delivery of the run", async () => {
      await start();
      await hub.command("m1", { type: "change_request.merge", run_id: "r1", command_id: "m1", kind: "revert", repos: [{ repo: "acme/solar", branch: "feat/GH-12", commit_sha: "2".repeat(40), base_sha: "1".repeat(40), method: "merge", require_protection: false, limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] } }] });
      await waitFor(() => hub.events("r1").length === 1);
      expect(hub.events("r1")[0]?.event).toMatchObject({ type: "merge.finished", kind: "revert", command_id: "m1", state: "refused", repos: [{ code: "not_delivered" }] });
    });
  });
});
