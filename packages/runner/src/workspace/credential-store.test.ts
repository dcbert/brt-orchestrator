import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { GhStub, allowCommits, gitT, hasGitHttpBackend, makeRepo, startGitHttp, type GitFixture, type GitHttpServer } from "../testing/test-support.ts";

// The runner reads GIT_CONFIG_GLOBAL when workspace.ts loads, so the scratch config with a store helper is set
// before the import. HOME is a scratch folder too: no call of this file can reach the user's own store.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "brt-cred-")));
const store = join(scratch, "store");
const globalConfig = join(scratch, "gitconfig");
mkdirSync(join(scratch, "home"));
const STORE_HELPER = `helper = store --file '${store}'`;
// The credential part of the scratch global config; git reads the file again on each call.
const setCredentialConfig = (text: string) => writeFileSync(globalConfig, `[user]\n\tname = brt test\n\temail = brt@example.invalid\n${text}`);
setCredentialConfig(`[credential]\n\t${STORE_HELPER}\n`);
process.env.HOME = join(scratch, "home");
process.env.GIT_CONFIG_GLOBAL = globalConfig;
const { createWorkspaceManager, originLoginOf, withReadOnlyCredentials } = await import("./workspace.ts");
const { deliver } = await import("../delivery/deliver.ts");
const { githubForge } = await import("../forge/adapters.ts");

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const GOOD = "oauth2:good-secret";
const BAD = "oauth2:bad-secret";

describe.skipIf(!hasGitHttpBackend())("the runner and the credential helpers of its user (skipped when git http-backend is not installed)", () => {
  let root: string;
  let repo: GitFixture;
  let forge: GitHttpServer;
  let url: string;

  const withLogin = (login: string) => url.replace("http://", `http://${login}@`);
  // Bytes and mtime of the store file. The mtime is set in the past first, so a rewrite in the same tick shows.
  const fillStore = (text: string) => {
    writeFileSync(store, text);
    utimesSync(store, new Date("2020-01-01"), new Date("2020-01-01"));
  };
  const storeState = () => ({ bytes: readFileSync(store, "utf8"), mtime: statSync(store).mtimeMs });
  // A line of the store: git-credential-store keeps no path unless credential.useHttpPath is set.
  const stored = (login: string) => `http://${login}@${forge.host}\n`;

  beforeEach(async () => {
    setCredentialConfig(`[credential]\n\t${STORE_HELPER}\n`);
    root = realpathSync(mkdtempSync(join(scratch, "case-")));
    repo = makeRepo(root, { "a.txt": "a\n" });
    gitT(repo.origin, "config", "http.receivepack", "true");
    forge = await startGitHttp({ accept: GOOD, project_root: root });
    url = `http://${forge.host}/solar-up.git`;
  });

  afterEach(async () => {
    await forge.close();
    rmSync(root, { recursive: true, force: true });
  });

  const prepare = async (originUrl: string) => {
    gitT(repo.source, "remote", "set-url", "origin", originUrl);
    const manager = createWorkspaceManager({ state_dir: join(root, "state"), kit_root: null, log: () => {} });
    return manager.prepare(`run-${Date.now()}`, repo.source);
  };

  it("checks that plain git with this config writes the store, so the other tests can see a write", async () => {
    fillStore("");
    const before = storeState();
    const clone = join(root, "plain");
    gitT(root, "init", "-q", clone);
    await promisify(execFile)("git", ["fetch", "-q", withLogin(GOOD), "main"], { cwd: clone, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    expect(storeState()).not.toEqual(before);
    expect(readFileSync(store, "utf8")).toContain("good-secret");
  });

  it("does not store the login of the origin URL after a fetch", async () => {
    fillStore("");
    const before = storeState();
    expect(await prepare(withLogin(GOOD))).toMatchObject({ fetched: true });
    expect(storeState()).toEqual(before);
  });

  it("reads a login from the store and does not write the store back after a fetch", async () => {
    fillStore(stored(GOOD));
    const before = storeState();
    const ws = await prepare(url);
    expect(ws.fetch_error).toBeUndefined();
    expect(ws.fetched).toBe(true);
    expect(forge.seen.some((line) => line.endsWith(` ${GOOD}`))).toBe(true);
    expect(storeState()).toEqual(before);
  });

  it("reads a helper scoped to the path of the repo, and does not write it", async () => {
    setCredentialConfig(`[credential "${url}"]\n\t${STORE_HELPER}\n`);
    fillStore(stored(GOOD));
    const before = storeState();
    const ws = await prepare(url);
    expect(ws.fetch_error).toBeUndefined();
    expect(ws.fetched).toBe(true);
    expect(storeState()).toEqual(before);
  });

  it("does not erase a stored login that the forge refuses", async () => {
    fillStore(stored(BAD));
    const before = storeState();
    expect(await prepare(url)).toMatchObject({ fetched: false });
    expect(forge.seen.some((line) => line.endsWith(` ${BAD}`))).toBe(true);
    expect(storeState()).toEqual(before);
  });

  it("does not touch the store when the login of the origin URL is refused", async () => {
    fillStore(stored(GOOD));
    const before = storeState();
    expect(await prepare(withLogin(BAD))).toMatchObject({ fetched: false });
    expect(storeState()).toEqual(before);
  });

  it("pushes with the login of the source checkout or of the store, and writes neither into the store", async () => {
    const clone = join(root, "run", "solar");
    mkdirSync(join(root, "run"));
    gitT(root, "clone", "-q", repo.origin, clone);
    gitT(clone, "checkout", "-q", "--no-track", "-b", "fix/GH-1", repo.base_sha);
    allowCommits(clone);
    gitT(clone, "remote", "set-url", "origin", url);
    writeFileSync(join(clone, "b.txt"), "b\n");
    gitT(clone, "add", "-A");
    const gh = new GhStub(join(root, "bin"));
    const input = {
      clone,
      run_dir: join(root, "run"),
      branch: "fix/GH-1",
      base_sha: repo.base_sha,
      base_branch: "main",
      project: "acmeco/solar",
      tree: gitT(clone, "write-tree"),
      commit_title: "fix(GH-1): add b",
      commit_body: "",
      pr_title: "fix(GH-1): add b",
      pr_body: "Done.",
      hook: null,
      forge: githubForge(gh.bin),
    };

    fillStore("");
    let before = storeState();
    expect(await deliver({ ...input, origin_login: originLoginOf(withLogin(GOOD)) }, {}, () => true)).toMatchObject({ ok: true });
    expect(storeState()).toEqual(before);

    gitT(repo.origin, "update-ref", "-d", "refs/heads/fix/GH-1");
    fillStore(stored(GOOD));
    before = storeState();
    expect(await deliver(input, {}, () => true)).toMatchObject({ ok: true });
    expect(gitT(repo.origin, "for-each-ref", "--format=%(refname)", "refs/heads/fix")).toBe("refs/heads/fix/GH-1");
    expect(storeState()).toEqual(before);
  });
});

describe("the read-only credential helper", () => {
  // Only the config entries before it may reach the inner git: with fewer it misses helpers set there, with
  // more it calls itself.
  it("asks the helpers of the config entries that come before it", async () => {
    setCredentialConfig("");
    const env = withReadOnlyCredentials({
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "user.name",
      GIT_CONFIG_VALUE_0: "brt test",
      GIT_CONFIG_KEY_1: "credential.helper",
      GIT_CONFIG_VALUE_1: "!f() { test \"$1\" = get && echo username=u && echo password=from-entry; }; f",
    });
    const run = promisify(execFile)("git", ["credential", "fill"], { cwd: scratch, env, timeout: 10_000, killSignal: "SIGKILL" });
    run.child.stdin?.end("protocol=https\nhost=forge.invalid\n\n");
    expect((await run).stdout).toContain("password=from-entry");
  });
});
