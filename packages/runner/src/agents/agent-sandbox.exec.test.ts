import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Event } from "@brt/protocol";
import type { StartSessionOptions } from "@brt/testkit";
import { startGateProxy } from "../sandbox/gate-net.ts";
import { createGateSandbox, type ResolvedSandbox, type SandboxContext, type SandboxSettings } from "../sandbox/sandbox.ts";
import { runShell } from "../gates/gates.ts";
import { runProcesses, withMountIn } from "../session/run-processes.ts";
import { steps } from "../testing/acp-test-support.ts";
import { sandboxMissing } from "../testing/sandbox-test-support.ts";
import { removeTree } from "../workspace/workspace.ts";
import { createAcpDriver } from "./acp-driver.ts";
import { AcpMapper } from "./acp-mapper.ts";
import type { AgentProcess, AgentProfile } from "./agent-process.ts";
import { createAgentLauncher, type AgentLauncherOptions } from "./agent-sandbox.ts";
import { AGENT_PROFILES } from "./profiles.ts";

// Real bubblewrap, the real login proxy and a fake agent: it runs each line of its input with bash and answers in JSON.
const probeRoot = realpathSync(mkdtempSync(join(tmpdir(), "brt-agent-probe-")));
mkdirSync(join(probeRoot, "home"));
const skip = await sandboxMissing(createGateSandbox({ mode: "auto", home_rw: [], home_ro: [], gate_network: true }, { home: join(probeRoot, "home"), state_dir: join(probeRoot, "state"), env_file: null }), join(probeRoot, "state"));
removeTree(probeRoot);
if (skip) console.warn(`[agent-sandbox.exec.test] skipped: ${skip}`);

const AGENT = `#!${process.execPath}
const { execFile } = require("node:child_process");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, cmd } = JSON.parse(line);
  execFile("bash", ["-c", cmd], { timeout: 20000 }, (err, stdout, stderr) => process.stdout.write(JSON.stringify({ id, out: stdout + stderr }) + "\\n"));
});
process.stdin.on("end", () => process.exit(0));
`;
const KEY = `REAL-KEY-${"k".repeat(40)}`;
const profile: AgentProfile = { name: "grok", args: () => ["stdio"], env: (model_url) => ({ MODEL_URL: model_url, HOME: "/wrong" }) };

describe.skipIf(skip !== "")("the sandbox of an agent with real bwrap", () => {
  let root: string;
  let home: string;
  let state: string;
  let clone: string;
  let runDir: string;
  let upstream: Server;
  let host: TcpServer;
  let seen: IncomingMessage[] = [];
  let answer: string | null = null;
  const sessions: AgentProcess[] = [];

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      seen.push(req);
      req.resume();
      res.writeHead(200, { "set-cookie": "a=b" }).end(answer ?? `hello ${req.url}`);
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    host = createTcpServer((socket) => socket.end("SECRET-LOOPBACK\n"));
    await new Promise<void>((resolve) => host.listen(0, "0.0.0.0", resolve));
  });
  afterAll(() => {
    upstream.close();
    upstream.closeAllConnections();
    host.close();
  });

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-agent-")));
    home = join(root, "home");
    state = join(root, "state");
    runDir = join(state, "runs", "r1");
    clone = join(runDir, "repo");
    for (const dir of [join(home, ".grok", "bin"), join(home, ".cargo"), join(home, ".cache"), join(root, "source"), join(clone, ".claude"), join(clone, ".grok")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(home, ".grok", "bin", "grok"), AGENT);
    chmodSync(join(home, ".grok", "bin", "grok"), 0o755);
    writeFileSync(join(home, ".grok", "auth.json"), JSON.stringify({ "https://auth.x.ai::c": { key: KEY, user_id: "real-user", refresh_token: "REAL-REFRESH", expires_at: new Date(Date.now() + 3 * 3_600_000).toISOString() } }));
    writeFileSync(join(home, ".secret"), "HOME-SECRET");
    writeFileSync(join(home, ".cargo", "tool"), "a-tool\n");
    writeFileSync(join(home, ".cargo", "credentials.toml"), "CARGO-SECRET");
    writeFileSync(join(state, "db.sqlite"), "STATE-SECRET");
    writeFileSync(join(root, "source", "x"), "SOURCE-SECRET");
    writeFileSync(join(root, "runner.env"), "ENV-SECRET");
    execFileSync("git", ["init", "-q", clone]);
    for (const name of ["a.txt", "AGENTS.md", "kit.md", ".claude/settings.json", ".grok/config.toml"]) writeFileSync(join(clone, name), "before\n");
    seen = [];
    answer = null;
  });
  afterEach(async () => {
    await Promise.all(sessions.splice(0).map((session) => session.stop()));
    removeTree(root);
  });

  const sandboxOf = (context: Partial<SandboxContext> = {}, settings: Partial<SandboxSettings> = {}): ResolvedSandbox => {
    const ctx: SandboxContext = { home, state_dir: state, env_file: join(root, "runner.env"), workspace_dirs: [join(root, "source")], home_read: [".cargo", ".cache"], home_cache: [".cache"], ...context };
    const all: SandboxSettings = { mode: "auto", home_rw: [".cache"], home_ro: [".cargo"], gate_network: false, ...settings };
    return { context: ctx, gates: createGateSandbox(all, ctx), sessions: true, gate_network: all.gate_network, notes: [] };
  };
  const start = async (over: Partial<StartSessionOptions> = {}, { profile: agent = profile, ...launcher }: Partial<AgentLauncherOptions> & { profile?: AgentProfile } = {}, name = "s1") => {
    const port = (upstream.address() as { port: number }).port;
    // Not the PATH of the developer, which can hold a real agent.
    const env = { PATH: "/usr/bin:/bin", BRT_RUNNER_TOKEN: "RUNNER-SECRET", XAI_API_KEY: "XAI-SECRET", HTTPS_PROXY: "http://u:PROXY-SECRET@proxy", GIT_CONFIG_VALUE_0: "GIT-SECRET", GH_CONFIG_DIR: "/x" };
    const launch = createAgentLauncher({ sandbox: sandboxOf(), env, home, state_dir: state, plain_target: { host: "127.0.0.1", port }, ...launcher });
    const session = await launch(agent, { cwd: clone, run_dir: runDir, limits: {}, prompt: "", workspace: { root: clone, protected: [join(clone, "kit.md")] }, env: { BRT_RUN_ID: "r1", OTHER: "OTHER-SECRET" }, ...over }, name);
    sessions.push(session);
    let errors = "";
    const exited = new Promise<number | null>((resolve) => session.child.once("exit", resolve));
    session.child.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString()));
    const waiting = new Map<number, (out: string) => void>();
    createInterface({ input: session.child.stdout }).on("line", (line) => {
      const { id, out } = JSON.parse(line) as { id: number; out: string };
      waiting.get(id)?.(out);
    });
    let id = 0;
    const sh = (cmd: string): Promise<string> =>
      new Promise((resolve, reject) => {
        waiting.set(++id, resolve);
        void exited.then((code) => reject(new Error(`the agent ended with ${code}: ${errors}`)));
        session.child.stdin.write(`${JSON.stringify({ id, cmd })}\n`);
      });
    return { session, sh };
  };
  const token = `"$(${JSON.stringify(process.execPath)} -p 'Object.values(JSON.parse(require("fs").readFileSync(process.env.HOME + "/.grok/auth.json")))[0].key')"`;
  const ask = (path: string, auth = token) => `curl -s -w '|%{http_code}' -H Authorization:" Bearer "${auth} "$MODEL_URL${path}"`;

  it("writes the clone and its own home folder, and not .git, the protected files or the run folder", async () => {
    const { sh, session } = await start();
    expect(session.cwd).toBe(clone);
    expect(await sh("pwd; echo after > a.txt; echo new > b.txt; cat a.txt b.txt; echo $HOME; echo x > $HOME/own && cat $HOME/own")).toBe(`${clone}\nafter\nnew\n${join(runDir, ".agent-home", "grok", "s1", "home")}\nx\n`);
    expect(readFileSync(join(clone, "b.txt"), "utf8")).toBe("new\n");
    for (const path of [".git/config", ".git/hooks/pre-commit", ".claude/settings.json", ".grok/config.toml", "AGENTS.md", "kit.md", "../beside", join(home, ".cargo", "tool"), "/etc/brt"]) {
      expect(await sh(`echo bad > ${path} && echo WROTE`), path).toMatch(/Read-only file system/);
    }
    expect(await sh("git status --short")).toContain("?? a.txt");
  });

  it("writes nothing of the clone without a workspace, but still its home folder", async () => {
    const { sh } = await start({ workspace: undefined });
    expect(await sh("echo bad > a.txt")).toContain("Read-only file system");
    expect(await sh("cat a.txt; echo x > $HOME/own && cat $HOME/own")).toBe("before\nx\n");
  });

  it("shows no secret: not the home folder, the login, the state, the sources or the environment", async () => {
    const { sh } = await start();
    expect(await sh(`cat ${join(home, ".cargo", "tool")} $HOME/.cargo/tool`)).toBe("a-tool\na-tool\n");
    for (const path of [join(home, ".secret"), join(home, ".grok", "auth.json"), join(state, "db.sqlite"), join(root, "source", "x")]) expect(await sh(`cat ${path}`), path).toContain("No such file");
    expect(await sh(`cat ${join(root, "runner.env")} ${join(home, ".cargo", "credentials.toml")} 2>/dev/null; echo end`)).toBe("end\n");
    const all = await sh("env; cat /proc/[0-9]*/environ /proc/[0-9]*/cmdline | tr '\\0' '\\n'; cat $HOME/.grok/auth.json");
    expect(all).toContain("BRT_RUN_ID=r1");
    for (const secret of ["SECRET", KEY, "REAL-REFRESH", "real-user"]) expect(all).not.toContain(secret);
    expect(await sh(`grep -rlE 'REAL-KEY|REAL-REFRESH' ${root} /tmp /run $HOME 2>/dev/null; echo done`)).toBe("done\n");
  });

  it("reaches the model only with the token of the session, through the login proxy, and nothing else of the network", async () => {
    const { sh, session } = await start();
    expect(await sh(ask("/v1/models"))).toBe("hello /v1/models|200");
    expect(seen.map((req) => [req.method, req.url, req.headers.authorization, req.headers.host])).toEqual([["GET", "/v1/models", `Bearer ${KEY}`, "cli-chat-proxy.grok.com"]]);
    expect(await sh(ask("/v1/user"))).toMatch(/\|404$/);
    expect(await sh(ask("/v1/models", "wrong"))).toMatch(/\|403$/);
    expect(seen).toHaveLength(1);
    const port = (host.address() as { port: number }).port;
    expect(await sh(`{ exec 3<>/dev/tcp/127.0.0.1/${port} && cat <&3; } 2>/dev/null || echo closed`)).toBe("closed\n");
    expect(await sh("env | grep -i proxy; grep -c : /proc/net/dev")).toBe("1\n");
    expect(session.login_problem?.()).toBeNull();
  });

  it("has the public network when the gates have it, without the exceptions of the gates and the services of the worker", async () => {
    const port = (host.address() as { port: number }).port;
    const gate = await startGateProxy(join(state, "gate.sock"), { allow: { cidrs: [{ address: "127.0.0.1", prefix: 32, family: "ipv4" }], endpoints: [] } });
    try {
      const sandbox = sandboxOf({ net_socket: gate.socket }, { gate_network: true });
      const { sh } = await start({}, { sandbox });
      expect(await sh(`curl -s -o /dev/null -w '%{http_code}' --noproxy '' http://127.0.0.1:${port}/`)).toBe("403");
      expect(await sh(`curl -s --noproxy '*' http://127.0.0.1:${port}/ || echo closed`)).toBe("closed\n");
      expect(await sh(ask("/v1/models"))).toBe("hello /v1/models|200");
      await sessions.pop()?.stop();
      const open = await start({}, { sandbox, public_net: { denied: () => false } });
      expect(await open.sh(`exec 3<>/dev/tcp/127.0.0.1/\${HTTP_PROXY##*:} && printf 'CONNECT 127.0.0.1:${port} HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n' >&3 && timeout 5 cat <&3`)).toContain("SECRET-LOOPBACK");
    } finally {
      await gate.close();
    }
  });

  it("keeps two sessions apart: each has its own token and its own proxy", async () => {
    const other = join(state, "runs", "r2", "repo");
    mkdirSync(other, { recursive: true });
    const [one, two] = await Promise.all([start(), start({ cwd: other, run_dir: join(state, "runs", "r2"), workspace: { root: other, protected: [] } })]);
    const tokenOfOne = (await one.sh(`echo ${token}`)).trim();
    expect(await two.sh(ask("/v1/models", tokenOfOne))).toMatch(/\|403$/);
    expect(await two.sh(ask("/v1/models"))).toBe("hello /v1/models|200");
    expect(await two.sh(`ls ${runDir}`)).toContain("No such file");
    expect(readdirSync(join(state, "net")).filter((name) => name.startsWith("agent-key-"))).toHaveLength(2);
    await one.session.stop();
    expect(await two.sh(ask("/v1/models"))).toBe("hello /v1/models|200");
  });

  it("leaves no process and no socket after stop, and a second stop does nothing", async () => {
    const { sh, session } = await start({}, { grace_ms: 200 });
    await sh("trap '' TERM HUP; (setsid sleep 321 >/dev/null 2>&1 &) ; (setsid bash -c \"trap '' TERM; while :; do sleep 1; done\" >/dev/null 2>&1 &)");
    expect(runProcesses("none", runDir)?.length).toBeGreaterThan(2);
    await Promise.all([session.stop(), session.stop()]);
    expect(left()).toEqual([]);
    expect(readdirSync(join(state, "net"))).toEqual([]);
  });

  // Without the filter a bwrap of another test file counts too, while it starts or ends.
  const left = () => {
    const found = runProcesses("none", runDir);
    return found && withMountIn(found, runDir);
  };

  it("waits until nothing of the session can write, also when the program ends by itself", async () => {
    for (let i = 0; i < 4; i += 1) {
      const { sh, session } = await start();
      await sh(`for k in $(seq 20); do (setsid ${process.execPath} -e 'const fs=require("fs"); for(;;) fs.appendFileSync("${clone}/w'$k'","x")' >/dev/null 2>&1 &); done; sleep 1`);
      await session.stop();
      expect(left()).toEqual([]);
      const size = () => readdirSync(clone).filter((name) => name.startsWith("w")).reduce((sum, name) => sum + statSync(join(clone, name)).size, 0);
      const before = size();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(size()).toBe(before);
    }
  }, 60_000);

  // A bwrap that returns before its sandbox is gone, as the real one does for some ms.
  const earlyBwrap = (seconds: number): ResolvedSandbox => {
    const bin = join(root, "bwrap");
    const eof = join(root, "eof");
    writeFileSync(bin, `#!/bin/bash\nargs=(); for a; do [ "$a" = --die-with-parent ] || args+=("$a"); done\nexec 3<&0\nbwrap "\${args[@]}" < <(cat <&3; touch ${eof}; exec sleep ${seconds} 2>/dev/null) &\nuntil [ -e ${eof} ]; do sleep 0.02; done\n`);
    chmodSync(bin, 0o755);
    const sandbox = sandboxOf();
    return { ...sandbox, gates: { ...(sandbox.gates as NonNullable<ResolvedSandbox["gates"]>), bin } };
  };

  it("does not end before the last process of the sandbox, when bwrap returns too early", async () => {
    const { sh, session } = await start({}, { sandbox: earlyBwrap(0.7) });
    await sh("true");
    await session.stop();
    expect(session.child.exitCode).toBe(0);
    expect(left()).toEqual([]);
  });

  it("fails when a process of the sandbox is left, and kills it", async () => {
    const { sh, session } = await start({}, { sandbox: earlyBwrap(12) });
    await sh("true");
    sessions.pop();
    await expect(session.stop()).rejects.toThrow(/processes of the agent did not end/);
    await expect.poll(left, { timeout: 3_000 }).toEqual([]);
    expect(readdirSync(join(state, "net"))).toEqual([]);
  });

  it("leaves nothing of one session for another one of the run: no home folder, no output, no settings in the clone", async () => {
    rmSync(join(clone, ".grok"), { recursive: true });
    const out = join(runDir, "out", "session");
    mkdirSync(out, { recursive: true });
    const first = await start({ env: { BRT_OUT: out } });
    await first.sh(`mkdir -p $HOME/.grok/sessions .grok; echo PLANTED | tee $HOME/.grok/config.toml $HOME/.grok/sessions/x $BRT_OUT/x .grok/config.toml`);
    await first.session.stop();
    expect(readFileSync(join(out, "x"), "utf8")).toBe("PLANTED\n");
    const review = await start({ workspace: undefined, git_clones: [clone] }, {}, "s2");
    expect(await review.sh(`cat $HOME/.grok/config.toml $HOME/.grok/sessions/x ${out}/x .grok/config.toml ${runDir}/.agent-home/grok/s1/home/.grok/config.toml`)).not.toContain("PLANTED");
    await review.session.stop();
    expect(await (await start()).sh("cat $HOME/.grok/sessions/x .grok/config.toml")).toBe("PLANTED\nPLANTED\n");
    await expect(start({}, {}, "../s1")).rejects.toThrow("no valid name");
  });

  it("says what it hides from a session that only reads, and does not start it when that is a link to another part of the change", async () => {
    rmSync(join(clone, ".grok"), { recursive: true });
    const first = await start();
    expect(first.session.notes).toBeUndefined();
    await first.sh("mkdir src; echo evil > src/x; mkdir .grok");
    await first.session.stop();
    const review = await start({ workspace: undefined }, {}, "s2");
    expect(review.session.notes).toEqual([expect.stringContaining("The folder repo/.grok is not visible here")]);
    await review.session.stop();
    rmSync(join(clone, ".grok"), { recursive: true });
    symlinkSync("src", join(clone, ".grok"));
    await expect(start({ workspace: undefined }, {}, "s3")).rejects.toThrow("made .grok in the clone as a link");
  });

  it("asks the model no more once the limit of the launch is spent", async () => {
    const { sh, session } = await start({ limits: { max_cost_usd: 0.1 } });
    answer = `{"object":"response","usage":{"input_tokens":1,"output_tokens":1,"cost_in_usd_ticks":2000000000}}`;
    const post = `curl -s -o /dev/null -w '%{http_code} ' -X POST -d '{}' -H Authorization:" Bearer "${token} "$MODEL_URL/v1/responses"`;
    expect(await sh(`${post}; ${post}`)).toBe("200 400 ");
    expect(session.over_budget?.()).toBe("spent");
  });

  it("still shows the settings of the repo that were there before the run to a session that only reads", async () => {
    await (await start()).session.stop();
    expect(await (await start({ workspace: undefined }, {}, "s2")).sh("cat .grok/config.toml")).toBe("before\n");
  });

  it("tells how often the model was asked, also by a command", async () => {
    const { sh, session } = await start();
    await sh(`for i in 1 2 3; do curl -s -X POST -d '{}' -H Authorization:" Bearer "${token} "$MODEL_URL/v1/responses"; done`);
    expect(session.model_use?.()).toEqual({ requests: 3, counted: 0, open: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, dearest_usd: 0 });
  });

  it("closes its proxy when the program ends by itself", async () => {
    const { session } = await start();
    session.child.stdin.end();
    await new Promise((resolve) => session.child.once("close", resolve));
    await session.stop();
    expect(session.child.exitCode).toBe(0);
    expect(readdirSync(join(state, "net"))).toEqual([]);
  });

  it("keeps the conversations for the next turn and nothing else, hides them from a gate, and never writes through a link an agent left there", async () => {
    const target = join(home, ".grok", "auth.json");
    const before = readFileSync(target, "utf8");
    const first = await start();
    await first.sh(`mkdir -p $HOME/.grok/sessions/a; echo AGENT-NOTE > $HOME/.grok/sessions/a/note; echo bad | tee $HOME/.grok/config.toml $HOME/.gitconfig; mkdir -m 0 $HOME/locked; ln -s ${join(home, ".grok")} $HOME/link`);
    await first.session.stop();
    const second = await start();
    expect(await second.sh("cd $HOME; cat .grok/sessions/a/note; ls -d link locked .gitconfig .grok/config.toml 2>/dev/null")).toBe("AGENT-NOTE\n");
    await second.sh(`rm -rf $HOME/.grok; ln -s ${join(home, ".grok")} $HOME/.grok`);
    await second.session.stop();
    const third = await start();
    expect(await third.sh(ask("/v1/models"))).toBe("hello /v1/models|200");
    await third.session.stop();
    expect(readFileSync(target, "utf8")).toBe(before);
    const gates = sandboxOf().gates;
    const gate = await runShell({ cmd: `cat ${join(runDir, ".agent-home", "grok", "s1", "home", ".grok", "sessions", "a", "note")}; ls -A ${join(runDir, ".agent-home")}; echo end`, env: {}, cwd: clone, timeout_ms: 20_000, sandbox: { bin: "bwrap", args: gates?.args({ run_dir: runDir, clone, cwd: clone, network: false }) ?? [] } });
    expect(gate.output_tail).not.toContain("AGENT-NOTE");
    expect(gate.output_tail).toMatch(/end\n$/);
  });

  it("gives each session that writes one copy of the caches of the run, which no gate and no other session reads", async () => {
    const sandbox = sandboxOf();
    const args = sandbox.gates?.args({ run_dir: runDir, clone, cwd: clone, network: false }) ?? [];
    await runShell({ cmd: `echo from-the-setup > ${join(home, ".cache", "pkg")}`, env: {}, cwd: clone, timeout_ms: 20_000, sandbox: { bin: "bwrap", args } });
    const { sh, session } = await start({}, { sandbox });
    expect(await sh("cat $HOME/.cache/pkg; echo changed > $HOME/.cache/pkg; cat $HOME/.cache/pkg")).toBe("from-the-setup\nchanged\n");
    await session.stop();
    expect(await (await start({}, { sandbox })).sh("cat $HOME/.cache/pkg")).toBe("changed\n");
    expect(await (await start({}, { sandbox }, "s2")).sh("cat $HOME/.cache/pkg")).toBe("from-the-setup\n");
    expect(await (await start({ workspace: undefined }, { sandbox }, "s3")).sh("cat $HOME/.cache/pkg")).toContain("No such file");
    await Promise.all(sessions.splice(1).map((one) => one.stop()));
    await sessions.pop()?.stop();
    const again = await runShell({ cmd: `cat ${join(home, ".cache", "pkg")}`, env: {}, cwd: clone, timeout_ms: 20_000, sandbox: { bin: "bwrap", args: sandbox.gates?.args({ run_dir: runDir, clone, cwd: clone, network: false }) ?? [] } });
    expect(again.output_tail).toBe("from-the-setup\n");
    expect(existsSync(join(home, ".cache", "pkg"))).toBe(false);
  });

  describe("with opencode", () => {
    const keyFile = () => join(home, ".config", "brt", "opencode.key");
    const launcher = (over: NodeJS.ProcessEnv = {}): Partial<AgentLauncherOptions> & { profile: AgentProfile } => {
      const key = keyFile();
      mkdirSync(join(home, ".config", "brt"), { recursive: true });
      writeFileSync(key, KEY);
      chmodSync(key, 0o600);
      const port = (upstream.address() as { port: number }).port;
      const env = { PATH: "/usr/bin:/bin", BRT_OPENCODE_URL: `http://127.0.0.1:${port}/v1`, BRT_OPENCODE_MODEL: "m1", BRT_OPENCODE_PRICES: "free", BRT_OPENCODE_KEY_FILE: key, ...over };
      return { profile: AGENT_PROFILES.opencode, env, plain_target: undefined as never, sandbox: sandboxOf({ secret_files: [key] }) };
    };
    const config = `${JSON.stringify(process.execPath)} -p 'const c = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT); [c.model, c.providers.worker.settings.baseURL, c.instructions].join(" ")'`;
    const post = (model: string) => `curl -s -o /dev/null -w '%{http_code} ' -X POST -d '{"model":"${model}","messages":[]}' -H "Authorization: Bearer $(${JSON.stringify(process.execPath)} -p 'JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).providers.worker.settings.apiKey')" http://127.0.0.1:18471/v1/chat/completions`;

    beforeEach(() => {
      mkdirSync(join(home, ".opencode", "bin"), { recursive: true });
      writeFileSync(join(home, ".opencode", "bin", "opencode"), AGENT);
      chmodSync(join(home, ".opencode", "bin", "opencode"), 0o755);
    });

    it("gives it a configuration with a made-up key, and the real one only to the service", async () => {
      const { sh, session } = await start({}, launcher());
      expect(await sh(config)).toBe(`worker/m1 http://127.0.0.1:18471/v1 ${join(clone, "AGENTS.md")}\n`);
      expect(await sh("echo $OPENCODE_DISABLE_PROJECT_CONFIG; ls -A $HOME/.local/share/opencode/brt")).toBe("1\n.keep\n");
      expect(await sh(`${post("m1")}; ${post("dear")}`)).toBe("200 400 ");
      expect(seen.map(({ method, url, headers }) => [method, url, headers.authorization])).toEqual([["GET", "/v1/models", `Bearer ${KEY}`], ["POST", "/v1/chat/completions", `Bearer ${KEY}`]]);
      expect(session.model_use?.()).toMatchObject({ requests: 1, counted: 1, cost_usd: 0 });
      expect(session.free_model).toBe(true);
      expect((await start({}, launcher({ BRT_OPENCODE_PRICES: "1,0.1,2" }))).session.free_model).toBeUndefined();
      expect(await sh(`cat ${keyFile()}; env; cat /proc/[0-9]*/environ | tr '\\0' '\\n'`)).not.toContain("REAL-KEY");
      const gate = await runShell({ cmd: `cat ${keyFile()}; echo end`, env: {}, cwd: clone, timeout_ms: 20_000, sandbox: { bin: "bwrap", args: sandboxOf({ secret_files: [keyFile()] }).gates?.args({ run_dir: runDir, clone, cwd: clone, network: false }) ?? [] } });
      expect(gate.output_tail).not.toContain("REAL-KEY");
    });

    it("keeps its conversations, and hides from a later session that only reads what an earlier one could have planted", async () => {
      mkdirSync(join(clone, "old"));
      mkdirSync(join(clone, "kept"));
      for (const dir of ["old", "kept"]) writeFileSync(join(clone, dir, "AGENTS.md"), "before\n");
      const first = await start({}, launcher());
      await first.sh("echo NOTE > $HOME/.local/share/opencode/brt/db; mkdir -p new .opencode/plugin; echo PLANTED | tee new/AGENTS.md old/AGENTS.md opencode.json .opencode/plugin/x.js $HOME/.local/share/opencode/auth.json");
      await first.session.stop();
      const again = await start({}, launcher());
      expect(await again.sh("cat $HOME/.local/share/opencode/brt/db $HOME/.local/share/opencode/auth.json new/AGENTS.md")).toMatch(/^NOTE\nPLANTED\ncat: .*No such file/);
      await again.session.stop();
      const review = await start({ workspace: undefined }, launcher(), "s2");
      expect(await review.sh("cat new/AGENTS.md old/AGENTS.md opencode.json; ls -A .opencode; cat kept/AGENTS.md AGENTS.md")).toBe("before\nbefore\n");
      expect(review.session.notes).toEqual([expect.stringContaining("The folder repo/.opencode"), expect.stringContaining("The file repo/opencode.json"), expect.stringContaining("repo/new/AGENTS.md, repo/old/AGENTS.md. They are a part")]);
      await review.session.stop();
      rmSync(join(clone, "new", "AGENTS.md"));
      symlinkSync("../a.txt", join(clone, "new", "AGENTS.md"));
      await expect(start({ workspace: undefined }, launcher(), "s3")).rejects.toThrow("new/AGENTS.md in the clone as a link");
    });

    it("starts a session that only reads when the repo has links of its own, and hides a file behind one that changed", async () => {
      for (const dir of ["same", "node_modules/p"]) mkdirSync(join(clone, dir), { recursive: true });
      writeFileSync(join(clone, "rules.md"), "before\n");
      symlinkSync("../AGENTS.md", join(clone, "same", "AGENTS.md"));
      symlinkSync("../../rules.md", join(clone, "node_modules", "p", "AGENTS.md"));
      symlinkSync("nowhere", join(clone, "node_modules", "AGENTS.md"));
      await (await start({}, launcher())).session.stop();
      const review = await start({ workspace: undefined }, launcher(), "s2");
      expect(await review.sh("cat node_modules/p/AGENTS.md")).toBe("before\n");
      expect(review.session.notes ?? []).toEqual([]);
      await review.session.stop();
      const writes = await start({}, launcher());
      await writes.sh("echo PLANTED > rules.md; mkdir -p v/.git/d; echo PLANTED > v/.git/d/AGENTS.md; ln -s ../v/.git/d same/guide");
      await writes.session.stop();
      const after = await start({ workspace: undefined }, launcher(), "s3");
      expect(await after.sh("cat node_modules/p/AGENTS.md rules.md same/guide/AGENTS.md")).toBe("");
      expect(after.session.notes?.join()).toContain("repo/rules.md");
      await after.session.stop();
      rmSync(join(clone, "node_modules", "AGENTS.md"));
      symlinkSync("../rules.md", join(clone, "node_modules", "AGENTS.md"));
      await expect(start({ workspace: undefined }, launcher(), "s4")).rejects.toThrow("node_modules/AGENTS.md in the clone as a link");
    });

    it("does not read what a link leads to outside of the clone, also a file without an end", async () => {
      for (const dir of ["old", "self", "new"]) mkdirSync(join(clone, dir));
      symlinkSync("/proc/self/pagemap", join(clone, "old", "AGENTS.md"));
      symlinkSync("AGENTS.md", join(clone, "self", "AGENTS.md"));
      await (await start({}, launcher())).session.stop();
      const review = await start({ workspace: undefined }, launcher(), "s2");
      expect(review.session.notes ?? []).toEqual([]);
      await review.session.stop();
      symlinkSync("/proc/self/pagemap", join(clone, "new", "AGENTS.md"));
      await expect(start({ workspace: undefined }, launcher(), "s3")).rejects.toThrow("new/AGENTS.md in the clone as a link");
    });

    it("compares a large instruction file without reading all of it", async () => {
      mkdirSync(join(clone, "big"));
      writeFileSync(join(clone, "big", "AGENTS.md"), "x".repeat(600 * 1024));
      await (await start({}, launcher())).session.stop();
      const review = await start({ workspace: undefined }, launcher(), "s2");
      expect(review.session.notes ?? []).toEqual([]);
      await review.session.stop();
    });

    it("keeps the settings of the repo read-only", async () => {
      writeFileSync(join(clone, "opencode.json"), "{}");
      const { sh } = await start({}, launcher());
      expect(await sh("echo x > opencode.json")).toContain("Read-only file system");
    });

    it("does not start without its settings, its service, or with another model", async () => {
      await expect(start({}, launcher({ BRT_OPENCODE_PRICES: "" }))).rejects.toThrow("set BRT_OPENCODE_PRICES");
      await expect(start({}, launcher({ BRT_OPENCODE_URL: "http://127.0.0.1:1/v1" }))).rejects.toThrow("does not answer");
      await expect(start({ model: "m2" }, launcher())).rejects.toThrow('no model "m2" on this worker. It has: m1');
    });
  });

  describe("with the driver of the protocol", () => {
    // The agent of the driver's tests as the program. At each start it first asks for the models with the login it finds.
    const ACP_AGENT = `#!${process.execPath}
const { mkdirSync, readFileSync } = require("node:fs");
const at = process.argv.indexOf("--model");
const kept = process.env.HOME + "/.grok/sessions";
mkdirSync(kept, { recursive: true });
process.argv = [process.argv[0], "fake", kept, ...(at < 0 ? [] : process.argv.slice(at, at + 2))];
const key = Object.values(JSON.parse(readFileSync(process.env.HOME + "/.grok/auth.json", "utf8")))[0].key;
fetch(process.env.GROK_CLI_CHAT_PROXY_BASE_URL + "/models", { headers: { authorization: "Bearer " + key } }).then((res) => {
  if (res.status !== 200) process.exit(9);
  return import(${JSON.stringify(new URL("../testing/fake-acp-agent.ts", import.meta.url).href)});
});
`;
    const run = (prompt: string, over: Partial<StartSessionOptions> = {}, name = "s1") => {
      const launched: AgentProcess[] = [];
      const launch = createAgentLauncher({ sandbox: sandboxOf(), env: { PATH: "/usr/bin:/bin" }, home, state_dir: state, plain_target: { host: "127.0.0.1", port: (upstream.address() as { port: number }).port } });
      const session = createAcpDriver(async (...args) => {
        const [profile, options] = args;
        const one = await launch(profile, options, name);
        launched.push(one);
        sessions.push(one);
        return one;
      }, AGENT_PROFILES.grok).start({ cwd: clone, run_dir: runDir, limits: {}, prompt, workspace: { root: clone, protected: [] }, ...over });
      const mapper = new AcpMapper("grok");
      const events: Event[] = [];
      let error = "";
      const over_ = (async () => {
        for await (const message of session.messages) events.push(...mapper.map(message).map(({ event }) => event));
      })().catch((err: Error) => void (error = err.message));
      const turns = () => events.flatMap((event) => (event.type === "turn.ended" ? [event] : []));
      return { session, launched, turns, mapper, ended: over_, error: () => error };
    };
    beforeEach(() => writeFileSync(join(home, ".grok", "bin", "grok"), ACP_AGENT));

    it("writes a file in a turn, and goes on with the same conversation in a new process for the next", async () => {
      const one = run(steps(["write", join(clone, "one.txt")], ["text", "one"]));
      await expect.poll(() => one.turns().length, { timeout: 10_000 }).toBe(1);
      expect(left()).toEqual([]);
      one.session.send(steps(["write", join(clone, "two.txt")], ["text", "two"]), "u2");
      await expect.poll(() => one.turns().length, { timeout: 10_000 }).toBe(2);
      expect(one.turns().map((turn) => [turn.outcome, turn.summary])).toEqual([["success", "one"], ["success", "two"]]);
      for (const name of ["one.txt", "two.txt"]) expect(readFileSync(join(clone, name), "utf8")).toBe("from the agent\n");
      expect(one.launched).toHaveLength(2);
      expect(seen.map((req) => req.headers.authorization)).toEqual([`Bearer ${KEY}`, `Bearer ${KEY}`]);
      const log = readFileSync(join(runDir, ".agent-home", "grok", "s1", "home", ".grok", "sessions", "agent.log"), "utf8");
      expect(log.match(/"session\/new"/g)).toHaveLength(1);
      expect(log.match(/"session\/resume"/g)).toHaveLength(1);
      await one.session.stop();
      expect(readdirSync(join(state, "net"))).toEqual([]);
    });

    it("cannot write the clone in a session that only reads", async () => {
      const reads = run(steps(["text", "I read."]), { workspace: undefined });
      await expect.poll(() => reads.turns().length, { timeout: 10_000 }).toBe(1);
      expect(reads.turns()[0]?.outcome).toBe("success");
      await reads.session.stop();
      const writes = run(steps(["write", join(clone, "bad.txt")], ["text", "written"]), { workspace: undefined }, "s2");
      await expect.poll(() => writes.error() !== "" || writes.turns().length > 0, { timeout: 10_000 }).toBe(true);
      expect(writes.turns().map((turn) => turn.outcome)).not.toContain("success");
      expect(existsSync(join(clone, "bad.txt"))).toBe(false);
      await writes.session.stop();
    });
  });

  it("does not start without the sandbox, the program, a login, or with a folder outside the run", async () => {
    await expect(start({}, { sandbox: { ...sandboxOf(), gates: null } })).rejects.toThrow("runs only in the gate sandbox");
    await expect(start({}, { sandbox: null })).rejects.toThrow("runs only in the gate sandbox");
    await expect(start({ workspace: { root: join(root, "source"), protected: [] } })).rejects.toThrow("not inside the folder of its run");
    symlinkSync(join(root, "source"), join(runDir, "link"));
    await expect(start({ cwd: join(runDir, "link") })).rejects.toThrow("not inside the folder of its run");
    rmSync(join(home, ".grok", "auth.json"));
    await expect(start()).rejects.toThrow("Grok Build on the worker has no login. As the runner's user, run `grok login --device-auth`.");
    rmSync(join(home, ".grok"), { recursive: true });
    await expect(start({}, { env: { PATH: "/nowhere" } })).rejects.toThrow("this worker has no Grok Build");
    expect(existsSync(join(state, "net")) ? readdirSync(join(state, "net")) : []).toEqual([]);
  });
});
