import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AutomaticDeliveries, NotifiedRun, RunnerFrame, SHUTTING_DOWN, automaticDeliveryOf, revertsEarlier, type Command, type Event, type Run, type RunNotification } from "@brt/protocol";
import { MERGE_GAP_MS, MERGE_WAIT_MS } from "./automatic.ts";
import type { OrchestratorOptions } from "../orchestrator/orchestrator.ts";
import { commentCommand } from "../pipeline/pipeline.ts";
import { deriveFacts } from "../runs/facts.ts";
import { createServer } from "../http/server.ts";
import { api, login } from "../testing/test-support.ts";
import type { Harness} from "../testing/test-support-delivery.ts";
import { FILES, dirs } from "../testing/test-support-delivery.ts";
import { BRANCH, CAPABLE, ON, SHOP, allOn, baseOf, changeRepo, commitOf, count, crOf, later, linkOf, mergeAnswer, mergedOf, remoteOf, run, setLevel, setProjects, shop, states, treeOf, who, wsAnswer, wsDecision, wsDelivered, wsMergeCommand, wsMerging, wsNextRound, type DeliverCommand, type MergeCommand, type Said } from "../testing/test-support-workspace.ts";
import { workspaceTargets } from "./workspace-merge.ts";

const DISK = { timeout: 30_000 };
const DELIVERS = ["workspace.deliver", "change_request.merge"];
const acts = (h: Harness): number => DELIVERS.reduce((sum, type) => sum + count(h, type), 0);

function onDisk(options: Partial<OrchestratorOptions> = ON): Harness {
  const dir = mkdtempSync(join(tmpdir(), "brt-tests-workspace-"));
  dirs.push(dir);
  return shop(options, CAPABLE, join(dir, "db.sqlite"));
}
const reasons = (h: Harness, id: string) => h.decisions(id).at(-1)?.checks.flatMap((c) => c.reasons.map((r) => [c.id, r.code, r.repo ?? r.name].filter((v) => v !== undefined).join(":")));
const attention = (h: Harness, id: string): string => run(h, id).attention_reason ?? "";
const causeOf = (h: Harness, id: string) => h.events(id).flatMap((e) => (e.type === "run.state_changed" ? [e.cause] : [])).at(-1);

describe("the automatic delivery of a workspace run", () => {
  it("delivers every decided tree, merges all repos with one command in clone order, and ends in delivered", () => {
    const h = shop();
    allOn(h);
    const id = wsDecision(h);
    expect(h.decisions(id)).toMatchObject([{ mode: "auto", shadow: false, trees: SHOP.map((repo) => ({ repo, tree: treeOf(repo) })) }]);
    expect(run(h, id)).toMatchObject({ state: "delivering", automatic_delivery: true });
    const deliver = h.take("workspace.deliver").command as DeliverCommand;
    expect(deliver.repos.map(({ repo, tree }) => ({ repo, tree }))).toEqual(SHOP.map((repo) => ({ repo, tree: treeOf(repo) })));
    expect(deliver.automatic).toBe(true);
    for (const { pr_body } of deliver.repos) {
      expect(pr_body).toContain("**No person approved this change.**");
      expect(pr_body).toContain("one of 3 change requests of the run");
      expect(pr_body).toContain("No independent check");
      expect(pr_body).not.toMatch(/Dana|0123abcd|evaluated by a human/);
    }
    wsDelivered(h, id);
    expect(run(h, id)).toMatchObject({ state: "merging", merge: { state: "waiting", delivered_commit: "", repos: SHOP.map((repo) => ({ repo, state: "waiting", delivered_commit: commitOf(repo) })) } });
    h.orchestrator.checkMerges();
    expect(count(h, "change_request.merge")).toBe(0);
    const command = wsMergeCommand(h);
    expect(command).toEqual({
      type: "change_request.merge",
      run_id: id,
      command_id: `${id}:merge:1:1`,
      kind: "delivery",
      repos: SHOP.map((repo) => ({ repo: `acme/${repo}`, branch: BRANCH, commit_sha: commitOf(repo), base_sha: baseOf(repo), method: "merge", require_protection: false, limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] } })),
    });
    wsAnswer(h, id, command, ["merged", "merged", "merged"]);
    expect(run(h, id)).toMatchObject({ state: "delivered", delivered_by: "auto", merge: { state: "merged", repos: SHOP.map((repo) => ({ repo, state: "merged", commit: mergedOf(repo) })) } });
    expect(states(h, id)).toEqual({ api: "merged", web: "merged", docs: "merged" });
    const last = h.events(id).findLast((e) => e.type === "run.state_changed");
    expect(last).toMatchObject({ state: "delivered", reason: expect.stringContaining("merged in every repo (api, web, docs). No person approved it.") });
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS * 2));
    expect(count(h, "change_request.merge")).toBe(1);
  });

  it("each repo keeps its own limits, method and protection in the command and in its change request", () => {
    const h = shop();
    allOn(h);
    changeRepo(h, "api", { max_files: 3, protected_paths: ["db/**"] });
    changeRepo(h, "web", { merge_method: "squash" });
    const entry = h.orchestrator.settings.auto_delivery?.repos.docs;
    const claim = { machine_id: "m1", enrolled_at: entry?.binding?.machines[0]?.enrolled_at ?? "", project: { forge: "github", host: "github.com", path: "acme/docs" }, state: "protected", branch: "main", required_checks: ["ci"], read_at: new Date().toISOString() };
    changeRepo(h, "docs", { protection: [claim] });
    const id = wsDecision(h);
    const { repos } = h.take("workspace.deliver").command as DeliverCommand;
    expect(repos.map((r) => r.pr_body.includes("No independent check"))).toEqual([true, true, false]);
    expect(repos.map((r) => /1 of at most (\d+) files/.exec(r.pr_body)?.[1])).toEqual(["3", "15", "15"]);
    wsDelivered(h, id);
    // Wider now than at the decision: the decided value stays. Stricter now: the value of now counts.
    changeRepo(h, "api", { max_files: 50, max_changed_lines: 100 });
    expect(wsMergeCommand(h).repos).toMatchObject([
      { method: "merge", require_protection: false, limits: { max_changed_lines: 100, max_files: 3, protected_paths: ["db/**"] } },
      { method: "squash", require_protection: false, limits: { max_files: 15 } },
      { method: "merge", require_protection: true },
    ]);
  });

  it("a picked subset needs only its own levels and the workspace", () => {
    const h = shop();
    allOn(h);
    setLevel(h, "repo", "docs", false);
    const id = wsMerging(h, { picked: ["api", "web"] }, false);
    const command = wsMergeCommand(h);
    expect(command.repos.map((r) => r.repo)).toEqual(["acme/api", "acme/web"]);
    wsAnswer(h, id, command, ["merged", "merged"]);
    expect(run(h, id)).toMatchObject({ state: "delivered", delivered_by: "auto" });
  });

  it("a repo without a change is not merged and does not have to be on", () => {
    const h = shop();
    allOn(h);
    setLevel(h, "repo", "docs", false);
    wsMerging(h, { changed: ["api", "web"] }, false);
    expect(wsMergeCommand(h).repos.map((r) => r.repo)).toEqual(["acme/api", "acme/web"]);
  });

  it("tells the webhook the state of each repo", async () => {
    const notes: RunNotification[] = [];
    const h = shop({ ...ON, notify: (_url, note) => (notes.push(note), Promise.resolve()) });
    const id = wsMerging(h);
    h.orchestrator.putSettings({ ...h.orchestrator.settings, webhook_url: "https://hooks.example/x" });
    wsAnswer(h, id, wsMergeCommand(h), ["merged", { code: "conflict" }]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(notes).toMatchObject([{ run: { state: "needs_attention", change_requests: [{ repo: "api", merge: "merged" }, { repo: "web", merge: "not_merged" }, { repo: "docs", merge: "not_tried" }] }, reason: expect.stringContaining("only some repos are merged") }]);
    expect(notes[0]?.run).not.toHaveProperty("delivered_by");
  });
});

describe("what keeps a workspace run with a person", () => {
  const stays = (h: Harness, id: string, reason: string): void => {
    expect(run(h, id).state).toBe("to_evaluate");
    expect(reasons(h, id)).toContain(reason);
    h.orchestrator.checkMerges(later());
    expect(acts(h)).toBe(0);
  };

  it.each<[string, (h: Harness) => void, string]>([
    ["one repo off", (h) => setLevel(h, "repo", "web", false), "setting:level_off:web"],
    ["the workspace off", (h) => setLevel(h, "workspace", "shop", false), "setting:level_off:shop"],
    ["one repo not bound", (h) => changeRepo(h, "docs", { binding: undefined }), "setting:level_not_bound:docs"],
    ["the machine not bound to one repo", (h) => changeRepo(h, "web", { binding: { project: { forge: "github", host: "github.com", path: "acme/web" }, machines: [] } }), "setting:machine_not_bound:web"],
    ["one repo bound to another project", (h) => changeRepo(h, "web", { binding: { ...h.orchestrator.settings.auto_delivery?.repos.web?.binding, project: { forge: "github", host: "github.com", path: "acme/other" } } }), "setting:project_differs:web"],
    ["the method rebase in one repo", (h) => changeRepo(h, "docs", { merge_method: "rebase" }), "runner:method_rebase:docs"],
    ["the size limit of one repo", (h) => changeRepo(h, "web", { max_changed_lines: 14 }), "size:too_many_lines:web"],
    ["a protected path of one repo", (h) => changeRepo(h, "docs", { protected_paths: ["src/**"] }), "protected_paths:protected_path:docs"],
  ])("%s", (_name, act, reason) => {
    const h = shop();
    allOn(h);
    act(h);
    stays(h, wsDecision(h), reason);
  });

  it("a workspace that nobody switched on", () => {
    const h = shop();
    for (const repo of SHOP) setLevel(h, "repo", repo, true);
    stays(h, wsDecision(h), "setting:level_not_set:shop");
  });

  it("a project that is not on, and a repo outside the project of the run", () => {
    const h = shop();
    allOn(h);
    setProjects(h, [{ id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: SHOP, workspaces: ["shop"] }]);
    const id = wsDecision(h, { project: "alpha-k3f9" });
    expect(run(h, id).state).toBe("to_evaluate");
    expect(acts(h)).toBe(0);
  });

  it.each<[string, Parameters<typeof wsDecision>[1], string]>([
    ["a run prepared by a runner that stored no origin", { remotes: { web: null } }, "setting:project_unknown:web"],
    ["an origin that is another project than the clone", { remotes: { web: remoteOf("web", "acme/other") } }, "setting:project_unknown:web"],
    ["the origin of another repo", { remotes: { web: { ...remoteOf("web"), alias: "api" } } }, "setting:project_unknown:web"],
    ["an origin that pushes elsewhere", { remotes: { web: { ...remoteOf("web"), origin_problem: "push_differs" } } }, "setting:project_unknown:web"],
    ["one repo whose gates report no sandbox", { entry: { web: { gate_sandbox: undefined } } }, "no_open_warnings:warning:web"],
    ["one repo whose gates ran outside the sandbox", { entry: { web: { gate_sandbox: false } } }, "no_open_warnings:warning:web"],
    ["one repo without gates", { entry: { docs: { configured: false } } }, "real_gates:gates_not_configured:docs"],
  ])("%s", (_name, options, reason) => {
    const h = shop();
    allOn(h);
    stays(h, wsDecision(h, options), reason);
  });

  it("two repos with the same forge project, whatever the host and the letters", () => {
    const h = shop(ON, CAPABLE, ":memory:", [remoteOf("api"), { ...remoteOf("web", "Acme/API") }]);
    for (const repo of ["api", "web"]) setLevel(h, "repo", repo, true);
    setLevel(h, "workspace", "shop", true);
    stays(h, wsDecision(h), "setting:same_project:web");
  });

  it.each(["workspace_merge", "merge", "change_request_check"])("a runner without %s: it gets no command it does not know", (missing) => {
    const h = shop(ON, CAPABLE.filter((c) => c !== missing));
    allOn(h);
    const id = wsDecision(h);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(acts(h)).toBe(0);
    h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: SHOP.map((repo) => ({ repo, tree: treeOf(repo) })) });
    h.take("workspace.deliver");
    wsDelivered(h, id);
    expect(run(h, id)).toMatchObject({ state: "delivered" });
    expect(run(h, id)).not.toHaveProperty("delivered_by");
    expect(count(h, "change_request.merge")).toBe(0);
  });

  it("a run prepared without an origin can still be delivered by a person", () => {
    const h = shop();
    allOn(h);
    const id = wsDecision(h, { remotes: { api: null, web: null, docs: null } });
    h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: SHOP.map((repo) => ({ repo, tree: treeOf(repo) })) });
    const deliver = h.take("workspace.deliver").command as DeliverCommand;
    expect(deliver).not.toHaveProperty("automatic");
    expect(deliver.repos[0]?.pr_body).not.toContain("No person approved this change");
    wsDelivered(h, id);
    expect(run(h, id).state).toBe("delivered");
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(0);
  });
});

describe("before the merge", () => {
  it("a delivery that fails in one repo merges nothing, and a person can approve to go on", () => {
    const h = shop();
    allOn(h);
    const id = wsDecision(h);
    h.take("workspace.deliver");
    wsDelivered(h, id, SHOP, { web: { ok: false, commit_sha: undefined, pr_url: undefined, failed_step: "push", error: "rejected" } });
    expect(run(h, id).state).toBe("needs_attention");
    expect(attention(h, id)).toContain("web");
    expect(attention(h, id)).not.toContain("pprove again");
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(0);
  });

  it.each<[string, object]>([
    ["no commit", { commit_sha: undefined }],
    ["another branch", { branch: "main" }],
    ["no change request", { pr_url: undefined }],
    ["the change request of another project", { pr_url: "https://github.com/acme/other/pull/2" }],
  ])("one repo delivered with %s: nothing is merged", (_name, over) => {
    const h = shop();
    allOn(h);
    const id = wsDecision(h);
    h.take("workspace.deliver");
    wsDelivered(h, id, SHOP, { web: over });
    h.orchestrator.checkMerges(later());
    expect(run(h, id).state).toBe("needs_attention");
    expect(count(h, "change_request.merge")).toBe(0);
  });

  it("one repo that waits merges none, and the same is asked again with a new command", () => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), ["not_tried", "waiting", "not_tried"]);
    expect(run(h, id)).toMatchObject({ state: "merging", merge: { state: "waiting", code: "checks_pending" } });
    expect(states(h, id)).toEqual({ api: "waiting", web: "waiting", docs: "waiting" });
    const second = wsMergeCommand(h);
    expect(second.command_id).toBe(`${id}:merge:1:2`);
    wsAnswer(h, id, second, ["merged", "merged", "merged"]);
    expect(run(h, id).state).toBe("delivered");
  });

  it.each<[string, (h: Harness) => void]>([
    ["the next check", (h) => h.orchestrator.checkMerges(later())],
    ["a reconnect", (h) => void h.connect(CAPABLE)],
  ])("a limit changed after the command was sent, which the change still fits: %s stops the run and sends nothing again", (_name, next) => {
    const h = shop();
    const id = wsMerging(h);
    wsMergeCommand(h);
    changeRepo(h, "docs", { max_changed_lines: 30 });
    next(h);
    expect(run(h, id).state).toBe("needs_attention");
    expect(attention(h, id)).toContain("its target changed after the command was sent");
    expect(count(h, "change_request.merge")).toBe(1);
  });

  it("gives up after the time limit with nothing merged", () => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), ["not_tried", "waiting", "not_tried"]);
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS));
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "stopped" } });
    expect(Object.values(states(h, id))).not.toContain("merged");
    expect(Object.values(states(h, id))).not.toContain("not_known");
    expect(causeOf(h, id)).toBe("merge_refused");
  });

  it("the moved base of one repo: a person, nothing merged, no base merge", () => {
    const h = shop(ON, [...CAPABLE, "base_merge"]);
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), ["not_tried", { code: "base_moved", base_sha_now: "f".repeat(40) }, "not_tried"]);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "refused", code: "base_moved" } });
    expect(attention(h, id)).toMatch(/^BRT merged nothing: not merged: api \(not tried.*web \(the base .*docs \(not tried/);
    h.orchestrator.checkMerges(later(MERGE_GAP_MS * 5));
    expect(count(h, "run.merge_base")).toBe(0);
    expect(count(h, "change_request.merge")).toBe(1);
  });
});

const NOT_TRIED: Said = "not_tried";
type Half = { name: string; said: Said[]; whole?: Partial<Extract<Event, { type: "merge.finished" }>>; states: string[]; run: string; cause: string; reason: RegExp };
const INTO_NEXT = { state: "merged", method: "merge", merge_commit_sha: "f".repeat(40), code: "merged_other_base", other_base: "next" } as const;
const HALF: Half[] = [
  { name: "a refusal of the second repo", said: ["merged", { code: "conflict" }, NOT_TRIED], states: ["merged", "not_merged", "not_tried"], run: "partial", cause: "merge_refused", reason: /^only some repos are merged automatically: merged: api; not merged: web \(.*conflict.*\), docs \(not tried/ },
  { name: "a refusal of the last repo", said: ["merged", "merged", { code: "checks_failed" }], states: ["merged", "merged", "not_merged"], run: "partial", cause: "merge_refused", reason: /merged: api, web; not merged: docs \(/ },
  { name: "a lost answer for the second repo", said: ["merged", { state: "unknown", code: "merge_unconfirmed" }, NOT_TRIED], states: ["merged", "not_known", "not_tried"], run: "partial", cause: "merge_unconfirmed", reason: /merged: api; not merged: docs \(.*; not known: web \(it may be merged/ },
  { name: "a lost answer for the first repo", said: [{ state: "unknown", code: "merge_unconfirmed" }, NOT_TRIED, NOT_TRIED], states: ["not_known", "not_tried", "not_tried"], run: "unknown", cause: "merge_unconfirmed", reason: /^it is not known which repos are merged: / },
  { name: "a resumed command that finds one merged and one waiting", said: ["merged", "waiting", NOT_TRIED], states: ["merged", "not_merged", "not_tried"], run: "partial", cause: "merge_refused", reason: /^only some repos/ },
  { name: "a person who merged the second on the forge meanwhile", said: ["merged", "merged_by_person", NOT_TRIED], states: ["merged", "not_merged", "not_tried"], run: "partial", cause: "merge_refused", reason: /merged: api; merged on the forge, not by BRT: web; not merged: docs/ },
  { name: "a person who merged the first on the forge before", said: ["merged_by_person", NOT_TRIED, NOT_TRIED], states: ["not_merged", "not_tried", "not_tried"], run: "refused", cause: "merge_refused", reason: /^BRT merged nothing: merged on the forge, not by BRT: api; not merged: web/ },
  { name: "a change request merged at an unknown commit", said: ["merged", { code: "not_open", change_request: "merged" }, NOT_TRIED], states: ["merged", "not_merged", "not_tried"], run: "partial", cause: "merge_unconfirmed", reason: /merged: api; not clear: web \(.*not known whether by BRT or a person, and it is not proven that it is the delivered change.*\); not merged: docs/ },
  { name: "a person who merged another commit", said: [{ code: "not_open", change_request: "merged", head_sha_now: "9".repeat(40) }, NOT_TRIED, NOT_TRIED], states: ["not_merged", "not_tried", "not_tried"], run: "refused", cause: "merge_unconfirmed", reason: /^BRT merged nothing: not clear: api \(.*not by BRT, and it is not proven/ },
  { name: "a merge into another branch", said: [{ code: "not_open", change_request: "merged", head_sha_now: "$commit", other_base: "next" }, NOT_TRIED, NOT_TRIED], states: ["not_merged", "not_tried", "not_tried"], run: "refused", cause: "merge_unconfirmed", reason: /^BRT merged nothing: not clear: api/ },
  { name: "a merge after an earlier call of brt without an answer", said: [{ code: "not_open", change_request: "merged", head_sha_now: "$commit", earlier_call: true }, NOT_TRIED, NOT_TRIED], states: ["not_merged", "not_tried", "not_tried"], run: "refused", cause: "merge_unconfirmed", reason: /^BRT merged nothing: not clear: api \(.*not known whether by BRT or a person/ },
  { name: "a person who closed the second", said: ["merged", { code: "not_open", change_request: "closed" }, NOT_TRIED], states: ["merged", "not_merged", "not_tried"], run: "partial", cause: "merge_refused", reason: /merged: api; not merged: web \(.*closed/ },
  { name: "a merge on another base", said: ["merged", { state: "merged", method: "merge", merge_commit_sha: "f".repeat(40), code: "merged_other_base" }, "merged"], states: ["merged", "merged", "merged"], run: "merged", cause: "merge_unconfirmed", reason: /^every repo is merged automatically, and not every one as expected: merged: api, docs; merged, and not as expected: web/ },
  { name: "a merge into another branch by BRT, and the rest not tried", said: ["merged", INTO_NEXT, NOT_TRIED], whole: { state: "refused" }, states: ["merged", "merged", "not_tried"], run: "partial", cause: "merge_unconfirmed", reason: /merged: api; merged into another branch: web \(into the branch "next", not the base branch that the run started from, .*not merged: docs .*or revert what BRT merged on the default branch\. Look there at the other branches/ },
  { name: "only a merge into another branch", said: [INTO_NEXT, NOT_TRIED, NOT_TRIED], whole: { state: "refused" }, states: ["merged", "not_tried", "not_tried"], run: "partial", cause: "merge_unconfirmed", reason: /^(?!.*revert).*merged into another branch: api/ },
  { name: "a merge that could not be read", said: [{ ...INTO_NEXT, code: "merged_unverified", other_base: undefined }, NOT_TRIED, NOT_TRIED], whole: { state: "refused" }, states: ["merged", "not_tried", "not_tried"], run: "partial", cause: "merge_unconfirmed", reason: /^(?!.*revert).*not known whether it is on the default branch/ },
  { name: "an answer that says merged and leaves out one repo", said: ["merged", "merged", { state: "not_tried", code: "other_repo" }], whole: { state: "merged" }, states: ["merged", "merged", "not_known"], run: "partial", cause: "merge_unconfirmed", reason: /not known: docs/ },
  { name: "an answer that says waiting and lists all as merged", said: ["merged", "merged", "merged"], whole: { state: "waiting" }, states: ["not_known", "not_known", "not_known"], run: "unknown", cause: "merge_unconfirmed", reason: /not known: api .*web .*docs/ },
  { name: "an answer of another kind", said: ["merged", "merged", "merged"], whole: { kind: "revert" }, states: ["not_known", "not_known", "not_known"], run: "unknown", cause: "merge_unconfirmed", reason: /not known: api/ },
];

describe("a merge that ends in the middle", () => {
  it("is delivered when a person merged the delivered commit in every repo where brt did not, and never says brt merged it all", () => {
    for (const said of [["merged_by_person", "merged_by_person", "merged_by_person"], ["merged", "merged_by_person", "merged_by_person"]] as const) {
      const h = shop();
      const id = wsMerging(h);
      wsAnswer(h, id, wsMergeCommand(h), said);
      expect(run(h, id).state).toBe("delivered");
      expect(run(h, id)).not.toHaveProperty("delivered_by");
      const comment = commentCommand({ ...run(h, id), ticket: { ...run(h, id).ticket, key: "SHOP-1" } } as Run);
      expect(comment?.command.merge).toBe(said[0] === "merged" ? "unknown" : "none");
      expect(comment?.command.repos).toEqual(["api", "web", "docs"].map((repo, i) => (said[i] === "merged" ? { repo, merge: "auto" } : { repo, merge: "none", merged_by: "forge" })));
    }
  });

  it.each(HALF)("$name: each repo says what is true, a person reads it, and no second command goes out", ({ said, whole, states: expected, run: state, cause, reason }) => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), said, whole);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state } });
    expect(run(h, id)).not.toHaveProperty("delivered_by");
    expect(Object.values(states(h, id))).toEqual(expected);
    expect(attention(h, id)).toMatch(reason);
    expect(causeOf(h, id)).toBe(cause);
    h.orchestrator.checkMerges(later(MERGE_GAP_MS * 5));
    h.connect(CAPABLE);
    h.instance = "p2";
    h.connect(CAPABLE);
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS * 2));
    expect(count(h, "change_request.merge")).toBe(1);
  });

  it("an answer without one repo, with one twice, or with a repo nobody asked for, proves nothing about it", () => {
    for (const change of ["left out", "twice", "another"] as const) {
      const h = shop();
      const id = wsMerging(h);
      const answer = mergeAnswer(wsMergeCommand(h), ["merged", "merged", "merged"]);
      const [api, web, docs] = answer.repos;
      if (api === undefined || web === undefined || docs === undefined) throw new Error("three repos");
      answer.repos = change === "left out" ? [api, web] : change === "twice" ? [api, web, docs, { ...docs, state: "refused" }] : [api, web, docs, { ...docs, repo: "acme/other" }];
      h.emit(id, answer);
      expect(run(h, id).state).toBe("needs_attention");
      expect(states(h, id).docs).toBe("not_known");
      expect(run(h, id)).not.toHaveProperty("delivered_by");
    }
  });

  it("the same answer again changes nothing", () => {
    const h = shop();
    const id = wsMerging(h);
    const event = h.envelope(id, mergeAnswer(wsMergeCommand(h), ["merged", { code: "conflict" }]));
    h.deliver(event);
    const before = run(h, id);
    h.deliver(event);
    expect(run(h, id)).toEqual(before);
    h.emit(id, { ...mergeAnswer({ ...(event.event as unknown as Extract<Command, { type: "change_request.merge" }>), repos: [] }, []), state: "merged" });
    expect(states(h, id)).toEqual({ api: "merged", web: "not_merged", docs: "not_tried" });
  });

  it("a stop without an answer reads as not known for every repo", () => {
    const h = shop();
    const id = wsMerging(h);
    const command = wsMergeCommand(h);
    h.store.stopAutoDelivery(who(h).person, who(h).actor);
    h.orchestrator.reloadSettings();
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "unknown" } });
    expect(states(h, id)).toEqual({ api: "not_known", web: "not_known", docs: "not_known" });
    expect(attention(h, id)).toContain("it is not known which repos are merged");
    wsAnswer(h, id, command, ["merged", "merged", "merged"]);
    expect(run(h, id).state).toBe("needs_attention");
  });

  it("a runner that shuts down keeps the run in merging, and the same command comes again", () => {
    const h = shop();
    const id = wsMerging(h);
    h.orchestrator.checkMerges(later());
    const refused = h.take("change_request.merge", false);
    h.result(refused, { error: "the runner is shutting down", code: SHUTTING_DOWN });
    expect(run(h, id).state).toBe("merging");
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.connect(CAPABLE);
    const again = h.take("change_request.merge");
    expect(again.command_id).toBe(refused.command_id);
    wsAnswer(h, id, again.command as never, ["merged", "merged", { code: "conflict" }]);
    expect(states(h, id)).toEqual({ api: "merged", web: "merged", docs: "not_merged" });
  });

  it("approve after it ends the run without another merge; the merged repo stays merged in every place", () => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), ["merged", { code: "conflict" }]);
    h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: SHOP.map((repo) => ({ repo, tree: treeOf(repo) })) });
    h.take("workspace.deliver");
    wsDelivered(h, id);
    expect(run(h, id)).toMatchObject({ state: "delivered", merge: { state: "partial" } });
    expect(run(h, id)).not.toHaveProperty("delivered_by");
    expect(crOf(h, id, "api")?.merge).toMatchObject({ state: "merged", commit: mergedOf("api") });
    h.orchestrator.checkMerges(later(MERGE_GAP_MS * 5));
    expect(count(h, "change_request.merge")).toBe(1);
  });

  it.each<[string, Said[]]>([
    ["merged one repo", ["merged", { code: "conflict" }]],
    ["may have merged one", [{ state: "unknown", code: "merge_unconfirmed" }]],
    ["found one merged by a person", [{ code: "not_open", change_request: "merged" }]],
  ])("a run whose earlier delivery %s is never automatic again", (_name, said) => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), said);
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    wsNextRound(h, id, 2);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(reasons(h, id)).toContain("run:merged_before");
    expect(count(h, "workspace.deliver")).toBe(1);
  });

  it("gives the review of a workspace run what the person asked for", () => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), ["not_tried", { code: "conflict" }]);
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    wsNextRound(h, id, 2);
    const reviews = h.sent.flatMap((f) => (f.type === "command" && f.command.type === "session.start" && f.command.prompt.startsWith("Review a change") ? [f.command.prompt] : []));
    expect(reviews.at(-1)).toContain("```text\nRename it.\n```");
    expect(reviews[0]).not.toContain("Rename it.");
  });

  it("a repo that is not changed any more after request changes stops the next delivery", () => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), ["not_tried", { code: "conflict" }]);
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Leave docs alone." });
    wsNextRound(h, id, 2, { changed: ["api", "web"] });
    expect(run(h, id).state).toBe("to_evaluate");
    expect(reasons(h, id)).toEqual(["run:person_stepped_in", "run:repo_dropped:docs"]);
  });

  it.each<[string, (h: Harness, id: string) => void]>([
    ["Request changes", (h, id) => void h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." })],
    ["a message", (h, id) => h.orchestrator.sendMessage(id, "Rename it.")],
  ])("after a refused merge, %s: a person's turn, whether somebody acted on the forge or not", (_name, ask) => {
    const acted = shop();
    const other = wsMerging(acted);
    wsAnswer(acted, other, wsMergeCommand(acted), ["not_tried", { code: "not_open", change_request: "closed" }]);
    ask(acted, other);
    wsNextRound(acted, other, 2);
    expect(run(acted, other).state).toBe("to_evaluate");
    acted.orchestrator.checkMerges(later(MERGE_GAP_MS * 5));
    expect([count(acted, "workspace.deliver"), count(acted, "change_request.merge")]).toEqual([1, 1]);

    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), ["not_tried", { code: "conflict" }]);
    // The refused command itself is never repeated.
    h.connect(CAPABLE);
    h.orchestrator.checkMerges(later(MERGE_GAP_MS * 5));
    expect(count(h, "change_request.merge")).toBe(1);
    ask(h, id);
    wsNextRound(h, id, 2);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(reasons(h, id)).toEqual(["run:person_stepped_in"]);
    expect([count(h, "workspace.deliver"), count(h, "change_request.merge")]).toEqual([1, 1]);
  });
});

describe("the ticket comment", () => {
  const COMMENTS = [...CAPABLE, "ticket_key", "ticket_comment", "ticket_comment_merge"];
  const keyed = (capabilities: string[], said: Said[]): { h: Harness; id: string } => {
    const h = shop(ON, capabilities);
    h.keyed = true;
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), said);
    return { h, id };
  };
  const approve = (h: Harness, id: string): void => {
    h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: SHOP.map((repo) => ({ repo, tree: treeOf(repo) })) });
    h.take("workspace.deliver");
    wsDelivered(h, id);
  };

  it("says of a run with all repos merged that each was merged automatically", () => {
    const { h } = keyed(COMMENTS, ["merged", "merged", "merged"]);
    expect(h.take("ticket.comment").command).toMatchObject({ merge: "auto", repos: SHOP.map((repo) => ({ repo, merge: "auto" })) });
  });

  it("names the state of each repo of a half-merged run, and never that all or none were merged", () => {
    const { h, id } = keyed(COMMENTS, ["merged", { state: "unknown", code: "merge_unconfirmed" }]);
    approve(h, id);
    expect(h.take("ticket.comment").command).toMatchObject({ merge: "unknown", repos: [{ repo: "api", merge: "auto" }, { repo: "web", merge: "unknown" }, { repo: "docs", merge: "none" }] });
  });

  it("is not sent to a runner that lost the capability, and a retry is refused too", () => {
    const { h, id } = keyed(COMMENTS, ["merged", { code: "conflict" }]);
    h.connect(COMMENTS.filter((c) => c !== "workspace_merge"));
    approve(h, id);
    expect(count(h, "ticket.comment")).toBe(0);
    expect(() => h.orchestrator.retryComment(id)).toThrow();
    expect(count(h, "ticket.comment")).toBe(0);
  });
});

describe("the list of automatic deliveries and the mark looked at", () => {
  it("shows a half-merged run in the list of each repo brt merged, and in no other", () => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), ["merged", { code: "conflict" }]);
    expect(h.store.automaticDeliveries("api", 10)).toMatchObject({ runs: [{ id }], not_looked_at: 1 });
    expect(h.store.automaticDeliveries("web", 10)).toEqual({ runs: [], not_looked_at: 0 });
    h.orchestrator.markLookedAt(id, who(h), undefined);
    expect(h.store.automaticDeliveries("api", 10)).toMatchObject({ runs: [{ id }], not_looked_at: 0 });
  });

  it("a run that merged nothing has no mark and is in no list", () => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), [{ code: "conflict" }]);
    expect(h.store.automaticDeliveries("api", 10)).toEqual({ runs: [], not_looked_at: 0 });
    expect(() => h.orchestrator.markLookedAt(id, who(h), undefined)).toThrow(expect.objectContaining({ status: 409 }));
  });

  it("the newest merge comes first, and the limit counts all", () => {
    const h = shop();
    const ids = [0, 1, 2].map((i) => {
      const id = wsMerging(h, {}, i === 0);
      wsAnswer(h, id, wsMergeCommand(h), ["merged", "merged", "merged"]);
      return id;
    });
    expect(h.store.automaticDeliveries("web", 2).not_looked_at).toBe(3);
    expect(h.store.automaticDeliveries("web", 2).runs).toHaveLength(2);
    expect(ids).toContain(h.store.automaticDeliveries("web", 2).runs[0]?.id);
  });
});

// The place in the flow, then the act of a person. A runner that does its work goes on after it.
describe("nothing is delivered or merged after a stop", () => {
  type At = "delivering" | "merging" | "waiting for the checks";
  const reach = (h: Harness, at: At): string => {
    allOn(h);
    const id = wsDecision(h);
    if (at === "delivering") return id;
    h.take("workspace.deliver");
    wsDelivered(h, id);
    if (at === "waiting for the checks") wsAnswer(h, id, wsMergeCommand(h), ["not_tried", "waiting", "not_tried"]);
    return id;
  };
  const stopAll = (h: Harness): void => void (h.store.stopAutoDelivery(who(h).person, who(h).actor), h.orchestrator.reloadSettings());
  const release = (h: Harness): void => void (h.store.releaseAutoDelivery(who(h).person, who(h).actor, () => undefined), h.orchestrator.reloadSettings());
  const machine = (h: Harness, scope: "repo" | "workspace", name: string, bound: boolean): void => {
    h.store.setAutoDeliveryBinding(who(h).person, who(h).actor, { scope, name }, (stored) => ({ ...stored?.binding, machines: bound ? [{ id: "m1", enrolled_at: h.store.getMachine("m1")?.created_at ?? "" }] : [] }) as never);
    h.orchestrator.reloadSettings();
  };
  const toggled = (h: Harness, scope: "repo" | "workspace", name: string, back: boolean): void => {
    const settings = h.orchestrator.settings.auto_delivery;
    const binding = (scope === "repo" ? settings?.repos[name] : settings?.workspaces[name])?.binding ?? null;
    const set = (enabled: boolean) => h.store.setAutoDeliveryField(who(h).person, who(h).actor, { scope, name }, "enabled", enabled, () => ({ binding: enabled ? binding : null }) as never);
    set(false);
    if (back) set(true);
    h.orchestrator.reloadSettings();
  };
  const LEVELS = [...SHOP.map((name) => ["repo", name] as const), ["workspace", "shop"] as const];
  const STOPS: [string, (h: Harness, id: string) => void][] = [
    ["Stop all", (h) => stopAll(h)],
    ["Stop all, then start again", (h) => (stopAll(h), release(h))],
    ...LEVELS.flatMap(([scope, name]): [string, (h: Harness, id: string) => void][] => [
      [`the ${scope} ${name} off`, (h) => toggled(h, scope, name, false)],
      [`the ${scope} ${name} off, then on`, (h) => toggled(h, scope, name, true)],
      [`the machine out of the ${scope} ${name}`, (h) => machine(h, scope, name, false)],
      [`the machine out of the ${scope} ${name}, then in`, (h) => (machine(h, scope, name, false), machine(h, scope, name, true))],
    ]),
    ["a server start with off, then with on", (h) => (h.restart(false, { loginRequired: true, autoDeliveryOff: true }), h.restart(false, ON))],
    ["a person's Stop", (h, id) => h.orchestrator.stop(id)],
  ];
  const goOn = (h: Harness, id: string): void => {
    h.orchestrator.checkMerges(later());
    if (run(h, id).state === "delivering") wsDelivered(h, id);
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.instance = "p2";
    h.connect(CAPABLE);
    if (run(h, id).state === "delivering") wsDelivered(h, id);
    h.orchestrator.checkMerges(later(MERGE_GAP_MS * 3));
  };
  const places: At[] = ["delivering", "merging", "waiting for the checks"];
  const rows = STOPS.flatMap(([stop, act]) => places.flatMap((at) => (["the same server", "a restarted server"] as const).map((server) => ({ stop, act, at, server }))));

  // A person's Stop is refused while a delivery is at work on a connected machine.
  it.each(rows.filter((r) => !(r.stop === "a person's Stop" && r.at === "delivering")))("$at, $stop, $server", DISK, ({ act, at, server }) => {
    const h = onDisk();
    const id = reach(h, at);
    const before = h.sent;
    const sent = acts(h);
    act(h, id);
    if (server === "a restarted server") h.restart();
    const fresh = h.sent !== before;
    if (fresh) h.connect(CAPABLE);
    goOn(h, id);
    expect(acts(h)).toBe(fresh ? 0 : sent);
    expect(["needs_attention", "discarded", "to_evaluate"]).toContain(run(h, id).state);
  });

  it.each(rows.filter((r) => r.at === "merging"))("a late answer after $stop, $server, says what is merged and moves nothing", DISK, ({ act, server }) => {
    const h = onDisk();
    const id = reach(h, "merging");
    const command = wsMergeCommand(h);
    act(h, id);
    if (server === "a restarted server") h.restart();
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.instance = "p2";
    h.connect(CAPABLE);
    const { state } = run(h, id);
    expect(["needs_attention", "discarded"]).toContain(state);
    const sent = acts(h);
    for (let twice = 0; twice < 2; twice++) wsAnswer(h, id, command, ["merged", { code: "conflict" }, "not_tried"]);
    expect(run(h, id)).toMatchObject({ state, merge: { state: "partial" } });
    expect(run(h, id)).not.toHaveProperty("delivered_by");
    expect(SHOP.map((repo) => crOf(h, id, repo)?.merge?.state)).toEqual(["merged", "not_merged", "not_tried"]);
    goOn(h, id);
    expect(run(h, id).state).toBe(state);
    expect(acts(h)).toBe(sent);
    if (state === "needs_attention") expect(attention(h, id)).toContain("The runner answered later: only some repos are merged");
  });

  it("a late answer that every repo is merged makes no automatic delivery of the run, and each repo can be reverted", () => {
    const h = shop();
    const id = wsMerging(h);
    const command = wsMergeCommand(h);
    h.orchestrator.stop(id);
    h.runnerClockMs = -3_600_000;
    wsAnswer(h, id, command, ["merged", "merged", "merged"]);
    h.runnerClockMs = 0;
    h.take("run.stop");
    expect(Date.now() - Date.parse(crOf(h, id, "web")?.merge?.at ?? "")).toBeGreaterThan(3_500_000);
    expect(run(h, id)).toMatchObject({ state: "discarded", merge: { state: "merged" } });
    expect(run(h, id)).not.toHaveProperty("delivered_by");
    for (const repo of SHOP) expect(h.orchestrator.revertPreview(id, repo)).toMatchObject({ allowed: true });
  });

  it("a late answer that nothing was merged does not make the next delivery automatic", () => {
    const h = shop();
    const id = wsMerging(h);
    const command = wsMergeCommand(h);
    stopAll(h);
    release(h);
    h.orchestrator.checkMerges(later());
    wsAnswer(h, id, command, ["not_tried", { code: "conflict" }, "not_tried"]);
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    wsNextRound(h, id, 2);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(reasons(h, id)).toContain("run:merged_before");
  });

  it.each(places)("without a stop the run goes on: %s", DISK, (at) => {
    const h = onDisk();
    const id = reach(h, at);
    goOn(h, id);
    expect(count(h, "change_request.merge")).toBeGreaterThan(at === "waiting for the checks" ? 1 : 0);
    expect(run(h, id).state).toBe("merging");
  });

  it("the switch-off of the workspace or of a repo of the delivery counts for the run, and that of another repo does not", () => {
    const h = shop();
    allOn(h);
    const line = (repos: string[]) => h.store.lastAutoDeliveryOff({ repo: "api", workspace: "shop", machine_id: "m1" }, repos);
    const off = (scope: "repo" | "workspace", name: string) => h.store.setAutoDeliveryField(who(h).person, who(h).actor, { scope, name }, "enabled", false, () => undefined);
    off("repo", "docs");
    expect(line(["api", "web"])).toBe(0);
    const docs = line(["api", "docs"]);
    expect(docs).toBeGreaterThan(0);
    off("workspace", "shop");
    expect(line(["api", "web"])).toBeGreaterThan(docs);
  });

  // Seeded, so a failure comes again. What must hold is read from the commands and the stored events alone.
  it("holds for any order of answers, reconnects, restarts and acts of a person", { timeout: 60_000 }, () => {
    let seed = 326;
    const random = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return (seed >>> 8) % n;
    };
    const SAID: Said[] = ["merged", "merged", "waiting", "not_tried", { code: "conflict" }, { code: "base_moved" }, { state: "unknown", code: "merge_unconfirmed" }, { code: "not_open", change_request: "merged" }, { code: "not_open", change_request: "closed" }, "merged_by_person", "merged_by_person"];
    let delivered = 0;
    let partial = 0;
    let afterAct = 0;
    let cameLate = 0;
    let neverCame = 0;
    for (let game = 0; game < 250; game++) {
      const h = shop();
      allOn(h);
      const id = wsDecision(h);
      let stoppedAt: number | null = null;
      let ended: number | null = null;
      let lost = false;
      let came = false;
      let switchedOff = false;
      let now = later();
      for (let step = 0; step < 10; step++) {
        const kind = random(10);
        const { state } = run(h, id);
        if (state === "delivering" && random(6) === 0) {
          // The server stops to wait, and automatic delivery is on again.
          h.store.stopAutoDelivery(who(h).person, who(h).actor);
          h.orchestrator.reloadSettings();
          h.connect(CAPABLE);
          h.store.releaseAutoDelivery(who(h).person, who(h).actor, () => undefined);
          h.orchestrator.reloadSettings();
          stoppedAt ??= acts(h);
          lost = true;
        } else if (lost && !came && random(3) === 0) {
          const command_id = `${id}:deliver:1`;
          wsDelivered(h, id, SHOP, Object.fromEntries(SHOP.map((repo) => [repo, { command_id }])), { command_id });
          came = true;
        } else if (kind < 3 && state === "delivering") wsDelivered(h, id, SHOP, random(5) === 0 ? { web: { ok: false, failed_step: "push", error: "the change request is closed", stopped: { code: "not_open", change_request: "closed" } } } : {});
        else if (kind < 5) h.orchestrator.checkMerges((now += MERGE_GAP_MS + 1_000));
        else if (kind < 8) {
          const open = h.sent.findLast((f) => f.type === "command" && f.command.type === "change_request.merge");
          if (open?.type === "command") {
            const said = random(3) === 0 ? (["merged", "merged", "merged"] satisfies Said[]) : SHOP.map(() => SAID[random(SAID.length)] as Said);
            wsAnswer(h, id, open.command as never, said);
          }
        } else if (kind === 8) h.connect(CAPABLE);
        else if (random(3) === 0 && stoppedAt === null) {
          const [name, act] = STOPS[random(STOPS.length)] as (typeof STOPS)[number];
          if (name.includes("server start") || (name === "a person's Stop" && state !== "merging")) continue;
          act(h, id);
          stoppedAt = acts(h);
          switchedOff = true;
        }
        const after = run(h, id);
        const repos = after.merge?.repos ?? [];
        // A finished word about the merge is followed by no command.
        if (ended === null && after.state !== "delivering" && after.state !== "merging") ended = acts(h);
        if (stoppedAt !== null) expect(acts(h)).toBe(stoppedAt);
        if (ended !== null) expect(acts(h)).toBe(ended);
        if (after.state === "delivered") {
          const byBrt = repos.filter((r) => r.state === "merged" && r.code === undefined);
          const byPerson = repos.filter((r) => r.change_request === "merged" && r.merged_by === "forge" && r.other_change === undefined);
          expect(byBrt.length + byPerson.length).toBe(SHOP.length);
          expect(after.delivered_by).toBe(byPerson.length === 0 ? "auto" : undefined);
        } else expect(after).not.toHaveProperty("delivered_by");
        if (after.merge?.state === "partial" && after.state !== "delivered") expect(attention(h, id)).toContain("only some repos are merged");
        for (const command of h.sent.flatMap((f) => (f.type === "command" && f.command.type === "change_request.merge" ? [f.command] : []))) {
          expect(command.repos.map((r) => [r.commit_sha, r.limits])).toEqual(SHOP.map((repo) => [commitOf(repo), { max_changed_lines: 400, max_files: 15, protected_paths: [] }]));
        }
      }
      // Of two answers to one command the first counts.
      const taken = h.events(id).filter((e, i, all) => e.type !== "merge.finished" || all.findIndex((o) => o.type === "merge.finished" && o.command_id === e.command_id) === i);
      const acted = taken.some((e) => (e.type === "delivery.finished" && e.stopped !== undefined) || (e.type === "merge.finished" && e.repos.some((r) => r.state === "refused" && r.code === "not_open")));
      if (acted && run(h, id).state === "needs_attention") {
        afterAct += 1;
        const before = acts(h);
        h.connect(CAPABLE);
        h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
        wsNextRound(h, id, 2);
        goOn(h, id);
        expect(run(h, id).state).toBe("to_evaluate");
        // merged_before when the change of a repo is or may be live.
        expect(reasons(h, id)?.some((r) => r === "run:acted_on_forge" || r === "run:merged_before")).toBe(true);
        expect(acts(h)).toBe(before);
      }
      if (lost && !switchedOff) {
        expect(run(h, id).state).toBe("needs_attention");
        expect(run(h, id).late_delivery !== undefined).toBe(came);
        const before = count(h, "workspace.deliver");
        h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
        wsNextRound(h, id, 2);
        expect(run(h, id).state).toBe("to_evaluate");
        expect(count(h, "workspace.deliver")).toBe(before);
        expect(reasons(h, id)?.includes("run:delivery_unknown")).toBe(!came);
        if (came) cameLate += 1;
        else neverCame += 1;
      }
      if (run(h, id).state === "delivered") delivered += 1;
      if (run(h, id).merge?.state === "partial") partial += 1;
    }
    // The games reach both ends, so the rules above were tested.
    expect(delivered).toBeGreaterThan(5);
    expect(partial).toBeGreaterThan(5);
    expect(afterAct).toBeGreaterThan(5);
    expect(cameLate).toBeGreaterThan(5);
    expect(neverCame).toBeGreaterThan(5);
  });
});

describe("somebody acted on the change request of one repo", () => {
  const STOPPED = { ok: false, pr_url: undefined, failed_step: "push", error: "the change request is closed" } as const;
  const closed = { ...STOPPED, stopped: { code: "not_open", change_request: "closed" } } as const;
  const again = (h: Harness, id: string, round: number): void => {
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    wsNextRound(h, id, round);
  };
  const approve = (h: Harness, id: string, round: number): DeliverCommand => {
    h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: SHOP.map((repo) => ({ repo, tree: treeOf(repo, round) })) });
    return h.take("workspace.deliver").command as DeliverCommand;
  };
  // The first delivery, sent and not answered: it can come again and find what somebody did on the forge.
  const first = (): { h: Harness; id: string } => {
    const h = onDisk();
    allOn(h);
    const id = wsDecision(h);
    h.take("workspace.deliver");
    return { h, id };
  };
  const noMerge = (h: Harness, id: string, merges: number): void => {
    h.orchestrator.checkMerges(later(MERGE_GAP_MS * 5));
    h.connect(CAPABLE);
    expect(count(h, "change_request.merge")).toBe(merges);
    expect(run(h, id)).not.toHaveProperty("delivered_by");
  };

  it.each([
    { name: "closed", stopped: { code: "not_open", change_request: "closed" as const }, words: "was closed" },
    { name: "merged at another commit", stopped: { code: "not_open", change_request: "merged" as const, head_sha_now: "9".repeat(40) }, words: "was merged" },
    { name: "a draft again", stopped: { code: "draft" }, words: "set back to draft" },
    { name: "with another base", stopped: { code: "base_branch_differs", other_base: "next" }, words: "another base branch" },
    { name: "with another commit", stopped: { code: "head_moved" }, words: "a commit that BRT did not make" },
    { name: "without its branch", stopped: { code: "branch_deleted" }, words: "lost its branch" },
  ])("$name, found by a delivery in one repo: no later delivery of the run is automatic, and BRT merges nothing that an approval opens", ({ stopped, words }) => {
    const { h, id } = first();
    wsDelivered(h, id, SHOP, { api: STOPPED, web: { ...STOPPED, stopped }, docs: STOPPED });
    expect(run(h, id).state).toBe("needs_attention");
    expect(causeOf(h, id)).toBe("merge_refused");
    for (const round of [2, 3]) {
      again(h, id, round);
      expect(run(h, id).state).toBe("to_evaluate");
      expect(reasons(h, id)).toContain("run:acted_on_forge");
      expect(h.events(id).findLast((e) => e.type === "run.state_changed")).toMatchObject({ reason: expect.stringContaining(words) });
    }
    expect(count(h, "workspace.deliver")).toBe(1);
    expect(approve(h, id, 3)).not.toHaveProperty("automatic");
    wsDelivered(h, id);
    expect(run(h, id).state).toBe("delivered");
    noMerge(h, id, 0);
  });

  it.each<[string, Said]>([
    ["closed", { code: "not_open", change_request: "closed" }],
    ["a draft", { code: "draft" }],
    ["at another commit", { code: "head_moved" }],
  ])("found by the merge step in any repo (%s): the next delivery waits for a person", (_name, said) => {
    for (const at of [0, 1, 2]) {
      const h = shop();
      const id = wsMerging(h);
      wsAnswer(h, id, wsMergeCommand(h), SHOP.map((_, i) => (i === at ? said : "not_tried")));
      again(h, id, 2);
      expect(run(h, id).state).toBe("to_evaluate");
      expect(reasons(h, id)).toContain("run:acted_on_forge");
      expect(count(h, "workspace.deliver")).toBe(1);
    }
  });

  it("a first delivery that came again and found one closed stops the same way", () => {
    const h = shop();
    allOn(h);
    const id = wsDecision(h);
    h.take("workspace.deliver");
    wsDelivered(h, id, SHOP, { web: closed });
    again(h, id, 2);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(count(h, "workspace.deliver")).toBe(1);
  });

  it("a forge that could not be read is nobody's act", () => {
    const { h, id } = first();
    wsDelivered(h, id, SHOP, { web: { ...STOPPED, stopped: { code: "unreadable" } } });
    expect(run(h, id).state).toBe("needs_attention");
    again(h, id, 2);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(reasons(h, id)).toEqual(["run:person_stepped_in"]);
  });

  it.each<[string, Said, string | undefined]>([
    ["closed", { code: "not_open", change_request: "closed" }, undefined],
    ["with a commit of a person", { code: "head_moved" }, "BRT pushed nothing now: the last time it looked, a pull request of the run had a commit that BRT did not make, so the delivered commit was not the last one there"],
  ])("an approval right after a merge step that found one %s takes that change request as it is", (_name, said, reason) => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), ["not_tried", said, "not_tried"]);
    expect(approve(h, id, 1).repos.map((r) => [r.repo, r.as_it_is, r.closed_url])).toEqual([["api", undefined, undefined], ["web", true, undefined], ["docs", undefined, undefined]]);
    wsDelivered(h, id, SHOP);
    expect(h.events(id).findLast((e) => e.type === "run.state_changed")).toEqual({ type: "run.state_changed", state: "delivered", ...(reason === undefined ? {} : { reason }) });
  });

  it("an approval names the closed change request of that repo only, so the runner opens another one there", () => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), ["not_tried", { code: "not_open", change_request: "closed" }, "not_tried"]);
    again(h, id, 2);
    expect(approve(h, id, 2).repos.map((r) => [r.repo, r.closed_url])).toEqual([["api", undefined], ["web", linkOf("web")], ["docs", undefined]]);
  });

  it("holds after a restart of the server", DISK, () => {
    const h = onDisk();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), ["not_tried", { code: "not_open", change_request: "closed" }, "not_tried"]);
    h.restart();
    h.connect(CAPABLE);
    again(h, id, 2);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(reasons(h, id)).toContain("run:acted_on_forge");
  });

  it.each(["change_request_check", "workspace_merge"])("a runner that lost %s after the first delivery gets no second one", (missing) => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), ["not_tried", { code: "conflict" }, "not_tried"]);
    h.connect(CAPABLE.filter((c) => c !== missing));
    again(h, id, 2);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(count(h, "workspace.deliver")).toBe(1);
  });
});

describe("the result of a delivery that comes after the server stopped to wait for it, or never", () => {
  const LOST = "not delivered automatically: the result of an earlier delivery of this run is not known, and BRT may not know its change request, so a person decides";
  const reconnect = (h: Harness): void => (h.orchestrator.runnerClosed(h.conn, "m1"), void h.connect(CAPABLE));
  // Stop all while the delivery is at work, a restart of the server, and automatic delivery on again.
  const lost = (): { h: Harness; id: string } => {
    const h = onDisk();
    allOn(h);
    const id = wsDecision(h);
    h.take("workspace.deliver");
    h.store.stopAutoDelivery(who(h).person, who(h).actor);
    h.restart();
    h.connect(CAPABLE);
    expect(run(h, id).state).toBe("needs_attention");
    h.store.releaseAutoDelivery(who(h).person, who(h).actor, () => undefined);
    h.orchestrator.reloadSettings();
    return { h, id };
  };
  const named = (id: string, n = 1) => Object.fromEntries([...SHOP, ""].map((repo) => [repo, { command_id: `${id}:deliver:${n}` }]));
  const answers = (h: Harness, id: string, over: Parameters<typeof wsDelivered>[3] = {}, n = 1): void => {
    const each = Object.fromEntries(SHOP.map((repo) => [repo, { ...named(id, n)[repo], ...over[repo] }]));
    wsDelivered(h, id, SHOP, each, named(id, n)[""]);
  };
  const again = (h: Harness, id: string, round: number): void => {
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    wsNextRound(h, id, round);
  };
  const asPerson = (h: Harness, id: string, round: number): void => {
    const sent = acts(h);
    again(h, id, round);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(reasons(h, id)).toContain("run:delivery_unknown");
    expect(h.events(id).findLast((e) => e.type === "run.state_changed")).toMatchObject({ reason: LOST });
    expect(acts(h)).toBe(sent);
  };
  const FAILED = { ok: false, pr_url: undefined, failed_step: "push", error: "refused" } as const;

  it("late: every link is known, the run does not move, and new work after it waits for a person", DISK, () => {
    const { h, id } = lost();
    const sent = h.sent.length;
    const states = () => h.events(id).filter((e) => e.type === "run.state_changed").length;
    const before = states();
    answers(h, id);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", late_delivery: { ok: true, links: SHOP.map((repo) => ({ repo, url: linkOf(repo) })) } });
    expect(run(h, id).change_requests?.map((cr) => cr.url)).toEqual(SHOP.map(linkOf));
    expect(attention(h, id)).toContain(`The runner answered later: it had delivered every repo (api: delivered the change (commit ${commitOf("api").slice(0, 12)})`);
    reconnect(h);
    h.orchestrator.checkMerges(later(MERGE_GAP_MS * 3));
    expect(h.sent.slice(sent).filter((f) => f.type === "command")).toEqual([]);
    expect(states()).toBe(before);
    again(h, id, 2);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(reasons(h, id)).toEqual(["run:person_stepped_in"]);
    h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: SHOP.map((repo) => ({ repo, tree: treeOf(repo, 2) })) });
    expect(h.take("workspace.deliver").command).not.toHaveProperty("automatic");
    expect(run(h, id)).not.toHaveProperty("late_delivery");
  });

  it("never: no later delivery is automatic, also after a restart of the server", DISK, () => {
    const { h, id } = lost();
    asPerson(h, id, 2);
    h.restart();
    h.connect(CAPABLE);
    asPerson(h, id, 3);
  });

  it("the results of the repos without the one of the whole delivery: the links are known, and a person decides", DISK, () => {
    const { h, id } = lost();
    h.emit(id, { type: "delivery.finished", repo: "api", ok: true, branch: BRANCH, commit_sha: commitOf("api"), pr_url: linkOf("api"), command_id: `${id}:deliver:1` });
    expect(crOf(h, id, "api")?.url).toBe(linkOf("api"));
    expect(run(h, id)).not.toHaveProperty("late_delivery");
    asPerson(h, id, 2);
  });

  it.each([true, false])("a result of the whole delivery that says nothing of one repo (ok: %s, in time): a person decides", (ok) => {
    const h = shop();
    allOn(h);
    const id = wsDecision(h);
    h.take("workspace.deliver");
    wsDelivered(h, id, ["api", "web"], {}, ok ? {} : { ok, error: "the runner could not finish the delivery" });
    h.orchestrator.checkMerges(later());
    expect(run(h, id).state).toBe("needs_attention");
    asPerson(h, id, 2);
  });

  it("a refused commit message says nothing of the repos, and touched none: the delivery is not unknown", () => {
    const h = shop();
    allOn(h);
    const id = wsDecision(h);
    h.take("workspace.deliver");
    wsDelivered(h, id, [], {}, { ok: false, failed_step: "commit_msg", failed_at: "commit_msg", error: "the title needs a scope" });
    expect(run(h, id).state).toBe("needs_attention");
    again(h, id, 2);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(reasons(h, id)).toEqual(["run:person_stepped_in"]);
  });

  it("the runner has seen a later command: a person decides, and the server counts on above it", () => {
    const h = shop();
    allOn(h);
    const id = wsDecision(h);
    h.take("workspace.deliver");
    const refused = { type: "delivery.finished", ok: false, branch: "feature/GH-12", error: "the runner did nothing", failed_step: "push", last_attempt: 4 } as const;
    h.emit(id, { ...refused, command_id: `${id}:deliver:1` });
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: "not delivered: the runner did nothing" });
    expect(h.orchestrator.evidence(id).delivery).not.toHaveProperty("failed_step");
    asPerson(h, id, 2);
    h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: SHOP.map((repo) => ({ repo, tree: treeOf(repo, 2) })) });
    expect(h.take("workspace.deliver").command_id).toBe(`${id}:deliver:5`);
    const before = run(h, id);
    for (const old of [1, 4]) h.emit(id, { ...refused, command_id: `${id}:deliver:${old}` });
    expect(run(h, id)).toEqual(before);
    answers(h, id, {}, 5);
    expect(run(h, id).state).toBe("delivered");
    h.emit(id, { ...refused, command_id: `${id}:deliver:1` });
    expect(run(h, id).state).toBe("delivered");
  });

  it("twice: the first one counts", DISK, () => {
    const { h, id } = lost();
    answers(h, id);
    const first = run(h, id);
    answers(h, id, { web: FAILED });
    expect(run(h, id)).toEqual(first);
  });

  it.each([["an older runner, without a command", undefined], ["an answer to another command", 7]] as const)("%s: not known", (_name, n) => {
    const { h, id } = lost();
    if (n === undefined) wsDelivered(h, id);
    else answers(h, id, {}, n);
    expect(run(h, id)).not.toHaveProperty("late_delivery");
    expect(run(h, id)).not.toHaveProperty("change_requests");
    asPerson(h, id, 2);
  });

  it("the result of the lost delivery comes after a person approved: it is one of an older command, and changes nothing", DISK, () => {
    const { h, id } = lost();
    h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: SHOP.map((repo) => ({ repo, tree: treeOf(repo) })) });
    answers(h, id, { web: { pr_url: "https://github.com/acme/web/pull/9" } }, 1);
    expect(run(h, id).state).toBe("delivering");
    expect(run(h, id)).not.toHaveProperty("change_requests");
    answers(h, id, { web: FAILED }, 2);
    expect(run(h, id).state).toBe("needs_attention");
    // The second result is known, the first one still is not.
    asPerson(h, id, 2);
  });

  it("late, and one repo failed: the page says which, and new work after it waits for a person", DISK, () => {
    const { h, id } = lost();
    answers(h, id, { web: FAILED });
    expect(attention(h, id)).toContain("it had not delivered every repo (api: delivered the change");
    expect(attention(h, id)).toContain("web: failed at the step push: refused");
    again(h, id, 2);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(run(h, id).change_requests?.map((cr) => cr.url)).toEqual([linkOf("api"), linkOf("docs")]);
  });

  it("late, and the runner had stopped for a closed change request: it counts for every later delivery", DISK, () => {
    const { h, id } = lost();
    answers(h, id, { web: { ...FAILED, stopped: { code: "not_open", change_request: "closed" } } });
    expect(attention(h, id)).toContain("web: stopped, because a change request of the run branch was closed on the forge");
    again(h, id, 2);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(reasons(h, id)).toContain("run:acted_on_forge");
  });

  it("late, after a person discarded the run: the run stays as it is, with the links", DISK, () => {
    const { h, id } = lost();
    h.orchestrator.evaluate(id, { decision: "discard", override: false });
    for (const frame of h.sent) if (frame.type === "command" && frame.command.type === "run.stop") h.result(frame);
    const ended = run(h, id);
    expect(ended.state).toBe("discarded");
    answers(h, id);
    expect(run(h, id)).toMatchObject({ state: "discarded", updated_at: ended.updated_at, late_delivery: { ok: true } });
  });
});

describe("the revert of one repo", () => {
  type RevertCommand = Extract<Command, { type: "change_request.revert" }>;
  const TREE = "9".repeat(40);
  const half = (options: Partial<OrchestratorOptions> = ON): { h: Harness; id: string } => {
    const h = shop(options);
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), ["merged", "merged", { code: "conflict" }]);
    return { h, id };
  };
  const ask = (h: Harness, id: string, repo?: string) => h.orchestrator.requestRevert(id, who(h), repo);
  const made = (h: Harness, id: string, over: Partial<Extract<Event, { type: "revert.finished" }>> = {}): RevertCommand => {
    const command = h.take("change_request.revert").command as RevertCommand;
    h.emit(id, { type: "revert.finished", command_id: command.command_id, ok: true, branch: command.branch, commit_sha: "a".repeat(40), base_sha: "d".repeat(40), tree: TREE, pr_url: `https://github.com/acme/${command.repo}/pull/9`, ...over });
    return command;
  };
  const answered = (h: Harness, id: string, said: "merged" | "conflict"): MergeCommand => {
    const command = wsMergeCommand(h);
    const [target] = command.repos;
    if (target === undefined) throw new Error("no target");
    const entry = said === "merged" ? { state: "merged" as const, method: "merge" as const, merge_commit_sha: "f".repeat(40), parents: [target.base_sha, target.commit_sha], tree: TREE } : { state: "refused" as const, code: "conflict" };
    h.emit(id, { type: "merge.finished", command_id: command.command_id, kind: "revert", state: entry.state, repos: [{ repo: target.repo, commit_sha: target.commit_sha, ...entry }] });
    return command;
  };

  it("each merged repo has its own revert, with its own state, ids and target, and the run stays what it was", () => {
    const { h, id } = half();
    const before = run(h, id);
    ask(h, id, "web");
    expect(crOf(h, id, "web")?.revert).toMatchObject({ state: "making", merge_commit: mergedOf("web") });
    expect(crOf(h, id, "api")?.revert).toBeUndefined();
    ask(h, id, "api");
    const web = made(h, id);
    expect(web).toMatchObject({ command_id: `${id}:revert:web:1`, repo: "web", per_repo: true, project: { path: "acme/web" }, merge_commit: mergedOf("web"), delivered_commit: commitOf("web") });
    expect(web.body).toContain(linkOf("web"));
    expect(crOf(h, id, "web")?.revert?.state).toBe("waiting");
    expect(crOf(h, id, "api")?.revert?.state).toBe("making");
    const first = answered(h, id, "merged");
    expect(first).toMatchObject({ kind: "revert", command_id: `${id}:revert-merge:web:1:1`, repos: [{ repo: "acme/web", commit_sha: "a".repeat(40), limits: { max_changed_lines: 400 } }] });
    expect(crOf(h, id, "web")?.revert).toMatchObject({ state: "merged", merged_by: "brt" });
    expect(crOf(h, id, "api")?.revert?.state).toBe("making");
    const api = made(h, id, { ok: false, commit_sha: undefined, pr_url: undefined, failed_step: "revert", error: "conflict in a.txt" });
    expect(api.command_id).toBe(`${id}:revert:api:1`);
    expect(crOf(h, id, "api")?.revert).toMatchObject({ state: "failed", reason: "conflict in a.txt" });
    expect(crOf(h, id, "web")?.revert?.state).toBe("merged");
    const after = run(h, id);
    expect({ ...after, change_requests: after.change_requests?.map(({ revert, ...cr }) => (void revert, cr)) }).toEqual(before);
    expect(after.revert).toBeUndefined();
    ask(h, id, "api");
    expect(h.take("change_request.revert").command).toMatchObject({ command_id: `${id}:revert:api:2` });
    expect(() => ask(h, id, "web")).toThrow("asked for already");
  });

  it.each([true, false])("a repo with a newer change says that its merge was of the earlier one, the others do not (late answer: %s)", (late) => {
    const h = shop();
    const id = wsMerging(h);
    const command = wsMergeCommand(h);
    if (late) h.orchestrator.checkMerges(later(MERGE_WAIT_MS * 2));
    wsAnswer(h, id, command, ["merged", "merged", { code: "conflict" }]);
    expect(crOf(h, id, "web")?.merge).not.toHaveProperty("earlier");
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    // api stays as it was merged.
    wsNextRound(h, id, 2, { trees: { api: treeOf("api"), web: treeOf("web", 2), docs: treeOf("docs", 2) } });
    expect(crOf(h, id, "api")?.merge).not.toHaveProperty("earlier");
    expect(crOf(h, id, "web")?.merge).toMatchObject({ state: "merged", earlier: true, pr_url: linkOf("web") });
    h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: [{ repo: "api", tree: treeOf("api") }, { repo: "web", tree: treeOf("web", 2) }, { repo: "docs", tree: treeOf("docs", 2) }] });
    h.take("workspace.deliver");
    const next = "https://github.com/acme/web/pull/8";
    wsDelivered(h, id, SHOP, { web: { commit_sha: "9".repeat(40), pr_url: next } });
    expect(run(h, id).state).toBe("delivered");
    expect(run(h, id)).not.toHaveProperty("delivered_by");
    expect(crOf(h, id, "api")?.merge).toMatchObject({ state: "merged" });
    expect(crOf(h, id, "api")?.merge).not.toHaveProperty("earlier");
    expect(crOf(h, id, "web")).toMatchObject({ url: next, merge: { state: "merged", earlier: true, pr_url: linkOf("web") } });
    expect(crOf(h, id, "web")).not.toHaveProperty("state");
    expect(h.store.automaticDeliveries("web", 10)).toMatchObject({ runs: [{ id }], not_looked_at: 1 });
    expect(automaticDeliveryOf(run(h, id), "web")).toMatchObject({ state: "delivered", earlier: true, pr_url: linkOf("web") });
    expect(automaticDeliveryOf(run(h, id), "api")).toMatchObject({ state: "delivered", pr_url: linkOf("api") });
    expect(automaticDeliveryOf(run(h, id), "api")).not.toHaveProperty("earlier");
    expect(commentCommand({ ...run(h, id), ticket: { ...run(h, id).ticket, key: "SHOP-1" } } as Run)?.command.repos).toEqual([{ repo: "api", merge: "auto" }, { repo: "web", merge: "unknown" }]);
    ask(h, id, "web");
    expect(revertsEarlier(run(h, id), "web")).toBe(true);
    const { body } = made(h, id);
    expect(body).toContain(`${linkOf("web")}\n`);
    expect(body).not.toContain(next);
    ask(h, id, "api");
    expect(revertsEarlier(run(h, id), "api")).toBe(false);
  });

  it("the end of a run names each earlier merge step with its own change request", () => {
    const { h, id } = half();
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    wsNextRound(h, id, 2);
    h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: SHOP.map((repo) => ({ repo, tree: treeOf(repo, 2) })) });
    h.take("workspace.deliver");
    wsDelivered(h, id, SHOP, { docs: { commit_sha: "9".repeat(40), pr_url: "https://github.com/acme/docs/pull/8" }, web: { ok: false, failed_step: "push", error: "rejected" } });
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it again." });
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.orchestrator.stop(id);
    const reason = h.events(id).flatMap((e) => (e.type === "run.state_changed" ? [e.reason] : [])).at(-1);
    expect(reason?.split(". Check")[0]).toContain(linkOf("docs"));
  });

  it("is refused for a repo brt did not merge, without a repo, and for a repo the run does not have", () => {
    const { h, id } = half();
    for (const [repo, words] of [["docs", "did not merge a change of the repo docs"], [undefined, "name the repo"], ["other", "did not merge"]] as const) {
      expect(h.orchestrator.revertPreview(id, repo)).toMatchObject({ allowed: false, reason: expect.stringContaining(words) });
      expect(() => ask(h, id, repo)).toThrow(words);
    }
    expect(count(h, "change_request.revert")).toBe(0);
  });

  it("is refused while a session works on the run", () => {
    const { h, id } = half();
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    expect(h.orchestrator.revertPreview(id, "api")).toMatchObject({ allowed: false, reason: expect.stringContaining("wait until it ends") });
    expect(() => ask(h, id, "api")).toThrow("wait until it ends");
  });

  it("a merge into another branch: the list and the comment say so, and no later delivery is automatic", () => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), ["merged", INTO_NEXT, NOT_TRIED], { state: "refused" });
    expect(crOf(h, id, "web")?.merge).toMatchObject({ state: "merged", code: "merged_other_base", other_base: "next" });
    expect(() => ask(h, id, "web")).toThrow("not known");
    expect(commentCommand({ ...run(h, id), state: "delivered", ticket: { ...run(h, id).ticket, key: "SHOP-1" } } as Run)?.command.repos).toEqual([{ repo: "api", merge: "auto" }, { repo: "web", merge: "unknown" }, { repo: "docs", merge: "none" }]);
  });

  it("new work after a merge into another branch waits for a person", () => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), [INTO_NEXT, NOT_TRIED, NOT_TRIED], { state: "refused" });
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    wsNextRound(h, id, 2);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(crOf(h, id, "api")?.merge).toMatchObject({ state: "merged", other_base: "next" });
  });

  it("is refused for a merge that was not as expected, and by a runner that lost the capability", () => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), [{ state: "merged", method: "merge", merge_commit_sha: "f".repeat(40), code: "merged_other_base" }, "merged", "merged"]);
    expect(() => ask(h, id, "api")).toThrow("not known");
    h.connect(CAPABLE.filter((c) => c !== "workspace_merge"));
    expect(() => ask(h, id, "web")).toThrow("too old");
  });

  it.each<[string, (h: Harness) => void, boolean]>([
    ["its own repo off", (h) => setLevel(h, "repo", "web", false), true],
    ["the workspace off", (h) => setLevel(h, "workspace", "shop", false), true],
    ["Stop all", (h) => void (h.store.stopAutoDelivery(who(h).person, who(h).actor), h.orchestrator.reloadSettings()), true],
    ["another repo off", (h) => setLevel(h, "repo", "docs", false), false],
  ])("%s while the revert waits: a person merges it = %#", (_name, act, held) => {
    const { h, id } = half();
    ask(h, id, "web");
    made(h, id);
    act(h);
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(held ? 1 : 2);
    expect(crOf(h, id, "web")?.revert).toMatchObject(held ? { state: "open", held: true } : { state: "waiting" });
  });

  it("goes on after a restart with the same command id, for each repo", DISK, () => {
    const h = onDisk();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), ["merged", "merged", { code: "conflict" }]);
    ask(h, id, "api");
    ask(h, id, "web");
    h.restart();
    h.connect(CAPABLE);
    expect([h.take("change_request.revert").command_id, h.take("change_request.revert").command_id].sort()).toEqual([`${id}:revert:api:1`, `${id}:revert:web:1`]);
  });

  it("stays on the run when the run goes on with another delivery, and the word of the forge reaches only its repo", () => {
    const { h, id } = half();
    ask(h, id, "web");
    const { branch } = made(h, id);
    answered(h, id, "conflict");
    expect(crOf(h, id, "web")?.revert).toMatchObject({ state: "open", code: "conflict" });
    h.orchestrator.runnerPrStatus("m1", RunnerFrame.parse({ type: "pr.status", run_id: id, repo: "acme/web", branch, state: "merged", url: "https://github.com/acme/web/pull/9" }) as Extract<RunnerFrame, { type: "pr.status" }>);
    expect(crOf(h, id, "web")?.revert).toMatchObject({ state: "merged", merged_by: "forge" });
    expect(crOf(h, id, "api")?.revert).toBeUndefined();
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    wsNextRound(h, id, 2);
    expect(crOf(h, id, "web")?.revert?.state).toBe("merged");
  });

  it("the routes take the repo, and the list says of the run what is live in each repo", async () => {
    const { h, id } = half();
    const server = await createServer({ auth: { mode: "on", uiToken: "ui-token-for-workspace-tests" }, runnerToken: "runner-token-for-workspace-tests", dbPath: ":memory:" });
    try {
      const { store } = server.orchestrator;
      store.insertRun(run(h, id));
      for (const { envelope } of h.store.eventsAfter(id, 0)) store.appendEvent(envelope);
      const cookie = await login(server.url, "ui-token-for-workspace-tests");
      const get = async (path: string) => (await api<Record<string, unknown>>(server.url, "GET", path, undefined, cookie)).body;
      expect(await get(`/api/runs/${id}/revert?repo=web`)).toMatchObject({ merge_commit: mergedOf("web") });
      expect(await get(`/api/runs/${id}/revert?repo=docs`)).toMatchObject({ allowed: false, reason: expect.stringContaining("docs") });
      expect(await get(`/api/runs/${id}/revert`)).toMatchObject({ allowed: false, reason: expect.stringContaining("name the repo") });
      const refused = await api<{ error: string }>(server.url, "POST", `/api/runs/${id}/revert`, { repo: "docs" }, cookie);
      expect(refused).toMatchObject({ status: 409, body: { error: expect.stringContaining("docs") } });
      const list = AutomaticDeliveries.parse(await get("/api/auto-delivery/repos/web/deliveries"));
      expect(list).toMatchObject({
        not_looked_at: 1,
        deliveries: [{ run_id: id, workspace: "shop", pr_url: linkOf("web"), changed_lines: 15, files: 1, repos: [{ repo: "api", state: "merged", on_default: "yes" }, { repo: "web", state: "merged", on_default: "yes" }, { repo: "docs", state: "not_merged", on_default: "no" }] }],
      });
      expect(await get("/api/auto-delivery/repos/docs/deliveries")).toMatchObject({ not_looked_at: 0, deliveries: [] });
      expect((await api(server.url, "POST", `/api/runs/${id}/looked-at`, {}, cookie)).status).toBe(200);
      expect(await get("/api/auto-delivery/repos/web/deliveries")).toMatchObject({ not_looked_at: 0 });
    } finally {
      await server.close();
    }
  });

  it("the notice names the repo", async () => {
    const notes: RunNotification[] = [];
    const { h, id } = half({ ...ON, notify: (_url, note) => (notes.push(note), Promise.resolve()) });
    h.orchestrator.putSettings({ ...h.orchestrator.settings, webhook_url: "https://hooks.example/x" });
    ask(h, id, "web");
    made(h, id);
    answered(h, id, "conflict");
    await new Promise((resolve) => setImmediate(resolve));
    expect(notes.at(-1)).toMatchObject({ type: "run.revert", reason: expect.stringMatching(/^Repo web: /), run: { change_requests: [{ repo: "api" }, { repo: "web", revert: { state: "open" } }, { repo: "docs" }] } });
    expect(NotifiedRun.safeParse(notes.at(-1)?.run).success).toBe(true);
  });
});

describe("the limits of the merge command", () => {
  it("are per repo the stricter of the decision and the settings of now, and a looser setting widens nothing", () => {
    const h = shop();
    allOn(h);
    changeRepo(h, "web", { max_changed_lines: 50, max_files: 5, protected_paths: ["infra/**"] });
    const id = wsMerging(h, {}, false);
    changeRepo(h, "web", { max_changed_lines: 900, max_files: 90, protected_paths: [] });
    changeRepo(h, "docs", { max_changed_lines: 30, max_files: 3, protected_paths: ["legal/**"] });
    expect(run(h, id).state).toBe("merging");
    expect(wsMergeCommand(h).repos.map((r) => r.limits)).toEqual([
      { max_changed_lines: 400, max_files: 15, protected_paths: [] },
      { max_changed_lines: 50, max_files: 5, protected_paths: ["infra/**"] },
      { max_changed_lines: 30, max_files: 3, protected_paths: ["legal/**"] },
    ]);
  });

  // The decision and the binding refuse these before; here the last step alone does.
  it("are made for no repo when one is not bound, is on another forge, has another change or shares its project", () => {
    const h = shop();
    const id = wsMerging(h);
    const facts = deriveFacts(h.store.eventsAfter(id, 0).map((e) => e.envelope));
    const settings = h.orchestrator.settings.auto_delivery as NonNullable<typeof h.orchestrator.settings.auto_delivery>;
    const web = settings.repos.web as NonNullable<(typeof settings.repos)[string]>;
    const made = (over: object, from = facts) => workspaceTargets(from, { policy: { settings: { ...settings, repos: { ...settings.repos, web: { ...web, ...over } } } } } as never);
    const bound = (project: object) => ({ binding: { ...web.binding, project } });
    expect(made({})).toMatchObject({ targets: SHOP.map((repo) => ({ commit_sha: commitOf(repo) })) });
    expect(made({ binding: undefined })).toEqual({ problem: "the repo web is not bound to a forge project" });
    expect(made(bound({ forge: "gitlab", host: "gitlab.example", path: "acme/web" }))).toEqual({ problem: "the runner cannot merge on the forge of the repo web" });
    expect(made(bound({ forge: "github", host: "github.com", path: "Acme/API" }))).toEqual({ problem: "two repos of the delivery have the same forge project" });
    expect(made({}, { ...facts, repo_delivered_trees: new Map([...facts.repo_delivered_trees, ["web", treeOf("web", 2)]]) })).toEqual({ problem: "the delivered change of the repo web is not the decided one" });
  });

  it("require protection only for the repo whose claim says that it is protected", () => {
    const h = shop();
    allOn(h);
    const claim = (repo: string, state: string) => ({ machine_id: "m1", enrolled_at: h.orchestrator.settings.auto_delivery?.repos[repo]?.binding?.machines[0]?.enrolled_at ?? "", project: { forge: "github", host: "github.com", path: `acme/${repo}` }, state, branch: "main", required_checks: state === "protected" ? ["ci"] : [], read_at: new Date().toISOString() });
    changeRepo(h, "web", { protection: [claim("web", "protected")] });
    changeRepo(h, "docs", { protection: [claim("docs", "unprotected")] });
    wsMerging(h, {}, false);
    expect(wsMergeCommand(h).repos.map((r) => r.require_protection)).toEqual([false, true, false]);
  });

  it("name no repo whose change was captured on another base commit than the clone", () => {
    const h = shop();
    allOn(h);
    const id = wsDecision(h, { prepared: { web: { base_sha: "9".repeat(40) } } });
    if (run(h, id).state === "delivering") wsDelivered(h, id);
    h.orchestrator.checkMerges(later());
    expect(run(h, id).state).toBe("needs_attention");
    expect(count(h, "change_request.merge")).toBe(0);
  });
});

describe("limits made stricter while the run waits", () => {
  it.each<[string, object, string]>([
    ["fewer lines in one repo", { max_changed_lines: 5 }, "more lines than the limit"],
    ["a path protected now in one repo", { protected_paths: ["src/**"] }, "protected now"],
    ["another merge method in one repo", { merge_method: "squash" }, "the merge method of a repo of the run changed"],
  ])("%s stops the merge of all", (_name, over, words) => {
    const h = shop();
    const id = wsMerging(h, { files: { api: FILES } });
    changeRepo(h, "web", over);
    expect(run(h, id).state).toBe("needs_attention");
    expect(attention(h, id)).toContain(words);
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(0);
    expect(linkOf("api")).toBe(crOf(h, id, "api")?.url);
  });
});
