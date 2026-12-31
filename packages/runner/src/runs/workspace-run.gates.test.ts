import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Event, type EventEnvelope } from "@brt/protocol";
import { RUN_RECORD, readRecord } from "./run-record.ts";
import { networkOfGate, sandboxMissing } from "../testing/sandbox-test-support.ts";
import { DEFAULT_HOME_RO, createGateSandbox, type ResolvedSandbox } from "../sandbox/sandbox.ts";
import type { FakeHub} from "../testing/test-support.ts";
import { gitT, must, waitFor, type GitFixture } from "../testing/test-support.ts";
import { useWorkspaceRuns } from "../testing/test-support-workspace-run.ts";
import type * as WorkspaceRun from "./workspace-run.ts";

const HASH = expect.stringMatching(/^[0-9a-f]{64}$/);
// What a repo reports of a round without a gate sandbox.
const NO_SANDBOX = { gate_sandbox: false, sandbox_opened: { home_ro: [], home_rw: [], network_off: false } };

// A test can make the base copy fail; every other test gets the real one.
const baseCopy = vi.hoisted(() => ({ error: undefined as string | undefined }));
vi.mock("./workspace-run.ts", async (importOriginal) => {
  const real = await importOriginal<typeof WorkspaceRun>();
  return {
    ...real,
    makeBaseCopy: async (...args: Parameters<typeof real.makeBaseCopy>) => {
      if (baseCopy.error !== undefined) throw new Error(baseCopy.error);
      return real.makeBaseCopy(...args);
    },
  };
});

// Every run.start clones each repo of the workspace with real git, and a test starts up to seven runs. On a machine
// busy with other test runs that takes more than the default 5 s.
describe("workspace runs on the runner", { timeout: 30_000 }, () => {
  let root: string;
  let ws: string;
  let stateDir: string;
  let api: GitFixture;
  let hub: FakeHub;
  const { w, makeRunner, start, runDir, ofType } = useWorkspaceRuns();
  beforeEach(() => {
    ({ root, ws, stateDir, api, hub } = w);
  });

  describe("gate rounds", () => {
    const writeGates = (gates: object) => writeFileSync(join(ws, "agent-docs", "gates.json"), JSON.stringify(gates));
    const wsOf = (runId: string) => join(runDir(runId), "ws");
    const round = async (runId: string, n: number) => {
      expect(await hub.command(`g-${runId}-${n}`, { type: "gates.run", run_id: runId, round: n })).toMatchObject({ ok: true });
      await waitFor(() => ofType(runId, "gates.finished").some((e) => e.round === n), 20_000);
      return must(ofType(runId, "gates.finished").find((e) => e.round === n));
    };
    // The capture, setup and gate events of round n in a short form, up to its gates.finished.
    const trace = (runId: string, n: number): string[] => {
      const all = hub.events(runId).flatMap(({ event: e }) => {
        if (e.type === "diff.captured") return [`diff.captured:${e.repo}:${e.round}`];
        if (e.type === "setup.finished") return [`setup.finished:${e.repo}:${e.round}${e.baseline ? ":base" : ""}:${e.ok ? "ok" : "failed"}`];
        if (e.type === "gate.started") return [`gate.started:${e.repo}:${e.gate_id}:${e.round}`];
        if (e.type === "gate.finished") return [`gate.finished:${e.repo}:${e.gate_id}:${e.round}:${e.status}`];
        if (e.type === "gates.finished") return [`gates.finished:${e.round}`];
        return [];
      });
      const from = all.indexOf(`gates.finished:${n - 1}`) + 1;
      return all.slice(from, all.indexOf(`gates.finished:${n}`) + 1);
    };
    const lines = (file: string) => readFileSync(file, "utf8").trim().split("\n");
    const logs = (runId: string) => ofType(runId, "log").map((e) => e.message);

    it("goes on after the worker was killed with a session at work: the empty files of its sandbox are no change", async () => {
      const box = { context: { home: root, state_dir: stateDir, env_file: null }, gates: null, sessions: true, gate_network: true, notes: [] };
      const first = makeRunner(undefined, 2, box);
      expect((await hub.command("c1", start("r1"))).ok).toBe(true);
      const session = { type: "session.start", run_id: "r1", stage: "implement", prompt: "go", read_only: false, limits: {} } as const;
      expect(await hub.command("c2", session)).toMatchObject({ ok: true });
      await waitFor(() => ofType("r1", "turn.ended").length === 1);
      const record = join(runDir("r1"), RUN_RECORD);
      const whileLive = readFileSync(record, "utf8");
      await first.runner.stop();
      // As the killed worker leaves it.
      writeFileSync(record, whileLive);
      const wsDir = wsOf("r1");
      mkdirSync(join(wsDir, ".claude"), { recursive: true });
      const left = [".bashrc", ".claude/settings.json", ".claude/hooks", "api/.mcp.json", "api/CLAUDE.md"].filter((rel) => !existsSync(join(wsDir, rel)));
      expect(left.length).toBeGreaterThan(3);
      for (const rel of left) writeFileSync(join(wsDir, rel), "", { mode: 0o444 });
      makeRunner(undefined, 2, box);
      await waitFor(() => logs("r1").some((message) => message.startsWith("removed what the session sandbox put in place of protected files")));
      expect(await hub.command("c3", session)).toMatchObject({ ok: true });
      expect(left.filter((rel) => existsSync(join(wsDir, rel)))).toEqual([]);

      // One with a byte in it is no leftover, and still stops the run.
      writeFileSync(join(wsDir, ".bashrc"), "x", { mode: 0o444 });
      expect(await hub.command("c4", { type: "gates.run", run_id: "r1", round: 1 })).toMatchObject({ ok: false, error: expect.stringContaining(".bashrc changed in the run workspace") });
    });

    it("captures only the changed repos, takes the baseline of a repo in the base copy at its first change, and runs its setup once in the clone", async () => {
      writeGates({ api: { setup: [{ cmd: `echo $PWD >> ${root}/setup-log` }], gates: [{ id: "t", cmd: `echo "$PWD $(cat ../apps/web/index.ts)" >> ${root}/gate-log; test ! -f broken.txt` }] } });
      makeRunner();
      expect((await hub.command("c1", start("r1"))).ok).toBe(true);
      const wsDir = wsOf("r1");
      writeFileSync(join(wsDir, "api", "new.txt"), "x\n");
      const first = await round("r1", 1);
      expect(trace("r1", 1)).toEqual([
        "diff.captured:api:1",
        "setup.finished:api:1:base:ok",
        "gate.started:api:t:0",
        "gate.finished:api:t:0:passed",
        "setup.finished:api:1:ok",
        "gate.started:api:t:1",
        "gate.finished:api:t:1:passed",
        "gates.finished:1",
      ]);
      const captured = must(ofType("r1", "diff.captured")[0]);
      expect(captured).toMatchObject({ repo: "api", round: 1, base_sha: api.base_sha, files: [{ path: "new.txt", status: "added", added: 1 }] });
      expect(first).toEqual({ type: "gates.finished", round: 1, configured: true, repos: [{ repo: "api", tree: captured.tree, configured: true, gates_hash: HASH, ...NO_SANDBOX }] });
      expect(lines(join(root, "setup-log"))).toEqual([join(runDir("r1"), "base", "api"), join(wsDir, "api")]);
      expect(lines(join(root, "gate-log"))).toEqual([`${join(runDir("r1"), "base", "api")} web`, `${join(wsDir, "api")} web`]);
      expect(existsSync(join(runDir("r1"), "base"))).toBe(false);
      expect(readdirSync(join(runDir("r1"), "out", "repos", "api")).sort()).toEqual(["0", "1"]);
      expect(must(readRecord(runDir("r1"))).repos?.map((r) => [r.repo, r.baseline_done ?? false, r.setup_done ?? false])).toEqual([
        ["api", true, true],
        ["web", false, false],
      ]);
      expect(must(readRecord(runDir("r1"))).repos?.map((r) => r.baseline_hints)).toEqual([{ t: [] }, undefined]);

      writeFileSync(join(wsDir, "api", "broken.txt"), "x\n");
      await round("r1", 2);
      expect(trace("r1", 2)).toEqual(["diff.captured:api:2", "gate.started:api:t:2", "gate.finished:api:t:2:failed", "gates.finished:2"]);

      rmSync(join(wsDir, "api", "new.txt"));
      rmSync(join(wsDir, "api", "broken.txt"));
      writeFileSync(join(wsDir, "apps", "web", "w.txt"), "w\n");
      const third = await round("r1", 3);
      expect(trace("r1", 3)).toEqual(["diff.captured:web:3", "gates.finished:3"]);
      expect(third).toEqual({ type: "gates.finished", round: 3, configured: false, repos: [{ repo: "web", tree: ofType("r1", "diff.captured").at(-1)?.tree, configured: false }] });

      rmSync(join(wsDir, "apps", "web", "w.txt"));
      expect(await round("r1", 4)).toEqual({ type: "gates.finished", round: 4, configured: false, repos: [] });
      expect(lines(join(root, "setup-log"))).toHaveLength(2);
      for (const event of hub.events("r1")) expect(Event.parse(event.event)).toEqual(event.event);
    });

    it("tries a failed setup again in the next round that changes the repo, in the base copy or in the clone, and never runs the baseline twice", async () => {
      writeGates({ api: { setup: [{ cmd: `test -f ${root}/flag && test ! -f stop-setup` }], gates: [{ id: "t", cmd: "true" }] } });
      makeRunner();
      await hub.command("c1", start("r1"));
      const wsDir = wsOf("r1");
      writeFileSync(join(wsDir, "api", "new.txt"), "x\n");
      expect(await round("r1", 1)).toMatchObject({ repos: [{ repo: "api", configured: true }] });
      expect(trace("r1", 1)).toEqual(["diff.captured:api:1", "setup.finished:api:1:base:failed", "gates.finished:1"]);

      writeFileSync(join(root, "flag"), "");
      writeFileSync(join(wsDir, "api", "stop-setup"), "");
      await round("r1", 2);
      expect(trace("r1", 2)).toEqual(["diff.captured:api:2", "setup.finished:api:2:base:ok", "gate.started:api:t:0", "gate.finished:api:t:0:passed", "setup.finished:api:2:failed", "gates.finished:2"]);

      rmSync(join(wsDir, "api", "stop-setup"));
      await round("r1", 3);
      expect(trace("r1", 3)).toEqual(["diff.captured:api:3", "setup.finished:api:3:ok", "gate.started:api:t:3", "gate.finished:api:t:3:passed", "gates.finished:3"]);
    });

    it("compares an environment that the gates of a repo made, and cannot when a session made it first", async () => {
      const venv = "test -e .venv/pyvenv.cfg || { mkdir .venv && echo '*' > .venv/.gitignore && echo x > .venv/pyvenv.cfg; }";
      writeGates({ api: { gates: [{ id: "t", cmd: venv }] }, web: { gates: [{ id: "t", cmd: venv }] } });
      makeRunner();
      await hub.command("c1", start("r1"));
      const wsDir = wsOf("r1");
      writeFileSync(join(wsDir, "api", "new.txt"), "x\n");
      writeFileSync(join(wsDir, "apps", "web", "new.txt"), "x\n");
      mkdirSync(join(wsDir, "apps", "web", ".venv"));
      writeFileSync(join(wsDir, "apps", "web", ".venv", "pyvenv.cfg"), "mine\n");
      const environments = async (n: number) => Object.fromEntries((must((await round("r1", n)).repos)).map((r) => [r.repo, r.environments]));
      const unknown = [{ folder: ".venv", files: [], not_compared: "no_state" }];
      expect(await environments(1)).toEqual({ api: undefined, web: unknown });
      expect(await environments(2)).toEqual({ api: undefined, web: unknown });
      expect(ofType("r1", "diff.captured").find((e) => e.repo === "api" && e.round === 2)).not.toHaveProperty("ignored");
      writeFileSync(join(wsDir, "api", ".venv", "planted"), "p");
      expect(await environments(3)).toEqual({ api: [{ folder: ".venv", files: ["planted"] }], web: unknown });
      rmSync(join(wsDir, "api", "new.txt"));
      expect((await round("r1", 4)).unchanged_ignored).toEqual([{ repo: "api", ignored: [".venv/"] }]);
    });

    it("installs the packages of a repo again when a session changed or made them, and only then", async () => {
      writeFileSync(join(api.source, ".gitignore"), "node_modules/\n");
      for (const args of [["add", "-A"], ["commit", "-q", "-m", "ignore"], ["push", "-q", "origin", "HEAD:main"]]) gitT(api.source, ...args);
      writeGates({ api: { setup: [{ cmd: "mkdir -p node_modules/a && echo ok > node_modules/a/index.js" }], gates: [{ id: "t", cmd: "grep -q ok node_modules/a/index.js && test ! -e node_modules/mine" }] } });
      makeRunner();
      await hub.command("c1", start("r1"));
      const dir = join(wsOf("r1"), "api");
      writeFileSync(join(dir, "new.txt"), "x\n");
      mkdirSync(join(dir, "node_modules"));
      writeFileSync(join(dir, "node_modules", "mine"), "m");
      await round("r1", 1);
      expect(trace("r1", 1).slice(-3)).toEqual(["gate.started:api:t:1", "gate.finished:api:t:1:passed", "gates.finished:1"]);
      await round("r1", 2);
      expect(trace("r1", 2)).toEqual(["diff.captured:api:2", "gate.started:api:t:2", "gate.finished:api:t:2:passed", "gates.finished:2"]);
      writeFileSync(join(dir, "node_modules", "a", "index.js"), "no");
      await round("r1", 3);
      expect(trace("r1", 3)).toEqual(["diff.captured:api:3", "setup.finished:api:3:ok", "gate.started:api:t:3", "gate.finished:api:t:3:passed", "gates.finished:3"]);
    });

    it("names a repo whose base copy could not be made in the round, runs none of its commands, and tries again in the next round", async () => {
      makeRunner();
      await hub.command("c1", start("r1"));
      writeFileSync(join(wsOf("r1"), "api", "new.txt"), "x\n");
      baseCopy.error = "no space left on device";
      try {
        expect(await round("r1", 1)).toEqual({
          type: "gates.finished",
          round: 1,
          configured: true,
          repos: [{ repo: "api", tree: ofType("r1", "diff.captured")[0]?.tree, configured: true, base_copy_error: "the base copy could not be made: no space left on device", gates_hash: HASH }],
        });
      } finally {
        baseCopy.error = undefined;
      }
      expect(trace("r1", 1)).toEqual(["diff.captured:api:1", "gates.finished:1"]);
      expect(logs("r1")).toContainEqual(expect.stringContaining('the base copy could not be made, so no command of repo "api" ran in round 1'));
      const second = await round("r1", 2);
      expect(second.repos?.[0]).not.toHaveProperty("base_copy_error");
      expect(trace("r1", 2)).toEqual(["diff.captured:api:2", "setup.finished:api:2:base:ok", "gate.started:api:t:0", "gate.finished:api:t:0:passed", "setup.finished:api:2:ok", "gate.started:api:t:2", "gate.finished:api:t:2:passed", "gates.finished:2"]);
    });

    it("says configured: false for a changed repo whose entry in gates.json has setup commands and no gate", async () => {
      writeGates({ web: { setup: [{ cmd: "true" }] } });
      makeRunner();
      await hub.command("c1", start("r1"));
      writeFileSync(join(wsOf("r1"), "apps", "web", "w.txt"), "w\n");
      expect(await round("r1", 1)).toEqual({ type: "gates.finished", round: 1, configured: false, repos: [{ repo: "web", tree: ofType("r1", "diff.captured")[0]?.tree, configured: false, gates_hash: HASH }] });
      expect(trace("r1", 1)).toEqual(["diff.captured:web:1", "setup.finished:web:1:ok", "gates.finished:1"]);
    });

    it("names the hidden paths of a repo whose only change is a .gitignore that ignores itself, and keeps it out of the changed repos", async () => {
      makeRunner();
      await hub.command("c1", start("r1"));
      const hid = join(wsOf("r1"), "apps", "web", "hid");
      mkdirSync(hid);
      writeFileSync(join(hid, ".gitignore"), "*\n");
      writeFileSync(join(hid, "input.json"), "{}\n");
      writeFileSync(join(wsOf("r1"), "api", "new.txt"), "x\n");
      const finished = await round("r1", 1);
      expect(ofType("r1", "diff.captured").map((e) => e.repo)).toEqual(["api"]);
      expect(finished.repos?.map((entry) => entry.repo)).toEqual(["api"]);
      expect(finished.unchanged_ignored).toEqual([{ repo: "web", ignored: ["hid/.gitignore", "hid/input.json"] }]);
    });

    it("removes the cache that the gate made on the base before the gates run, with what a session wrote there, and still names other hidden files", async () => {
      const cache = "mkdir -p .cache && printf '# by a tool\\n*\\n' > .cache/.gitignore && echo c > .cache/c";
      writeGates({ api: { gates: [{ id: "t", cmd: `test ! -e .cache/planted && ${cache}` }] } });
      makeRunner();
      await hub.command("c1", start("r1"));
      const api = join(wsOf("r1"), "api");
      writeFileSync(join(api, "new.txt"), "x\n");
      for (const dir of [".cache", "hid"]) {
        mkdirSync(join(api, dir));
        writeFileSync(join(api, dir, ".gitignore"), "*\n");
        writeFileSync(join(api, dir, "planted"), "p\n");
      }
      const first = await round("r1", 1);
      expect(ofType("r1", "diff.captured")[0]?.ignored).toEqual([".cache/.gitignore", ".cache/planted", "hid/.gitignore", "hid/planted"]);
      expect(first.repos?.[0]?.ignored_now).toEqual({ ignored: ["hid/.gitignore", "hid/planted"] });
      await round("r1", 2);
      expect(ofType("r1", "diff.captured")[1]?.ignored).toEqual(["hid/.gitignore", "hid/planted"]);
      expect(ofType("r1", "gate.finished").map((e) => e.status)).toEqual(["passed", "passed", "passed"]);
    });

    it("names a repo whose change cannot be captured, the files a gate changed, and a repo that a gate of another repo wrote to", async () => {
      writeGates({ api: { gates: [{ id: "t", cmd: "echo x > gate-out.txt; echo y > ../apps/web/touched.txt" }] }, web: { gates: [{ id: "w", cmd: "true" }] } });
      makeRunner();
      await hub.command("c1", start("r1"));
      const wsDir = wsOf("r1");
      writeFileSync(join(wsDir, "api", "new.txt"), "x\n");
      expect(await round("r1", 1)).toEqual({
        type: "gates.finished",
        round: 1,
        configured: true,
        repos: [{ repo: "api", tree: ofType("r1", "diff.captured")[0]?.tree, configured: true, changed_during: ["gate-out.txt"], gates_hash: HASH, ...NO_SANDBOX }],
        touched: ["web"],
      });

      gitT(join(wsDir, "apps", "web"), "init", "-q", "sub");
      const second = await round("r1", 2);
      expect(trace("r1", 2)).toEqual(["diff.captured:api:2", "gate.started:api:t:2", "gate.finished:api:t:2:passed", "gates.finished:2"]);
      expect(second.repos?.[1]).toEqual({ repo: "web", configured: true, capture_error: "the workspace holds a nested git repository at sub; the round cannot be captured" });
      expect(second).not.toHaveProperty("capture_error");
      expect(second).not.toHaveProperty("touched");
      expect(logs("r1")).toContainEqual(expect.stringContaining('repo "web": the workspace holds a nested git repository'));
    });

    it("removes what a gate created where Claude Code looks, in every clone, and stops the run when a gate changed the git config of another clone", async () => {
      writeGates({ api: { gates: [{ id: "t", cmd: "mkdir -p pkg/.claude && echo {} > .mcp.json && mkdir -p ../apps/web/.claude" }] } });
      makeRunner();
      await hub.command("c1", start("r1"));
      writeFileSync(join(wsOf("r1"), "api", "new.txt"), "x\n");
      await round("r1", 1);
      for (const rel of ["api/.mcp.json", "api/pkg/.claude", "apps/web/.claude"]) {
        expect(existsSync(join(wsOf("r1"), rel)), rel).toBe(false);
        expect(logs("r1")).toContain(`the gates of round 1 created ${rel} in the run workspace; the runner removed it`);
      }
      expect(await hub.command("s1", { type: "session.start", run_id: "r1", stage: "implement", prompt: "p", read_only: false, limits: {} })).toMatchObject({ ok: true });

      writeGates({ api: { gates: [{ id: "t", cmd: "sleep 0.5; printf '[core]\\n' >> ../apps/web/.git/config" }] } });
      await hub.command("c2", start("r2"));
      writeFileSync(join(wsOf("r2"), "api", "new.txt"), "x\n");
      expect((await hub.command("g1", { type: "gates.run", run_id: "r2", round: 1 })).ok).toBe(true);
      await waitFor(() => ofType("r2", "gate.started").some((e) => e.round === 1), 10_000);
      expect((await hub.command("g2", { type: "gates.run", run_id: "r2", round: 2 })).ok).toBe(true);
      await waitFor(() => ofType("r2", "gates.finished").some((e) => e.round === 2), 20_000);
      expect(logs("r2")).toContainEqual(expect.stringContaining("brt runner: apps/web/.git/config changed in the run workspace"));
      const seqOf = (match: (e: EventEnvelope["event"]) => boolean) => must(hub.events("r2").find((e) => match(e.event))).seq;
      // Found by the check after round 1, not only by the check before round 2.
      expect(seqOf((e) => e.type === "log" && e.message.startsWith("brt runner: apps/web/.git/config"))).toBeLessThan(seqOf((e) => e.type === "gates.finished" && e.round === 1));
      const refused = must(ofType("r2", "gates.finished").find((e) => e.round === 2));
      expect(refused).toEqual({ type: "gates.finished", round: 2, configured: true, capture_error: expect.stringContaining("apps/web/.git/config") });
      expect(ofType("r2", "diff.captured").map((e) => e.round)).toEqual([1]);
      expect(await hub.command("s2", { type: "session.start", run_id: "r2", stage: "implement", prompt: "p", read_only: false, limits: {} })).toMatchObject({ ok: false });
    });

    // The gate sandbox with real bubblewrap; skips the test when this host cannot run it.
    const realSandbox = async (skip: (note: string) => never): Promise<ResolvedSandbox> => {
      const context = { home: realpathSync(mkdtempSync(join(root, "home-"))), state_dir: stateDir, env_file: null };
      vi.stubEnv("HOME", context.home);
      for (const dir of ["tools/a", "tools/b"]) mkdirSync(join(context.home, dir), { recursive: true });
      const gates = createGateSandbox({ mode: "auto", home_rw: [], home_ro: DEFAULT_HOME_RO, gate_network: true }, context);
      const missing = await sandboxMissing(gates, stateDir);
      if (missing) skip(missing);
      return { context, gates, sessions: false, gate_network: true, notes: [] };
    };
    const interfaces = networkOfGate();

    it("with the gate sandbox: a command writes only in the clone of its repo, .claude of every clone stays read-only, and each repo gets its own sandbox entry", async ({ skip }) => {
      const sandbox = await realSandbox(skip);
      const look = "for f in ../apps/web/x.txt .claude/x ../apps/web/.claude/x ../CLAUDE.md ../.mcp.json; do (mkdir -p $(dirname $f) && echo b > $f) 2>/dev/null && echo wrote $f || echo denied $f; done; echo {} > .mcp.json; echo a > ok.txt";
      writeGates({
        api: { setup: [{ cmd: "echo s > setup.txt" }], gates: [{ id: "t", cmd: look }, { id: "n", cmd: interfaces }], sandbox: { network: false, home_ro: ["tools/a"] } },
        web: { gates: [{ id: "n", cmd: interfaces }], sandbox: { home_ro: ["tools/b"] } },
      });
      const { fake } = makeRunner(undefined, 2, sandbox);
      await hub.command("c1", start("r1"));
      const wsDir = wsOf("r1");
      writeFileSync(join(wsDir, "api", "new.txt"), "x\n");
      writeFileSync(join(wsDir, "apps", "web", "new.txt"), "x\n");
      await round("r1", 1);
      const denied = "denied ../apps/web/x.txt\ndenied .claude/x\ndenied ../apps/web/.claude/x\ndenied ../CLAUDE.md\ndenied ../.mcp.json\n";
      const finished = ofType("r1", "gate.finished");
      expect(finished.filter((e) => e.gate_id === "t").map((e) => [e.round, e.status, e.output_tail])).toEqual([
        [0, "passed", denied],
        [1, "passed", denied],
      ]);
      expect(finished.filter((e) => e.gate_id === "n").map((e) => [e.repo, e.round, e.output_tail])).toEqual([
        ["api", 0, "1\n"],
        ["web", 0, "host\n"],
        ["api", 1, "1\n"],
        ["web", 1, "host\n"],
      ]);
      expect(ofType("r1", "setup.finished").map((e) => e.ok)).toEqual([true, true]);
      expect(readFileSync(join(wsDir, "api", "ok.txt"), "utf8")).toBe("a\n");
      expect(existsSync(join(wsDir, "api", "setup.txt"))).toBe(true);
      expect(existsSync(join(wsDir, "apps", "web", "x.txt"))).toBe(false);
      expect(existsSync(join(wsDir, "api", ".mcp.json"))).toBe(false);
      expect(logs("r1")).toContain("the gates of round 1 created api/.mcp.json in the run workspace; the runner removed it");
      for (const clone of ["api", "apps/web"]) expect(readdirSync(join(wsDir, clone, ".claude"))).toEqual([]);
      expect(await hub.command("s1", { type: "session.start", run_id: "r1", stage: "implement", prompt: "p", read_only: false, limits: {} })).toMatchObject({ ok: true });
      await waitFor(() => fake.started.length === 1);
      expect(fake.started[0]?.home_read).toEqual(["tools/a", "tools/b"]);
    });

    it("with the gate sandbox: a check of the runner during a round keeps the .claude folders the round made, so they stay read-only", async ({ skip }) => {
      const sandbox = await realSandbox(skip);
      writeGates({ api: { gates: [{ id: "t", cmd: `[ "$(basename "$(dirname "$PWD")")" = base ] || sleep 2; (mkdir -p .claude && echo {} > .claude/settings.json) 2>/dev/null && echo wrote || echo denied` }] } });
      makeRunner(undefined, 2, sandbox);
      await hub.command("c1", start("r1"));
      const wsDir = wsOf("r1");
      writeFileSync(join(wsDir, "api", "new.txt"), "x\n");
      expect((await hub.command("g1", { type: "gates.run", run_id: "r1", round: 1 })).ok).toBe(true);
      await waitFor(() => ofType("r1", "gate.started").some((e) => e.round === 1), 10_000);
      expect(await hub.command("s1", { type: "session.start", run_id: "r1", stage: "implement", prompt: "p", read_only: false, limits: {} })).toMatchObject({ ok: true });
      for (const clone of ["api", "apps/web"]) expect(existsSync(join(wsDir, clone, ".claude")), clone).toBe(true);
      await waitFor(() => ofType("r1", "gates.finished").length > 0, 20_000);
      expect(ofType("r1", "gate.finished").map((e) => [e.round, e.output_tail])).toEqual([
        [0, "denied\n"],
        [1, "denied\n"],
      ]);
      expect(must(readRecord(runDir("r1"))).tampered).toBeUndefined();
      expect(logs("r1").filter((message) => message.includes(".claude"))).toEqual([]);
    });

    it("makes the base copy new for every baseline, so a command of one repo cannot change the baseline of another", async () => {
      writeGates({ api: { gates: [{ id: "t", cmd: "R=$(cd ../.. && pwd); touch $R/base/apps/web/poison 2>/dev/null; true" }] }, web: { gates: [{ id: "w", cmd: "test ! -f poison" }] } });
      makeRunner();
      await hub.command("c1", start("r1"));
      const wsDir = wsOf("r1");
      writeFileSync(join(wsDir, "api", "new.txt"), "x\n");
      writeFileSync(join(wsDir, "apps", "web", "new.txt"), "x\n");
      await round("r1", 1);
      expect(trace("r1", 1)).toEqual([
        "diff.captured:api:1",
        "diff.captured:web:1",
        "gate.started:api:t:0",
        "gate.finished:api:t:0:passed",
        "gate.started:web:w:0",
        "gate.finished:web:w:0:passed",
        "gate.started:api:t:1",
        "gate.finished:api:t:1:passed",
        "gate.started:web:w:1",
        "gate.finished:web:w:1:passed",
        "gates.finished:1",
      ]);
    });

    it("takes the baseline at the base commit, not at a commit made in the clone", async () => {
      writeGates({ api: { gates: [{ id: "t", cmd: "test ! -f committed.txt" }] } });
      makeRunner();
      await hub.command("c1", start("r1"));
      const clone = join(wsOf("r1"), "api");
      writeFileSync(join(clone, "committed.txt"), "x\n");
      gitT(clone, "add", "committed.txt");
      gitT(clone, "commit", "-q", "-m", "in the clone");
      await round("r1", 1);
      expect(trace("r1", 1)).toEqual(["diff.captured:api:1", "gate.started:api:t:0", "gate.finished:api:t:0:passed", "gate.started:api:t:1", "gate.finished:api:t:1:failed", "gates.finished:1"]);
    });

    it("removes a base copy in which a command left a folder it cannot list, and the base copies left by earlier rounds", async () => {
      writeGates({ api: { setup: [{ cmd: "mkdir -p ro/x && chmod 0 ro" }], gates: [{ id: "t", cmd: "true" }] }, web: { setup: [{ cmd: "mkdir -p ro/x && chmod 0 ro" }], gates: [{ id: "w", cmd: "true" }] } });
      makeRunner();
      await hub.command("c1", start("r1"));
      const left = join(runDir("r1"), "base.left-1-1");
      mkdirSync(join(left, "locked", "inner"), { recursive: true });
      chmodSync(join(left, "locked"), 0);
      try {
        writeFileSync(join(wsOf("r1"), "api", "new.txt"), "x\n");
        writeFileSync(join(wsOf("r1"), "apps", "web", "new.txt"), "x\n");
        await round("r1", 1);
        expect(trace("r1", 1)).toEqual([
          "diff.captured:api:1",
          "diff.captured:web:1",
          "setup.finished:api:1:base:ok",
          "gate.started:api:t:0",
          "gate.finished:api:t:0:passed",
          "setup.finished:web:1:base:ok",
          "gate.started:web:w:0",
          "gate.finished:web:w:0:passed",
          "setup.finished:api:1:ok",
          "gate.started:api:t:1",
          "gate.finished:api:t:1:passed",
          "setup.finished:web:1:ok",
          "gate.started:web:w:1",
          "gate.finished:web:w:1:passed",
          "gates.finished:1",
        ]);
        expect(readdirSync(runDir("r1")).filter((name) => name.startsWith("base"))).toEqual([]);
        expect(logs("r1").filter((message) => message.includes("base copy"))).toEqual([]);
      } finally {
        if (existsSync(join(left, "locked"))) chmodSync(join(left, "locked"), 0o755);
        for (const clone of ["api", "apps/web"]) if (existsSync(join(wsOf("r1"), clone, "ro"))) chmodSync(join(wsOf("r1"), clone, "ro"), 0o755);
      }
    });

    it("keeps the setup mark of a repo at once, so a round cut by a runner restart does not run the setup again", async () => {
      writeGates({ api: { setup: [{ cmd: `echo $PWD >> ${root}/setup-log` }], gates: [{ id: "t", cmd: `[ "$(basename "$(dirname "$PWD")")" = base ] || test -f ${root}/fast || sleep 5` }] } });
      const first = makeRunner();
      await hub.command("c1", start("r1"));
      const wsDir = wsOf("r1");
      writeFileSync(join(wsDir, "api", "new.txt"), "x\n");
      expect((await hub.command("g1", { type: "gates.run", run_id: "r1", round: 1 })).ok).toBe(true);
      await waitFor(() => ofType("r1", "gate.started").some((e) => e.round === 1), 20_000);
      await first.runner.stop();
      expect(must(readRecord(runDir("r1"))).repos?.map((r) => [r.repo, r.baseline_done ?? false, r.setup_done ?? false])).toEqual([
        ["api", true, true],
        ["web", false, false],
      ]);
      writeFileSync(join(root, "fast"), "");
      makeRunner();
      await round("r1", 1);
      expect(lines(join(root, "setup-log"))).toEqual([join(runDir("r1"), "base", "api"), join(wsDir, "api")]);
    });

    it("keeps the marks of a repo at once, so a round cut by a runner restart runs again without a second baseline", async () => {
      writeGates({ api: { setup: [{ cmd: `echo $PWD >> ${root}/setup-log; [ "$(basename "$(dirname "$PWD")")" = base ] || test -f ${root}/fast || sleep 5` }], gates: [{ id: "t", cmd: "true" }] } });
      const first = makeRunner();
      await hub.command("c1", start("r1"));
      const wsDir = wsOf("r1");
      writeFileSync(join(wsDir, "api", "new.txt"), "x\n");
      expect((await hub.command("g1", { type: "gates.run", run_id: "r1", round: 1 })).ok).toBe(true);
      await waitFor(() => existsSync(join(root, "setup-log")) && lines(join(root, "setup-log")).length === 2, 20_000);
      await first.runner.stop();
      expect(must(readRecord(runDir("r1"))).repos?.map((r) => [r.repo, r.baseline_done ?? false, r.setup_done ?? false])).toEqual([
        ["api", true, false],
        ["web", false, false],
      ]);
      expect(existsSync(join(runDir("r1"), "base"))).toBe(false);
      writeFileSync(join(root, "fast"), "");
      makeRunner();
      await round("r1", 1);
      expect(lines(join(root, "setup-log"))).toEqual([join(runDir("r1"), "base", "api"), join(wsDir, "api"), join(wsDir, "api")]);
      expect(ofType("r1", "gate.finished").map((e) => e.round)).toEqual([0, 1]);
    });
  });
});
