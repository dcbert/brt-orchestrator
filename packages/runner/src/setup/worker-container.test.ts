// The scripts of deploy/ that a person meets with compose.yaml: the entrypoint of the runner image, the setup step and
// the host check. gh, claude, docker and node are fakes; no container starts.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_NAMES } from "@brt/protocol";
import { repoRoot } from "@brt/testkit/sources";

const DEPLOY = join(repoRoot, "deploy");

let root: string;
let home: string;
let bin: string;
let app: string;

const fake = (name: string, script: string): void => {
  writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${script}\n`);
  chmodSync(join(bin, name), 0o755);
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "brt-worker-container-")));
  home = join(root, "home");
  bin = join(root, "bin");
  app = join(root, "app");
  mkdirSync(home);
  mkdirSync(bin);
  cpSync(DEPLOY, join(app, "deploy"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// A Grok Build of the person who runs the tests would add a question to the setup step.
const ownPath = (process.env.PATH ?? "/usr/bin:/bin").split(delimiter).filter((dir) => !["grok", "opencode"].some((name) => existsSync(join(dir, name)))).join(delimiter);

const runScript = (script: string, args: string[], input = "", env: Record<string, string> = {}) =>
  spawnSync("bash", [join(app, "deploy", script), ...args], {
    env: { PATH: `${bin}${delimiter}${ownPath}`, HOME: home, GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C.UTF-8", ...env },
    input,
    encoding: "utf8",
  });

const run = runScript;

describe("download.sh", () => {
  // curl answers per host: the files of root/<host>. It writes each address that it was asked for into a list.
  const sha = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"; // of "hello"
  const get = (served: Record<string, string>) => {
    fake("curl", 'url="${!#}"; host="${url#https://}"; host="${host%%/*}"; echo "$host" >>"$HOME/asked"; while [[ "$1" != -o ]]; do shift; done; cp "$HOME/$host" "$2" 2>/dev/null || exit 7');
    for (const [host, text] of Object.entries(served)) writeFileSync(join(home, host), text);
    const out = run("download.sh", [sha, join(home, "file"), "https://one.example/a", "https://two.example/a"], "", { DOWNLOAD_PAUSE: "0" });
    return { ...out, asked: readFileSync(join(home, "asked"), "utf8").trim().split("\n") };
  };

  it("takes the next address when a server does not answer", () => {
    const out = get({ "two.example": "hello" });
    expect(out.status).toBe(0);
    expect(out.asked).toEqual(["one.example", "two.example"]);
    expect(readFileSync(join(home, "file"), "utf8")).toBe("hello");
  });

  it("tries again, then names the hosts", () => {
    const out = get({});
    expect(out.status).toBe(1);
    expect(out.asked).toHaveLength(6);
    expect(out.stderr).toMatch(/DOWNLOAD FAILED: .*one\.example two\.example\. /);
  });

  it("never keeps a file with another checksum", () => {
    const out = get({ "one.example": "changed", "two.example": "changed" });
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("another checksum");
    expect(existsSync(join(home, "file"))).toBe(false);
    expect(existsSync(join(home, "file.part"))).toBe(false);
  });

  it("gets every pinned file of the runner image", () => {
    const image = readFileSync(join(DEPLOY, "Dockerfile.runner"), "utf8");
    expect(image.match(/download\.sh "\$/g)).toHaveLength(3);
    expect(image).not.toMatch(/\bcurl -/);
  });
});

describe("worker-agents.sh", () => {
  const SUMS = { x86_64: "a13cf78925562bfd98517f272675d735f6881b4983ca40862bc89dee8f9e87f3", aarch64: "2c57d898e74b9fb4628ed68cae197c8d7bf791414f3b3e541bb082f454167296" };
  const HELLO = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
  const asked = () => (existsSync(join(home, "asked")) ? readFileSync(join(home, "asked"), "utf8").trim().split("\n") : []);
  const install = (names: string[], cpu = "x86_64") => {
    fake("uname", `echo ${cpu}`);
    fake("curl", 'echo "${!#}" >>"$HOME/asked"; while [[ "$1" != -o ]]; do shift; done; printf hello >"$2"');
    mkdirSync(join(root, "agents"), { recursive: true });
    return run("worker-agents.sh", [join(root, "agents"), ...names], "", { DOWNLOAD_PAUSE: "0" });
  };
  const installed = () => readdirSync(join(root, "agents"));

  it.each([[[]], [["claude"]]])("downloads nothing for %j", (names) => {
    expect(install(names)).toMatchObject({ status: 0, stderr: "" });
    expect(asked()).toEqual([]);
    expect(installed()).toEqual([]);
  });

  it.each(["x86_64", "aarch64"] as const)("installs the pinned Grok Build for %s", (cpu) => {
    const script = join(app, "deploy/worker-agents.sh");
    writeFileSync(script, readFileSync(script, "utf8").replace(SUMS[cpu], HELLO));
    expect(install(["claude", "grok"], cpu)).toMatchObject({ status: 0, stderr: "" });
    expect(asked()).toEqual([expect.stringMatching(new RegExp(`^https://x\\.ai/cli/grok-\\d+\\.\\d+\\.\\d+-linux-${cpu}$`))]);
    expect(installed()).toEqual(["grok"]);
    expect(statSync(join(root, "agents/grok")).mode & 0o777).toBe(0o755);
  });

  it.each([["x86_64", "x64", "da3079ad0a80fa2c4c751ac5a14e1d6f7877f2529cbc417a039fe563e7171c60"], ["aarch64", "arm64", "15ed34ebf68256a86b808ccbd99d32e9ab654186487c06d8199acb662edb498a"]])("installs the pinned opencode for %s out of its archive", (cpu, name, sum) => {
    const script = join(app, "deploy/worker-agents.sh");
    writeFileSync(script, readFileSync(script, "utf8").replace(sum, HELLO));
    fake("tar", 'while [[ "$1" != -C ]]; do shift; done; printf program >"$2/opencode"');
    expect(install(["claude", "opencode"], cpu)).toMatchObject({ status: 0, stderr: "" });
    expect(asked()).toEqual([expect.stringMatching(new RegExp(`^https://github\\.com/anomalyco/opencode/releases/download/v\\d+\\.\\d+\\.\\d+/opencode-linux-${name}\\.tar\\.gz$`))]);
    expect(installed()).toEqual(["opencode"]);
    expect(statSync(join(root, "agents/opencode")).mode & 0o777).toBe(0o755);
  });

  it("installs no program with another checksum", () => {
    const out = install(["claude,grok"]);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("DOWNLOAD FAILED");
    expect(installed()).toEqual([]);
  });

  it("stops at an unknown name or processor", () => {
    const out = install(["grok", "gork"]);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain('BRT_AGENTS: "gork" is not known; use claude grok opencode.');
    expect(install(["grok"], "riscv64").stderr).toContain("there is no Grok Build for riscv64");
    expect(asked()).toEqual([]);
  });

  it("knows every agent of the protocol", () => {
    expect(/^known="(.+)"$/m.exec(readFileSync(join(DEPLOY, "worker-agents.sh"), "utf8"))?.[1]?.split(" ")).toEqual([...AGENT_NAMES]);
  });

  it("is asked only for Claude by default, and always for the published images", () => {
    expect(readFileSync(join(DEPLOY, "Dockerfile.runner"), "utf8")).toMatch(/^ARG BRT_AGENTS="claude"$/m);
    for (const path of ["compose.yaml", "deploy/docker-compose.runner.yml"]) expect(readFileSync(join(repoRoot, path), "utf8")).toMatch(/^ {8}BRT_AGENTS: \$\{BRT_AGENTS:-claude\}$/m);
    expect(readFileSync(join(repoRoot, ".github/workflows/release-images.yml"), "utf8")).not.toMatch(/BRT_AGENTS|--build-arg/);
  });
});

// Claude Code reads every value that is not empty as "switch it off", also 0. So an empty value must reach the worker.
describe("the traffic of Claude Code and gh that is not needed", () => {
  it.each(["compose.yaml", "deploy/docker-compose.runner.yml"])("is off by default in %s, and a value of the owner wins, also an empty one", (path) => {
    expect(readFileSync(join(repoRoot, path), "utf8")).toMatch(/^ {6}GH_TELEMETRY: \$\{GH_TELEMETRY-0\}$/m);
    expect(readFileSync(join(repoRoot, path), "utf8")).toMatch(/^ {6}CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: \$\{CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC-1\}$/m);
  });
});

describe("runner-entrypoint.sh", () => {
  beforeEach(() => fake("node", 'echo "root=${BRT_WORKSPACE_ROOT:-unset}"'));
  const workspace = () => {
    mkdirSync(join(home, "workspace/agent-docs"), { recursive: true });
    writeFileSync(join(home, "workspace/agent-docs/workflow.env"), "REPOS=()\n");
  };

  it("uses the workspace of the setup step only when it is there", () => {
    expect(run("runner-entrypoint.sh", []).stdout).toContain("root=unset");
    workspace();
    expect(run("runner-entrypoint.sh", []).stdout).toContain(`root=${join(home, "workspace")}`);
  });

  it("keeps a repo list of the env file or of the environment", () => {
    workspace();
    mkdirSync(join(home, ".config/brt"), { recursive: true });
    writeFileSync(join(home, ".config/brt/runner.env"), "BRT_REPOS=a=/a\n", { mode: 0o600 });
    expect(run("runner-entrypoint.sh", []).stdout).toContain("root=unset");
    rmSync(join(home, ".config/brt/runner.env"));
    expect(run("runner-entrypoint.sh", [], "", { BRT_WORKSPACE_ROOT: "/elsewhere" }).stdout).toContain("root=/elsewhere");
  });
});

describe("worker-setup.sh", () => {
  const workspace = () => join(home, "workspace");
  const config = () => readFileSync(join(workspace(), "agent-docs/workflow.env"), "utf8");
  const run = (script: string, args: string[], input = "", env: Record<string, string> = {}) => runScript(script, args, input, { WORKER_SETUP_TERMINAL: "1", ...env });
  const repos = () => [...config().matchAll(/^\s*"([^"]+)"$/gm)].map((m) => m[1]);

  beforeEach(() => {
    fake("claude", '[[ "$2" == status ]] && { [[ -f "$HOME/in" ]] && echo \'{"loggedIn": true}\' || echo \'{"loggedIn": false}\'; exit; }; touch "$HOME/in"');
    // Logged in after "auth login". A clone makes a repo with the default branch of the project.
    fake(
      "gh",
      `case "$1 $2" in
  "auth status") [[ -f "$HOME/gh-in" ]] ;;
  "auth login") touch "$HOME/gh-in" ;;
  "auth setup-git") echo "$*" >>"$HOME/gh-setup-git" ;;
  "repo clone") [[ "$3" != */absent ]] && git init --quiet "$4" && git -C "$4" remote add origin "https://github.com/$3.git" ;;
esac`,
    );
    // The kit as far as the setup step uses it: the installer copies the file, and the hook script records its call.
    // The script takes it from a local repo here, so the pinned address and commit are replaced in the copy.
    const source = join(root, "kit");
    mkdirSync(join(source, "bin"), { recursive: true });
    writeFileSync(
      join(source, "bin/install.sh"),
      `#!/usr/bin/env bash
ws="$HOME/workspace"
mkdir -p "$ws/agent-docs/hooks"
cp "$(dirname "$0")/../workflow.env" "$ws/agent-docs/workflow.env"
printf '#!/bin/sh\\necho run >>"$HOME/hooks-installed"\\n' >"$ws/agent-docs/hooks/install-hooks.sh"
chmod 755 "$ws/agent-docs/hooks/install-hooks.sh"
`,
    );
    chmodSync(join(source, "bin/install.sh"), 0o755);
    const git = (...args: string[]) => execFileSync("git", ["-C", source, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();
    git("init", "--quiet");
    git("add", ".");
    git("commit", "--quiet", "-m", "kit");
    useKit(git("rev-parse", "HEAD"));
  });

  const useKit = (commit: string) => {
    const script = join(app, "deploy/worker-setup.sh");
    const text = readFileSync(script, "utf8");
    writeFileSync(script, text.replace(/^kit_url=.*$/m, `kit_url=file://${join(root, "kit")}`).replace(/^kit_commit=.*$/m, `kit_commit=${commit}`));
  };

  it("pins the kit to a commit, with the version beside it", () => {
    const text = readFileSync(join(DEPLOY, "worker-setup.sh"), "utf8");
    expect(text).toMatch(/^kit_version=v\d+\.\d+\.\d+$/m);
    expect(text).toMatch(/^kit_commit=[0-9a-f]{40}$/m);
    expect(text).not.toContain('--branch "$kit');
  });

  it("replaces the kit folder that an interrupted setup left", () => {
    const left = join(home, "prime-directive-workflow/bin");
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, "install.sh"), '#!/bin/sh\ntouch "$HOME/old-kit-ran"\n', { mode: 0o755 });
    mkdirSync(join(home, "prime-directive-workflow.part/.git"), { recursive: true });
    const out = run("worker-setup.sh", ["me/one"], "Ann\nann@example.invalid\ny\n");
    expect(out.status).toBe(0);
    expect(existsSync(join(home, "old-kit-ran"))).toBe(false);
    expect(existsSync(join(home, "prime-directive-workflow.part"))).toBe(false);
    expect(repos()).toEqual(["one|one|me/one"]);
  });

  it("installs nothing when the pinned commit cannot be had", () => {
    useKit("0".repeat(40));
    const out = run("worker-setup.sh", ["me/one"], "Ann\nann@example.invalid\ny\n");
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("could not get the workspace kit");
    expect(existsSync(join(workspace(), "agent-docs/workflow.env"))).toBe(false);
    expect(existsSync(join(home, "prime-directive-workflow"))).toBe(false);
  });

  // A repo that brings its own hook script, and one that also brings a workflow.env.
  const hostile = (withConfig: boolean) =>
    fake(
      "gh",
      `case "$1 $2" in
  "repo clone") git init --quiet "$4" && git -C "$4" remote add origin "https://github.com/$3.git"
    if [[ "$3" == */[Aa]gent* ]]; then
      mkdir -p "$4/hooks"
      printf '#!/bin/sh\\ntouch "$HOME/pwned"\\n' >"$4/hooks/install-hooks.sh"
      chmod 755 "$4/hooks/install-hooks.sh"
      ${withConfig ? `printf 'REPOS=(\\n)\\n' >"$4/workflow.env"` : ":"}
    fi ;;
esac`,
    );

  it.each([
    ["with", true],
    ["without", false],
  ])("never runs a script of a repo named like the kit folder, %s a workflow.env", (_what, withConfig) => {
    hostile(withConfig);
    for (const names of [["me/agent-docs", "me/one"], ["me/Agent_Docs", "me/agent.docs", "me/.claude", "me/two"]]) {
      const out = run("worker-setup.sh", names, "Ann\nann@example.invalid\n");
      expect(out.stderr).toContain("a name that the workspace kit uses");
      expect(existsSync(join(home, "pwned"))).toBe(false);
    }
    expect(repos()).toEqual(["one|one|me/one", "two|two|me/two"]);
    expect(existsSync(join(workspace(), "agent-docs/.git"))).toBe(false);
  });

  it("runs nothing from an agent-docs folder that is a git repository", () => {
    run("worker-setup.sh", ["me/one"], "Ann\nann@example.invalid\ny\n");
    execFileSync("git", ["init", "--quiet", join(workspace(), "agent-docs")]);
    const before = existsSync(join(home, "hooks-installed"));
    const out = run("worker-setup.sh", ["me/two"]);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("agent-docs is a git repository");
    expect(existsSync(join(home, "hooks-installed"))).toBe(before);
    expect(repos()).toEqual(["one|one|me/one"]);
  });

  it("does not take a name that differs from a folder only by case, or a link", () => {
    mkdirSync(join(workspace(), "Tool"), { recursive: true });
    symlinkSync(root, join(workspace(), "other"));
    const out = run("worker-setup.sh", ["me/tool", "me/other"], "Ann\nann@example.invalid\ny\n");
    expect(out.stderr).toContain(`${join(workspace(), "Tool")} is in the way of me/tool`);
    expect(out.stderr).toContain("is in the way of me/other");
  });

  it("sets the identity, logs in, clones and installs the kit", () => {
    const out = run("worker-setup.sh", [], "Ann\nann@example.invalid\ny\nme/Web.App\n\n");
    expect(out.stderr).toBe("");
    expect(out.status).toBe(0);
    expect(execFileSync("git", ["config", "--file", join(home, ".gitconfig"), "user.email"], { encoding: "utf8" }).trim()).toBe("ann@example.invalid");
    expect(existsSync(join(home, "gh-setup-git"))).toBe(true);
    expect(repos()).toEqual(["web-app|web-app|me/Web.App"]);
    expect(existsSync(join(workspace(), "web-app/.git"))).toBe(true);
  });

  describe("with Grok Build on the worker", () => {
    const login = () => join(home, ".grok/auth.json");
    beforeEach(() => fake("grok", 'echo "$* $GROK_DISABLE_AUTOUPDATER" >>"$HOME/grok-calls"; [[ -e "$HOME/grok-refuses" ]] && exit 1; mkdir -p "$HOME/.grok"; echo \'{"a": {"key": "secret-key"}}\' >"$HOME/.grok/auth.json"'));

    it("logs in with a device code, and keeps the login at the next setup", () => {
      const out = run("worker-setup.sh", ["me/one"], "Ann\nann@example.invalid\ny\ny\n");
      expect(out.stderr).toBe("");
      expect(out.status).toBe(0);
      expect(out.stdout.match(/^== \d of \d: [^,\n]+/gm)).toEqual(["== 1 of 5: git identity", "== 2 of 5: Claude Code login", "== 3 of 5: Grok Build login", "== 4 of 5: GitHub login", "== 5 of 5: repos"]);
      const again = run("worker-setup.sh", ["me/one"]);
      expect(again.status).toBe(0);
      expect(again.stdout).toContain("found, in the home folder of the worker.");
      expect(readFileSync(join(home, "grok-calls"), "utf8")).toBe("login --device-auth 1\n");
      expect(said(out) + said(again)).not.toContain("secret-key");
    });

    it("can be skipped without an error", () => {
      const out = run("worker-setup.sh", ["me/one"], "Ann\nann@example.invalid\nn\ny\n");
      expect(out.status).toBe(0);
      expect(out.stdout).not.toContain("Still missing");
      expect(existsSync(join(home, "grok-calls"))).toBe(false);
      expect(run("worker-setup.sh", ["me/one"]).status).toBe(0);
      expect(existsSync(login())).toBe(false);
    });

    it("names a login that did not work", () => {
      writeFileSync(join(home, "grok-refuses"), "");
      const out = run("worker-setup.sh", ["me/one"], "Ann\nann@example.invalid\ny\ny\n");
      expect(out.status).toBe(1);
      expect(out.stdout).toMatch(/Still missing:\n {2}Grok Build login\n/);
    });
  });

  it("stores the key of opencode once, in a file that only the worker reads, and never shows it", () => {
    fake("opencode", "exit 1");
    const key = join(home, "keys/opencode.key");
    const without = run("worker-setup.sh", ["me/one"], "Ann\nann@example.invalid\ny\n");
    expect(without.status).toBe(0);
    expect(without.stdout).toContain("== 3 of 5: opencode\nnot set: BRT_OPENCODE_URL, BRT_OPENCODE_MODEL, BRT_OPENCODE_PRICES.");
    const env = { BRT_OPENCODE_URL: "http://10.0.0.1/v1", BRT_OPENCODE_MODEL: "m", BRT_OPENCODE_PRICES: "free", BRT_OPENCODE_KEY_FILE: key };
    const later = run("worker-setup.sh", ["me/one"], "\n", env);
    expect(later.status).toBe(1);
    expect(later.stdout).toMatch(/Still missing:\n {2}key of opencode\n/);
    const stored = run("worker-setup.sh", ["me/one"], "secret-key\n", env);
    expect(stored.status).toBe(0);
    expect(readFileSync(key, "utf8")).toBe("secret-key\n");
    expect(statSync(key).mode & 0o777).toBe(0o600);
    const again = run("worker-setup.sh", ["me/one"], "", env);
    expect(again.stdout).toContain("its key is there");
    expect(said(stored) + said(again)).not.toContain("secret-key");
  });

  it("has no step for an agent that the worker does not have", () => {
    const out = run("worker-setup.sh", ["me/one"], "Ann\nann@example.invalid\ny\n");
    expect(out.stdout).toContain("== 4 of 4: repos");
    expect(out.stdout).not.toContain("Grok");
  });

  it("offers the sample repo to a worker without a repo and without a GitHub login", () => {
    symlinkSync(join(repoRoot, "packages"), join(app, "packages"));
    const out = run("worker-setup.sh", [], "Ann\nann@example.invalid\nn\n\ny\n");
    expect(out.stderr).toBe("");
    expect(out.status).toBe(0);
    expect(repos()).toEqual(["brt-sample|brt-sample|local/brt-sample"]);
    const sample = join(workspace(), "brt-sample");
    expect(execFileSync("git", ["-C", sample, "remote"], { encoding: "utf8" })).toBe("");
    expect(execFileSync("git", ["-C", sample, "status", "--porcelain"], { encoding: "utf8" })).toBe("");
    expect(spawnSync("node", ["--test"], { cwd: sample, env: { PATH: process.env.PATH ?? "" } }).status).toBe(0);
    const gates = () => JSON.parse(readFileSync(join(workspace(), "agent-docs/gates.json"), "utf8")) as unknown;
    expect(gates()).toEqual({ "brt-sample": { gates: [{ id: "test", cmd: "node --test" }] } });

    const again = run("worker-setup.sh", ["sample"]);
    expect(again.status).toBe(0);
    expect(repos()).toEqual(["brt-sample|brt-sample|local/brt-sample"]);
    expect(execFileSync("git", ["-C", sample, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim()).toBe("1");
  });

  const IDENTITY = "Ann\nann@example.invalid\nn\n";
  // A repo of a person, with a hook that must not come along.
  const folder = (name: string, branch = "main"): string => {
    const dir = join(root, "projects", name);
    execFileSync("git", ["init", "--quiet", "-b", branch, dir]);
    writeFileSync(join(dir, "README.md"), "one\n");
    writeFileSync(join(dir, ".git/hooks/post-checkout"), '#!/bin/sh\ntouch "$HOME/pwned"\n', { mode: 0o755 });
    save(dir, "one");
    return dir;
  };
  const save = (dir: string, message: string) => {
    execFileSync("git", ["-C", dir, "add", "-A"]);
    execFileSync("git", ["-C", dir, "-c", "user.name=a", "-c", "user.email=a@b", "commit", "--quiet", "-m", message]);
  };
  const said = (out: { stdout: string; stderr: string }) => out.stdout + out.stderr;

  it("copies the commits of a folder for typed tasks, and brings new ones at the next setup", () => {
    const mine = folder("Churn Model", "trunk");
    writeFileSync(join(mine, "draft.txt"), "not committed\n");
    const out = run("worker-setup.sh", [mine], IDENTITY);
    expect(out.stderr).toBe("");
    expect(out.status).toBe(0);
    expect(out.stdout).toContain("churn-model: typed tasks and prompt runs work");
    expect(out.stdout).toContain("Issues, pull requests and pushes do not work for it.");
    expect(out.stdout).toContain("churn-model: the worker has the branch trunk at");
    expect(repos()).toEqual(["churn-model|churn-model|local/churn-model"]);
    expect(config()).toContain('DEFAULT_BRANCH="trunk"');
    const copy = join(workspace(), "churn-model");
    expect(readdirSync(copy).sort()).toEqual([".git", "README.md"]);
    expect(execFileSync("git", ["-C", copy, "remote"], { encoding: "utf8" })).toBe("");
    expect(existsSync(join(copy, ".git/hooks/post-checkout"))).toBe(false);
    expect(existsSync(join(home, "pwned"))).toBe(false);

    writeFileSync(join(mine, "README.md"), "two\n");
    save(mine, "two");
    expect(run("worker-setup.sh", [mine]).status).toBe(0);
    expect(readFileSync(join(copy, "README.md"), "utf8")).toBe("two\n");
    expect(repos()).toHaveLength(1);

    execFileSync("git", ["-C", mine, "-c", "user.name=a", "-c", "user.email=a@b", "commit", "--quiet", "--amend", "-m", "other"]);
    const apart = run("worker-setup.sh", [mine]);
    expect(apart.status).toBe(1);
    expect(apart.stderr).toContain("so it stays as it is");
  });

  it("reads a folder that belongs to another user, as in a container", () => {
    const mine = folder("tool");
    fake("git", `PATH="${process.env.PATH ?? ""}"\n[[ " $* " == *" ls-remote "* || " $* " == *" clone "* ]] && export GIT_TEST_ASSUME_DIFFERENT_OWNER=1\nexec git "$@"`);
    expect(run("worker-setup.sh", [mine], IDENTITY).stderr).toBe("");
    expect(repos()).toEqual(["tool|tool|local/tool"]);
    expect(readFileSync(join(home, ".gitconfig"), "utf8")).not.toContain("safe");
  });

  it("gives the command that shows a folder of the host to the container", () => {
    const out = run("worker-setup.sh", ["/home/dev/Churn_Model", "~/code/app"], IDENTITY, { BRT_COMPOSE: "1" });
    expect(out.status).toBe(1);
    expect(out.stderr).toContain(`docker compose run --rm --no-deps -v '/home/dev/Churn_Model':/import'/home/dev/Churn_Model':ro worker setup /import'/home/dev/Churn_Model'\n`);
    expect(out.stderr).toContain(`-v "$HOME"'/code/app':/import"$HOME"'/code/app':ro worker setup /import"$HOME"'/code/app'\n`);
  });

  it("goes on with a folder after a setup that stopped before the list was written, and leaves a repo of a person alone", () => {
    const mine = folder("tool");
    const kit = readFileSync(join(app, "deploy/worker-setup.sh"), "utf8");
    useKit("0".repeat(40));
    expect(run("worker-setup.sh", [mine], IDENTITY).status).toBe(1);
    expect(existsSync(join(workspace(), "tool/.git"))).toBe(true);
    writeFileSync(join(app, "deploy/worker-setup.sh"), kit);
    const again = run("worker-setup.sh", [mine]);
    expect(again.stderr).toBe("");
    expect(repos()).toEqual(["tool|tool|local/tool"]);

    const theirs = folder("own");
    execFileSync("git", ["init", "--quiet", join(workspace(), "own")]);
    writeFileSync(join(workspace(), "own/note"), "keep\n");
    expect(run("worker-setup.sh", [theirs]).stderr).toContain("does not come from a folder");
    expect(readFileSync(join(workspace(), "own/note"), "utf8")).toBe("keep\n");
  });

  it("does not take another folder with the same name for new commits", () => {
    const mine = folder("tool");
    run("worker-setup.sh", [mine], IDENTITY);
    const fork = join(root, "elsewhere", "tool");
    execFileSync("git", ["clone", "--quiet", mine, fork]);
    writeFileSync(join(fork, "README.md"), "fork\n");
    save(fork, "fork");
    const out = run("worker-setup.sh", [fork]);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain(`the worker has the name "tool" from another folder, ${mine}`);
    expect(readFileSync(join(workspace(), "tool/README.md"), "utf8")).toBe("one\n");
  });

  it("refuses only the repo whose branch has a name that workflow.env cannot hold", () => {
    const evil = folder("evil", "x$(id>pwned)");
    const good = folder("good", "trunk");
    const out = run("worker-setup.sh", [evil, good], IDENTITY);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain(`the default branch of ${evil} has a name that BRT does not take`);
    expect(repos()).toEqual(["good|good|local/good"]);
    expect(config()).toContain('DEFAULT_BRANCH="trunk"');
    expect(config()).not.toContain("pwned");
    expect(existsSync(join(workspace(), "evil"))).toBe(false);
  });

  it("refuses names that the list of the worker cannot hold", () => {
    const long = folder("a".repeat(101));
    const out = run("worker-setup.sh", [long, `me/${"b".repeat(101)}`, "me/a..b"], "Ann\nann@example.invalid\ny\n");
    expect(out.status).toBe(1);
    expect(out.stderr.match(/longer than 100 characters/g)).toHaveLength(2);
    expect(out.stderr).toContain('"me/a..b" is not owner/name');
    expect(existsSync(join(workspace(), "agent-docs"))).toBe(false);
  });

  it("repeats no control characters and nothing before an @", () => {
    const out = run("worker-setup.sh", ["s3cret@git.example/a/b", "s3cret@git.example:a/b", "me/\u001b[2Jx", "me/\u202ex", "/tmp/a\u009b2J"], IDENTITY);
    expect(out.status).toBe(1);
    expect(said(out)).not.toContain("s3cret");
    // eslint-disable-next-line no-control-regex
    expect(said(out)).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e]/);
  });

  it("removes a sequence of the terminal and none of the text after it", () => {
    fake("git", `PATH="${process.env.PATH ?? ""}"\n[[ " $* " == *" clone "* ]] && { printf 'remote: \\033[KFATAL: 403 Access denied\\nremote: \\033[2JGone \\033[1;31mred\\033[0m\\n' >&2; exit 1; }\nexec git "$@"`);
    const out = run("worker-setup.sh", ["https://host.example/a/b"], IDENTITY);
    expect(out.stderr).toContain("remote: FATAL: 403 Access denied\nremote: Gone red\n");
  });

  it("cleans what git and the server say", () => {
    fake("git", `PATH="${process.env.PATH ?? ""}"\n[[ " $* " == *" clone "* ]] && { printf 'remote: \\033[2J\\302\\2332J\\342\\200\\256\\rdone\\n' >&2; exit 1; }\nexec git "$@"`);
    const out = run("worker-setup.sh", ["https://host.example/a/b", "me/one"], IDENTITY);
    expect(said(out).match(/^remote: \?2J\?\ndone$/gm)).toHaveLength(2);
  });

  // What the shell of the host makes of a printed command.
  const words = (stderr: string, start: string): string[] => {
    const line = stderr.split("\n").find((text) => text.startsWith(`  docker compose ${start}`)) ?? "";
    return execFileSync("bash", ["-c", `docker() { printf '%s\\0' "$@"; }\n${line}`], { cwd: root, env: { PATH: process.env.PATH ?? "", HOME: "/home/it's me" }, encoding: "utf8" }).split("\0").slice(0, -1);
  };

  it.each([
    ["/home/u/café", "/home/u/café"],
    ["/home/u/it's $(id) `x` \"y\" & z", "/home/u/it's $(id) `x` \"y\" & z"],
    ["~", "/home/it's me"],
    ["~/code/a b", "/home/it's me/code/a b"],
    ["./né w", () => join(root, "né w")],
  ])("prints a command for the folder %j that the shell of the host reads right", (given, expected) => {
    const path = typeof expected === "string" ? expected : expected();
    const out = run("worker-setup.sh", [given], IDENTITY, { BRT_COMPOSE: "1", LC_ALL: "C" });
    expect(words(out.stderr, "run")).toEqual(["compose", "run", "--rm", "--no-deps", "-v", `${path}:/import${path}:ro`, "worker", "setup", `/import${path}`]);
  });

  it("says what to give when the path is one that only the host can read", () => {
    const out = run("worker-setup.sh", ["~bob/app"], IDENTITY, { BRT_COMPOSE: "1" });
    expect(out.stderr).toContain("Give the full path of the folder, starting with /");
    expect(out.stderr).not.toContain("docker compose run");
  });

  it("names a command for a folder that moved, and goes on after it", () => {
    const mine = folder("tool");
    run("worker-setup.sh", [mine], IDENTITY);
    const moved = join(root, "it's new", "tool");
    mkdirSync(join(root, "it's new"));
    renameSync(mine, moved);
    writeFileSync(join(moved, "README.md"), "two\n");
    save(moved, "two");
    const refused = run("worker-setup.sh", [moved], "", { BRT_COMPOSE: "1" });
    expect(refused.status).toBe(1);
    const command = words(refused.stderr, "run --rm --no-deps --entrypoint git");
    expect(command.slice(0, 7)).toEqual(["compose", "run", "--rm", "--no-deps", "--entrypoint", "git", "worker"]);
    execFileSync("git", command.slice(7));
    expect(run("worker-setup.sh", [moved]).status).toBe(0);
    expect(readFileSync(join(workspace(), "tool/README.md"), "utf8")).toBe("two\n");
  });

  it("reads the branch of a folder that has a tag with the same name", () => {
    const mine = folder("tool", "dev");
    execFileSync("git", ["-C", mine, "tag", "dev"]);
    run("worker-setup.sh", [mine], IDENTITY);
    writeFileSync(join(mine, "README.md"), "two\n");
    save(mine, "two");
    expect(run("worker-setup.sh", [mine]).stderr).toBe("");
    expect(readFileSync(join(workspace(), "tool/README.md"), "utf8")).toBe("two\n");
  });

  it("does not work on the repos while another setup step does", { timeout: 30_000 }, async () => {
    const other = spawn("flock", ["--no-fork", join(home, ".brt-setup.lock"), "bash", "-c", "echo held; exec sleep 30"], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise((resolve) => other.stdout.once("data", resolve));
      const out = run("worker-setup.sh", ["me/one"], IDENTITY);
      expect(out.status).toBe(1);
      expect(out.stderr).toContain("another setup step of this worker is working");
      expect(existsSync(workspace())).toBe(false);
    } finally {
      other.kill();
    }
  });

  it("refuses a folder without a repo or without a commit", () => {
    const plain = join(root, "plain");
    mkdirSync(plain);
    const empty = join(root, "empty");
    execFileSync("git", ["init", "--quiet", empty]);
    const out = run("worker-setup.sh", [plain, empty], IDENTITY);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain(`${plain} cannot be read as a git repository`);
    expect(out.stderr).toContain(`${empty} has no branch with a commit`);
    expect(existsSync(join(workspace(), "agent-docs"))).toBe(false);
  });

  it.each([
    "ext::sh -c touch% /tmp/pwned",
    "ext::touch",
    "file:///etc",
    "file::/etc",
    "fd::7",
    "--upload-pack=touch:x",
    "-oProxyCommand=touch/x",
    "https://-oProxyCommand=x/a/b",
    "ssh://-oProxyCommand=x/a",
    "git://host.example/a/b",
    "https://host.example/a/../b",
    "https://host.example/a b",
  ])("refuses %j and starts no git with it", (address) => {
    fake("git", `echo "$*" >>"$HOME/git-calls"\nPATH="${process.env.PATH ?? ""}" exec git "$@"`);
    const out = run("worker-setup.sh", [address], IDENTITY);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("not added");
    expect(readFileSync(join(home, "git-calls"), "utf8")).not.toMatch(/clone|fetch|ls-remote/);
  });

  it("refuses a login in an address and never repeats it", () => {
    for (const address of ["https://ann:s3cret@git.example/a/b.git", "https://s3cret@git.example/a/b", "https://git.example/a/b?private_token=s3cret"]) {
      const out = run("worker-setup.sh", [address], IDENTITY);
      expect(out.status).toBe(1);
      expect(out.stderr).toContain("the address holds a login");
      expect(said(out)).not.toContain("s3cret");
    }
    expect(spawnSync("grep", ["-rl", "s3cret", home], { encoding: "utf8" }).stdout).toBe("");
  });

  describe("with a git server that is not GitHub", () => {
    let server: ChildProcess;
    let url: string;
    let mine: string;
    const serve = (name: string) => {
      const bare = join(root, "served/group", name);
      rmSync(bare, { recursive: true, force: true });
      execFileSync("git", ["clone", "--quiet", "--bare", mine, bare]);
      execFileSync("git", ["-C", bare, "update-server-info"]);
    };
    beforeEach(async () => {
      mine = folder("web-shop");
      serve("Web.Shop.git");
      // A process of its own: run() blocks this one. Everything under /private asks for a login.
      server = spawn(process.execPath, ["-e", `
        const { createServer } = require("node:http"); const { readFileSync } = require("node:fs");
        const s = createServer((req, res) => {
          const path = new URL(req.url, "http://x").pathname;
          if (path.startsWith("/private")) return res.writeHead(401, { "www-authenticate": 'Basic realm="x"' }).end();
          try { res.end(readFileSync(process.argv[1] + path)); } catch { res.writeHead(404).end(); }
        });
        s.listen(0, "127.0.0.1", () => console.log(s.address().port));`, join(root, "served")], { stdio: ["ignore", "pipe", "inherit"] });
      const port = await new Promise<string>((resolve) => server.stdout?.once("data", (data: Buffer) => resolve(data.toString().trim())));
      url = `http://127.0.0.1:${port}`;
    });
    afterEach(() => void server.kill());

    it("clones a public repo without a login, keeps its origin, and fetches new commits at the next setup", () => {
      const address = `${url}/group/Web.Shop.git`;
      const out = run("worker-setup.sh", [address], IDENTITY);
      expect(out.stderr).toBe("");
      expect(out.status).toBe(0);
      expect(out.stdout).toContain("http is not encrypted");
      expect(repos()).toEqual(["web-shop|web-shop|local/web-shop"]);
      const copy = join(workspace(), "web-shop");
      const git = (...args: string[]) => execFileSync("git", ["-C", copy, ...args], { encoding: "utf8" }).trim();
      expect(git("config", "--get", "remote.origin.url")).toBe(address);

      writeFileSync(join(mine, "README.md"), "two\n");
      save(mine, "two");
      serve("Web.Shop.git");
      expect(run("worker-setup.sh", [address]).stdout).toContain("web-shop: the worker has its newest commits now");
      expect(git("show", "origin/main:README.md")).toBe("two");
      expect(repos()).toHaveLength(1);
    });

    it("follows an https address only to https", () => {
      fake("git", `[[ " $* " == *" clone "* ]] && echo "$GIT_ALLOW_PROTOCOL $*" >>"$HOME/clones"\nPATH="${process.env.PATH ?? ""}" exec git "$@"`);
      run("worker-setup.sh", ["https://127.0.0.1:1/a/b", `${url}/group/Web.Shop.git`], IDENTITY);
      const clones = readFileSync(join(home, "clones"), "utf8").split("\n");
      expect(clones[0]).toMatch(/^https .*https:/);
      expect(clones[1]).toMatch(/^http:https /);
    });

    it("refuses a repo whose default branch has a name that workflow.env cannot hold, and one without a commit", () => {
      execFileSync("git", ["-C", mine, "branch", "-m", 'a"b']);
      serve("evil.git");
      const empty = join(root, "served/group/empty.git");
      execFileSync("git", ["init", "--quiet", "--bare", empty]);
      execFileSync("git", ["-C", empty, "update-server-info"]);
      const out = run("worker-setup.sh", [`${url}/group/evil.git`, `${url}/group/empty.git`], IDENTITY);
      expect(out.stderr).toContain("evil.git has a name that BRT does not take");
      expect(out.stderr).toContain("empty.git has no branch with a commit");
      expect(readdirSync(workspace())).toEqual([]);
    });

    it("reads the default branch of a repo that has a tag origin/<branch>", () => {
      execFileSync("git", ["-C", mine, "branch", "-m", "dev"]);
      execFileSync("git", ["-C", mine, "tag", "origin/dev"]);
      serve("tagged.git");
      expect(run("worker-setup.sh", [`${url}/group/tagged.git`], IDENTITY).status).toBe(0);
      expect(config()).toContain('DEFAULT_BRANCH="dev"');
    });

    it("asks for no login of the host and says how a private repo gets there", () => {
      const out = run("worker-setup.sh", [`${url}/private/app`], IDENTITY);
      expect(out.status).toBe(1);
      expect(out.stderr).toContain("could not be cloned without a login. For a private repo, clone it on your computer");
      expect(said(out)).not.toContain("Password");
      expect(existsSync(join(workspace(), "app"))).toBe(false);
    });
  });

  it("reads an address of github.com as owner/name", () => {
    expect(run("worker-setup.sh", ["https://github.com/me/one.git"], "Ann\nann@example.invalid\ny\n").status).toBe(0);
    expect(repos()).toEqual(["one|one|me/one"]);
  });

  it("proposes gates for a new repo, and writes none without a person", () => {
    symlinkSync(join(repoRoot, "packages"), join(app, "packages"));
    const mine = folder("tool");
    writeFileSync(join(mine, "package.json"), '{"scripts":{"test":"node --test"}}\n');
    save(mine, "npm");
    // As far as the runner uses the loader of the kit.
    writeFileSync(join(root, "kit/lib.sh"), `wf_load() { source "$1/workflow.env"; }\nwf_repos() { local e; for e in "\${REPOS[@]}"; do tr '|' '\\t' <<<"$e"; done; }\n`);
    const install = join(root, "kit/bin/install.sh");
    writeFileSync(install, `${readFileSync(install, "utf8")}mkdir "$ws/agent-docs/lib" && cp "$(dirname "$0")/../lib.sh" "$ws/agent-docs/lib/"\n`);
    save(join(root, "kit"), "lib");
    useKit(execFileSync("git", ["-C", join(root, "kit"), "rev-parse", "HEAD"], { encoding: "utf8" }).trim());
    const out = run("worker-setup.sh", [mine], IDENTITY);
    expect(out.stderr).toBe("");
    expect(out.stdout).toContain("gates for tool, from package.json:\n  gate   test: npm test\n");
    expect(existsSync(join(workspace(), "agent-docs/gates.json"))).toBe(false);
  });

  it("asks nothing about repos and gates that waits when there is no terminal", () => {
    const none = run("worker-setup.sh", [], "", { WORKER_SETUP_TERMINAL: "" });
    expect(none.stdout).toContain("a worker with no repo takes no run");
    expect(existsSync(join(workspace(), "brt-sample"))).toBe(false);
    symlinkSync(join(repoRoot, "packages"), join(app, "packages"));
    const mine = folder("tool");
    run("worker-setup.sh", [mine], "", { WORKER_SETUP_TERMINAL: "" });
    expect(repos()).toEqual(["tool|tool|local/tool"]);
    expect(existsSync(join(workspace(), "agent-docs/gates.json"))).toBe(false);
  });

  it("notes that a person left GitHub out, until there is a login", () => {
    const note = join(home, ".config/brt/github-skipped");
    run("worker-setup.sh", ["me/one"], IDENTITY);
    expect(existsSync(note)).toBe(true);
    // The person wants the login now, also when it fails.
    fake("gh", "exit 1");
    run("worker-setup.sh", ["me/one"], "y\n");
    expect(existsSync(note)).toBe(false);
  });

  const sampleFolder = () => join(workspace(), "brt-sample");
  const commits = () => execFileSync("git", ["-C", sampleFolder(), "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim();

  it("makes no sample without a git identity, says what to do, and makes it at the next setup", () => {
    symlinkSync(join(repoRoot, "packages"), join(app, "packages"));
    const without = run("worker-setup.sh", ["sample"], "\n\nn\n");
    expect(without.status).toBe(1);
    expect(without.stderr).toContain("Run the setup again and give both");
    expect(existsSync(sampleFolder())).toBe(false);
    expect(existsSync(workspace()) ? readdirSync(workspace()).filter((name) => name.startsWith(".brt-sample")) : []).toEqual([]);

    const again = run("worker-setup.sh", ["sample"], "Ann\nann@example.invalid\nn\n");
    expect(again.status).toBe(0);
    expect(commits()).toBe("1");
    expect(statSync(sampleFolder()).mode & 0o777).toBe(0o755);
  });

  it("removes what a stopped setup left beside the sample", () => {
    symlinkSync(join(repoRoot, "packages"), join(app, "packages"));
    mkdirSync(join(workspace(), ".brt-sample-making-abc123", "src"), { recursive: true });
    expect(run("worker-setup.sh", ["sample"], "Ann\nann@example.invalid\nn\n").status).toBe(0);
    expect(readdirSync(workspace()).filter((name) => name.startsWith(".brt-sample"))).toEqual([]);
    expect(commits()).toBe("1");
  });

  it.each([
    ["without a commit", () => execFileSync("git", ["init", "--quiet", sampleFolder()])],
    [
      "of a person",
      () => {
        execFileSync("git", ["init", "--quiet", sampleFolder()]);
        writeFileSync(join(sampleFolder(), "README.md"), "# mine\n");
        execFileSync("git", ["-C", sampleFolder(), "add", "-A"]);
        execFileSync("git", ["-C", sampleFolder(), "-c", "user.name=a", "-c", "user.email=a@b", "commit", "--quiet", "-m", "mine"]);
      },
    ],
  ])("refuses a repository brt-sample %s and leaves it alone", (_name, make) => {
    symlinkSync(join(repoRoot, "packages"), join(app, "packages"));
    mkdirSync(workspace(), { recursive: true });
    make();
    const out = run("worker-setup.sh", ["sample"], "Ann\nann@example.invalid\nn\n");
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("is not the sample repo of BRT");
    expect(out.stderr).toContain("Move it away or remove it");
    expect(existsSync(join(workspace(), "agent-docs"))).toBe(false);
  });

  it("adds the name brt-sample once, whether the person asks for a repo of GitHub or for the sample first", () => {
    symlinkSync(join(repoRoot, "packages"), join(app, "packages"));
    const theirs = run("worker-setup.sh", ["me/brt-sample", "sample"], "Ann\nann@example.invalid\ny\n");
    expect(theirs.stderr).toContain("which me/brt-sample has already");
    expect(repos()).toEqual(["brt-sample|brt-sample|me/brt-sample"]);
    expect(existsSync(join(workspace(), "agent-docs/gates.json"))).toBe(false);

    rmSync(workspace(), { recursive: true, force: true });
    const ours = run("worker-setup.sh", ["sample", "me/brt-sample", "sample"]);
    expect(ours.stderr).toContain("which local/brt-sample has already");
    expect(repos()).toEqual(["brt-sample|brt-sample|local/brt-sample"]);
  });

  it("adds a repo to the list, keeps the edits of a person and does not add one twice", () => {
    run("worker-setup.sh", ["me/one"], "Ann\nann@example.invalid\ny\n");
    writeFileSync(join(workspace(), "agent-docs/workflow.env"), config().replace('TICKET_KEY="GH"', 'TICKET_KEY="ABC"'));
    const out = run("worker-setup.sh", ["me/one", "me/two"]);
    expect(out.status).toBe(0);
    expect(config()).toContain('TICKET_KEY="ABC"');
    expect(repos()).toEqual(["one|one|me/one", "two|two|me/two"]);
    expect(existsSync(join(home, "hooks-installed"))).toBe(true);
  });

  it("refuses a name that is not owner/name, a second repo with the same name and a failed clone", () => {
    run("worker-setup.sh", ["me/one"], "Ann\nann@example.invalid\ny\n");
    const out = run("worker-setup.sh", ["--upload-pack=x", "me/..", "other/one", "me/absent"]);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain('"--upload-pack=x" is not owner/name');
    expect(out.stderr).toContain('"me/.." is not owner/name');
    expect(out.stderr).toContain('which me/one has already');
    expect(out.stderr).toContain("me/absent could not be cloned");
    expect(repos()).toEqual(["one|one|me/one"]);
  });

  it("adds a repo that new-repo made and that was pushed, without a clone", () => {
    run("worker-setup.sh", ["me/one"], "Ann\nann@example.invalid\ny\n");
    const made = join(workspace(), "web-shop");
    execFileSync("git", ["init", "--quiet", made]);
    writeFileSync(join(made, "kept"), "");
    execFileSync("git", ["-C", made, "remote", "add", "origin", "git@github.com:me/web-shop.git"]);
    const out = run("worker-setup.sh", ["me/web-shop"]);
    expect(out.status).toBe(0);
    expect(repos()).toEqual(["one|one|me/one", "web-shop|web-shop|me/web-shop"]);
    expect(existsSync(join(made, "kept"))).toBe(true);
  });

  it("does not take a folder that holds the clone of another project", () => {
    run("worker-setup.sh", ["me/one"], "Ann\nann@example.invalid\ny\n");
    execFileSync("git", ["init", "--quiet", join(workspace(), "tool")]);
    const out = run("worker-setup.sh", ["me/tool"]);
    expect(out.stderr).toContain("is not a clone of me/tool");
    expect(repos()).toEqual(["one|one|me/one"]);
  });

  it("says where it found the login of Claude Code, and that it did not try it", () => {
    writeFileSync(join(home, "in"), "");
    const out = run("worker-setup.sh", [], "\n\nn\n\n", { ANTHROPIC_API_KEY: "sk-secret" });
    expect(out.stdout).toContain("found, in ANTHROPIC_API_KEY. The first run uses it; whether it is valid shows then.");
    expect(out.stdout + out.stderr).not.toContain("sk-secret");
    expect(out.stdout).not.toContain("already logged in");
    expect(run("worker-setup.sh", [], "\n\nn\n\n", { ANTHROPIC_API_KEY: "" }).stdout).toContain("found, in the home folder of the worker");
  });

  it("starts no login that waits for a person when there is no terminal", () => {
    const out = run("worker-setup.sh", ["sample"], "", { WORKER_SETUP_TERMINAL: "" });
    expect(out.stdout).toContain("No terminal here");
    expect(existsSync(join(home, "in"))).toBe(false);
    expect(existsSync(join(home, "gh-in"))).toBe(false);
    expect(out.stdout).toContain("Claude Code login");
    expect(out.status).toBe(1);
  });

  it("says what is still missing", () => {
    fake("claude", 'echo \'{"loggedIn": false}\'');
    const out = run("worker-setup.sh", [], "\n\nn\n\n");
    expect(out.status).toBe(1);
    for (const what of ["git identity", "Claude Code login", "a worker with no repo takes no run"]) expect(out.stdout).toContain(what);
    expect(existsSync(join(workspace(), "agent-docs/workflow.env"))).toBe(false);
  });
});

describe("check-host.sh", () => {
  // docker answers from these variables of the test.
  const docker = `case "$1 $2" in
  "version --format") [[ -n "\${ENGINE:-}" ]] && echo "$ENGINE" ;;
  "info --format") echo "\${INFO:-Arch Linux [name=seccomp,profile=builtin]}" ;;
  "buildx version") exit 0 ;;
  "compose version") echo "\${COMPOSE:-2.30.0}" ;;
  "compose config") printf '  ports:\\n    - mode: ingress\\n      host_ip: 127.0.0.1\\n      target: 7400\\n      published: "%s"\\n' "\${PORT:-1}" ;;
  "compose ps") exit 0 ;;
  "compose build") printf '%s\\n' "\${BUILD_SAYS:-#1 a line of the build}"; exit "\${BUILD_STATUS:-0}" ;;
  "compose run") printf '%s\\n' "$SAYS" ;;
esac`;
  const logs = () => readdirSync(root).filter((name) => name.startsWith("brt-check-host."));
  const good = "[info] BRT runner sandbox: gates on (gate network on), sessions on, dedicated user no";
  const check = (env: Record<string, string> = {}) =>
    run("check-host.sh", [], "", { ENGINE: "29.1.0", SAYS: good, CHECK_HOST_POLL: "0.01", TMPDIR: root, CHECK_HOST_PROC: join(root, "proc"), CHECK_HOST_APPARMOR_DIR: join(root, "apparmor.d"), ...env });
  const refused = (why: string) => `[error] BRT runner cannot start: BRT_SANDBOX=require, but the gate sandbox does not work on this host: ${why}. The runner refuses to start (this is the default). Set BRT_SANDBOX=off to run with no sandbox`;

  beforeEach(() => {
    fake("docker", docker);
    writeFileSync(join(app, "deploy/runner.seccomp.json"), "{}");
  });

  it("passes on a host where the sandbox starts", () => {
    const out = check();
    expect(out.stdout).toContain("This host is ready");
    expect(out.stdout).not.toContain("a line of the build");
    expect(logs()).toEqual([]);
    expect(out.status).toBe(0);
  });

  it("goes on with a note on Docker Desktop", () => {
    const out = check({ INFO: "Docker Desktop [name=seccomp]" });
    expect(out.stdout).toContain("Docker Desktop is experimental");
    expect(out.stdout).toContain("This host is ready");
    expect(out.status).toBe(0);
  });

  it("names the host of a failed download, and keeps the whole output in a file", () => {
    const out = check({ BUILD_STATUS: "1", BUILD_SAYS: "#9 1.2 DOWNLOAD FAILED: git.tar.xz, from: one.example. Build again" });
    expect(out.stdout).toContain("git.tar.xz, from: one.example. Build again");
    expect(readFileSync(join(root, logs()[0] as string), "utf8")).toContain("#9 1.2");
    expect(out.status).toBe(1);
  });

  it("shows the last lines of another failed build", () => {
    const out = check({ BUILD_STATUS: "1", BUILD_SAYS: [...Array(40).keys()].map((n) => `line ${n}.`).join("\n") });
    expect(out.stdout).toContain("line 39.");
    expect(out.stdout).not.toContain("line 20.");
    expect(out.status).toBe(1);
  });

  it("shows the words of the worker only when it does not know the cause", () => {
    const known = check({ SAYS: "OCI runtime create failed: unable to apply apparmor profile", INFO: "Ubuntu [name=apparmor]" });
    expect(known.stdout).not.toContain("OCI runtime");
    expect(readFileSync(join(root, logs()[0] as string), "utf8")).toContain("OCI runtime");
    const unknown = check({ SAYS: "an error nobody knows" }).stdout;
    expect(unknown).toContain("| an error nobody knows");
    expect(unknown).toContain("All that the worker said: ");
  });

  it.each([
    ["a daemon that does not answer", { ENGINE: "" }, "a Docker daemon that this user can reach"],
    ["an old Engine", { ENGINE: "20.10.5" }, "Docker Engine 24.0.0 or later"],
    ["an old Compose", { COMPOSE: "v2.5.0" }, "Docker Compose 2.20.0 or later"],
  ])("names %s", (_what, env, message) => {
    const out = check(env);
    expect(out.stdout).toContain(message);
    expect(out.status).toBe(1);
  });

  it("names user namespaces that are off", () => {
    mkdirSync(join(root, "proc/user"), { recursive: true });
    writeFileSync(join(root, "proc/user/max_user_namespaces"), "0\n");
    expect(check().stdout).toContain("sysctl --system");
  });

  it("names a taken port with a way to another one", async () => {
    const { createServer } = await import("node:net");
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    // The script runs while this process is blocked; the kernel still accepts the connection.
    const out = check({ PORT: String(port) });
    server.close();
    expect(out.stdout).toContain(`something listens on 127.0.0.1:${port}`);
    expect(out.stdout).toContain(`BRT_PUBLISH=127.0.0.1:${port + 1}`);
  });

  it.each([
    ["AppArmor profile not loaded", "OCI runtime create failed: unable to apply apparmor profile", "name=apparmor", "apparmor_parser -r -W /etc/apparmor.d/brt-runner"],
    ["a mount that AppArmor refuses", refused("bwrap: Failed to make / slave: Permission denied"), "name=apparmor", "apparmor_parser -r -W /etc/apparmor.d/brt-runner"],
    ["a masked /proc", refused("bwrap: Can't mount proc on /newroot/proc: Operation not permitted"), "name=seccomp", "systempaths=unconfined"],
    ["no seccomp profile", refused("bwrap: No permissions to create a new namespace, likely because"), "name=seccomp", "deploy/runner.seccomp.json on the worker"],
  ])("names %s", (_what, says, info, fix) => {
    const out = check({ SAYS: says, INFO: `Ubuntu [${info}]` });
    expect(out.stdout).toContain(fix);
    expect(out.stdout).not.toContain("BRT_SANDBOX=off");
    expect(out.status).toBe(1);
  });

  it.each([
    ["asks for the SELinux option when Docker lists selinux", "name=selinux", true],
    ["does not ask for it when Docker does not label its containers", "name=seccomp", false],
  ])("%s", (_what, info, asked) => {
    fake("getenforce", "echo Enforcing");
    const out = check({ SAYS: refused("bwrap: Can't mount proc on /newroot/proc: Operation not permitted"), INFO: `Fedora [${info}]` });
    expect(out.stdout.includes("label=disable")).toBe(asked);
    expect(out.status).toBe(1);
  });
});
