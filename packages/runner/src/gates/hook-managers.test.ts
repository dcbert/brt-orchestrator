import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GateSpec } from "@brt/protocol";
import { runGate, runShell, setupShell } from "./gates.ts";
import { HOOK_MANAGER_ENV } from "./hook-managers.ts";
import { gitT } from "../testing/test-support.ts";

// Each fake installer does what the package source says (read by a reviewer, not run): it writes into .git (hooks or
// config) unless its install switch is set. They are not measured against the real tools.
const FAKES: Record<string, string> = {
  // husky 4: the postinstall script writes the hook scripts into .git/hooks; HUSKY_SKIP_INSTALL=1 skips it.
  "husky4-install": `{ [ "$HUSKY_SKIP_INSTALL" = 1 ] || [ "$HUSKY_SKIP_INSTALL" = true ]; } && { echo skipped; exit 0; }\nprintf '#!/bin/sh\\n' > .git/hooks/pre-commit`,
  // husky 9 writes core.hooksPath .husky/_ (here .husky) in .git/config (written here with an append, as git would replace the file through the writable folder); only HUSKY=0 skips it.
  "husky-install": `[ "$HUSKY" = "0" ] && { echo skipped; exit 0; }\nprintf '[core]\\n\\thooksPath = .husky\\n' >> .git/config`,
  // lefthook: `lefthook install` writes .git/hooks/<name>; LEFTHOOK=0 is read by the hook script, not at install.
  "lefthook-install": `printf '#!/bin/sh\\n' > .git/hooks/pre-commit`,
  // simple-git-hooks: the postinstall writes .git/hooks/<name>; SKIP_INSTALL_SIMPLE_GIT_HOOKS=1 skips it.
  "simple-git-hooks-install": `{ [ "$SKIP_INSTALL_SIMPLE_GIT_HOOKS" = 1 ] || [ "$SKIP_INSTALL_SIMPLE_GIT_HOOKS" = true ]; } && { echo skipped; exit 0; }\nprintf '#!/bin/sh\\n' > .git/hooks/pre-commit`,
  // pre-commit (python): `pre-commit install` writes .git/hooks/pre-commit; it has no skip switch.
  "pre-commit-install": `printf '#!/bin/sh\\n' > .git/hooks/pre-commit`,
};

describe("hook managers in setup and gates", () => {
  let root: string;
  let clone: string;
  let bin: string;
  let hooks: string;
  let config: string;
  let before: string[];

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-hooks-")));
    clone = join(root, "run", "repo");
    bin = join(root, "bin");
    mkdirSync(clone, { recursive: true });
    mkdirSync(bin);
    gitT(clone, "init", "-q");
    hooks = join(clone, ".git", "hooks");
    config = join(clone, ".git", "config");
    mkdirSync(hooks, { recursive: true });
    for (const [name, body] of Object.entries(FAKES)) writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    before = readdirSync(hooks);
    // Like the sandbox: .git/hooks and .git/config cannot be written.
    chmodSync(hooks, 0o555);
    chmodSync(config, 0o444);
  });

  afterEach(() => {
    chmodSync(hooks, 0o755);
    chmodSync(config, 0o644);
    rmSync(root, { recursive: true, force: true });
  });

  const place = () => ({ clone, run_dir: join(root, "run"), sandbox: null, protect: [] });
  const setup = (cmd: string) => runShell(setupShell({ cmd: `export PATH=${bin}:$PATH; ${cmd}`, timeout_ms: 10_000 }, clone, place()));
  const noHook = () => {
    expect(readdirSync(hooks)).toEqual(before);
    expect(readFileSync(config, "utf8")).not.toContain("hooksPath");
  };

  it("controls: without the switches each installer fails on the read-only .git", async () => {
    // A test run that is itself a gate inherits the switches.
    const unset = `unset ${Object.keys(HOOK_MANAGER_ENV).join(" ")}`;
    for (const name of Object.keys(FAKES)) {
      const result = await runShell({ cmd: `${unset}; PATH=${bin}:$PATH ${name}`, cwd: clone, timeout_ms: 10_000 });
      expect(result.exit_code, name).not.toBe(0);
    }
    noHook();
  });

  it.each(["husky4-install", "husky-install", "simple-git-hooks-install"])("setup runs %s and ends without an error", async (name) => {
    const result = await setup(name);
    expect(result).toMatchObject({ exit_code: 0, output_tail: "skipped\n" });
    noHook();
  });

  it("a package install script chain with all managers ends without an error", async () => {
    const result = await setup("husky4-install && husky-install && simple-git-hooks-install");
    expect(result.exit_code).toBe(0);
    noHook();
  });

  it("gate commands get the same switches", async () => {
    const gate = GateSpec.parse({ id: "g", cmd: `PATH=${bin}:$PATH husky4-install && PATH=${bin}:$PATH simple-git-hooks-install` });
    const result = await runGate(gate, { clone, out_root: join(root, "run", "out"), round: 0 });
    expect(result.status).toBe("passed");
    noHook();
  });

  it("pre-commit has no switch: its install still fails and writes no hook", async () => {
    const result = await setup("pre-commit-install");
    expect(result.exit_code).not.toBe(0);
    noHook();
  });

  it("lefthook install is not stopped by LEFTHOOK=0: it fails on the read-only .git and writes no hook", async () => {
    const result = await setup("lefthook-install");
    expect(result.exit_code).not.toBe(0);
    noHook();
  });
});
