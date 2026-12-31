import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Command } from "@brt/protocol";
import { gitT, waitFor } from "../testing/test-support.ts";
import { gh, hub, makeRunner, ofType, repo, root, throughRoundOne, ticketStart, useTicketFixture, clonePath } from "../testing/ticket-test-support.ts";

// What the runner itself refuses or says about a push before the approval, whatever the server asked for.

const BRANCH = "feature/GH-12";
const onRemote = (): string => gitT(repo.origin, "for-each-ref", "--format=%(objectname)", `refs/heads/${BRANCH}`);
const command = (tree: string): Command => ({ type: "run.push_branch", run_id: "r1", commit_title: "feat(GH-12): add ok file", trees: [{ tree }] });

async function pushed(n: number, tree: string) {
  const before = ofType("r1", "branch.pushed").length;
  await hub.command(`r1:push:${n}`, command(tree));
  await waitFor(() => ofType("r1", "branch.pushed").length > before);
  return ofType("r1", "branch.pushed").at(-1);
}

// As throughRoundOne, for a run.start with these fields.
async function roundOne(over: Parameters<typeof ticketStart>[1]): Promise<string> {
  await hub.command("c1", ticketStart("r1", over));
  await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
  await waitFor(() => ofType("r1", "gates.finished").length === 1);
  writeFileSync(join(clonePath("r1"), "ok.txt"), "ok\n");
  await hub.command("c3", { type: "gates.run", run_id: "r1", round: 1 });
  await waitFor(() => ofType("r1", "gates.finished").length === 2);
  return ofType("r1", "diff.captured")[0]?.tree as string;
}

describe("the push of the run branch on the runner", () => {
  useTicketFixture();

  it("pushes nothing of a run that started from the local copy: its base can hold commits that no diff shows", async () => {
    gitT(repo.source, "remote", "set-url", "origin", join(root, "gone.git"));
    makeRunner();
    const tree = await roundOne({ allow_unfetched_base: true });
    expect(await pushed(1, tree)).toMatchObject({ ok: false, repos: [{ error: expect.stringContaining("local copy") }] });
    expect(onRemote()).toBe("");
  });

  it("does not bring back a branch that the run continued and somebody deleted", async () => {
    gitT(repo.origin, "update-ref", `refs/heads/${BRANCH}`, gitT(repo.origin, "commit-tree", "-p", repo.base_sha, "-m", "earlier", `${repo.base_sha}^{tree}`));
    makeRunner();
    const tree = await roundOne({ from_remote_branch: true });
    gitT(repo.origin, "update-ref", "-d", `refs/heads/${BRANCH}`);
    expect(await pushed(1, tree)).toMatchObject({ ok: false, repos: [{ error: expect.stringContaining("is no longer on the remote") }] });
    expect(onRemote()).toBe("");
  });

  it("writes the body of the commit below its title", async () => {
    makeRunner();
    const tree = await throughRoundOne();
    await hub.command("r1:push:1", { ...command(tree), commit_body: "add ok file for everybody" } as Command);
    await waitFor(() => ofType("r1", "branch.pushed").length === 1);
    expect(gitT(repo.origin, "log", "-1", "--format=%B", BRANCH).trim()).toBe("feat(GH-12): add ok file\n\nadd ok file for everybody");
  });

  it("refuses an older push number and says which it has seen, so a restored server counts from there", async () => {
    makeRunner();
    const tree = await throughRoundOne();
    expect(await pushed(3, tree)).toMatchObject({ ok: true });
    const at = onRemote();
    expect(await pushed(1, tree)).toMatchObject({ ok: false, last_attempt: 3 });
    expect(await pushed(4, tree)).toMatchObject({ ok: true });
    expect(onRemote()).toBe(at);
    expect(gh.calls().filter((call) => call.includes("create"))).toEqual([]);
  });

  it("a hook that prints one word of 1 MB does not hold up the runner, and no part of a token at the cut stays", { timeout: 60_000 }, async () => {
    const hook = join(repo.origin, "hooks", "pre-receive");
    const token = `ghp_${"a".repeat(36)}`;
    writeFileSync(hook, `#!/bin/sh\necho "$(head -c 3980 /dev/zero | tr '\\0' ' ' | sed 's/  /b /g')${token}" >&2\nhead -c 1000000 /dev/zero | tr '\\0' 'a' >&2\nexit 1\n`);
    chmodSync(hook, 0o755);
    makeRunner();
    const tree = await throughRoundOne();
    const before = Date.now();
    const error = (await pushed(1, tree))?.repos[0]?.error ?? "";
    expect(Date.now() - before).toBeLessThan(20_000);
    expect(error).toContain("Text of the remote:");
    expect(error).not.toContain("ghp_");
    expect(error.length).toBeLessThanOrEqual(2_000);
  });

  it("says what the hook of the remote printed, marked as its text and without the token in it", async () => {
    const hook = join(repo.origin, "hooks", "pre-receive");
    const token = `ghp_${"a".repeat(36)}`;
    writeFileSync(hook, `#!/bin/sh\necho 'GL-001: the branch name needs a team prefix (fetch first) ${token}' >&2\nexit 1\n`);
    chmodSync(hook, 0o755);
    makeRunner();
    const tree = await throughRoundOne();
    const answer = await pushed(1, tree);
    const error = answer?.repos[0]?.error ?? "";
    expect(error).toContain("Text of the remote: \"GL-001: the branch name needs a team prefix");
    expect(error).not.toContain(token);
    // The words of the remote do not make this a branch that moved.
    expect(error).not.toContain("has commits that the run does not have");
  });
});
