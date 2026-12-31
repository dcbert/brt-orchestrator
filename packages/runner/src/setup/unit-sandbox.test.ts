import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@brt/testkit/sources";

const DEPLOY = join(repoRoot, "deploy");
const HARDENING = /^(NoNewPrivileges|LockPersonality|Restrict\w+|SystemCall\w+|Memory\w+|Private\w+|Protect\w+)=/;
const settings = (unit: string): string[] => readFileSync(join(DEPLOY, unit), "utf8").split("\n").filter((line) => HARDENING.test(line));

// A transient service of the user manager, with the hardening of the unit, that starts bubblewrap.
const inService = (properties: readonly string[], command: readonly string[]) =>
  spawnSync("systemd-run", ["--user", "--quiet", "--wait", "--pipe", "--collect", "-p", "RuntimeMaxSec=15", ...properties.flatMap((p) => ["-p", p]), ...command], { encoding: "utf8", timeout: 20_000 });
const BWRAP = ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--unshare-user", "--disable-userns", "--unshare-pid", "true"];
const plain = inService([], BWRAP);
const skip = plain.status === 0 ? null : "no user manager of systemd, or no bubblewrap, that works here";
if (skip !== null) console.warn(`[unit-sandbox.test] skipped: ${skip}`);

describe("the hardening of the systemd units", () => {
  it.each(["brt-runner.service", "brt-runner-system.service"])("%s has no setting that stops bubblewrap, and keeps NoNewPrivileges", (unit) => {
    expect(settings(unit)).toContain("NoNewPrivileges=yes");
    expect(settings(unit).filter((line) => /^(RestrictSUIDSGID|RestrictNamespaces|PrivateUsers)=/.test(line))).toEqual([]);
  });

  it.skipIf(skip !== null).each(["brt-runner.service", "brt-runner-system.service"])(`lets bubblewrap start with the settings of %s${skip === null ? "" : ` (skipped: ${skip})`}`, (unit) => {
    const result = inService(settings(unit), BWRAP);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
});
