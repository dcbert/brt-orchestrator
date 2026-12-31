import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerFrame } from "@brt/protocol";
import { createFakeDriver } from "@brt/testkit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createForge, type Forge } from "./adapters.ts";
import { prWatch, pullFacts } from "./forge.ts";
import { mrStatus } from "./gitlab.ts";
import { createRunner, type Runner } from "../runs/runner.ts";
import { FakeHub, GhStub, GlabStub, TOKEN, glabFixture, waitFor, watchFixture } from "../testing/test-support.ts";

let root: string;
let gh: GhStub;
let glab: GlabStub;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "brt-watch-"));
  gh = new GhStub(join(root, "gh"));
  glab = new GlabStub(join(root, "glab"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const failingPr = (over: object = {}): string => JSON.stringify((JSON.parse(watchFixture("github-pr-list-failing.json")) as object[]).map((pr) => ({ ...pr, state: "OPEN", ...over })));

describe("the facts of an open pull request", () => {
  const status = () => (createForge("github", { gh: gh.bin }) as Forge).status("owner/repo", "test/fail", true);

  it("reads failing checks, a conflict, reviews that ask for changes and the number of comments", async () => {
    gh.set("pr-status.json", failingPr());
    gh.set("pull-facts.json", watchFixture("github-pull-facts-look.handmade.json"));
    expect(await status()).toEqual({
      url: "https://github.com/owner/repo/pull/1",
      state: "open",
      checks: "failing",
      base_branch: "main",
      facts: { failing_checks: ["check"], mergeable: "conflict", changes_requested: 2, comments: 3 },
    });
  });

  it("reads a pull request where all is well", async () => {
    gh.set("pr-status.json", failingPr({ statusCheckRollup: [] }));
    gh.set("pull-facts.json", watchFixture("github-pull-facts-well.handmade.json"));
    expect(await status()).toMatchObject({ checks: "none", facts: { mergeable: "yes", changes_requested: 0, comments: 0 } });
  });

  it("only reads, and drops the texts of comments and reviews inside gh", async () => {
    gh.set("pr-status.json", failingPr());
    gh.set("pull-facts.json", watchFixture("github-pull-facts-look.handmade.json"));
    await status();
    expect(gh.calls().map((call) => call.slice(0, 2).join(" "))).toEqual(["pr list", "pr list", "pr view"]);
    const call = gh.calls().at(-1) ?? [];
    expect([...call.slice(0, 4), ...call.slice(5)]).toEqual(["pr", "view", "--repo=owner/repo", "--json=mergeable,comments,reviews", "--", "1"]);
    const filter = call[4] ?? "";
    expect(filter).toBe("--jq={mergeable, comments: (.comments | length), reviews: [.reviews[] | {author: .author.login, state, submittedAt}]}");
    expect(filter).not.toContain("body");
  });

  it("keeps the state and the checks when the second call fails, and makes none for a closed one", async () => {
    gh.set("pr-status.json", failingPr());
    expect(await status()).toMatchObject({ state: "open", checks: "failing", facts: { failing_checks: ["check"] } });
    gh.set("pr-status.json", watchFixture("github-pr-list-failing.json"));
    const calls = gh.calls().length;
    expect(await status()).toEqual({ url: "https://github.com/owner/repo/pull/1", state: "closed", checks: "failing", base_branch: "main" });
    expect(gh.calls()).toHaveLength(calls + 2);
  });

  it("does not wait long for the second call, and is not asked for the facts elsewhere", async () => {
    gh.set("pr-status.json", failingPr());
    gh.set("slow-facts", "");
    // Counted first: a call that is cut short can still write its line in the log later.
    await (createForge("github", { gh: gh.bin }) as Forge).status("owner/repo", "test/fail");
    expect(gh.calls().map((call) => call.slice(0, 2).join(" "))).toEqual(["pr list", "pr list"]);
    const before = Date.now();
    expect(await prWatch(gh.bin, "owner/repo", "test/fail", undefined, 200)).toMatchObject({ state: "open", checks: "failing", facts: { failing_checks: ["check"] } });
    expect(Date.now() - before).toBeLessThan(10_000);
  });

  it("leaves out a value that is missing or that it does not know", () => {
    expect(pullFacts(JSON.parse(watchFixture("github-pull-facts-merged.json")))).toEqual({ mergeable: "unknown", changes_requested: 0, comments: 2 });
    expect(pullFacts({ mergeable: "PERHAPS", comments: "3", reviews: null })).toEqual({});
    expect(pullFacts({ mergeable: "MERGEABLE", reviews: [{ author: "a" }] })).toEqual({ mergeable: "yes" });
    expect(pullFacts({ comments: 1, reviews: [{ author: "a", state: "SOMETHING_NEW" }] })).toEqual({ comments: 1, changes_requested: 0 });
    // Reviews of two deleted users have no login and are still two.
    expect(pullFacts({ reviews: [{ author: "", state: "CHANGES_REQUESTED" }, { author: "", state: "CHANGES_REQUESTED" }] })).toEqual({ changes_requested: 2 });
    for (const answer of [null, 7, []]) expect(pullFacts(answer)).toEqual({});
  });
});

describe("the facts of an open merge request", () => {
  const status = () => (createForge("gitlab", { gh: "/nonexistent/gh", glab: glab.bin }, { host: "gitlab.example.com" }) as Forge).status("gitlab-org/cli", "docs/fork-mr-target", true);
  const view = (over: object) => {
    glab.set("mr-status.json", glabFixture("mr-list-open.json"));
    glab.set("mr-view.json", JSON.stringify({ ...(JSON.parse(glabFixture("mr-view-opened.json")) as object), ...over }));
  };

  it("reads the failed jobs, a conflict, reviewers that ask for changes and the number of comments, with GET calls", async () => {
    view({ has_conflicts: true, detailed_merge_status: "conflict", user_notes_count: 4, head_pipeline: { id: 71, status: "failed" } });
    glab.set("reviewers.json", watchFixture("gitlab-reviewers-look.handmade.json"));
    glab.set("jobs.json", watchFixture("gitlab-pipeline-jobs-failed.handmade.json"));
    expect(await status()).toMatchObject({ state: "open", checks: "failing", facts: { failing_checks: ["unit tests"], mergeable: "conflict", changes_requested: 1, comments: 4 } });
    expect(glab.calls().slice(2)).toEqual([
      ["api", "--method", "GET", "--hostname=gitlab.example.com", "projects/gitlab-org%2Fcli/merge_requests/4750/reviewers?per_page=100"],
      ["api", "--method", "GET", "--hostname=gitlab.example.com", "projects/gitlab-org%2Fcli/pipelines/71/jobs?per_page=100"],
    ]);
  });

  it("reads one where all is well, and asks for no job", async () => {
    view({});
    glab.set("reviewers.json", watchFixture("gitlab-reviewers-well.handmade.json"));
    expect(await status()).toMatchObject({ checks: "passing", facts: { mergeable: "yes", changes_requested: 0, comments: 1 } });
    expect(glab.calls()).toHaveLength(3);
  });

  it("does not know what is missing, has another form or cannot be read", async () => {
    view({ has_conflicts: false, detailed_merge_status: "checking", user_notes_count: "4", head_pipeline: { id: 71, status: "failed" } });
    glab.set("reviewers.json", JSON.stringify([{ state: "requested_changes" }, {}]));
    expect((await status())?.facts).toEqual({ mergeable: "unknown" });
    view({ has_conflicts: undefined, detailed_merge_status: undefined, user_notes_count: undefined });
    glab.set("reviewers.json", null);
    expect(await status()).toMatchObject({ state: "open", facts: {} });
  });

  it("does not know about a conflict that an older GitLab has not looked for yet", async () => {
    for (const [merge_status, mergeable] of [["unchecked", "unknown"], ["checking", "unknown"], ["cannot_be_merged_recheck", "unknown"], ["can_be_merged", "yes"]]) {
      view({ has_conflicts: false, detailed_merge_status: undefined, merge_status });
      expect((await status())?.facts?.mergeable).toBe(mergeable);
    }
  });

  it("gives both calls for the facts one short time", async () => {
    view({ head_pipeline: { id: 71, status: "failed" } });
    glab.set("slow-facts", "");
    const read = (timeoutMs?: number) => mrStatus(glab.bin, "gitlab-org/cli", "docs/fork-mr-target", "gitlab.example.com", timeoutMs);
    // Counted first: a call that is cut short can still write its line in the log later.
    expect(await read()).not.toHaveProperty("facts");
    expect(glab.calls()).toHaveLength(2);
    const before = Date.now();
    expect(await read(200)).toMatchObject({ state: "open", checks: "failing", facts: { mergeable: "yes", comments: 1 } });
    expect(Date.now() - before).toBeLessThan(10_000);
  });
});

describe("the pr.status frame", () => {
  let hub: FakeHub;
  let runner: Runner;

  beforeEach(() => {
    hub = new FakeHub();
    runner = createRunner({
      config: { server_url: hub.url, token: TOKEN, machine_id: "test-machine", hostname: "test-host", labels: [], state_dir: join(root, "state"), capacity: 1, workspace_ttl_days: 7, fetch_timeout_ms: 1000 },
      repos: new Map(),
      driver: createFakeDriver({ messages: [] }),
      gh: gh.bin,
      hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
      log: () => {},
    });
    runner.start();
  });
  afterEach(async () => {
    await runner.stop();
    await hub.close();
  });

  it("carries at most 20 names of checks, cleaned and cut, and a frame the server takes", async () => {
    const failed = (name: string) => ({ __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE", name });
    const names = ["<b>bold</b>\u0007\u202e", "x".repeat(500), "same", "same", "", ...Array.from({ length: 30 }, (_, i) => `job ${i}`)];
    gh.set("pr-status.json", failingPr({ statusCheckRollup: names.map(failed) }));
    gh.set("pull-facts.json", watchFixture("github-pull-facts-look.handmade.json"));
    await hub.command("c1", { type: "pr.status", run_id: "gone", repo: "owner/repo", branch: "test/fail", facts: true });
    const reports = () => hub.frames.filter((f) => f.type === "pr.status");
    await waitFor(() => reports().length === 1);
    const report = RunnerFrame.parse(reports()[0]) as Extract<RunnerFrame, { type: "pr.status" }>;
    expect(report.facts).toMatchObject({ mergeable: "conflict", changes_requested: 2, comments: 3 });
    const sent = report.facts?.failing_checks ?? [];
    expect(sent).toHaveLength(20);
    expect(sent.slice(0, 4)).toEqual(["<b>bold</b>", `${"x".repeat(99)}…`, "same", "job 0"]);

    await hub.command("c2", { type: "pr.status", run_id: "gone", repo: "owner/repo", branch: "test/fail" });
    await waitFor(() => reports().length === 2);
    expect(reports()[1]).toMatchObject({ state: "open", checks: "failing" });
    expect(reports()[1]).not.toHaveProperty("facts");
  });
});
