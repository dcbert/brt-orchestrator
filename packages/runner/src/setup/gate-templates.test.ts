import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GATE_TEMPLATES } from "@brt/protocol";
import { repoRoot, sourceFile } from "@brt/testkit/sources";
import { formatDoctorReport, runDoctor } from "./doctor.ts";
import { initGates, readGateTemplate, suggestedTemplates } from "./gate-templates.ts";
import { readGatesFile, repoGatesEntry } from "../gates/gates.ts";
import { newRepo } from "./new-repo.ts";
import { sandboxMissing } from "../testing/sandbox-test-support.ts";
import { gateProxySocketPath, startGateProxy } from "../sandbox/gate-net.ts";
import { DEFAULT_HOME_RO, DEFAULT_HOME_RW, createGateSandbox, type ResolvedSandbox } from "../sandbox/sandbox.ts";
import { gitT, makeRepo } from "../testing/test-support.ts";

const MAIN = sourceFile("runner", "main.ts");

describe("gates.json templates", () => {
  let root: string;
  let ws: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-gate-templates-")));
    ws = join(root, "ws");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each(GATE_TEMPLATES.map((template) => template.name))("%s is a valid entry of gates.json, read as a run reads it", (name) => {
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const sandbox = { gates: createGateSandbox({ mode: "auto", home_rw: DEFAULT_HOME_RW, home_ro: DEFAULT_HOME_RO, gate_network: false }, { home, state_dir: join(root, "state"), env_file: null }) } as ResolvedSandbox;
    expect(initGates(ws, "app", name)).toEqual({ path: join(ws, "agent-docs", "gates.json") });
    const entry = repoGatesEntry(ws, "app", sandbox);
    expect(entry).not.toHaveProperty("error");
    const gates = "gates" in entry ? entry.gates : null;
    expect(gates?.setup.length).toBeGreaterThan(0);
    expect(gates?.gates.length).toBeGreaterThan(0);
  });

  it.each(GATE_TEMPLATES.map((template) => template.name))("%s installs only in setup: its gates download nothing", (name) => {
    const entry = readGateTemplate(name) as { gates: { cmd: string }[] };
    for (const gate of entry.gates) {
      expect(gate.cmd).not.toMatch(/\b(npm (ci|install|i)|pip install|go (mod download|get|install)|cargo (fetch|install)|dependency:go-offline)\b/);
      if (/\b(mvn|gradlew)\b/.test(gate.cmd)) expect(gate.cmd).toMatch(/ (-o|--offline) /);
      if (/\bcargo (build|test)\b/.test(gate.cmd)) expect(gate.cmd).toContain("--offline");
    }
  });

  it("scripts/template-tests-check.ts expects every template whose setup downloads", () => {
    const script = readFileSync(join(repoRoot, "scripts", "template-tests-check.ts"), "utf8");
    const listed = JSON.parse(/^const TEMPLATES = (\[.*\]);$/m.exec(script)?.[1] ?? "[]") as string[];
    expect(listed).toEqual(GATE_TEMPLATES.map((template) => template.name).filter((name) => SAMPLES[name]?.network !== undefined));
  });

  it("adds the entry and keeps the others, and refuses an entry that exists, an invalid file and an unknown template", () => {
    mkdirSync(join(ws, "agent-docs"), { recursive: true });
    const path = join(ws, "agent-docs", "gates.json");
    writeFileSync(path, JSON.stringify({ web: { gates: [{ id: "t", cmd: "make test", required: true }] } }));
    expect(initGates(ws, "api", "go")).toEqual({ path });
    const file = JSON.parse(readFileSync(path, "utf8"));
    expect(file.web).toEqual({ gates: [{ id: "t", cmd: "make test", required: true }] });
    expect(file.api).toEqual(readGateTemplate("go"));
    expect(Object.keys(readGatesFile(ws) ?? {})).toEqual(["web", "api"]);

    const before = readFileSync(path, "utf8");
    expect(initGates(ws, "web", "rust")).toEqual({ error: `${path} has an entry for "web" already; it is not changed. Edit that entry, then run the doctor` });
    expect(initGates(ws, "x", "cobol")).toEqual({ error: expect.stringContaining('unknown template "cobol"; the templates are node-npm, python-pytest, go, rust, java-maven, java-gradle') });
    writeFileSync(path, "{ not json");
    expect(initGates(ws, "x", "go")).toEqual({ error: expect.stringContaining("is not valid JSON, so it is not changed") });
    writeFileSync(path, JSON.stringify({ web: { gates: [{ id: "bad id!", cmd: "x" }] } }));
    expect(initGates(ws, "x", "go")).toEqual({ error: expect.stringContaining("is not valid, so it is not changed") });
    expect(JSON.parse(readFileSync(path, "utf8")).x).toBeUndefined();
    expect(before).toContain('"web"');
    expect(readdirSync(join(ws, "agent-docs"))).toEqual(["gates.json"]);
  });

  it("writes an entry for an alias that is a name of Object.prototype, and refuses __proto__, which a run could not read", () => {
    expect(initGates(ws, "constructor", "go")).toHaveProperty("path");
    expect(initGates(ws, "toString", "rust")).toHaveProperty("path");
    const file = readGatesFile(ws) ?? {};
    expect(Object.keys(file)).toEqual(["constructor", "toString"]);
    expect(repoGatesEntry(ws, "constructor", null)).toEqual({ gates: expect.objectContaining({ gates: expect.arrayContaining([expect.objectContaining({ id: "vet" })]) }) });
    expect(repoGatesEntry(ws, "hasOwnProperty", null)).toEqual({ gates: null });
    expect(initGates(ws, "constructor", "go")).toEqual({ error: expect.stringContaining('has an entry for "constructor" already') });
    expect(initGates(ws, "__proto__", "go")).toEqual({ error: expect.stringContaining('a repo alias "__proto__" cannot have an entry') });
    expect(Object.keys(JSON.parse(readFileSync(join(ws, "agent-docs", "gates.json"), "utf8")))).toEqual(["constructor", "toString"]);
  });

  it("refuses a gates.json that is a symbolic link, and keeps the mode of an existing file", () => {
    mkdirSync(join(ws, "agent-docs"), { recursive: true });
    const path = join(ws, "agent-docs", "gates.json");
    const target = join(root, "elsewhere.json");
    writeFileSync(target, "{}\n");
    symlinkSync(target, path);
    expect(initGates(ws, "app", "go")).toEqual({ error: `${path} is a symbolic link, so it is not changed; add the entry to the file it points to by hand` });
    expect(readFileSync(target, "utf8")).toBe("{}\n");
    expect(lstatSync(path).isSymbolicLink()).toBe(true);

    rmSync(path);
    writeFileSync(path, "{}\n", { mode: 0o640 });
    chmodSync(path, 0o640);
    expect(initGates(ws, "app", "go")).toEqual({ path });
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(Object.keys(readGatesFile(ws) ?? {})).toEqual(["app"]);
  });

  it("leaves no file behind when the write of gates.json fails part way", () => {
    mkdirSync(join(ws, "agent-docs"), { recursive: true });
    const path = join(ws, "agent-docs", "gates.json");
    const before = JSON.stringify({ web: { gates: [{ id: "t", cmd: `echo ${"x".repeat(1500)}`, required: true }] } });
    writeFileSync(path, before);
    const script = `import { initGates } from ${JSON.stringify(sourceFile("runner", "gate-templates.ts"))}; console.log(JSON.stringify(initGates(${JSON.stringify(ws)}, "app", "go")));`;
    const result = spawnSync("bash", ["-c", 'ulimit -f 1 && exec "$0" --input-type=module -e "$1"', process.execPath, script], { encoding: "utf8" });
    expect(result.stdout, result.stderr).toContain("could not be written: EFBIG");
    expect(readdirSync(join(ws, "agent-docs"))).toEqual(["gates.json"]);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("suggests the templates whose files the checkout has", () => {
    const checkout = join(root, "co");
    mkdirSync(checkout);
    expect(suggestedTemplates(checkout)).toEqual([]);
    writeFileSync(join(checkout, "go.mod"), "module x\n");
    writeFileSync(join(checkout, "package-lock.json"), "{}");
    expect(suggestedTemplates(checkout)).toEqual(["node-npm", "go"]);
  });
});

const has = (tool: string): boolean => spawnSync("bash", ["-c", `command -v ${tool}`], { stdio: "ignore" }).status === 0;

// The opt-in for the samples whose setup downloads from the network (PyPI, Maven Central, the Gradle wrapper).
const NETWORK_OPT_IN = "BRT_TEMPLATE_NETWORK_TESTS";

// What the starter of a template needs here to be made and checked. `network`: its setup downloads.
interface Sample {
  tools: string[];
  network?: string;
}
const SAMPLES: Record<string, Sample> = {
  "node-npm": { tools: ["node", "npm"] },
  go: { tools: ["go"] },
  rust: { tools: ["cargo", "rustc", "rustfmt"] },
  "python-pytest": { tools: ["python3"], network: "its setup installs pytest and setuptools from PyPI" },
  "java-maven": { tools: ["mvn", "java"], network: "its setup downloads JUnit and the Maven plugins from Maven Central" },
  "java-gradle": { tools: ["java", "gradle"], network: "its setup downloads Gradle through the wrapper, and JUnit from Maven Central" },
};

// The doctor runs with another HOME, where rustup finds no toolchain: it needs RUSTUP_HOME, and, when rustup has no
// default toolchain, one named in the sample.
function findRust(): { home: string; channel?: string } | null {
  const home = process.env.RUSTUP_HOME ?? join(homedir(), ".rustup");
  const env: NodeJS.ProcessEnv = { ...process.env, RUSTUP_HOME: home };
  const run = (command: string, args: string[], toolchain?: string) =>
    spawnSync(command, args, { cwd: tmpdir(), env: toolchain === undefined ? env : { ...env, RUSTUP_TOOLCHAIN: toolchain }, encoding: "utf8" });
  const complete = (toolchain?: string) => [["rustc", "--version"], ["rustfmt", "--version"], ["cargo", "clippy", "--version"]].every(([command, ...args]) => run(command as string, args, toolchain).status === 0);
  if (run("rustc", ["--version"]).status === 0) return { home };
  const installed = (run("rustup", ["toolchain", "list"]).stdout ?? "").split("\n").map((line) => line.split(" ")[0] ?? "");
  const channel = installed.find((name) => name !== "" && complete(name));
  return channel === undefined ? null : { home, channel };
}

const rust = SAMPLES.rust?.tools.every(has) ? findRust() : null;

function skipReason(name: string): string | null {
  const sample = SAMPLES[name];
  if (sample === undefined) return "no sample repo";
  const missing = sample.tools.filter((tool) => !has(tool));
  if (missing.length > 0) return `${missing.join(", ")} not installed`;
  if (name === "rust" && rust === null) return "rustup has no default toolchain, and no installed one has rustc, rustfmt and clippy";
  if (sample.network !== undefined && process.env[NETWORK_OPT_IN] !== "1") return `${sample.network}; set ${NETWORK_OPT_IN}=1 to run it`;
  return null;
}

// The repo that new-repo makes, with an origin as the person then gives it.
function starterRepo(root: string, ws: string, template: string): string {
  mkdirSync(join(ws, "agent-docs"), { recursive: true });
  writeFileSync(join(ws, "agent-docs", "workflow.env"), "REPOS=(\n)\n");
  const env = { ...process.env, GRADLE_USER_HOME: join(root, "gradle-seed-home") };
  const made = newRepo({ alias: "app", project: "example/app", template, workspace_root: ws, repos: new Map(), repos_from_env: false, env });
  expect(made).toEqual({ path: join(ws, "app"), text: expect.any(String) });
  const repo = join(ws, "app");
  expect(gitT(repo, "rev-list", "--count", "HEAD").trim()).toBe("1");
  expect(gitT(repo, "status", "--porcelain", "--untracked-files=all")).toBe("");
  if (template === "rust" && rust?.channel !== undefined) {
    writeFileSync(join(repo, "rust-toolchain.toml"), `[toolchain]\nchannel = "${rust.channel}"\n`);
    gitT(repo, "add", ".");
    gitT(repo, "commit", "-q", "-m", "the toolchain of this machine");
  }
  gitT(root, "clone", "-q", "--bare", repo, join(root, "app-up.git"));
  gitT(repo, "remote", "add", "origin", join(root, "app-up.git"));
  gitT(repo, "fetch", "-q", "origin");
  return repo;
}

// Real bubblewrap when it runs here, with the gate network off: the gates must pass without it.
const probeRoot = realpathSync(mkdtempSync(join(tmpdir(), "brt-template-probe-")));
const missing = await sandboxMissing(
  createGateSandbox({ mode: "auto", home_rw: [], home_ro: [], gate_network: true }, { home: join(probeRoot, "home"), state_dir: join(probeRoot, "state"), env_file: null }),
  join(probeRoot, "state"),
);
const bwrapOk = missing === "";
rmSync(probeRoot, { recursive: true, force: true });
if (missing) console.warn(`[gate-templates.test] the doctor samples run without the gate sandbox, and the doctor test of its settings is skipped: ${missing}`);

describe("the doctor on a sample repo per template", () => {
  let root: string;
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  for (const template of GATE_TEMPLATES) {
    const reason = skipReason(template.name);
    if (reason !== null) console.warn(`[gate-templates.test] skipping the doctor on the ${template.name} sample: ${reason}`);
    it.skipIf(reason !== null)(`${template.name}: setup and every gate pass${bwrapOk ? " in the gate sandbox without the gate network" : ""}`, { timeout: 300_000 }, async () => {
      root = realpathSync(mkdtempSync(join(tmpdir(), `brt-template-${template.name}-`)));
      const ws = join(root, "ws");
      const source = starterRepo(root, ws, template.name);
      const home = join(root, "home");
      for (const dir of DEFAULT_HOME_RW) mkdirSync(join(home, dir), { recursive: true });
      vi.stubEnv("HOME", home);
      if (template.name === "rust" && rust !== null) vi.stubEnv("RUSTUP_HOME", rust.home);
      for (const name of ["XDG_CACHE_HOME", "npm_config_cache", "NPM_CONFIG_CACHE", "GOPATH", "GOFLAGS", "CARGO_HOME", "CARGO_TARGET_DIR", "PIP_CACHE_DIR", "GRADLE_USER_HOME", "MAVEN_OPTS"]) vi.stubEnv(name, undefined);
      const stateDir = join(root, "state");
      // As on a worker with the default settings: what setup downloads comes through the gate proxy.
      const proxy = bwrapOk && SAMPLES[template.name]?.network !== undefined ? await startGateProxy(gateProxySocketPath(stateDir)) : null;
      const context = { home, state_dir: stateDir, env_file: null, ...(proxy ? { net_socket: proxy.socket } : {}) };
      const sandbox: ResolvedSandbox | null = bwrapOk
        ? { context, gates: createGateSandbox({ mode: "auto", home_rw: DEFAULT_HOME_RW, home_ro: DEFAULT_HOME_RO, gate_network: false }, context), sessions: false, gate_network: false, notes: [] }
        : null;
      const report = await runDoctor({ repo: "app", repos: new Map([["app", source]]), workspace_root: ws, kit_root: null, state_dir: stateDir, sandbox, run_id: "doctor-1" }).finally(() => proxy?.close());
      expect(report.ok, formatDoctorReport(report)).toBe(true);
      expect(report.gate_sandbox).toBe(bwrapOk);
      expect(report.gates.map((gate) => [gate.gate_id, gate.status])).toEqual((readGateTemplate(template.name) as { gates: { id: string }[] }).gates.map((gate) => [gate.id, "passed"]));
      expect(existsSync(join(stateDir, "runs", "doctor-1"))).toBe(false);
    });
  }
});

// Five starts of the runner CLI as real node processes, each loading the runner from source, and a real doctor run.
// On a machine busy with other test runs that takes more than the default 5 s.
describe("gates-init from the command line", { timeout: 60_000 }, () => {
  let root: string;
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("proposes gates and writes nothing, adds the entry from a template, runs the doctor, and refuses a second time", () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-gates-init-")));
    const repo = makeRepo(root, { "package.json": '{"name":"s","version":"1.0.0","scripts":{"build":"node -e 0","lint":"node -e 0","test":"node -e 0"}}\n', "package-lock.json": '{"name":"s","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"s","version":"1.0.0"}}}\n' }, "app");
    const ws = join(root, "ws");
    mkdirSync(ws);
    const home = join(root, "home");
    mkdirSync(home);
    const env = { PATH: process.env.PATH ?? "", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", BRT_REPOS: `app=${repo.source}`, BRT_WORKSPACE_ROOT: ws, BRT_STATE_DIR: join(root, "state"), BRT_SANDBOX: "off" };
    const cli = (...args: string[]) => spawnSync(process.execPath, [MAIN, ...args], { env, encoding: "utf8", timeout: 120_000 });

    const listed = cli("gates-init", "app");
    expect(listed.status).toBe(0);
    expect(listed.stdout).toContain("gates for app, from package.json:\n  setup  npm ci --no-audit --no-fund\n  gate   build: npm run build\n           build = node -e 0\n  gate   lint: npm run lint\n           lint = node -e 0\n  gate   test: npm test\n           test = node -e 0\n");
    expect(listed.stdout).toContain("node packages/runner/src/main.ts gates-init app --yes\n");
    expect(listed.stdout).toContain("  node-npm       Node.js with npm and a lockfile\n");
    expect(existsSync(join(ws, "agent-docs", "gates.json"))).toBe(false);

    const added = cli("gates-init", "app", "node-npm");
    expect(added.stderr).toContain(`[info] added the entry of app to ${join(ws, "agent-docs", "gates.json")} from the template node-npm`);
    expect(added.stdout).toContain("gate test: passed");
    expect(added.stdout.trimEnd().split("\n").at(-1)).toBe("result: ok");
    expect(added.status).toBe(0);
    expect(JSON.parse(readFileSync(join(ws, "agent-docs", "gates.json"), "utf8"))).toEqual({ app: readGateTemplate("node-npm") });

    const again = cli("gates-init", "app", "go");
    expect(again.status).toBe(1);
    expect(again.stderr).toContain('has an entry for "app" already; it is not changed');
    expect(cli("gates-init", "nope", "go").stderr).toContain('unknown repo "nope"; this worker has app');
    expect(cli("gates-init").status).toBe(2);
  });

  const yesSetup = (sandbox: string) => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-gates-init-")));
    const mark = join(root, "ran");
    const good = makeRepo(root, { "package.json": `${JSON.stringify({ scripts: { test: `touch '${mark}' || true` } })}\n` }, "good");
    const bad = makeRepo(root, { "package.json": '{"scripts":{"build":"node -e 0","test":"node -e process.exit(1)"}}\n' }, "bad");
    const ws = join(root, "ws");
    mkdirSync(ws);
    const env = { PATH: process.env.PATH ?? "", HOME: join(root, "home"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", BRT_REPOS: `good=${good.source},bad=${bad.source}`, BRT_WORKSPACE_ROOT: ws, BRT_STATE_DIR: join(root, "state"), BRT_SANDBOX: sandbox, BRT_SANDBOX_NET: "host" };
    mkdirSync(env.HOME);
    return { mark, file: join(ws, "agent-docs", "gates.json"), cli: (...args: string[]) => spawnSync(process.execPath, [MAIN, ...args], { env, encoding: "utf8", timeout: 120_000 }) };
  };

  it("with --yes runs nothing of the repo without the gate sandbox", () => {
    const { mark, file, cli } = yesSetup("off");
    const out = cli("gates-init", "good", "--yes");
    expect(out.stdout).toContain("this worker has no gate sandbox");
    expect(out.status).toBe(1);
    expect([existsSync(mark), existsSync(file)]).toEqual([false, false]);
  });

  it.skipIf(!bwrapOk)("with --yes keeps the proposal only when all of it passed on a new clone", () => {
    const { file, cli } = yesSetup("auto");
    const failed = cli("gates-init", "bad", "--yes");
    expect(failed.stdout).toContain("gate test: FAILED");
    expect(failed.stdout).toContain("nothing was written");
    expect(failed.status).toBe(1);
    expect(existsSync(file)).toBe(false);

    const kept = cli("gates-init", "good", "--yes");
    expect(kept.stdout).toContain(`added the gates of good to ${file}`);
    expect(kept.status).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ good: { gates: [{ id: "test", cmd: "npm test" }] } });
    expect(cli("gates-init", "good", "--yes").status).toBe(1);
  });
});

describe.skipIf(!bwrapOk)("doctor without a repo, with the gate sandbox", () => {
  let root: string;
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("checks the sandbox settings of gates.json as the runner's preflight does", () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-doctor-gates-")));
    const repo = makeRepo(root, { "README.md": "hi\n" }, "app");
    const ws = join(root, "ws");
    mkdirSync(join(ws, "agent-docs"), { recursive: true });
    writeFileSync(join(ws, "agent-docs", "gates.json"), JSON.stringify({ app: { gates: [{ id: "t", cmd: "true" }], sandbox: { home_rw: [".ssh"] } } }));
    const home = join(root, "home");
    mkdirSync(home);
    const env = { PATH: process.env.PATH ?? "", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", BRT_REPOS: `app=${repo.source}`, BRT_WORKSPACE_ROOT: ws, BRT_STATE_DIR: join(root, "state"), BRT_SANDBOX: "auto", BRT_SANDBOX_NET: "host" };
    const result = spawnSync(process.execPath, [MAIN, "doctor"], { env, encoding: "utf8", timeout: 60_000 });
    expect(result.stdout).toMatch(/^FAILED {2}gates app: refused: sandbox.home_rw: ".ssh" holds credentials and cannot be bound into the sandbox$/m);
    expect(result.status).toBe(1);
  });
});
