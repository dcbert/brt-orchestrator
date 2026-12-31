import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import type * as Fs from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { EvidencePack, Run } from "@brt/protocol";
import { gitT, waitFor } from "../testing/test-support.ts";
import { useJoined, start, events, settled, REPOS, type Joined } from "../testing/test-support-joined-delivery.ts";

// A person has the run branch pushed to try the change, and decides about the run afterwards.

vi.mock("node:fs", async (importOriginal) => (await import("../testing/test-support-disk.ts")).watched(await importOriginal<typeof Fs>()));

// workspace.ts reads the git environment when it is loaded, so the ssh of the local forge must be named before.
const top = await vi.hoisted(async () => (await import("../testing/test-support-ssh.ts")).joinedSsh());

const BRANCH = "feature/GH-12";

describe("push before the approval, server and runner together", { timeout: 90_000 }, () => {
  const { setUp } = useJoined(top);

  async function waiting(target: { workspace?: "shop" } = {}) {
    const joined = await setUp();
    // With automatic delivery stopped, a run waits for a person.
    await joined.call("POST", "/api/auto-delivery/stop", {});
    const gates = Object.fromEntries(REPOS.map((repo) => [repo, { start: `serve ${repo}`, gates: [{ id: "test", cmd: "test -f README.md" }] }]));
    writeFileSync(join(joined.ws, "agent-docs", "gates.json"), JSON.stringify(gates));
    const id = await start(joined, target);
    expect((await settled(joined, id)).state).toBe("to_evaluate");
    const names = target.workspace === undefined ? ["api"] : REPOS;
    const origin = (repo: string): string => (joined.clones[REPOS.indexOf(repo)] as { origin: string }).origin;
    const remote = (repo: string, what = ""): string => gitT(origin(repo), "rev-parse", `${BRANCH}${what}`);
    const onRemote = (repo: string): boolean => gitT(origin(repo), "for-each-ref", `refs/heads/${BRANCH}`) !== "";
    const remoteTrees = (): string[] => names.map((repo) => remote(repo, "^{tree}"));
    const run = (): Run => joined.server.orchestrator.store.getRun(id) as Run;
    const pack = () => joined.call<EvidencePack>("GET", `/api/runs/${id}/evidence`);
    const seen = async (): Promise<{ body: object; trees: string[] }> => {
      const { latest, tree, trees } = await pack();
      const change = target.workspace === undefined ? { tree: tree as string } : { trees };
      return { body: { round: latest?.round, ...change }, trees: target.workspace === undefined ? [tree as string] : (trees ?? []).map((t) => t.tree) };
    };
    const results = () => events(joined, id).filter((e) => e.type === "branch.pushed");
    const answer = async (n: number) => {
      await waitFor(() => results().length >= n, 60_000);
      return results()[n - 1] as ReturnType<typeof results>[number];
    };
    const push = async () => {
      const n = results().length;
      await joined.call("POST", `/api/runs/${id}/push-branch`, (await seen()).body);
      return answer(n + 1);
    };
    const evaluate = async (decision: "approve" | "request_changes" | "discard") => {
      const { tree, trees } = await pack();
      const change = decision !== "approve" ? {} : target.workspace === undefined ? { tree } : { trees };
      await joined.call("POST", `/api/runs/${id}/evaluate`, { decision, override: false, ...(decision === "request_changes" ? { text: "Rename it." } : {}), ...change });
    };
    const rework = async () => {
      const before = events(joined, id).length;
      await evaluate("request_changes");
      await waitFor(() => events(joined, id).slice(before).some((e) => e.type === "review.parsed") && run().state === "to_evaluate", 60_000);
    };
    const prs = () => names.map((repo) => joined.forge.prs(`o/${repo}`).length);
    return { joined: joined as Joined, id, run, pack, seen, push, answer, results, evaluate, rework, names, origin, remote, onRemote, remoteTrees, prs };
  }

  it.each([["a run on one repo", {}], ["a workspace run", { workspace: "shop" }]] as const)("%s: push, request changes, push again, approve", async (_what, target) => {
    const { seen, push, run, pack, rework, evaluate, joined, id, names, remote, remoteTrees, prs } = await waiting(target);
    const first = await seen();
    const start = (repo: string) => ({ ...(names.length === 1 ? {} : { repo }), setup: [], start: `serve ${repo}` });
    expect((await pack()).try_commands).toEqual(names.map(start));
    expect(await push()).toMatchObject({ ok: true });
    expect(remoteTrees()).toEqual(first.trees);
    expect(prs()).toEqual(names.map(() => 0));
    expect(run().state).toBe("to_evaluate");
    const commits = names.map((repo) => remote(repo));
    expect((await pack()).branch_push?.pushed.map((p) => p.commit_sha)).toEqual(commits);
    expect((await pack()).branch_push?.old).toBeUndefined();

    await rework();
    const second = await seen();
    expect(second.trees).not.toEqual(first.trees);
    expect((await pack()).branch_push?.old).toBe(true);
    expect(remoteTrees()).toEqual(first.trees);
    expect(await push()).toMatchObject({ ok: true });
    expect(remoteTrees()).toEqual(second.trees);
    expect(names.map((repo) => remote(repo, "^"))).toEqual(commits);

    const pushed = names.map((repo) => remote(repo));
    await evaluate("approve");
    await waitFor(() => run().state === "delivered", 60_000);
    expect(names.map((repo) => remote(repo))).toEqual(pushed);
    expect(remoteTrees()).toEqual(second.trees);
    expect(prs()).toEqual(names.map(() => 1));
    const finished = events(joined, id).flatMap((e) => (e.type === "delivery.finished" && e.ok && e.commit_sha !== undefined ? [e.commit_sha] : []));
    expect(finished).toEqual(pushed);
  });

  it("an approval of a newer version than the pushed one leaves nothing that calls the branch old", async () => {
    const { push, rework, evaluate, run, pack, remote } = await waiting();
    await push();
    await rework();
    await evaluate("approve");
    await waitFor(() => run().state === "delivered", 60_000);
    const shown = (await pack()).branch_push;
    expect(shown?.old).toBeUndefined();
    expect(shown?.pushed.map((p) => p.commit_sha)).toEqual([remote("api")]);
  });

  it("a workspace push that one repo refused names that repo as missing, and the delivery clears it", async () => {
    const { push, evaluate, run, pack, origin, onRemote } = await waiting({ workspace: "shop" });
    const hook = join(origin("web"), "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'web is closed today' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    expect(await push()).toMatchObject({ ok: false });
    expect([onRemote("api"), onRemote("web"), onRemote("docs")]).toEqual([true, false, true]);
    const partial = (await pack()).branch_push;
    expect(partial).toMatchObject({ missing: ["web"], error: expect.stringContaining("Text of the remote: \"web is closed today\"") });
    expect(partial?.old).toBeUndefined();
    rmSync(hook);
    await evaluate("approve");
    await waitFor(() => run().state === "delivered", 60_000);
    const done = (await pack()).branch_push;
    expect([done?.pushed.length, done?.old, done?.missing, done?.error]).toEqual([3, undefined, undefined, undefined]);
  });

  it("a discard after a push leaves the branch on the remote and opens no change request", async () => {
    const { push, evaluate, run, remoteTrees, seen, prs } = await waiting();
    const first = await seen();
    await push();
    await evaluate("discard");
    await waitFor(() => run().state === "discarded", 30_000);
    expect(remoteTrees()).toEqual(first.trees);
    expect(prs()).toEqual([0]);
  });

  it("a push the remote refuses says why, keeps the run waiting and can be tried again; a deleted branch is made again", async () => {
    const { push, pack, run, origin, onRemote, remoteTrees, seen } = await waiting();
    const hook = join(origin("api"), "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'no branches today' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    expect(await push()).toMatchObject({ ok: false, repos: [{ ok: false, error: expect.stringContaining("pre-receive hook declined") }] });
    expect(run().state).toBe("to_evaluate");
    expect((await pack()).branch_push).toMatchObject({ pushed: [], error: expect.stringContaining("pre-receive hook declined") });
    expect(onRemote("api")).toBe(false);
    rmSync(hook);
    expect(await push()).toMatchObject({ ok: true });
    gitT(origin("api"), "update-ref", "-d", `refs/heads/${BRANCH}`);
    expect(await push()).toMatchObject({ ok: true });
    expect(remoteTrees()).toEqual((await seen()).trees);
  });

  it("somebody committed on the pushed branch: no later push or delivery overwrites it", async () => {
    const { push, rework, evaluate, run, origin, remote, prs } = await waiting();
    await push();
    const theirs = gitT(origin("api"), "commit-tree", "-p", remote("api"), "-m", "by hand", remote("api", "^{tree}"));
    gitT(origin("api"), "update-ref", `refs/heads/${BRANCH}`, theirs);
    await rework();
    expect(await push()).toMatchObject({ ok: false });
    expect(remote("api")).toBe(theirs);
    await evaluate("approve");
    await waitFor(() => run().state === "needs_attention", 60_000);
    expect(remote("api")).toBe(theirs);
    expect(prs()).toEqual([0]);
  });

  it("nothing is pushed while the branch has an open change request", async () => {
    const { push, joined, onRemote } = await waiting();
    const open = { number: 1, url: "https://github.com/o/api/pull/1", state: "OPEN", head: BRANCH, base: "main", draft: false, title: "t", body: "" };
    writeFileSync(join(joined.forge.dir, "prs", "o_api"), JSON.stringify([open]));
    expect(await push()).toMatchObject({ ok: false, repos: [{ error: expect.stringContaining("open change request") }] });
    expect(onRemote("api")).toBe(false);
  });

  it("the runner restarts while the push is at its end: the push is reported once and the approval adds no commit", async () => {
    const { joined, id, seen, answer, results, evaluate, run, remote, remoteTrees } = await waiting();
    const first = await seen();
    await joined.call("POST", `/api/runs/${id}/push-branch`, first.body);
    await joined.endsInPush(0);
    expect(await answer(1)).toMatchObject({ ok: true });
    expect(results()).toHaveLength(1);
    expect(remoteTrees()).toEqual(first.trees);
    const pushed = remote("api");
    await evaluate("approve");
    await waitFor(() => run().state === "delivered", 60_000);
    expect(remote("api")).toBe(pushed);
  });

  it("while a push is at work a second push and a request for changes are refused, and an approval is taken and runs after it", async () => {
    const { joined, id, seen, answer, evaluate, run, origin, remote, remoteTrees, prs } = await waiting();
    const hook = join(origin("api"), "hooks", "post-receive");
    const [at, go] = [join(joined.ws, "at"), join(joined.ws, "go")];
    writeFileSync(hook, `#!/bin/sh\ntouch '${at}'\nwhile [ ! -e '${go}' ]; do sleep 0.05; done\n`);
    chmodSync(hook, 0o755);
    const first = await seen();
    await joined.call("POST", `/api/runs/${id}/push-branch`, first.body);
    await waitFor(() => existsSync(at), 60_000);
    await expect(joined.call("POST", `/api/runs/${id}/push-branch`, first.body)).rejects.toThrow(/409/);
    await expect(evaluate("request_changes")).rejects.toThrow(/409/);
    await evaluate("approve");
    writeFileSync(go, "");
    expect(await answer(1)).toMatchObject({ ok: true });
    await waitFor(() => run().state === "delivered", 60_000);
    rmSync(hook);
    expect(remoteTrees()).toEqual(first.trees);
    expect(remote("api", "^")).toBe(gitT(origin("api"), "rev-parse", "main"));
    expect(prs()).toEqual([1]);
  });

  it("a request with a round or tree that is not the last capture pushes nothing", async () => {
    const { joined, id, seen, onRemote } = await waiting();
    const { body, trees } = await seen();
    for (const stale of [{ ...body, round: 7 }, { ...body, tree: "0".repeat((trees[0] as string).length) }]) {
      await expect(joined.call("POST", `/api/runs/${id}/push-branch`, stale)).rejects.toThrow(/409.*newer change/);
    }
    expect(onRemote("api")).toBe(false);
    expect(events(joined, id).filter((e) => e.type === "branch.push_requested")).toEqual([]);
  });
});
