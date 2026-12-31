import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Command } from "@brt/protocol";
import { FIXTURES, loadFixture, splitTurns, type DriverMessage, type FakeDriver, type SessionDriver } from "@brt/testkit";
import type * as Deliver from "../delivery/deliver.ts";
import { RUN_RECORD } from "./run-record.ts";
import { filesHolding, gitT, hasGitHttpBackend, must, startGitHttp, waitFor } from "../testing/test-support.ts";
import { clonePath, deliverOf, gh, HASH, hub, makeRunner, ofType, prReports, prStatusJson, repo, restartRunner, root, stateDir, stopRunner, throughRoundOne, ticketStart, useTicketFixture, WORKFLOW_ENV, writeGates, ws } from "../testing/ticket-test-support.ts";

// A test can take the place of the delivery; every other test gets the real one.
const instead = vi.hoisted(() => ({ deliver: undefined as (() => Promise<never>) | undefined }));
vi.mock("../delivery/deliver.ts", async (importOriginal) => {
  const real = await importOriginal<typeof Deliver>();
  return { ...real, deliver: (...args: Parameters<typeof real.deliver>) => (instead.deliver === undefined ? real.deliver(...args) : instead.deliver()) };
});
afterEach(() => void (instead.deliver = undefined));

const delivering = () => hub.frames.flatMap((f) => (f.type === "heartbeat" ? [f.delivering] : [])).at(-1);
const twoBeats = async (): Promise<void> => {
  const beats = () => hub.frames.filter((f) => f.type === "heartbeat").length;
  const before = beats();
  await waitFor(() => beats() > before + 1);
};

describe("ticket runs", () => {
  useTicketFixture();

  const branchFiles = () => gitT(repo.origin, "ls-tree", "-r", "--name-only", "refs/heads/feature/GH-12").split("\n").sort();

  it("says in its hello that it can do ticket runs and ticket comments, and not ticket keys with the GitHub tracker", async () => {
    makeRunner();
    await waitFor(() => hub.frames.some((f) => f.type === "hello"));
    expect(hub.frames.find((f) => f.type === "hello")).toMatchObject({ capabilities: ["ticket", "ticket_list", "ticket_lookup", "local_copy_start", "remote_branch_start", "forge_protection", "merge", "base_merge", "change_request_check", "revert", "result_only", "memory", "file_read", "push_branch", "resume_session", "typed_task", "plan_step", "ticket_comment", "ticket_comment_retry", "ticket_comment_merge", "read_only_prompt", "workspace", "workspace_pick", "workspace_merge", "plan_workspace"], workspace: "ws" });
  });

  it("delivers the captured tree only: files a gate or a later hand wrote are listed and left out", async () => {
    writeGates({ solar: { gates: [{ id: "snap", cmd: "if [ -f ok.txt ]; then echo s > snap.txt; fi" }] } });
    makeRunner();
    const tree = await throughRoundOne();
    expect(ofType("r1", "diff.captured")[0]).toMatchObject({ round: 1, files: [{ path: "ok.txt", status: "added" }], tree });
    expect(ofType("r1", "gates.finished")).toEqual([
      { type: "gates.finished", round: 0, configured: true, sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: false, gates_hash: HASH },
      { type: "gates.finished", round: 1, configured: true, changed_during: ["snap.txt"], sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: false, gates_hash: HASH },
    ]);
    writeFileSync(join(clonePath("r1"), "later.txt"), "later\n");
    await hub.command("c4", deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 1);
    expect(ofType("r1", "delivery.finished")[0]).toMatchObject({ ok: true });
    expect(branchFiles()).toEqual(["README.md", "ok.txt", "src/app.py"]);
    expect(gitT(repo.origin, "rev-parse", "refs/heads/feature/GH-12^{tree}")).toBe(tree);
  });

  it("refuses a delivery without an approval that carries closed_url, and pushes nothing", async () => {
    makeRunner();
    const tree = await throughRoundOne();
    expect(await hub.command("d1", { ...deliverOf(tree), automatic: true, closed_url: "https://github.com/acmeco/solar/pull/7" })).toMatchObject({ ok: false, error: "closed_url is only for a delivery that a person approved" });
    expect(gh.calls().filter((call) => call[0] === "pr")).toEqual([]);
  });

  it("does not capture a round whose workspace holds a nested git repository, and runs no gate of that round", async () => {
    const ran = join(root, "gate-ran");
    writeGates({ solar: { gates: [{ id: "unit", cmd: `touch ${ran}` }] } });
    makeRunner();
    await hub.command("c1", ticketStart("r1"));
    const nested = join(clonePath("r1"), "vendor", "lib");
    mkdirSync(nested, { recursive: true });
    gitT(nested, "init", "-q");
    writeFileSync(join(clonePath("r1"), "ok.txt"), "ok\n");
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 1 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    expect(ofType("r1", "diff.captured")).toEqual([]);
    expect(ofType("r1", "log")).toEqual([
      { type: "log", level: "error", message: "the workspace holds a nested git repository at vendor/lib; the round cannot be captured" },
    ]);
    const reason = "the workspace holds a nested git repository at vendor/lib; the round cannot be captured";
    expect(ofType("r1", "gate.started")).toEqual([]);
    expect(ofType("r1", "gate.finished")).toMatchObject([{ gate_id: "unit", round: 1, status: "error", error: `not run: ${reason}` }]);
    expect(ofType("r1", "gates.finished")).toEqual([{ type: "gates.finished", round: 1, configured: true, capture_error: reason, gates_hash: HASH }]);
    expect(existsSync(ran)).toBe(false);
    expect(existsSync(join(nested, ".git"))).toBe(true);
  });

  it("runs a gate round again when its command is re-sent after a shutdown cut it short", async () => {
    const slow = join(root, "slow");
    writeGates({ solar: { gates: [{ id: "unit", cmd: `if [ -f ${slow} ]; then sleep 30; fi` }] } });
    const first = makeRunner();
    await hub.command("c1", ticketStart("r1"));
    writeFileSync(slow, "");
    expect((await hub.command("g1", { type: "gates.run", run_id: "r1", round: 0 })).ok).toBe(true);
    await waitFor(() => ofType("r1", "gate.started").length === 1);
    await stopRunner(first.runner);
    expect(ofType("r1", "gate.finished")).toEqual([]);
    expect(ofType("r1", "gates.finished")).toEqual([]);

    rmSync(slow);
    await restartRunner();
    expect((await hub.command("g1", { type: "gates.run", run_id: "r1", round: 0 })).ok).toBe(true);
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    expect(ofType("r1", "gate.finished")).toMatchObject([{ gate_id: "unit", round: 0, status: "passed" }]);
  });

  it("a gate round that is done: its command runs it again only when the server has the result and asks all the same", async () => {
    const { fake } = makeRunner();
    await throughRoundOne();
    const ask = () => hub.command("c3", { type: "gates.run", run_id: "r1", round: 1 });
    const rounds = () => ofType("r1", "gates.finished").map((e) => e.round);
    await twoBeats();
    expect(await ask()).toMatchObject({ ok: true });
    await waitFor(() => rounds().length === 3);
    expect(rounds()).toEqual([0, 1, 1]);
    hub.ack = false;
    await twoBeats();
    expect(await ask()).toMatchObject({ ok: true });
    await waitFor(() => rounds().length === 4);
    expect(await ask()).toMatchObject({ ok: true });
    await twoBeats();
    expect(rounds()).toHaveLength(4);
    hub.ack = true;
    expect(fake.started).toHaveLength(0);
  });

  it("a session command that comes again: ok while its turn goes on, and refused when nothing of it is at work", async () => {
    // Each turn ends when the test says so.
    const turns: (() => void)[] = [];
    const turn = splitTurns(loadFixture(FIXTURES.toolUse))[0] as DriverMessage[];
    let started = 0;
    const driver: SessionDriver = {
      start: () => {
        const n = ++started;
        const [sends, wakes]: [number[], (() => void)[]] = [[1], []];
        const messages = (async function* (): AsyncGenerator<DriverMessage> {
          for (;;) {
            while (sends.pop() === undefined) await new Promise<void>((resolve) => wakes.push(resolve));
            for (const message of turn) {
              if (message.type === "result") await new Promise<void>((resolve) => turns.push(resolve));
              yield { ...message, session_id: `s${n}` };
            }
          }
        })();
        return { messages, send: () => (sends.push(1), wakes.pop()?.()), interrupt: async () => {}, stop: async () => {} };
      },
    };
    makeRunner(Object.assign(driver, { started: [] }) as unknown as FakeDriver);
    await hub.command("c1", ticketStart("r1"));
    const ended = async (n: number) => {
      await waitFor(() => turns.length === n);
      turns[n - 1]?.();
      await waitFor(() => ofType("r1", "turn.ended").length === n);
    };
    const review: Command = { type: "session.start", run_id: "r1", stage: "review", prompt: "Review.", read_only: true, limits: {} };
    const seen = { ok: false, code: "command_seen", error: "the runner has already seen this command for a session, and nothing of it is at work, so it did nothing. Look at the change of the run before you go on" };
    expect(await hub.command("r1:review:1", review)).toMatchObject({ ok: true });
    await waitFor(() => turns.length === 1);
    expect(await hub.command("r1:review:1", review)).toMatchObject({ ok: true });
    expect(await hub.command("r1:review:2", review)).toMatchObject({ ok: false, error: expect.stringContaining("is at work") });
    await ended(1);
    expect(await hub.command("r1:review:1", review)).toMatchObject(seen);
    const send: Command = { type: "session.send", run_id: "r1", session_id: "s1", text: "More.", source: "orchestrator" };
    expect(await hub.command("r1:fix:1", send)).toMatchObject({ ok: true });
    expect(await hub.command("r1:fix:1", send)).toMatchObject({ ok: true });
    await waitFor(() => turns.length === 2);
    // Never two at a time: the gates of a repeated round and the turn would use the clone together.
    await hub.command("g1", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    await twoBeats();
    expect(await hub.command("g1", { type: "gates.run", run_id: "r1", round: 0 })).toMatchObject({ ...seen, error: expect.stringContaining("a session of the run is at work in the clone now") });
    await ended(2);
    expect(await hub.command("r1:fix:1", send)).toMatchObject(seen);
    expect(started).toBe(1);
    // The server does not know the idle session, so its new one takes the place.
    expect(await hub.command("r1:review:3", review)).toMatchObject({ ok: true });
    expect(started).toBe(2);
    expect(ofType("r1", "session.ended")).toMatchObject([{ outcome: "closed", reason: "a new session of this stage takes its place" }]);
    await ended(3);
  });

  it("says in its heartbeats that it delivers until the server has the result, and answers each command with a result of its own", async () => {
    makeRunner();
    const tree = await throughRoundOne();
    await waitFor(() => delivering()?.length === 0);
    const at = join(root, "at");
    const go = join(root, "go");
    mkdirSync(join(repo.origin, "hooks"), { recursive: true });
    writeFileSync(join(repo.origin, "hooks", "post-receive"), `#!/bin/bash\necho push >> '${at}'\nfor i in $(seq 200); do [ -e '${go}' ] && exit 0; sleep 0.05; done\n`, { mode: 0o755 });
    await hub.command("d1", deliverOf(tree));
    await waitFor(() => existsSync(at));
    await waitFor(() => delivering()?.[0] === "r1");
    expect((await hub.command("d2", deliverOf(tree))).ok).toBe(true);
    expect((await hub.command("d1", deliverOf(tree))).ok).toBe(true);
    hub.ack = false;
    writeFileSync(go, "");
    await waitFor(() => ofType("r1", "delivery.finished").length === 2);
    const commit_sha = gitT(repo.origin, "rev-parse", "refs/heads/feature/GH-12");
    expect(ofType("r1", "delivery.finished")).toMatchObject([{ ok: true, commit_sha, command_id: "d1" }, { ok: true, commit_sha, command_id: "d2" }]);
    expect(readFileSync(at, "utf8")).toBe("push\n");
    await twoBeats();
    expect(delivering()).toEqual(["r1"]);
  });

  it("does not say that it delivers after a delivery that broke without a result, but says it while the next one works", async () => {
    makeRunner();
    const tree = await throughRoundOne();
    const breaks: (() => void)[] = [];
    instead.deliver = () => new Promise((_resolve, reject) => breaks.push(() => reject(new Error("broken"))));
    const logs = () => ofType("r1", "log").filter((e) => e.message === "brt runner: broken").length;
    await hub.command("d1", deliverOf(tree));
    await hub.command("d2", deliverOf(tree));
    await waitFor(() => breaks.length === 1);
    breaks[0]?.();
    await waitFor(() => breaks.length === 2 && logs() === 1);
    await twoBeats();
    expect(delivering()).toEqual(["r1"]);
    breaks[1]?.();
    await waitFor(() => logs() === 2);
    await twoBeats();
    expect(delivering()).toEqual([]);
    instead.deliver = undefined;
    await hub.command("d3", deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 1);
    expect(ofType("r1", "delivery.finished")).toMatchObject([{ ok: true, command_id: "d3" }]);
    // A new command looks on the forge first, which needs the login.
    gitT(repo.source, "remote", "set-url", "origin", "https://u:p@ss-SECRET@forge.invalid/o/r.git");
    await hub.command("d4", deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 2);
    expect(ofType("r1", "delivery.finished")[1]).toMatchObject({ ok: false, failed_step: "commit", command_id: "d4" });
  });

  it("refuses a delivery command that is older than its last one, also after a restart, and takes the last one again", async () => {
    const first = makeRunner();
    const tree = await throughRoundOne();
    const [one, two] = ["r1:deliver:1", "r1:deliver:2"];
    expect((await hub.command(one, deliverOf(tree))).ok).toBe(true);
    await waitFor(() => ofType("r1", "delivery.finished").length === 1);
    expect((await hub.command(two, deliverOf(tree))).ok).toBe(true);
    await waitFor(() => ofType("r1", "delivery.finished").length === 2);
    const later = (id: string) => ({ ok: false, failed_step: "push", command_id: id, last_attempt: 2, error: expect.stringContaining("a later delivery command of this run (number 2, and this one is number") });
    await hub.command(one, deliverOf(tree));
    expect((await hub.command("r1:deliver:0", deliverOf(tree))).ok).toBe(true);
    await waitFor(() => ofType("r1", "delivery.finished").length === 4);
    await stopRunner(first.runner);
    await restartRunner();
    await hub.command(one, deliverOf(tree));
    await hub.command(two, deliverOf(tree));
    await hub.command(two, { ...deliverOf(tree), automatic: true });
    await waitFor(() => ofType("r1", "delivery.finished").length === 7);
    await twoBeats();
    const all = ofType("r1", "delivery.finished");
    expect(all).toHaveLength(7);
    for (const [at, id] of [[2, one], [3, "r1:deliver:0"], [4, one]] as const) expect(all[at]).toMatchObject(later(id));
    const rest = all.slice(5);
    expect(rest.find((e) => e.ok)).toEqual(all[1]);
    expect(rest.find((e) => !e.ok)).toMatchObject({ command_id: two, last_attempt: 2, error: expect.stringContaining("(number 2) for another change") });
  });

  it("answers the same command with its result, and refuses its number for another tree, earlier delivery or closed pull request", async () => {
    makeRunner();
    const tree = await throughRoundOne();
    const id = "r1:deliver:1";
    await hub.command(id, deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 1);
    const pr_url = "https://github.com/acme/solar/pull/3";
    const others = [{ tree: "9".repeat(40) }, { earlier: { pr_url, commit_sha: "8".repeat(40) } }, { closed_url: pr_url }];
    for (const [i, other] of others.entries()) {
      await hub.command(id, { ...deliverOf(tree), ...other });
      await waitFor(() => ofType("r1", "delivery.finished").length === i + 2);
      expect(ofType("r1", "delivery.finished").at(-1), JSON.stringify(other)).toMatchObject({ ok: false, last_attempt: 1, command_id: id });
    }
    await hub.command(id, { ...deliverOf(tree), pr_body: "Other words." });
    await waitFor(() => ofType("r1", "delivery.finished").length === 5);
    expect(ofType("r1", "delivery.finished").at(-1)).toEqual(ofType("r1", "delivery.finished")[0]);
  });

  it("the delivered change request is closed: an automatic delivery of the same tree stops, one as it is repeats the result, and an approval opens a new one", async () => {
    makeRunner();
    const tree = await throughRoundOne();
    const deliver = async (n: number, over: object = {}) => {
      await hub.command(`r1:deliver:${n}`, { ...deliverOf(tree), ...over });
      await waitFor(() => ofType("r1", "delivery.finished").length === n);
      return ofType("r1", "delivery.finished").at(-1);
    };
    const first = must(await deliver(1));
    const closed = { number: 7, url: first.pr_url, state: "CLOSED", isDraft: false, headRefName: "feature/GH-12", headRefOid: first.commit_sha, headRepositoryOwner: { login: "acmeco" }, isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "", mergeCommit: null, autoMergeRequest: null, statusCheckRollup: [] };
    gh.set("pr-now.acmeco_solar", JSON.stringify([closed]));
    gh.set("pr-list.json", "[]");
    const creates = () => gh.calls().filter((c) => c[1] === "create").length;
    expect(await deliver(2, { automatic: true })).toMatchObject({ ok: false, stopped: { code: "not_open", change_request: "closed" } });
    // This try pushed nothing, whatever an earlier one did.
    expect(ofType("r1", "delivery.finished").at(-1)?.stopped).not.toHaveProperty("pushed");
    expect(await deliver(3, { as_it_is: true })).toEqual({ ...first, command_id: "r1:deliver:3" });
    expect(creates()).toBe(1);
    expect(await deliver(4)).toMatchObject({ ok: true, commit_sha: first.commit_sha });
    expect(creates()).toBe(2);
  });

  it("a command that asks for the result only: the known result as it is, also when the forge changed since, and never a new delivery", async () => {
    makeRunner();
    const tree = await throughRoundOne();
    const ask = async (n: number, over: object = {}) => {
      const before = ofType("r1", "delivery.finished").length;
      expect((await hub.command(`r1:deliver:${n}`, { ...deliverOf(tree), automatic: true, result_only: true, ...over })).ok).toBe(true);
      await waitFor(() => ofType("r1", "delivery.finished").length > before);
      return ofType("r1", "delivery.finished").at(-1);
    };
    expect(await ask(1)).toMatchObject({ ok: false, command_id: "r1:deliver:1", last_attempt: 1, error: expect.stringContaining("the runner has no result of this delivery command, and it does not deliver by itself") });
    expect(gitT(repo.origin, "for-each-ref", "refs/heads/feature")).toBe("");
    const done = must(await ask(2, { result_only: undefined }));
    expect(done).toMatchObject({ ok: true });
    gitT(repo.origin, "update-ref", "-d", "refs/heads/feature/GH-12");
    const calls = gh.calls().length;
    expect(await ask(2)).toEqual(done);
    expect(await ask(3)).toMatchObject({ ok: false, last_attempt: 3 });
    expect(gitT(repo.origin, "for-each-ref", "refs/heads/feature")).toBe("");
    expect(gh.calls()).toHaveLength(calls);
  });

  it("the number of a delivery command cannot be saved: it fails, nothing is pushed, and the command can come again", async () => {
    makeRunner();
    const tree = await throughRoundOne();
    const blocked = join(stateDir, "runs", "r1", `${RUN_RECORD}.tmp`);
    mkdirSync(blocked);
    expect((await hub.command("r1:deliver:3", deliverOf(tree))).ok).toBe(true);
    await waitFor(() => ofType("r1", "delivery.finished").length === 1);
    expect(ofType("r1", "delivery.finished")[0]).toMatchObject({ ok: false, failed_step: "push", command_id: "r1:deliver:3", error: "the run record could not be saved, so nothing was pushed" });
    expect(gitT(repo.origin, "for-each-ref", "refs/heads/feature")).toBe("");
    expect(gh.calls().filter((c) => c[0] === "pr")).toEqual([]);
    rmSync(blocked, { recursive: true });
    await hub.command("r1:deliver:3", deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 2);
    expect(ofType("r1", "delivery.finished")[1]).toMatchObject({ ok: true, command_id: "r1:deliver:3" });
  });

  it.each([["the same tree", 1, { ok: true, commit_sha: expect.any(String) }], ["another tree", 1, { ok: false, last_attempt: 1 }], ["an older number", 0, { ok: false, last_attempt: 1 }]] as const)("the record of an older runner, which has only the last result, and a command with %s", async (name, n, want) => {
    const first = makeRunner();
    const tree = await throughRoundOne();
    await hub.command("r1:deliver:1", deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 1);
    await stopRunner(first.runner);
    const at = join(stateDir, "runs", "r1", RUN_RECORD);
    const record = JSON.parse(readFileSync(at, "utf8")) as { delivery: { asked?: unknown } };
    delete record.delivery.asked;
    writeFileSync(at, JSON.stringify(record));
    await restartRunner();
    await hub.command(`r1:deliver:${n}`, deliverOf(name === "another tree" ? "9".repeat(40) : tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 2);
    expect(ofType("r1", "delivery.finished")[1]).toMatchObject({ command_id: `r1:deliver:${n}`, ...want });
  });

  it("a failed delivery whose command comes again after a restart: the same result, no second try", async () => {
    const first = makeRunner();
    const tree = await throughRoundOne();
    const tries = join(root, "tries");
    mkdirSync(join(repo.origin, "hooks"), { recursive: true });
    writeFileSync(join(repo.origin, "hooks", "pre-receive"), `#!/bin/bash\necho push >> '${tries}'\nexit 1\n`, { mode: 0o755 });
    hub.ack = false;
    await hub.command("d1", deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 1);
    await stopRunner(first.runner);
    // The result still waits in the spool.
    const second = await restartRunner();
    await hub.command("d1", deliverOf(tree));
    await twoBeats();
    expect(ofType("r1", "delivery.finished")).toHaveLength(1);
    await stopRunner(second.runner);
    hub.ack = true;
    await restartRunner();
    await waitFor(() => delivering()?.length === 0);
    await hub.command("d1", deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 2);
    const [result, repeated] = ofType("r1", "delivery.finished");
    expect(result).toMatchObject({ ok: false, failed_step: "push", command_id: "d1" });
    expect(repeated).toEqual(result);
    expect(readFileSync(tries, "utf8")).toBe("push\n");
  });

  it.skipIf(!hasGitHttpBackend())("delivers with the login of the source checkout's URL, which the clone does not hold (skipped when git http-backend is not installed)", async () => {
    const secret = "glpat-very-secret";
    gitT(repo.origin, "config", "http.receivepack", "true");
    const forge = await startGitHttp({ accept: `oauth2:${secret}`, project_root: root });
    try {
      gitT(repo.source, "remote", "set-url", "origin", `http://oauth2:${secret}@${forge.host}/solar-up.git`);
      // The git server of the test is not the GitHub host.
      writeFileSync(join(ws, "agent-docs", "workflow.env"), `FORGE_HOST="github.com"\n${WORKFLOW_ENV}`);
      makeRunner();
      const tree = await throughRoundOne();
      expect(gitT(clonePath("r1"), "remote", "get-url", "origin")).toBe(`http://${forge.host}/solar-up.git`);
      await hub.command("c4", deliverOf(tree));
      await waitFor(() => ofType("r1", "delivery.finished").length === 1, 10_000);
      expect(ofType("r1", "delivery.finished")[0]).toMatchObject({ ok: true, commit_sha: gitT(repo.origin, "rev-parse", "refs/heads/feature/GH-12") });
      expect(filesHolding(join(stateDir, "runs", "r1"), secret)).toEqual([]);
      expect(JSON.stringify(hub.events("r1"))).not.toContain(secret);
    } finally {
      await forge.close();
    }
  });

  it("reports a failed delivery when the source checkout's URL can no longer be read for its login", async () => {
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `FORGE_HOST="github.com"\n${WORKFLOW_ENV}`);
    makeRunner();
    const tree = await throughRoundOne();
    gitT(repo.source, "remote", "set-url", "origin", "https://u:p@ss-SECRET@forge.invalid/o/r.git");
    await hub.command("c4", deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 1);
    const finished = must(ofType("r1", "delivery.finished")[0]);
    expect(finished).toMatchObject({ ok: false, branch: "feature/GH-12", failed_step: "push" });
    expect(finished.error).toMatch(/cannot clean of a login/);
    expect(finished.error).not.toContain("SECRET");
    expect(gitT(repo.origin, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
    gitT(repo.source, "remote", "set-url", "origin", repo.origin);
    await hub.command("c5", deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 2);
    expect(ofType("r1", "delivery.finished")[1]).toMatchObject({ ok: true });
  });

  it("delivers when run.deliver is re-sent after a crash that came right after its ok, and only once; a later repeat gets the same result", async () => {
    const first = makeRunner();
    const tree = await throughRoundOne();
    await stopRunner(first.runner);
    appendFileSync(join(stateDir, "commands.jsonl"), `${JSON.stringify({ command_id: "d1", ok: true })}\n`);

    await restartRunner();
    expect((await hub.command("d1", deliverOf(tree))).ok).toBe(true);
    await waitFor(() => ofType("r1", "delivery.finished").length === 1);
    expect(ofType("r1", "delivery.finished")[0]).toMatchObject({ ok: true, pr_url: "https://github.com/acmeco/solar/pull/7" });
    const calls = gh.calls().length;
    expect((await hub.command("d1", deliverOf(tree))).ok).toBe(true);
    await waitFor(() => ofType("r1", "delivery.finished").length === 2);
    const [result, repeated] = ofType("r1", "delivery.finished");
    expect(repeated).toEqual(result);
    // One look at the change request, and no write.
    expect(gh.calls().slice(calls).map((c) => c.slice(0, 2))).toEqual([["pr", "list"]]);
  });

  it("delivers and reads the PR through the forge the run was prepared with, whatever FORGE says later", async () => {
    makeRunner();
    const tree = await throughRoundOne();
    expect(JSON.parse(readFileSync(join(stateDir, "runs", "r1", RUN_RECORD), "utf8"))).toMatchObject({ forge: "github" });
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `FORGE="bitbucket"\n${WORKFLOW_ENV}`);
    await hub.command("d1", deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 1);
    expect(ofType("r1", "delivery.finished")[0]).toMatchObject({ ok: true, pr_url: "https://github.com/acmeco/solar/pull/7" });
    expect(gh.calls().filter((c) => c[0] === "pr").map((c) => c[1])).toEqual(["list", "create"]);

    gh.set("pr-status.json", prStatusJson);
    await hub.command("p1", { type: "pr.status", run_id: "r1", repo: "acmeco/solar", branch: "feature/GH-12" });
    await hub.command("p2", { type: "pr.status", run_id: "gone", repo: "acmeco/solar", branch: "feature/GH-12" });
    await waitFor(() => prReports().length === 2);
    expect(prReports().find((f) => f.run_id === "r1")).toEqual({ type: "pr.status", run_id: "r1", repo: "acmeco/solar", state: "open", checks: "none", url: "https://github.com/acmeco/solar/pull/7" });
    expect(prReports().find((f) => f.run_id === "gone")).toEqual({ type: "pr.status", run_id: "gone", repo: "acmeco/solar", error: 'FORGE "bitbucket" of workflow.env is not supported (github, gitlab)' });
  });
});
