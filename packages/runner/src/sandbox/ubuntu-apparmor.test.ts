import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { repoRoot } from "@brt/testkit/sources";
import { parseSandboxSettings, resolveSandbox } from "./sandbox.ts";
import { apparmorFix, apparmorRestricts, isOwnGroup, sessionBwrap, sessionSandboxError, type Host } from "./ubuntu-apparmor.ts";

const me = process.getuid?.() ?? 0;
let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "brt-ubuntu-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function program(folder: string, name: string, body: string, mode = 0o755): string {
  const file = join(root, folder, name);
  mkdirSync(join(root, folder), { recursive: true, mode: 0o755 });
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, mode);
  return file;
}

const myGroup = execFileSync("id", ["-gn"], { encoding: "utf8" }).trim();

describe("the AppArmor rule of Ubuntu", () => {
  it("is off without its file, and with another value", () => {
    expect(apparmorRestricts(join(root, "none"))).toBe(false);
    writeFileSync(join(root, "switch"), "0\n");
    expect(apparmorRestricts(join(root, "switch"))).toBe(false);
  });

  it("takes the bwrap that Claude Code takes, and names the ones it passes over", () => {
    const open = program("open", "bwrap", "exit 0");
    chmodSync(join(root, "open"), 0o775);
    const writable = program("writable", "bwrap", "exit 0", 0o775);
    const good = program("good", "bwrap", "exit 0", 0o750);
    const path = [open, writable, good].map((file) => join(file, "..")).join(":");
    expect(sessionBwrap(path, me)).toEqual({ file: good, passed_over: [open, writable] });
    expect(sessionBwrap(path, me + 1).file).toBeNull();
    expect(sessionSandboxError(null)).toContain("no bwrap in the PATH");
  });

  it("asks for a second user namespace inside the first, and gives the last line of the error", () => {
    const said = join(root, "said");
    expect(sessionSandboxError(program("a", "bwrap", `echo "$@" > ${said}`))).toBeNull();
    expect(readFileSync(said, "utf8")).toMatch(/--unshare-user .*unshare --user --map-root-user true\n$/);
    expect(sessionSandboxError(program("b", "bwrap", "echo first >&2; echo 'uid_map: Operation not permitted' >&2; exit 1"))).toMatch(/b\/bwrap: uid_map: Operation not permitted$/);
  });

  it("does not wait for a bwrap that ignores the end of its time", () => {
    const started = Date.now();
    expect(sessionSandboxError(program("a", "bwrap", "trap '' TERM; echo x; while :; do sleep 0.1; done"), 300)).toMatch(/ETIMEDOUT/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe("the group of the runner's user", () => {
  const passwd = "root:x:0:0::/root:/bin/sh\nmia:x:1000:1000::/home/mia:/bin/sh\n";

  it.each([
    ["with only the user in it", "mia", "mia:x:1000:", passwd, true],
    ["with the user as a member", "mia", "mia:x:1000:mia", passwd, true],
    ["with another member", "mia", "mia:x:1000:mia,eve", passwd, false],
    ["that another user has as primary group", "mia", "mia:x:1000:", `${passwd}eve:x:1001:1000::/home/eve:/bin/sh\n`, false],
    ["of all colleagues, whose members are not listed", "domain users", "domain users:x:1000:", passwd, false],
    ["that nobody can look up", "mia", null, passwd, false],
  ])("%s", (_, name, group, users, own) => {
    expect(isOwnGroup("mia", name, group, users)).toBe(own);
  });
});

describe("what the runner tells an administrator", () => {
  const host = (more: Partial<Host> = {}): Host => {
    const wrapper = join(root, "local", "bwrap");
    mkdirSync(join(root, "local"), { recursive: true, mode: 0o755 });
    return { path: join(root, "local"), wrapper, system: program("usr", "bwrap", "exit 0"), root: repoRoot, user: "mia", group: { name: myGroup, own: true }, uid: me, ...more };
  };
  const commands = (text: string) => text.split("\n").filter((line) => /^ {2}(sudo|getent) /.test(line)).map((line) => line.trim());

  it("installs the script before the profile, and says who can use it", () => {
    const here = host();
    const text = apparmorFix(here);
    expect(commands(text)).toEqual([
      `sudo install -o root -g ${myGroup} -m 750 ${repoRoot}/deploy/brt-bwrap ${here.wrapper}`,
      `sudo install -m 644 ${repoRoot}/deploy/brt-bwrap.apparmor /etc/apparmor.d/brt-bwrap`,
      "sudo apparmor_parser -r -W /etc/apparmor.d/brt-bwrap",
    ]);
    expect(text).toContain(`the group ${myGroup}, which has only mia in it`);
    expect(text).toContain("Every program of mia can then use it");
    expect(text).toContain("--system");
    copyFileSync(join(repoRoot, "deploy/brt-bwrap"), here.wrapper);
    chmodSync(here.wrapper, 0o755);
    expect(commands(apparmorFix(here))).toHaveLength(3);
    chmodSync(here.wrapper, 0o750);
    expect(commands(apparmorFix(here))).toHaveLength(2);
  });

  it("gives no profile to a program that every user can start", () => {
    const here = host();
    writeFileSync(here.wrapper, "a build of the owner");
    chmodSync(here.wrapper, 0o755);
    const text = apparmorFix(here);
    expect(text).toContain(`${here.wrapper} is there already, and it is open to every user of this machine`);
    expect(text).not.toMatch(/apparmor_parser|brt-bwrap/);
    expect(commands(text)).toEqual([`sudo mv ${here.wrapper} ${here.wrapper}.old`]);
  });

  it.each(["a build of the owner", "the script of BRT"])("gives no profile to a program that a shared group can start: %s", (content) => {
    const here = host({ group: { name: myGroup, own: false } });
    if (content === "the script of BRT") copyFileSync(join(repoRoot, "deploy/brt-bwrap"), here.wrapper);
    else writeFileSync(here.wrapper, content);
    chmodSync(here.wrapper, 0o750);
    for (const group of [here.group, { name: "mia", own: true }]) {
      const text = apparmorFix({ ...here, group });
      expect(text).toContain(`open to the group ${myGroup}.`);
      expect(text).not.toMatch(/apparmor_parser|mode 750/);
      expect(commands(text)).toEqual([`sudo mv ${here.wrapper} ${here.wrapper}.old`]);
    }
    const own = commands(apparmorFix({ ...here, group: { name: myGroup, own: true } })).join("\n");
    expect(own).toMatch(/^sudo install -m 644 .*\nsudo apparmor_parser .*$/);
  });

  it("makes a group for the runner when others can be in the group of its user", () => {
    const text = apparmorFix(host({ group: { name: "users", own: false } }));
    expect(text).toContain("The group users of mia can have other people in it");
    expect(text).not.toContain("-g users");
    expect(commands(text).slice(0, 3)).toEqual(["getent group brt-bwrap || sudo groupadd --system brt-bwrap", "sudo usermod -aG brt-bwrap mia", expect.stringContaining("-g brt-bwrap -m 750")]);
    expect(text).toMatch(/log out everywhere and in again. With linger on, .* restart the machine .*loginctl terminate-user mia/);
  });

  it("says that bubblewrap is missing, also when the script is there", () => {
    const here = host({ system: join(root, "none") });
    for (const prepare of [() => {}, () => copyFileSync(join(repoRoot, "deploy/brt-bwrap"), here.wrapper)]) {
      prepare();
      expect(apparmorFix(here)).toContain("Bubblewrap is not installed");
      expect(apparmorFix(here)).not.toContain("AppArmor");
      expect(commands(apparmorFix(here))).toEqual(["sudo apt-get install bubblewrap socat"]);
    }
  });

  it.skipIf(me === 0)("sends a second runner user away from the script of the first", () => {
    const here = host();
    writeFileSync(here.wrapper, "x");
    chmodSync(here.wrapper, 0);
    expect(apparmorFix(here)).toMatch(/belongs to the group .*, and the user mia cannot read it.*one user for its runner[^]*With linger on, .*terminate-user mia/);
    expect(commands(apparmorFix(here))).toEqual([]);
  });

  it("names a bwrap in the way, repairs the folder, and quotes a path", () => {
    const here = host();
    const open = program("open", "bwrap", "exit 0", 0o775);
    expect(apparmorFix({ ...here, path: `${join(root, "open")}:${here.path}` })).toContain(`In the way: Claude Code passes over ${open},`);
    expect(commands(apparmorFix({ ...here, uid: me + 1 }))[0]).toContain(`sudo chown root:root ${join(root, "local")} `);
    expect(apparmorFix({ ...here, root: "/a b/it's" })).toContain(`sudo install -m 644 '/a b/it'\\''s/deploy/brt-bwrap.apparmor' /etc/`);
    copyFileSync(join(repoRoot, "deploy/brt-bwrap"), here.wrapper);
    chmodSync(here.wrapper, 0o750);
    expect(apparmorFix({ ...here, path: `${join(root, "usr")}:${here.path}` })).toMatch(/The PATH of the runner finds .*\/usr\/bwrap before .*\/local\/bwrap/);
  });
});

describe("the start of the runner on Ubuntu", () => {
  const context = () => ({ home: root, state_dir: join(root, "state"), env_file: null });
  const deps = { probe: () => ({ ok: true as const }), has: () => true, apparmor: () => ({ session_error: "uid_map: Operation not permitted", fix: () => "run: sudo x" }) };
  const broken = () => ({ ok: false as const, error: "loopback" });
  const strict = { ...parseSandboxSettings({}), net: "host" as const };

  it("refuses with the commands, and never offers to run without a sandbox", async () => {
    const sessions = resolveSandbox(strict, context(), deps);
    await expect(sessions).rejects.toThrow(/sandbox of sessions does not work.*every command of a run would fail: uid_map.*run: sudo x/);
    await expect(sessions).rejects.not.toThrow(/BRT_SANDBOX=off/);
    const gates = resolveSandbox(strict, context(), { ...deps, probe: broken });
    await expect(gates).rejects.toThrow(/gate sandbox does not work.*loopback.*run: sudo x$/);
    await expect(gates).rejects.not.toThrow(/BRT_SANDBOX=off/);
    const auto = await resolveSandbox({ ...parseSandboxSettings({ BRT_SANDBOX: "auto" }), net: "host" }, context(), deps);
    expect(auto.sessions).toBe(false);
    expect(auto.notes.join()).toMatch(/the sandbox of sessions does not start \(uid_map/);
  });

  it("does not make the commands, and does not blame AppArmor, when the sandbox of sessions works", async () => {
    const fix = () => {
      throw new Error("no name for the group");
    };
    const works = { ...deps, apparmor: () => ({ session_error: null, fix }) };
    expect((await resolveSandbox(strict, context(), works)).sessions).toBe(true);
    await expect(resolveSandbox(strict, context(), { ...works, probe: broken })).rejects.toThrow(/loopback.*Install bubblewrap and allow/);
  });
});

describe("install-runner.sh on Ubuntu", () => {
  it.each(["checkout", "a #1 %20 checkout"])("says the same as the runner, and writes nothing: %s", (name) => {
    const checkout = join(root, name);
    cpSync(join(repoRoot, "deploy"), join(checkout, "deploy"), { recursive: true });
    mkdirSync(join(checkout, "packages/runner/src/sandbox"), { recursive: true });
    copyFileSync(join(repoRoot, "packages/runner/src/sandbox/ubuntu-apparmor.ts"), join(checkout, "packages/runner/src/sandbox/ubuntu-apparmor.ts"));
    mkdirSync(join(root, "proc/kernel"), { recursive: true });
    writeFileSync(join(root, "proc/kernel/apparmor_restrict_unprivileged_userns"), "1\n");
    // Not of root, so Claude Code would pass over it.
    program("bin", "bwrap", "exit 0");
    const path = `${join(root, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`;
    const result = spawnSync("bash", [join(checkout, "deploy/install-runner.sh"), "--server", "wss://h", "--token", "t", "--machine-id", "m"], {
      env: { PATH: path, HOME: root, INSTALL_PROC: join(root, "proc") },
      encoding: "utf8",
    });
    expect(result.stdout).toContain("the sandbox of sessions");
    const error = sessionSandboxError(sessionBwrap(path).file);
    if (error === null) expect(result.stdout).toMatch(/ok {6}the sandbox of sessions starts|FAIL {4}socat is not installed/);
    else expect(result.stdout).toContain(`FAIL    the sandbox of sessions does not start, so every command of a run would fail: ${error}`);
  });
});
