import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MERGE, type Command, type EventEnvelope, type RunnerFrame } from "@brt/protocol";
import { createFakeDriver } from "@brt/testkit";
import { sourceFiles } from "@brt/testkit/sources";
import { mergeKey, type MergeCommand } from "../delivery/merge.ts";
import { RUN_RECORD, type TicketRecord } from "./run-record.ts";
import { createRunner, type Runner } from "./runner.ts";
import { removeTree } from "../workspace/workspace.ts";
import { FakeHub, MERGE_SHAS, MergeForgeStub, TOKEN, githubMergeAnswers, makeRepo, must, waitFor } from "../testing/test-support.ts";

const PROJECT = "acmeco/solar";
const BRANCH = "feat/GH-12";
const { base: BASE, commit: COMMIT, merge: MERGE_SHA, tree: TREE } = MERGE_SHAS;

describe("change_request.merge in the runner", () => {
  let root: string;
  let stateDir: string;
  let ws: string;
  let gh: MergeForgeStub;
  let hub: FakeHub;
  let source: string;
  const runners: Runner[] = [];

  const start = async (): Promise<Runner> => {
    const seen = hub.frames.length;
    const runner = createRunner({
      config: { server_url: hub.url, token: TOKEN, machine_id: "m1", hostname: "h", labels: [], state_dir: stateDir, capacity: 1, workspace_ttl_days: 7, fetch_timeout_ms: 5000 },
      repos: new Map([["solar", source]]),
      workspace_root: ws,
      gh: gh.bin,
      driver: createFakeDriver({ messages: [] }),
      hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
      log: () => {},
    });
    runners.push(runner);
    runner.start();
    await waitFor(() => hub.frames.slice(seen).some((f) => f.type === "heartbeat"));
    return runner;
  };

  // A ticket run on one repo that this runner delivered: its record as the delivery leaves it.
  const delivered = (runId = "r1", over: Partial<TicketRecord> = {}): TicketRecord => {
    const runDir = join(stateDir, "runs", runId);
    const path = join(runDir, "solar");
    mkdirSync(path, { recursive: true });
    const url = `https://github.com/${PROJECT}/pull/7`;
    const record: TicketRecord = {
      run_id: runId,
      repo: "solar",
      project: PROJECT,
      forge: "github",
      forge_host: "github.com",
      ticket_key: "GH",
      number: 12,
      change_type: "feat",
      branch: BRANCH,
      base_branch: "main",
      base_sha: BASE,
      path,
      run_dir: runDir,
      protected: [],
      gates: null,
      rounds_done: [1],
      delivery: { tree: TREE, commit_sha: COMMIT, commits: [COMMIT], pushed: true, pr_url: url, opened_url: url, finished: { type: "delivery.finished", ok: true, branch: BRANCH, commit_sha: COMMIT, pr_url: url } },
      ...over,
    };
    writeFileSync(join(runDir, RUN_RECORD), JSON.stringify(record));
    return record;
  };
  const record = (runId = "r1"): TicketRecord => JSON.parse(readFileSync(join(stateDir, "runs", runId, RUN_RECORD), "utf8")) as TicketRecord;

  const merge = (over: Partial<MergeCommand["repos"][number]> = {}, kind: MergeCommand["kind"] = "delivery", runId = "r1"): MergeCommand => ({
    type: "change_request.merge",
    run_id: runId,
    kind,
    repos: [{ repo: PROJECT, branch: BRANCH, commit_sha: COMMIT, base_sha: BASE, method: "merge", require_protection: false, limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] }, ...over }],
  });
  const finished = (runId = "r1"): Extract<EventEnvelope["event"], { type: "merge.finished" }>[] =>
    hub.events(runId).flatMap((e) => (e.event.type === "merge.finished" ? [e.event] : []));

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-merge-runner-")));
    source = makeRepo(root, { "README.md": "hi\n" }).source;
    ws = join(root, "ws");
    mkdirSync(join(ws, "agent-docs"), { recursive: true });
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `REPOS=( "solar|solar|${PROJECT}" )\n`);
    stateDir = join(root, "state");
    gh = new MergeForgeStub(join(root, "bin"), "gh");
    githubMergeAnswers(gh, PROJECT);
    hub = new FakeHub();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(runners.splice(0).map((r) => r.stop()));
    await hub.close();
    removeTree(root);
  });

  it("says the capability merge with no variable of the worker, and only when it runs ticket runs", async () => {
    for (const name of Object.keys(process.env).filter((n) => n.startsWith("BRT_"))) vi.stubEnv(name, undefined);
    await start();
    const hello = hub.frames.find((f): f is Extract<RunnerFrame, { type: "hello" }> => f.type === "hello");
    expect(hello?.capabilities).toContain(MERGE);
    expect(MERGE).toBe("merge");
    expect(sourceFiles("runner").filter((path) => /ALLOW_MERGE/.test(readFileSync(path, "utf8")))).toEqual([]);

    writeFileSync(join(ws, "agent-docs", "workflow.env"), "");
    const without = hub.frames.length;
    removeTree(join(ws, "agent-docs"));
    await start();
    await waitFor(() => hub.frames.slice(without).some((f) => f.type === "hello"));
    const second = hub.frames.slice(without).find((f): f is Extract<RunnerFrame, { type: "hello" }> => f.type === "hello");
    expect(second?.capabilities).not.toContain("ticket");
    expect(second?.capabilities).not.toContain(MERGE);
  });

  it("merges the change request it delivered and answers with one merge.finished; the record keeps the result", async () => {
    delivered();
    await start();
    expect(await hub.command("c1", merge())).toMatchObject({ ok: true });
    await waitFor(() => finished().length === 1);
    expect(finished()[0]).toMatchObject({ kind: "delivery", state: "merged", repos: [{ repo: PROJECT, state: "merged", merge_commit_sha: MERGE_SHA, parents: [BASE, COMMIT], tree: TREE }] });
    expect(gh.merges()).toEqual([["pr", "merge", "--merge", `--match-head-commit=${COMMIT}`, "--", `https://github.com/${PROJECT}/pull/7`]]);
    await waitFor(() => record().merge_open === undefined);
    expect(record().merges).toEqual([{ kind: "delivery", project: PROJECT, commit_sha: COMMIT, base_branch: "main", tree: TREE, result: finished()[0]?.repos[0] }]);

    // Sent again, with a new command id: merged with the same commit, and no call to the forge at all.
    const calls = gh.calls().length;
    expect(await hub.command("c2", merge())).toMatchObject({ ok: true });
    await waitFor(() => finished().length === 2);
    expect(finished()[1]).toEqual(finished()[0]);
    expect(gh.calls()).toHaveLength(calls);
  });

  it.each([
    ["a commit it did not deliver", merge({ commit_sha: "9".repeat(40) })],
    ["another project than the run's", merge({ repo: "acmeco/other" })],
    ["another branch", merge({ branch: "feat/GH-13" })],
    ["another base commit", merge({ base_sha: "8".repeat(40) })],
    ["a revert of a commit it did not push for a revert", merge({}, "revert")],
  ])("refuses %s with not_delivered, and asks the forge nothing", async (_name, command) => {
    delivered();
    await start();
    expect(await hub.command("c1", command)).toMatchObject({ ok: true });
    await waitFor(() => finished().length === 1);
    expect(finished()[0]).toMatchObject({ state: "refused", repos: [{ state: "refused", code: "not_delivered" }] });
    expect(gh.calls()).toEqual([]);
  });

  it.each([
    ["a delivery that did not push", { pushed: false }],
    ["a delivery that finished on another commit", { finished: { type: "delivery.finished" as const, ok: true, branch: BRANCH, commit_sha: "9".repeat(40), pr_url: `https://github.com/${PROJECT}/pull/7` } }],
    ["a delivery whose last commit is another one", { commit_sha: "9".repeat(40) }],
  ])("refuses %s with not_delivered", async (_name, change) => {
    const run = delivered("r1");
    run.delivery = { ...run.delivery, ...change };
    writeFileSync(join(run.run_dir, RUN_RECORD), JSON.stringify(run));
    await start();
    await hub.command("c1", merge());
    await waitFor(() => finished().length === 1);
    expect(finished()[0]?.repos[0]).toMatchObject({ state: "refused", code: "not_delivered" });
    expect(gh.calls()).toEqual([]);
  });

  it("stores nothing in the run record for a command it refuses, however many it gets", async () => {
    delivered();
    await start();
    for (let i = 0; i < 3; i++) await hub.command(`c${i}`, merge({ commit_sha: String(i + 5).repeat(40) }));
    await waitFor(() => finished().length === 3);
    await waitFor(() => record().merge_open === undefined);
    expect(record().merges ?? []).toEqual([]);
  });

  it("makes no merge call when the run record cannot be saved before it", async () => {
    const run = delivered();
    await start();
    chmodSync(run.run_dir, 0o555);
    try {
      await hub.command("c1", merge());
      await waitFor(() => finished().length === 1);
    } finally {
      chmodSync(run.run_dir, 0o755);
    }
    expect(finished()[0]?.repos[0]).toMatchObject({ state: "refused", code: "record_unsaved" });
    expect(gh.merges()).toEqual([]);
  });

  it("echoes the command id of the command in merge.finished", async () => {
    delivered();
    await start();
    await hub.command("c1", { ...merge(), command_id: "c1" });
    await waitFor(() => finished().length === 1);
    expect(finished()[0]).toMatchObject({ command_id: "c1", state: "merged" });
  });

  it("refuses a commit whose delivery failed, and a second repo for a run on one repo", async () => {
    const failedDelivery = delivered("r1");
    failedDelivery.delivery.finished = { type: "delivery.finished", ok: false, branch: BRANCH, commit_sha: COMMIT, failed_step: "pr", error: "x" };
    writeFileSync(join(failedDelivery.run_dir, RUN_RECORD), JSON.stringify(failedDelivery));
    delivered("r2");
    await start();
    await hub.command("c1", merge());
    const two = merge({}, "delivery", "r2");
    two.repos.push({ ...must(two.repos[0]), repo: "acmeco/other" });
    await hub.command("c2", two);
    await waitFor(() => finished("r1").length === 1 && finished("r2").length === 1);
    expect(finished("r1")[0]?.repos.map((r) => r.code)).toEqual(["not_delivered"]);
    expect(finished("r2")[0]?.repos.map((r) => r.code)).toEqual(["other_repo", "not_delivered"]);
    expect(gh.merges()).toEqual([]);
  });

  it("refuses a run whose workspace it does not trust, and a run it does not have", async () => {
    delivered("r1", { tampered: "the git config of the clone changed" });
    await start();
    await hub.command("c1", merge());
    await waitFor(() => finished().length === 1);
    expect(finished()[0]?.repos[0]).toMatchObject({ state: "refused", code: "run_untrusted" });
    expect(await hub.command("c2", merge({}, "delivery", "nope"))).toMatchObject({ ok: false, error: expect.stringContaining("has no ticket workspace") });
    expect(gh.merges()).toEqual([]);
  });

  it("runs the step again when the same command is sent after a restart that cut it short, and merges once", async () => {
    const command = merge();
    // As a runner leaves it when it stops after the ok and during the merge call: the forge merged, nothing was sent.
    delivered("r1", { merge_open: mergeKey(command), merges: [{ kind: "delivery", project: PROJECT, commit_sha: COMMIT, started: true }] });
    gh.list(readFileSync(join(gh.dir, "answers", `list.merged.${PROJECT.replace("/", "_")}`), "utf8"), false, PROJECT);
    mkdirSync(stateDir, { recursive: true });
    appendFileSync(join(stateDir, "commands.jsonl"), `${JSON.stringify({ command_id: "c1", ok: true })}\n`);
    await start();
    expect(await hub.command("c1", command as Command)).toMatchObject({ ok: true });
    await waitFor(() => finished().length === 1);
    expect(finished()[0]).toMatchObject({ state: "refused", repos: [{ code: "not_open", change_request: "merged", earlier_call: true }] });
    expect(gh.merges()).toEqual([]);
    await waitFor(() => record().merge_open === undefined);
  });

  // Commands of a server restored from a backup: the runner knows the ids and has carried out merge:2:1 since.
  const seenBefore = async (...ids: string[]): Promise<void> => {
    mkdirSync(stateDir, { recursive: true });
    appendFileSync(join(stateDir, "commands.jsonl"), ids.map((command_id) => `${JSON.stringify({ command_id, ok: true })}\n`).join(""));
    await start();
  };
  const ask = async (id: string, command: MergeCommand): Promise<ReturnType<typeof finished>[number]> => {
    const before = finished().length;
    expect(await hub.command(id, { ...command, command_id: id } as Command)).toMatchObject({ ok: true });
    await waitFor(() => finished().length > before);
    return must(finished().at(-1));
  };

  it("a merge command with a used id: only the same command gets the stored result, and no other one merges", async () => {
    const last = { id: "r1:merge:2:1", key: mergeKey(merge()) };
    const event = { type: "merge.finished" as const, command_id: last.id, kind: "delivery" as const, state: "waiting" as const, repos: [{ repo: PROJECT, commit_sha: COMMIT, state: "waiting" as const, code: "checks_pending" }] };
    delivered("r1", { merge_last: { ...last, event } });
    await seenBefore("r1:merge:1:1", last.id);
    expect(await ask(last.id, merge())).toEqual(event);
    const seen = { state: "refused", last_attempt: 2, repos: [{ state: "refused", code: "command_seen" }] };
    expect(await ask("r1:merge:1:1", merge())).toMatchObject({ ...seen, command_id: "r1:merge:1:1" });
    expect(await ask(last.id, merge({ method: "squash" }))).toMatchObject({ ...seen, command_id: last.id });
    expect(await ask(last.id, merge({ commit_sha: "9".repeat(40) }))).toMatchObject({ state: "refused", repos: [{ code: "not_delivered" }] });
    expect(gh.calls()).toEqual([]);
    expect(record().merges).toBeUndefined();
    // A new number merges as always.
    expect(await ask("r1:merge:3:1", merge())).toMatchObject({ state: "merged" });
    expect(gh.merges()).toHaveLength(1);
    // Then every number gets the truth about that commit.
    expect(await ask("r1:merge:1:1", merge())).toMatchObject({ command_id: "r1:merge:1:1", state: "merged" });
    expect(gh.merges()).toHaveLength(1);
  });

  it("a merge command that asks for the result only merges nothing, also when a restart cut the same command short", async () => {
    const key = mergeKey(merge());
    delivered("r1", { merge_open: key, merge_last: { id: "r1:merge:1:1", key } });
    await seenBefore("r1:merge:1:1");
    const only = { ...merge(), result_only: true } as MergeCommand;
    expect(await ask("r1:merge:1:1", only)).toMatchObject({ state: "refused", repos: [{ code: "command_seen" }] });
    expect(await ask("r1:merge:4:1", only)).toMatchObject({ command_id: "r1:merge:4:1", state: "refused", repos: [{ code: "command_seen" }] });
    expect(gh.merges()).toEqual([]);
    expect(await ask("r1:merge:5:1", merge())).toMatchObject({ state: "merged" });
    expect(await ask("r1:merge:5:1", only)).toMatchObject({ state: "merged" });
    expect(gh.merges()).toHaveLength(1);
  });

  it("an old merge command while a restart left a newer one open: it does not take its place", async () => {
    const key = mergeKey(merge());
    delivered("r1", { merge_open: key, merge_last: { id: "r1:merge:2:1", key } });
    await seenBefore("r1:merge:1:1", "r1:merge:2:1");
    expect(await ask("r1:merge:1:1", merge())).toMatchObject({ state: "refused", repos: [{ code: "command_seen" }] });
    expect(gh.merges()).toEqual([]);
    expect(await ask("r1:merge:2:1", merge())).toMatchObject({ command_id: "r1:merge:2:1", state: "merged" });
    expect(gh.merges()).toHaveLength(1);
  });
});
