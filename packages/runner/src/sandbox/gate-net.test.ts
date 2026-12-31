import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { childrenOf } from "./command-limit.ts";
import { waitGone } from "../gates/gates.ts";
import { must } from "../testing/test-support.ts";
import {
  allowedAddress,
  canonicalAddress,
  connectTarget,
  deniedAddress,
  forwardStatus,
  SocketPathTooLong,
  describeGateAllow,
  gateProxyLimit,
  ownAddresses,
  gateProxySocketPath,
  localAddressError,
  localRanges,
  parseGateAllow,
  parseFibTrie,
  parseIfInet6,
  parseIpv6Route,
  startGateProxy,
  upstreamProxyNote,
  type GateProxy,
} from "./gate-net.ts";

// /proc/net/fib_trie of a worker whose docker0 (172.17.0.1) is down: Node does not list it, the kernel answers on it.
const FIB_TRIE = `Main:
  +-- 0.0.0.0/0 3 0 5
     |-- 0.0.0.0
        /0 universe UNICAST
     |-- 192.168.1.0
        /24 link UNICAST
Local:
  +-- 0.0.0.0/0 3 1 5
     +-- 127.0.0.0/8 2 0 2
        |-- 127.0.0.0
           /8 host LOCAL
        |-- 127.255.255.255
           /32 link BROADCAST
     |-- 172.17.0.1
        /32 host LOCAL
     |-- 172.17.255.255
        /32 link BROADCAST
     |-- 192.168.1.50
        /32 host LOCAL
`;
const IF_INET6 = `fe80000000000000a0d360c97e090100 03 40 20 80     wlo1
20010db8000000000000000000000018 05 40 00 80  docker0
`;
const IPV6_ROUTE = `20010db8000000000000000000000019 80 00000000000000000000000000000000 00 00000000000000000000000000000000 00000000 00000002 00000000 80200001       lo
20010db8000000000000000000000000 40 00000000000000000000000000000000 00 00000000000000000000000000000000 00000100 00000001 00000000 00000001     wlo1
`;

describe("addresses the gate proxy refuses", () => {
  it("reads IPv4 in IPv6 as IPv4 and drops the zone", () => {
    expect(canonicalAddress("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(canonicalAddress("::FFFF:7f00:1")).toBe("127.0.0.1");
    expect(canonicalAddress("fe80::1%eth0")).toBe("fe80::1");
    expect(canonicalAddress("0:0:0:0:0:0:0:1")).toBe("::1");
    expect(canonicalAddress("93.184.215.14")).toBe("93.184.215.14");
  });

  it("refuses addresses that are not public, and the worker's own addresses, and allows the public internet", () => {
    const own = ["192.168.1.50", "2001:4860:4860::8888"];
    const denied = [
      "127.0.0.1",
      "127.1.2.3",
      "0.0.0.0",
      "0.255.255.255",
      "10.0.0.1",
      "10.255.255.255",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.0.1",
      "192.168.255.255",
      "100.64.0.1",
      "100.127.255.255",
      "169.254.169.254",
      "192.0.0.8",
      "192.0.2.1",
      "198.51.100.1",
      "203.0.113.1",
      "198.18.0.1",
      "198.19.255.255",
      "224.0.0.1",
      "239.255.255.255",
      "240.0.0.1",
      "255.255.255.255",
      "::1",
      "::",
      "fe80::1%eth0",
      "fec0::1",
      "fc00::1",
      "fd00::1",
      "fd7a:115c:a1e0::1",
      "ff02::1",
      "100::1",
      "2001:db8::1",
      "2001:2::1",
      "2001:10::1",
      "2001:20::1",
      "::ffff:10.0.0.1",
      "::ffff:a00:1",
      "::ffff:192.168.1.1",
      "::ffff:100.64.0.1",
      "::ffff:169.254.169.254",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "0:0:0:0:0:ffff:a00:1",
      "::ffff:0:10.0.0.1",
      "::ffff:0:8.8.8.8",
      "::10.0.0.1",
      "::8.8.8.8",
      "64:ff9b::10.0.0.1",
      "64:ff9b::a00:1",
      "64:ff9b::192.0.2.1",
      "64:ff9b:1::8.8.8.8",
      "2002:a00:1::",
      "2002:c0a8:1::",
      "2002:c000:201::",
      "2001:0:101:101::f5ff:fffe",
      "2001:0:a00:1::f7f7:f7f7",
      "2606:4700:0:1:0:5efe:a00:1",
      "2606:4700:0:1:200:5efe:c0a8:1",
      "fe80::5efe:808:808",
      "192.168.1.50",
      "2001:4860:4860::8888",
      "not-an-ip",
    ];
    for (const address of denied) expect(deniedAddress(address, own), address).toBe(true);
    const allowed = [
      "8.8.8.8",
      "1.1.1.1",
      "9.9.9.9",
      "93.184.215.14",
      "1.0.0.1",
      "9.255.255.255",
      "11.0.0.1",
      "100.63.255.255",
      "100.128.0.1",
      "172.15.255.255",
      "172.32.0.1",
      "192.167.255.255",
      "192.169.0.1",
      "192.0.1.1",
      "192.0.3.1",
      "198.17.255.255",
      "198.20.0.1",
      "223.255.255.255",
      "2606:4700::1111",
      "2001:4860:4860::8844",
      "2000::1",
      "2001:db9::1",
      "2001:30::1",
      "::ffff:8.8.8.8",
      "::ffff:93.184.215.14",
      "::FFFF:808:808",
      "64:ff9b::8.8.8.8",
      "64:ff9b::808:808",
      "2002:808:808::",
      "2001:0:101:101::f7f7:f7f7",
      "2606:4700:0:1:0:5efe:808:808",
    ];
    for (const address of allowed) expect(deniedAddress(address, own), address).toBe(false);
  });

  it("resolves the name itself and picks an allowed address, or says why there is none", async () => {
    const resolve = async (host: string) =>
      ({ localhost: [{ address: "127.0.0.1", family: 4 }], mixed: [{ address: "::1", family: 6 }, { address: "93.184.215.14", family: 4 }] })[host] ?? Promise.reject(new Error("ENOTFOUND"));
    const denied = (address: string) => deniedAddress(address, []);
    expect(await allowedAddress("localhost", resolve, denied)).toEqual({ error: expect.stringContaining("localhost is not a public internet address") });
    expect(await allowedAddress("mixed", resolve, denied)).toEqual({ address: "93.184.215.14" });
    expect(await allowedAddress("[::ffff:127.0.0.1]", resolve, denied)).toEqual({ error: expect.stringContaining("not a public internet address") });
    expect(await allowedAddress("10.1.2.3", resolve, denied)).toEqual({ error: expect.stringContaining("10.1.2.3 is not a public internet address") });
    expect(await allowedAddress("::ffff:10.0.0.1", resolve, denied)).toEqual({ error: expect.stringContaining("not a public internet address") });
    expect(await allowedAddress("nowhere", resolve, denied)).toEqual({ error: expect.stringContaining("could not be resolved: ENOTFOUND") });
  });

  it("reads a local port for a host:port, and refuses one that the sandbox could not offer", () => {
    const allow = parseGateAllow("5432=10.1.2.3:5432, 5433=[fd00::1]:5432,10.0.0.0/24");
    expect(allow.relays).toEqual([
      { local: 5432, target: "10.1.2.3:5432", host: "10.1.2.3", port: 5432 },
      { local: 5433, target: "[fd00::1]:5432", host: "fd00::1", port: 5432 },
    ]);
    expect(allow.endpoints).toEqual([{ host: "10.1.2.3", port: 5432 }, { host: "fd00::1", port: 5432 }]);
    expect(describeGateAllow(allow)).toBe("10.0.0.0/24, 10.1.2.3:5432 (as 127.0.0.1:5432), [fd00::1]:5432 (as 127.0.0.1:5433)");
    expect(parseGateAllow("10.1.2.3:5432")).not.toHaveProperty("relays");
    for (const bad of ["80=10.1.2.3:80", "70000=10.1.2.3:80", "5432=10.1.2.3", "5432=", "5432=a b:1", "5432=a\r\nX: y:1", "5432=10.1.2.3:1,5432=10.1.2.4:1"]) expect(() => parseGateAllow(bad), bad).toThrow(/BRT_SANDBOX_GATE_ALLOW/);
  });

  it("allows a private target only when BRT_SANDBOX_GATE_ALLOW names its CIDR or its host and port", async () => {
    const allow = parseGateAllow("10.1.2.0/24,10.9.9.9,db.internal:5432,[fd7a::5]:443,::ffff:192.168.5.0/120");
    const denied = (address: string) => deniedAddress(address, ["8.8.8.8"]);
    expect(await allowedAddress("10.1.2.9", async () => [{ address: "10.1.2.9", family: 4 }], denied, { port: 80, allow })).toEqual({ address: "10.1.2.9" });
    expect(await allowedAddress("::ffff:10.1.2.9", async () => [{ address: "::ffff:10.1.2.9", family: 6 }], denied, { port: 1, allow })).toEqual({ address: "10.1.2.9" });
    expect(await allowedAddress("10.2.0.1", async () => [{ address: "10.2.0.1", family: 4 }], denied, { port: 80, allow })).toEqual({ error: expect.stringContaining("BRT_SANDBOX_GATE_ALLOW") });
    expect(await allowedAddress("10.9.9.9", async () => [{ address: "10.9.9.9", family: 4 }], denied, { port: 9, allow })).toEqual({ address: "10.9.9.9" });
    expect(await allowedAddress("db.internal", async () => [{ address: "10.9.8.7", family: 4 }], denied, { port: 5432, allow })).toEqual({ address: "10.9.8.7" });
    expect(await allowedAddress("db.internal", async () => [{ address: "10.9.8.7", family: 4 }], denied, { port: 5433, allow })).toEqual({ error: expect.stringContaining("not a public internet address") });
    expect(await allowedAddress("10.9.8.7", async () => [{ address: "10.9.8.7", family: 4 }], denied, { port: 5432, allow })).toEqual({ error: expect.stringContaining("not a public internet address") });
    // Whoever answers for a name must not open the worker, or the service that gives a cloud machine its credentials.
    for (const address of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "169.254.169.254", "fe80::1", "fd00:ec2::254", "100.100.100.200", "0.0.0.0", ownAddresses().find((own) => own !== "127.0.0.1" && !own.includes(":")) ?? "127.0.0.2"]) {
      expect(await allowedAddress("db.internal", async () => [{ address, family: 4 }], denied, { port: 5432, allow })).toEqual({ error: expect.stringContaining(`db.internal leads to ${address}`) });
    }
    const wrote = parseGateAllow("db.internal:5432,127.0.0.1:5432");
    expect(await allowedAddress("db.internal", async () => [{ address: "127.0.0.1", family: 4 }], denied, { port: 5432, allow: wrote })).toEqual({ address: "127.0.0.1" });
    expect(await allowedAddress("fd7a::5", async () => [{ address: "fd7a::5", family: 6 }], denied, { port: 443, allow })).toEqual({ address: "fd7a::5" });
    expect(await allowedAddress("fd7a::5", async () => [{ address: "fd7a::5", family: 6 }], denied, { port: 80, allow })).toEqual({ error: expect.stringContaining("not a public internet address") });
    expect(await allowedAddress("192.168.5.9", async () => [{ address: "192.168.5.9", family: 4 }], denied, { port: 1, allow })).toEqual({ address: "192.168.5.9" });
    expect(await allowedAddress("8.8.8.8", async () => [{ address: "8.8.8.8", family: 4 }], denied, { port: 443, allow: parseGateAllow("8.8.8.8:443") })).toEqual({ address: "8.8.8.8" });
    expect(await allowedAddress("8.8.8.8", async () => [{ address: "8.8.8.8", family: 4 }], denied, { port: 80, allow: parseGateAllow("8.8.8.8:443") })).toEqual({
      error: expect.stringContaining("address of this worker"),
    });
    expect(parseGateAllow(undefined)).toEqual({ cidrs: [], endpoints: [] });
    expect(parseGateAllow("")).toEqual({ cidrs: [], endpoints: [] });
    expect(() => parseGateAllow("10.0.0.0/99")).toThrow(/prefix/);
    expect(() => parseGateAllow("db.internal")).toThrow(/host:port/);
    expect(() => parseGateAllow("[fd7a::1]")).toThrow(/host:port/);
  });

  it("reads the target of a CONNECT request", () => {
    expect(connectTarget("example.com:443")).toEqual({ host: "example.com", port: 443 });
    expect(connectTarget("[::1]:22")).toEqual({ host: "::1", port: 22 });
    for (const bad of ["example.com", "example.com:0", "example.com:70000", "::1:22", "a:b:1"]) expect(connectTarget(bad), bad).toBeNull();
  });
});

describe("addresses the kernel delivers to the worker", () => {
  it("reads the local routes and IPv6 addresses, also of an interface that is down", () => {
    expect(parseFibTrie(FIB_TRIE)).toEqual([
      { address: "127.0.0.0", prefix: 8 },
      { address: "172.17.0.1", prefix: 32 },
      { address: "192.168.1.50", prefix: 32 },
    ]);
    expect(parseIfInet6(IF_INET6)).toEqual([
      { address: "fe80::a0d3:60c9:7e09:100", prefix: 128 },
      { address: "2001:db8::18", prefix: 128 },
    ]);
    expect(parseIpv6Route(IPV6_ROUTE)).toEqual([{ address: "2001:db8::19", prefix: 128 }]);
  });

  it("refuses an address that only the kernel knows as local, not Node's list of interfaces", () => {
    expect(deniedAddress("172.17.0.1", parseFibTrie(FIB_TRIE))).toBe(true);
    // 172.17.0.2 is not a local route of this fixture, and it is still refused: it is private.
    expect(deniedAddress("172.17.0.2", parseFibTrie(FIB_TRIE))).toBe(true);
    expect(deniedAddress("93.184.215.14", [{ address: "93.184.215.14", prefix: 32 }])).toBe(true);
    expect(deniedAddress("93.184.216.14", [{ address: "93.184.215.14", prefix: 32 }])).toBe(false);
    expect(deniedAddress("2001:db8::18", parseIfInet6(IF_INET6))).toBe(true);
    expect(deniedAddress("2001:db8::19", parseIpv6Route(IPV6_ROUTE))).toBe(true);
    expect(deniedAddress("2001:4860:4860::8888", parseIpv6Route(IPV6_ROUTE))).toBe(false);
  });

  it("on this machine, holds every address that Node lists and every local route of the kernel", () => {
    const ranges = localRanges();
    for (const item of Object.values(networkInterfaces()).flat()) if (item) expect(deniedAddress(item.address, ranges), item.address).toBe(true);
    if (!existsSync("/proc/net/fib_trie")) return;
    for (const local of parseFibTrie(readFileSync("/proc/net/fib_trie", "utf8"))) expect(deniedAddress(local.address, ranges), local.address).toBe(true);
  });
});

describe("gate proxy socket and notes", () => {
  it("puts the socket in the state folder, removes those of gone processes and keeps those of live ones", () => {
    const state = realpathSync(mkdtempSync(join(tmpdir(), "brt-net-state-")));
    try {
      mkdirSync(join(state, "net"));
      const gone = join(state, "net", "gate-net-999999999.sock");
      const live = join(state, "net", `gate-net-${process.ppid}.sock`);
      for (const file of [gone, live]) writeFileSync(file, "");
      expect(gateProxySocketPath(state, 4242)).toBe(join(state, "net", "gate-net-4242.sock"));
      expect(existsSync(gone)).toBe(false);
      expect(existsSync(live)).toBe(true);
      // No fallback to a temporary folder, which the sandbox could see: a too long path stops the start.
      const long = join(state, "x".repeat(120));
      expect(() => gateProxySocketPath(long, 4242)).toThrow(SocketPathTooLong);
      expect(() => gateProxySocketPath(long, 4242)).toThrow(/characters long.*shorter BRT_STATE_DIR/);
      expect(existsSync(long)).toBe(false);
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });

  it("allows 64 connections for each run slot of the worker, at least 512", () => {
    expect([gateProxyLimit(1), gateProxyLimit(8), gateProxyLimit(16)]).toEqual([512, 2048, 4096]);
  });

  it("warns when the runner has a proxy of its own that the gate proxy does not use", () => {
    expect(upstreamProxyNote({})).toBeNull();
    expect(upstreamProxyNote({ HTTPS_PROXY: "http://proxy:3128", no_proxy: "x" })).toMatch(/HTTPS_PROXY set.*BRT_SANDBOX_NET=host/);
  });
});

describe("gate proxy denies non-public addresses", () => {
  it("answers 403 for a private or mapped address, and opens a tunnel the allowlist names", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "brt-net-deny-")));
    const echo = createServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const port = (echo.address() as { port: number }).port;
    const closed = await startGateProxy(join(dir, "closed.sock"));
    const open = await startGateProxy(join(dir, "open.sock"), { allow: parseGateAllow(`127.0.0.1:${port}`) });
    const talk = (socketPath: string, request: string, then?: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = connect(socketPath);
        let out = "";
        socket.on("data", (chunk) => {
          out += chunk.toString();
          if (then !== undefined && out.includes("\r\n\r\n") && out.startsWith("HTTP/1.1 200")) {
            socket.write(then);
            then = undefined;
          }
          if (out.endsWith("ping\n")) socket.end();
        });
        socket.on("error", reject);
        socket.on("close", () => resolve(out));
        socket.write(request);
      });
    try {
      expect(await talk(closed.socket, "CONNECT 10.0.0.1:1 HTTP/1.1\r\nHost: x\r\n\r\n")).toMatch(/403 Forbidden[\s\S]*10\.0\.0\.1 is not a public internet address/);
      expect(await talk(closed.socket, "CONNECT [::ffff:192.168.0.1]:1 HTTP/1.1\r\nHost: x\r\n\r\n")).toMatch(/403[\s\S]*not a public internet address/);
      expect(await talk(closed.socket, "CONNECT [::ffff:10.0.0.1]:9 HTTP/1.1\r\nHost: x\r\n\r\n")).toMatch(/403/);
      expect(await talk(closed.socket, "GET http://10.1.2.3/x HTTP/1.1\r\nHost: 10.1.2.3\r\nConnection: close\r\n\r\n")).toMatch(/403[\s\S]*10\.1\.2\.3 is not a public internet address/);
      expect(await talk(closed.socket, `CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: x\r\n\r\n`)).toMatch(/403/);
      expect(await talk(open.socket, `CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: x\r\n\r\n`, "ping\n")).toBe("HTTP/1.1 200 Connection Established\r\n\r\nping\n");
      expect(await talk(open.socket, "CONNECT 127.0.0.1:1 HTTP/1.1\r\nHost: x\r\n\r\n")).toMatch(/403/);
    } finally {
      await closed.close();
      await open.close();
      echo.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("gate proxy", () => {
  let dir: string;
  let proxy: GateProxy;
  let echo: Server;
  let web: HttpServer;
  let echoPort: number;
  let webPort: number;
  // 127.0.0.1 stands for the worker's loopback; 127.0.0.2 for a host on the network.
  const denied = (address: string) => address === "127.0.0.1" || (deniedAddress(address, []) && !address.startsWith("127.0.0.2"));

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "brt-net-")));
    echo = createServer((socket) => socket.pipe(socket));
    web = createHttpServer((req, res) => res.end(`${req.method} ${req.url} host=${req.headers.host} proxy-auth=${req.headers["proxy-authorization"] ?? "none"}`));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.2", resolve));
    await new Promise<void>((resolve) => web.listen(0, "0.0.0.0", resolve));
    echoPort = (echo.address() as { port: number }).port;
    webPort = (web.address() as { port: number }).port;
    proxy = await startGateProxy(join(dir, "p.sock"), { denied, resolve: async () => [{ address: "127.0.0.2", family: 4 }] });
  });
  afterAll(async () => {
    await proxy.close();
    echo.close();
    web.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const talk = (request: string, then?: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect(proxy.socket);
      let out = "";
      socket.on("data", (chunk) => {
        out += chunk.toString();
        if (then !== undefined && out.includes("\r\n\r\n") && out.startsWith("HTTP/1.1 200")) {
          socket.write(then);
          then = undefined;
        }
        if (out.endsWith("ping\n")) socket.end();
      });
      socket.on("error", reject);
      socket.on("close", () => resolve(out));
      socket.write(request);
    });

  it("opens a tunnel to an allowed address, also for a name it resolves itself", async () => {
    expect(await talk(`CONNECT 127.0.0.2:${echoPort} HTTP/1.1\r\nHost: x\r\n\r\n`, "ping\n")).toBe("HTTP/1.1 200 Connection Established\r\n\r\nping\n");
    expect(await talk(`CONNECT registry.example:${echoPort} HTTP/1.1\r\nHost: x\r\n\r\n`, "ping\n")).toBe("HTTP/1.1 200 Connection Established\r\n\r\nping\n");
  });

  it("refuses a tunnel or a request to a refused address, and a bad target", async () => {
    expect(await talk(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: x\r\n\r\n`)).toMatch(/^HTTP\/1.1 403 Forbidden by the BRT gate proxy\r\n[\s\S]*brt gate sandbox: 127.0.0.1 is not a public internet address/);
    expect(await talk(`CONNECT [::ffff:127.0.0.1]:${echoPort} HTTP/1.1\r\nHost: x\r\n\r\n`)).toMatch(/^HTTP\/1.1 403/);
    expect(await talk(`GET http://127.0.0.1:${webPort}/x HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)).toMatch(/^HTTP\/1.1 403[\s\S]*not a public internet address/);
    expect(await talk("CONNECT nonsense HTTP/1.1\r\nHost: x\r\n\r\n")).toMatch(/^HTTP\/1.1 400/);
    expect(await talk("GET /relative HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")).toMatch(/^HTTP\/1.1 400/);
  });

  it("answers 502 for an upstream status that Node cannot send, and keeps working", async () => {
    expect([forwardStatus(0), forwardStatus(99), forwardStatus(1000), forwardStatus(undefined), forwardStatus(204), forwardStatus(599)]).toEqual([502, 502, 502, 502, 204, 599]);
    for (const status of ["000", "099", "999"]) {
      const odd = createServer((socket) => {
        socket.on("data", () => socket.end(`HTTP/1.1 ${status} Odd\r\ncontent-length: 0\r\n\r\n`));
      });
      await new Promise<void>((resolve) => odd.listen(0, "127.0.0.2", resolve));
      const oddPort = (odd.address() as { port: number }).port;
      const answer = await talk(`GET http://127.0.0.2:${oddPort}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
      odd.close();
      expect(answer, status).toMatch(/^HTTP\/1.1 502/);
    }
    expect(await talk(`CONNECT 127.0.0.2:${echoPort} HTTP/1.1\r\nHost: x\r\n\r\n`, "ping\n")).toBe("HTTP/1.1 200 Connection Established\r\n\r\nping\n");
  });

  it("survives a client that sends garbage or goes away in the middle", async () => {
    expect(await talk("\x00\x01 not http\r\n\r\n")).toBe("");
    await new Promise<void>((resolve) => {
      const socket = connect(proxy.socket, () => {
        socket.write(`CONNECT 127.0.0.2:${echoPort} HTTP/1.1\r\nHost: x\r\n\r\n`);
        socket.destroy();
        resolve();
      });
    });
    expect(await talk(`CONNECT 127.0.0.2:${echoPort} HTTP/1.1\r\nHost: x\r\n\r\n`, "ping\n")).toBe("HTTP/1.1 200 Connection Established\r\n\r\nping\n");
  });

  it("forwards a plain http request to an allowed address, without the proxy headers", async () => {
    const answer = await talk(`GET http://127.0.0.2:${webPort}/a?b=1 HTTP/1.1\r\nHost: 127.0.0.2:${webPort}\r\nProxy-Authorization: Basic eA==\r\nConnection: close\r\n\r\n`);
    expect(answer).toMatch(/^HTTP\/1.1 200/);
    expect(answer).toContain(`GET /a?b=1 host=127.0.0.2:${webPort} proxy-auth=none`);
  });

  // Node reads the proxy of the environment when it starts, so the gate proxy runs in a child process. That other
  // proxy would be asked for the address the Host header names, which nobody has checked. Some Node versions refuse
  // to send it a Host that differs from the address of the request, so only the second case reaches it there.
  it.each(["a refused address", "the checked address"])("sends a plain http request to the checked address when the environment names a proxy and Host names %s", async (named) => {
    const host = named === "a refused address" ? "127.0.0.1" : `127.0.0.2:${webPort}`;
    const asked: string[] = [];
    const other = createHttpServer((req, res) => {
      asked.push(req.url ?? "");
      res.end("the proxy of the environment answered");
    });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const env = `http://127.0.0.1:${(other.address() as { port: number }).port}`;
    const script = `
      import { connect } from "node:net";
      import { startGateProxy } from ${JSON.stringify(new URL("./gate-net.ts", import.meta.url).href)};
      const proxy = await startGateProxy(${JSON.stringify(join(dir, "env.sock"))}, { denied: (address) => address === "127.0.0.1" });
      const socket = connect(proxy.socket, () => socket.write("GET http://127.0.0.2:${webPort}/a HTTP/1.1\\r\\nHost: ${host}\\r\\nConnection: close\\r\\n\\r\\n"));
      socket.pipe(process.stdout);
      socket.on("close", () => proxy.close());
    `;
    try {
      const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
        env: { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: env, http_proxy: env, NO_PROXY: "", no_proxy: "" },
        timeout: 15_000,
      });
      expect(stdout).toContain(`GET /a host=${host} proxy-auth=none`);
      expect(asked).toEqual([]);
    } finally {
      other.close();
    }
  });
});

describe("gate proxy limits", { timeout: 20_000 }, () => {
  let dir: string;
  let silent: Server;
  let silentPort: number;
  let echo: Server;
  let echoPort: number;
  const silentSockets = new Set<Socket>();

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "brt-net-limit-")));
    // It reads (and drops) what it gets, so it sees the other side close.
    silent = createServer((socket) => {
      socket.resume();
      silentSockets.add(socket);
      socket.on("close", () => silentSockets.delete(socket));
      socket.on("error", () => undefined);
    });
    echo = createServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.2", resolve));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.2", resolve));
    silentPort = (silent.address() as { port: number }).port;
    echoPort = (echo.address() as { port: number }).port;
  });
  afterAll(() => {
    silent.close();
    echo.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const until = async (check: () => boolean, ms = 5_000) => {
    const end = Date.now() + ms;
    while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
    return check();
  };
  const open = (socket: string, request?: string) =>
    new Promise<{ client: Socket; out: () => string; closed: Promise<void> }>((resolve) => {
      const client = connect(socket);
      let out = "";
      client.on("data", (chunk) => (out += chunk.toString()));
      client.on("error", () => undefined);
      const closed = new Promise<void>((done) => client.on("close", () => done()));
      client.on("connect", () => {
        if (request !== undefined) client.write(request);
        resolve({ client, out: () => out, closed });
      });
    });

  it("closes the upstream of a plain request whose client went away, long before any idle time", async () => {
    const proxy = await startGateProxy(join(dir, "a0.sock"), { denied: () => false, idle_ms: 60_000 });
    try {
      const clients = await Promise.all(Array.from({ length: 40 }, () => open(proxy.socket, `GET http://127.0.0.2:${silentPort}/ HTTP/1.1\r\nHost: x\r\n\r\n`)));
      expect(await until(() => silentSockets.size === 40)).toBe(true);
      for (const { client } of clients) client.destroy();
      expect(await until(() => silentSockets.size === 0, 2_000)).toBe(true);
      expect(await until(() => proxy.open() === 0)).toBe(true);
    } finally {
      await proxy.close();
    }
  });

  it("closes a connection whose request waits longer than the idle time, also before any upstream exists", async () => {
    const proxy = await startGateProxy(join(dir, "a1.sock"), { denied: () => false, idle_ms: 300, resolve: () => new Promise(() => undefined) });
    try {
      const waiting = await open(proxy.socket, "GET http://never.example/ HTTP/1.1\r\nHost: never.example\r\n\r\n");
      const started = Date.now();
      await waiting.closed;
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(await until(() => proxy.open() === 0)).toBe(true);
    } finally {
      await proxy.close();
    }
  });

  it("closes a silent upstream after the idle time", async () => {
    const proxy = await startGateProxy(join(dir, "a.sock"), { denied: () => false, idle_ms: 1_000 });
    try {
      // A client that stays: after the idle time the connection and the silent upstream are closed.
      const waiting = await open(proxy.socket, `GET http://127.0.0.2:${silentPort}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
      expect(await until(() => silentSockets.size === 1)).toBe(true);
      const started = Date.now();
      await waiting.closed;
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(await until(() => silentSockets.size === 0)).toBe(true);
    } finally {
      await proxy.close();
    }
  });

  it("counts a connection from the moment it is accepted, per run and for all runs", async () => {
    const proxy = await startGateProxy(join(dir, "b.sock"), { denied: () => false, max_per_run: 3, max_open: 5 });
    try {
      for (const name of ["run-a", "run-b"]) mkdirSync(join(dir, name), { recursive: true });
      const runA = proxy.socketFor(join(dir, "run-a"));
      const runB = proxy.socketFor(join(dir, "run-b"));
      expect(proxy.socketFor(join(dir, "run-a"))).toBe(runA);
      expect(runA).not.toBe(runB);
      // Silent connections that never send a request take the places of run A.
      const held = await Promise.all([open(runA), open(runA), open(runA)]);
      expect(await until(() => proxy.open(join(dir, "run-a")) === 3)).toBe(true);
      const refused = await open(runA, `CONNECT 127.0.0.2:${echoPort} HTTP/1.1\r\nHost: x\r\n\r\n`);
      await refused.closed;
      expect(refused.out()).toMatch(/^HTTP\/1.1 503[\s\S]*too many open connections/);
      // Run B still has the network.
      const tunnel = await open(runB, `CONNECT 127.0.0.2:${echoPort} HTTP/1.1\r\nHost: x\r\n\r\n`);
      expect(await until(() => tunnel.out().includes("200 Connection Established"))).toBe(true);
      // The limit of all runs: 3 of run A and 2 of run B are open.
      const second = await open(runB);
      expect(await until(() => proxy.open() === 5)).toBe(true);
      const over = await open(runB, `CONNECT 127.0.0.2:${echoPort} HTTP/1.1\r\nHost: x\r\n\r\n`);
      await over.closed;
      expect(over.out()).toMatch(/^HTTP\/1.1 503/);
      for (const item of [...held, tunnel, second]) item.client.destroy();
      expect(await until(() => proxy.open() === 0)).toBe(true);
    } finally {
      await proxy.close();
    }
  });

  it("closes a kept-alive connection that waits on its second request, and a tunnel without data", async () => {
    const web = createHttpServer((_req, res) => res.end("first"));
    await new Promise<void>((resolve) => web.listen(0, "127.0.0.2", resolve));
    const webPort = (web.address() as { port: number }).port;
    const proxy = await startGateProxy(join(dir, "c.sock"), { denied: () => false, idle_ms: 500 });
    try {
      const keep = await open(proxy.socket, `GET http://127.0.0.2:${webPort}/ HTTP/1.1\r\nHost: x\r\n\r\n`);
      expect(await until(() => keep.out().includes("first"))).toBe(true);
      keep.client.write(`GET http://127.0.0.2:${silentPort}/ HTTP/1.1\r\nHost: x\r\n\r\n`);
      expect(await until(() => silentSockets.size === 1)).toBe(true);
      const started = Date.now();
      await keep.closed;
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(await until(() => silentSockets.size === 0)).toBe(true);
      const tunnel = await open(proxy.socket, `CONNECT 127.0.0.2:${echoPort} HTTP/1.1\r\nHost: x\r\n\r\n`);
      expect(await until(() => tunnel.out().includes("200 Connection Established"))).toBe(true);
      await tunnel.closed;
      expect(await until(() => proxy.open() === 0)).toBe(true);
    } finally {
      await proxy.close();
      web.close();
    }
  });

  it("holds only some refused connections open for their answer", async () => {
    const proxy = await startGateProxy(join(dir, "f.sock"), { denied: () => false, max_per_run: 1 });
    try {
      const first = await open(proxy.socket);
      expect(await until(() => proxy.open() === 1)).toBe(true);
      let most = 0;
      const watch = setInterval(() => (most = Math.max(most, proxy.accepted())), 1);
      const many = Array.from({ length: 300 }, () => connect({ path: proxy.socket, allowHalfOpen: true }).on("error", () => undefined).pause());
      await new Promise((resolve) => setTimeout(resolve, 400));
      clearInterval(watch);
      expect(most).toBeGreaterThan(10);
      expect(most).toBeLessThanOrEqual(65);
      for (const client of many) client.destroy();
      first.client.destroy();
    } finally {
      await proxy.close();
    }
  });

  it("destroys a connection refused over the limit, also when its client never reads or closes", async () => {
    const proxy = await startGateProxy(join(dir, "e.sock"), { denied: () => false, max_per_run: 1 });
    try {
      const first = await open(proxy.socket);
      expect(await until(() => proxy.open() === 1)).toBe(true);
      const refused = Array.from({ length: 20 }, () => {
        const client = connect({ path: proxy.socket, allowHalfOpen: true });
        client.on("error", () => undefined);
        client.pause();
        return client;
      });
      // Give the proxy the time to accept them all; then they must be gone again.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(proxy.accepted()).toBe(1);
      for (const client of refused) client.destroy();
      first.client.destroy();
    } finally {
      await proxy.close();
    }
  });

  it("closes the socket of a run when the run ends, with its connections", async () => {
    const proxy = await startGateProxy(join(dir, "f.sock"), { denied: () => false });
    try {
      const runDir = join(dir, "run-ends");
      mkdirSync(runDir);
      const path = proxy.socketFor(runDir);
      const held = await open(path);
      expect(await until(() => proxy.open(runDir) === 1)).toBe(true);
      proxy.release(runDir);
      await held.closed;
      expect(existsSync(path)).toBe(false);
      expect(existsSync(runDir)).toBe(true);
      expect(proxy.socketFor(runDir)).toBe(path);
      proxy.release(runDir);
      proxy.release("");
      expect(existsSync(proxy.socket)).toBe(true);
    } finally {
      await proxy.close();
    }
  });

  it("removes the socket of a run whose folder is gone", async () => {
    const proxy = await startGateProxy(join(dir, "d.sock"), { denied: () => false });
    try {
      const runDir = join(dir, "run-gone");
      mkdirSync(runDir);
      const path = proxy.socketFor(runDir);
      expect(existsSync(path)).toBe(true);
      rmSync(runDir, { recursive: true });
      proxy.socketFor(join(dir, "run-other"));
      expect(existsSync(path)).toBe(false);
    } finally {
      await proxy.close();
    }
  });
});

describe("the worker's own addresses cannot be read", () => {
  it("refuses every address and says why, for the start of the runner", () => {
    const broken = () => {
      throw new Error("/proc/net/fib_trie cannot be read: EACCES");
    };
    expect(deniedAddress("93.184.215.14", undefined, broken)).toBe(true);
    expect(deniedAddress("93.184.215.14", undefined, () => [{ address: "127.0.0.0", prefix: 8 }])).toBe(false);
    expect(localAddressError(() => [{ address: "127.0.0.0", prefix: 8 }])).toBeNull();
    expect(localAddressError(() => [])).toMatch(/no local IPv4 route/);
    expect(
      localAddressError(() => {
        throw new Error("/proc/net/fib_trie cannot be read: EACCES");
      }),
    ).toMatch(/EACCES/);
  });
});

describe("waiting for the processes of a killed sandbox", () => {
  it("finds the children of a process and waits until they are gone or zombies, at most the limit", async () => {
    const child = spawn("sleep", ["0.4"], { stdio: "ignore" });
    const pid = must(child.pid);
    expect(childrenOf(process.pid)).toContain(pid);
    const started = Date.now();
    await waitGone([pid], 5_000);
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    const long = spawn("sleep", ["10"], { stdio: "ignore" });
    const limited = Date.now();
    await waitGone([must(long.pid)], 200);
    expect(Date.now() - limited).toBeLessThan(2_000);
    long.kill("SIGKILL");
    await waitGone([999_999_999], 5_000);
  });
});
