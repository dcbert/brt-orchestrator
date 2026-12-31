import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GateSpec } from "@brt/protocol";
import { runGate } from "../gates/gates.ts";
import type { GateSandbox } from "./sandbox.ts";
import { NOT_ON_BASE, findCandidates, hintKeys, sandboxHints, secretInside, withoutUnbackedSettings, type HintContext, type ProbeAnswer } from "./sandbox-hints.ts";

describe("candidates in the gate output", () => {
  const home = "/home/u";

  it("takes the paths of error lines in the forms of node, python, bash and coreutils", () => {
    const output = [
      "Error: EROFS: read-only file system, open '/home/u/.nvm/bin/x'",
      "PermissionError: [Errno 13] Permission denied: '/home/u/tools/a.txt'",
      "bash: /home/u/.local/x: Read-only file system",
      "cat: ~/data/in.csv: No such file or directory",
      "Error: ENOENT: no such file or directory, open \"/opt/sdk/version\"",
      "loading /home/u/fine.txt",
    ].join("\n");
    const { paths, hosts } = findCandidates(output, home);
    expect(paths).toEqual([
      { path: "/home/u/.nvm/bin/x", denied: true, read_only: true },
      { path: "/home/u/tools/a.txt", denied: true, read_only: false },
      { path: "/home/u/.local/x", denied: true, read_only: true },
      { path: "/home/u/data/in.csv", denied: false, read_only: false },
      { path: "/opt/sdk/version", denied: false, read_only: false },
    ]);
    expect(hosts).toBeNull();
  });

  it("drops paths with characters outside plain path characters, too long paths and relative paths, and keeps the last five", () => {
    const odd = ["/home/u/a b", "/home/u/‮evil", `/home/u/${"x".repeat(250)}`, "relative/path"].map((p) => `open '${p}': Permission denied`);
    expect(findCandidates(odd.join("\n"), home).paths.map((c) => c.path)).toEqual(["/home/u/a"]);
    const many = Array.from({ length: 8 }, (_, i) => `ENOENT: no such file or directory, open '/home/u/d${i}/f'`).join("\n");
    expect(findCandidates(many, home).paths.map((c) => c.path)).toEqual(["/home/u/d3/f", "/home/u/d4/f", "/home/u/d5/f", "/home/u/d6/f", "/home/u/d7/f"]);
  });

  it("takes the hosts of name and connect errors, and only names that look like hosts", () => {
    const output = [
      "getaddrinfo EAI_AGAIN registry.npmjs.org",
      "curl: (6) Could not resolve host: Example.COM",
      "bash: line 1: pypi.org: Temporary failure in name resolution",
      "HTTPSConnectionPool(host='files.pythonhosted.org', port=443): Max retries (Failed to resolve)",
      "getaddrinfo ENOTFOUND evil.com/../.ssh",
      "getaddrinfo ENOTFOUND user:token@host",
    ].join("\n");
    expect(findCandidates(output, home).hosts).toEqual(["example.com", "pypi.org", "files.pythonhosted.org"]);
    expect(findCandidates("urlopen error [Errno -3] Temporary failure in name resolution", home).hosts).toEqual([]);
  });
});

describe("hints from the runner's own check", () => {
  let root: string;
  let home: string;
  let runDir: string;
  let clone: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-hints-")));
    home = join(root, "home");
    runDir = join(root, "state", "runs", "r1");
    clone = join(runDir, "repo");
    for (const dir of [join(home, "tools", "data"), join(home, ".ssh"), join(home, "work", "solar"), clone]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(home, "tools", "data", "x.txt"), "x");
  });
  afterEach(() => {
    chmodSync(join(home, "tools"), 0o755);
    rmSync(root, { recursive: true, force: true });
  });

  const SEALED_TEXT = "the runner always hides this folder from gate code (a login, or the runner's own files); no setting opens it";
  const ctx = (answers: ProbeAnswer[] | null, over: Partial<HintContext> = {}): HintContext & { asked: string[][] } => {
    const asked: string[][] = [];
    return {
      asked,
      sandbox: { home, always_hidden: [join(root, "state"), join(home, "work")], check: (repo) => ((repo.home_ro ?? []).concat(repo.home_rw ?? []).some((p) => p.startsWith("tools/bad")) ? ['sandbox.home_ro: "tools/bad" is refused'] : []) },
      request: { run_dir: runDir, clone, cwd: clone, network: true },
      network: true,
      worker_network: true,
      probe: (paths) => {
        asked.push(paths);
        return Promise.resolve(answers);
      },
      ...over,
    };
  };

  it("names a path that exists on the worker and is missing in the sandbox, with the folder to open", async () => {
    const c = ctx([{ exists: false, writable: false }]);
    const hints = await sandboxHints(`cat: ${home}/tools/data/x.txt: No such file or directory`, c);
    expect(c.asked).toEqual([[join(home, "tools", "data", "x.txt")]]);
    expect(hints).toEqual([{ kind: "hidden", certainty: "checked", target: "~/tools/data/x.txt", settings: [{ where: "gates.json", name: "sandbox.home_ro", value: "tools/data" }] }]);
  });

  it("probes the nearest folder that exists when the named path does not", async () => {
    const c = ctx([{ exists: false, writable: false }]);
    const hints = await sandboxHints(`mkdir: cannot create directory '${home}/tools/data/new/sub': No such file or directory`, c);
    expect(c.asked).toEqual([[join(home, "tools", "data")]]);
    expect(hints[0]).toMatchObject({ kind: "hidden", target: "~/tools/data", settings: [{ value: "tools/data" }] });
  });

  it("names only the folder of a login, the same whether the file exists or not, also through a link, and never checks inside it", async () => {
    writeFileSync(join(home, ".ssh", "id_ed25519"), "SECRET");
    mkdirSync(join(home, ".cache"));
    symlinkSync(join(home, ".ssh"), join(home, ".cache", "s"));
    const rule = { kind: "hidden", certainty: "rule", target: "~/.ssh", settings: [], no_setting: SEALED_TEXT };
    for (const name of ["id_ed25519", "id_rsa", "nope/deeper"]) {
      const c = ctx([]);
      expect(await sandboxHints(`cat: ${home}/.ssh/${name}: No such file or directory`, c), name).toEqual([rule]);
      expect(await sandboxHints(`cat: ${home}/.cache/s/${name}: No such file or directory`, c), name).toEqual([rule]);
      expect(c.asked).toEqual([]);
    }
    const always = await sandboxHints(`cat: ${home}/work/solar/.git/config: Permission denied`, ctx([]));
    expect(always).toEqual([{ ...rule, target: "~/work" }]);
    expect(await sandboxHints(`EROFS: read-only file system, open '/proc/1/environ'\nENOENT: no such file or directory, open '/proc/${process.pid}/environ'`, ctx([]))).toEqual([]);
  });

  it("gives no hint when the sandbox does not deny the named path: a forged line cannot invent a denial", async () => {
    writeFileSync(join(clone, "README"), "r");
    const output = [
      `EACCES: permission denied, open '${clone}/README'`,
      `ENOENT: no such file or directory, open '${home}/not-there/at-all'`,
      `EROFS: read-only file system, open '${home}/tools/data/x.txt'`,
    ].join("\n");
    const c = ctx([
      { exists: true, writable: true },
      { exists: true, writable: true },
    ]);
    expect(await sandboxHints(output, c)).toEqual([]);
    // The missing path is probed at its nearest folder that exists, the home folder, which is never a hint.
    expect(c.asked).toEqual([[join(clone, "README"), join(home, "tools", "data", "x.txt")]]);
  });

  it("names a read-only folder only when it is writable on the worker", async () => {
    mkdirSync(join(home, "tools", "ro"));
    chmodSync(join(home, "tools", "ro"), 0o555);
    const line = `touch: cannot touch '${home}/tools/ro/x': Permission denied`;
    expect(await sandboxHints(line, ctx([{ exists: true, writable: false }]))).toEqual([]);
    chmodSync(join(home, "tools", "ro"), 0o755);
    expect(await sandboxHints(line, ctx([{ exists: true, writable: false }]))).toEqual([
      { kind: "read_only", certainty: "checked", target: "~/tools/ro", settings: [{ where: "gates.json", name: "sandbox.home_rw", value: "tools/ro" }] },
    ]);
  });

  it("names a read-only folder only after a write error, and the run's own folders without a setting", async () => {
    const output = [`touch: cannot touch '${home}/tools/data/x.txt': Read-only file system`, `cat: ${clone}/missing: No such file or directory`].join("\n");
    const hints = await sandboxHints(output, ctx([{ exists: true, writable: false }, { exists: true, writable: false }]));
    expect(hints).toEqual([{ kind: "read_only", certainty: "checked", target: "~/tools/data/x.txt", settings: [{ where: "gates.json", name: "sandbox.home_rw", value: "tools/data" }] }]);
    mkdirSync(join(clone, ".git"));
    const own = await sandboxHints(`touch: cannot touch '${clone}/.git/x': Read-only file system`, ctx([{ exists: true, writable: false }]));
    expect(own).toEqual([{ kind: "read_only", certainty: "checked", target: join(clone, ".git"), settings: [], no_setting: expect.stringContaining(".git, .claude and .mcp.json") }]);
    const run = await sandboxHints(`EROFS: read-only file system, open '${runDir}/f'`, ctx([{ exists: true, writable: false }]));
    expect(run).toEqual([{ kind: "read_only", certainty: "checked", target: runDir, settings: [], no_setting: "in the run folder only the clone and $BRT_OUT are writable; no setting opens more" }]);
  });

  it("says to move a folder of the repo's home_ro to home_rw instead of adding it twice", async () => {
    const c = ctx([{ exists: true, writable: false }]);
    c.request = { ...c.request, repo: { home_ro: ["tools/data/"] } };
    const hints = await sandboxHints(`EROFS: read-only file system, open '${home}/tools/data/x.txt'`, c);
    expect(hints[0]?.settings).toEqual([{ where: "gates.json", name: "sandbox.home_rw", value: "tools/data", move_from: "sandbox.home_ro" }]);
  });

  it("offers no setting for a file in the home folder, a top-level folder, ~/.config, a refused folder or a folder that holds a login", async () => {
    writeFileSync(join(home, ".vault-token"), "SECRET");
    for (const dir of ["Documents", ".config/x", "tools/bad", "tools/proj/deep/er"]) mkdirSync(join(home, dir), { recursive: true });
    writeFileSync(join(home, "tools", "proj", "deep", "er", ".npmrc"), "SECRET");
    const why = async (path: string) => (await sandboxHints(`ENOENT: no such file or directory, open '${home}/${path}'`, ctx([{ exists: false, writable: false }])))[0]?.no_setting;
    expect(await why(".vault-token")).toBe("the sandbox settings open folders, not single files in the home folder");
    expect(await why("Documents/x.pdf")).toBe("~/Documents is a whole folder at the top of the home folder, too wide to open; name a smaller folder inside it");
    expect(await why(".config/x/y")).toContain("~/.config");
    expect(await why("tools/bad/y")).toBe('sandbox.home_ro: "tools/bad" is refused');
    expect(await why("tools/proj/y")).toBe("~/tools/proj holds deep/er/.npmrc, which often holds a login");
  });

  it("finds login names by pattern, and stops at its entry limit", () => {
    for (const name of ["a.pem", "b.key", ".env.local", "id_work", "credentials.json", "main.tfstate", ".claude.json", ".npmrc"]) {
      const dir = join(home, "tools", "walk", name.replace(/\W/g, "_"), "deep");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name), "SECRET");
      expect(secretInside(join(home, "tools", "walk", name.replace(/\W/g, "_"))), name).toBe(join("deep", name));
    }
    const big = join(home, "tools", "big");
    mkdirSync(join(big, "sub"), { recursive: true });
    for (let i = 0; i < 10; i += 1) writeFileSync(join(big, `f${i}.txt`), "x");
    writeFileSync(join(big, "sub", ".npmrc"), "SECRET");
    expect(secretInside(big, 5)).toBe("too large");
    expect(secretInside(big, 100)).toBe(join("sub", ".npmrc"));
    expect(secretInside(join(home, "tools", "data"))).toBeNull();
  });

  it("keeps the settings of a later round only for a hint that round 0 had too", () => {
    const backed = { kind: "hidden" as const, certainty: "checked" as const, target: "~/tools/sdk", settings: [{ where: "gates.json" as const, name: "sandbox.home_ro", value: "tools/sdk" }] };
    const forged = { ...backed, target: "~/tools/data", settings: [{ where: "gates.json" as const, name: "sandbox.home_ro", value: "tools/data" }] };
    const none = { ...backed, target: "~/x", settings: [], no_setting: "why" };
    expect(withoutUnbackedSettings([backed, forged, none], hintKeys([backed]))).toEqual([backed, { ...forged, settings: [], no_setting: NOT_ON_BASE }, none]);
    expect(withoutUnbackedSettings([backed], hintKeys([{ ...backed, kind: "read_only" }]))[0]?.settings).toEqual([]);
  });

  it("says guess and offers no setting when the check could not run", async () => {
    const output = [`EROFS: read-only file system, open '${home}/tools/data/x.txt'`, `cat: ${home}/tools/data/y.txt: No such file or directory`, `cat: ${clone}/z: No such file or directory`, "EROFS: read-only file system, open '/usr/lib/x'"].join("\n");
    const hints = await sandboxHints(output, ctx(null));
    const guess = "the runner could not check it, so no setting is offered";
    expect(hints).toEqual([
      { kind: "read_only", certainty: "guess", target: "/usr/lib/x", settings: [], no_setting: expect.stringMatching(/^the runner did not check it; outside the home folder/) },
      { kind: "read_only", certainty: "guess", target: "~/tools/data/x.txt", settings: [], no_setting: guess },
      { kind: "hidden", certainty: "guess", target: "~/tools/data/y.txt", settings: [], no_setting: guess },
    ]);
  });

  it("names the network setting of the worker or of the repo, and nothing when the gate had the network", async () => {
    const output = "getaddrinfo EAI_AGAIN registry.npmjs.org\nurlopen error [Errno -3] Temporary failure in name resolution";
    expect(await sandboxHints(output, ctx([]))).toEqual([]);
    const off = (worker: boolean, repoNet: boolean | undefined) => {
      const c = ctx([], { network: false, worker_network: worker });
      if (repoNet !== undefined) c.request = { ...c.request, network: false, repo: { network: repoNet } };
      return sandboxHints(output, c);
    };
    expect(await off(false, undefined)).toEqual([{ kind: "no_network", certainty: "checked", target: "registry.npmjs.org", settings: [{ where: "worker", name: "BRT_SANDBOX_GATE_NET", value: "1" }] }]);
    expect(await off(true, false)).toEqual([{ kind: "no_network", certainty: "checked", target: "registry.npmjs.org", settings: [{ where: "gates.json", name: "sandbox.network", value: "true" }] }]);
    const both = await off(false, false);
    expect(both[0]?.settings.map((s) => s.name)).toEqual(["BRT_SANDBOX_GATE_NET", "sandbox.network"]);
    const c = ctx([], { network: false, worker_network: false });
    expect(await sandboxHints("urlopen error [Errno -3] Temporary failure in name resolution", c)).toEqual([{ kind: "no_network", certainty: "checked", settings: [{ where: "worker", name: "BRT_SANDBOX_GATE_NET", value: "1" }] }]);
  });

  it("reads only the start of a long line, so a long line costs little time", () => {
    const started = Date.now();
    const found = findCandidates(`name or service not known ${"a:".repeat(100_000)}\ngetaddrinfo ENOTFOUND ${"b".repeat(200_000)}`, home);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(found.hosts).toEqual([]);
  });
});

describe("hints in runGate", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-hints-gate-")));
    mkdirSync(join(root, "run", "repo"), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const context = (sandbox: GateSandbox, signal?: AbortSignal) => {
    const ctx: Parameters<typeof runGate>[1] = { clone: join(root, "run", "repo"), out_root: join(root, "run", "out"), run_dir: join(root, "run"), round: 1, sandbox, network: false, worker_network: false };
    if (signal) ctx.signal = signal;
    return ctx;
  };
  const plain = { bin: "env", args: () => [], check: () => [] };

  it("keeps the gate's result when making the hints fails", async () => {
    const broken = {
      ...plain,
      get home(): string {
        throw new Error("boom");
      },
    };
    const result = await runGate(GateSpec.parse({ id: "g", cmd: "echo 'Could not resolve host: a.example'; exit 3" }), context(broken));
    expect(result).toMatchObject({ status: "failed", exit_code: 3 });
    expect(result.sandbox_hints).toBeUndefined();
    const fine = await runGate(GateSpec.parse({ id: "g", cmd: "echo 'Could not resolve host: a.example'; exit 3" }), context(plain));
    expect(fine.sandbox_hints).toEqual([{ kind: "no_network", certainty: "checked", target: "a.example", settings: [{ where: "worker", name: "BRT_SANDBOX_GATE_NET", value: "1" }] }]);
  });

  it("makes no hints for a gate that was stopped", async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort("stopped"), 300);
    const result = await runGate(GateSpec.parse({ id: "g", cmd: "echo 'Could not resolve host: a.example'; sleep 5" }), context(plain, abort.signal));
    expect(result.status).toBe("error");
    expect(result.output_tail).toContain("Could not resolve host");
    expect(result.sandbox_hints).toBeUndefined();
  });
});
