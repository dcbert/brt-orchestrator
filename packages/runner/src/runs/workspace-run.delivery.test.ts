import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Event, Run } from "@brt/protocol";
import { Orchestrator } from "../../../server/src/orchestrator/orchestrator.ts";
import { Store } from "../../../server/src/store/store.ts";
import { RUN_RECORD, readRecord } from "./run-record.ts";
import type { FakeHub, GhStub} from "../testing/test-support.ts";
import { gitT, must, waitFor, type GitFixture } from "../testing/test-support.ts";
import { workspaceDelivery, useWorkspaceRuns } from "../testing/test-support-workspace-run.ts";

// Every run.start clones each repo of the workspace with real git, and a test starts up to seven runs. On a machine
// busy with other test runs that takes more than the default 5 s.
describe("workspace runs on the runner", { timeout: 30_000 }, () => {
  let root: string;
  let ws: string;
  let api: GitFixture;
  let web: GitFixture;
  let gh: GhStub;
  let hub: FakeHub;
  const runs = useWorkspaceRuns();
  const { w, makeRunner, start, runDir, ofType } = runs;
  const delivery = workspaceDelivery(runs);
  beforeEach(() => {
    ({ root, ws, api, web, gh, hub } = w);
  });

  describe("delivery", () => {
    const { deliverCommand, deliverNow, roundTrees, changedBoth, head, refs, creates, API_PR, WEB_PR } = delivery;

    it("opens one change request per repo on the same branch, finishes a partial delivery without a second push or change request, then links them", async () => {
      makeRunner();
      const trees = await changedBoth();
      expect(trees.map((t) => t.repo)).toEqual(["api", "web"]);
      gh.set("fail-pr.o_web", "HTTP 502");
      const command = deliverCommand(trees);
      const first = await deliverNow("d1", command);
      expect(first).toEqual([
        { type: "delivery.finished", repo: "api", ok: true, branch: "feature/GH-12", commit_sha: head(api.origin), pr_url: API_PR, draft: true },
        { type: "delivery.finished", repo: "web", ok: false, branch: "feature/GH-12", commit_sha: head(web.origin), failed_step: "pr", error: expect.stringContaining("HTTP 502") },
        { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_at: "repos", error: expect.stringMatching(/^repo web failed at the step pr: .*HTTP 502/) },
      ]);
      for (const event of first) expect(Event.parse(event)).toEqual(event);
      for (const [origin, base, tree] of [[api.origin, api.base_sha, trees[0]?.tree], [web.origin, web.base_sha, trees[1]?.tree]] as const) {
        expect(gitT(origin, "rev-parse", "feature/GH-12^{tree}")).toBe(tree);
        expect(gitT(origin, "rev-parse", "feature/GH-12^")).toBe(base);
      }
      // The setup of the round wrote setup-ran after the capture: it is not delivered.
      expect(gitT(api.origin, "ls-tree", "-r", "--name-only", "feature/GH-12").split("\n").sort()).toEqual(["README.md", "field.txt"]);
      expect(gh.calls().filter((c) => c[1] === "edit" || c[1] === "ready")).toEqual([]);
      expect(gh.calls().filter((c) => c[1] === "create").map((c) => c.at(-1))).toEqual(["--draft", "--draft"]);
      const pushed = [head(api.origin), head(web.origin)];

      gh.set("fail-pr.o_web", null);
      const before = gh.calls().length;
      const second = await deliverNow("d2", command);
      expect(second).toEqual([
        { type: "delivery.finished", repo: "api", ok: true, branch: "feature/GH-12", commit_sha: pushed[0], pr_url: API_PR },
        { type: "delivery.finished", repo: "web", ok: true, branch: "feature/GH-12", commit_sha: pushed[1], pr_url: WEB_PR },
        { type: "delivery.finished", ok: true, branch: "feature/GH-12" },
      ]);
      expect([head(api.origin), head(web.origin)]).toEqual(pushed);
      // The retry looks at the first change request, opens only the missing one, then writes the links.
      expect(gh.calls().slice(before).map((c) => `${c.slice(0, 2).join(" ")} ${c.find((a) => a.startsWith("--repo=")) ?? c.at(-1)}`)).toEqual([
        "pr list --repo=o/api",
        "pr list --repo=o/web",
        "pr create --repo=o/web",
        `pr edit ${API_PR}`,
        `pr edit ${WEB_PR}`,
        `pr ready ${API_PR}`,
        `pr ready ${WEB_PR}`,
      ]);
      expect(creates("o/api")).toBe(1);
      expect(readFileSync(join(gh.dir, "edited-body.o_api"), "utf8")).toBe(`Body of api.\n\n---\n\nThe same change in the other repos of the workspace:\n\n- web: ${WEB_PR}\n`);
      expect(readFileSync(join(gh.dir, "edited-body.o_web"), "utf8")).toBe(`Body of web.\n\n---\n\nThe same change in the other repos of the workspace:\n\n- api: ${API_PR}\n`);
      const calls = gh.calls().length;

      // The same delivery again: the stored results, after one look at each change request.
      expect(await deliverNow("d3", command)).toEqual(second);
      expect(gh.calls().slice(calls).map((c) => c[1])).toEqual(["list", "list"]);
      expect([head(api.origin), head(web.origin)]).toEqual(pushed);

      gh.set("pr-status.json", JSON.stringify([{ url: WEB_PR, state: "OPEN", isCrossRepository: false, headRepositoryOwner: { login: "o" }, statusCheckRollup: [] }]));
      const reports = () => hub.frames.filter((f) => f.type === "pr.status");
      await hub.command("p1", { type: "pr.status", run_id: "r1", repo: "o/web", branch: "feature/GH-12" });
      await hub.command("p2", { type: "pr.status", run_id: "r1", repo: "o/docs", branch: "feature/GH-12" });
      await waitFor(() => reports().length === 2);
      expect(reports()).toEqual([
        { type: "pr.status", run_id: "r1", repo: "o/web", state: "open", checks: "none", url: WEB_PR },
        { type: "pr.status", run_id: "r1", repo: "o/docs", error: "run r1 delivered no change request to o/docs" },
      ]);
      expect(gh.calls().at(-1)).toContain("--repo=o/web");

      // The server stores the answer on the change request whose project the runner echoes.
      const store = new Store(":memory:");
      const orchestrator = new Orchestrator({ store, sharedToken: "t" });
      try {
        const now = new Date().toISOString();
        store.insertRun(
          Run.parse({
            id: "r1",
            kind: "ticket",
            repo: "api",
            workspace: "work",
            machine_id: "test-machine",
            session_id: null,
            state: "delivered",
            change_requests: [
              { repo: "api", project: "o/api", url: API_PR },
              { repo: "web", project: "o/web", url: WEB_PR },
            ],
            created_at: now,
            updated_at: now,
          }),
        );
        for (const frame of reports()) orchestrator.runnerPrStatus("test-machine", frame);
        expect(store.getRun("r1")?.change_requests).toEqual([
          { repo: "api", project: "o/api", url: API_PR },
          { repo: "web", project: "o/web", url: WEB_PR, state: "open", checks: "none", checked_at: expect.any(String) },
        ]);
      } finally {
        orchestrator.close();
        store.close();
      }
    });

    it("keeps the origin of each repo in the record, and pushes no repo when the one of any repo is another address at the delivery", async () => {
      const first = makeRunner();
      const trees = await changedBoth();
      expect(must(readRecord(runDir("r1"))).repos?.map((r) => r.origin)).toEqual([api.origin, web.origin]);
      await first.runner.stop();
      const path = join(runDir("r1"), RUN_RECORD);
      const record = must(readRecord(runDir("r1")));
      const other = join(root, "other.git");
      writeFileSync(path, JSON.stringify({ ...record, repos: record.repos?.map((r) => (r.repo === "web" ? { ...r, origin: other } : r)) }));
      makeRunner();
      const before = [refs(api.origin), refs(web.origin)];
      const events = await deliverNow("d1", deliverCommand(trees));
      expect(events.at(-1)).toMatchObject({ ok: false, error: expect.stringContaining("origin now points to another address than when the run was prepared") });
      expect([refs(api.origin), refs(web.origin)]).toEqual(before);
    });

    it("refuses a tree it did not capture for that repo and an alias the run does not have, and touches no repo when the hook refuses the message", async () => {
      makeRunner();
      const trees = await changedBoth();
      const [apiTree, webTree] = trees.map((t) => t.tree);
      expect(await hub.command("x1", deliverCommand([{ repo: "api", tree: "0".repeat(40) }]))).toEqual({
        type: "command.result",
        command_id: "x1",
        ok: false,
        error: `tree ${"0".repeat(40)} of repo "api" was not captured in run r1`,
      });
      expect(await hub.command("x2", deliverCommand([{ repo: "web", tree: must(apiTree) }]))).toMatchObject({ ok: false, error: expect.stringContaining('of repo "web" was not captured') });
      expect(await hub.command("x3", deliverCommand([{ repo: "docs", tree: must(webTree) }]))).toMatchObject({ ok: false, error: 'repo "docs" is not a repo of run r1' });
      expect(ofType("r1", "delivery.finished")).toEqual([]);

      mkdirSync(join(ws, "agent-docs", "hooks"), { recursive: true });
      writeFileSync(join(ws, "agent-docs", "hooks", "commit-msg"), "#!/usr/bin/env bash\necho 'the title needs a scope' >&2\nexit 1\n");
      chmodSync(join(ws, "agent-docs", "hooks", "commit-msg"), 0o755);
      expect(await deliverNow("d1", deliverCommand(trees))).toEqual([
        { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_step: "commit_msg", failed_at: "commit_msg", error: "the title needs a scope" },
      ]);
      expect([refs(api.origin), refs(web.origin)]).toEqual(["refs/heads/main", "refs/heads/main"]);
      expect(gh.calls().filter((c) => c[0] === "pr")).toEqual([]);
    });

    it("delivers only the picked repos, and refuses a repo that was not picked", async () => {
      makeRunner();
      expect((await hub.command("c1", start("r1", { picked_repos: ["web"] }))).ok).toBe(true);
      writeFileSync(join(runDir("r1"), "ws", "apps", "web", "field.ts"), "web\n");
      const trees = await roundTrees(1);
      expect(trees.map((t) => t.repo)).toEqual(["web"]);
      expect(await hub.command("x1", deliverCommand([...trees, { repo: "api", tree: must(trees[0]).tree }]))).toMatchObject({ ok: false, error: 'repo "api" is not a repo of run r1' });
      expect(await deliverNow("d1", deliverCommand(trees))).toEqual([
        { type: "delivery.finished", repo: "web", ok: true, branch: "feature/GH-12", commit_sha: head(web.origin), pr_url: WEB_PR },
        { type: "delivery.finished", ok: true, branch: "feature/GH-12" },
      ]);
      expect(refs(api.origin)).toBe("refs/heads/main");
      expect(creates("o/api")).toBe(0);
    });

    // Without the reads of the change requests that were delivered before.
    const editCalls = (from: number) =>
      gh.calls().slice(from).filter((c) => !c.includes("--state=all")).map((c) => `${c.slice(0, 2).join(" ")} ${c.find((a) => a.startsWith("--repo=")) ?? c.at(-1)}`);

    it("fails at the links when a description cannot be edited, and the retry edits only the one that is missing", async () => {
      makeRunner();
      const trees = await changedBoth();
      gh.set("fail-edit.o_web", "HTTP 502");
      const first = await deliverNow("d1", deliverCommand(trees));
      expect(first.map((e) => [e.repo, e.ok])).toEqual([
        ["api", true],
        ["web", true],
        [undefined, false],
      ]);
      expect(first.at(-1)).toEqual({ type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_at: "links", error: expect.stringMatching(/^the links between the change requests could not be written: repo web: .*HTTP 502/) });
      expect(readFileSync(join(gh.dir, "edited-body.o_api"), "utf8")).toContain(`- web: ${WEB_PR}`);

      gh.set("fail-edit.o_web", null);
      const before = gh.calls().length;
      expect((await deliverNow("d2", deliverCommand(trees))).at(-1)).toEqual({ type: "delivery.finished", ok: true, branch: "feature/GH-12" });
      expect(editCalls(before)).toEqual([`pr edit ${WEB_PR}`, `pr ready ${API_PR}`, `pr ready ${WEB_PR}`]);
      expect(readFileSync(join(gh.dir, "edited-body.o_web"), "utf8")).toContain(`- api: ${API_PR}`);
    });

    // Another commit on the branch of a repo's origin, as when someone pushed to it after prepare.
    const otherCommitOn = (fixture: GitFixture): string => {
      const other = join(root, "other");
      gitT(root, "clone", "-q", fixture.origin, other);
      writeFileSync(join(other, "other.txt"), "other\n");
      gitT(other, "add", ".");
      gitT(other, "commit", "-q", "-m", "other");
      gitT(other, "push", "-q", "origin", "HEAD:refs/heads/feature/GH-12");
      return head(fixture.origin);
    };

    it("pushes no repo when the check before the push fails for one, and delivers all on the next approval", async () => {
      makeRunner();
      const trees = await changedBoth();
      const theirs = otherCommitOn(web);
      const first = await deliverNow("d1", deliverCommand(trees));
      expect(first).toEqual([
        { type: "delivery.finished", repo: "api", ok: false, branch: "feature/GH-12", commit_sha: expect.any(String), failed_step: "push", error: "not pushed, so that no repo is pushed without the others: repo web cannot be pushed" },
        { type: "delivery.finished", repo: "web", ok: false, branch: "feature/GH-12", commit_sha: expect.any(String), failed_step: "push", error: expect.stringMatching(/^the check before the push failed: git push: .*rejected.*feature\/GH-12/) },
        { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_at: "before_push", error: expect.stringMatching(/^nothing was pushed by this try: repo web failed at the step push: the check before the push failed/) },
      ]);
      for (const event of first) expect(Event.parse(event)).toEqual(event);
      expect(refs(api.origin)).toBe("refs/heads/main");
      expect(head(web.origin)).toBe(theirs);
      expect(gh.calls().filter((c) => c[0] === "pr")).toEqual([]);

      // The person removes the other commit; the next approval pushes both and opens both change requests.
      gitT(web.origin, "update-ref", "-d", "refs/heads/feature/GH-12");
      const second = await deliverNow("d2", deliverCommand(trees));
      expect(second.map((e) => [e.repo, e.ok, e.draft])).toEqual([
        ["api", true, undefined],
        ["web", true, undefined],
        [undefined, true, undefined],
      ]);
      expect(gh.calls().filter((c) => c[1] === "create" || c[1] === "ready").map((c) => `${c[1]} ${c.find((a) => a.startsWith("--repo=")) ?? c.at(-1)}`)).toEqual([
        "create --repo=o/api",
        "create --repo=o/web",
        `ready ${API_PR}`,
        `ready ${WEB_PR}`,
      ]);
    });
  });
});
