import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Command } from "@brt/protocol";
import type { Tracker } from "../forge/adapters.ts";
import { FORGE_ACTS, LocalForge, type ForgeAct } from "../testing/local-forge-test-support.ts";
import type { FakeHub, GhStub} from "../testing/test-support.ts";
import { gitT, waitFor, type GitFixture } from "../testing/test-support.ts";
import { workspaceDelivery, useWorkspaceRuns, WORKFLOW_ENV } from "../testing/test-support-workspace-run.ts";
import type * as Deliver from "../delivery/deliver.ts";

// A test can make the workspace delivery throw before it returns; every other test gets the real one.
const deliveryThrow = vi.hoisted(() => ({ error: undefined as string | undefined }));
vi.mock("../delivery/deliver.ts", async (importOriginal) => {
  const real = await importOriginal<typeof Deliver>();
  return {
    ...real,
    deliverWorkspace: async (...args: Parameters<typeof real.deliverWorkspace>) => {
      if (deliveryThrow.error !== undefined) throw new Error(deliveryThrow.error);
      return real.deliverWorkspace(...args);
    },
  };
});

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
  const { w, makeRunner, runDir, ofType } = runs;
  const delivery = workspaceDelivery(runs);
  beforeEach(() => {
    ({ root, ws, api, web, gh, hub } = w);
  });

  describe("delivery", () => {
    const { wholes, deliverCommand, deliverNow, roundTrees, changedBoth, head, refs, creates, API_PR, WEB_PR } = delivery;
    // Without the reads of the change requests that were delivered before.
    const editCalls = (from: number) =>
      gh.calls().slice(from).filter((c) => !c.includes("--state=all")).map((c) => `${c.slice(0, 2).join(" ")} ${c.find((a) => a.startsWith("--repo=")) ?? c.at(-1)}`);

    describe("without a person", () => {
      let forge: LocalForge;
      beforeEach(() => {
        forge = new LocalForge(join(root, "forge"));
        forge.add("o/api", api);
        forge.add("o/web", web);
        w.cli = forge.gh;
      });

      type Trees = { repo: string; tree: string }[];
      // before: the delivery the server names as the earlier one.
      const automatic = (trees: Trees, before: Awaited<ReturnType<typeof deliverNow>> = []): Command => {
        const command = deliverCommand(trees) as Extract<Command, { type: "workspace.deliver" }>;
        const repos = command.repos.map((entry) => {
          const known = before.find((e) => e.repo === entry.repo && e.ok);
          return known === undefined ? entry : { ...entry, earlier: { pr_url: known.pr_url as string, commit_sha: known.commit_sha as string } };
        });
        return { ...command, repos, automatic: true };
      };
      const approve = (trees: Trees, closed: Record<string, string>): Command => {
        const command = deliverCommand(trees) as Extract<Command, { type: "workspace.deliver" }>;
        return { ...command, repos: command.repos.map((entry) => (closed[entry.repo] === undefined ? entry : { ...entry, closed_url: closed[entry.repo] as string })) };
      };
      const heads = () => [api, web].map((repo) => gitT(repo.origin, "for-each-ref", "--format=%(refname) %(objectname)"));
      const apiAgain = (n: number): Promise<Trees> => {
        writeFileSync(join(runDir("r1"), "ws", "api", "field.txt"), `api ${n}\n`);
        return roundTrees(n);
      };

      it("a command that asks for the result only: every known result as it is, and never a new delivery", async () => {
        makeRunner();
        const trees = await changedBoth();
        const only = { ...automatic(trees), result_only: true } as Command;
        expect(await deliverNow("r1:deliver:1", only)).toMatchObject([{ ok: false, failed_at: "before_push", last_attempt: 1, error: expect.stringContaining("the runner has no result of this delivery command") }]);
        expect(forge.writes()).toEqual([]);
        const said = await deliverNow("r1:deliver:2", automatic(trees));
        const before = { heads: heads(), writes: forge.writes() };
        expect(await deliverNow("r1:deliver:2", only)).toEqual(said);
        expect({ heads: heads(), writes: forge.writes() }).toEqual(before);
      });

      it("opens every change request as for a person", async () => {
        makeRunner();
        const said = await deliverNow("d1", automatic(await changedBoth()));
        expect(said.map((e) => [e.repo, e.ok])).toEqual([["api", true], ["web", true], [undefined, true]]);
        expect(forge.writes()).toEqual(["pr create o/api", "pr create o/web", "pr edit o/api", "pr edit o/web", "pr ready o/api", "pr ready o/web"]);
      });

      it("refuses closed_url without an approval, and says where each change request goes", async () => {
        makeRunner();
        const trees = await changedBoth();
        const command = automatic(trees) as Extract<Command, { type: "workspace.deliver" }>;
        const wrong = { ...command, repos: command.repos.map((entry, i) => (i === 0 ? entry : { ...entry, closed_url: WEB_PR })) };
        expect(await hub.command("d0", wrong)).toMatchObject({ ok: false, error: "closed_url is only for a delivery that a person approved" });
        await deliverNow("d1", command);
        forge.person("o/web", "base");
        for (const repo of ["o/api", "o/web"]) await hub.command(repo, { type: "pr.status", run_id: "r1", repo, branch: "feature/GH-12" });
        const reports = () => hub.frames.filter((f) => f.type === "pr.status");
        await waitFor(() => reports().length === 2);
        expect(reports()).toMatchObject([{ repo: "o/api", on_base: true }, { repo: "o/web", other_base: "next" }]);
        expect(reports()[1]).not.toHaveProperty("on_base");
      });

      it("delivers new work to the same change requests", async () => {
        makeRunner();
        const first = await deliverNow("d1", automatic(await changedBoth()));
        const said = await deliverNow("d2", automatic(await apiAgain(2), first));
        expect(said.map((e) => [e.repo, e.ok, e.pr_url])).toEqual([["api", true, API_PR], ["web", true, WEB_PR], [undefined, true, undefined]]);
        expect(forge.writes().filter((call) => call.startsWith("pr create"))).toHaveLength(2);
      });

      const ANSWERS: Record<ForgeAct, object> = {
        close: { code: "not_open", change_request: "closed" },
        merge: { code: "not_open", change_request: "merged" },
        draft: { code: "draft" },
        base: { code: "base_branch_differs", other_base: "next" },
        commit: { code: "head_moved" },
        delete_branch: { code: "not_open", change_request: "closed" },
        replace: { code: "not_open", change_request: "closed" },
      };
      // Also when the server does not name the earlier delivery: the runner knows what it opened itself.
      it.each(FORGE_ACTS.flatMap((act) => [[act, true], [act, false]] as const))("a second delivery touches no repo when a person did this to one: %s (named by the server: %s)", async (act, named) => {
        makeRunner();
        const first = await deliverNow("d1", automatic(await changedBoth()));
        const next = await apiAgain(2);
        forge.person("o/web", act);
        const [before, writes] = [heads(), forge.writes()];
        const said = await deliverNow("d2", automatic(next, named ? first : []));
        expect(said.at(-1)).toMatchObject({ ok: false, failed_at: "before_push" });
        expect(said.find((e) => e.repo === "web")).toMatchObject({ ok: false, stopped: ANSWERS[act] });
        expect(said.find((e) => e.repo === "api")).toMatchObject({ ok: false });
        expect(said.find((e) => e.repo === "api")).not.toHaveProperty("stopped");
        expect(heads()).toEqual(before);
        expect(forge.writes()).toEqual(writes);
      });

      it("a second delivery touches no repo when the forge cannot be read, and that is nobody's act", async () => {
        makeRunner();
        const first = await deliverNow("d1", automatic(await changedBoth()));
        const next = await apiAgain(2);
        const [before, writes] = [heads(), forge.writes()];
        forge.fail("list", "o/web");
        expect((await deliverNow("d2", automatic(next, first))).find((e) => e.repo === "web")).toMatchObject({ ok: false, stopped: { code: "unreadable" } });
        expect(heads()).toEqual(before);
        expect(forge.writes()).toEqual(writes);
      });

      it("a delivery of the same trees by another command stops when one was closed, and says that it pushed nothing", async () => {
        makeRunner();
        const trees = await changedBoth();
        expect((await deliverNow("d1", automatic(trees))).at(-1)).toMatchObject({ ok: true });
        forge.person("o/web", "close");
        const writes = forge.writes();
        const stopped = (await deliverNow("d2", automatic(trees))).find((e) => e.repo === "web")?.stopped;
        expect(stopped).toMatchObject({ code: "not_open", change_request: "closed" });
        expect(stopped).not.toHaveProperty("pushed");
        expect(forge.writes()).toEqual(writes);
      });

      it("a resumed delivery opens nothing again after a crash between the push and the change request, when one was closed or the branch is gone", async () => {
        const first = makeRunner();
        const trees = await changedBoth();
        forge.fail("create_before", "o/web");
        await deliverNow("d1", automatic(trees));
        await first.runner.stop();
        forge.fail("create_before", "o/web", false);
        makeRunner();
        gitT(web.origin, "update-ref", "-d", "refs/heads/feature/GH-12");
        const writes = forge.writes();
        expect((await deliverNow("d2", automatic(trees))).find((e) => e.repo === "web")).toMatchObject({ ok: false, stopped: { code: "branch_deleted" } });
        forge.person("o/api", "close");
        expect((await deliverNow("d3", automatic(trees))).find((e) => e.repo === "api")).toMatchObject({ ok: false, stopped: { change_request: "closed" } });
        expect(refs(web.origin)).toBe("refs/heads/main");
        expect(forge.writes()).toEqual(writes);
      });

      it.each(["close", "merge"] as const)("the runner ends inside the creation of the change request of one repo, and a person does: %s: no second one is opened", async (act) => {
        const first = makeRunner();
        const trees = await changedBoth();
        forge.fail("create_after", "o/web");
        await deliverNow("d1", automatic(trees));
        await first.runner.stop();
        forge.fail("create_after", "o/web", false);
        forge.person("o/web", act);
        makeRunner();
        const writes = forge.writes();
        const said = await deliverNow("d2", automatic(trees));
        expect(said.find((e) => e.repo === "web")).toMatchObject({ ok: false, stopped: { code: "not_open", change_request: act === "close" ? "closed" : "merged" } });
        expect(said.at(-1)).toMatchObject({ ok: false });
        expect(forge.prs("o/web")).toHaveLength(1);
        expect(forge.writes()).toEqual(writes);
      });

      it("the runner ends inside the creation, and it stays open: the next try takes it and marks it ready", async () => {
        makeRunner();
        const trees = await changedBoth();
        forge.fail("create_after", "o/web");
        await deliverNow("d1", automatic(trees));
        forge.fail("create_after", "o/web", false);
        expect((await deliverNow("d2", automatic(trees))).at(-1)).toMatchObject({ ok: true });
        expect(forge.prs("o/web")).toMatchObject([{ number: 7, draft: false, state: "OPEN" }]);
      });

      it.each(["push", "create"] as const)("a change request closed while the delivery is at work (%s) stops the later repos, and nothing is marked ready", async (when) => {
        makeRunner();
        const trees = await changedBoth();
        let first: Awaited<ReturnType<typeof deliverNow>> = [];
        let next = trees;
        if (when === "push") {
          first = await deliverNow("d1", automatic(trees));
          writeFileSync(join(runDir("r1"), "ws", "apps", "web", "field.ts"), "again\n");
          next = await apiAgain(2);
          const hook = join(api.origin, "hooks", "post-receive");
          writeFileSync(hook, `#!/usr/bin/env bash\nunset GIT_DIR\n'${forge.gh}' person close o/web\n`);
          chmodSync(hook, 0o755);
        } else {
          // At the creation in web, after the one in api.
          writeFileSync(join(web.origin, "hooks", "post-receive"), `#!/usr/bin/env bash\nunset GIT_DIR\nprintf '{"call":0,"project":"o/api","act":"close","after":false}' >'${forge.dir}/plan'\n`, { mode: 0o755 });
        }
        const [webBefore, writes] = [when === "push" ? head(web.origin) : null, forge.writes().length];
        const said = await deliverNow("d2", automatic(next, first));
        expect(said.at(-1)).toMatchObject({ ok: false, failed_at: "repos" });
        expect(said.find((e) => e.stopped !== undefined)).toMatchObject({ repo: when === "push" ? "web" : "api", stopped: { change_request: "closed" } });
        if (webBefore !== null) expect(head(web.origin)).toBe(webBefore);
        expect(forge.writes().slice(writes).filter((call) => call.startsWith("pr ready"))).toEqual([]);
      });

      it("the same when the new work changed no repo", async () => {
        makeRunner();
        const trees = await changedBoth();
        await deliverNow("d1", automatic(trees));
        forge.person("o/web", "close");
        const said = await deliverNow("d2", approve(trees, { web: WEB_PR }));
        expect(said.map((e) => [e.repo, e.ok, e.pr_url])).toEqual([["api", true, API_PR], ["web", true, "https://github.com/o/web/pull/8"], [undefined, true, undefined]]);
      });

      it("a person who approves after new work gets a new change request in the repo whose old one was closed, also when that repo did not change", async () => {
        makeRunner();
        const trees = await changedBoth();
        await deliverNow("d1", automatic(trees));
        const next = await apiAgain(2);
        expect(next.find((t) => t.repo === "web")).toEqual(trees.find((t) => t.repo === "web"));
        forge.person("o/web", "close");
        const said = await deliverNow("d2", approve(next, { web: WEB_PR }));
        expect(said.map((e) => [e.repo, e.ok, e.pr_url])).toEqual([["api", true, API_PR], ["web", true, "https://github.com/o/web/pull/8"], [undefined, true, undefined]]);
        expect(forge.prs("o/web").map((pr) => [pr.state, pr.draft])).toEqual([["CLOSED", false], ["OPEN", false]]);
        // The same command once more finds nothing to do.
        await deliverNow("d3", approve(next, { web: WEB_PR }));
        expect(forge.prs("o/web")).toHaveLength(2);
      });
    });

    it("keeps the change requests as drafts when a push fails after the check, and the next approval pushes only what is missing", async () => {
      makeRunner();
      const trees = await changedBoth();
      // The dry run does not run the hooks of the remote: the check passes and the push is refused.
      const hook = join(web.origin, "hooks", "pre-receive");
      writeFileSync(hook, "#!/usr/bin/env bash\necho 'protected branch' >&2\nexit 1\n");
      chmodSync(hook, 0o755);
      const first = await deliverNow("d1", deliverCommand(trees));
      expect(first).toEqual([
        { type: "delivery.finished", repo: "api", ok: true, branch: "feature/GH-12", commit_sha: head(api.origin), pr_url: API_PR, draft: true },
        { type: "delivery.finished", repo: "web", ok: false, branch: "feature/GH-12", commit_sha: expect.any(String), failed_step: "push", error: expect.stringContaining("pre-receive hook declined") },
        { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_at: "repos", error: expect.stringMatching(/^repo web failed at the step push: .*pre-receive hook declined/) },
      ]);
      expect(refs(web.origin)).toBe("refs/heads/main");
      expect(gh.calls().filter((c) => c[1] === "ready")).toEqual([]);
      const apiPushed = head(api.origin);

      rmSync(hook);
      const before = gh.calls().length;
      const second = await deliverNow("d2", deliverCommand(trees));
      expect(second.at(-1)).toEqual({ type: "delivery.finished", ok: true, branch: "feature/GH-12" });
      expect(head(api.origin)).toBe(apiPushed);
      expect(gitT(web.origin, "rev-parse", "feature/GH-12^{tree}")).toBe(trees[1]?.tree);
      expect(editCalls(before)).toEqual(["pr list --repo=o/web", "pr create --repo=o/web", `pr edit ${API_PR}`, `pr edit ${WEB_PR}`, `pr ready ${API_PR}`, `pr ready ${WEB_PR}`]);
    });

    it("reports a change request that could not be marked ready, closes nothing, and the next approval only marks it ready", async () => {
      makeRunner();
      const trees = await changedBoth();
      gh.set("fail-ready.o_web", "HTTP 403");
      const first = await deliverNow("d1", deliverCommand(trees));
      expect(first.map((e) => [e.repo, e.ok, e.draft])).toEqual([
        ["api", true, undefined],
        ["web", true, true],
        [undefined, false, undefined],
      ]);
      expect(first.at(-1)).toEqual({ type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_at: "ready", error: expect.stringMatching(/^every repo is pushed, but these change requests are still drafts: repo web: .*HTTP 403/) });
      expect(gh.calls().filter((c) => c[0] === "pr").map((c) => c[1])).toEqual(["list", "create", "list", "create", "edit", "edit", "ready", "ready"]);

      gh.set("fail-ready.o_web", null);
      const before = gh.calls().length;
      expect((await deliverNow("d2", deliverCommand(trees))).at(-1)).toEqual({ type: "delivery.finished", ok: true, branch: "feature/GH-12" });
      expect(editCalls(before)).toEqual([`pr ready ${WEB_PR}`]);
    });

    it("always answers with the event for the whole delivery, also when the delivery throws before it returns", async () => {
      makeRunner();
      const trees = await changedBoth();
      deliveryThrow.error = "disk full";
      try {
        expect(await deliverNow("d1", deliverCommand(trees))).toEqual([{ type: "delivery.finished", ok: false, branch: "feature/GH-12", error: "the runner could not finish the delivery: disk full" }]);
      } finally {
        deliveryThrow.error = undefined;
      }
      // The run is not stuck: the same command delivers.
      expect((await deliverNow("d2", deliverCommand(trees))).at(-1)).toEqual({ type: "delivery.finished", ok: true, branch: "feature/GH-12" });
    });

    it("repeats the result of a command after a restart, with the results of the repos of this command only, and does nothing again", async () => {
      let { runner } = makeRunner();
      const again = async (id: string, command: Command): Promise<unknown[]> => {
        await runner.stop();
        ({ runner } = makeRunner());
        return deliverNow(id, command);
      };
      const command = deliverCommand(await changedBoth());
      gh.set("fail-pr.o_web", "HTTP 502");
      const first = await deliverNow("d1", command);
      expect(first).toHaveLength(3);
      gh.set("fail-pr.o_web", null);
      const calls = gh.calls().length;
      expect(await again("d1", command)).toEqual(first);
      deliveryThrow.error = "disk full";
      const second = await deliverNow("d2", command).finally(() => (deliveryThrow.error = undefined));
      expect(second).toHaveLength(1);
      expect(await again("d2", command)).toEqual(second);
      expect(gh.calls().slice(calls).map((c) => [c[1], c.includes("--state=all")])).toEqual([["list", true]]);
      const third = await deliverNow("d3", command);
      expect(third.map((e) => e.ok)).toEqual([true, true, true]);
      const done = gh.calls().length;
      expect(await again("d3", command)).toEqual(third);
      // Each command, the same one too, reads the change requests of both repos, and changes nothing there.
      expect(await deliverNow("d4", command)).toEqual(third);
      expect(gh.calls().slice(done).map((c) => [c[1], c.includes("--state=all")])).toEqual(Array(4).fill(["list", true]));
    });

    it("gives two delivery commands a result each when the second one comes while the first works", async () => {
      makeRunner();
      const command = deliverCommand(await changedBoth());
      await Promise.all(["d1", "d2"].map((id) => hub.command(id, command)));
      await waitFor(() => wholes().length === 2, 20_000);
      expect(wholes()).toMatchObject([{ ok: true, command_id: "d1" }, { ok: true, command_id: "d2" }]);
      expect([creates("o/api"), creates("o/web")]).toEqual([1, 1]);
    });

    it("keeps the link of a change request that a later try could not update, for the other descriptions, the comment and pr.status", async () => {
      const comments: string[] = [];
      const keys: Tracker = {
        name: "keys",
        reads_keys: true,
        label: (ref) => ref.key ?? `#${ref.number}`,
        read: async () => ({ title: "Both", body: "", labels: [] }),
        comment: async (_ref, file) => {
          comments.push(readFileSync(file, "utf8"));
          return null;
        },
      };
      writeFileSync(join(ws, "agent-docs", "workflow.env"), `TRACKER="keys"\n${WORKFLOW_ENV}`);
      makeRunner({ keys });
      const branch = "feature/PROJ-3";
      const wsDir = join(runDir("r1"), "ws");
      // D1: api fails at its change request, web gets one.
      const trees = await changedBoth({ repo: "work", ticket: { key: "PROJ-3" } });
      gh.set("fail-pr.o_api", "HTTP 502");
      const first = await deliverNow("d1", deliverCommand(trees, "PROJ-3"));
      expect(first.map((e) => [e.repo, e.ok, e.pr_url])).toEqual([
        ["api", false, undefined],
        ["web", true, WEB_PR],
        [undefined, false, undefined],
      ]);
      // D2, after request changes: web pushes a new commit, but its description cannot be edited.
      writeFileSync(join(wsDir, "apps", "web", "field.ts"), "web again\n");
      gh.set("fail-edit.o_web", "HTTP 502");
      const second = await deliverNow("d2", deliverCommand(await roundTrees(2), "PROJ-3"));
      expect(second.find((e) => e.repo === "web")).toMatchObject({ ok: false, failed_step: "pr", error: expect.stringContaining("HTTP 502") });
      // D3, after request changes that drop web: api only.
      rmSync(join(wsDir, "apps", "web", "field.ts"));
      const third = await roundTrees(3);
      expect(third.map((t) => t.repo)).toEqual(["api"]);
      gh.set("fail-pr.o_api", null);
      expect((await deliverNow("d3", deliverCommand(third, "PROJ-3"))).at(-1)).toEqual({ type: "delivery.finished", ok: true, branch });
      expect(readFileSync(join(gh.dir, "edited-body.o_api"), "utf8")).toBe(
        `Body of api.\n\n---\n\nThe same change in the other repos of the workspace:\n\nNone.\n\nOpened earlier, not part of this change. Close it by hand.\n\n- web: ${WEB_PR}\n`,
      );

      await hub.command("t1", { type: "ticket.comment", run_id: "r1" });
      await waitFor(() => ofType("r1", "ticket.commented").length === 1);
      expect(ofType("r1", "ticket.commented")[0]).toMatchObject({ ok: true, pr_urls: [API_PR, WEB_PR] });
      expect(comments).toEqual([
        `The change for PROJ-3 is delivered on the branch ${branch} of each repo. Nothing was merged.\n\nChange requests:\n\n- api: [${API_PR}](${API_PR})\n\n` +
          `Opened earlier and no longer part of the change; close it by hand:\n\n- web: [${WEB_PR}](${WEB_PR})\n\nWritten by BRT, run r1.\n`,
      ]);

      gh.set("pr-status.json", JSON.stringify([{ url: WEB_PR, state: "OPEN", isCrossRepository: false, headRepositoryOwner: { login: "o" }, statusCheckRollup: [] }]));
      await hub.command("p1", { type: "pr.status", run_id: "r1", repo: "o/web", branch });
      await waitFor(() => hub.frames.some((f) => f.type === "pr.status"));
      expect(hub.frames.filter((f) => f.type === "pr.status")).toEqual([{ type: "pr.status", run_id: "r1", repo: "o/web", state: "open", checks: "none", url: WEB_PR }]);
    });

    it("leaves a change request of a repo that new work dropped open and names it, and comments once on the ticket with every link", async () => {
      const comments: string[] = [];
      const keys: Tracker = {
        name: "keys",
        reads_keys: true,
        label: (ref) => ref.key ?? `#${ref.number}`,
        read: async () => ({ title: "Both", body: "", labels: [] }),
        comment: async (_ref, file) => {
          comments.push(readFileSync(file, "utf8"));
          return null;
        },
      };
      writeFileSync(join(ws, "agent-docs", "workflow.env"), `TRACKER="keys"\n${WORKFLOW_ENV}`);
      makeRunner({ keys });
      const trees = await changedBoth({ repo: "work", ticket: { key: "PROJ-3" } });
      const branch = "feature/PROJ-3";
      expect((await deliverNow("d1", deliverCommand(trees, "PROJ-3"))).at(-1)).toEqual({ type: "delivery.finished", ok: true, branch });
      const webHead = head(web.origin, branch);
      const firstApi = head(api.origin, branch);

      // New work: the change of web is taken back, api changes again.
      const wsDir = join(runDir("r1"), "ws");
      rmSync(join(wsDir, "apps", "web", "field.ts"));
      writeFileSync(join(wsDir, "api", "more.txt"), "more\n");
      const next = await roundTrees(2);
      expect(next.map((t) => t.repo)).toEqual(["api"]);
      const edits = gh.calls().filter((c) => c[1] === "edit").length;
      const again = await deliverNow("d2", deliverCommand(next, "PROJ-3"));
      expect(again).toEqual([
        { type: "delivery.finished", repo: "api", ok: true, branch, commit_sha: head(api.origin, branch), pr_url: API_PR },
        { type: "delivery.finished", ok: true, branch },
      ]);
      // A fast-forward on the pushed commit; web is not touched.
      expect(gitT(api.origin, "rev-parse", `${branch}^`)).toBe(firstApi);
      expect(head(web.origin, branch)).toBe(webHead);
      const newEdits = gh.calls().filter((c) => c[1] === "edit").slice(edits);
      expect(newEdits.map((c) => c.at(-1))).toEqual([API_PR, API_PR]);
      expect(readFileSync(join(gh.dir, "edited-body.o_api"), "utf8")).toBe(
        `Body of api.\n\n---\n\nThe same change in the other repos of the workspace:\n\nNone.\n\nOpened earlier, not part of this change. Close it by hand.\n\n- web: ${WEB_PR}\n`,
      );

      const commented = () => ofType("r1", "ticket.commented");
      await hub.command("t1", { type: "ticket.comment", run_id: "r1" });
      await waitFor(() => commented().length === 1);
      await hub.command("t2", { type: "ticket.comment", run_id: "r1" });
      await waitFor(() => commented().length === 2);
      expect(commented()).toEqual([
        { type: "ticket.commented", ok: true, tracker: "keys", ticket: "PROJ-3", pr_urls: [API_PR, WEB_PR] },
        { type: "ticket.commented", ok: true, tracker: "keys", ticket: "PROJ-3", pr_urls: [API_PR, WEB_PR] },
      ]);
      expect(comments).toEqual([
        `The change for PROJ-3 is delivered on the branch ${branch} of each repo. Nothing was merged.\n\nChange requests:\n\n- api: [${API_PR}](${API_PR})\n\n` +
          `Opened earlier and no longer part of the change; close it by hand:\n\n- web: [${WEB_PR}](${WEB_PR})\n\nWritten by BRT, run r1.\n`,
      ]);
    });
  });
});
