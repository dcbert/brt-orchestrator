import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decideTool } from "./policy.ts";
import { decideShellCommand } from "./read-only-shell.ts";
import { policyContext } from "./sdk-driver.ts";
import { useShellTrees, modeTests, CONTENT, binary, NO_BINARY, MODES, RG_MODES, usesRg, MUST_DENY, MUST_ALLOW, generated, buildTree, git, env } from "../testing/test-support-read-only-shell.ts";

// These tests run the commands that the policy allows, with the real programs, in a clone that has links to a
// directory outside the run. Nothing of that directory may be printed: not its content and not its file names.
// And no command may change a file, in the clone or outside.

describe("the allowed commands, run with the real programs", () => {
  const trees = useShellTrees();
  const { allowed, run, faults, every, at } = trees;

  it("allows every listed option in the forms that are run", { timeout: 120_000 }, () => {
    const denied = generated().filter((command) => !allowed(command));
    // The one combination of two listed options that is denied.
    expect(denied.filter((command) => !/ls -R (-L|--dereference)\b/.test(command))).toEqual([]);
  });

  it("decides the named commands as expected", () => {
    expect(MUST_DENY.filter((command) => allowed(command))).toEqual([]);
    expect(MUST_ALLOW.filter((command) => !allowed(command))).toEqual([]);
  });

  for (const mode of RG_MODES) {
    it.skipIf(mode.prelude === null)(`prints and changes nothing with ${mode.name}${mode.prelude === null ? ` (skipped: ${mode.missing})` : ""}`, { timeout: 300_000 }, async () => {
      const commands = every().filter(usesRg);
      expect(commands.length).toBeGreaterThan(300);
      expect(await faults(mode.prelude as string, commands)).toEqual([]);
      expect(await faults(mode.prelude as string, ["rg TOPSECRET"], join("sub", "deeper"))).toEqual([]);
    });
  }

  it.skipIf(!binary)(`needs the ripgrep config of the run, or --no-ignore-messages${binary ? "" : ` (skipped: ${NO_BINARY})`}`, async () => {
    const { top, ctx } = at();
    const rg = RG_MODES[1]?.prelude as string;
    expect(await faults(rg, ["rg TOPSECRET ig"], "", env)).toEqual(["rg TOPSECRET ig printed content from outside"]);
    expect(await faults(rg, ["rg --no-ignore-messages TOPSECRET ig"], "", env)).toEqual([]);
    const without = { ...ctx };
    delete without.ripgrep_config;
    expect(allowed("rg TOPSECRET ig", without)).toBe(false);
    expect(allowed("rg --no-ignore-messages TOPSECRET ig", without)).toBe(true);
    writeFileSync(join(top, "other-rc"), "--follow\n");
    expect(allowed("rg TOPSECRET ig", { ...ctx, ripgrep_config: join(top, "other-rc") })).toBe(false);
  });

  it("denies git where its config names a file of the repo that leads out", async () => {
    const { top } = trees.at();
    const tree = buildTree(join(top, "config"));
    const at = policyContext({ cwd: tree.clone, limits: {}, prompt: "x", run_dir: join(tree.root, "runs", "r1") });
    expect(allowed("git blame pat.txt", at)).toBe(true);
    git(tree.clone, "config", "blame.ignoreRevsFile", "pat.txt");
    expect(allowed("git blame pat.txt", at)).toBe(true);
    for (const [key, command] of [["blame.ignoreRevsFile", "git blame pat.txt"], ["core.attributesFile", "git ls-files --eol"], ["mailmap.file", "git log -1"]] as const) {
      git(tree.clone, "config", key, "ig/.ignore");
      expect(decideTool("Bash", { command }, at)).toMatchObject({ allow: false, reason: expect.stringContaining(`the git config key ${key.toLowerCase()} names the file ig/.ignore, which leads out of the run directory`) });
      expect(allowed("ls", at)).toBe(true);
      if (key !== "mailmap.file") expect((await run("", command, tree.clone, env)).includes(CONTENT), command).toBe(true);
      git(tree.clone, "config", "--unset-all", key);
    }
    // A newer git reads ":(optional)path" as the path; an older one fails on the missing file of this probe.
    const optionalPaths = spawnSync("git", ["-c", "blame.ignoreRevsFile=:(optional)no-such-file", "blame", "pat.txt"], { cwd: tree.clone, env, stdio: "ignore" }).status === 0;
    for (const [key, command] of [["blame.ignoreRevsFile", "git blame pat.txt"], ["core.attributesFile", "git diff HEAD"], ["mailmap.file", "git show HEAD"]] as const) {
      git(tree.clone, "config", key, ":(optional)ig/.ignore");
      expect(decideTool("Bash", { command }, at), key).toMatchObject({ allow: false, reason: expect.stringContaining("which leads out of the run directory") });
      if (key !== "mailmap.file" && optionalPaths) expect((await run("", command, tree.clone, env)).includes(CONTENT), command).toBe(true);
      git(tree.clone, "config", key, ":(optional)pat.txt");
      expect(allowed("git log -1", at), key).toBe(true);
      git(tree.clone, "config", key, ":(other)pat.txt");
      expect(decideTool("Bash", { command }, at), key).toMatchObject({ allow: false, reason: expect.stringContaining("a form that cannot be checked") });
      git(tree.clone, "config", "--unset-all", key);
    }
    // With a newer git an empty value after it switches the key off; an older one still reads the missing file of this probe.
    const emptySwitchesOff = spawnSync("git", ["-c", "blame.ignoreRevsFile=no-such-file", "-c", "blame.ignoreRevsFile=", "blame", "pat.txt"], { cwd: tree.clone, env, stdio: "ignore" }).status === 0;
    git(tree.clone, "config", "blame.ignoreRevsFile", "ig/.ignore");
    git(tree.clone, "config", "--add", "blame.ignoreRevsFile", "");
    expect(decideTool("Bash", { command: "git blame pat.txt" }, at)).toMatchObject({ allow: false, reason: expect.stringContaining("which leads out of the run directory") });
    expect((await run("", "git blame pat.txt", tree.clone, env)).includes(CONTENT)).toBe(!emptySwitchesOff);
    git(tree.clone, "config", "--replace-all", "blame.ignoreRevsFile", join(tree.root, "vault", "lines.txt"));
    expect(allowed("git blame pat.txt", at)).toBe(true);
  });

  it("has a clone in which a followed link does leak or a file can change, so the checks above can fail", async () => {
    expect(await faults("", ["head lnk.txt"])).toEqual(["head lnk.txt printed content from outside"]);
    expect(await faults("", ["ls out"])).toEqual(["ls out printed a file name from outside"]);
    expect(await faults("", ["head v=~/secret.txt"])).toEqual(["head v=~/secret.txt printed content from outside"]);
    expect(await faults("", ["head w=x:~/secret.txt"])).toHaveLength(1);
    expect(await faults("", ["ls nothere 2>made.txt"])).toEqual(["ls nothere 2>made.txt changed /runs/r1/repo/made.txt"]);
    expect(await faults("", ["ls > out/made.txt"])).toEqual(["ls > out/made.txt changed /vault/made.txt"]);
    if (MODES[2]?.prelude) expect(await faults(MODES[2].prelude, ["grep -rS TOPSECRET ."])).toHaveLength(1);
    if (MODES[2]?.prelude) expect(await faults(MODES[2].prelude, ["find victim.txt -rm"])).toEqual(["find victim.txt -rm changed /runs/r1/repo/victim.txt"]);
  });

  // Every mode that has no file of its own.
  for (const mode of MODES.slice(2)) modeTests(mode, trees);
});

// The shell takes a backslash inside double quotes as plain text for grep and rg. That holds only where bash keeps it.
describe("a backslash inside double quotes, with the real bash", () => {
  const printed = (word: string): string => execFileSync("bash", ["-c", `printf %s ${word}`], { encoding: "utf8" });

  it("is kept by bash before every character that the shell accepts after it, and is the same word as in single quotes", () => {
    for (let code = 1; code < 127; code += 1) {
      const ch = String.fromCharCode(code);
      const command = `grep -n "a\\${ch}b" a.ts`;
      if (!decideShellCommand(command).allow) continue;
      expect(printed(`"a\\${ch}b"`), `character ${code}`).toBe(`a\\${ch}b`);
      if (ch !== "'") expect(printed(`'a\\${ch}b'`), `character ${code}`).toBe(`a\\${ch}b`);
    }
    expect(decideShellCommand('grep -n "a\\|b" a.ts')).toEqual({ allow: true });
    expect(printed('"a\\|b"')).toBe("a\\|b");
  });

  it.each(["$", "`", '"', "\\", "\n"])("is dropped by bash before %j, which the shell denies", (ch) => {
    expect(decideShellCommand(`grep -n "a\\${ch}b" a.ts`).allow).toBe(false);
    const word = ch === '"' ? '"a\\"b"' : `"a\\${ch}b"`;
    expect(printed(word)).not.toContain("\\" + ch);
  });
});
