import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { repoRoot } from "@brt/testkit/sources";

const DEPLOY = join(repoRoot, "deploy");
const has = (program: string): boolean => spawnSync("bash", ["-c", `command -v ${program}`], { stdio: "ignore" }).status === 0;

// The binary can be installed and still unable to run: verify creates a path under /run, which a container may refuse.
function systemdAnalyzeSkip(): string | null {
  if (!has("systemd-analyze")) return "systemd-analyze is not installed";
  const dir = mkdtempSync(join(tmpdir(), "brt-systemd-analyze-"));
  try {
    const file = join(dir, "probe.service");
    writeFileSync(file, "[Unit]\nDescription=brt probe\n[Service]\nExecStart=/bin/true\n");
    const result = spawnSync("systemd-analyze", ["verify", file], { encoding: "utf8" });
    if (result.status === 0 && result.stderr === "") return null;
    const detail = (result.stderr || result.stdout || result.error?.message || "exited non-zero").trim().split("\n")[0];
    return `systemd-analyze verify cannot run here (${detail})`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const analyzeSkip = systemdAnalyzeSkip();
const hasAnalyze = analyzeSkip === null;
if (analyzeSkip) console.warn(`[install-unit.test] skipped: ${analyzeSkip}`);

describe("install-runner.sh unit values", () => {
  let root: string;
  let home: string;
  let installDir: string;
  let binDir: string;
  const odd = 'in st%h$x"q\\b';

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-install-unit-")));
    home = join(root, "home");
    installDir = join(root, odd);
    binDir = join(root, "bin dir%h");
    mkdirSync(home);
    mkdirSync(join(installDir, "deploy"), { recursive: true });
    mkdirSync(join(installDir, "node_modules/ws"), { recursive: true });
    mkdirSync(join(installDir, "node_modules/@anthropic-ai/claude-agent-sdk"), { recursive: true });
    for (const file of ["install-runner.sh", "brt-runner.service", "brt-runner-system.service", "runner.env.example"]) cpSync(join(DEPLOY, file), join(installDir, "deploy", file));
    mkdirSync(binDir);
    // One line and exit: the installer matches the login under pipefail, and a second line can make grep close the pipe early.
    writeFileSync(join(binDir, "claude"), "#!/bin/sh\nif [ \"$1\" = auth ]; then printf '%s\\n' '{\"loggedIn\": true}'; exit 0; fi\nprintf '%s\\n' 2.0.0\n");
    chmodSync(join(binDir, "claude"), 0o755);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const run = (args: string[], path = `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`) =>
    spawnSync("bash", [join(installDir, "deploy/install-runner.sh"), ...args], { env: { PATH: path, HOME: home, LC_ALL: "C.UTF-8" }, encoding: "utf8" });
  const verify = (unit: string) => {
    const file = join(root, "check", "brt-runner.service");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, unit);
    return spawnSync("systemd-analyze", ["verify", file], { encoding: "utf8" });
  };

  it("escapes % and quotes the values of the user unit", () => {
    const result = run(["--server", "wss://h:1", "--token", "t", "--machine-id", "m", "--apply"]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const unit = readFileSync(join(home, ".config/systemd/user/brt-runner.service"), "utf8");
    expect(unit).toContain(`WorkingDirectory=${root}/in st%%h$x"q\\b\n`);
    expect(unit).toContain(`Environment="PATH=${binDir.replace("%", "%%")}:`);
    expect(unit).toMatch(/^ExecStart="[^"%$]+" packages\/runner\/src\/main\.ts$/m);
    expect(unit).not.toMatch(/@[A-Z_]+@/);
    expect(unit).not.toContain("bin dir%h");
  });

  it("refuses a git that is too old, and warns about a version it cannot read", () => {
    const install = (said: string) => {
      writeFileSync(join(binDir, "git"), `#!/bin/sh\necho '${said}'\n`, { mode: 0o755 });
      return run(["--server", "wss://h:1", "--token", "t", "--machine-id", "m"]);
    };
    const old = install("git version 2.39.5 (Apple Git-154)");
    expect(old.status).toBe(1);
    expect(old.stdout).toContain("  FAIL    git version 2.39.5 (Apple Git-154) is too old: the runner needs git 2.41 or later to capture the changes of a run\n");
    const almost = install("git version 2.40.4");
    expect(almost.status).toBe(1);
    expect(almost.stdout).toContain("  FAIL    git version 2.40.4 is too old: ");
    const fine = install("git version 2.41.0");
    expect(fine.status, fine.stdout + fine.stderr).toBe(0);
    expect(fine.stdout).toContain("  ok      git version 2.41.0\n");
    const odd = install("something else");
    expect(odd.status).toBe(0);
    expect(odd.stdout).toContain("  WARN    the version of git could not be read from 'something else': the runner needs git 2.41 or later\n");
  });

  it.skipIf(!hasAnalyze)(`writes a user unit that systemd-analyze accepts${hasAnalyze ? "" : ` (skipped: ${analyzeSkip})`}`, () => {
    run(["--server", "wss://h:1", "--token", "t", "--machine-id", "m", "--apply"]);
    const result = verify(readFileSync(join(home, ".config/systemd/user/brt-runner.service"), "utf8"));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  const fakeNode = (name: string): string => {
    const folder = join(root, name);
    mkdirSync(folder);
    writeFileSync(join(folder, "node"), "#!/bin/sh\n");
    chmodSync(join(folder, "node"), 0o755);
    return folder;
  };
  const systemUnit = (stdout: string): string => stdout.split("\n---\n")[1] + "\n";

  it("prints a clone root can run when it does not own the checkout", () => {
    const result = run(["--system"]);
    expect(result.status, result.stderr).toBe(0);
    // git 2.43 ignores -c safe.directory on clone (it checks the source .git first) and a local clone
    // hardlinks objects, so chown of the new tree would change the checkout it came from.
    expect(result.stdout).toContain("safe.directory '*'");
    expect(result.stdout).toContain("git clone --no-hardlinks ");
    expect(result.stdout).toContain("GIT_CONFIG_GLOBAL=");
    expect(result.stdout).not.toMatch(/sudo git clone /);
    const clone = result.stdout.match(/git clone --no-hardlinks (.*) \/opt\/brt-orchestrator/)?.[1];
    expect(clone).toBeTruthy();
    // %q quoting must survive a shell, including the space, quote and backslash in this install folder.
    const parsed = spawnSync("bash", ["-c", `printf '%s' ${clone}`], { encoding: "utf8" });
    expect(parsed.status, parsed.stderr).toBe(0);
    expect(parsed.stdout).toBe(installDir);
  });

  it("keeps $ as it is in the node path of the system unit, and systemd-analyze accepts it", () => {
    const folder = fakeNode("a$HOMEb dir%x");
    const result = run(["--system"], `${folder}:/usr/bin:/bin`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`ExecStart="${folder.replace("%", "%%")}/node" packages/runner/src/main.ts`);
    expect(result.stdout).toContain('Environment="PATH=/usr/local/bin:/usr/bin:/bin"');
    if (hasAnalyze) {
      const check = verify(systemUnit(result.stdout).replace(/^User=.*\n|^Group=.*\n/gm, ""));
      expect(check.stderr).toBe("");
      expect(check.status).toBe(0);
    }
  });

  it.each([['"', "q"], ["\\", "b"], ["'", "a"]])("refuses a node path with %s", (char, tag) => {
    const folder = fakeNode(`n${tag}${char}x`);
    for (const args of [["--system"], ["--server", "wss://h:1", "--token", "t", "--machine-id", "m", "--apply"]]) {
      const result = run(args, `${folder}:${binDir}:/usr/bin:/bin`);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("node path");
    }
    expect(() => readFileSync(join(home, ".config/systemd/user/brt-runner.service"))).toThrow();
  });

  it("escapes quote, backslash, % and $ in PATH and systemd-analyze accepts the unit", () => {
    const entry = '/x a%h$HOME"q\\;b';
    // node is not always /usr/bin/node. Put this process's node on PATH so the check can run.
    const nodeDir = dirname(process.execPath);
    // The git of /usr/bin can be too old for the installer.
    writeFileSync(join(binDir, "git"), "#!/bin/sh\necho 'git version 2.41.0'\n", { mode: 0o755 });
    const path = `${entry}:${binDir}:${nodeDir}:/usr/bin:/bin`;
    const result = run(["--server", "wss://h:1", "--token", "t", "--machine-id", "m", "--apply"], path);
    expect(result.status, result.stderr).toBe(0);
    const unit = readFileSync(join(home, ".config/systemd/user/brt-runner.service"), "utf8");
    const escaped = path.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
    expect(unit).toContain(`Environment="PATH=${escaped}"\n`);
    if (hasAnalyze) {
      const check = verify(unit);
      expect(check.stderr).toBe("");
      expect(check.status).toBe(0);
    }
  });

  it("says whether Grok Build has a login, and does not ask for one", () => {
    writeFileSync(join(binDir, "grok"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const without = run(["--server", "wss://h:1", "--token", "t", "--machine-id", "m"]);
    expect(without.status, without.stderr).toBe(0);
    expect(without.stdout + without.stderr).toContain("grok is installed and has no login");
    mkdirSync(join(home, ".grok"));
    writeFileSync(join(home, ".grok/auth.json"), '{"a": {"key": "secret-key"}}');
    const found = run(["--server", "wss://h:1", "--token", "t", "--machine-id", "m"]);
    expect(found.stdout).toContain("grok is installed and has a login");
    expect(found.stdout + found.stderr).not.toContain("secret-key");
  });

  // ProtectSystem=strict leaves only the home folder writable: Grok renews its login there.
  it("gives the system user Grok Build as a program of root and its login in its own home", () => {
    const { stdout } = run(["--system"]);
    expect(stdout).toContain("sudo /opt/brt-orchestrator/deploy/worker-agents.sh /usr/local/bin grok\n");
    expect(stdout).toContain("sudo -u brt -H env GROK_DISABLE_AUTOUPDATER=1 grok login --device-auth\n");
    expect(systemUnit(stdout)).toMatch(/^Environment=HOME=\/var\/lib\/brt$/m);
    expect(systemUnit(stdout)).toMatch(/^ReadWritePaths=\/var\/lib\/brt$/m);
  });

  it("sees the claude login when claude writes more after the status", () => {
    writeFileSync(join(binDir, "claude"), `#!/bin/sh\n[ "$1" = auth ] && echo '{"loggedIn": true}' && sleep 0.2\necho 2.0.0\n`);
    const result = run(["--server", "wss://h:1", "--token", "t", "--machine-id", "m"]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("claude is logged in");
  });

  it("does not need USER for the final hint", () => {
    const result = run(["--server", "wss://h:1", "--token", "t", "--machine-id", "m"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("enable-linger ");
  });

  it("keeps ws:// for loopback, refuses it for any other host, and writes the opt-in", () => {
    const refused = run(["--server", "ws://orchestrator.example:7400", "--token", "t", "--machine-id", "m"]);
    expect(refused.status, refused.stdout + refused.stderr).not.toBe(0);
    expect(refused.stdout + refused.stderr).toMatch(/not loopback/);
    for (const server of ["ws://localhost.localdomain:7400", "ws://127.0.0.1.evil.com:1", "ws://0.0.0.0:1"]) {
      const bad = run(["--server", server, "--token", "t", "--machine-id", "m"]);
      expect(bad.status, server + bad.stdout + bad.stderr).not.toBe(0);
    }

    const envFile = join(home, ".config/brt/runner.env");
    for (const server of ["ws://127.0.0.1:7400", "ws://localhost:7400", "ws://[::1]:7400", "ws://127.0.0.2:1", "wss://orchestrator.example:7400"]) {
      const ok = run(["--server", server, "--token", "t", "--machine-id", "m", "--apply"]);
      expect(ok.status, server + ok.stdout + ok.stderr).toBe(0);
      expect(readFileSync(envFile, "utf8")).toContain(`BRT_SERVER_URL=${server}\n`);
      rmSync(envFile);
    }

    const opted = run(["--server", "ws://orchestrator.example:7400", "--token", "t", "--machine-id", "m", "--allow-insecure-ws", "--apply"]);
    expect(opted.status, opted.stdout + opted.stderr).toBe(0);
    const text = readFileSync(envFile, "utf8");
    expect(text).toContain("BRT_SERVER_URL=ws://orchestrator.example:7400\n");
    expect(text).toContain("BRT_ALLOW_INSECURE_WS=1\n");
    expect(text).not.toContain("#BRT_ALLOW_INSECURE_WS=");
  });

  it.skipIf(!has("jq"))("rejects hook ports 08 and 09 without an arithmetic error", () => {
    for (const port of ["08", "09"]) {
      const result = run(["--http-hooks", "--hook-port", port]);
      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain("--hook-port must be a port number");
      expect(result.stderr).not.toContain("value too great for base");
      expect(result.stdout).not.toContain("value too great for base");
    }
  });

  it("refuses a value with a line break", () => {
    const result = run(["--server", "wss://h:1", "--token", "t", "--machine-id", "m", "--apply"], `${binDir}:/usr/bin:/bin:/x\ny`);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("control character");
  });
});
