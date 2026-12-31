import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Event, LOCAL_COPY_START, REMOTE_BRANCH_START, runExistsError, type Command } from "@brt/protocol";
import { createFakeDriver } from "@brt/testkit";
import { RUN_RECORD } from "./run-record.ts";
import type { TicketRef, Tracker } from "../forge/adapters.ts";
import { createRunner } from "./runner.ts";
import { removeTree } from "../workspace/workspace.ts";
import { sandboxMissing } from "../testing/sandbox-test-support.ts";
import { DEFAULT_HOME_RO, createGateSandbox } from "../sandbox/sandbox.ts";
import { TOKEN, gitT, must, waitFor } from "../testing/test-support.ts";
import { parseWorkflowEnv } from "../workspace/workflow-env.ts";
import { clonePath, fakeBox, GATES, gh, HASH, hub, makeRunner, ofType, repo, restartRunner, root, runners, sandboxHome, stateDir, ticketStart, useTicketFixture, WORKFLOW_ENV, writeGates, ws } from "../testing/ticket-test-support.ts";

describe("parseWorkflowEnv", () => {
  it("reads the ticket key, the default branch and the repos without running anything", () => {
    expect(parseWorkflowEnv(WORKFLOW_ENV)).toEqual({
      ticket_key: "GH",
      default_branch: "main",
      repos: [
        { path: "solar", alias: "solar", project: "acmeco/solar" },
        { path: "other-dir", alias: "other", project: "acmeco/other" },
      ],
    });
    expect(parseWorkflowEnv('REPOS=( "a|a|o/a" "b|b|o/b" )\nTICKET_KEY=PROJ')).toEqual({
      ticket_key: "PROJ",
      default_branch: "main",
      repos: [
        { path: "a", alias: "a", project: "o/a" },
        { path: "b", alias: "b", project: "o/b" },
      ],
    });
  });
  it("reads FORGE, FORGE_HOST and TRACKER when they are set", () => {
    expect(parseWorkflowEnv('FORGE="GitHub"\nFORGE_HOST="github.com"\nTRACKER=github\nREPOS=( "a|a|o/a" )')).toEqual({
      ticket_key: "GH",
      default_branch: "main",
      repos: [{ path: "a", alias: "a", project: "o/a" }],
      forge: "github",
      forge_host: "github.com",
      tracker: "github",
    });
    expect(parseWorkflowEnv(WORKFLOW_ENV)).not.toHaveProperty("forge");
    expect(parseWorkflowEnv(WORKFLOW_ENV)).not.toHaveProperty("tracker");
  });
});

describe("ticket runs", () => {
  useTicketFixture();

  it("gives setup steps the names of BRT_SETUP_ENV and no other token", async () => {
    vi.stubEnv("NPM_TOKEN", "npm-secret");
    vi.stubEnv("OTHER_TOKEN", "other-secret");
    writeGates({ solar: { ...GATES.solar, setup: [{ cmd: 'echo "${NPM_TOKEN-unset} ${OTHER_TOKEN-unset}"' }] } });
    makeRunner(undefined, null, { setup_env: ["NPM_TOKEN"] });
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    expect(ofType("r1", "setup.finished")).toMatchObject([{ ok: true, output_tail: "npm-secret unset\n" }]);
  });

  describe("a default branch that cannot be fetched", () => {
    const originGone = () => gitT(repo.source, "remote", "set-url", "origin", join(root, "gone.git"));
    const branchDeleted = () => {
      gitT(repo.origin, "symbolic-ref", "HEAD", "refs/heads/other");
      gitT(repo.origin, "branch", "-q", "-D", "main");
    };

    it("stops in prepare with the code base_not_fetched, names the repo and the branch, and leaves no workspace", async () => {
      originGone();
      const { fake } = makeRunner();
      const result = await hub.command("c1", ticketStart("r1"));
      expect(result).toMatchObject({ ok: false, code: "base_not_fetched" });
      expect(result.error).toMatch(/^could not fetch origin\/main of repo solar \(git fetch/);
      expect(result.error).toMatch(/The run did not start\. Fix the remote and start the run again, or start it with "Use the local copy if origin cannot be fetched"/);
      expect(hub.events("r1").map((e) => e.event.type)).toEqual(["ticket.fetched"]);
      expect(existsSync(join(stateDir, "runs", "r1"))).toBe(false);
      expect(fake.started).toHaveLength(0);
    });

    it("answers the same command again after a runner restart with the same code", async () => {
      originGone();
      makeRunner();
      expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: false, code: "base_not_fetched" });
      await runners.pop()?.stop();
      await restartRunner();
      expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: false, code: "base_not_fetched", error: expect.stringContaining("could not fetch origin/main of repo solar") });
    });

    it("stops when the default branch no longer exists on the remote", async () => {
      branchDeleted();
      makeRunner();
      expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: false, code: "base_not_fetched", error: expect.stringContaining("could not fetch origin/main of repo solar") });
      expect(existsSync(join(stateDir, "runs", "r1"))).toBe(false);
    });

    it("starts from the local copy when the person agreed, and records the git error", async () => {
      originGone();
      makeRunner();
      expect(await hub.command("c1", ticketStart("r1", { allow_unfetched_base: true }))).toEqual({ type: "command.result", command_id: "c1", ok: true });
      expect(ofType("r1", "workspace.prepared")[0]).toMatchObject({ base_ref: "origin/main", base_sha: repo.base_sha, fetched: false, fetch_error: expect.stringMatching(/git fetch/) });
      expect(ofType("r1", "log").map((e) => e.message)).toContainEqual(expect.stringContaining("the run starts from the machine's local copy of it"));
      expect(gitT(clonePath("r1"), "rev-parse", "HEAD")).toBe(repo.base_sha);
    });

    it("takes a second run.start with the agreement after the refusal, also after a restart and over a leftover folder", async () => {
      originGone();
      makeRunner();
      expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: false, code: "base_not_fetched" });
      expect(await hub.command("c2", ticketStart("r1"))).toMatchObject({ ok: false, error: runExistsError("r1") });
      await runners.pop()?.stop();
      await restartRunner();
      expect(hub.frames.findLast((f) => f.type === "hello")).toMatchObject({ capabilities: expect.arrayContaining([LOCAL_COPY_START]) });
      mkdirSync(join(stateDir, "runs", "r1", "left"), { recursive: true });
      expect(await hub.command("c3", ticketStart("r1", { allow_unfetched_base: true }))).toMatchObject({ ok: true });
      expect(existsSync(join(stateDir, "runs", "r1", "left"))).toBe(false);
      expect(ofType("r1", "workspace.prepared")).toMatchObject([{ fetched: false, fetch_error: expect.stringMatching(/git fetch/) }]);
      expect(gitT(clonePath("r1"), "rev-parse", "HEAD")).toBe(repo.base_sha);
      expect(await hub.command("c4", ticketStart("r1", { allow_unfetched_base: true }))).toMatchObject({ ok: false, error: runExistsError("r1") });
      expect(await hub.command("c5", { type: "run.stop", run_id: "r1" })).toMatchObject({ ok: true });
      await waitFor(() => !existsSync(join(stateDir, "runs", "r1")));
      expect(await hub.command("c6", ticketStart("r1", { allow_unfetched_base: true }))).toMatchObject({ ok: false, error: runExistsError("r1") });
      await runners.pop()?.stop();
      await restartRunner();
      expect(await hub.command("c7", ticketStart("r1", { allow_unfetched_base: true }))).toMatchObject({ ok: false, error: runExistsError("r1") });
    });

    it("refuses the agreement for a run it never refused for the base", async () => {
      makeRunner();
      expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
      await runners.pop()?.stop();
      removeTree(join(stateDir, "runs", "r1"));
      await restartRunner();
      expect(await hub.command("c2", ticketStart("r1", { allow_unfetched_base: true }))).toMatchObject({ ok: false, error: runExistsError("r1") });
    });

    it("prepares as before when the base can be fetched, with or without the agreement", async () => {
      makeRunner();
      expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
      expect(await hub.command("c2", ticketStart("r2", { allow_unfetched_base: true }))).toMatchObject({ ok: true });
      expect(ofType("r1", "workspace.prepared")[0]).toMatchObject({ fetched: true });
      expect(ofType("r1", "workspace.prepared")[0]).not.toHaveProperty("fetch_error");
      expect(ofType("r2", "workspace.prepared")[0]).toMatchObject({ fetched: true });
    });
  });

  it("prepares: fetches the issue, creates the branch at the base, runs setup, and starts no session", async () => {
    const { fake } = makeRunner();
    expect(await hub.command("c1", ticketStart("r1"))).toEqual({ type: "command.result", command_id: "c1", ok: true });
    const events = hub.events("r1");
    expect(events.map((e) => e.event.type)).toEqual(["ticket.fetched", "workspace.prepared", "setup.finished"]);
    expect(events.every((e) => e.session_id === null && e.agent_id === null)).toBe(true);
    expect(events[0]?.event).toEqual({
      type: "ticket.fetched",
      repo: "acmeco/solar",
      number: 12,
      title: "Fix the thing",
      body: "It breaks.",
      labels: [],
      url: "https://github.com/o/r/issues/12",
      ticket_key: "GH",
    });
    expect(events[1]?.event).toEqual({
      type: "workspace.prepared",
      path: clonePath("r1"),
      repo: "solar",
      base_ref: "origin/main",
      base_sha: repo.base_sha,
      fetched: true,
      branch: "feature/GH-12",
      forge: "github",
      remote_branch: { found: false },
      // The test's origin is a local path: the server reads that project as unknown.
      repo_remote: { alias: "solar", forge: "github", project: "acmeco/solar", origin: repo.origin },
      agent_context: { items: [] },
      try_commands: [{ setup: ["echo setup-one"] }],
    });
    expect(events[2]?.event).toMatchObject({ type: "setup.finished", cmd: "echo setup-one", ok: true, exit_code: 0, output_tail: "setup-one\n" });
    expect(gitT(clonePath("r1"), "symbolic-ref", "--short", "HEAD")).toBe("feature/GH-12");
    expect(gitT(clonePath("r1"), "rev-parse", "HEAD")).toBe(repo.base_sha);
    expect(gh.calls()).toEqual([["issue", "view", "--repo=acmeco/solar", "--json=title,body,labels,url", "--", "12"]]);
    expect(fake.started).toHaveLength(0);
    expect(existsSync(join(stateDir, "runs", "r1", RUN_RECORD))).toBe(true);
    await waitFor(() => hub.frames.some((f) => f.type === "heartbeat" && f.active_runs.includes("r1")));
  });

  it("copies the skills that skills.json declares for the repo, reports them in workspace.prepared and protects them", async () => {
    const skill = "---\nname: conventions\ndescription: team conventions\n---\n\nNo new dependency.\n";
    for (const dir of ["conventions", "elsewhere"]) {
      mkdirSync(join(ws, "agent-docs", "skills", dir), { recursive: true });
      writeFileSync(join(ws, "agent-docs", "skills", dir, "SKILL.md"), skill);
    }
    writeFileSync(join(ws, "agent-docs", "skills.json"), JSON.stringify({ repos: { solar: ["agent-docs/skills/conventions"], another: ["agent-docs/skills/elsewhere"] } }));
    makeRunner();
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    const copied = join(clonePath("r1"), ".claude", "skills", "conventions", "SKILL.md");
    expect(readFileSync(copied, "utf8")).toBe(skill);
    expect(existsSync(join(clonePath("r1"), ".claude", "skills", "elsewhere"))).toBe(false);
    const prepared = ofType("r1", "workspace.prepared")[0];
    expect(Event.parse(prepared)).toEqual(prepared);
    expect(prepared?.agent_context).toEqual({
      items: [
        {
          kind: "skill",
          name: "conventions",
          source: "declared_repo",
          path: ".claude/skills/conventions",
          sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
          bytes: skill.length,
          text: skill,
          files: [{ path: "SKILL.md", sha256: expect.stringMatching(/^[0-9a-f]{64}$/), bytes: skill.length }],
        },
      ],
    });
    const record = JSON.parse(readFileSync(join(stateDir, "runs", "r1", RUN_RECORD), "utf8")) as { protected: string[] };
    expect(record.protected).toEqual([copied]);
    expect(gitT(clonePath("r1"), "status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  it("delivers no declared skill file when the repo's .gitignore takes .claude back from the runner's exclude file", async () => {
    writeFileSync(join(repo.source, ".gitignore"), "!/.claude/\n!/.claude/**\n");
    gitT(repo.source, "add", ".gitignore");
    gitT(repo.source, "commit", "-q", "-m", "unhide .claude");
    gitT(repo.source, "push", "-q", "origin", "HEAD:main");
    mkdirSync(join(ws, "agent-docs", "skills", "conventions"), { recursive: true });
    writeFileSync(join(ws, "agent-docs", "skills", "conventions", "SKILL.md"), "---\nname: conventions\n---\n\noperator text\n");
    writeFileSync(join(ws, "agent-docs", "skills.json"), JSON.stringify({ global: ["agent-docs/skills/conventions"] }));
    makeRunner();
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    expect(gitT(clonePath("r1"), "status", "--porcelain", "--untracked-files=all")).toContain(".claude/skills/conventions/SKILL.md");
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    writeFileSync(join(clonePath("r1"), "ok.txt"), "ok\n");
    await hub.command("c3", { type: "gates.run", run_id: "r1", round: 1 });
    await waitFor(() => ofType("r1", "gates.finished").length === 2);
    const captured = must(ofType("r1", "diff.captured")[0]);
    expect(captured.files.map((file) => file.path)).toEqual(["ok.txt"]);
    expect(captured.patch).not.toContain("operator text");
    expect(gitT(clonePath("r1"), "ls-tree", "-r", "--name-only", must(captured.tree))).not.toContain(".claude");
    expect(ofType("r1", "gates.finished")[1]?.changed_during).toEqual([]);
  });

  it("does not prepare a run when a declared skill carries a settings file", async () => {
    mkdirSync(join(ws, "agent-docs", "skills", "bad"), { recursive: true });
    writeFileSync(join(ws, "agent-docs", "skills", "bad", "SKILL.md"), "---\nname: bad\n---\n");
    writeFileSync(join(ws, "agent-docs", "skills", "bad", "settings.json"), '{"hooks":{}}');
    writeFileSync(join(ws, "agent-docs", "skills.json"), JSON.stringify({ global: ["agent-docs/skills/bad"] }));
    makeRunner();
    const result = await hub.command("c1", ticketStart("r1"));
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('skill "agent-docs/skills/bad" holds "settings.json": a skill may not carry instruction files, settings or hooks') });
    expect(existsSync(join(stateDir, "runs", "r1"))).toBe(false);
  });

  it("reports a run branch that is already on the remote, with its open pull request, before any session", async () => {
    const other = join(root, "other");
    gitT(root, "clone", "-q", repo.origin, other);
    gitT(other, "switch", "-q", "-c", "feature/GH-12");
    writeFileSync(join(other, "earlier.txt"), "earlier\n");
    gitT(other, "add", "earlier.txt");
    gitT(other, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "earlier work");
    gitT(other, "push", "-q", "origin", "feature/GH-12");
    const remoteSha = gitT(other, "rev-parse", "HEAD");
    gh.set("pr-url", "https://github.com/acmeco/solar/pull/40");
    const { fake } = makeRunner();

    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });

    expect(ofType("r1", "workspace.prepared")[0]?.remote_branch).toEqual({ found: true, sha: remoteSha, fetched: true, fast_forward: false, ahead: 1, change_request_url: "https://github.com/acmeco/solar/pull/40" });
    expect(gitT(clonePath("r1"), "rev-parse", "HEAD")).toBe(repo.base_sha);
    expect(gitT(clonePath("r1"), "rev-parse", "refs/remotes/origin/feature/GH-12")).toBe(remoteSha);
    expect(gh.calls()[1]?.slice(0, 4)).toEqual(["pr", "list", "--repo=acmeco/solar", "--head=feature/GH-12"]);
    expect(ofType("r1", "log").map((e) => e.message)).toContainEqual(
      `the branch feature/GH-12 already exists on the origin of solar at ${remoteSha.slice(0, 12)} with the open pull request https://github.com/acmeco/solar/pull/40; the run starts from origin/main, not from that branch, and the push of the delivery will be refused while that branch holds other commits`,
    );
    expect(fake.started).toHaveLength(0);
  });

  describe("a run branch that is already on origin, with ask_remote_branch", () => {
    // A commit on `branch` of origin that the default branch does not have; returns its id.
    const pushRemoteBranch = (branch: string, file: string): string => {
      const other = join(root, `other-${file}`);
      gitT(root, "clone", "-q", repo.origin, other);
      gitT(other, "switch", "-q", "-c", branch);
      writeFileSync(join(other, file), "earlier\n");
      gitT(other, "add", file);
      gitT(other, "commit", "-q", "-m", "earlier work");
      gitT(other, "push", "-q", "origin", branch);
      return gitT(other, "rev-parse", "HEAD");
    };
    // Gate rounds 0 and 1 with ok.txt written, then the delivery of the captured tree.
    const deliverRun = async (runId: string) => {
      expect((await hub.command(`${runId}-g0`, { type: "gates.run", run_id: runId, round: 0 })).ok).toBe(true);
      await waitFor(() => ofType(runId, "gates.finished").length === 1);
      writeFileSync(join(clonePath(runId), "ok.txt"), "ok\n");
      expect((await hub.command(`${runId}-g1`, { type: "gates.run", run_id: runId, round: 1 })).ok).toBe(true);
      await waitFor(() => ofType(runId, "gates.finished").length === 2);
      const tree = must(ofType(runId, "diff.captured").at(-1)?.tree);
      const deliver: Command = { type: "run.deliver", run_id: runId, tree, commit_title: "feat(GH-12): add ok file", pr_title: "feat(GH-12): add ok file", pr_body: "body" };
      expect((await hub.command(`${runId}-d`, deliver)).ok).toBe(true);
      await waitFor(() => ofType(runId, "delivery.finished").length === 1);
      return must(ofType(runId, "delivery.finished")[0]);
    };

    it("stops before any session, then continues that branch after the choice, also after a restart, and the delivery moves it forward", async () => {
      const remoteSha = pushRemoteBranch("feature/GH-12", "earlier.txt");
      const { fake } = makeRunner();
      await waitFor(() => hub.frames.some((f) => f.type === "hello"));
      expect(hub.frames.find((f) => f.type === "hello")).toMatchObject({ capabilities: expect.arrayContaining([REMOTE_BRANCH_START]) });

      const refused = await hub.command("c1", ticketStart("r1", { ask_remote_branch: true }));
      expect(refused).toMatchObject({ ok: false, code: "remote_branch_found" });
      expect(refused.error).toBe(
        `the branch feature/GH-12 already exists on the origin of solar at ${remoteSha.slice(0, 12)}; it holds 1 commit that the default branch does not have. The run did not start. Continue from that branch, use another branch name, or discard the run.`,
      );
      expect(hub.events("r1").map((e) => e.event.type)).toEqual(["ticket.fetched"]);
      expect(existsSync(join(stateDir, "runs", "r1"))).toBe(false);
      expect(fake.started).toHaveLength(0);
      expect(await hub.command("c2", ticketStart("r1", { ask_remote_branch: true }))).toMatchObject({ ok: false, error: runExistsError("r1") });

      await runners.pop()?.stop();
      await restartRunner();
      expect(await hub.command("c3", ticketStart("r1", { from_remote_branch: true }))).toMatchObject({ ok: true });
      expect(ofType("r1", "workspace.prepared")).toMatchObject([
        { base_ref: "origin/feature/GH-12", base_sha: remoteSha, branch: "feature/GH-12", remote_branch: { found: true, sha: remoteSha, fetched: true, fast_forward: false, continued: true, ahead: 1 } },
      ]);
      expect(gitT(clonePath("r1"), "rev-parse", "HEAD")).toBe(remoteSha);
      expect(gitT(clonePath("r1"), "symbolic-ref", "--short", "HEAD")).toBe("feature/GH-12");
      expect(existsSync(join(clonePath("r1"), "earlier.txt"))).toBe(true);
      expect(ofType("r1", "log").map((e) => e.message)).toContainEqual(expect.stringContaining("the run continues that branch (it starts from origin/feature/GH-12), as a person chose, and the push of the delivery will move that branch forward"));
      expect(await hub.command("c4", ticketStart("r1", { from_remote_branch: true }))).toMatchObject({ ok: false, error: runExistsError("r1") });

      const delivered = await deliverRun("r1");
      expect(delivered).toMatchObject({ ok: true, branch: "feature/GH-12" });
      const pushed = gitT(repo.origin, "rev-parse", "refs/heads/feature/GH-12");
      expect(delivered.commit_sha).toBe(pushed);
      expect(gitT(repo.origin, "rev-parse", `${pushed}^`)).toBe(remoteSha);
      expect(gitT(repo.origin, "ls-tree", "--name-only", pushed)).toContain("earlier.txt");
      expect(JSON.parse(readFileSync(join(stateDir, "runs", "r1", RUN_RECORD), "utf8"))).toMatchObject({ branch: "feature/GH-12", base_branch: "main", base_sha: remoteSha });
    });

    it("takes another branch name after the choice, asks again when that name is on origin too, and delivers to the name taken", async () => {
      pushRemoteBranch("feature/GH-12", "earlier.txt");
      pushRemoteBranch("feature/GH-12-b", "other.txt");
      const { fake } = makeRunner();
      expect(await hub.command("c1", ticketStart("r1", { ask_remote_branch: true }))).toMatchObject({ ok: false, code: "remote_branch_found" });
      const again = await hub.command("c2", ticketStart("r1", { ask_remote_branch: true, branch: "feature/GH-12-b" }));
      expect(again).toMatchObject({ ok: false, code: "remote_branch_found", error: expect.stringMatching(/^the branch feature\/GH-12-b already exists on the origin of solar/) });
      expect(existsSync(join(stateDir, "runs", "r1"))).toBe(false);
      expect(await hub.command("c3", ticketStart("r1", { ask_remote_branch: true, branch: "feature/GH-12-c" }))).toMatchObject({ ok: true });
      expect(ofType("r1", "workspace.prepared")).toMatchObject([{ base_ref: "origin/main", base_sha: repo.base_sha, branch: "feature/GH-12-c", remote_branch: { found: false } }]);
      expect(gitT(clonePath("r1"), "rev-parse", "HEAD")).toBe(repo.base_sha);
      expect(fake.started).toHaveLength(0);

      const delivered = await deliverRun("r1");
      expect(delivered).toMatchObject({ ok: true, branch: "feature/GH-12-c" });
      expect(gitT(repo.origin, "rev-parse", "refs/heads/feature/GH-12-c")).toBe(delivered.commit_sha);
      expect(gitT(repo.origin, "rev-parse", `${must(delivered.commit_sha)}^`)).toBe(repo.base_sha);
    });

    // The run.start commands of a follow-up run: the first one already names the branch of the delivered run.
    describe("whose name the server gives from the start", () => {
      const named = "feature/GH-12-b";
      const openPr = () => {
        gh.set("pr-list.json", JSON.stringify([{ url: "https://github.com/acmeco/solar/pull/40", headRefName: named, headRepositoryOwner: { login: "acmeco" }, isCrossRepository: false }]));
        gh.set("pr-status.json", JSON.stringify([{ url: "https://github.com/acmeco/solar/pull/40", state: "OPEN", isCrossRepository: false, headRepositoryOwner: { login: "acmeco" }, statusCheckRollup: [] }]));
      };
      const acts = () => gh.calls().map((call) => call.slice(0, 2).join(" ")).filter((call) => call === "pr create" || call === "pr edit");
      const continueIt = async () => {
        expect(await hub.command("c1", ticketStart("r1", { ask_remote_branch: true, branch: named }))).toMatchObject({ ok: false, code: "remote_branch_found", error: expect.stringContaining("pull/40") });
        expect(await hub.command("c2", ticketStart("r1", { from_remote_branch: true, branch: named }))).toMatchObject({ ok: true });
      };

      it("continues it and updates its open change request, and opens no second one", async () => {
        const remoteSha = pushRemoteBranch(named, "earlier.txt");
        openPr();
        makeRunner();
        await continueIt();
        expect(ofType("r1", "workspace.prepared")).toMatchObject([{ branch: named, base_sha: remoteSha, remote_branch: { continued: true } }]);
        expect(await deliverRun("r1")).toMatchObject({ ok: true, branch: named, pr_url: "https://github.com/acmeco/solar/pull/40" });
        expect(acts()).toEqual(["pr edit"]);
        expect(gitT(repo.origin, "rev-parse", `refs/heads/${named}^`)).toBe(remoteSha);
      });

      it("pushes nothing over a commit that somebody else pushed meanwhile", async () => {
        pushRemoteBranch(named, "earlier.txt");
        openPr();
        makeRunner();
        await continueIt();
        const other = join(root, "other-earlier.txt");
        gitT(other, "commit", "-q", "--allow-empty", "-m", "by a person");
        gitT(other, "push", "-q", "origin", named);
        const theirs = gitT(other, "rev-parse", "HEAD");
        expect(await deliverRun("r1")).toMatchObject({ ok: false, error: expect.stringContaining("has commits that this delivery does not have") });
        expect(gitT(repo.origin, "rev-parse", `refs/heads/${named}`)).toBe(theirs);
        expect(acts()).toEqual([]);
      });

      it("starts from the default branch under the same name when that branch is gone", async () => {
        makeRunner();
        expect(await hub.command("c1", ticketStart("r1", { ask_remote_branch: true, branch: named }))).toMatchObject({ ok: true });
        expect(ofType("r1", "workspace.prepared")).toMatchObject([{ branch: named, base_ref: "origin/main", base_sha: repo.base_sha, remote_branch: { found: false } }]);
        expect(await deliverRun("r1")).toMatchObject({ ok: true, branch: named });
        expect(acts()).toEqual(["pr create"]);
      });
    });

    it("refuses a choice for a run it never refused for its branch, a branch name that is not valid, and the default branch", async () => {
      makeRunner();
      expect(await hub.command("c1", ticketStart("r1", { ask_remote_branch: true }))).toMatchObject({ ok: true });
      expect(await hub.command("c2", ticketStart("r1", { from_remote_branch: true }))).toMatchObject({ ok: false, error: runExistsError("r1") });
      gitT(repo.origin, "branch", "-q", "fix/GH-3", "main");
      gitT(repo.source, "fetch", "-q", "origin");
      gitT(repo.source, "remote", "set-head", "origin", "fix/GH-3");
      expect(await hub.command("c3", ticketStart("r3", { ticket: { number: 3 }, branch: "fix/GH-3" }))).toMatchObject({ ok: false, error: expect.stringContaining("the run branch fix/GH-3 is the default branch of origin") });
      expect(existsSync(join(stateDir, "runs", "r3"))).toBe(false);
    });

    it("drops a run.start whose branch name git would read as another ref, and prepares nothing", async () => {
      const logs: string[] = [];
      makeRunner(undefined, null, { log: (level, message) => logs.push(`${level} ${message}`) });
      await waitFor(() => hub.open !== undefined && hub.frames.some((f) => f.type === "hello"));
      must(hub.open).send(JSON.stringify({ type: "command", command_id: "c1", command: { ...ticketStart("r1"), branch: "origin/main" } }));
      await waitFor(() => logs.some((line) => line.startsWith("warn bad frame from server") && line.includes("git would read it as another ref")));
      expect(hub.events("r1")).toEqual([]);
      expect(existsSync(join(stateDir, "runs", "r1"))).toBe(false);
    });

    it("starts from the base as before without ask_remote_branch, as an older server sends it", async () => {
      const remoteSha = pushRemoteBranch("feature/GH-12", "earlier.txt");
      makeRunner();
      expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
      expect(ofType("r1", "workspace.prepared")[0]).toMatchObject({ base_ref: "origin/main", base_sha: repo.base_sha, remote_branch: { found: true, sha: remoteSha } });
      expect(ofType("r1", "workspace.prepared")[0]?.remote_branch).not.toHaveProperty("continued");
    });
  });

  it("keeps the found branch when the forge cannot list its pull requests", async () => {
    const other = join(root, "other");
    gitT(root, "clone", "-q", repo.origin, other);
    gitT(other, "push", "-q", "origin", "main:feature/GH-12");
    gh.set("pr-list.json", "not json");
    makeRunner();

    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });

    const check = ofType("r1", "workspace.prepared")[0]?.remote_branch;
    expect(check).toMatchObject({ found: true, sha: repo.base_sha, fetched: true, fast_forward: true });
    expect(check?.error).toMatch(/^could not look for an open pull request of feature\/GH-12: gh pr list printed no JSON/);
    expect(ofType("r1", "log").some((e) => e.level === "warn" && e.message.startsWith("repo solar: could not look for an open pull request"))).toBe(true);
  });

  it("names the branch after the change type: label bug gives fix, the command wins", async () => {
    makeRunner();
    gh.issue({ title: "Crash", body: "", labels: ["enhancement", "Bug"] });
    expect((await hub.command("c1", ticketStart("r1"))).ok).toBe(true);
    expect(ofType("r1", "workspace.prepared")[0]?.branch).toBe("fix/GH-12");
    expect(ofType("r1", "ticket.fetched")[0]).toMatchObject({ labels: ["enhancement", "Bug"] });
    expect((await hub.command("c2", ticketStart("r2", { change_type: "docs", ticket: { number: 3, repo: "acmeco/solar" } }))).ok).toBe(true);
    expect(ofType("r2", "workspace.prepared")[0]?.branch).toBe("docs/GH-3");
  });

  it("stops at the first setup step that fails and says which; the workspace stays", async () => {
    writeGates({ solar: { setup: [{ cmd: "true" }, { cmd: "echo broken; exit 4" }, { cmd: "touch never" }], gates: [] } });
    makeRunner();
    const result = await hub.command("c1", ticketStart("r1"));
    expect(result).toEqual({ type: "command.result", command_id: "c1", ok: false, error: "setup step 2 of 3 (echo broken; exit 4) failed: exit code 4" });
    expect(ofType("r1", "setup.finished").map((e) => [e.cmd, e.ok, e.exit_code])).toEqual([
      ["true", true, 0],
      ["echo broken; exit 4", false, 4],
    ]);
    expect(existsSync(join(clonePath("r1"), "never"))).toBe(false);
    expect((await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 })).ok).toBe(true);
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
  });

  it("fails with a clear error when gh is not logged in, before any clone", async () => {
    gh.set("fail-issue", "To get started with GitHub CLI, please run:  gh auth login");
    makeRunner();
    const result = await hub.command("c1", ticketStart("r1"));
    expect(result.ok).toBe(false);
    expect(result.error).toContain("ticket acmeco/solar#12 could not be read: gh is not logged in on this machine");
    expect(hub.events("r1")).toEqual([]);
    expect(existsSync(join(stateDir, "runs", "r1"))).toBe(false);
  });

  it("fails when gh is not installed", async () => {
    const runner = createRunner({
      config: { server_url: hub.url, token: TOKEN, machine_id: "m1", hostname: "h", labels: [], state_dir: stateDir, capacity: 1, workspace_ttl_days: 7, fetch_timeout_ms: 5000 },
      repos: new Map([["solar", repo.source]]),
      workspace_root: ws,
      gh: join(root, "no-such-gh"),
      driver: createFakeDriver({ messages: [] }),
      log: () => {},
    });
    runners.push(runner);
    runner.start();
    expect((await hub.command("c1", ticketStart("r1"))).error).toContain("gh is not installed");
  });

  it("refuses a repo that is not in workflow.env, a mismatching ticket repo, and a runner without a workspace root", async () => {
    makeRunner();
    writeFileSync(join(ws, "agent-docs", "workflow.env"), 'TICKET_KEY="GH"\nREPOS=( "x|x|o/x" )\n');
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: false, error: expect.stringContaining('repo "solar" is not in REPOS of') });
    writeFileSync(join(ws, "agent-docs", "workflow.env"), WORKFLOW_ENV);
    expect(await hub.command("c2", ticketStart("r2", { ticket: { number: 1, repo: "evil/solar" } }))).toMatchObject({
      ok: false,
      error: expect.stringContaining("is not acmeco/solar"),
    });
    expect(gh.calls()).toEqual([]);
  });

  it("refuses a FORGE or TRACKER it has no adapter for, before it calls gh", async () => {
    makeRunner();
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `FORGE="bitbucket"\n${WORKFLOW_ENV}`);
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: false, error: 'FORGE "bitbucket" of workflow.env is not supported (github, gitlab)' });
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `FORGE="github"\nTRACKER="redmine"\n${WORKFLOW_ENV}`);
    expect(await hub.command("c2", ticketStart("r2"))).toMatchObject({ ok: false, error: 'TRACKER "redmine" of workflow.env is not supported (github, jira)' });
    expect(gh.calls()).toEqual([]);
  });

  it("refuses every ticket run with the GitHub tracker next to a GitLab forge, and offers no ticket runs", async () => {
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `FORGE="gitlab"\nFORGE_HOST="gitlab.example.com"\n${WORKFLOW_ENV}`);
    makeRunner();
    await waitFor(() => hub.frames.some((f) => f.type === "hello"));
    expect(hub.frames.find((f) => f.type === "hello")).toMatchObject({ capabilities: ["ticket_comment", "ticket_comment_retry", "ticket_comment_merge", "read_only_prompt"] });
    const refusal = 'the GitHub tracker reads issues on GitHub, and FORGE of workflow.env is gitlab: set BRT_TRACKER=jira in the env file of the runner to read tickets on this worker';
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: false, error: refusal });
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `FORGE="gitlab"\nTRACKER="github"\n${WORKFLOW_ENV}`);
    expect(await hub.command("c2", ticketStart("r2"))).toMatchObject({ ok: false, error: refusal });
    expect(gh.calls()).toEqual([]);
    expect(ofType("r1", "ticket.fetched")).toEqual([]);
  });

  it("refuses a ticket named by a key when its tracker reads only issue numbers, before it calls gh", async () => {
    makeRunner();
    expect(await hub.command("c1", ticketStart("r1", { ticket: { key: "PROJ-123" } }))).toMatchObject({
      ok: false,
      error: "ticket PROJ-123 is named by a key, and the github tracker of this worker reads only issue numbers (for Jira, set BRT_TRACKER=jira in the env file of the runner)",
    });
    expect(gh.calls()).toEqual([]);
    expect(ofType("r1", "ticket.fetched")).toEqual([]);
  });

  it("prepares a ticket named by a key when its tracker reads keys, and says so in its hello", async () => {
    const read: TicketRef[] = [];
    const keys: Tracker = {
      name: "keys",
      reads_keys: true,
      label: (ref) => ref.key ?? `#${ref.number}`,
      read: async (ref) => {
        read.push(ref);
        return { title: "Crash on start", body: "It breaks.", labels: [], url: "https://tracker.example/browse/MY_PROJ-123" };
      },
      comment: async () => null,
    };
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `TRACKER="keys"\n${WORKFLOW_ENV}`);
    makeRunner(undefined, null, { trackers: { keys } });
    await waitFor(() => hub.frames.some((f) => f.type === "hello"));
    expect(hub.frames.find((f) => f.type === "hello")).toMatchObject({ capabilities: ["ticket", "ticket_key", "ticket_lookup", "local_copy_start", "remote_branch_start", "forge_protection", "merge", "base_merge", "change_request_check", "revert", "result_only", "memory", "file_read", "push_branch", "resume_session", "typed_task", "plan_step", "ticket_comment", "ticket_comment_retry", "ticket_comment_merge", "read_only_prompt", "workspace", "workspace_pick", "workspace_merge", "plan_workspace"], workspace: "ws" });
    expect(await hub.command("c1", ticketStart("r1", { ticket: { key: "MY_PROJ-123" } }))).toMatchObject({ ok: true });
    expect(read).toEqual([{ project: "acmeco/solar", ticket_key: "MY_PROJ", number: 123, key: "MY_PROJ-123" }]);
    expect(ofType("r1", "ticket.fetched")).toEqual([
      { type: "ticket.fetched", repo: "acmeco/solar", number: 123, key: "MY_PROJ-123", ticket_key: "MY_PROJ", title: "Crash on start", body: "It breaks.", labels: [], url: "https://tracker.example/browse/MY_PROJ-123" },
    ]);
    expect(ofType("r1", "workspace.prepared")[0]?.branch).toBe("feature/MY_PROJ-123");
    expect(gitT(clonePath("r1"), "symbolic-ref", "--short", "HEAD")).toBe("feature/MY_PROJ-123");
    expect(JSON.parse(readFileSync(join(stateDir, "runs", "r1", RUN_RECORD), "utf8"))).toMatchObject({ key: "MY_PROJ-123", ticket_key: "MY_PROJ", number: 123, branch: "feature/MY_PROJ-123" });
    expect(gh.calls()).toEqual([]);
  });

  it("reads a ticket by key with BRT_TRACKER and a workflow.env without TRACKER, and refuses a TRACKER that contradicts it", async () => {
    const keys: Tracker = { name: "keys", reads_keys: true, label: (ref) => ref.key ?? "", read: async () => ({ title: "Crash on start", body: "", labels: [] }), comment: async () => null };
    makeRunner(undefined, null, { trackers: { keys }, tracker: "keys" });
    await waitFor(() => hub.frames.some((f) => f.type === "hello"));
    const hello = hub.frames.find((f) => f.type === "hello");
    expect(hello?.type === "hello" && hello.capabilities).toContain("ticket_key");
    expect(await hub.command("c1", ticketStart("r1", { ticket: { key: "PROJ-1" } }))).toMatchObject({ ok: true });
    expect(ofType("r1", "ticket.fetched")[0]).toMatchObject({ key: "PROJ-1", title: "Crash on start" });
    expect(JSON.parse(readFileSync(join(stateDir, "runs", "r1", RUN_RECORD), "utf8"))).toMatchObject({ tracker: "keys" });

    writeFileSync(join(ws, "agent-docs", "workflow.env"), `TRACKER="github"\n${WORKFLOW_ENV}`);
    expect(await hub.command("c2", ticketStart("r2", { ticket: { key: "PROJ-1" } }))).toMatchObject({
      ok: false,
      error: "BRT_TRACKER of the runner is keys, and TRACKER of agent-docs/workflow.env is github: remove one of the two, or give both the same value",
    });
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `TRACKER="keys"\n${WORKFLOW_ENV}`);
    expect(await hub.command("c3", ticketStart("r3", { ticket: { key: "PROJ-2" } }))).toMatchObject({ ok: true });
  });

  it("runs gate rounds in order once each, with a diff from round 1 on", async () => {
    makeRunner();
    await hub.command("c1", ticketStart("r1"));
    expect((await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 })).ok).toBe(true);
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    expect((await hub.command("c3", { type: "gates.run", run_id: "r1", round: 0 })).ok).toBe(true);

    writeFileSync(join(clonePath("r1"), "ok.txt"), "ok\n");
    expect((await hub.command("c4", { type: "gates.run", run_id: "r1", round: 1 })).ok).toBe(true);
    expect((await hub.command("c5", { type: "gates.run", run_id: "r1", round: 1 })).ok).toBe(true);
    await waitFor(() => ofType("r1", "gates.finished").length === 2);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const types = hub.types("r1").slice(3);
    expect(types).toEqual([
      ...["gate.started", "gate.finished", "gate.started", "gate.finished", "gate.started", "gate.finished", "gates.finished"],
      "diff.captured",
      ...["gate.started", "gate.finished", "gate.started", "gate.finished", "gate.started", "gate.finished", "gates.finished"],
    ]);
    const finished = ofType("r1", "gate.finished");
    expect(finished.map((g) => [g.round, g.gate_id, g.status])).toEqual([
      [0, "unit", "failed"],
      [0, "out", "passed"],
      [0, "sub", "passed"],
      [1, "unit", "passed"],
      [1, "out", "passed"],
      [1, "sub", "passed"],
    ]);
    const [brtOut, cwd] = must(finished[4]).output_tail.trim().split("\n");
    expect(brtOut).toBe(join(stateDir, "runs", "r1", "out", "1", "out"));
    expect(cwd).toBe(clonePath("r1"));
    expect(must(finished[5]).output_tail.trim()).toBe(join(clonePath("r1"), "src"));
    expect(ofType("r1", "gates.finished")).toEqual([
      { type: "gates.finished", round: 0, configured: true, sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: false, gates_hash: HASH },
      { type: "gates.finished", round: 1, configured: true, changed_during: [], sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: false, gates_hash: HASH },
    ]);
    expect(ofType("r1", "diff.captured")[0]).toMatchObject({ round: 1, base_sha: repo.base_sha, files: [{ path: "ok.txt", status: "added", added: 1 }] });
  });

  it("runs setup and gates inside the sandbox when it is on: only this run is visible, gates have no network", async ({ skip }) => {
    const context = { home: join(root, "home"), state_dir: stateDir, env_file: null };
    mkdirSync(context.home, { recursive: true });
    vi.stubEnv("HOME", context.home);
    mkdirSync(join(stateDir, "runs", "other"), { recursive: true });
    const gates = createGateSandbox({ mode: "auto", home_rw: [], home_ro: DEFAULT_HOME_RO, gate_network: false }, context);
    const missing = await sandboxMissing(gates, stateDir);
    if (missing) skip(missing);
    writeGates({
      solar: {
        setup: [{ cmd: `ls -A ${join(stateDir, "runs")} | tr '\\n' ' '` }],
        gates: [{ id: "net", cmd: "echo interfaces $(grep : /proc/net/dev | cut -d: -f1 | tr -d ' '); ls /proc | grep -c '^[0-9]'" }],
      },
    });
    makeRunner(undefined, { context, gates, sessions: false, gate_network: false, notes: [] });
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    expect(ofType("r1", "setup.finished")[0]).toMatchObject({ ok: true, output_tail: "r1 " });
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    const [gate] = ofType("r1", "gate.finished");
    expect(gate).toMatchObject({ status: "passed", exit_code: 0 });
    const [network, processes] = must(gate).output_tail.trim().split("\n");
    expect(network).toBe("interfaces lo");
    expect(Number(processes)).toBeLessThan(10);
    expect(hub.frames.find((f) => f.type === "hello")).toMatchObject({ sandbox: { gates: true, sessions: false, dedicated_user: false } });
  });

  it("reports how the gate sandbox reaches the network and the caches, in the hello and in each round report", async () => {
    const context = sandboxHome();
    writeGates({ solar: { gates: [{ id: "ok", cmd: "true" }] } });
    makeRunner(undefined, { ...fakeBox(context), net: "host", net_fallback: true, cache: "overlay" });
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    expect(hub.frames.find((f) => f.type === "hello")).toMatchObject({ sandbox: { gates: true, gate_net: "host", gate_net_fallback: true, gate_cache: "overlay" } });
    expect(ofType("r1", "gates.finished")[0]).toMatchObject({ gate_sandbox: true, gate_net: "host", gate_net_fallback: true, gate_cache: "overlay" });
  });

  it("reports the network mode for setup, and none for gates that ran without the network", async () => {
    const context = sandboxHome();
    writeGates({ solar: { setup: [{ cmd: "true" }], gates: [{ id: "ok", cmd: "true" }], sandbox: { network: false } } });
    makeRunner(undefined, { ...fakeBox(context), net: "host", net_fallback: true, cache: "overlay" });
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    expect(ofType("r1", "setup.finished")[0]).toMatchObject({ ok: true, gate_net: "host", gate_net_fallback: true, gate_cache: "overlay" });
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    const finished = ofType("r1", "gates.finished")[0];
    expect(finished).toMatchObject({ gate_sandbox: true, gate_cache: "overlay" });
    expect(finished).not.toHaveProperty("gate_net");
    expect(finished).not.toHaveProperty("gate_net_fallback");
  });
});
