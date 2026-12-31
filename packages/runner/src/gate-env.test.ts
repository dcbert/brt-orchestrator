import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { repoRoot } from "@brt/testkit/sources";
import { withSafeGitConfig, withoutForgeCredentials } from "./workspace/workspace.ts";

// scripts/gate-tests.ts runs the whole suite through a real gate, inside the sandbox too.
describe("this repo's tests as a gate command", () => {
  let root: string;
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("pass with the gate's git settings, an empty home folder and BRT_OUT set", () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-gate-env-")));
    const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_") && !name.startsWith("VITEST")));
    const env = withSafeGitConfig({ ...withoutForgeCredentials(base, root), HOME: root, XDG_CONFIG_HOME: root, BRT_OUT: root, CI: "1", HUSKY: "0" });
    expect(Object.values(env)).toContain("safe.bareRepository");
    const run = spawnSync(process.execPath, [join(repoRoot, "node_modules/vitest/vitest.mjs"), "run", "packages/runner/src/delivery/deliver.test.ts"], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(run.status, `${run.stdout}\n${run.stderr}`.slice(-4000)).toBe(0);
  }, 70_000);
});
