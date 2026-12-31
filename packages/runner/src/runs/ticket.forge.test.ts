import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RUN_RECORD } from "./run-record.ts";
import type { Tracker } from "../forge/adapters.ts";
import { GlabStub, glabFixture, gitT, must, waitFor } from "../testing/test-support.ts";
import { clonePath, deliverOf, gh, hub, makeRunner, ofType, prReports, prStatusJson, repo, restartRunner, root, stateDir, stopRunner, throughRoundOne, ticketStart, useTicketFixture, WORKFLOW_ENV, ws } from "../testing/ticket-test-support.ts";

describe("ticket runs", () => {
  useTicketFixture();

  it("uses GitHub for a record without a forge, and refuses a forge of the run that this runner does not have", async () => {
    const first = makeRunner();
    const tree = await throughRoundOne();
    await stopRunner(first.runner);
    const recordPath = join(stateDir, "runs", "r1", RUN_RECORD);
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
    writeFileSync(recordPath, JSON.stringify({ ...record, forge: "bitbucket" }));
    const second = await restartRunner();
    await hub.command("d1", deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 1);
    expect(ofType("r1", "delivery.finished")[0]).toEqual({
      type: "delivery.finished",
      ok: false,
      branch: "feature/GH-12",
      failed_step: "commit",
      error: 'the forge "bitbucket" of run r1 is not supported on this runner',
      command_id: "d1",
    });
    await hub.command("p1", { type: "pr.status", run_id: "r1", repo: "acmeco/solar", branch: "feature/GH-12" });
    await waitFor(() => prReports().length === 1);
    expect(prReports()[0]).toMatchObject({ run_id: "r1", error: 'the forge "bitbucket" of run r1 is not supported on this runner' });
    expect(gh.calls().filter((c) => c[0] === "pr")).toEqual([]);
    await stopRunner(second.runner);

    delete record.forge;
    writeFileSync(recordPath, JSON.stringify(record));
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `FORGE="bitbucket"\n${WORKFLOW_ENV}`);
    await restartRunner();
    await hub.command("d2", deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 2);
    expect(ofType("r1", "delivery.finished")[1]).toMatchObject({ ok: true, pr_url: "https://github.com/acmeco/solar/pull/7" });
    gh.set("pr-status.json", prStatusJson);
    await hub.command("p2", { type: "pr.status", run_id: "r1", repo: "acmeco/solar", branch: "feature/GH-12" });
    await waitFor(() => prReports().length === 2);
    expect(prReports()[1]).toMatchObject({ run_id: "r1", state: "open" });
  });

  // gh cannot read an issue of a subgroup project: these runs read their ticket through a tracker of the test.
  const GITLAB_ENV = 'FORGE="gitlab"\nTRACKER="issues"\nTICKET_KEY="GH"\nREPOS=( "solar|solar|group/sub/solar" )\n';
  const issues: Tracker = {
    name: "issues",
    reads_keys: false,
    label: (ref) => `#${ref.number}`,
    read: async () => ({ title: "Fix the thing", body: "It breaks.", labels: [] }),
    comment: async () => null,
  };

  it("delivers to GitLab with glab at FORGE_HOST and reads the merge request there; a failed create can be retried", async () => {
    const glab = new GlabStub(join(root, "glab-bin"));
    vi.stubEnv("GLAB_CONFIG_DIR", join(root, "glab-config"));
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `FORGE_HOST="gitlab.example.com"\n${GITLAB_ENV}`);
    makeRunner(undefined, null, { glab: glab.bin, trackers: { issues } });
    const tree = await throughRoundOne();
    expect(JSON.parse(readFileSync(join(stateDir, "runs", "r1", RUN_RECORD), "utf8"))).toMatchObject({
      project: "group/sub/solar",
      forge: "gitlab",
      forge_host: "gitlab.example.com",
    });
    glab.set("fail-create", "500 Internal Server Error");
    await hub.command("d1", deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 1);
    expect(ofType("r1", "delivery.finished")[0]).toMatchObject({ ok: false, failed_step: "pr", error: expect.stringContaining("500 Internal Server Error") });
    expect(existsSync(join(root, "glab-config", "recover", "group", "sub", "solar", "mr.json"))).toBe(false);
    // glab ran outside the clone: the guarded .git/config is unchanged and the delivery can be sent again.
    glab.set("fail-create", null);
    await hub.command("d2", deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 2);
    expect(ofType("r1", "delivery.finished")[1]).toMatchObject({ ok: true, pr_url: "http://127.0.0.1:18471/group/sub/solar/-/merge_requests/12" });
    expect(readFileSync(join(clonePath("r1"), ".git", "config"), "utf8")).not.toContain("glab-resolved-head");
    expect(glab.calls().map((c) => c.slice(0, 2).join(" "))).toEqual(["mr list", "mr create", "mr list", "mr create"]);
    expect(glab.calls().at(-1)).toContain("--head=https://gitlab.example.com/group/sub/solar");
    expect(glab.read("created-body")).toBe("body");
    expect(glab.env().GITLAB_HOST).toBe("gitlab.example.com");
    expect(gh.calls().filter((c) => c[0] === "pr")).toEqual([]);

    const mr = (JSON.parse(glabFixture("mr-list-open.json")) as object[]).map((m) => ({ ...m, source_branch: "feature/GH-12" }));
    glab.set("mr-status.json", JSON.stringify(mr));
    glab.set("mr-view.json", glabFixture("mr-view-opened.json"));
    await hub.command("p1", { type: "pr.status", run_id: "r1", repo: "group/sub/solar", branch: "feature/GH-12" });
    await hub.command("p2", { type: "pr.status", run_id: "gone", repo: "group/sub/solar", branch: "feature/GH-12" });
    await waitFor(() => prReports().length === 2);
    for (const runId of ["r1", "gone"]) {
      expect(prReports().find((f) => f.run_id === runId)).toEqual({
        type: "pr.status",
        run_id: runId,
        repo: "group/sub/solar",
        state: "open",
        checks: "passing",
        url: "https://gitlab.com/gitlab-org/cli/-/merge_requests/4750",
        // Without its record the runner does not know the base branch of the run.
        ...(runId === "r1" ? { on_base: true } : {}),
      });
    }
    expect(glab.env().GITLAB_HOST).toBe("gitlab.example.com");

    // The project of the ask must be the run's, and of the forge's shape.
    const calls = glab.calls().length;
    await hub.command("p3", { type: "pr.status", run_id: "r1", repo: "group/other", branch: "feature/GH-12" });
    await hub.command("p4", { type: "pr.status", run_id: "gone", repo: "a/b/c/../d", branch: "feature/GH-12" });
    await waitFor(() => prReports().length === 4);
    expect(prReports()[2]).toEqual({ type: "pr.status", run_id: "r1", repo: "group/other", error: "run r1 delivered to group/sub/solar, not to group/other" });
    expect(prReports()[3]).toMatchObject({ run_id: "gone", error: 'forge project "a/b/c/../d" is not group/name or group/subgroup/name' });
    expect(glab.calls()).toHaveLength(calls);

    glab.set("mr-status.json", "[]");
    await hub.command("p5", { type: "pr.status", run_id: "r1", repo: "group/sub/solar", branch: "feature/GH-12" });
    await waitFor(() => prReports().length === 5);
    expect(prReports()[4]).toEqual({ type: "pr.status", run_id: "r1", repo: "group/sub/solar", not_found: true, error: "no merge request of group/sub/solar has the head feature/GH-12" });
  });

  it("reads the ticket, delivers and reads the PR on the GitHub host of FORGE_HOST", async () => {
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `FORGE_HOST="GHE.example.com"\n${WORKFLOW_ENV}`);
    makeRunner();
    const tree = await throughRoundOne();
    expect(JSON.parse(readFileSync(join(stateDir, "runs", "r1", RUN_RECORD), "utf8"))).toMatchObject({ forge: "github", forge_host: "GHE.example.com" });
    await hub.command("d1", deliverOf(tree));
    await waitFor(() => ofType("r1", "delivery.finished").length === 1);
    gh.set("pr-status.json", "[]");
    await hub.command("p1", { type: "pr.status", run_id: "r1", repo: "acmeco/solar", branch: "feature/GH-12" });
    await hub.command("p2", { type: "pr.status", run_id: "gone", repo: "acmeco/solar", branch: "feature/GH-12" });
    await waitFor(() => prReports().length === 2);
    expect(gh.hosts()).toEqual(["issue view ghe.example.com", "pr list ghe.example.com", "pr create ghe.example.com", "pr list ghe.example.com", "pr list ghe.example.com"]);
  });

  // gh's config of the test: a login for these hosts only.
  const ghLogins = (...hosts: string[]): string => {
    const dir = join(root, "gh-config");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "hosts.yml"), hosts.map((host) => `${host}:\n    user: u\n`).join(""));
    vi.stubEnv("GH_CONFIG_DIR", dir);
    return dir;
  };

  it("takes the GitHub host from the origin URL when gh has a login for it, github.com for ssh.github.com and port 443, and refuses an ssh alias unless FORGE_HOST is set", async () => {
    ghLogins("ghe.example.invalid");
    makeRunner();
    gitT(repo.source, "remote", "set-url", "origin", "https://ghe.example.invalid/acmeco/solar.git");
    await hub.command("c1", ticketStart("r1", { allow_unfetched_base: true }));
    await waitFor(() => ofType("r1", "setup.finished").length === 1);
    expect(JSON.parse(readFileSync(join(stateDir, "runs", "r1", RUN_RECORD), "utf8"))).toMatchObject({ forge_host: "ghe.example.invalid" });
    gh.set("pr-status.json", "[]");
    for (const [index, url] of ["ssh://git@ssh.github.com:443/acmeco/solar.git", "https://github.com:443/acmeco/solar.git"].entries()) {
      gitT(repo.source, "remote", "set-url", "origin", url);
      await hub.command(`p${index}`, { type: "pr.status", run_id: "gone", repo: "acmeco/solar", branch: "feature/GH-12" });
      await waitFor(() => prReports().length === index + 1);
    }
    expect(gh.hosts()).toEqual(["issue view ghe.example.invalid", "pr list github.com", "pr list github.com"]);

    for (const [index, host] of ["github-work", "github.com-work"].entries()) {
      gitT(repo.source, "remote", "set-url", "origin", `git@${host}:acmeco/solar.git`);
      const refused = await hub.command(`c${index + 2}`, ticketStart(`r${index + 2}`));
      expect(refused).toMatchObject({ ok: false, error: expect.stringContaining(`the GitHub host "${host}" comes from the origin URL of the repo`) });
      expect(refused).toMatchObject({ error: expect.stringContaining("set FORGE_HOST in workflow.env") });
      await hub.command(`q${index}`, { type: "pr.status", run_id: "gone", repo: "acmeco/solar", branch: "feature/GH-12" });
      await waitFor(() => prReports().length === index + 3);
      expect(prReports()[index + 2]).toMatchObject({ error: expect.stringContaining(`"${host}"`) });
    }
    expect(gh.hosts()).toHaveLength(3);

    writeFileSync(join(ws, "agent-docs", "workflow.env"), `FORGE_HOST="github.com"\n${WORKFLOW_ENV}`);
    await hub.command("p3", { type: "pr.status", run_id: "gone", repo: "acmeco/solar", branch: "feature/GH-12" });
    await waitFor(() => prReports().length === 5);
    expect(gh.hosts().at(-1)).toBe("pr list github.com");
  });

  it("reads the PR of a run whose recorded host is refused now, or that has none, at the host of workflow.env, and warns once", async () => {
    const logins = ghLogins("ghe.example.invalid");
    const logs: string[] = [];
    const logRunIds: (string | undefined)[] = [];
    makeRunner(undefined, null, {
      log: (level, message, runId) => {
        logs.push(`${level} ${message}`);
        if (message.includes("recorded forge host")) logRunIds.push(runId);
      },
    });
    gitT(repo.source, "remote", "set-url", "origin", "https://ghe.example.invalid/acmeco/solar.git");
    await hub.command("c1", ticketStart("r1", { allow_unfetched_base: true }));
    await waitFor(() => ofType("r1", "setup.finished").length === 1);
    gitT(repo.source, "remote", "set-url", "origin", repo.origin);
    await hub.command("c2", ticketStart("r2"));
    await waitFor(() => ofType("r2", "setup.finished").length === 1);
    expect(JSON.parse(readFileSync(join(stateDir, "runs", "r2", RUN_RECORD), "utf8"))).not.toHaveProperty("forge_host");

    rmSync(join(logins, "hosts.yml"));
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `FORGE_HOST="ghe.other.example"\n${WORKFLOW_ENV}`);
    gh.set("pr-status.json", "[]");
    for (const [index, runId] of ["r1", "r2", "r1"].entries()) {
      await hub.command(`p${index}`, { type: "pr.status", run_id: runId, repo: "acmeco/solar", branch: "feature/GH-12" });
      await waitFor(() => prReports().length === index + 1);
    }
    expect(gh.hosts().slice(-3)).toEqual(["pr list ghe.other.example", "pr list ghe.other.example", "pr list ghe.other.example"]);
    const warned = logs.filter((line) => line.includes("recorded forge host"));
    expect(warned).toEqual([expect.stringMatching(/^warn run r1: its recorded forge host "ghe\.example\.invalid" is not used/)]);
    expect(logRunIds).toEqual(["r1"]);
  });

  it("takes the GitLab host from the origin URL of the repo when FORGE_HOST is not set", async () => {
    const glab = new GlabStub(join(root, "glab-bin"));
    writeFileSync(join(ws, "agent-docs", "workflow.env"), GITLAB_ENV);
    gitT(repo.source, "remote", "set-url", "origin", "https://gitlab.example.invalid/group/sub/solar.git");
    makeRunner(undefined, null, { glab: glab.bin, trackers: { issues } });
    await hub.command("c1", ticketStart("r1", { allow_unfetched_base: true }));
    await waitFor(() => ofType("r1", "setup.finished").length === 1);
    expect(JSON.parse(readFileSync(join(stateDir, "runs", "r1", RUN_RECORD), "utf8"))).toMatchObject({ forge: "gitlab", forge_host: "gitlab.example.invalid" });
    expect(ofType("r1", "workspace.prepared")[0]?.forge).toBe("gitlab");

    await hub.command("p1", { type: "pr.status", run_id: "r1", repo: "group/sub/solar", branch: "feature/GH-12" });
    await waitFor(() => prReports().length === 1);
    expect(prReports()[0]).toMatchObject({ run_id: "r1", not_found: true });
    expect(glab.env().GITLAB_HOST).toBe("gitlab.example.invalid");

    // A run without a record: the host of the source checkout's origin now, without its login.
    gitT(repo.source, "remote", "set-url", "origin", "https://oauth2:glpat-secret@other.example.invalid/group/sub/solar.git");
    await hub.command("p2", { type: "pr.status", run_id: "gone", repo: "group/sub/solar", branch: "feature/GH-12" });
    await waitFor(() => prReports().length === 2);
    expect(glab.env().GITLAB_HOST).toBe("other.example.invalid");
  });

  it("refuses a FORGE_HOST that is not a host name before it calls a CLI", async () => {
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `FORGE_HOST="https://gitlab.example.com/"\n${GITLAB_ENV}`);
    makeRunner();
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: false, error: 'FORGE_HOST "https://gitlab.example.com/" is not a host name (host or host:port)' });
    expect(gh.calls()).toEqual([]);
  });

  it("records live sessions and reports them ended once after a restart that lost them", async () => {
    const first = makeRunner();
    await hub.command("c1", ticketStart("r1"));
    await hub.command("c2", { type: "session.start", run_id: "r1", stage: "implement", prompt: "go", read_only: false, limits: {} });
    await waitFor(() => ofType("r1", "turn.ended").length === 1);
    const sessionId = must(hub.events("r1").find((e) => e.event.type === "session.started")?.session_id);
    const recordPath = join(stateDir, "runs", "r1", RUN_RECORD);
    const whileLive = readFileSync(recordPath, "utf8");
    expect(JSON.parse(whileLive)).toMatchObject({ sessions: [{ session_id: sessionId, stage: "implement" }] });
    await stopRunner(first.runner);
    expect(JSON.parse(readFileSync(recordPath, "utf8"))).toMatchObject({ sessions: [] });
    // As if the runner had died with the session live.
    writeFileSync(recordPath, whileLive);
    const before = ofType("r1", "session.ended").length;

    const second = await restartRunner();
    await waitFor(() => ofType("r1", "session.ended").length === before + 1);
    expect(hub.events("r1").filter((e) => e.event.type === "session.ended").at(-1)).toMatchObject({
      session_id: sessionId,
      event: { type: "session.ended", outcome: "error", reason: "the runner restarted" },
    });
    expect(JSON.parse(readFileSync(recordPath, "utf8"))).toMatchObject({ sessions: [] });
    await stopRunner(second.runner);
    await restartRunner();
    await waitFor(() => hub.frames.filter((f) => f.type === "hello").length === 3);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(ofType("r1", "session.ended")).toHaveLength(before + 1);
  });

  it("finishes the delivery step at work on run.stop and still reports delivery.finished", async () => {
    const started = join(root, "hook-started");
    const hook = join(ws, "agent-docs", "hooks", "commit-msg");
    mkdirSync(join(ws, "agent-docs", "hooks"), { recursive: true });
    writeFileSync(hook, `#!/usr/bin/env bash\ntouch ${started}\nsleep 0.5\nexit 0\n`);
    chmodSync(hook, 0o755);
    makeRunner();
    const tree = await throughRoundOne();
    await hub.command("c4", deliverOf(tree));
    await waitFor(() => existsSync(started));
    expect((await hub.command("c5", { type: "run.stop", run_id: "r1" })).ok).toBe(true);
    expect(ofType("r1", "delivery.finished")).toEqual([
      { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_step: "commit", error: "the run was stopped during the delivery", command_id: "c4" },
    ]);
    expect(gitT(repo.origin, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
    expect(existsSync(join(stateDir, "runs", "r1"))).toBe(false);
  });
});
