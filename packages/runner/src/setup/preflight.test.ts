import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDriver, FIXTURES, loadFixture } from "@brt/testkit";
import { PREFLIGHT_RUN, PROTOCOL_VERSION, preflightStatus, type Command, type MachineAgent, type Preflight } from "@brt/protocol";
import { TwgError } from "../forge/jira.ts";
import type { TicketRef, Tracker } from "../forge/adapters.ts";
import { loadConfig } from "../config.ts";
import { claudeCheck, formatPreflight, forServer, gatesChecks, gitVersionCheck, noClaudeLogin, remoteChecks, runPreflight, type LocalPreflight, type PreflightOptions } from "./preflight.ts";
import type { ResolvedSandbox } from "../sandbox/sandbox.ts";
import { createRunner, type Runner } from "../runs/runner.ts";
import { FakeHub, GhStub, TOKEN, gitT, makeRepo, waitFor, type GitFixture } from "../testing/test-support.ts";
import { removeTree } from "../workspace/workspace.ts";

const WORKFLOW_ENV = 'TICKET_KEY="GH"\nREPOS=(\n  "solar|solar|acmeco/solar"\n  "other|other|acmeco/other"\n)\n';

const ticketStart = (run_id: string): Command => ({ type: "run.start", kind: "ticket", run_id, repo: "solar", ticket: { number: 12 }, limits: {} });

describe("preflight", () => {
  let root: string;
  let ws: string;
  let stateDir: string;
  let solar: GitFixture;
  let other: GitFixture;
  let gh: GhStub;

  const options = (over: Partial<PreflightOptions> = {}): PreflightOptions => ({
    repos: new Map([
      ["solar", solar.source],
      ["other", other.source],
    ]),
    workspace_root: ws,
    state_dir: stateDir,
    tools: { gh: gh.bin },
    timeout_ms: 5000,
    claude_check: async () => ({ id: "claude_code", status: "ok", message: "Claude Code 2.1.346 has a login (claude.ai)" }),
    ...over,
  });
  // Without the read of the check runs of each repo.
  const otherCalls = () => gh.calls().filter((call) => call[0] !== "api");
  const byId = <P extends Pick<Preflight, "checks"> | LocalPreflight>(preflight: P, id: string, repo?: string): P["checks"][number] | undefined =>
    (preflight.checks as P["checks"][number][]).find((item) => item.id === id && item.repo === repo);

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-preflight-")));
    solar = makeRepo(root, { "README.md": "hi\n" }, "solar");
    other = makeRepo(root, { "README.md": "other\n" }, "other");
    ws = join(root, "ws");
    mkdirSync(join(ws, "agent-docs"), { recursive: true });
    writeFileSync(join(ws, "agent-docs", "workflow.env"), WORKFLOW_ENV);
    writeFileSync(join(ws, "agent-docs", "gates.json"), JSON.stringify({ solar: { gates: [{ id: "test", cmd: "true" }] } }));
    stateDir = join(root, "state");
    gh = new GhStub(join(root, "bin"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    removeTree(root);
  });

  it("passes on a worker whose identity, gh login, REPOS and remotes are fine", async () => {
    const preflight = await runPreflight(options());
    expect(preflight.checks.map((item) => [item.id, item.repo, item.status])).toEqual([
      ["claude_code", undefined, "ok"],
      ["git_version", undefined, "ok"],
      ["git_identity", undefined, "ok"],
      ["tracker", undefined, "ok"],
      ["repos", undefined, "ok"],
      ["fetch", "solar", "ok"],
      ["origin_head", "solar", "ok"],
      ["gates", "solar", "ok"],
      ["fetch", "other", "ok"],
      ["origin_head", "other", "ok"],
      ["gates", "other", "warn"],
    ]);
    expect(byId(preflight, "origin_head", "solar")?.message).toBe("origin/HEAD is main");
    expect(otherCalls()).toEqual([
      ["auth", "status", "--help"],
      ["auth", "status", "--active", "--hostname=github.com"],
    ]);
    expect(formatPreflight(preflight)).toContain("ok      fetch solar: origin ");
  });

  it("says before the first run that the login cannot read the checks of a repo", async () => {
    gh.set("fail-check-runs", "gh: Resource not accessible by personal access token (HTTP 403)");
    const preflight = await runPreflight(options());
    expect(byId(preflight, "checks_read", "solar")).toEqual({ id: "checks_read", repo: "solar", status: "warn", message: expect.stringContaining("cannot read the checks of acmeco/solar") });
    expect(byId(preflight, "checks_read", "other")?.status).toBe("warn");
    expect(preflightStatus(preflight)).toBe("warn");
    gh.set("fail-check-runs", "HTTP 502");
    expect(byId(await runPreflight(options()), "checks_read", "solar")).toBeUndefined();
  });

  const fakeGit = (body: string) => {
    const bin = mkdtempSync(join(root, "git-"));
    writeFileSync(join(bin, "git"), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, "git"), 0o755);
    return (dir: string, timeoutMs: number) => gitVersionCheck(dir, timeoutMs, { PATH: `${bin}:/usr/bin:/bin` });
  };

  it.each([
    ["git version 2.39.5 (Apple Git-154)", "2.39.5"],
    ["git version 2.39.5", "2.39.5"],
    ["git version 2.9.0", "2.9.0"],
    ["git version 1.99.1", "1.99.1"],
    ["git version 2.40.0", "2.40.0"],
    ["git version 2.40", "2.40"],
    ["git version 2.40.4", "2.40.4"],
  ])("reports %s as too old, in plain words, to the doctor and to the server", async (said, version) => {
    const preflight = await runPreflight(options({ git_version_check: fakeGit(`echo '${said}'`) }));
    const message = `git ${version} is too old: the runner needs git 2.41 or later to capture the changes of a run. Install a newer git on the worker`;
    expect(byId(forServer(preflight), "git_version")).toEqual({ id: "git_version", status: "failed", message });
    expect(formatPreflight(preflight)).toContain(`FAILED  git version: ${message}\n`);
  });

  it.each([
    ["git version 2.41.0", "2.41.0"],
    ["git version 2.41", "2.41"],
    ["git version 2.50.1 (Apple Git-155)", "2.50.1"],
    ["git version 2.47.3.windows.1", "2.47.3"],
    ["git version 2.42.0-rc1", "2.42.0"],
    ["git version 2.100.0", "2.100.0"],
    ["git version 3.0.0", "3.0.0"],
  ])("accepts %s", async (said, version) => {
    expect(await fakeGit(`echo '${said}'`)(stateDir, 5000)).toEqual({ id: "git_version", status: "ok", message: `git ${version} is new enough` });
  });

  it.each(["", "git version", "git version unknown", "git version 2.GIT", "hub 2.47.3"])("does not pass a version it cannot read: %j", async (said) => {
    const result = await fakeGit(`echo '${said}'`)(stateDir, 5000);
    expect(result).toMatchObject({
      status: "warn",
      message: "the version of git could not be read, and the runner needs git 2.41 or later to capture the changes of a run; run `brt-runner doctor` on the worker for the details",
      detail: expect.stringContaining(JSON.stringify(said)),
    });
  });

  it("fails when git cannot run or does not answer", async () => {
    expect(await fakeGit("echo broken >&2; exit 1")(stateDir, 5000)).toMatchObject({ status: "failed", message: expect.stringMatching(/^git could not be started, and /), detail: expect.stringContaining("broken") });
    expect(await fakeGit("exec sleep 30")(stateDir, 200)).toMatchObject({ status: "failed", detail: expect.stringContaining("timed out after 200 ms") });
  });

  it("passes the gh check with one valid active account next to an invalid one", async () => {
    vi.stubEnv("HOME", join(root, "home"));
    gh.set("fail-auth-inactive", "github.com\n  X Failed to log in to github.com account old-person (keyring)\n  - The token in keyring is invalid.");
    expect(byId(await runPreflight(options()), "tracker")).toMatchObject({ status: "ok", message: "the github login works" });
  });

  it("checks the gh login without --active when gh auth status --help fails", async () => {
    gh.set("fail-help", "");
    expect(byId(await runPreflight(options()), "tracker")).toMatchObject({ status: "ok" });
    expect(otherCalls()).toEqual([
      ["auth", "status", "--help"],
      ["auth", "status", "--hostname=github.com"],
    ]);
  });

  it("checks the gh login without --active when the installed gh does not know the flag", async () => {
    gh.set("old-gh", "");
    expect(byId(await runPreflight(options()), "tracker")).toMatchObject({ status: "ok" });
    expect(otherCalls()).toEqual([
      ["auth", "status", "--help"],
      ["auth", "status", "--hostname=github.com"],
    ]);
    gh.set("fail-auth-inactive", "github.com\n  X Failed to log in to github.com account old-person (keyring)");
    expect(byId(await runPreflight(options()), "tracker")).toMatchObject({ status: "failed" });
  });

  it("reports a gh login that does not work, and reads nothing else of the tracker", async () => {
    gh.set("fail-auth", "You are not logged into any GitHub hosts. To log in, run: gh auth login");
    const preflight = await runPreflight(options());
    expect(byId(preflight, "tracker")).toMatchObject({
      status: "failed",
      message: "gh has no working login for its default host; run `gh auth status` as the runner's user on the worker",
      detail: expect.stringMatching(/^gh is not logged in on this machine/),
    });
    expect(formatPreflight(preflight)).toMatch(/^FAILED {2}tracker: gh is not logged in/m);
  });

  it("shows a GitHub login that a person left out as a choice, and a broken one as a problem", async () => {
    const home = join(root, "home");
    mkdirSync(join(home, ".config", "brt"), { recursive: true });
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"]) vi.stubEnv(name, undefined);
    vi.stubEnv("HOME", home);
    gh.set("fail-auth", "You are not logged into any GitHub hosts. To log in, run: gh auth login");
    const tracker = async () => byId(forServer(await runPreflight(options())), "tracker");
    expect(await tracker()).toMatchObject({ status: "failed" });

    writeFileSync(join(home, ".config", "brt", "github-skipped"), "");
    const left = await tracker();
    expect(left).toMatchObject({ status: "skipped", left_out: true, message: expect.stringContaining("the GitHub login was skipped in the setup step") });

    mkdirSync(join(home, ".config", "gh"));
    writeFileSync(join(home, ".config", "gh", "hosts.yml"), "github.com:\n    user: someone\n");
    expect(await tracker()).toMatchObject({ status: "failed" });
    const hosts = join(home, ".config", "gh", "hosts.yml");
    writeFileSync(hosts, '"github.com":\n    user: someone\n');
    expect(await tracker()).toMatchObject({ status: "failed" });
    // Cannot be read as a file, for root too.
    rmSync(hosts);
    mkdirSync(hosts);
    expect(await tracker()).toMatchObject({ status: "failed" });
    rmSync(hosts, { recursive: true });
    writeFileSync(hosts, "{}\n");
    expect(await tracker()).toMatchObject({ status: "skipped" });
    rmSync(join(home, ".config", "gh"), { recursive: true });
    for (const name of ["GH_TOKEN", "GH_ENTERPRISE_TOKEN"]) {
      vi.stubEnv(name, "x");
      expect(await tracker(), name).toMatchObject({ status: "failed" });
      vi.stubEnv(name, undefined);
    }
  });

  it("reads the ticket of BRT_PREFLIGHT_TICKET instead of the login check when one is set", async () => {
    const preflight = await runPreflight(options({ ticket: "12" }));
    expect(byId(preflight, "tracker")).toMatchObject({ status: "ok", message: "the github tracker read ticket acmeco/solar#12" });
    expect(otherCalls()).toEqual([["issue", "view", "--repo=acmeco/solar", "--json=title,body,labels,url", "--", "12"]]);
  });

  it("reads a Jira probe ticket by its key, and skips the tracker check without one", async () => {
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `TRACKER="jira"\n${WORKFLOW_ENV}`);
    const read: TicketRef[] = [];
    const jira: Tracker = {
      name: "jira",
      reads_keys: true,
      label: (ref) => ref.key ?? "?",
      read: (ref) => {
        read.push(ref);
        return Promise.resolve({ title: "t", body: "", labels: [] });
      },
      comment: () => Promise.reject(new Error("no comment in a preflight")),
    };
    const tracker_for = () => jira;
    expect(byId(await runPreflight(options({ tracker_for })), "tracker")).toMatchObject({ status: "skipped", message: expect.stringContaining("set BRT_PREFLIGHT_TICKET") });
    expect(byId(await runPreflight(options({ tracker_for, ticket: "PROJ-1" })), "tracker")).toMatchObject({ status: "ok", message: "the jira tracker read ticket PROJ-1" });
    expect(read).toEqual([{ project: "acmeco/solar", ticket_key: "PROJ", number: 1, key: "PROJ-1" }]);
    const searched: string[] = [];
    jira.login = async (key) => (searched.push(key), null);
    expect(byId(await runPreflight(options({ tracker_for })), "tracker")).toMatchObject({ status: "ok", message: "the jira login works, and it sees the project GH" });
    jira.login = () => Promise.resolve({ note: "no such project", no_project: true });
    expect(byId(await runPreflight(options({ tracker_for })), "tracker")).toMatchObject({ status: "warn", message: expect.stringContaining("A run that you start by key still works") });
    jira.login = () => Promise.resolve({ note: `twg jira space get failed: X (HTTP 500):\n${"y".repeat(500)}`, no_project: false });
    const unsure = byId(await runPreflight(options({ tracker_for })), "tracker");
    expect(unsure).toMatchObject({ status: "warn", message: expect.stringMatching(/^the jira login works, but the project GH \(TICKET_KEY of workflow\.env\) could not be checked: twg jira space get failed: X \(HTTP 500\): y+$/) });
    expect(unsure?.message.length).toBeLessThan(300);
    jira.login = () => Promise.reject(new Error("not logged in"));
    expect(byId(await runPreflight(options({ tracker_for })), "tracker")).toMatchObject({ status: "failed", message: "the jira login check failed; run `brt-runner doctor` on the worker for the details" });
    expect(searched).toEqual(["GH"]);
    expect(otherCalls()).toEqual([]);
  });

  it("takes the tracker of BRT_TRACKER, and refuses one that contradicts TRACKER", async () => {
    const asked: (string | undefined)[] = [];
    const jira: Tracker = { name: "jira", reads_keys: true, label: () => "?", read: () => Promise.reject(new Error("x")), comment: () => Promise.resolve(null), login: () => Promise.reject(Object.assign(new TwgError("AUTH_REQUIRED for ana"), { login: true })) };
    const tracker_for = (name: string | undefined) => (asked.push(name), jira);
    expect(byId(await runPreflight(options({ tracker_for, tracker: "jira" })), "tracker")).toMatchObject({ status: "failed", message: "the jira login does not work: run `twg login` as the runner's user on the worker" });
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `TRACKER="github"\n${WORKFLOW_ENV}`);
    expect(byId(await runPreflight(options({ tracker_for, tracker: "jira" })), "tracker")).toMatchObject({
      status: "failed",
      message: "BRT_TRACKER of the runner is jira, and TRACKER of agent-docs/workflow.env is github: remove one of the two, or give both the same value",
    });
    expect(asked).toEqual(["jira"]);
  });

  it("bounds a tracker read that does not answer", async () => {
    const tracker_for = (): Tracker => ({ name: "github", reads_keys: false, label: () => "#1", read: () => new Promise(() => {}), comment: () => Promise.resolve(null) });
    const preflight = await runPreflight(options({ tracker_for, ticket: "1", timeout_ms: 1_000 }));
    expect(byId(preflight, "tracker")).toMatchObject({ status: "failed", message: "ticket #1 could not be read; run `brt-runner doctor` on the worker for the details", detail: "ticket #1 could not be read: reading #1 timed out after 1000 ms" });
  });

  it("puts no repo name into a command that is not a valid alias", () => {
    writeFileSync(join(ws, "agent-docs", "gates.json"), JSON.stringify({ "x; id": { gates: [{ id: "test", cmd: "true" }] } }));
    const names = ["x; id", "y$(id)", "__proto__"];
    const [withGates, without, proto] = gatesChecks(new Map(names.map((name) => [name, ws])), ws);
    expect(withGates).toMatchObject({ status: "ok", message: "1 gate (test) and 0 setup steps; the name of this repo is not a valid alias: use only letters, digits, _ . or -, at most 100 characters" });
    expect(without).toMatchObject({ status: "warn", detail: expect.stringContaining("has no entry for this repo; the name of this repo is not a valid alias") });
    expect(proto?.detail).toContain("has no entry for this repo; give the repo another alias");
    for (const check of [withGates, without, proto]) expect(`${check?.message} ${check?.detail}`).not.toContain("main.ts");
  });

  it("names docker compose commands in the Docker install", () => {
    writeFileSync(join(ws, "agent-docs", "gates.json"), "{}");
    vi.stubEnv("BRT_COMPOSE", "1");
    const [check] = gatesChecks(new Map([["other", ws]]), ws);
    vi.unstubAllEnvs();
    expect(check?.detail).toContain("`docker compose run --rm --no-deps worker gates-init other`");
  });

  it("says per repo whether gates.json gives it gates, and why not", async () => {
    const report = await runPreflight(options());
    expect(byId(report, "gates", "solar")).toMatchObject({ status: "ok", message: "1 gate (test) and 0 setup steps; `node packages/runner/src/main.ts doctor solar` runs them" });
    expect(byId(report, "gates", "other")).toMatchObject({
      status: "warn",
      message: "no gates defined: runs will not be verified",
      detail: "no gates defined: runs will not be verified: agent-docs/gates.json has no entry for this repo; to add gates run `node packages/runner/src/main.ts gates-init other`",
    });
    expect(formatPreflight(report)).toContain("WARN    gates other: no gates defined");

    writeFileSync(join(ws, "agent-docs", "gates.json"), JSON.stringify({ solar: { setup: [{ cmd: "npm ci" }], gates: [] } }));
    expect(byId(await runPreflight(options()), "gates", "solar")?.detail).toContain("has no gate;");
    rmSync(join(ws, "agent-docs", "gates.json"));
    expect(byId(await runPreflight(options()), "gates", "solar")?.detail).toContain("agent-docs/gates.json does not exist");
    expect(byId(await runPreflight(options({ workspace_root: null })), "gates", "solar")).toMatchObject({ status: "warn", detail: expect.stringContaining("no workspace root") });

    writeFileSync(join(ws, "agent-docs", "gates.json"), JSON.stringify({ solar: { gates: [{ id: "bad id!", cmd: "true" }] } }));
    const invalid = await runPreflight(options());
    expect(forServer(invalid).checks.filter((item) => item.id === "gates")).toEqual([
      { id: "gates", repo: "solar", status: "failed", message: "agent-docs/gates.json is not valid, so a run stops in prepare; run `brt-runner doctor` on the worker for the details" },
      { id: "gates", repo: "other", status: "failed", message: "agent-docs/gates.json is not valid, so a run stops in prepare; run `brt-runner doctor` on the worker for the details" },
    ]);
    expect(byId(invalid, "gates", "solar")?.detail).toContain("is not valid");
  });

  it("reads only the own entries of gates.json, so an alias such as constructor or __proto__ does not stop the preflight", async () => {
    writeFileSync(join(ws, "agent-docs", "gates.json"), '{"constructor":{"gates":[{"id":"t","cmd":"true"}]},"__proto__":{"gates":[{"id":"t","cmd":"true"}]}}');
    const repos = new Map([
      ["constructor", solar.source],
      ["__proto__", other.source],
      ["toString", other.source],
    ]);
    const report = await runPreflight(options({ repos }));
    expect(report.checks.filter((item) => item.id === "gates").map((item) => [item.repo, item.status])).toEqual([
      ["constructor", "ok"],
      ["__proto__", "warn"],
      ["toString", "warn"],
    ]);
    expect(byId(report, "claude_code")).toMatchObject({ status: "ok" });
  });

  it("reports a repo whose sandbox settings in gates.json the gate sandbox refuses", async () => {
    writeFileSync(join(ws, "agent-docs", "gates.json"), JSON.stringify({ solar: { gates: [{ id: "test", cmd: "true" }], sandbox: { home_rw: [".ssh"] } } }));
    const sandbox = { gates: { check: () => ["home_rw .ssh: a login folder"] } } as unknown as ResolvedSandbox;
    expect(byId(await runPreflight(options({ sandbox })), "gates", "solar")).toMatchObject({ status: "failed", detail: "refused: home_rw .ssh: a login folder" });
  });

  it("reports the same project twice in REPOS", async () => {
    writeFileSync(join(ws, "agent-docs", "workflow.env"), 'REPOS=(\n  "solar|solar|acmeco/solar"\n  "other|other|acmeco/solar"\n)\n');
    expect(byId(await runPreflight(options()), "repos")).toMatchObject({ status: "failed", message: 'REPOS of workflow.env: repos "solar" and "other" have the same project acmeco/solar; a workspace run is refused' });
  });

  it("sends the server short texts without an account, a config file or a local path; the runner keeps the full text", async () => {
    gh.set("fail-auth", "github.com\n  X Failed to log in to github.com account brt-person (/home/brt-person/.config/gh/hosts.yml)\n  - The token in /home/brt-person/.config/gh/hosts.yml is invalid.");
    gitT(solar.origin, "branch", "dev", "main");
    gitT(solar.origin, "symbolic-ref", "HEAD", "refs/heads/dev");
    gitT(other.source, "remote", "set-url", "origin", join(root, "gone.git"));
    writeFileSync(join(ws, "agent-docs", "workflow.env"), 'REPOS=(\n  "solar|solar|acmeco/solar"\n  "other|other|acmeco/other"\n  "lost|lost|acmeco/lost"\n)\n');
    const report = await runPreflight(options({ repos: new Map([["solar", solar.source], ["other", other.source], ["lost", join(root, "lost")]]) }));
    const sent = JSON.stringify(forServer(report));
    expect(sent).not.toMatch(/brt-person|hosts\.yml|"detail"/);
    expect(sent).not.toContain(root);
    expect(JSON.stringify(report)).toContain("brt-person");
    expect(forServer(report).checks.filter((item) => item.status !== "ok").map((item) => [item.id, item.repo, item.message])).toEqual([
      ["tracker", undefined, "gh has no working login for its default host; run `gh auth status` as the runner's user on the worker"],
      ["repos", undefined, "REPOS of workflow.env: run `brt-runner doctor` on the worker for the details; a workspace run is refused"],
      ["origin_head", "solar", 'origin/HEAD is dev on the remote, and a run starts from origin/main of the checkout; run "git remote set-head origin --auto" there'],
      ["fetch", "other", "the origin of other could not be read; run `brt-runner doctor` on the worker for the details"],
      ["origin_head", "other", "not checked: origin could not be read"],
      ["gates", "other", "no gates defined: runs will not be verified"],
      ["checkout", "lost", "the checkout of lost was not found"],
      ["origin_head", "lost", "not checked: no checkout"],
      ["gates", "lost", "no gates defined: runs will not be verified"],
    ]);
  });

  it("ends a repo check that never returns, so the next preflight can run", async () => {
    const remote_check = () => new Promise<never>(() => {});
    const started = Date.now();
    const report = await runPreflight(options({ remote_check, timeout_ms: 50, workspace_root: null }));
    expect(Date.now() - started).toBeLessThan(5000);
    const fetches = (checks: typeof report.checks) => checks.filter((item) => item.id === "fetch");
    expect(fetches(report.checks)).toEqual([
      { id: "fetch", repo: "solar", status: "failed", message: "the check stopped; run `brt-runner doctor` on the worker for the details", detail: "the check stopped: the fetch check timed out after 100 ms" },
      { id: "fetch", repo: "other", status: "failed", message: "the check stopped; run `brt-runner doctor` on the worker for the details", detail: "the check stopped: the fetch check timed out after 100 ms" },
    ]);
    // Other checks have the same short limit, and on a busy machine they can end in one run and not in the other.
    expect(fetches((await runPreflight(options({ remote_check, timeout_ms: 50, workspace_root: null }))).checks)).toEqual(fetches(report.checks));
  });

  it("skips the tracker and REPOS on a worker without workflow.env", async () => {
    const preflight = await runPreflight(options({ workspace_root: null }));
    expect(byId(preflight, "tracker")?.status).toBe("skipped");
    expect(byId(preflight, "repos")?.status).toBe("skipped");
    expect(otherCalls()).toEqual([]);
  });

  it("fails the repos check of a runner that has no repo, since it takes no run", async () => {
    const preflight = await runPreflight(options({ repos: new Map(), workspace_root: null }));
    const repos = preflight.checks.filter((item) => item.id === "repos");
    expect(repos).toHaveLength(1);
    expect(repos[0]).toMatchObject({ status: "failed", message: expect.stringContaining("takes no run") });
    expect(repos[0]?.message).toContain("BRT_REPOS");
  });

  describe("remotes", () => {
    it("reports an origin that cannot be read, and does not look at its HEAD", async () => {
      gitT(solar.source, "remote", "set-url", "origin", join(root, "gone.git"));
      const checks = await remoteChecks("solar", solar.source, root, 5000);
      expect(checks).toMatchObject([
        { id: "fetch", repo: "solar", status: "failed", message: "the origin of solar could not be read; run `brt-runner doctor` on the worker for the details", detail: expect.stringContaining(`origin ${join(root, "gone.git")} could not be read: git ls-remote`) },
        { id: "origin_head", repo: "solar", status: "skipped" },
      ]);
    });

    it("fails a repo without an origin, unless REPOS names it local/...", async () => {
      gitT(solar.source, "remote", "remove", "origin");
      const workflow = join(ws, "agent-docs", "workflow.env");
      expect(byId(await runPreflight(options()), "fetch", "solar")).toMatchObject({ status: "failed", message: 'the checkout of solar has no "origin" remote' });
      writeFileSync(workflow, readFileSync(workflow, "utf8").replace("acmeco/solar", "local/solar"));
      const preflight = await runPreflight(options());
      expect(byId(preflight, "fetch", "solar")).toMatchObject({ status: "ok", message: expect.stringContaining("prompt runs and typed tasks only") });
    });

    it("asks no forge about a repo that REPOS names local/..., and an origin that cannot be read is no problem there", async () => {
      const workflow = join(ws, "agent-docs", "workflow.env");
      writeFileSync(workflow, readFileSync(workflow, "utf8").replace("acmeco/solar", "local/solar"));
      gitT(solar.source, "remote", "set-url", "origin", join(root, "gone.git"));
      const preflight = await runPreflight(options());
      expect(byId(preflight, "fetch", "solar")).toMatchObject({ status: "skipped", message: "the origin of solar cannot be read from here, so its runs start from the copy on the worker" });
      expect(JSON.stringify(gh.calls())).not.toContain("local/solar");
      expect(JSON.stringify(gh.calls())).toContain("acmeco/other");
    });

    it("gives a checkout that is not there its own check, which also a typed task needs", async () => {
      const checks = await remoteChecks("solar", join(root, "nowhere"), root, 5000);
      expect(checks[0]).toMatchObject({ id: "checkout", status: "failed", message: "the checkout of solar was not found" });
    });

    it("never shows the login of an origin URL", async () => {
      gitT(solar.source, "remote", "set-url", "origin", "http://brt-user:s3cret-token-value@127.0.0.1:1/solar.git");
      const [fetch] = await remoteChecks("solar", solar.source, root, 5000);
      expect(fetch).toMatchObject({ status: "failed" });
      expect(JSON.stringify(fetch)).not.toMatch(/s3cret|brt-user/);
      expect(fetch?.detail).toContain("http://127.0.0.1:1/solar.git");
    });

    it("warns when origin/HEAD on the remote names another branch than the one a run starts from", async () => {
      gitT(solar.origin, "branch", "dev", "main");
      gitT(solar.origin, "symbolic-ref", "HEAD", "refs/heads/dev");
      const [, head] = await remoteChecks("solar", solar.source, root, 5000);
      expect(head).toMatchObject({
        status: "warn",
        message: 'origin/HEAD is dev on the remote, and a run starts from origin/main of the checkout; run "git remote set-head origin --auto" there',
        detail: `origin/HEAD is dev on the remote, and a run starts from origin/main of ${solar.source}; run "git remote set-head origin --auto" there`,
      });
      gitT(solar.source, "fetch", "-q", "origin");
      gitT(solar.source, "remote", "set-head", "origin", "--auto");
      expect((await remoteChecks("solar", solar.source, root, 5000))[1]).toMatchObject({ status: "ok", message: "origin/HEAD is dev" });
    });

    it("warns when the remote's HEAD names no branch", async () => {
      gitT(solar.origin, "symbolic-ref", "HEAD", "refs/heads/nothing");
      const [fetch, head] = await remoteChecks("solar", solar.source, root, 5000);
      expect(fetch?.status).toBe("ok");
      expect(head).toMatchObject({ status: "warn", message: "origin does not say which branch its HEAD is; a run starts from origin/main of the checkout" });
    });

    it("reads an origin given as a path relative to the checkout", async () => {
      gitT(solar.source, "remote", "set-url", "origin", "../solar-up.git");
      expect((await remoteChecks("solar", solar.source, join(root, "state"), 5000)).map((item) => item.status)).toEqual(["ok", "ok"]);
    });

    it("reports a repo path that does not exist", async () => {
      expect(await remoteChecks("gone", join(root, "gone"), root, 5000)).toMatchObject([{ id: "checkout", status: "failed" }, { id: "origin_head", status: "skipped" }]);
    });
  });

  describe("the Claude Code check", () => {
    // A stub of the Claude Code binary: prints what `auth status --json` would, with the exit code given.
    const stub = (stdout: string, code = 0) => {
      const bin = join(root, `claude-${Math.random().toString(36).slice(2)}`);
      writeFileSync(bin, `#!/bin/sh\n[ "$1 $2 $3" = "auth status --json" ] || exit 9\nprintf '%s' '${stdout}'\nexit ${code}\n`, { mode: 0o755 });
      return bin;
    };

    it("passes when the runner's user has a login, and names the version and the method", async () => {
      expect(await claudeCheck(5000, stub('{"loggedIn":true,"authMethod":"claude.ai"}'), "2.1.346")).toEqual({ id: "claude_code", status: "ok", message: "Claude Code 2.1.346 has a login (claude.ai)" });
    });

    it("fails without a login, with the fix in the message and the cause in the detail", async () => {
      expect(await claudeCheck(5000, stub('{"loggedIn":false,"authMethod":"none"}', 1), "2.1.346")).toEqual({
        id: "claude_code",
        status: "failed",
        message: noClaudeLogin(process.env),
        detail: "Claude Code 2.1.346: Claude Code has no login for the runner's user",
      });
    });

    it("fails when the binary answers no JSON or is missing", async () => {
      expect(await claudeCheck(5000, stub("unknown command auth", 1), "1.0.0")).toMatchObject({ status: "failed", detail: expect.stringContaining("`claude auth status` failed") });
      expect(await claudeCheck(5000, null, "1.0.0")).toMatchObject({ status: "failed", message: expect.stringContaining("binary of the Agent SDK is missing") });
    });
  });

  describe("in the runner", () => {
    let hub: FakeHub;
    const runners: Runner[] = [];
    const start = (preflight: { interval_ms?: number | null } | undefined, over: Partial<Parameters<typeof createRunner>[0]> = {}) => {
      const runner = createRunner({
        config: { server_url: hub.url, token: TOKEN, machine_id: "m1", hostname: "h", labels: [], state_dir: stateDir, capacity: 1, workspace_ttl_days: 7, fetch_timeout_ms: 5000, ...(preflight ? { preflight } : {}) },
        repos: new Map([["solar", solar.source]]),
        workspace_root: ws,
        gh: gh.bin,
        driver: createFakeDriver({ messages: loadFixture(FIXTURES.toolUse) }),
        hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
        log: () => {},
        claude_check: async () => ({ id: "claude_code", status: "ok", message: "stub" }),
        ...over,
      });
      runners.push(runner);
      runner.start();
      return runner;
    };

    beforeEach(() => {
      hub = new FakeHub();
    });
    afterEach(async () => {
      await Promise.all(runners.splice(0).map((runner) => runner.stop()));
      await hub.close();
    });

    it("sends the preflight once in a heartbeat, and again in the hello after a reconnect", async () => {
      start({ interval_ms: null });
      await waitFor(() => hub.frames.some((frame) => frame.type === "heartbeat" && frame.preflight !== undefined), 10_000);
      const sent = hub.frames.filter((frame) => frame.type === "heartbeat" && frame.preflight !== undefined);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.type === "heartbeat" && sent[0].preflight?.checks.map((item) => item.id)).toEqual(["claude_code", "git_version", "git_identity", "tracker", "repos", "fetch", "origin_head", "gates"]);
      await waitFor(() => hub.frames.filter((frame) => frame.type === "heartbeat").length > hub.frames.indexOf(sent[0] as never) + 3);
      expect(hub.frames.filter((frame) => frame.type === "heartbeat" && frame.preflight !== undefined)).toHaveLength(1);
      const hellos = hub.frames.filter((frame) => frame.type === "hello").length;
      hub.open?.terminate();
      await waitFor(() => hub.frames.filter((frame) => frame.type === "hello").length > hellos);
      expect(hub.frames.findLast((frame) => frame.type === "hello")).toMatchObject({ preflight: { checks: expect.any(Array) } });
    });

    it("sends a preflight that finished between its hello and the welcome right after the welcome", async () => {
      hub.welcome = false;
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const lines: string[] = [];
      start({ interval_ms: null }, {
        claude_check: async () => {
          await held;
          return { id: "claude_code", status: "ok", message: "stub" };
        },
        log: (_level, message) => lines.push(message),
        // No timer heartbeat within the test: the preflight must come with the welcome.
        hub: { heartbeatMs: 60_000, backoffMinMs: 20, backoffMaxMs: 40 },
      });
      await waitFor(() => hub.frames.some((frame) => frame.type === "hello"));
      expect(hub.frames.find((frame) => frame.type === "hello")).not.toHaveProperty("preflight");
      release();
      await waitFor(() => lines.some((line) => line.startsWith("preflight")), 10_000);
      hub.open?.send(JSON.stringify({ type: "welcome", protocol: PROTOCOL_VERSION, server_time: new Date().toISOString() }));
      await waitFor(() => hub.frames.some((frame) => frame.type === "heartbeat" && frame.preflight !== undefined));
    });

    it("sends the new state of gates.json without a restart and without another preflight", async () => {
      let checks = 0;
      start({ interval_ms: null }, { gates_check_ms: 30, claude_check: async () => ({ id: "claude_code", status: "ok", message: `check ${++checks}` }) });
      const gates = () => hub.frames.flatMap((frame) => (frame.type === "heartbeat" && frame.preflight ? [frame.preflight] : [])).map((p) => byId(p, "gates", "solar")?.status);
      await waitFor(() => gates().length === 1);
      expect(gates()).toEqual(["ok"]);
      writeFileSync(join(ws, "agent-docs", "gates.json"), "{}");
      await waitFor(() => gates().length === 2);
      expect(gates()).toEqual(["ok", "warn"]);
      expect(checks).toBe(1);
    });

    it("connects again with a new hello when a coding agent of the worker becomes ready, and only then", async () => {
      let agents: MachineAgent[] = [{ name: "grok", version: "1.0.0", ready: false, problem: "no login" }];
      let looked = 0;
      start(undefined, {
        agents_check_ms: 20,
        agents: {
          launch: async () => Promise.reject(new Error("not in this test")),
          list: () => agents,
          check: async () => (looked++, agents),
        },
      });
      const hellos = () => hub.frames.flatMap((frame) => (frame.type === "hello" ? [frame.agents?.filter((agent) => agent.name !== "claude")] : []));
      await waitFor(() => hellos().length === 1 && looked >= 5);
      expect(hellos()).toEqual([agents]);
      agents = [{ name: "grok", version: "1.0.0", ready: true }];
      await waitFor(() => hellos().length === 2);
      const before = looked;
      await waitFor(() => looked >= before + 5);
      expect(hellos()).toEqual([[{ name: "grok", version: "1.0.0", ready: false, problem: "no login" }], agents]);
    });

    it("looks at the coding agents with each preflight", async () => {
      start({ interval_ms: null }, { agents: { launch: async () => Promise.reject(new Error("not in this test")), list: () => [], check: async () => [{ name: "grok", ready: false, problem: "no login" }] } });
      await waitFor(() => hub.frames.some((frame) => frame.type === "heartbeat" && frame.preflight !== undefined), 10_000);
      const sent = hub.frames.find((frame) => frame.type === "heartbeat" && frame.preflight !== undefined);
      expect((sent as { preflight: Preflight }).preflight.checks).toContainEqual({ id: "agent_grok", status: "warn", message: "no login" });
    });

    it("runs no preflight when the config has none", async () => {
      start(undefined);
      await waitFor(() => hub.frames.filter((frame) => frame.type === "heartbeat").length >= 3);
      expect(hub.frames.some((frame) => (frame.type === "heartbeat" || frame.type === "hello") && frame.preflight !== undefined)).toBe(false);
      expect(otherCalls()).toEqual([]);
      expect(hub.frames.find((frame) => frame.type === "hello")?.capabilities).not.toContain(PREFLIGHT_RUN);
      const answer = await hub.ask({ type: "preflight.run", request_id: "p0" }, "preflight.run", (f) => f.request_id === "p0");
      expect(answer).toEqual({ type: "preflight.run", request_id: "p0", ok: false, code: "no_preflight", error: "this runner runs no preflight" });
    });

    it("with a server that never asks, says the capability and sends its preflight as before", async () => {
      start({ interval_ms: null });
      await waitFor(() => hub.frames.some((frame) => frame.type === "heartbeat" && frame.preflight !== undefined), 10_000);
      await waitFor(() => hub.frames.filter((frame) => frame.type === "heartbeat").length >= 4);
      expect(hub.frames.find((frame) => frame.type === "hello")?.capabilities).toContain(PREFLIGHT_RUN);
      expect(hub.frames.some((frame) => frame.type === "preflight.run")).toBe(false);
    });

    it("runs the preflight when the server asks, and sends the new preflight before the answer", async () => {
      start({ interval_ms: null });
      await waitFor(() => hub.frames.some((frame) => frame.type === "heartbeat" && frame.preflight !== undefined), 10_000);
      const first = hub.frames.find((frame) => frame.type === "heartbeat" && frame.preflight !== undefined);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const answer = await hub.ask({ type: "preflight.run", request_id: "p1" }, "preflight.run", (f) => f.request_id === "p1");
      expect(answer).toEqual({ type: "preflight.run", request_id: "p1", ok: true });
      const sent = hub.frames.filter((frame) => frame.type === "heartbeat" && frame.preflight !== undefined);
      expect(sent).toHaveLength(2);
      expect(hub.frames.indexOf(sent[1] as never)).toBeLessThan(hub.frames.indexOf(answer));
      const at = (frame: unknown) => (frame as { preflight: Preflight }).preflight.finished_at;
      expect(at(sent[1]) > at(first)).toBe(true);
      expect((sent[1] as { preflight: Preflight }).preflight.checks.map((item) => item.id)).toEqual((first as { preflight: Preflight }).preflight.checks.map((item) => item.id));
    });

    it("waits for a running preflight, never runs two at once, and refuses a second request meanwhile", async () => {
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let active = 0;
      let most = 0;
      let calls = 0;
      start({ interval_ms: 20 }, {
        claude_check: async () => {
          calls += 1;
          active += 1;
          most = Math.max(most, active);
          await held;
          active -= 1;
          return { id: "claude_code", status: "ok", message: "stub" };
        },
      });
      await waitFor(() => calls === 1 && hub.open !== undefined);
      const asked = hub.ask({ type: "preflight.run", request_id: "p1" }, "preflight.run", (f) => f.request_id === "p1");
      const second = await hub.ask({ type: "preflight.run", request_id: "p2" }, "preflight.run", (f) => f.request_id === "p2");
      expect(second).toEqual({ type: "preflight.run", request_id: "p2", ok: false, code: "busy", error: "a preflight asked for earlier is still running on this machine" });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(calls).toBe(1);
      release();
      expect(await asked).toEqual({ type: "preflight.run", request_id: "p1", ok: true });
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(most).toBe(1);
    });

    it("answers with a fixed text when the preflight stops on the runner", async () => {
      const lines: string[] = [];
      start({ interval_ms: null }, {
        log: (_level, message) => {
          lines.push(message);
          const asked = "preflight: asked for by the server";
          if (message !== asked && message.startsWith("preflight") && lines.includes(asked)) throw new Error(`broken at ${stateDir}`);
        },
      });
      await waitFor(() => hub.frames.some((frame) => frame.type === "heartbeat" && frame.preflight !== undefined), 10_000);
      const answer = await hub.ask({ type: "preflight.run", request_id: "p3" }, "preflight.run", (f) => f.request_id === "p3");
      expect(answer).toEqual({ type: "preflight.run", request_id: "p3", ok: false, code: "stopped", error: "the preflight stopped on the runner; the runner's log says why" });
      expect(lines.some((line) => line.startsWith("the preflight stopped:") && line.includes(stateDir))).toBe(true);
    });
  });

  describe("without a git identity", () => {
    // The runner reads its git environment when workspace.ts is loaded.
    const fresh = async (globalConfig = "/dev/null") => {
      vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
      vi.resetModules();
      return { preflight: await import("./preflight.ts"), runner: await import("../runs/runner.ts") };
    };
    afterEach(() => {
      vi.resetModules();
    });

    it("fails the identity check of the preflight", async () => {
      const { preflight } = await fresh();
      const report = await preflight.runPreflight(options({ workspace_root: null, repos: new Map() }));
      expect(report.checks.find((item) => item.id === "git_identity")).toMatchObject({
        id: "git_identity",
        status: "failed",
        message: "the runner's user has no git identity (set user.name and user.email in its git config)",
        detail: expect.stringMatching(/^the runner's user has no git identity \(set user.name and user.email in its git config\): git .*no email was given/),
      });
    });

    it("stops a ticket run in prepare, before any session, and leaves no workspace", async () => {
      const { runner: mod } = await fresh();
      writeFileSync(join(ws, "agent-docs", "gates.json"), JSON.stringify({ solar: { setup: [], gates: [{ id: "unit", cmd: "true" }] } }));
      const hub = new FakeHub();
      const fake = createFakeDriver({ messages: loadFixture(FIXTURES.toolUse) });
      const runner = mod.createRunner({
        config: { server_url: hub.url, token: TOKEN, machine_id: "m1", hostname: "h", labels: [], state_dir: stateDir, capacity: 1, workspace_ttl_days: 7, fetch_timeout_ms: 5000 },
        repos: new Map([["solar", solar.source]]),
        workspace_root: ws,
        gh: gh.bin,
        driver: fake,
        hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
        log: () => {},
      });
      runner.start();
      try {
        const result = await hub.command("c1", ticketStart("r1"));
        expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/^the runner's user has no git identity .*The delivery of this run could not commit, so the run did not start\. Set the identity on machine m1/) });
        expect(result.code).toBeUndefined();
        expect(existsSync(join(stateDir, "runs", "r1"))).toBe(false);
        expect(fake.started).toHaveLength(0);
      } finally {
        await runner.stop();
        await hub.close();
      }
    });
    it("checks the identity in every clone of a workspace run, since a config rule can give one folder an identity and not another", async () => {
      const ident = join(root, "ident.gitconfig");
      writeFileSync(ident, "[user]\n\tname = brt test\n\temail = brt@example.invalid\n");
      const globalConfig = join(root, "global.gitconfig");
      writeFileSync(globalConfig, `[includeIf "gitdir:**/ws/solar/"]\n\tpath = ${ident}\n`);
      const { runner: mod } = await fresh(globalConfig);
      const hub = new FakeHub();
      const fake = createFakeDriver({ messages: loadFixture(FIXTURES.toolUse) });
      const runner = mod.createRunner({
        config: { server_url: hub.url, token: TOKEN, machine_id: "m1", hostname: "h", labels: [], state_dir: stateDir, capacity: 1, workspace_ttl_days: 7, fetch_timeout_ms: 5000 },
        repos: new Map([
          ["solar", solar.source],
          ["other", other.source],
        ]),
        workspace_root: ws,
        gh: gh.bin,
        driver: fake,
        hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
        log: () => {},
      });
      runner.start();
      try {
        const result = await hub.command("c1", { ...ticketStart("r1"), workspace: "ws" } as Command);
        expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/^repo "other": the runner's user has no git identity .*The delivery of this run could not commit, so the run did not start/) });
        expect(existsSync(join(stateDir, "runs", "r1"))).toBe(false);
        expect(fake.started).toHaveLength(0);
      } finally {
        await runner.stop();
        await hub.close();
      }
    });

  });
});

describe("preflight config", () => {
  it("runs every hour by default, at the start only with 0 or off, and reads the probe ticket", () => {
    expect(loadConfig({ BRT_RUNNER_TOKEN: "t" }).preflight).toEqual({ interval_ms: 3_600_000 });
    expect(loadConfig({ BRT_RUNNER_TOKEN: "t", BRT_PREFLIGHT_INTERVAL_MIN: "15" }).preflight).toEqual({ interval_ms: 900_000 });
    expect(loadConfig({ BRT_RUNNER_TOKEN: "t", BRT_PREFLIGHT_INTERVAL_MIN: "off" }).preflight).toEqual({ interval_ms: null });
    expect(loadConfig({ BRT_RUNNER_TOKEN: "t", BRT_PREFLIGHT_INTERVAL_MIN: "0", BRT_PREFLIGHT_TICKET: " PROJ-1 " }).preflight).toEqual({ interval_ms: null, ticket: "PROJ-1" });
    expect(() => loadConfig({ BRT_RUNNER_TOKEN: "t", BRT_PREFLIGHT_INTERVAL_MIN: "1.5" })).toThrow(/BRT_PREFLIGHT_INTERVAL_MIN/);
  });
});
