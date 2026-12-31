import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deniedAddress, ownAddresses, parseGateAllow, startGateProxy, type GateProxy } from "./gate-net.ts";
import { runShell } from "../gates/gates.ts";
import { sandboxMissing } from "../testing/sandbox-test-support.ts";
import { DEFAULT_HOME_RO, PRIVATE_HOME_DIR, createGateSandbox, type GateSandbox, type SandboxSettings } from "./sandbox.ts";
import { removeTree } from "../workspace/workspace.ts";

// Real bubblewrap, the real gate proxy and the bridge with the node program of the tests. Skipped when bwrap does not work.
const probeRoot = realpathSync(mkdtempSync(join(tmpdir(), "brt-net-probe-")));
mkdirSync(join(probeRoot, "home", ".cache"), { recursive: true });
const skip = await sandboxMissing(createGateSandbox({ mode: "auto", home_rw: [".cache"], home_ro: [], gate_network: true }, { home: join(probeRoot, "home"), state_dir: join(probeRoot, "state"), env_file: null }), join(probeRoot, "state"));
removeTree(probeRoot);
if (skip) console.warn(`[gate-net.exec.test] skipped: ${skip}`);

describe.skipIf(skip !== "")("gate sandbox network and caches with real bwrap", () => {
  let root: string;
  let home: string;
  let state: string;
  let proxy: GateProxy;
  let listener: Server;
  let port: number;
  let outside: Server;
  let outsidePort: number;

  beforeAll(async () => {
    listener = createServer((socket) => socket.end("SECRET-LOOPBACK\n"));
    await new Promise<void>((resolve) => listener.listen(0, "0.0.0.0", resolve));
    port = (listener.address() as { port: number }).port;
    // Stands for a host on the network: 127.0.0.2 is allowed by the proxy of the test that names it.
    outside = createServer((socket) => socket.end("from-the-network\n"));
    await new Promise<void>((resolve) => outside.listen(0, "127.0.0.2", resolve));
    outsidePort = (outside.address() as { port: number }).port;
  });
  afterAll(() => {
    listener.close();
    outside.close();
  });

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-net-exec-")));
    home = join(root, "home");
    state = join(root, "state");
    for (const dir of [join(home, ".cache"), join(home, ".npm"), join(state, "net")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(home, ".cache", "shared"), "from-the-worker\n");
    proxy = await startGateProxy(join(state, "net", "gate-net-test.sock"), {
      denied: (address) => !address.startsWith("127.0.0.2") && deniedAddress(address),
    });
    vi.stubEnv("HOME", home);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await proxy.close();
    removeTree(root);
  });

  const sandboxOf = (over: Partial<SandboxSettings> = {}, socket: string | null = proxy.socket): GateSandbox =>
    createGateSandbox({ mode: "auto", home_rw: [".npm", ".cache"], home_ro: DEFAULT_HOME_RO, gate_network: true, ...over }, { home, state_dir: state, env_file: null, ...(socket ? { net_socket: socket } : {}) });
  const run = async (sandbox: GateSandbox, runId: string, cmd: string, network = true, env: Record<string, string> = {}) => {
    const runDir = join(state, "runs", runId);
    const clone = join(runDir, "repo");
    mkdirSync(clone, { recursive: true });
    const result = await runShell({ cmd, env, cwd: clone, timeout_ms: 20_000, sandbox: { bin: sandbox.bin, args: sandbox.args({ run_dir: runDir, clone, cwd: clone, network }) } });
    return result.output_tail;
  };
  const direct = (host: string, p: number) => `{ exec 3<>/dev/tcp/${host}/${p} && head -n1 <&3; } 2>/dev/null || echo unreachable`;
  // Asks the bridge's proxy by hand, so no client program is needed.
  const viaProxy = (host: string, p: number) =>
    `exec 3<>/dev/tcp/127.0.0.1/\${HTTP_PROXY##*:} && printf 'CONNECT ${host}:${p} HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n' >&3 && timeout 5 cat <&3 | tr -d '\\r' | grep -v '^$'`;

  it("does not reach the worker's loopback, directly or through the proxy; the network outside works through the proxy", async () => {
    const sandbox = sandboxOf();
    expect(await run(sandbox, "r1", direct("127.0.0.1", port))).toBe("unreachable\n");
    const refused = await run(sandbox, "r1", viaProxy("127.0.0.1", port));
    expect(refused).toMatch(/^HTTP\/1.1 403 Forbidden by the BRT gate proxy\n/);
    expect(refused).toContain("127.0.0.1 is not a public internet address");
    expect(refused).not.toContain("SECRET");
    expect(await run(sandbox, "r1", viaProxy("localhost", port))).toMatch(/^HTTP\/1.1 403/);
    const own = ownAddresses().find((address) => !address.startsWith("127.") && address.includes("."));
    if (own) {
      expect(await run(sandbox, "r1", direct(own, port))).toBe("unreachable\n");
      expect(await run(sandbox, "r1", viaProxy(own, port))).toMatch(/^HTTP\/1.1 403[\s\S]*address of this worker/);
    }
    expect(await run(sandbox, "r1", viaProxy("127.0.0.2", outsidePort))).toBe("HTTP/1.1 200 Connection Established\nfrom-the-network\n");
  });

  it("sets the proxy variables, keeps the sandbox's own loopback for the gate's own servers, and returns the exit code", async () => {
    const sandbox = sandboxOf();
    const env = await run(sandbox, "r1", 'echo "$HTTPS_PROXY $https_proxy $NO_PROXY"');
    expect(env).toMatch(/^http:\/\/127\.0\.0\.1:\d+ http:\/\/127\.0\.0\.1:\d+ localhost,127\.0\.0\.1,::1\n$/);
    const ownServer = `node -e 'const s=require("net").createServer(c=>c.end("own-server\\n")).listen(0,"127.0.0.1",()=>{const c=require("net").connect(s.address().port,"127.0.0.1");c.pipe(process.stdout);c.on("end",()=>s.close())})'`;
    expect(await run(sandbox, "r1", ownServer)).toBe("own-server\n");
    const runDir = join(state, "runs", "r1");
    const clone = join(runDir, "repo");
    const failed = await runShell({ cmd: "echo out; exit 7", cwd: clone, timeout_ms: 20_000, sandbox: { bin: sandbox.bin, args: sandbox.args({ run_dir: runDir, clone, cwd: clone, network: true }) } });
    expect(failed).toMatchObject({ exit_code: 7, output_tail: "out\n" });
  });

  it("offers a target of BRT_SANDBOX_GATE_ALLOW on a local port, and opens nothing else with it", async () => {
    const gate_allow = parseGateAllow(`5432=127.0.0.1:${port},5433=127.0.0.3:${port}`);
    const denied = (address: string) => deniedAddress(address);
    const open = await startGateProxy(join(state, "net", "gate-net-relay.sock"), { denied, allow: parseGateAllow(`127.0.0.1:${port}`) });
    try {
      const sandbox = sandboxOf({ gate_allow }, open.socket);
      // A program that knows no proxy reaches the named target.
      expect(await run(sandbox, "r1", direct("127.0.0.1", 5432))).toBe("SECRET-LOOPBACK\n");
      // The gate proxy decides: a relay whose target it does not allow gives nothing.
      expect(await run(sandbox, "r1", `${direct("127.0.0.1", 5433)}; true`)).toContain(`no connection to 127.0.0.3:${port}: 403 Forbidden by the BRT gate proxy`);
      expect(await run(sandbox, "r1", direct("127.0.0.1", port))).toBe("unreachable\n");
      expect(await run(sandbox, "r1", viaProxy("127.0.0.1", port + 1))).toMatch(/^HTTP\/1.1 403/);
      expect(await run(sandbox, "r1", viaProxy("127.0.0.3", port))).toMatch(/^HTTP\/1.1 403/);
      // Without the network there is no relay either.
      expect(await run(sandbox, "r1", direct("127.0.0.1", 5432), false)).toBe("unreachable\n");
    } finally {
      await open.close();
    }
  });

  it("tells Gradle and Maven the proxy, and says in the output that BRT refused a connection over the limit", async () => {
    const options = await run(sandboxOf(), "r1", 'echo "$GRADLE_OPTS"; echo "$MAVEN_OPTS"; echo "${HTTP_PROXY##*:}"');
    const [gradle, maven, proxyPort] = options.trim().split("\n");
    expect(gradle).toBe(`-Dhttp.proxyHost=127.0.0.1 -Dhttp.proxyPort=${proxyPort} -Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=${proxyPort}`);
    expect(await run(sandboxOf(), "r1", 'echo "$MAVEN_OPTS"', true, { MAVEN_OPTS: "-Xmx1g" })).toMatch(/^-Xmx1g -Dhttp\.proxyHost=127\.0\.0\.1 /);
    expect(maven).toBe(`${gradle} -Daether.connector.http.useSystemProperties=true`);
    const small = await startGateProxy(join(state, "net", "gate-net-small.sock"), { max_per_run: 1 });
    try {
      const hold = "exec 4<>/dev/tcp/127.0.0.1/${HTTP_PROXY##*:}; sleep 0.3; ";
      const output = await run(sandboxOf({}, small.socket), "r2", hold + viaProxy("example.com", 443));
      expect(output).toContain("503 Too many open connections in the BRT gate proxy");
      expect(output).toMatch(/brt gate sandbox: the gate proxy of BRT refused 1 connection of this command/);
    } finally {
      await small.close();
    }
  });

  it("with BRT_SANDBOX_NET=host, or without the proxy, a gate with the network still reaches the loopback (the earlier behaviour)", async () => {
    expect(await run(sandboxOf({ net: "host" }), "r1", direct("127.0.0.1", port))).toBe("SECRET-LOOPBACK\n");
    expect(await run(sandboxOf({}, null), "r1", direct("127.0.0.1", port))).toBe("SECRET-LOOPBACK\n");
  });

  it("gives each run its own copy of the tool caches: a file one run leaves is not seen by the next, and the worker's folder does not change", async () => {
    const sandbox = sandboxOf();
    expect(await run(sandbox, "a", "cat ~/.cache/shared; echo planted > ~/.cache/left && echo written; echo x > ~/.npm/_logs-entry && echo npm-written")).toBe("from-the-worker\nwritten\nnpm-written\n");
    // Setup and gates of the same run share the copy, one command after the other.
    for (let i = 0; i < 5; i += 1) expect(await run(sandbox, "a", "cat ~/.cache/left")).toBe("planted\n");
    expect(await run(sandbox, "b", "cat ~/.cache/left 2>/dev/null || echo not-there; cat ~/.cache/shared")).toBe("not-there\nfrom-the-worker\n");
    expect(existsSync(join(home, ".cache", "left"))).toBe(false);
    expect(existsSync(join(home, ".npm", "_logs-entry"))).toBe(false);
    expect(readFileSync(join(state, "runs", "a", PRIVATE_HOME_DIR, ".cache", "upper", "left"), "utf8")).toBe("planted\n");
    // A removed run takes its copies with it.
    removeTree(join(state, "runs", "a"));
    expect(existsSync(join(state, "runs", "a"))).toBe(false);
  });

  it("starts a run with an empty copy of a cache the worker does not have, and with empty copies when there is no overlay", async () => {
    removeTree(join(home, ".npm"));
    expect(await run(sandboxOf(), "a", "ls -A ~/.npm | wc -l; touch ~/.npm/x && echo ok")).toBe("0\nok\n");
    expect(existsSync(join(home, ".npm"))).toBe(false);
    const plain = createGateSandbox({ mode: "auto", home_rw: [".cache"], home_ro: [], gate_network: true }, { home, state_dir: state, env_file: null, overlay: false });
    expect(await run(plain, "c", "cat ~/.cache/shared 2>/dev/null || echo empty; touch ~/.cache/y && echo ok", false)).toBe("empty\nok\n");
    expect(existsSync(join(home, ".cache", "y"))).toBe(false);
  });

  it("hides the Unix sockets under /run and keeps only the listed folders and, with the worker's network, the resolver files", async () => {
    const sockets = ["/run/dbus/system_bus_socket", "/run/systemd/journal/socket", "/run/systemd/private", "/run/docker.sock"];
    const look = `for path in ${sockets.join(" ")}; do test -S "$path" && echo "socket $path"; done; ls -A /run | tr '\\n' ' '`;
    const proxied = await run(sandboxOf(), "r1", look);
    expect(proxied).not.toContain("socket ");
    for (const name of proxied.trim().split(" ").filter((word) => word !== "")) expect(["current-system", "booted-system", "opengl-driver", "opengl-driver-32", "wrappers", "docker.sock", "user"]).toContain(name);
    const host = await run(sandboxOf({ net: "host" }), "r1", look);
    expect(host).not.toContain("socket ");
    // The gate's own Unix sockets still work: /tmp is its own.
    const own = `node -e 'const n=require("net");const s=n.createServer(c=>c.end("own-socket\\n")).listen("/tmp/own.sock",()=>{n.connect("/tmp/own.sock").on("data",d=>{process.stdout.write(d);s.close()})})'`;
    expect(await run(sandboxOf(), "r1", own)).toBe("own-socket\n");
  });

  it("runs the command under an init that passes signals on and reaps orphans, so the command behaves as without the overlay", async () => {
    const sandbox = sandboxOf();
    for (const network of [false, true]) {
      expect(await run(sandbox, "r1", "kill -TERM $$; echo survived-term", network)).toBe("");
      expect(await run(sandbox, "r1", "trap 'echo got-int; exit 3' INT; kill -INT $$; sleep 5; echo no-int", network)).toBe("got-int\n");
      const zombies = "for i in 1 2 3 4 5; do (sleep 0.1 &); done; sleep 0.6; grep -l '^[0-9]* ([^)]*) Z' /proc/[0-9]*/stat 2>/dev/null | wc -l";
      expect(await run(sandbox, "r1", zombies, network)).toBe("0\n");
      // The init prints no job line of its own when the command dies of a signal.
      expect(await run(sandbox, "r1", "echo before; kill -KILL $$", network)).toBe("before\n");
    }
  });

  it("can run the next command of a run right after one was killed on timeout", async () => {
    const sandbox = sandboxOf();
    const runDir = join(state, "runs", "r1");
    const clone = join(runDir, "repo");
    mkdirSync(clone, { recursive: true });
    // Written before: on a slow machine the time can be up before the killed command writes.
    expect(await run(sandbox, "r1", "echo x > ~/.cache/t")).toBe("");
    for (let i = 0; i < 5; i += 1) {
      const killed = await runShell({ cmd: "exec 3>> ~/.cache/t; sleep 30", cwd: clone, timeout_ms: 300, sandbox: { bin: sandbox.bin, args: sandbox.args({ run_dir: runDir, clone, cwd: clone, network: true }) } });
      expect(killed.error).toMatch(/timed out/);
      expect(await run(sandbox, "r1", "cat ~/.cache/t")).toBe("x\n");
    }
  });

  it("does not mount a private cache whose folder in the run is a link, and makes nothing where the link points", async () => {
    const runDir = join(state, "runs", "r1");
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(runDir, { recursive: true });
    symlinkSync(elsewhere, join(runDir, PRIVATE_HOME_DIR));
    const sandbox = sandboxOf();
    const args = sandbox.args({ run_dir: runDir, cwd: runDir, network: false });
    expect(args).not.toContain("--overlay-src");
    expect(args.some((arg) => arg.startsWith(elsewhere))).toBe(false);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(await run(sandbox, "r1", "test -e ~/.cache/shared || echo hidden; test -e ~/.npm || echo npm-hidden", false)).toMatch(/^brt gate sandbox: .*\nhidden\nnpm-hidden\n$/);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(existsSync(join(home, ".cache", "x"))).toBe(false);
    // The gate's output says why the cache is missing.
    expect(await run(sandbox, "r1", "true", false)).toMatch(/^brt gate sandbox: ~\/\.npm is hidden: a folder of its private copy in .* is a link; ~\/\.cache is hidden: .* is a link\n$/);
  });

  it("with BRT_SANDBOX_CACHE=shared, a run writes to the worker's folder as before", async () => {
    const sandbox = sandboxOf({ cache: "shared" });
    expect(await run(sandbox, "a", "echo planted > ~/.cache/left && echo written")).toBe("written\n");
    expect(await run(sandbox, "b", "cat ~/.cache/left")).toBe("planted\n");
    expect(readFileSync(join(home, ".cache", "left"), "utf8")).toBe("planted\n");
  });
});
