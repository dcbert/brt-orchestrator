import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Command, RunnerFrame } from "@brt/protocol";
import { gitT, must, waitFor } from "../testing/test-support.ts";
import { GATES, clonePath, gh, hub, logs, makeRunner, ofType, repo, restartRunner, root, runners, stateDir, stopRunner, useTicketFixture, writeGates, ws } from "../testing/ticket-test-support.ts";

const TITLE = "Grüße: add a greeting; $(touch pwned) `id` GH-7";
const COMMIT = "feat: grüße from a typed task";

const start = (run_id = "r1", over: Partial<Extract<Command, { kind: "ticket" }>> = {}): Command => ({
  type: "run.start",
  kind: "ticket",
  run_id,
  repo: "solar",
  task: { title: TITLE, text: "Subject: [PATCH] not a header\n---\ndiff --git a/x b/x\n" },
  limits: {},
  ...over,
});
const keep = (tree: string, run_id = "r1"): Command => ({ type: "run.keep", run_id, tree, commit_title: COMMIT });

// Stands for the forge: every git call that reaches origin lands here.
let remote: Server;
let asked: string[];

async function watchOrigin(): Promise<void> {
  asked = [];
  remote = createServer((req, res) => {
    asked.push(req.url ?? "");
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => remote.listen(0, "127.0.0.1", resolve));
  const address = remote.address() as { port: number };
  gitT(repo.source, "remote", "set-url", "origin", `http://127.0.0.1:${address.port}/up.git`);
}

// Every kind of change a tree can hold.
function seed(): void {
  writeFileSync(join(repo.source, "gone.txt"), "gone\n");
  writeFileSync(join(repo.source, "old name.txt"), "one\ntwo\nthree\nfour\nfive\n");
  writeFileSync(join(repo.source, "tool.sh"), "#!/bin/sh\n");
  writeFileSync(join(repo.source, "windows.txt"), "a\r\nb\r\n");
  gitT(repo.source, "add", "-A");
  gitT(repo.source, "commit", "-q", "-m", "more files");
  gitT(repo.source, "push", "-q", "origin", "HEAD:main");
}

function change(clone: string): void {
  writeFileSync(join(clone, "ok.txt"), "ok\n");
  writeFileSync(join(clone, "picture.bin"), Buffer.from([0, 1, 2, 255, 0, 13, 10, 7]));
  writeFileSync(join(clone, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  writeFileSync(join(clone, "windows.txt"), "a\r\nB  \r\n");
  writeFileSync(join(clone, "no newline.txt"), "From here\n-- \nend");
  rmSync(join(clone, "gone.txt"));
  renameSync(join(clone, "old name.txt"), join(clone, "new name.txt"));
  chmodSync(join(clone, "tool.sh"), 0o755);
  symlinkSync("ok.txt", join(clone, "link"));
}

async function throughGates(run = "r1", edit: (clone: string) => void = change): Promise<string> {
  expect(await hub.command(`s-${run}`, start(run))).toMatchObject({ ok: true });
  await hub.command(`b-${run}`, { type: "gates.run", run_id: run, round: 0 });
  await waitFor(() => ofType(run, "gates.finished").length === 1);
  edit(clonePath(run));
  await hub.command(`g-${run}`, { type: "gates.run", run_id: run, round: 1 });
  await waitFor(() => ofType(run, "gates.finished").length === 2);
  return must(ofType(run, "diff.captured")[0]?.tree);
}

const finished = async (count = 1) => {
  await waitFor(() => ofType("r1", "delivery.finished").length >= count);
  return must(ofType("r1", "delivery.finished")[count - 1]);
};

// A file of three days ago whose date passed, found due more than a day ago.
function makeDue(): void {
  const ago = (hours: number): Date => new Date(Date.now() - hours * 3_600_000);
  utimesSync(join(stateDir, "kept", "r1.patch"), ago(72), ago(72));
  writeFileSync(join(stateDir, "kept", "r1.patch.json"), JSON.stringify({ made_at: ago(72), expires_at: ago(48), due_since: ago(25) }));
}

let asks = 0;
async function download(sha256: string, run_id = "r1"): Promise<Extract<RunnerFrame, { type: "change.content" }>> {
  const request_id = `d${++asks}`;
  return hub.ask({ type: "change.read", request_id, run_id, sha256 }, "change.content", (frame) => frame.request_id === request_id);
}

describe("runs with a typed task", () => {
  useTicketFixture();
  beforeEach(async () => {
    seed();
    await watchOrigin();
  });
  afterEach(() => void remote.close());

  it("keeps the approved tree as a patch that git am applies, and calls no forge and no remote", async () => {
    makeRunner();
    const tree = await throughGates();
    const prepared = must(ofType("r1", "workspace.prepared")[0]);
    expect(prepared.base_date).toBe(gitT(repo.source, "show", "-s", "--format=%cs", prepared.base_sha));
    const reflog = join(clonePath("r1"), ".git", "logs", "refs", "heads", must(prepared.branch));
    const before = readFileSync(reflog, "utf8");
    expect(prepared).toMatchObject({ fetched: false, base_ref: "origin/main", branch: expect.stringMatching(/^feature\/grusse-add-a-greeting-touch-pwned-id-gh-r1$/) });
    expect(prepared).not.toHaveProperty("remote_branch");
    expect(prepared).not.toHaveProperty("forge");
    expect(ofType("r1", "ticket.fetched")).toEqual([]);

    expect(await hub.command("k1", keep(tree))).toMatchObject({ ok: true });
    const done = await finished();
    expect(done).toMatchObject({ ok: true, command_id: "k1", branch: prepared.branch });
    expect(done).not.toHaveProperty("pr_url");
    // No ref moves, so git writes no reflog: a file of the clone that a session can turn into a link.
    expect(gitT(clonePath("r1"), "rev-parse", `refs/heads/${prepared.branch}`)).toBe(prepared.base_sha);
    expect(readFileSync(reflog, "utf8")).toBe(before);
    expect(gitT(clonePath("r1"), "rev-parse", `${done.commit_sha}^`)).toBe(prepared.base_sha);

    const kept = must(done.kept);
    const bytes = Buffer.from(must((await download(kept.sha256)).data), "base64");
    expect(bytes.length).toBe(kept.bytes);
    expect(kept.path).toBe(join(stateDir, "kept", "r1.patch"));
    expect(statSync(join(stateDir, "kept", "r1.patch")).mode & 0o777).toBe(0o600);
    const patch = join(root, "change.patch");
    writeFileSync(patch, bytes);
    const mine = join(root, "mine");
    gitT(root, "clone", "-q", repo.origin, mine);
    // The settings of a person that would change a file while git applies it.
    gitT(mine, "config", "apply.whitespace", "fix");
    gitT(mine, "switch", "-q", "-c", must(prepared.branch), prepared.base_sha);
    gitT(mine, "am", "-q", "--keep-cr", "--whitespace=nowarn", patch);
    expect(gitT(mine, "rev-parse", "HEAD^{tree}")).toBe(tree);
    expect(gitT(mine, "log", "-1", "--format=%s")).toBe(COMMIT);

    expect(asked).toEqual([]);
    expect(gh.calls()).toEqual([]);
    expect(gitT(repo.origin, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
    expect(logs("r1")).toEqual(expect.arrayContaining([expect.stringContaining("nothing is fetched and nothing will be pushed")]));
  });

  it("answers the same commit again, also after a restart, and hands out the file after the workspace is gone", async () => {
    const { runner } = makeRunner();
    const tree = await throughGates();
    await hub.command("k1", keep(tree));
    const first = await finished();
    await hub.command("k1", keep(tree));
    await stopRunner(runner);
    await restartRunner();
    await hub.command("k2", keep(tree));
    await waitFor(() => ofType("r1", "delivery.finished").some((e) => e.command_id === "k2"));
    expect(ofType("r1", "delivery.finished").at(-1)).toMatchObject({ ok: true, commit_sha: first.commit_sha, kept: first.kept });

    rmSync(join(stateDir, "runs", "r1"), { recursive: true, force: true });
    const sha = must(first.kept).sha256;
    expect(await download(sha)).toHaveProperty("data");
    writeFileSync(join(stateDir, "kept", "r1.patch"), "something else\n");
    expect(await download(sha)).toMatchObject({ error_code: "changed" });
    rmSync(join(stateDir, "kept", "r1.patch"));
    expect(await download(sha)).toMatchObject({ error_code: "gone" });
    expect(await download(sha, "../r1")).toMatchObject({ error_code: "gone" });
    expect(asked).toEqual([]);
  });

  it("says until when the file is there, and removes it after that time, also after a restart", async () => {
    const config = { kept_change_days: 30 };
    const { runner } = makeRunner(undefined, null, config);
    const tree = await throughGates();
    const before = Date.now();
    await hub.command("k1", keep(tree));
    const kept = must((await finished()).kept);
    const days = (Date.parse(must(kept.expires_at)) - before) / 86_400_000;
    expect(days).toBeGreaterThanOrEqual(30);
    expect(days).toBeLessThan(31);
    await stopRunner(runner);
    const second = await restartRunner(undefined, null, config);
    expect(await download(kept.sha256)).toHaveProperty("data");

    await stopRunner(second.runner);
    makeDue();
    await restartRunner(undefined, null, config);
    expect(await download(kept.sha256)).toMatchObject({ error_code: "gone" });
    expect(existsSync(join(stateDir, "kept", "r1.patch"))).toBe(false);
  });

  it("answers a download with the whole file or with gone while the file is removed", async () => {
    makeRunner(undefined, null, { kept_change_days: 30, sweep_ms: 5 });
    const tree = await throughGates();
    await hub.command("k1", keep(tree));
    const kept = must((await finished()).kept);
    const whole = must((await download(kept.sha256)).data);
    makeDue();
    let answer = await download(kept.sha256);
    while (answer.data !== undefined) {
      expect(answer.data).toBe(whole);
      answer = await download(kept.sha256);
    }
    expect(answer.error_code).toBe("gone");
  });

  it("refuses every command that would reach a remote", async () => {
    makeRunner();
    const tree = await throughGates();
    const refused = { ok: false, error: expect.stringContaining("nothing is pushed") };
    expect(await hub.command("p1", { type: "run.deliver", run_id: "r1", tree, commit_title: COMMIT, pr_title: COMMIT, pr_body: "" })).toMatchObject(refused);
    expect(await hub.command("p2", { type: "run.push_branch", run_id: "r1", commit_title: COMMIT, trees: [{ tree }] })).toMatchObject(refused);
    expect(await hub.command("p3", { type: "ticket.comment", run_id: "r1" })).toMatchObject(refused);
    expect(asked).toEqual([]);
    expect(gh.calls()).toEqual([]);
  });

  it("does not keep a change that is over the size limit of a download, and keeps the next one", async () => {
    makeRunner();
    const tree = await throughGates("r1", (clone) => {
      writeFileSync(join(clone, "ok.txt"), "ok\n");
      writeFileSync(join(clone, "big.bin"), randomBytes(9 * 1024 * 1024));
    });
    await hub.command("k1", keep(tree));
    expect(await finished()).toMatchObject({ ok: false, failed_step: "commit", error: expect.stringMatching(/over the limit of 8 MiB/) });
    expect(existsSync(join(stateDir, "kept", "r1.patch"))).toBe(false);

    rmSync(join(clonePath("r1"), "big.bin"));
    await hub.command("g2", { type: "gates.run", run_id: "r1", round: 2 });
    await waitFor(() => ofType("r1", "gates.finished").length === 3);
    const next = must(ofType("r1", "diff.captured")[1]?.tree);
    await hub.command("k2", keep(next));
    const done = await finished(2);
    expect(done).toMatchObject({ ok: true });
    expect(gitT(clonePath("r1"), "rev-parse", `${done.commit_sha}^`)).toBe(must(ofType("r1", "workspace.prepared")[0]).base_sha);
  });

  it("asks the commit-msg hook of the kit first", async () => {
    execFileSync("mkdir", ["-p", join(ws, "agent-docs", "hooks")]);
    writeFileSync(join(ws, "agent-docs", "hooks", "commit-msg"), "#!/bin/sh\necho refused by the hook\nexit 1\n", { mode: 0o755 });
    makeRunner();
    const tree = await throughGates();
    await hub.command("k1", keep(tree));
    expect(await finished()).toMatchObject({ ok: false, failed_step: "commit_msg", error: "refused by the hook" });
  });

  it("makes the commit again when git has removed it, as no ref holds it", async () => {
    makeRunner();
    const tree = await throughGates();
    // The first try commits and then cannot write the file.
    writeFileSync(join(stateDir, "kept"), "not a folder");
    await hub.command("k1", keep(tree));
    expect(await finished()).toMatchObject({ ok: false });
    const sha = must(/unreachable commit ([0-9a-f]+)/.exec(gitT(clonePath("r1"), "fsck", "--unreachable", "--no-reflogs"))?.[1]);
    rmSync(join(clonePath("r1"), ".git", "objects", sha.slice(0, 2), sha.slice(2)));
    rmSync(join(stateDir, "kept"));
    await hub.command("k2", keep(tree));
    expect(await finished(2)).toMatchObject({ ok: true, kept: expect.anything() });
  });

  const prompt: Command = { type: "run.start", kind: "prompt", run_id: "p1", repo: "solar", prompt: "look", limits: {} };

  it("starts a prompt run on a repo that REPOS names local/..., which has no origin", async () => {
    gitT(repo.source, "remote", "remove", "origin");
    const workflow = join(ws, "agent-docs", "workflow.env");
    writeFileSync(workflow, readFileSync(workflow, "utf8").replace("acmeco/solar", "local/solar"));
    makeRunner();
    await hub.command("s1", prompt);
    await waitFor(() => ofType("p1", "session.started").length === 1);
    expect(ofType("p1", "workspace.prepared")[0]).toMatchObject({ base_ref: "main", local_source: repo.source, fetched: false, base_date: expect.any(String) });
    expect(logs("p1")).toEqual(expect.not.arrayContaining([expect.stringContaining("could not fetch")]));
  });

  it("works on a repo of GitLab without a login there, keeps the change as a file, and refuses a ticket", async () => {
    const workflow = join(ws, "agent-docs", "workflow.env");
    writeFileSync(workflow, readFileSync(workflow, "utf8").replace("acmeco/solar", "local/solar"));
    writeGates(GATES);
    makeRunner();
    const tree = await throughGates();
    await hub.command("k1", keep(tree));
    const kept = must((await finished()).kept);
    expect(await download(kept.sha256)).toHaveProperty("data");
    expect(await hub.command("t1", { type: "run.start", kind: "ticket", run_id: "r2", repo: "solar", ticket: { number: 12 }, limits: {} })).toMatchObject({ ok: false, error: expect.stringContaining('start the run with "Type the task"') });
    expect(asked).toEqual([]);
    expect(gh.calls()).toEqual([]);
  });

  it("starts no prompt run on another repo without an origin", async () => {
    gitT(repo.source, "remote", "remove", "origin");
    makeRunner();
    await hub.command("s1", prompt);
    await waitFor(() => ofType("p1", "session.ended").length === 1);
    expect(ofType("p1", "session.ended")[0]).toMatchObject({ outcome: "error", reason: expect.stringContaining('has no "origin" remote') });
  });

  it("runs on a repo without an origin, whose clone gets no remote, and names the folder to copy", async () => {
    gitT(repo.source, "remote", "remove", "origin");
    writeGates(GATES);
    makeRunner();
    const tree = await throughGates();
    expect(ofType("r1", "workspace.prepared")[0]).toMatchObject({ base_ref: "main", local_source: repo.source });
    expect(gitT(clonePath("r1"), "remote")).toBe("");
    await hub.command("k1", keep(tree));
    expect(await finished()).toMatchObject({ ok: true });
    expect(gitT(repo.source, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
    // A ticket of a tracker still needs the origin.
    await runners[0]?.stop();
    await restartRunner();
    expect(await hub.command("t1", { type: "run.start", kind: "ticket", run_id: "r2", repo: "solar", ticket: { number: 12 }, limits: {} })).toMatchObject({ ok: false });
  });
});
