import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MergeTarget, type MergeRepoResult } from "@brt/protocol";
import { githubForge, type Forge, type ForgeChecks } from "../forge/adapters.ts";
import { githubMerge, githubMergeState } from "../forge/github-merge.ts";
import { mergeRun, type MergeProgress, type MergeRepoInput } from "./merge.ts";
import { MERGE_SHAS, MergeForgeStub, githubMergeAnswers, mergeFixture } from "../testing/test-support.ts";

const PROJECT = "acmeco/solar";
const { base: BASE, commit: COMMIT, merge: MERGE, tree: TREE } = MERGE_SHAS;
const REPOS = `repos/${PROJECT}`;
const URL = `https://github.com/${PROJECT}/pull/7`;

// Merged at the delivered commit, by a merge call of brt or by a person.
const NOT_KNOWN = { state: "refused", code: "not_open", change_request: "merged", head_sha_now: COMMIT, earlier_call: true };

describe("the merge step on GitHub (fake gh)", () => {
  let root: string;
  let gh: MergeForgeStub;
  let saved: number;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-merge-")));
    gh = new MergeForgeStub(join(root, "bin"), "gh");
    githubMergeAnswers(gh, PROJECT);
    saved = 0;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const input = (over: Partial<MergeTarget> = {}, extra: Partial<MergeRepoInput> = {}, project = PROJECT): MergeRepoInput => {
    const target = MergeTarget.parse({
      repo: project,
      branch: "feat/GH-12",
      commit_sha: COMMIT,
      base_sha: BASE,
      require_protection: false,
      limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] },
      ...over,
    });
    const progress: MergeProgress = { kind: "delivery", project, commit_sha: target.commit_sha };
    return { target, base_branch: "main", tree: TREE, forge: githubForge(gh.bin), progress, ...extra };
  };
  const run = (inputs: MergeRepoInput[], options: { signal?: AbortSignal; untrusted?: () => string | null } = {}) => mergeRun("delivery", inputs, { save: () => (saved += 1) > 0, ...options });
  const one = async (over: Partial<MergeTarget> = {}): Promise<MergeRepoResult> => {
    const event = await run([input(over)]);
    return event.repos[0] as MergeRepoResult;
  };
  const prList = (change: Record<string, unknown>): void => {
    const [item] = JSON.parse(mergeFixture("github-pr-list.handmade.json", PROJECT)) as Record<string, unknown>[];
    gh.list(JSON.stringify([{ ...item, ...change }]), false, PROJECT);
  };

  it("merges with a merge commit by default, bound to the delivered commit, and reports the merge commit", async () => {
    const event = await run([input()]);
    expect(event).toEqual({
      type: "merge.finished",
      kind: "delivery",
      state: "merged",
      repos: [
        {
          repo: PROJECT,
          commit_sha: COMMIT,
          state: "merged",
          method: "merge",
          merge_commit_sha: MERGE,
          parents: [BASE, COMMIT],
          tree: TREE,
          protection: { state: "protected", required_checks: ["check"], branch: "main" },
          checks: { total: 1, passed: 1, pending: 0, failed: 0, suites_pending: 0, suites_failed: 0 },
          changes: { files: 2, changed_lines: 15 },
        },
      ],
    });
    expect(gh.merges()).toEqual([["pr", "merge", "--merge", `--match-head-commit=${COMMIT}`, "--", URL]]);
    // Every read is a GET or a list; the merge call runs in an empty folder of its own, removed after.
    for (const call of gh.calls()) expect(call[0] === "api" ? call.slice(1, 3) : call.slice(0, 2)).toEqual(call[0] === "api" ? ["--method", "GET"] : expect.arrayContaining(["pr"]));
    const cwd = gh.cwds()[gh.calls().findIndex((call) => call[1] === "merge")] as string;
    expect(cwd.startsWith(join(realpathSync(tmpdir()), "brt-merge-"))).toBe(true);
    expect(existsSync(cwd)).toBe(false);
  });

  it("squashes when the command says so, and then expects the base as the only parent", async () => {
    gh.api(`${REPOS}/commits/${MERGE}`, JSON.stringify({ sha: MERGE, commit: { tree: { sha: TREE } }, parents: [{ sha: BASE }] }));
    expect(await one({ method: "squash" })).toMatchObject({ state: "merged", method: "squash", parents: [BASE] });
    expect(gh.merges()[0]?.slice(2, 3)).toEqual(["--squash"]);
  });

  it.each([
    ["no pull request of the branch", () => gh.list("[]", false, PROJECT), "not_open"],
    ["a closed pull request", () => prList({ state: "CLOSED" }), "not_open"],
    ["a pull request merged by someone else", () => prList({ state: "MERGED" }), "not_open"],
    ["a pull request from a fork", () => prList({ isCrossRepository: true }), "not_open"],
    ["a head that moved", () => prList({ headRefOid: "9".repeat(40) }), "head_moved"],
    ["a draft", () => prList({ isDraft: true }), "draft"],
    ["another base branch", () => prList({ baseRefName: "release" }), "base_branch_differs"],
    ["the forge's automatic merge set", () => prList({ autoMergeRequest: { enabledAt: "2026-12-21T10:00:00Z" } }), "auto_merge_on"],
    ["a merge queue on the base branch", () => gh.api(`${REPOS}/rules/branches/main?per_page=100`, JSON.stringify([{ type: "merge_queue", ruleset_id: 1 }])), "merge_queue"],
    ["a conflict", () => prList({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }), "conflict"],
    ["a dirty merge state", () => prList({ mergeStateStatus: "DIRTY" }), "conflict"],
    ["a review that is required", () => prList({ reviewDecision: "REVIEW_REQUIRED" }), "review_required"],
    ["changes requested", () => prList({ reviewDecision: "CHANGES_REQUESTED" }), "review_required"],
  ])("refuses %s, with no merge call", async (_name, arrange, code) => {
    arrange();
    expect(await one()).toMatchObject({ state: "refused", code });
    expect(gh.merges()).toEqual([]);
  });

  it("says of a merged pull request at which commit, and into which branch when that is not the base of the run", async () => {
    const at = { state: "refused", code: "not_open", change_request: "merged", head_sha_now: COMMIT };
    prList({ state: "MERGED" });
    const plain = await one();
    expect(plain).toMatchObject(at);
    for (const field of ["other_base", "earlier_call"]) expect(plain).not.toHaveProperty(field);
    prList({ state: "MERGED", headRefOid: "9".repeat(40), baseRefName: "release" });
    expect(await one()).toMatchObject({ ...at, head_sha_now: "9".repeat(40), other_base: "release" });
    prList({ state: "CLOSED" });
    expect(await one()).not.toHaveProperty("head_sha_now");
  });

  it("answers base_moved with the base's commit now, and makes no merge call", async () => {
    const moved = "8".repeat(40);
    const branch = JSON.parse(mergeFixture("github-branch-main.handmade.json", PROJECT)) as { commit: { sha: string } };
    branch.commit.sha = moved;
    gh.api(`${REPOS}/branches/main`, JSON.stringify(branch));
    const event = await run([input()]);
    expect(event).toMatchObject({ state: "refused", repos: [{ state: "refused", code: "base_moved", base_sha_now: moved }] });
    expect(gh.merges()).toEqual([]);
  });

  it("reads the protection again before the merge and refuses no_protection only when the command requires it", async () => {
    gh.api(`${REPOS}/branches/main`, JSON.stringify({ name: "main", commit: { sha: BASE }, protected: false }));
    expect(await one({ require_protection: true })).toMatchObject({ state: "refused", code: "no_protection", protection: { state: "unprotected", reason: "no_required_check" } });
    expect(gh.merges()).toEqual([]);
    expect(await one({ require_protection: false })).toMatchObject({ state: "merged", protection: { state: "unprotected" } });
  });

  describe("branch rules the runner's login cannot read", () => {
    const rules = `${REPOS}/rules/branches/main?per_page=100`;
    // As on a private repo of a free plan: no classic protection either.
    beforeEach(() => gh.api(`${REPOS}/branches/main`, JSON.stringify({ name: "main", commit: { sha: BASE }, protected: false })));

    it.each([
      ["403", '{"message":"Upgrade to GitHub Pro or make this repository public to enable this feature."}', 403],
      ["403 with another text", '{"message":"Resource not accessible by integration"}', 403],
      ["404 that names the plan", '{"message":"Upgrade to GitHub Pro or make this repository public to enable this feature."}', 404],
    ])("goes on as for an unprotected repo on a %s, and says so", async (_name, body, status) => {
      gh.api(rules, body, status);
      expect(await one()).toMatchObject({ state: "merged", rules_unreadable: true, protection: { state: "unknown", reason: "rules_unreadable" } });
      expect(gh.merges()).toHaveLength(1);
    });

    it("still refuses no_protection when the command requires protection", async () => {
      gh.api(rules, '{"message":"Upgrade to GitHub Pro"}', 403);
      expect(await one({ require_protection: true })).toMatchObject({ state: "refused", code: "no_protection", rules_unreadable: true });
      expect(gh.merges()).toEqual([]);
    });

    it.each([
      ["a 404 without the plan", '{"message":"Not Found"}', 404],
      ["a server error", '{"message":"Server Error"}', 500],
      ["a 401", '{"message":"Bad credentials"}', 401],
    ])("refuses unreadable on %s", async (_name, body, status) => {
      gh.api(rules, body, status);
      expect(await one()).toMatchObject({ state: "refused", code: "unreadable" });
      expect(gh.merges()).toEqual([]);
    });
  });

  it.each([
    ["no check at all", { total_count: 0, check_runs: [] }, "no_checks"],
    ["a check that runs", { total_count: 1, check_runs: [{ status: "in_progress", conclusion: null }] }, "checks_pending"],
    ["a failed check", { total_count: 2, check_runs: [{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "failure" }] }, "checks_failed"],
    ["a skipped check", { total_count: 2, check_runs: [{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "skipped" }] }, "checks_failed"],
  ])("waits on %s and makes no merge call", async (_name, runs, code) => {
    gh.api(`${REPOS}/commits/${COMMIT}/check-runs?filter=latest&per_page=100`, JSON.stringify(runs));
    const event = await run([input()]);
    expect(event).toMatchObject({ state: "waiting", repos: [{ state: "waiting", code }] });
    expect(gh.merges()).toEqual([]);
  });

  it("counts commit statuses as checks of the forge", async () => {
    gh.api(`${REPOS}/commits/${COMMIT}/check-runs?filter=latest&per_page=100`, JSON.stringify({ total_count: 0, check_runs: [] }));
    gh.api(`${REPOS}/commits/${COMMIT}/status?per_page=100`, JSON.stringify({ state: "pending", total_count: 1, statuses: [{ context: "ci/x", state: "pending" }] }));
    expect(await one()).toMatchObject({ state: "waiting", code: "checks_pending", checks: { total: 1, pending: 1 } });
    gh.api(`${REPOS}/commits/${COMMIT}/status?per_page=100`, JSON.stringify({ state: "success", total_count: 1, statuses: [{ context: "ci/x", state: "success" }] }));
    expect(await one()).toMatchObject({ state: "merged", checks: { total: 1, passed: 1 } });
  });

  it("waits while the forge has not computed whether it can be merged", async () => {
    prList({ mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" });
    expect(await one()).toMatchObject({ state: "waiting", code: "mergeable_unknown" });
    expect(gh.merges()).toEqual([]);
  });

  it("a refusal wins over a wait: a conflict while the checks still run is refused at once", async () => {
    prList({ mergeable: "CONFLICTING" });
    gh.api(`${REPOS}/commits/${COMMIT}/check-runs?filter=latest&per_page=100`, JSON.stringify({ total_count: 1, check_runs: [{ status: "queued", conclusion: null }] }));
    expect(await one()).toMatchObject({ state: "refused", code: "conflict" });
  });

  describe("the changed files on the forge", () => {
    const compare = (files: unknown[], extra: object = {}): void =>
      gh.api(`${REPOS}/compare/${BASE}...${COMMIT}`, JSON.stringify({ status: "ahead", behind_by: 0, merge_base_commit: { sha: BASE }, files, ...extra }));
    const file = (filename: string, more: object = {}) => ({ filename, status: "modified", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+x", ...more });

    it("refuses a change larger than the limit, by lines or by files", async () => {
      compare([file("a.ts", { additions: 300, deletions: 101 })]);
      expect(await one()).toMatchObject({ state: "refused", code: "too_large", changes: { files: 1, changed_lines: 401 } });
      compare(Array.from({ length: 3 }, (_, i) => file(`f${i}.ts`)));
      expect(await one({ limits: { max_changed_lines: 400, max_files: 2, protected_paths: [] } })).toMatchObject({ code: "too_large", changes: { files: 3 } });
      expect(gh.merges()).toEqual([]);
    });

    it.each([
      ["a built-in protected path", [file(".github/workflows/ci.yml")], [], [".github/workflows/ci.yml"]],
      ["a file renamed out of a protected folder", [file("src/x.sh", { status: "renamed", previous_filename: "agent-docs/x.sh" })], [], ["src/x.sh", "agent-docs/x.sh"]],
      ["a rename without its old path", [file("src/y.ts", { status: "renamed" })], [], ["src/y.ts"]],
      ["a path of the repo's own list", [file("package.json")], ["package.json"], ["package.json"]],
      ["a path the matcher cannot judge", [file("AGENTS.md.")], [], ["AGENTS.md."]],
    ])("refuses %s", async (_name, files, own, paths) => {
      compare(files);
      expect(await one({ limits: { max_changed_lines: 400, max_files: 15, protected_paths: own } })).toMatchObject({ state: "refused", code: "protected_path", paths });
      expect(gh.merges()).toEqual([]);
    });

    it.each([
      ["a file with no patch (binary)", [file("logo.png", { patch: undefined, additions: 0, deletions: 0 })]],
      ["a large binary next to a text file", [file("a.ts"), file("data.bin", { status: "added", patch: undefined, additions: 0, deletions: 0 })]],
      ["a removed binary", [file("old.bin", { status: "removed", patch: undefined, additions: 0, deletions: 0 })]],
      ["a renamed file with changes and no patch", [file("b.bin", { status: "renamed", previous_filename: "a.bin", patch: undefined, additions: 0, deletions: 0, changes: 3 }), file("c.bin", { status: "renamed", previous_filename: "x.bin", patch: undefined, additions: 2 })]],
    ])("refuses binary_file for %s, so a person approves it", async (_name, files) => {
      compare(files);
      const result = await one();
      expect(result).toMatchObject({ state: "refused", code: "binary_file" });
      expect(result.paths?.length).toBeGreaterThan(0);
      expect(gh.merges()).toEqual([]);
    });

    it("does not count an added file with no content as binary, and still counts one with another blob id", async () => {
      const added = (sha: string, status = "added") => file("empty.txt", { sha, status, patch: undefined, additions: 0, deletions: 0 });
      compare([file("a.ts"), added("6".repeat(40))]);
      expect(await one()).toMatchObject({ state: "refused", code: "binary_file", paths: ["empty.txt"] });
      compare([file("a.ts"), added("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391", "modified")]);
      expect(await one()).toMatchObject({ state: "refused", code: "binary_file" });
      compare([file("a.ts"), added("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391")]);
      expect(await one()).toMatchObject({ state: "merged" });
    });

    it("does not count a rename with no change in content as binary", async () => {
      compare([file("a.ts"), file("docs/new.md", { status: "renamed", previous_filename: "docs/old.md", patch: undefined, additions: 0, deletions: 0 })]);
      expect(await one()).toMatchObject({ state: "merged" });
    });

    it("refuses when the forge does not list every file or compares from another base", async () => {
      compare(Array.from({ length: 300 }, (_, i) => file(`f${i}.ts`)));
      expect(await one({ limits: { max_changed_lines: 5000, max_files: 1000, protected_paths: [] } })).toMatchObject({ state: "refused", code: "unreadable" });
      compare([file("a.ts")], { merge_base_commit: { sha: "7".repeat(40) } });
      expect(await one()).toMatchObject({ state: "refused", code: "unreadable" });
      expect(gh.merges()).toEqual([]);
    });
  });

  it.each([
    ["a pull request state it does not know", () => prList({ state: "QUEUED" })],
    ["a review decision it does not know", () => prList({ reviewDecision: "MAYBE" })],
    ["a merge state it does not know", () => prList({ mergeStateStatus: "SPARKLY" })],
    ["a head that is not a commit id", () => prList({ headRefOid: "main" })],
    ["a URL outside the project", () => prList({ url: "https://github.com/evil/solar/pull/7" })],
    ["more check runs than it reads", () => gh.api(`${REPOS}/commits/${COMMIT}/check-runs?filter=latest&per_page=100`, JSON.stringify({ total_count: 101, check_runs: [] }))],
    ["a check run status it does not know", () => gh.api(`${REPOS}/commits/${COMMIT}/check-runs?filter=latest&per_page=100`, JSON.stringify({ total_count: 1, check_runs: [{ status: "sleeping" }] }))],
    ["a base branch answer of another form", () => gh.api(`${REPOS}/branches/main`, JSON.stringify({ name: "main" }))],
    ["an HTML page", () => gh.api(`${REPOS}/compare/${BASE}...${COMMIT}`, "<html>")],
    ["a refused read", () => gh.api(`${REPOS}/branches/main`, '{"message":"Bad credentials"}', 401)],
  ])("refuses unreadable on %s", async (_name, arrange) => {
    arrange();
    expect(await one()).toMatchObject({ state: "refused", code: "unreadable" });
    expect(gh.merges()).toEqual([]);
  });

  it("refuses a rebase before it reads anything", async () => {
    expect(await one({ method: "rebase" })).toMatchObject({ state: "refused", code: "method_unsupported" });
    expect(gh.calls()).toEqual([]);
  });

  it("reports the forge's refusal of the merge call, cut and on one line", async () => {
    gh.failMerge(`GraphQL: Head branch was modified. Review and try the merge again.\n\u001b[31m${"x".repeat(900)}`);
    const result = await one();
    expect(result).toMatchObject({ state: "refused", code: "forge_refused" });
    expect(result.error).toMatch(/Head branch was modified/);
    expect(result.error?.length).toBeLessThanOrEqual(500);
    expect([...(result.error ?? "")].some((ch) => (ch.codePointAt(0) ?? 0) < 0x20)).toBe(false);
  });

  it("answers unknown (merge_unconfirmed) when the call succeeds and the pull request is not merged, and reads the forge first next time", async () => {
    gh.list(mergeFixture("github-pr-list.handmade.json", PROJECT), true, PROJECT);
    const first = input();
    expect(await run([first])).toMatchObject({ state: "unknown", repos: [{ state: "unknown", code: "merge_unconfirmed" }] });
    expect(first.progress.started).toBe(true);
    // The forge merged it later (a queue): the next command answers merged and makes no second call.
    gh.list(mergeFixture("github-pr-list-merged.handmade.json", PROJECT), false, PROJECT);
    expect(await run([{ ...input(), progress: first.progress }])).toMatchObject({ state: "merged", repos: [{ state: "merged", merge_commit_sha: MERGE }] });
    expect(gh.merges()).toHaveLength(1);
  });

  describe("a merge call that fails", () => {
    it("reads the forge again: merged at the delivered commit, not known by whom, and is not merged twice", async () => {
      gh.failMerge("gh pr merge: context deadline exceeded", PROJECT, true);
      const first = input();
      for (const one of [first, { ...input(), progress: first.progress }]) expect(await run([one])).toMatchObject({ state: "refused", repos: [NOT_KNOWN] });
      expect(gh.merges()).toHaveLength(1);
    });

    it("answers unknown (merge_unconfirmed), never refused, when the forge cannot be read after it", async () => {
      gh.failMerge("gh pr merge: connection reset", PROJECT, true);
      gh.list("not json", true, PROJECT);
      const result = await one();
      expect(result).toMatchObject({ state: "unknown", code: "merge_unconfirmed" });
      expect(result.error).toMatch(/connection reset/);
    });

    it("answers refused only for a refusal GitHub stated itself, and keeps started so the next command reads the forge first", async () => {
      gh.failMerge("GraphQL: Base branch was modified", PROJECT);
      const first = input();
      expect(await run([first])).toMatchObject({ state: "refused", repos: [{ state: "refused", code: "forge_refused", error: "gh pr merge failed: GraphQL: Base branch was modified" }] });
      expect(first.progress).toMatchObject({ started: true, forge_refused: true });
      // The forge shows it merged after all: not by that call, as far as anybody knows, and no second call.
      gh.list(mergeFixture("github-pr-list-merged.handmade.json", PROJECT), false, PROJECT);
      const merged = { state: "refused", repos: [{ state: "refused", code: "not_open", change_request: "merged", head_sha_now: COMMIT, earlier_call: true }] };
      expect(await run([{ ...input(), progress: first.progress }])).toMatchObject(merged);
      expect(await run([{ ...input(), progress: first.progress }])).toMatchObject(merged);
      expect(gh.merges()).toHaveLength(1);
    });

    it("does not call a merge its own when the forge refused the call and shows the pull request merged right after", async () => {
      gh.failMerge("GraphQL: Pull request is already merged", PROJECT, true);
      const first = input();
      expect(await run([first])).toMatchObject({ state: "refused", repos: [{ code: "not_open", change_request: "merged", head_sha_now: COMMIT, earlier_call: true }] });
      expect(first.progress.result).toBeUndefined();
    });

    it("reads and merges only the pull request it delivered to, whatever else the branch has", async () => {
      const [item] = JSON.parse(mergeFixture("github-pr-list.handmade.json", PROJECT)) as Record<string, unknown>[];
      const other = { ...item, number: 8, url: `https://github.com/${PROJECT}/pull/8` };
      gh.list(JSON.stringify([other, { ...item, state: "CLOSED" }]), false, PROJECT);
      expect(await run([{ ...input(), number: 7 }])).toMatchObject({ repos: [{ code: "not_open", change_request: "closed" }] });
      gh.list(JSON.stringify([other]), false, PROJECT);
      expect(await run([{ ...input(), number: 7 }])).toMatchObject({ repos: [{ code: "not_open" }] });
      expect(gh.merges()).toEqual([]);
      gh.list(JSON.stringify([other, item]), false, PROJECT);
      await run([{ ...input(), number: 7 }]);
      expect(gh.merges()).toEqual([expect.arrayContaining([`https://github.com/${PROJECT}/pull/7`])]);
    });

    it("may call a second time only after a refusal GitHub stated, while the pull request is open at the delivered commit", async () => {
      gh.failMerge("GraphQL: Base branch was modified", PROJECT);
      const first = input();
      await run([first]);
      rmSync(join(gh.dir, "answers", `merge-fails.${PROJECT.replace("/", "_")}`));
      expect(await run([{ ...input(), progress: first.progress }])).toMatchObject({ state: "merged", repos: [{ state: "merged", merge_commit_sha: MERGE }] });
      expect(gh.merges()).toHaveLength(2);
    });

    it("answers unknown and keeps started for a timeout while the forge still shows the pull request open, and not known by whom once it shows merged (probe P4)", async () => {
      gh.failMerge("gh pr merge timed out after 60000 ms");
      const first = input();
      expect(await run([first])).toMatchObject({ state: "unknown", repos: [{ state: "unknown", code: "merge_unconfirmed" }] });
      expect(first.progress.started).toBe(true);
      expect(first.progress.forge_refused).toBeUndefined();
      // Still open on the next read: unknown again, and no second call.
      expect(await run([{ ...input(), progress: first.progress }])).toMatchObject({ state: "unknown", repos: [{ code: "merge_unconfirmed" }] });
      gh.list(mergeFixture("github-pr-list-merged.handmade.json", PROJECT), false, PROJECT);
      expect(await run([{ ...input(), progress: first.progress }])).toMatchObject({ state: "refused", repos: [NOT_KNOWN] });
      expect(gh.merges()).toHaveLength(1);
    });

    it("knows gh's own refusal before it sends the merge (text recorded with gh 2.107.0)", async () => {
      gh.failMerge(
        `X Pull request ${PROJECT}#7 is not mergeable: the base branch policy prohibits the merge.\nTo have the pull request merged after all the requirements have been met, add the \`--auto\` flag.\nTo use administrator privileges to immediately merge the pull request, add the \`--admin\` flag.`,
      );
      const first = input();
      expect(await run([first])).toMatchObject({ state: "refused", repos: [{ code: "forge_refused", error: expect.stringContaining("the base branch policy prohibits the merge") }] });
      expect(first.progress).toMatchObject({ started: true, forge_refused: true });
      rmSync(join(gh.dir, "answers", "merge-fails"));
      expect(await run([{ ...input(), progress: first.progress }])).toMatchObject({ state: "merged" });
      expect(gh.merges()).toHaveLength(2);
    });

    it.each([
      ["a signal or an unknown text", "something went wrong\nsignal: killed"],
      ["a GraphQL word without a message", "GraphQL:"],
    ])("answers unknown for %s", async (_name, stderr) => {
      gh.failMerge(stderr);
      expect(await one()).toMatchObject({ state: "unknown", code: "merge_unconfirmed" });
    });
  });

  describe("a person merges between the last read and the call of brt", () => {
    const person = (mergedBy: unknown, user: unknown = { login: "brt-runner" }): void => {
      const [item] = JSON.parse(mergeFixture("github-pr-list-merged.handmade.json", PROJECT)) as Record<string, unknown>[];
      gh.list(JSON.stringify([{ ...item, mergedBy }]), true, PROJECT);
      if (user !== undefined) gh.api("user", typeof user === "string" ? user : JSON.stringify(user));
      gh.failMerge("gh pr merge: HTTP 502", PROJECT, true);
    };

    it("another login than the runner's own: on the forge, not by brt, on every later command too", async () => {
      person({ login: "some-person" });
      const first = input();
      for (const one of [first, { ...input(), progress: first.progress }]) {
        const event = await run([one]);
        expect(event).toMatchObject({ state: "refused", repos: [{ state: "refused", code: "not_open", change_request: "merged", head_sha_now: COMMIT }] });
        expect(event.repos[0]).not.toHaveProperty("earlier_call");
        expect(JSON.stringify(event)).not.toMatch(/some-person|brt-runner/);
      }
      expect(first.progress).toEqual({ kind: "delivery", project: PROJECT, commit_sha: COMMIT, base_branch: "main", tree: TREE });
      expect(gh.merges()).toHaveLength(1);
      // The login of the runner is read once, only for this case.
      expect(gh.calls().filter((call) => call.at(-1) === "user")).toHaveLength(1);
    });

    it.each<[string, unknown, unknown?]>([
      ["the runner's own login, in other letters", { login: "Brt-Runner" }],
      ["no login", null],
      ["a login of another form", { login: 7 }],
      ["the login of the runner cannot be read", { login: "some-person" }, "not json"],
      ["the runner has no login of its own", { login: "some-person" }, { message: "Resource not accessible by integration" }],
    ])("%s: not known by whom", async (_name, mergedBy, user) => {
      person(mergedBy, user);
      expect(await run([input()])).toMatchObject({ state: "refused", repos: [NOT_KNOWN] });
    });

    it.each([
      `Pull request ${PROJECT}#7 was already merged`,
      `Pull request ${PROJECT}#7 is already queued to merge`,
      "The merge strategy for main is set by the merge queue",
      "The merge strategy for release/1.x is set by the merge queue",
    ])("gh ends with success and says: %s: no merge of brt", async (words) => {
      person({ login: "some-person" });
      rmSync(join(gh.dir, "answers", `merge-fails.${PROJECT.replace("/", "_")}`));
      writeFileSync(gh.bin, readFileSync(gh.bin, "utf8").replace('echo "merged" ;;', `echo "! ${words}" >&2 ;;`));
      const first = input();
      const [result] = (await run([first])).repos;
      expect(result).toMatchObject({ state: "refused", code: "not_open", change_request: "merged" });
      expect(result).not.toHaveProperty("earlier_call");
    });

    it("a merge call that ended with success reads no login", async () => {
      expect(await run([input()])).toMatchObject({ state: "merged" });
      expect(gh.calls().filter((call) => call.at(-1) === "user")).toEqual([]);
    });
  });

  describe("after a restart during the merge call (started is saved)", () => {
    const crashed = (): MergeRepoInput => {
      const one = input();
      one.progress.started = true;
      return one;
    };
    // The call had ended with success, and the read after it was lost.
    const accepted = (): MergeRepoInput => {
      const one = crashed();
      one.progress.accepted = true;
      return one;
    };
    const mergedList = (change: Record<string, unknown>): void => {
      const [item] = JSON.parse(mergeFixture("github-pr-list-merged.handmade.json", PROJECT)) as Record<string, unknown>[];
      gh.list(JSON.stringify([{ ...item, ...change }]), false, PROJECT);
    };

    it("answers merged_unverified, not refused, when the forge shows it merged and names no merge commit", async () => {
      mergedList({ mergeCommit: null });
      const one = accepted();
      expect(await run([one])).toMatchObject({ state: "merged", repos: [{ state: "merged", code: "merged_unverified" }] });
      expect(one.progress.result).toBeUndefined();
      expect(gh.merges()).toEqual([]);
    });

    it("answers merged_unverified when the merge commit cannot be read", async () => {
      mergedList({});
      gh.api(`${REPOS}/commits/${MERGE}`, '{"message":"Server Error"}', 500);
      expect(await run([accepted()])).toMatchObject({ repos: [{ state: "merged", code: "merged_unverified" }] });
    });

    it("a call that ended with success merged it, whoever the forge names", async () => {
      mergedList({ mergedBy: { login: "some-person" } });
      gh.api("user", JSON.stringify({ login: "brt-runner" }));
      const one = accepted();
      expect(await run([one])).toMatchObject({ state: "merged", repos: [{ state: "merged", merge_commit_sha: MERGE, tree: TREE }] });
      expect(one.progress).toEqual({ kind: "delivery", project: PROJECT, commit_sha: COMMIT, result: expect.objectContaining({ state: "merged" }) });
    });

    it("answers unknown when the forge cannot be read, and makes no call", async () => {
      gh.list("not json", false, PROJECT);
      expect(await run([crashed()])).toMatchObject({ state: "unknown", repos: [{ state: "unknown", code: "merge_unconfirmed" }] });
      expect(gh.merges()).toEqual([]);
    });

    it("does not take a pull request merged at another head for its own merge, and does not call that refused", async () => {
      mergedList({ headRefOid: "9".repeat(40) });
      const one = crashed();
      expect(await run([one])).toMatchObject({ state: "unknown", repos: [{ state: "unknown", code: "merge_unconfirmed" }] });
      expect(one.progress.started).toBe(true);
    });

    it("makes no second call when the pull request is still open at the delivered commit (stale reads, probe P7)", async () => {
      const one = crashed();
      expect(await run([one])).toMatchObject({ state: "unknown", repos: [{ code: "merge_unconfirmed" }] });
      gh.failMerge("GraphQL: Pull request is already merged");
      expect(await run([{ ...input(), progress: one.progress }])).toMatchObject({ state: "unknown" });
      expect(gh.merges()).toEqual([]);
    });

    it("after a call the forge accepted, two stale open reads give unknown twice and never a second call or base_moved (probe P7)", async () => {
      rmSync(join(gh.dir, "answers", `list.merged.${PROJECT.replace("/", "_")}`));
      const first = input();
      expect(await run([first])).toMatchObject({ state: "unknown" });
      gh.api(`${REPOS}/branches/main`, mergeFixture("github-branch-main.handmade.json", PROJECT).replace(BASE, MERGE));
      expect(await run([{ ...input(), progress: first.progress }])).toMatchObject({ state: "unknown", repos: [{ state: "unknown", code: "merge_unconfirmed" }] });
      expect(gh.merges()).toHaveLength(1);
    });

    it("checks it as new when the forge shows it closed and not merged", async () => {
      mergedList({ state: "CLOSED", mergeCommit: null });
      const one = crashed();
      expect(await run([one])).toMatchObject({ state: "refused", repos: [{ state: "refused", code: "not_open" }] });
      expect(one.progress.started).toBeUndefined();
      // Merged after that: the earlier call of brt or a person, and the answer says so.
      mergedList({});
      expect((await run([{ ...input(), progress: one.progress }])).repos[0]).toMatchObject({ state: "refused", code: "not_open", change_request: "merged", head_sha_now: COMMIT, earlier_call: true });
      const refused = crashed();
      mergedList({ state: "CLOSED", mergeCommit: null });
      await run([Object.assign(refused, { progress: { ...refused.progress, forge_refused: true as const } })]);
      expect(refused.progress).not.toHaveProperty("unproven");
    });

    it("reads the forge before it answers a run that is not trusted now or a refused command, and calls nothing (probe P5)", async () => {
      mergedList({});
      expect(await run([crashed()], { untrusted: () => "tampered" })).toMatchObject({ state: "refused", repos: [NOT_KNOWN] });
      gh.list(mergeFixture("github-pr-list.handmade.json", PROJECT), false, PROJECT);
      expect(await run([crashed()], { untrusted: () => "tampered" })).toMatchObject({ state: "unknown", repos: [{ code: "merge_unconfirmed" }] });
      const refusedNow = { ...crashed(), refused: { code: "not_delivered", error: "x" } };
      expect(await run([refusedNow])).toMatchObject({ state: "unknown" });
      for (const call of gh.calls()) expect(call[0] === "api" ? call[2] : call[1]).not.toBe("merge");
      expect(gh.merges()).toEqual([]);
    });

    it("answers merged_unverified when the merged pull request is not shown again by the read of its merge commit", async () => {
      mergedList({});
      const forge = githubForge(gh.bin);
      const mergeState = forge.mergeState as NonNullable<Forge["mergeState"]>;
      const one = { ...accepted(), forge: { ...forge, mergeState: (project: string, branch: string) => ({ ...mergeState(project, branch), mergedCommit: async () => null }) } };
      expect(await run([one])).toMatchObject({ state: "merged", repos: [{ state: "merged", code: "merged_unverified" }] });
    });
  });

  it("does not take a stored merge of another commit for this one", async () => {
    const other = input();
    other.progress.result = { repo: PROJECT, commit_sha: "9".repeat(40), state: "merged" };
    expect(await run([other])).toMatchObject({ state: "merged", repos: [{ commit_sha: COMMIT, merge_commit_sha: MERGE }] });
    expect(gh.merges()).toHaveLength(1);
  });

  it("makes no merge call when the start of the call cannot be saved", async () => {
    const one = input();
    const event = await mergeRun("delivery", [one], { save: () => false });
    expect(event).toMatchObject({ state: "refused", repos: [{ state: "refused", code: "record_unsaved" }] });
    expect(one.progress.started).toBeUndefined();
    expect(gh.merges()).toEqual([]);
  });

  it("echoes the command id", async () => {
    expect(await mergeRun("delivery", [input()], { save: () => true }, "c-42")).toMatchObject({ command_id: "c-42" });
    expect(await run([input()])).not.toHaveProperty("command_id");
  });

  describe("check suites (GitHub)", () => {
    const suites = (list: object[], total = list.length): void => gh.api(`${REPOS}/commits/${COMMIT}/check-suites?per_page=100`, JSON.stringify({ total_count: total, check_suites: list }));

    it.each(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "neutral", "skipped", "stale"])(
      "counts a completed suite with the conclusion %s as failed, also with no check run",
      async (conclusion) => {
        suites([{ status: "completed", conclusion: "success" }, { status: "completed", conclusion, latest_check_runs_count: 0 }]);
        expect(await one()).toMatchObject({ state: "waiting", code: "checks_failed", checks: { suites_failed: 1 } });
        expect(gh.merges()).toEqual([]);
      },
    );

    it("refuses unreadable on a completed suite with no conclusion", async () => {
      suites([{ status: "completed", conclusion: null }]);
      expect(await one()).toMatchObject({ state: "refused", code: "unreadable" });
    });

    it("waits while a suite of the commit is queued or runs, also when every check run passed", async () => {
      suites([{ status: "completed", conclusion: "success" }, { status: "in_progress", conclusion: null }]);
      expect(await one()).toMatchObject({ state: "waiting", code: "checks_pending", checks: { total: 1, passed: 1, suites_pending: 1 } });
      expect(gh.merges()).toEqual([]);
    });

    it("waits on a queued suite with no check run yet, and does not call that no check", async () => {
      gh.api(`${REPOS}/commits/${COMMIT}/check-runs?filter=latest&per_page=100`, JSON.stringify({ total_count: 0, check_runs: [] }));
      suites([{ status: "queued", conclusion: null, latest_check_runs_count: 0 }]);
      expect(await one()).toMatchObject({ state: "waiting", code: "checks_pending", checks: { total: 0, suites_pending: 1 } });
    });

    describe("with suites of apps that never report", () => {
      const recorded = JSON.parse(mergeFixture("github-check-suites-empty.json", PROJECT)) as { check_suites: Record<string, unknown>[] };
      const aged = (minutes: number, change: Record<string, unknown> = {}): object[] =>
        recorded.check_suites.map((suite) => ({ ...suite, created_at: new Date(Date.now() - minutes * 60_000).toISOString(), ...(suite.status === "queued" ? change : {}) }));

      it("merges when they are 5 minutes old, as recorded on GitHub, and counts them", async () => {
        suites(aged(5));
        expect(await one()).toMatchObject({ state: "merged", checks: { total: 1, passed: 1, suites_pending: 0, suites_ignored: 3 } });
      });

      it.each([
        ["younger than 5 minutes", () => aged(4)],
        ["with a check run", () => aged(60, { latest_check_runs_count: 1 })],
        ["with no count of check runs", () => aged(60, { latest_check_runs_count: undefined })],
        ["in progress", () => aged(60, { status: "in_progress" })],
        ["of GitHub Actions", () => aged(60, { app: { slug: "github-actions" } })],
        ["of an app without a name", () => aged(60, { app: null })],
        ["with no creation time", () => aged(60, { created_at: undefined })],
      ])("waits on suites %s", async (_name, list) => {
        suites(list());
        expect(await one()).toMatchObject({ state: "waiting", code: "checks_pending", checks: { suites_pending: 3 } });
        expect(gh.merges()).toEqual([]);
      });

      it("still says no_checks when nothing else is on the commit", async () => {
        gh.api(`${REPOS}/commits/${COMMIT}/check-runs?filter=latest&per_page=100`, JSON.stringify({ total_count: 0, check_runs: [] }));
        suites(aged(60).slice(0, 3));
        expect(await one()).toMatchObject({ state: "waiting", code: "no_checks" });
        expect(gh.merges()).toEqual([]);
      });
    });

    it.each([
      ["an unknown suite status", () => suites([{ status: "sleeping" }])],
      ["more suites than it reads", () => suites([{ status: "completed" }], 101)],
    ])("refuses unreadable on %s", async (_name, arrange) => {
      arrange();
      expect(await one()).toMatchObject({ state: "refused", code: "unreadable" });
    });
  });

  describe("checks counted by a reader", () => {
    const withChecks = (checks: ForgeChecks): MergeRepoInput => {
      const forge = githubForge(gh.bin);
      const mergeState = forge.mergeState as NonNullable<Forge["mergeState"]>;
      return input({}, { forge: { ...forge, mergeState: (project, branch) => ({ ...mergeState(project, branch), checks: async () => checks }) } });
    };

    it.each([
      ["a check that is neither passed, pending nor failed", { total: 2, passed: 1, pending: 0, failed: 0 }],
      ["a pending check next to all passed", { total: 1, passed: 1, pending: 1, failed: 0 }],
    ])("waits on %s", async (_name, checks) => {
      expect((await run([withChecks(checks)])).repos[0]).toMatchObject({ state: "waiting", code: "checks_pending" });
      expect(gh.merges()).toEqual([]);
    });
  });

  it.each([
    ["the base moved between the check and the merge", { sha: MERGE, commit: { tree: { sha: TREE } }, parents: [{ sha: "8".repeat(40) }, { sha: COMMIT }] }],
    ["another tree", { sha: MERGE, commit: { tree: { sha: "5".repeat(40) } }, parents: [{ sha: BASE }, { sha: COMMIT }] }],
    ["one parent only", { sha: MERGE, commit: { tree: { sha: TREE } }, parents: [{ sha: BASE }] }],
  ])("reports merged_other_base when %s", async (_name, commit) => {
    gh.api(`${REPOS}/commits/${MERGE}`, JSON.stringify(commit));
    expect(await one()).toMatchObject({ state: "merged", code: "merged_other_base", merge_commit_sha: MERGE });
  });

  it("answers merged with the same commit to a second command, with no call at all", async () => {
    const first = input();
    expect((await run([first])).state).toBe("merged");
    const calls = gh.calls().length;
    const again = await run([{ ...input(), progress: first.progress }]);
    expect(again.repos).toEqual((await run([{ ...input(), progress: first.progress }])).repos);
    expect(again).toMatchObject({ state: "merged", repos: [{ state: "merged", merge_commit_sha: MERGE }] });
    expect(gh.calls()).toHaveLength(calls);
  });

  it("after a crash during the merge call, reads the forge and answers merged, not known by whom, without a second call", async () => {
    gh.list(mergeFixture("github-pr-list-merged.handmade.json", PROJECT), false, PROJECT);
    const crashed = input();
    crashed.progress.started = true;
    expect(await run([crashed])).toMatchObject({ state: "refused", repos: [NOT_KNOWN] });
    expect(gh.merges()).toEqual([]);
    expect(crashed.progress.result).toBeUndefined();
  });

  it("saves that a merge call starts before it starts", async () => {
    const target = input();
    let startedWhenSaved = false;
    await mergeRun("delivery", [target], { save: () => (startedWhenSaved ||= target.progress.started === true && gh.merges().length === 0) || true });
    expect(startedWhenSaved).toBe(true);
  });

  it("makes no merge call when the run is stopped or not trusted", async () => {
    const stop = new AbortController();
    stop.abort();
    expect((await run([input()], { signal: stop.signal })).repos[0]).toMatchObject({ state: "refused", code: "stopped" });
    expect(gh.merges()).toEqual([]);
  });

  it("reads nothing from the forge when the run is not trusted at the start", async () => {
    expect((await run([input()], { untrusted: () => "the clone changed" })).repos[0]).toMatchObject({ state: "refused", code: "run_untrusted", error: "the clone changed" });
    expect(gh.calls()).toEqual([]);
  });

  it("asks again right before the merge call: a run that turned untrusted during the reads is not merged", async () => {
    let asked = 0;
    const untrusted = (): string | null => (++asked > 1 ? "a gate changed .git/config" : null);
    expect((await run([input()], { untrusted })).repos[0]).toMatchObject({ state: "refused", code: "run_untrusted", error: "a gate changed .git/config" });
    expect(gh.merges()).toEqual([]);
  });

  it("refuses no_protection when the protected branch the forge names is not the run's base branch", async () => {
    gh.api(REPOS, mergeFixture("github-repo.handmade.json", PROJECT).replace('"default_branch": "main"', '"default_branch": "develop"'));
    gh.api(`${REPOS}/branches/develop`, mergeFixture("github-branch-main.handmade.json", PROJECT).replace('"name": "main"', '"name": "develop"'));
    gh.api(`${REPOS}/rules/branches/develop?per_page=100`, "[]");
    expect(await one({ require_protection: true })).toMatchObject({ state: "refused", code: "no_protection", protection: { state: "protected", branch: "develop" } });
    expect(gh.merges()).toEqual([]);
  });

  describe("strict reading of GitHub's answers", () => {
    it.each([
      ["two open pull requests of the branch", () => {
        const [item] = JSON.parse(mergeFixture("github-pr-list.handmade.json", PROJECT)) as Record<string, unknown>[];
        gh.list(JSON.stringify([item, { ...item, number: 8, url: `https://github.com/${PROJECT}/pull/8` }]), false, PROJECT);
      }],
      ["a branch with 100 pull requests", () => {
        const [item] = JSON.parse(mergeFixture("github-pr-list.handmade.json", PROJECT)) as Record<string, unknown>[];
        gh.list(JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ ...item, number: i + 1, url: `https://github.com/${PROJECT}/pull/${i + 1}`, state: "CLOSED" }))), false, PROJECT);
      }],
      ["more commit statuses than it reads", () => gh.api(`${REPOS}/commits/${COMMIT}/status?per_page=100`, JSON.stringify({ state: "success", total_count: 101, statuses: [{ state: "success" }] }))],
      ["a comparison where the delivered commit is behind the base", () => {
        const compare = JSON.parse(mergeFixture("github-compare.handmade.json", PROJECT)) as Record<string, unknown>;
        gh.api(`${REPOS}/compare/${BASE}...${COMMIT}`, JSON.stringify({ ...compare, behind_by: 1 }));
      }],
      ["a base branch with 100 rules", () => gh.api(`${REPOS}/rules/branches/main?per_page=100`, JSON.stringify(Array.from({ length: 100 }, () => ({ type: "pull_request" }))))],
      ["a branch answer for another branch", () => gh.api(`${REPOS}/branches/main`, mergeFixture("github-branch-main.handmade.json", PROJECT).replace('"name": "main"', '"name": "release"'))],
    ])("refuses unreadable on %s", async (_name, arrange) => {
      arrange();
      expect(await one()).toMatchObject({ state: "refused", code: "unreadable" });
      expect(gh.merges()).toEqual([]);
    });

    it("does not take a pull request whose head is in another owner's repo for the run's own", async () => {
      prList({ headRepositoryOwner: { id: "x", login: "someone-else" } });
      expect(await one()).toMatchObject({ state: "refused", code: "not_open" });
    });

    it("answers merged_unverified when the merge commit the forge gives is another commit than the one it named", async () => {
      gh.api(`${REPOS}/commits/${MERGE}`, mergeFixture("github-merge-commit.handmade.json", PROJECT).replace(`"sha": "${MERGE}"`, `"sha": "${"6".repeat(40)}"`));
      expect(await one()).toMatchObject({ state: "merged", code: "merged_unverified" });
    });

    it("reads no merge commit of a pull request that is still open", async () => {
      expect(await githubMergeState(gh.bin, "github.com", PROJECT, "feat/GH-12").mergedCommit(7)).toBeNull();
    });

    it("refuses to merge a pull request whose link is outside the project, without calling gh", async () => {
      const change = { url: "https://github.com/evil/solar/pull/7", id: 7, state: "open", draft: false, head_sha: COMMIT, base_branch: "main", mergeable: "yes", review: "ok", auto_merge: false } as const;
      await expect(githubMerge(gh.bin, "github.com", PROJECT, change, "merge", COMMIT)).rejects.toThrow(/outside the project/);
      expect(gh.calls()).toEqual([]);
    });
  });

  describe("several repos", () => {
    const projects = ["acmeco/api", "acmeco/web", "acmeco/docs"];
    beforeEach(() => {
      for (const project of projects) githubMergeAnswers(gh, project);
    });
    const inputs = () => projects.map((project) => input({ repo: project }, {}, project));

    it("says waiting, not refused, when one repo was merged by an earlier command and another now waits for its checks (probe P6)", async () => {
      gh.failMerge("GraphQL: Base branch was modified", "acmeco/web");
      const first = inputs();
      await run(first);
      rmSync(join(gh.dir, "answers", "merge-fails.acmeco_web"));
      for (const project of ["acmeco/web", "acmeco/docs"]) {
        gh.api(`repos/${project}/commits/${COMMIT}/check-runs?filter=latest&per_page=100`, JSON.stringify({ total_count: 1, check_runs: [{ status: "in_progress", conclusion: null }] }));
      }
      const event = await run(inputs().map((one, i) => ({ ...one, progress: (first[i] as MergeRepoInput).progress })));
      expect(event.repos.map((r) => [r.state, r.code])).toEqual([
        ["merged", undefined],
        ["waiting", "checks_pending"],
        ["waiting", "checks_pending"],
      ]);
      expect(event.state).toBe("waiting");
    });

    it.each([
      [["merged", "refused", "not_tried"], "refused"],
      [["merged", "unknown", "not_tried"], "unknown"],
      [["not_tried", "waiting", "not_tried"], "waiting"],
      [["refused", "waiting"], "refused"],
    ] as const)("gives the most severe repo state as the state of the command: %j is %s", async (states, top) => {
      const all = inputs().slice(0, states.length);
      states.forEach((state, i) => {
        const one = all[i] as MergeRepoInput;
        if (state === "merged") one.progress.result = { repo: one.target.repo, commit_sha: COMMIT, state: "merged" };
        if (state === "refused") one.refused = { code: "not_delivered", error: "x" };
        if (state === "unknown") one.progress.started = true;
        if (state === "waiting") gh.api(`repos/${one.target.repo}/commits/${COMMIT}/check-runs?filter=latest&per_page=100`, JSON.stringify({ total_count: 1, check_runs: [{ status: "queued", conclusion: null }] }));
      });
      const event = await run(all);
      expect(event.repos.map((r) => r.state)).toEqual(states);
      expect(event.state).toBe(top);
    });

    it("merges in the given order, stops at the first refusal, and does not try the rest", async () => {
      gh.failMerge("GraphQL: Pull request is not mergeable (mergePullRequest)", "acmeco/web");
      const event = await run(inputs());
      expect(event.state).toBe("refused");
      expect(event.repos.map((r) => [r.repo, r.state, r.code])).toEqual([
        ["acmeco/api", "merged", undefined],
        ["acmeco/web", "refused", "forge_refused"],
        ["acmeco/docs", "not_tried", "other_repo"],
      ]);
      expect(gh.merges().map((call) => call.at(-1))).toEqual(["https://github.com/acmeco/api/pull/7", "https://github.com/acmeco/web/pull/7"]);
    });

    it("a stop between two merges: the first stays merged, the second is refused as stopped, and the third is not tried", async () => {
      const stop = new AbortController();
      const all = inputs();
      const event = await mergeRun("delivery", all, {
        signal: stop.signal,
        save: () => {
          if (all[0]?.progress.result?.state === "merged") stop.abort();
          return true;
        },
      });
      expect(event.repos.map((r) => [r.state, r.code])).toEqual([
        ["merged", undefined],
        ["refused", "stopped"],
        ["not_tried", "other_repo"],
      ]);
      expect(event.state).toBe("refused");
      expect(gh.merges()).toHaveLength(1);
    });

    it("the same command after a crash between two merges merges only the rest, once each", async () => {
      const all = inputs();
      const [first] = all;
      if (first === undefined) throw new Error("no input");
      await run([first]);
      const event = await run(all);
      expect(event.repos.map((r) => r.state)).toEqual(["merged", "merged", "merged"]);
      expect(gh.merges().map((call) => call.at(-1))).toEqual(projects.map((project) => `https://github.com/${project}/pull/7`));
    });

    it("checks every repo first: one that waits or is refused merges nothing", async () => {
      gh.api(`repos/acmeco/web/commits/${COMMIT}/check-runs?filter=latest&per_page=100`, JSON.stringify({ total_count: 1, check_runs: [{ status: "queued", conclusion: null }] }));
      const waiting = await run(inputs());
      expect(waiting.state).toBe("waiting");
      expect(waiting.repos.map((r) => [r.state, r.code])).toEqual([
        ["not_tried", "other_repo"],
        ["waiting", "checks_pending"],
        ["not_tried", "other_repo"],
      ]);
      gh.api(`repos/acmeco/docs/branches/main`, JSON.stringify({ name: "main", commit: { sha: "8".repeat(40) } }));
      const refused = await run(inputs());
      expect(refused.state).toBe("refused");
      expect(refused.repos.map((r) => r.code)).toEqual(["other_repo", "checks_pending", "base_moved"]);
      expect(gh.merges()).toEqual([]);
    });

    it("stops the rest after a merge that is not clean: the next repo is not tried", async () => {
      gh.api(`repos/acmeco/api/commits/${MERGE}`, JSON.stringify({ sha: MERGE, commit: { tree: { sha: TREE } }, parents: [{ sha: "8".repeat(40) }, { sha: COMMIT }] }));
      const event = await run(inputs());
      expect(event.repos.map((r) => [r.state, r.code])).toEqual([
        ["merged", "merged_other_base"],
        ["not_tried", "other_repo"],
        ["not_tried", "other_repo"],
      ]);
      expect(gh.merges()).toHaveLength(1);
    });

    it("a stored merge that was not clean stops the rest on every later command too", async () => {
      gh.api(`repos/acmeco/api/commits/${MERGE}`, JSON.stringify({ sha: MERGE, commit: { tree: { sha: TREE } }, parents: [{ sha: "8".repeat(40) }, { sha: COMMIT }] }));
      const first = inputs();
      await run(first);
      // The same command again, as when merge.finished was lost on a disconnect.
      const again = inputs().map((one, i) => ({ ...one, progress: (first[i] as MergeRepoInput).progress }));
      const event = await run(again);
      expect(event.state).toBe("refused");
      expect(event.repos.map((r) => [r.state, r.code])).toEqual([
        ["merged", "merged_other_base"],
        ["not_tried", "other_repo"],
        ["not_tried", "other_repo"],
      ]);
      expect(gh.merges().map((call) => call.at(-1))).toEqual(["https://github.com/acmeco/api/pull/7"]);
    });

    it("a refusal the runner made before reading (a commit it did not deliver) merges nothing", async () => {
      const all = inputs();
      (all[1] as MergeRepoInput).refused = { code: "not_delivered", error: "not delivered" };
      expect((await run(all)).repos.map((r) => r.code)).toEqual(["other_repo", "not_delivered", "other_repo"]);
      expect(gh.merges()).toEqual([]);
    });
  });
});
