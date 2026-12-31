import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeDriver } from "@brt/testkit";
import { checksAccess, checksOf, commentIssue, createPr, editPr, fetchIssue, findOpenPr, ghConfigHosts, githubHost, prStatus, readyPr } from "./forge.ts";
import { createRunner, type Runner } from "../runs/runner.ts";
import { FakeHub, GhStub, TOKEN, waitFor } from "../testing/test-support.ts";

const pr = (over: Record<string, unknown> = {}) => ({
  url: "https://github.com/o/r/pull/7",
  state: "OPEN",
  isCrossRepository: false,
  headRepositoryOwner: { id: "1", login: "o", name: "" },
  statusCheckRollup: [],
  mergedAt: null,
  ...over,
});

const run = (status: string, conclusion: string) => ({ __typename: "CheckRun", status, conclusion, name: "test" });
const context = (state: string) => ({ __typename: "StatusContext", state, context: "ci" });

describe("checksOf", () => {
  it("maps the check rollup of a PR head to one word", () => {
    expect(checksOf([])).toBe("none");
    expect(checksOf(undefined)).toBe("none");
    expect(checksOf([run("COMPLETED", "SUCCESS"), run("COMPLETED", "SKIPPED"), context("SUCCESS")])).toBe("passing");
    expect(checksOf([run("COMPLETED", "SUCCESS"), run("IN_PROGRESS", "")])).toBe("pending");
    expect(checksOf([run("QUEUED", ""), context("PENDING")])).toBe("pending");
    expect(checksOf([context("EXPECTED")])).toBe("pending");
    for (const bad of ["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]) {
      expect(checksOf([run("IN_PROGRESS", ""), run("COMPLETED", bad)])).toBe("failing");
    }
    expect(checksOf([run("COMPLETED", "SUCCESS"), context("ERROR")])).toBe("failing");
    expect(checksOf([context("FAILURE")])).toBe("failing");
  });
});

describe("prStatus", () => {
  let root: string;
  let gh: GhStub;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "brt-pr-status-"));
    gh = new GhStub(join(root, "bin"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("asks gh for all PRs of the branch and maps the state", async () => {
    gh.set("pr-status.json", JSON.stringify([pr({ state: "MERGED", mergedAt: "2026-12-13T10:00:00Z", statusCheckRollup: [run("COMPLETED", "SUCCESS")] })]));
    expect(await prStatus(gh.bin, "o/r", "fix/GH-12")).toEqual({ url: "https://github.com/o/r/pull/7", state: "merged", checks: "passing" });
    const asked = (fields: string) => ["pr", "list", "--repo=o/r", "--head=fix/GH-12", "--state=all", `--json=${fields}`, "--limit=50"];
    expect(gh.calls()).toEqual([asked("url,state,isCrossRepository,headRepositoryOwner,mergedAt,baseRefName"), asked("url,statusCheckRollup")]);
  });

  // gh exits 1 with this text when the token may not read check runs.
  const NO_ACCESS = "GraphQL: Resource not accessible by personal access token (repository.pullRequests.nodes.0.statusCheckRollup)";

  it.each([
    ["OPEN", "open"],
    ["MERGED", "merged"],
    ["CLOSED", "closed"],
  ])("gives the state of a %s pull request when the login may not read its checks", async (state, expected) => {
    gh.set("pr-status.json", JSON.stringify([pr({ state, baseRefName: "main", statusCheckRollup: [run("COMPLETED", "SUCCESS")] })]));
    gh.set("fail-checks", NO_ACCESS);
    expect(await prStatus(gh.bin, "o/r", "b")).toEqual({ url: "https://github.com/o/r/pull/7", state: expected, base_branch: "main", checks_unknown: "no_access" });
  });

  it("says not read for another failure of the checks call, and for one that takes too long", async () => {
    gh.set("pr-status.json", JSON.stringify([pr()]));
    gh.set("fail-checks", "HTTP 502");
    expect(await prStatus(gh.bin, "o/r", "b")).toEqual({ url: "https://github.com/o/r/pull/7", state: "open", checks_unknown: "not_read" });
    gh.set("fail-checks", null);
    expect(await prStatus(gh.bin, "o/r", "b", "github.com", 0)).toMatchObject({ state: "open", checks_unknown: "not_read" });
  });

  it("says that a login may not read checks only when the forge says so", async () => {
    expect(await checksAccess(gh.bin, "o/r")).toBe(true);
    gh.set("fail-check-runs", "gh: Not Found (HTTP 404)");
    expect(await checksAccess(gh.bin, "o/r")).toBe(true);
    gh.set("fail-check-runs", "gh: Resource not accessible by personal access token (HTTP 403)");
    expect(await checksAccess(gh.bin, "o/r")).toBe(false);
    expect(gh.calls().at(-1)).toEqual(["api", "--method", "GET", "repos/o/r/commits/HEAD/check-runs?per_page=1", "--jq=.total_count"]);
  });

  it("refuses a branch or a repository that gh could read as an option, without calling gh", async () => {
    for (const branch of ["-x", "--repo=evil/x", "a b", "a..b", "a\nb", ""]) {
      await expect(prStatus(gh.bin, "o/r", branch)).rejects.toThrow("refusing to pass the branch name");
      await expect(findOpenPr(gh.bin, "o/r", branch, root)).rejects.toThrow("refusing to pass the branch name");
    }
    await expect(prStatus(gh.bin, "o/r --web", "b")).rejects.toThrow("refusing to pass the repository");
    await expect(fetchIssue(gh.bin, "o/r --web", 1)).rejects.toThrow("refusing to pass the repository");
    await expect(fetchIssue(gh.bin, "o/r", -1)).rejects.toThrow("refusing to pass the issue number");
    const pull = "https://github.com/o/r/pull/1";
    for (const url of ["--web", "https://evil.example/o/r/pull/1", "http://github.com/o/r/pull/1", "https://github.com/x/y/pull/1", "https://github.com/o/rr/pull/1", "https://github.com/o/r/pull/0", `${pull}?x`]) {
      await expect(editPr(gh.bin, "o/r", url, "t", "f", root)).rejects.toThrow("refusing to pass the URL");
    }
    const input = { project: "o/r", branch: "b", base: "main", title: "t", body_file: "f" };
    await expect(createPr(gh.bin, { ...input, branch: "-x" }, root)).rejects.toThrow("refusing to pass the branch name");
    await expect(createPr(gh.bin, { ...input, base: "--web" }, root)).rejects.toThrow("refusing to pass the branch name");
    await expect(createPr(gh.bin, { ...input, project: "o/r --web" }, root)).rejects.toThrow("refusing to pass the repository");
    await expect(commentIssue(gh.bin, "o/r --web", 1, "f")).rejects.toThrow("refusing to pass the repository");
    await expect(commentIssue(gh.bin, "o/r", 0, "f")).rejects.toThrow("refusing to pass the issue number");
    expect(gh.calls()).toEqual([]);
  });

  it("opens a draft PR only when asked, and marks a PR ready by its checked URL", async () => {
    const input = { project: "o/r", branch: "b", base: "main", title: "t", body_file: "f" };
    await createPr(gh.bin, input, root);
    await createPr(gh.bin, { ...input, draft: true }, root);
    await readyPr(gh.bin, "o/r", "https://github.com/o/r/pull/7", root);
    expect(gh.calls().map((call) => call.filter((arg) => arg === "--draft" || arg === "ready" || arg.startsWith("https://")))).toEqual([[], ["--draft"], ["ready", "https://github.com/o/r/pull/7"]]);
    await expect(readyPr(gh.bin, "o/r", "https://github.com/x/y/pull/1", root)).rejects.toThrow("refusing to pass the URL");
    expect(gh.calls()).toHaveLength(3);
  });

  it("keeps a repository that starts with a dash inside the --repo word", async () => {
    await prStatus(gh.bin, "-x/y", "b");
    expect(gh.calls().at(-1)?.slice(0, 4)).toEqual(["pr", "list", "--repo=-x/y", "--head=b"]);
  });

  it("prefers the open PR, else the newest, and ignores PRs from forks", async () => {
    gh.set(
      "pr-status.json",
      JSON.stringify([
        pr({ url: "u-fork", isCrossRepository: true }),
        pr({ url: "u-other-owner", headRepositoryOwner: { login: "x" } }),
        pr({ url: "u-closed", state: "CLOSED" }),
        pr({ url: "u-open" }),
      ]),
    );
    expect((await prStatus(gh.bin, "O/r", "b"))?.url).toBe("u-open");
    gh.set("pr-status.json", JSON.stringify([pr({ url: "u-new", state: "CLOSED" }), pr({ url: "u-old", state: "MERGED" })]));
    expect(await prStatus(gh.bin, "o/r", "b")).toMatchObject({ url: "u-new", state: "closed", checks: "none" });
  });

  it("is null only when gh lists no PR, and fails when every listed PR is from a fork or another owner", async () => {
    gh.set("pr-status.json", "[]");
    expect(await prStatus(gh.bin, "o/r", "b")).toBeNull();
    gh.set("pr-status.json", JSON.stringify([pr({ url: "u-fork", isCrossRepository: true })]));
    await expect(prStatus(gh.bin, "o/r", "b")).rejects.toThrow("1 pull request(s) have the head b, but none of them comes from the branch of o/r itself");
    gh.set("pr-status.json", JSON.stringify([pr({ url: "u-moved", headRepositoryOwner: { login: "new-owner" } })]));
    await expect(prStatus(gh.bin, "o/r", "b")).rejects.toThrow("none of them comes from the branch of o/r");
  });

  it("fails with the text of gh", async () => {
    gh.set("fail-pr-status", "HTTP 502");
    await expect(prStatus(gh.bin, "o/r", "b")).rejects.toThrow("HTTP 502");
  });
});

describe("the GitHub host", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "brt-gh-host-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const empty = () => ({ GH_CONFIG_DIR: dir });
  const ALIAS = /the GitHub host ".+" comes from the origin URL of the repo.*set FORGE_HOST in workflow\.env/;

  it("is github.com by default, for ssh.github.com and without the https port", () => {
    for (const host of [undefined, "GitHub.com", "github.com:443", "ssh.github.com", "ssh.github.com:443"]) {
      expect(githubHost(host, "origin", empty())).toEqual({ host: "github.com" });
    }
    expect(githubHost("ghe.example.com:443", "FORGE_HOST", empty())).toEqual({ host: "ghe.example.com" });
  });

  it("takes FORGE_HOST as given", () => {
    expect(githubHost("GHE.example.com", "FORGE_HOST", empty())).toEqual({ host: "ghe.example.com" });
    expect(githubHost("ghe.example.com:8443", "FORGE_HOST", empty())).toEqual({ host: "ghe.example.com:8443" });
    expect(githubHost("github-intranet", "FORGE_HOST", empty())).toEqual({ host: "github-intranet" });
    expect(githubHost("https://ghe.example.com/", "FORGE_HOST", empty())).toEqual({ error: expect.stringContaining('FORGE_HOST of workflow.env "https://ghe.example.com/" is not a host name') });
    expect(githubHost("-x.example.com", "origin", empty())).toEqual({ error: expect.stringContaining("is not a host name") });
  });

  it("refuses an origin host that is likely an ssh alias, with or without a dot", () => {
    for (const host of ["github.com-work", "github-work", "ghe.example.com"]) {
      const result = githubHost(host, "origin", empty());
      expect(result).toEqual({ error: expect.stringMatching(ALIAS) });
      expect(result).toEqual({ error: expect.stringContaining(`"${host}"`) });
    }
    expect(githubHost("ghe.example.com", undefined, empty())).toEqual({ error: expect.stringMatching(ALIAS) });
  });

  it("refuses an origin host without a gh login also when an enterprise token is set, and says to set FORGE_HOST", () => {
    const TOKEN_ONLY = "an enterprise token is used only for the host that FORGE_HOST names";
    for (const token of ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) {
      for (const host of ["ghe.example.com", "github.com-work"]) {
        expect(githubHost(host, "origin", { ...empty(), [token]: "t" })).toEqual({ error: expect.stringMatching(ALIAS) });
        expect(githubHost(host, "origin", { ...empty(), [token]: "t" })).toEqual({ error: expect.stringContaining(TOKEN_ONLY) });
      }
      expect(githubHost("ghe.example.com", "FORGE_HOST", { ...empty(), [token]: "t" })).toEqual({ host: "ghe.example.com" });
    }
    expect(githubHost("ghe.example.com", "origin", { ...empty(), GH_ENTERPRISE_TOKEN: "" })).toEqual({ error: expect.not.stringContaining(TOKEN_ONLY) });
  });

  it("takes an origin host on ghe.com or with a login in gh's config", () => {
    expect(githubHost("Tenant.ghe.com", "origin", empty())).toEqual({ host: "tenant.ghe.com" });
    writeFileSync(join(dir, "hosts.yml"), "github.com:\n    user: u\nGHE.example.com:\n    users:\n        u:\n            oauth_token: x\n    user: u\n");
    expect(ghConfigHosts(empty())).toEqual(new Set(["github.com", "ghe.example.com"]));
    expect(githubHost("ghe.example.com", "origin", empty())).toEqual({ host: "ghe.example.com" });
    expect(githubHost("github.com-work", "origin", empty())).toEqual({ error: expect.stringMatching(ALIAS) });
  });

  it("finds gh's config in XDG_CONFIG_HOME or the home folder when GH_CONFIG_DIR is not set", () => {
    mkdirSync(join(dir, "xdg", "gh"), { recursive: true });
    writeFileSync(join(dir, "xdg", "gh", "hosts.yml"), "ghe.xdg.example:\n    user: u\n");
    mkdirSync(join(dir, "home", ".config", "gh"), { recursive: true });
    writeFileSync(join(dir, "home", ".config", "gh", "hosts.yml"), "ghe.home.example:\n    user: u\n");
    expect(ghConfigHosts({ XDG_CONFIG_HOME: join(dir, "xdg"), HOME: join(dir, "home") })).toEqual(new Set(["ghe.xdg.example"]));
    expect(ghConfigHosts({ HOME: join(dir, "home") })).toEqual(new Set(["ghe.home.example"]));
  });
});

describe("pr.status command", () => {
  let hub: FakeHub;
  let root: string;
  let gh: GhStub;
  const runners: Runner[] = [];

  beforeEach(() => {
    hub = new FakeHub();
    root = mkdtempSync(join(tmpdir(), "brt-pr-status-"));
    gh = new GhStub(join(root, "bin"));
    const runner = createRunner({
      config: {
        server_url: hub.url,
        token: TOKEN,
        machine_id: "test-machine",
        hostname: "test-host",
        labels: [],
        state_dir: join(root, "state"),
        capacity: 1,
        workspace_ttl_days: 7,
        fetch_timeout_ms: 1000,
      },
      repos: new Map(),
      driver: createFakeDriver({ messages: [] }),
      gh: gh.bin,
      hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
      log: () => {},
    });
    runners.push(runner);
    runner.start();
  });

  afterEach(async () => {
    await Promise.all(runners.splice(0).map((r) => r.stop()));
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  });

  const reports = () => hub.frames.filter((f) => f.type === "pr.status");

  it("answers ok at once, then reports the PR of a run it does not know", async () => {
    gh.set("pr-status.json", JSON.stringify([pr({ statusCheckRollup: [run("IN_PROGRESS", "")] })]));
    const result = await hub.command("c1", { type: "pr.status", run_id: "gone", repo: "o/r", branch: "fix/GH-12" });
    expect(result).toEqual({ type: "command.result", command_id: "c1", ok: true });
    await waitFor(() => reports().length === 1);
    expect(reports()[0]).toEqual({ type: "pr.status", run_id: "gone", repo: "o/r", state: "open", checks: "pending", url: "https://github.com/o/r/pull/7" });

    // Asked again with the same id it reads again: the command is not recorded.
    gh.set("pr-status.json", JSON.stringify([pr({ state: "MERGED" })]));
    await hub.command("c1", { type: "pr.status", run_id: "gone", repo: "o/r", branch: "fix/GH-12" });
    await waitFor(() => reports().length === 2);
    expect(reports()[1]).toMatchObject({ state: "merged", checks: "none" });
  });

  it("reports the state and why the checks are not known", async () => {
    gh.set("pr-status.json", JSON.stringify([pr()]));
    gh.set("fail-checks", "GraphQL: Resource not accessible by personal access token (repository.pullRequests.nodes.0.statusCheckRollup)");
    await hub.command("c1", { type: "pr.status", run_id: "r1", repo: "o/r", branch: "b" });
    await waitFor(() => reports().length === 1);
    expect(reports()[0]).toEqual({ type: "pr.status", run_id: "r1", repo: "o/r", state: "open", checks_unknown: "no_access", url: "https://github.com/o/r/pull/7" });
  });

  it("reports an error when gh fails, and not found when gh finds no PR", async () => {
    gh.set("fail-pr-status", "gh: could not resolve to a Repository");
    await hub.command("c1", { type: "pr.status", run_id: "r1", repo: "o/r", branch: "b" });
    await waitFor(() => reports().length === 1);
    expect(reports()[0]).toEqual({ type: "pr.status", run_id: "r1", repo: "o/r", error: expect.stringContaining("could not resolve") });
    expect(reports()[0]).not.toHaveProperty("state");

    gh.set("fail-pr-status", null);
    await hub.command("c2", { type: "pr.status", run_id: "r1", repo: "o/r", branch: "b" });
    await waitFor(() => reports().length === 2);
    expect(reports()[1]).toEqual({ type: "pr.status", run_id: "r1", repo: "o/r", not_found: true, error: "no pull request of o/r has the head b" });
    expect(reports()[0]).not.toHaveProperty("not_found");
  });
});
