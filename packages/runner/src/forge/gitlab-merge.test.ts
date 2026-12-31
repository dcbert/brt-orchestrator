import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MergeTarget, type MergeRepoResult } from "@brt/protocol";
import { createForge } from "./adapters.ts";
import type { Forge } from "./adapters.ts";
import { GITLAB_MERGE_VERIFIED } from "./gitlab-merge.ts";
import { mergeRun, type MergeRepoInput } from "../delivery/merge.ts";
import { MERGE_SHAS, MergeForgeStub, gitlabMergeAnswers, mergeFixture } from "../testing/test-support.ts";

// GitLab is built from GitLab's docs and glab's help text and was never run against GitLab: these tests show what the
// code does with those answers, not that GitLab answers so.
const PROJECT = "group/repo";
const PROJECTS = `projects/${encodeURIComponent(PROJECT)}`;
const { base: BASE, commit: COMMIT, merge: MERGE } = MERGE_SHAS;

describe("the merge step on GitLab (fake glab, read from the docs only)", () => {
  let root: string;
  let glab: MergeForgeStub;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-merge-gl-")));
    glab = new MergeForgeStub(join(root, "bin"), "glab");
    gitlabMergeAnswers(glab, PROJECT);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const forge = (): Forge => {
    const made = createForge("gitlab", { gh: "gh", glab: glab.bin });
    if ("error" in made) throw new Error(made.error);
    return made;
  };
  const input = (over: Partial<MergeTarget> = {}): MergeRepoInput => {
    const target = MergeTarget.parse({ repo: PROJECT, branch: "feat/GH-12", commit_sha: COMMIT, base_sha: BASE, require_protection: false, limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] }, ...over });
    return { target, base_branch: "main", tree: MERGE_SHAS.tree, forge: forge(), progress: { kind: "delivery", project: PROJECT, commit_sha: COMMIT } };
  };
  const one = async (over: Partial<MergeTarget> = {}, verified = true): Promise<MergeRepoResult> =>
    (await mergeRun("delivery", [input(over)], { save: () => true, gitlab_verified: verified })).repos[0] as MergeRepoResult;
  const mr = (change: Record<string, unknown>): void => glab.api(`${PROJECTS}/merge_requests/3`, JSON.stringify({ ...JSON.parse(mergeFixture("gitlab-mr.handmade.json", PROJECT)), ...change }));
  const project = (change: Record<string, unknown>): void => glab.api(PROJECTS, JSON.stringify({ ...JSON.parse(mergeFixture("gitlab-project.handmade.json", PROJECT)), ...change }));

  it("refuses on GitLab, with no call, while the merge on GitLab is not verified", async () => {
    expect(GITLAB_MERGE_VERIFIED).toBe(false);
    expect(await one({}, GITLAB_MERGE_VERIFIED)).toMatchObject({ state: "refused", code: "gitlab_not_verified" });
    expect(glab.calls()).toEqual([]);
  });

  it("reads the merge request with the given number, whatever else the branch has", async () => {
    const reader = forge().mergeState?.(PROJECT, "feat/GH-12");
    expect((await reader?.changeRequest(3))?.id).toBe(3);
    expect((await reader?.changeRequest())?.id).toBe(3);
    expect(await reader?.changeRequest(4)).toBeNull();
  });

  it("merges with --sha, --auto-merge=false and no other flag, and reports merged_unverified: GitLab gives no tree", async () => {
    const result = await one();
    expect(glab.merges()).toEqual([["mr", "merge", `--repo=${PROJECT}`, `--sha=${COMMIT}`, "--auto-merge=false", "--yes", "--", "3"]]);
    expect(result).toMatchObject({ state: "merged", code: "merged_unverified", merge_commit_sha: MERGE, parents: [BASE, COMMIT], protection: { state: "unknown", reason: "gitlab_not_verified" } });
    expect(result.changes).toEqual({ files: 1, changed_lines: 3 });
  });

  it.each([
    ["a project that is not set to merge commits", () => project({ merge_method: "ff" }), "method_differs"],
    ["a project that always squashes", () => project({ squash_option: "always" }), "method_differs"],
    ["merge trains", () => project({ merge_trains_enabled: true }), "merge_queue"],
    ["a conflict", () => mr({ has_conflicts: true }), "conflict"],
    ["a missing approval", () => mr({ detailed_merge_status: "not_approved" }), "review_required"],
    ["open discussions", () => mr({ detailed_merge_status: "discussions_not_resolved" }), "forge_refused"],
    ["the forge's automatic merge set", () => mr({ merge_when_pipeline_succeeds: true }), "auto_merge_on"],
    ["a draft", () => mr({ draft: true }), "draft"],
    ["a head that moved", () => mr({ sha: "9".repeat(40) }), "head_moved"],
    ["a status of the merge request it does not know", () => mr({ detailed_merge_status: "sparkly" }), "unreadable"],
    ["a cut diff", () => glab.api(`${PROJECTS}/repository/compare?from=${BASE}&to=${COMMIT}&straight=true`, JSON.stringify({ diffs: [{ old_path: "a", new_path: "a", renamed_file: false, diff: "", too_large: true }] })), "unreadable"],
  ])("refuses %s, with no merge call", async (_name, arrange, code) => {
    arrange();
    expect(await one()).toMatchObject({ state: "refused", code });
    expect(glab.merges()).toEqual([]);
  });

  it("refuses unreadable when the branch has two open merge requests", async () => {
    const [item] = JSON.parse(mergeFixture("gitlab-mr-list.handmade.json", PROJECT)) as Record<string, unknown>[];
    glab.list(JSON.stringify([item, { ...item, iid: 4, web_url: "https://gitlab.example.com/group/repo/-/merge_requests/4" }]), false, PROJECT);
    expect(await one()).toMatchObject({ state: "refused", code: "unreadable" });
    expect(glab.merges()).toEqual([]);
  });

  it.each([
    ["Binary files a/logo.png and b/logo.png differ\n", false],
    ["", false],
  ])("refuses binary_file for the diff %j", async (diff) => {
    glab.api(`${PROJECTS}/repository/compare?from=${BASE}&to=${COMMIT}&straight=true`, JSON.stringify({ diffs: [{ old_path: "logo.png", new_path: "logo.png", renamed_file: false, new_file: false, deleted_file: false, diff }] }));
    expect(await one()).toMatchObject({ state: "refused", code: "binary_file", paths: ["logo.png"] });
  });

  it("does not count a rename with no change in content as binary", async () => {
    glab.api(`${PROJECTS}/repository/compare?from=${BASE}&to=${COMMIT}&straight=true`, JSON.stringify({ diffs: [{ old_path: "a.md", new_path: "b.md", renamed_file: true, new_file: false, deleted_file: false, diff: "" }] }));
    expect(await one()).toMatchObject({ state: "merged" });
  });

  it.each([
    ["another login", "some-person", "brt-runner", true],
    ["the login of the runner", "Brt-Runner", "brt-runner", false],
    ["no login", undefined, "brt-runner", false],
    ["a login of the runner that cannot be read", "some-person", undefined, false],
  ])("a failed merge call, and merged by %s: not by BRT only when that is proven", async (_name, merger, own, other) => {
    const merged = { ...(JSON.parse(mergeFixture("gitlab-mr-merged.handmade.json", PROJECT)) as object), ...(merger === undefined ? {} : { merge_user: { username: merger } }) };
    glab.api(`${PROJECTS}/merge_requests/3`, JSON.stringify(merged), 200, true);
    if (own !== undefined) glab.api("user", JSON.stringify({ username: own }));
    glab.failMerge("HTTP 502", undefined, true);
    const result = await one();
    expect(result).toMatchObject({ state: "refused", code: "not_open", change_request: "merged", head_sha_now: COMMIT });
    expect(result.earlier_call).toBe(other ? undefined : true);
    expect(JSON.stringify(result)).not.toMatch(/some-person|brt-runner/i);
    expect(JSON.stringify(await forge().mergeState?.(PROJECT, "feat/GH-12").changeRequest(3))).not.toMatch(/some-person|brt-runner/i);
  });

  it("refuses a squash before it reads the project setting", async () => {
    expect(await one({ method: "squash" })).toMatchObject({ state: "refused", code: "method_differs" });
    expect(glab.merges()).toEqual([]);
  });

  it.each([
    ["checking", () => mr({ detailed_merge_status: "checking" }), "mergeable_unknown"],
    ["a running job", () => glab.api(`${PROJECTS}/repository/commits/${COMMIT}/statuses?per_page=100`, JSON.stringify([{ status: "running" }])), "checks_pending"],
    ["a skipped job", () => glab.api(`${PROJECTS}/repository/commits/${COMMIT}/statuses?per_page=100`, JSON.stringify([{ status: "success" }, { status: "skipped" }])), "checks_failed"],
    ["no job", () => glab.api(`${PROJECTS}/repository/commits/${COMMIT}/statuses?per_page=100`, "[]"), "no_checks"],
  ])("waits on %s", async (_name, arrange, code) => {
    arrange();
    expect(await one()).toMatchObject({ state: "waiting", code });
    expect(glab.merges()).toEqual([]);
  });
});
