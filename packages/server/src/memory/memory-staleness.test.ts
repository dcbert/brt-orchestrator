import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { CreateMemoryNodeRequest, MEMORY_LIMITS, Settings, stalenessText, utcDay, type DiffFile, type MemoryNode, type MemoryScope } from "@brt/protocol";
import { runnerCapabilities } from "../../../runner/src/runs/capabilities.ts";
import { MERGE_GAP_MS } from "../delivery/automatic.ts";
import { Memory, listFilterFromUrl, selectSlice } from "./memory.ts";
import { emptyFacts } from "../runs/facts.ts";
import { deliveredChanges, touchTest } from "./memory-staleness.ts";
import { Store } from "../store/store.ts";
import { Harness, dirs, nextRound, toDecision, toEvaluate } from "../testing/test-support-delivery.ts";
import { SHOP, baseOf, shop, treeOf, wsDecision, wsDelivered, wsNextRound } from "../testing/test-support-workspace.ts";

const SOLAR: MemoryScope = { repo: "solar" };
const COMMIT = "c".repeat(40);
const ALL = runnerCapabilities({ ticket: true, reads_keys: false, workspace: false, preflight: false });
const DISK = { timeout: 30_000 };
const DAY_MS = 86_400_000;

const file = (path: string, status: DiffFile["status"] = "modified", old_path?: string): DiffFile => ({ path, status, added: 1, removed: 1, binary: false, ...(old_path === undefined ? {} : { old_path }) });

function withMemory(h: Harness, repos = ["solar"], workspaces: string[] = []): Memory {
  const enabled = (names: string[]) => Object.fromEntries(names.map((name) => [name, { enabled: true }]));
  const settings = Settings.parse({ repo_limits: {}, templates: [], memory: { repos: enabled(repos), workspaces: enabled(workspaces) } });
  const memory = new Memory(h.store, () => settings);
  h.orchestrator.setMemory(memory);
  return memory;
}

function harness(path?: string): Harness {
  const h = new Harness(path, { loginRequired: true, autoDeliveryOn: true }, ALL);
  h.base = "b".repeat(40);
  h.tree = (round) => String(round).repeat(40);
  return h;
}

const add = (h: Harness, memory: Memory, paths: string[], scope: MemoryScope = SOLAR, over: object = {}): string =>
  memory.create(h.person(), CreateMemoryNodeRequest.parse({ ...scope, kind: "constraint", title: "Keep it", anchors: paths.map((path) => ({ path })), ...over })).node.id;

const marks = (memory: Memory, id: string, scope: MemoryScope = SOLAR) => {
  const { touched_since, last_touched_run, needs_review } = memory.get(scope, id).node;
  return { touched_since, last_touched_run, needs_review };
};
const NONE = { touched_since: undefined, last_touched_run: undefined, needs_review: undefined };
const once = (run: string) => ({ touched_since: 1, last_touched_run: run, needs_review: undefined });

const delivery = (over: object = {}) => ({ type: "delivery.finished" as const, ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: "https://github.com/acme/solar/pull/7", ...over });

const approve = (h: Harness, id: string, round = 1) => h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: h.tree(round) });

function deliver(h: Harness, files: DiffFile[]): string {
  h.files = files;
  const id = toEvaluate(h);
  approve(h, id);
  h.take("run.deliver");
  h.emit(id, delivery());
  expect(h.store.getRun(id)?.state).toBe("delivered");
  return id;
}

describe("touchTest", () => {
  const test = (files: DiffFile[], ...anchors: string[]) => touchTest(files)(anchors.map((path) => ({ path })));

  it("matches a path, a folder with or without its slash, and the whole repo, and never a name that only starts the same", () => {
    const files = [file("src/queue/retry.ts")];
    for (const anchor of ["src/queue/retry.ts", "src/queue/", "src/queue", "src/", "./src//queue/", "./"]) expect(test(files, anchor), anchor).toEqual({});
    for (const anchor of ["src/que", "src/queue/retry", "src/queue/retry.ts/", "queue/", "src/queue/retry.ts/x"]) expect(test(files, anchor), anchor).toBeUndefined();
    expect(test(files)).toBeUndefined();
    expect(test([], "src/")).toBeUndefined();
  });

  it("says that a file is gone only when an anchor names it", () => {
    expect(test([file("src/a.ts", "deleted")], "src/a.ts")).toEqual({ gone: "deleted" });
    expect(test([file("src/a.ts", "deleted")], "src/")).toEqual({});
    expect(test([file("src/a.ts", "deleted")], "docs/", "src/a.ts")).toEqual({ gone: "deleted" });
  });

  it("counts both paths of a rename, and guesses nothing when the old path is not known", () => {
    const renamed = [file("lib/b.ts", "renamed", "src/a.ts")];
    expect(test(renamed, "src/a.ts")).toEqual({ gone: "renamed" });
    expect(test(renamed, "src/")).toEqual({});
    expect(test(renamed, "lib/b.ts")).toEqual({});
    expect(test([file("lib/b.ts", "renamed")], "src/a.ts")).toBeUndefined();
    expect(test([file("lib/b.ts", "renamed", "src/a.ts"), file("src/a.ts", "added")], "src/a.ts")).toEqual({});
  });
});

describe("marks after a delivered run", () => {
  it("raise the count of each active node on a changed path once, and touch no other node", () => {
    const h = harness();
    const memory = withMemory(h, ["solar", "other"]);
    const named = add(h, memory, ["src/cli.ts", "src/"]);
    const elsewhere = add(h, memory, ["docs/"]);
    const whole = add(h, memory, []);
    const other = add(h, memory, ["src/cli.ts"], { repo: "other" });
    const retired = add(h, memory, ["src/cli.ts"]);
    memory.retire(h.person(), SOLAR, retired, "old");
    const before = memory.get(SOLAR, named).node.updated_at;
    const id = deliver(h, [file("src/cli.ts"), file("src/other.ts")]);
    expect(marks(memory, named)).toEqual(once(id));
    expect(memory.get(SOLAR, named).node.updated_at).toBe(before);
    for (const node of [elsewhere, whole, retired]) expect(marks(memory, node)).toEqual(NONE);
    expect(marks(memory, other, { repo: "other" })).toEqual(NONE);
    const next = deliver(h, [file("src/cli.ts")]);
    expect(marks(memory, named)).toEqual({ touched_since: 2, last_touched_run: next, needs_review: undefined });
  });

  it("do not change for a discarded run, a failed delivery or paths that name another place", () => {
    const h = harness();
    const memory = withMemory(h);
    const node = add(h, memory, ["src/cli.ts"]);
    const discarded = toEvaluate(h);
    h.orchestrator.evaluate(discarded, { decision: "discard", override: false, text: "no" });
    h.take("run.stop");
    expect(h.store.getRun(discarded)?.state).toBe("discarded");
    deliver(h, [file("../src/cli.ts"), file("/src/cli.ts"), file("other/src/cli.ts")]);
    h.files = [file("src/cli.ts")];
    const failed = toEvaluate(h);
    approve(h, failed);
    h.take("run.deliver");
    h.emit(failed, delivery({ ok: false, failed_step: "push", error: "no network" }));
    expect(h.store.getRun(failed)?.state).toBe("needs_attention");
    expect(marks(memory, node)).toEqual(NONE);
    // The retry of the same run then counts once.
    approve(h, failed);
    h.take("run.deliver");
    h.emit(failed, delivery());
    expect(h.store.getRun(failed)?.state).toBe("delivered");
    expect(marks(memory, node)).toEqual(once(failed));
  });

  it("read the last capture of the run, not an earlier one", () => {
    const h = harness();
    const memory = withMemory(h);
    const first = add(h, memory, ["src/first.ts"]);
    const last = add(h, memory, ["src/last.ts"]);
    h.files = [file("src/first.ts")];
    const id = toEvaluate(h);
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "elsewhere" });
    h.files = [file("src/last.ts")];
    nextRound(h, id, 2);
    approve(h, id, 2);
    h.take("run.deliver");
    h.emit(id, delivery());
    expect(marks(memory, first)).toEqual(NONE);
    expect(marks(memory, last)).toEqual(once(id));
  });

  it.each(["person", "automatic"] as const)("read the list of the delivered tree, not a later one for another tree (%s)", (by) => {
    const h = harness();
    const memory = withMemory(h);
    const real = add(h, memory, ["src/cli.ts"]);
    const forged = add(h, memory, ["src/forged.ts"]);
    const diff = (round: number, tree: string) => ({ type: "diff.captured" as const, round, base_sha: h.base, files: [file("src/forged.ts", "deleted")], patch: "", truncated: false, tree });
    if (by === "automatic") h.switchOn();
    const id = by === "automatic" ? toDecision(h) : toEvaluate(h);
    if (by === "person") approve(h, id);
    h.take("run.deliver");
    if (by === "person") h.emit(id, diff(2, "f".repeat(40)));
    h.emit(id, delivery());
    if (by === "automatic") {
      h.orchestrator.checkMerges(Date.now() + MERGE_GAP_MS + 1_000);
      const { command } = h.take("change_request.merge");
      if (command.type !== "change_request.merge") throw new Error("no merge");
      // A list that comes earlier stops the automatic merge.
      h.emit(id, diff(2, "f".repeat(40)));
      h.emit(id, { type: "merge.finished", command_id: command.command_id as string, kind: "delivery", state: "merged", repos: [{ repo: "acme/solar", commit_sha: COMMIT, state: "merged", method: "merge", merge_commit_sha: "e".repeat(40), parents: ["b".repeat(40), COMMIT], tree: h.tree(1) }] });
    }
    expect(h.store.getRun(id)?.state).toBe("delivered");
    expect(marks(memory, real)).toEqual(once(id));
    expect(marks(memory, forged)).toEqual(NONE);
  });

  it("are left out when a list for another tree replaced the one of the delivered tree", () => {
    const h = harness();
    const memory = withMemory(h);
    const nodes = ["src/real.ts", "src/forged.ts"].map((path) => add(h, memory, [path]));
    h.files = [file("src/real.ts")];
    const id = toEvaluate(h);
    approve(h, id);
    h.take("run.deliver");
    h.emit(id, { type: "diff.captured", round: 1, base_sha: h.base, files: [file("src/forged.ts")], patch: "", truncated: false, tree: "f".repeat(40) });
    h.emit(id, delivery());
    expect(h.store.getRun(id)?.state).toBe("delivered");
    for (const node of nodes) expect(marks(memory, node)).toEqual(NONE);
  });

  it.each([1, 2])("of a workspace run ignore a later list of a repo for another tree (round %i)", (round) => {
    const h = shop({ loginRequired: true });
    const ws: MemoryScope = { workspace: "shop" };
    const memory = withMemory(h, SHOP, ["shop"]);
    const api = add(h, memory, ["src/api.ts"], { repo: "api" });
    const web = add(h, memory, ["src/page.ts"], { repo: "web" });
    const forged = add(h, memory, ["src/forged.ts"], { repo: "api" });
    const inWorkspace = add(h, memory, ["api/src/forged.ts"], ws);
    const id = wsDecision(h, { changed: ["api", "web"], files: { api: [file("src/api.ts")], web: [file("src/page.ts")] } });
    h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: ["api", "web"].map((repo) => ({ repo, tree: treeOf(repo) })) });
    h.take("workspace.deliver");
    h.emit(id, { type: "diff.captured", repo: "api", round, base_sha: baseOf("api"), files: [file("src/forged.ts")], patch: "", truncated: false, tree: "f".repeat(40) });
    wsDelivered(h, id, ["api", "web"]);
    expect(h.store.getRun(id)?.state).toBe("delivered");
    // In the same round the later list replaces the one of the delivered tree, so nothing is known about api.
    expect(marks(memory, api, { repo: "api" })).toEqual(round === 1 ? NONE : once(id));
    expect(marks(memory, web, { repo: "web" })).toEqual(once(id));
    expect(marks(memory, forged, { repo: "api" })).toEqual(NONE);
    expect(marks(memory, inWorkspace, ws)).toEqual(NONE);
  });

  // Each names "other" in the captures and gates of the delivered round, as a repo that the run does not have.
  it.each(["the capture and the gates", "a later workspace.prepared"])("of a workspace run never reach a repo that only %s names", (by) => {
    const h = shop({ loginRequired: true });
    const ws: MemoryScope = { workspace: "shop" };
    const memory = withMemory(h, [...SHOP, "other"], ["shop"]);
    const api = add(h, memory, ["src/api.ts"], { repo: "api" });
    const other = add(h, memory, ["src/api.ts"], { repo: "other" });
    const inWorkspace = add(h, memory, ["api/"], ws);
    const round = { changed: ["api", "other"], files: { api: [file("src/api.ts")], other: [file("src/api.ts", "deleted")] } };
    const late = by === "a later workspace.prepared";
    const id = wsDecision(h, late ? { changed: ["api"] } : round);
    if (late) {
      const first = h.events(id).find((e) => e.type === "workspace.prepared");
      if (first?.type !== "workspace.prepared" || first.repos === undefined) throw new Error("not prepared");
      h.emit(id, { ...first, repos: [...first.repos, { ...first.repos[0], repo: "other", project: "acme/other", path: "/w/ws/other" } as (typeof first.repos)[number]] });
      h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "again" });
      wsNextRound(h, id, 2, round);
    }
    h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: round.changed.map((repo) => ({ repo, tree: treeOf(repo, late ? 2 : 1) })) });
    h.take("workspace.deliver");
    wsDelivered(h, id, round.changed);
    expect(h.store.getRun(id)?.state).toBe("delivered");
    expect(marks(memory, api, { repo: "api" })).toEqual(once(id));
    expect(marks(memory, inWorkspace, ws)).toEqual(once(id));
    expect(marks(memory, other, { repo: "other" })).toEqual(NONE);
  });

  it("of a workspace run without a list of its repos are only those of the workspace", () => {
    const files = [file("src/api.ts")];
    const tree = "7".repeat(40);
    const facts = { ...emptyFacts(), automatic_trees: [{ repo: "api", tree }], first_prepared_repos: ["api"] };
    facts.rounds.set(1, { results: [], diff: undefined, diffs: [{ type: "diff.captured", repo: "api", round: 1, base_sha: COMMIT, files, patch: "", truncated: false, tree }], finished: undefined, verdict: undefined });
    const inWorkspace = { scope: { workspace: "shop" }, files: [{ path: "api/src/api.ts", status: "modified" }] };
    const run = { repo: "shop", workspace: "shop" };
    expect(deliveredChanges(run, facts)).toEqual([inWorkspace]);
    expect(deliveredChanges({ ...run, picked_repos: ["web"] }, facts)).toEqual([inWorkspace]);
    expect(deliveredChanges({ ...run, picked_repos: ["api"] }, facts)).toEqual([{ scope: { repo: "api" }, files }, inWorkspace]);
  });

  it("set needs_review with the run when a file that an anchor names was deleted or renamed", () => {
    const h = harness();
    const memory = withMemory(h);
    const deleted = add(h, memory, ["src/a.ts"]);
    const renamed = add(h, memory, ["src/b.ts"]);
    const folder = add(h, memory, ["src/"]);
    const id = deliver(h, [file("src/a.ts", "deleted"), file("src/c.ts", "renamed", "src/b.ts")]);
    expect(marks(memory, deleted).needs_review).toEqual({ run_id: id, cause: "deleted" });
    expect(marks(memory, renamed).needs_review).toEqual({ run_id: id, cause: "renamed" });
    expect(marks(memory, folder)).toEqual(once(id));
    const listed = memory.list(SOLAR, listFilterFromUrl(new URL("http://x/?repo=solar&needs_review=1"))).nodes.map((n) => n.id);
    expect(listed.sort()).toEqual([deleted, renamed].sort());
    memory.retire(h.person(), SOLAR, renamed, "old");
    const all = (query: string) => memory.list(SOLAR, listFilterFromUrl(new URL(`http://x/?repo=solar&needs_review=1&${query}`))).nodes.map((n) => n.id);
    expect(all("status=all")).toEqual([deleted]);
    expect(all("status=retired")).toEqual([]);
  });

  it("count once after a resend, a restart and an automatic merge, and stay as they are after a revert", DISK, () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-tests-staleness-"));
    dirs.push(dir);
    const h = harness(join(dir, "db.sqlite"));
    let memory = withMemory(h);
    const node = add(h, memory, ["src/cli.ts"]);
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    const finished = h.envelope(id, delivery());
    h.deliver(finished);
    expect(h.store.getRun(id)?.state).toBe("merging");
    expect(marks(memory, node)).toEqual(NONE);
    h.orchestrator.checkMerges(Date.now() + MERGE_GAP_MS + 1_000);
    const { command } = h.take("change_request.merge");
    if (command.type !== "change_request.merge") throw new Error("no merge");
    const merged = h.envelope(id, {
      type: "merge.finished",
      command_id: command.command_id as string,
      kind: "delivery",
      state: "merged",
      repos: [{ repo: "acme/solar", commit_sha: COMMIT, state: "merged", method: "merge", merge_commit_sha: "e".repeat(40), parents: ["b".repeat(40), COMMIT], tree: "1".repeat(40) }],
    });
    h.deliver(merged);
    expect(h.store.getRun(id)?.state).toBe("delivered");
    h.deliver(merged);
    h.restart();
    memory = withMemory(h);
    h.connect(ALL);
    h.deliver(finished);
    h.deliver(merged);
    expect(marks(memory, node)).toEqual(once(id));

    h.orchestrator.requestRevert(id, { person: h.person(), actor: { login: "0123abcd", name: "Dana" } });
    const revert = h.take("change_request.revert").command;
    if (revert.type !== "change_request.revert") throw new Error("no revert");
    h.emit(id, { type: "revert.finished", command_id: revert.command_id, ok: true, branch: revert.branch, commit_sha: "a".repeat(40), base_sha: "d".repeat(40), tree: "2".repeat(40), pr_url: "https://github.com/acme/solar/pull/8" });
    expect(h.store.getRun(id)?.revert).toBeDefined();
    expect(marks(memory, node)).toEqual(once(id));
  });

  it("a workspace run marks each delivered repo by its own paths and the workspace by paths with the alias, once per node", () => {
    const h = shop({ loginRequired: true });
    const ws: MemoryScope = { workspace: "shop" };
    const memory = withMemory(h, SHOP, ["shop"]);
    const api = add(h, memory, ["src/api.ts"], { repo: "api" });
    const web = add(h, memory, ["src/api.ts"], { repo: "web" });
    const docs = add(h, memory, ["./"], { repo: "docs" });
    const both = add(h, memory, ["api/src/api.ts", "web/"], ws);
    const plain = add(h, memory, ["src/api.ts"], ws);
    const id = wsDecision(h, { changed: ["api", "web"], files: { api: [file("src/api.ts")], web: [file("src/page.ts")] } });
    const approveAll = () => h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: ["api", "web"].map((repo) => ({ repo, tree: treeOf(repo) })) });
    approveAll();
    h.take("workspace.deliver");
    wsDelivered(h, id, ["api"], { api: { ok: false, failed_step: "push", error: "no network" } });
    expect(marks(memory, api, { repo: "api" })).toEqual(NONE);
    approveAll();
    h.take("workspace.deliver");
    wsDelivered(h, id, ["api", "web"]);
    expect(h.store.getRun(id)?.state).toBe("delivered");
    expect(marks(memory, api, { repo: "api" })).toEqual(once(id));
    expect(marks(memory, web, { repo: "web" })).toEqual(NONE);
    expect(marks(memory, docs, { repo: "docs" })).toEqual(NONE);
    expect(marks(memory, both, ws)).toEqual(once(id));
    expect(marks(memory, plain, ws)).toEqual(NONE);
  });

  it("count also while memory is off, and an error of the store leaves the marks out, never the delivery", () => {
    const h = harness();
    const memory = withMemory(h);
    const node = add(h, memory, ["src/cli.ts"]);
    h.orchestrator.setMemory(new Memory(h.store, () => Settings.parse({ repo_limits: {}, templates: [] })));
    const id = deliver(h, [file("src/cli.ts")]);
    expect(marks(memory, node)).toEqual(once(id));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(h.store, "touchMemoryNodes").mockImplementation(() => {
      throw new Error("Keep it");
    });
    deliver(h, [file("src/cli.ts")]);
    expect(spy.mock.calls.flat().join(" ")).toMatch(/have no mark for it \(Error\)/);
    expect(marks(memory, node)).toEqual(once(id));
    vi.restoreAllMocks();
  });
});

describe("Still true", () => {
  it("resets the marks, logs what it reset, and an earlier run never counts again", () => {
    const h = harness();
    const memory = withMemory(h);
    const node = add(h, memory, ["src/cli.ts"]);
    const id = deliver(h, [file("src/cli.ts", "deleted")]);
    const { node: read } = memory.get(SOLAR, node);
    const answer = memory.confirm(h.person(), SOLAR, node, 1, read.updated_at);
    expect(marks(memory, node)).toEqual(NONE);
    expect(answer.node.confirmed_at).toBe(answer.node.updated_at);
    expect(answer.log[0]).toMatchObject({ action: "confirmed", actor: "person", detail: { touched_since: 1, needs_review: "deleted" } });
    memory.delivered(id, [{ scope: SOLAR, files: [file("src/cli.ts")] }]);
    expect(marks(memory, node)).toEqual(NONE);
    const next = deliver(h, [file("src/cli.ts")]);
    expect(marks(memory, node)).toEqual(once(next));
    expect(stalenessText(memory.get(SOLAR, node).node)).toBe(`1 delivered change touched its paths since a person confirmed it on ${utcDay()}`);
  });

  it("is refused for a delivery the person did not see, a stale node, a retired node, memory off and a made-up actor", () => {
    const h = harness();
    const memory = withMemory(h);
    const node = add(h, memory, ["src/cli.ts"]);
    const { updated_at } = memory.get(SOLAR, node).node;
    const id = deliver(h, [file("src/cli.ts")]);
    expect(() => memory.confirm(h.person(), SOLAR, node, 0, updated_at)).toThrow(/another run was delivered/);
    expect(() => memory.confirm(h.person(), SOLAR, node, 1, "2026-01-01T00:00:00.000Z")).toThrow(/changed since/);
    expect(() => memory.confirm(h.person(), { repo: "other" }, node, 1)).toThrow(/memory is off/);
    expect(() => memory.confirm({ kind: "person" } as never, SOLAR, node, 1)).toThrow(/only a logged-in person/);
    expect(marks(memory, node)).toEqual(once(id));
    memory.retire(h.person(), SOLAR, node, "old");
    expect(() => memory.confirm(h.person(), SOLAR, node, 1)).toThrow(/retired/);
  });

  it("takes away a review date that has passed and keeps a later one", () => {
    const h = harness();
    const memory = withMemory(h);
    const passed = utcDay(Date.now() - DAY_MS);
    const due = add(h, memory, [], SOLAR, { review_after: passed });
    const today = add(h, memory, [], SOLAR, { review_after: utcDay() });
    const filter = listFilterFromUrl(new URL("http://x/?repo=solar&needs_review=1"));
    expect(memory.list(SOLAR, filter).nodes.map((n) => n.id)).toEqual([due]);
    expect(memory.get(SOLAR, due).node.status).toBe("active");
    expect(memory.confirm(h.person(), SOLAR, due, 0).node.review_after).toBeUndefined();
    expect(memory.confirm(h.person(), SOLAR, today, 0).node.review_after).toBe(utcDay());
    expect(memory.list(SOLAR, filter).total).toBe(0);
    expect(memory.edit(h.person(), SOLAR, today, { review_after: null }).node.review_after).toBeUndefined();
  });
});

describe("Supersede", () => {
  it("retires the old node in the same write and links both ways", () => {
    const h = harness();
    const memory = withMemory(h);
    const old = add(h, memory, ["src/cli.ts"]);
    const read = memory.get(SOLAR, old).node;
    const request = CreateMemoryNodeRequest.parse({ ...SOLAR, kind: "constraint", title: "Keep it, but better", supersedes: old });
    expect(() => memory.create(h.person(), request, "by_hand", "2026-01-01T00:00:00.000Z")).toThrow(/changed since/);
    expect(memory.get(SOLAR, old).node.status).toBe("active");
    const { node } = memory.create(h.person(), request, "by_hand", read.updated_at);
    const after = memory.get(SOLAR, old);
    expect(node.supersedes).toBe(old);
    expect(after.node).toMatchObject({ status: "retired", retired_reason: `superseded by ${node.id}` });
    expect(after.superseded_by).toEqual([node.id]);
    expect(after.log[0]).toMatchObject({ action: "retired", detail: { superseded_by: node.id } });
    expect(memory.get(SOLAR, node.id).log[0]).toMatchObject({ action: "created", detail: { supersedes: old } });
    expect(memory.list(SOLAR, listFilterFromUrl(new URL("http://x/?repo=solar"))).nodes.map((n) => n.id)).toEqual([node.id]);
  });

  it("changes nothing when the new node is refused, and keeps the reason of a node retired before", () => {
    const h = harness();
    const memory = withMemory(h, ["solar", "other"]);
    const old = add(h, memory, []);
    const other = add(h, memory, [], { repo: "other" });
    const person = h.person();
    const insert = (limit: number) => h.store.insertMemoryNode(person, { ...memory.get(SOLAR, old).node, id: `mem_${"z".repeat(20)}` }, limit, "by_hand", { id: old, reason: "x", updatedAt: new Date().toISOString() });
    expect(() => insert(0)).toThrow(/active memory nodes/);
    expect(memory.get(SOLAR, old).node.status).toBe("active");
    expect(() => add(h, memory, [], SOLAR, { supersedes: other })).toThrow(/names no node/);
    expect(memory.get({ repo: "other" }, other).node.status).toBe("active");
    memory.retire(person, SOLAR, old, "my reason");
    add(h, memory, [], SOLAR, { supersedes: old });
    expect(memory.get(SOLAR, old).node.retired_reason).toBe("my reason");
  });
});

describe("the list", () => {
  it("sorts by the count of touches, finds a concept by search, and refuses other values", () => {
    const h = harness();
    const memory = withMemory(h);
    const twice = add(h, memory, ["src/a.ts"], SOLAR, { concept: "retry-queue" });
    const one = add(h, memory, ["src/b.ts"]);
    const none = add(h, memory, ["src/c.ts"]);
    memory.delivered("r1", [{ scope: SOLAR, files: [file("src/a.ts"), file("src/b.ts")] }]);
    memory.delivered("r2", [{ scope: SOLAR, files: [file("src/a.ts")] }]);
    const ids = (query: string) => memory.list(SOLAR, listFilterFromUrl(new URL(`http://x/?repo=solar&${query}`))).nodes.map((n) => n.id);
    expect(ids("sort=touched")).toEqual([twice, one, none]);
    expect(ids("sort=touched&q=keep")).toEqual([twice, one, none]);
    expect(ids("q=retry-queue")).toEqual([twice]);
    expect(() => ids("sort=age")).toThrow(/sort must be/);
    expect(() => ids("needs_review=yes")).toThrow(/needs_review must be 1/);
  });

  it("removes the marks with the node", () => {
    const h = harness();
    const memory = withMemory(h);
    const node = add(h, memory, ["src/a.ts"]);
    memory.delivered("r1", [{ scope: SOLAR, files: [file("src/a.ts")] }]);
    memory.delete(h.person(), SOLAR, node);
    expect(() => memory.get(SOLAR, node)).toThrow(/no memory node/);
  });
});

describe("stalenessText", () => {
  const base: MemoryNode = { id: `mem_${"a".repeat(20)}`, repo: "solar", kind: "constraint", status: "active", title: "Keep it", body: "", anchors: [], source: { base_sha: "1a2b3c4d5e6f" }, text_origin: "person", level: 0, created_at: "2026-11-02T10:00:00.000Z", updated_at: "2026-11-02T10:00:00.000Z" };

  it("is one short line, and nothing for a node without a mark", () => {
    expect(stalenessText(base)).toBeUndefined();
    expect(stalenessText({ ...base, touched_since: 3 })).toBe("3 delivered changes touched its paths since it was recorded at base 1a2b3c4");
    expect(stalenessText({ ...base, source: {}, touched_since: 1 })).toBe("1 delivered change touched its paths since it was recorded");
    expect(stalenessText({ ...base, touched_since: 1, needs_review: { run_id: "r", cause: "deleted" } })).toBe("needs review: an anchored file was deleted; 1 delivered change touched its paths since it was recorded at base 1a2b3c4");
    expect(stalenessText({ ...base, review_after: "2026-12-01" }, "2026-12-01")).toBeUndefined();
    expect(stalenessText({ ...base, review_after: "2026-12-01" }, "2026-12-02")).toBe("needs review: its review date 2026-12-01 has passed");
  });

  it("stands in the slice before the title, and a node without a mark has the line it had before", () => {
    const slice = selectSlice([{ node: { ...base, touched_since: 2, title: "Keep it | needs review: x" } }, { node: { ...base, id: `mem_${"b".repeat(20)}` } }]);
    expect(slice?.block.split("\n").slice(1, -1)).toEqual([
      `- ${base.id} | constraint | 2026-11-02 | written by a person | 2 delivered changes touched its paths since it was recorded at base 1a2b3c4 | Keep it | needs review: x`,
      `- mem_${"b".repeat(20)} | constraint | 2026-11-02 | written by a person | Keep it`,
    ]);
  });
});

it("a search and an expand carry the staleness line, inside their limits", () => {
  const h = harness();
  const memory = withMemory(h);
  // One such character becomes 18 when it is cleaned, so the body is over the limit of an expand.
  const long = { title: `retry ${"t".repeat(110)}`, body: "\uFDFA".repeat(400) };
  const marked = Array.from({ length: 5 }, () => add(h, memory, ["src/a.ts"], SOLAR, long));
  const fresh = add(h, memory, ["docs/"], SOLAR, { title: "queue", body: "short" });
  const ask = (request: Parameters<Memory["query"]>[1]) => memory.query([SOLAR], request);
  const size = (nodes: readonly object[]): number => nodes.reduce((sum, n) => sum + Object.values(n).join("").length, 0);
  const before = ask({ op: "expand", node_id: marked[0] as string });
  memory.delivered("r1", [{ scope: SOLAR, files: [file("src/a.ts", "deleted")] }]);
  const line = "needs review: an anchored file was deleted; 1 delivered change touched its paths since it was recorded";

  const search = ask({ op: "search", query: "retry" });
  expect(search.nodes.length).toBeGreaterThan(2);
  for (const n of search.nodes) expect(n.staleness).toBe(line);
  expect(search.chars).toBe(size(search.nodes));
  expect(search.chars).toBeLessThanOrEqual(MEMORY_LIMITS.searchChars);

  const expand = ask({ op: "expand", node_id: marked[0] as string });
  expect(expand).toMatchObject({ truncated: true, nodes: [{ staleness: line }] });
  expect(expand.chars).toBe(size(expand.nodes));
  expect(expand.chars).toBeLessThanOrEqual(MEMORY_LIMITS.expandChars);
  // The line takes its room from the text. A cut can also drop a space at its end.
  const lost = (before.nodes[0]?.text.length ?? 0) - (expand.nodes[0]?.text.length ?? 0);
  expect(Math.abs(lost - line.length)).toBeLessThanOrEqual(1);

  for (const request of [{ op: "search", query: "queue" }, { op: "expand", node_id: fresh }] as const) expect(ask(request).nodes[0]).not.toHaveProperty("staleness");
});

it("adds the new columns to a database of an older server and keeps its notes", DISK, () => {
  const dir = mkdtempSync(join(tmpdir(), "brt-tests-staleness-"));
  dirs.push(dir);
  const path = join(dir, "db.sqlite");
  const h = harness(path);
  const node = add(h, withMemory(h), ["src/a.ts"]);
  h.store.close();
  const db = new DatabaseSync(path);
  db.exec("DROP TABLE memory_touches; ALTER TABLE memory_nodes DROP COLUMN review_after; ALTER TABLE memory_nodes DROP COLUMN confirmed_at");
  db.close();
  h.store = new Store(path);
  expect(h.store.getMemoryNode(SOLAR, node)).toMatchObject({ id: node, title: "Keep it" });
});
