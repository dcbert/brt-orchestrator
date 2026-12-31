import { describe, expect, it } from "vitest";
import { Command, EVENT_WRITERS, Event, MERGE_CODES, MERGE_LIMITS, MERGE_REPO_STATES, MERGE_STATES, decodeServerFrame, mergeCodeText, repoMergeText, repoOnDefault, runnerMayWrite } from "../index.ts";

const SHA = "a".repeat(40);
const BASE = "b".repeat(40);
const target = {
  repo: "acmeco/solar",
  branch: "feat/GH-12",
  commit_sha: SHA,
  base_sha: BASE,
  require_protection: false,
  limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] },
};
const command = { type: "change_request.merge", run_id: "r1", kind: "delivery", repos: [target] };

describe("change_request.merge", () => {
  it("merges with a merge commit when the command names no method", () => {
    expect(Command.parse(command)).toMatchObject({ type: "change_request.merge", kind: "delivery", repos: [{ method: "merge", require_protection: false }] });
    expect(decodeServerFrame(JSON.stringify({ type: "command", command_id: "c1", command })).ok).toBe(true);
    expect(Command.parse({ ...command, command_id: "c1" })).toMatchObject({ command_id: "c1" });
    expect(Command.parse({ ...command, repos: [{ ...target, repo: "group/sub.group/repo-1" }] })).toBeTruthy();
  });

  it.each([
    ["no repo", { repos: [] }],
    ["a repo twice, in another case", { repos: [target, { ...target, repo: "ACMECO/solar" }] }],
    ["too many repos", { repos: Array.from({ length: MERGE_LIMITS.repos + 1 }, (_, i) => ({ ...target, repo: `o/r${i}` })) }],
    ["an unknown kind", { kind: "force" }],
    ["a short commit", { repos: [{ ...target, commit_sha: "abc1234" }] }],
    ["a base that is not an object id", { repos: [{ ...target, base_sha: "main" }] }],
    ["a default branch as the branch", { repos: [{ ...target, branch: "main" }] }],
    ["a branch that gh would read as an option", { repos: [{ ...target, branch: "--admin" }] }],
    ["a project that is not owner/name", { repos: [{ ...target, repo: "solar" }] }],
    ["a project with a segment of dots", { repos: [{ ...target, repo: "../.." }] }],
    ["a project of a dot", { repos: [{ ...target, repo: "acmeco/." }] }],
    ["a project longer than 255", { repos: [{ ...target, repo: `acmeco/${"x".repeat(250)}` }] }],
    ["an empty command id", { command_id: "" }],
    ["an unknown method", { repos: [{ ...target, method: "fast-forward" }] }],
    ["no require_protection", { repos: [{ ...target, require_protection: undefined }] }],
    ["no limits", { repos: [{ ...target, limits: undefined }] }],
    ["a line limit of 0", { repos: [{ ...target, limits: { ...target.limits, max_changed_lines: 0 } }] }],
    ["a protected path that matches everything", { repos: [{ ...target, limits: { ...target.limits, protected_paths: ["**"] } }] }],
  ])("refuses %s", (_name, change) => {
    expect(Command.safeParse({ ...command, ...change }).success).toBe(false);
  });
});

describe("merge.finished", () => {
  const repo = { repo: "acmeco/solar", commit_sha: SHA, state: "merged", method: "merge", merge_commit_sha: "c".repeat(40), parents: [BASE, SHA], tree: "d".repeat(40) };

  it("is written by the runner", () => {
    expect(EVENT_WRITERS["merge.finished"]).toBe("runner");
    expect(runnerMayWrite("merge.finished")).toBe(true);
  });

  it("bounds every field that can carry forge text", () => {
    const event = (fields: object) => Event.safeParse({ type: "merge.finished", kind: "delivery", state: "refused", repos: [{ ...repo, state: "refused", ...fields }] });
    expect(event({ code: "forge_refused", error: "x".repeat(MERGE_LIMITS.error) }).success).toBe(true);
    expect(event({ code: "forge_refused", error: "x".repeat(MERGE_LIMITS.error + 1) }).success).toBe(false);
    expect(event({ code: "Forge refused" }).success).toBe(false);
    expect(event({ code: "protected_path", paths: Array.from({ length: MERGE_LIMITS.paths + 1 }, () => "a") }).success).toBe(false);
    expect(event({ code: "protected_path", paths: ["a".repeat(MERGE_LIMITS.path + 1)] }).success).toBe(false);
    expect(event({ protection: { state: "unknown", detail: "x".repeat(301) } }).success).toBe(false);
    expect(event({ merge_commit_sha: "not a sha" }).success).toBe(false);
    expect(event({ parents: Array.from({ length: MERGE_LIMITS.parents + 1 }, () => SHA) }).success).toBe(false);
    expect(event({ state: "Merged!" }).success).toBe(false);
    expect(event({ repo: `acmeco/${"x".repeat(250)}` }).success).toBe(false);
    expect(event({ repo: "../.." }).success).toBe(false);
  });

  it("keeps a state word of a newer runner readable, and only exactly merged reads as merged", () => {
    const parsed = Event.safeParse({ type: "merge.finished", kind: "delivery", state: "queued", repos: [{ ...repo, state: "queued_on_forge" }] });
    expect(parsed.success).toBe(true);
    const event = parsed.data as Extract<Event, { type: "merge.finished" }>;
    expect(event.state === "merged" || event.repos[0]?.state === "merged").toBe(false);
    expect(MERGE_REPO_STATES).toEqual(["merged", "waiting", "refused", "not_tried", "unknown"]);
    expect(MERGE_STATES).toEqual(["merged", "waiting", "refused", "unknown"]);
  });

  it("echoes the command id when the command carried one", () => {
    const base = { type: "merge.finished", kind: "delivery", state: "merged", repos: [repo] };
    expect(Event.safeParse({ ...base, command_id: "c1" }).success).toBe(true);
    expect(Event.safeParse(base).success).toBe(true);
    expect(Event.safeParse({ ...base, command_id: "" }).success).toBe(false);
  });

  it("names every code in plain words, and has a text for a code it does not know", () => {
    for (const [code, text] of Object.entries(MERGE_CODES)) {
      expect(code).toMatch(/^[a-z_]{1,40}$/);
      expect(mergeCodeText(code)).toBe(text);
    }
    expect(mergeCodeText("toString")).toBe("no known reason was given");
    expect(mergeCodeText(undefined)).toBe("no known reason was given");
  });
});

describe("whether the change of a repo is on the default branch", () => {
  it.each<[Parameters<typeof repoMergeText>[0], string, string]>([
    [{ state: "merged" }, "yes", "merged"],
    [{ state: "merged", code: "merged_other_base", other_base: "next" }, "unknown", 'merged into the branch "next", not the base branch that the run started from'],
    [{ state: "merged", code: "merged_other_base" }, "unknown", "merged, and not as expected"],
    [{ state: "merged", code: "merged_unverified" }, "unknown", "merged, and not as expected"],
    [{ state: "not_known" }, "unknown", "not known whether it is merged"],
    [{ state: "not_tried" }, "no", "not tried"],
    [{ state: "waiting" }, "no", "waits for the merge"],
    [{ state: "not_merged", change_request: "closed" }, "no", "closed on the forge"],
    [{ state: "not_merged", change_request: "merged", merged_by: "forge" }, "yes", "merged on the forge, not by BRT"],
    [{ state: "not_merged", change_request: "merged", merged_by: "forge", other_change: true }, "unknown", "not proven"],
    [{ state: "not_merged", change_request: "merged", merged_by: "forge", other_change: true, other_base: "next" }, "unknown", 'into the branch "next", not the base branch that the run started from, not by BRT'],
  ])("%j: %s", (merge, on, words) => {
    expect(repoOnDefault(merge)).toBe(on);
    expect(repoMergeText(merge)).toContain(words);
  });
});
