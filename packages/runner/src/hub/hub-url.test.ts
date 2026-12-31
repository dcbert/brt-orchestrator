import { BlockList, isIP } from "node:net";
import { isLoopbackHost, hubUrlProblem, insecureWsNote, remotePlaintextProblem, suggestedHubUrl } from "@brt/protocol";
import { certificateHint } from "./hub-client.ts";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config.ts";

const token = { BRT_RUNNER_TOKEN: "t" };

describe("hub URL", () => {
  it("allows a plaintext ws:// hub URL whose host is loopback", () => {
    for (const url of [
      "ws://127.0.0.1:7400",
      "ws://127.0.0.2:1",
      "ws://127.255.255.255:7400",
      "ws://127.1:7400",
      "ws://2130706433:1",
      "ws://0x7f.0.0.1:1",
      "ws://localhost:7400",
      "WS://LOCALHOST:7400",
      "ws://localhost.:7400",
      "ws://[::1]:7400",
      "ws://[0:0:0:0:0:0:0:1]:1",
      "ws://[::ffff:127.0.0.1]:1",
      "ws://[::ffff:7f00:1]:1",
      "ws://user:secret@127.0.0.1:7400/hub",
    ]) {
      expect(hubUrlProblem(url, false), url).toBeNull();
      expect(loadConfig({ ...token, BRT_SERVER_URL: url }).server_url).toBe(url);
    }
    expect(loadConfig(token).server_url).toBe("ws://127.0.0.1:7400");
  });

  it("refuses a plaintext ws:// hub URL whose host is not loopback", () => {
    for (const url of [
      "ws://orchestrator.example:7400",
      "ws://h:1",
      "WS://Orchestrator.Example:7400",
      "ws://localhost.localdomain:7400",
      "ws://localhost.example:1",
      "ws://notlocalhost:1",
      "ws://127.0.0.1.evil.com:1",
      "ws://127.0.0.1.nip.io:1",
      "ws://0.0.0.0:7400",
      "ws://[::]:7400",
      "ws://[::ffff:8.8.8.8]:1",
      "ws://[::ffff:0:127.0.0.1]:1",
      "ws://10.0.0.1:7400",
      "ws://user:secret@evil.example/hub",
    ]) {
      expect(() => loadConfig({ ...token, BRT_SERVER_URL: url }), url).toThrow(/BRT_ALLOW_INSECURE_WS=1/);
    }
    expect(() => loadConfig({ ...token, BRT_SERVER_URL: "http://127.0.0.1:7400" })).toThrow(/ws:\/\/ or wss:\/\//);
    expect(() => loadConfig({ ...token, BRT_SERVER_URL: "not a url" })).toThrow(/ws:\/\/ or wss:\/\//);
    expect(loadConfig({ ...token, BRT_SERVER_URL: "wss://orchestrator.example:7400" }).server_url).toBe("wss://orchestrator.example:7400");
  });

  it("allows a remote ws:// hub URL when BRT_ALLOW_INSECURE_WS=1", () => {
    const env = { ...token, BRT_SERVER_URL: "ws://orchestrator.example:7400", BRT_ALLOW_INSECURE_WS: "1" };
    expect(loadConfig(env).server_url).toBe("ws://orchestrator.example:7400");
    expect(insecureWsNote(env.BRT_SERVER_URL, true)).toMatch(/plaintext ws:\/\/orchestrator\.example:7400/);
    expect(insecureWsNote("wss://orchestrator.example:7400", true)).toMatch(/would be allowed/);
    expect(insecureWsNote("ws://127.0.0.1:7400", true)).toMatch(/would be allowed/);
    expect(insecureWsNote("ws://orchestrator.example:7400", false)).toBeNull();
    expect(() => loadConfig({ ...token, BRT_ALLOW_INSECURE_WS: "true" })).toThrow(/must be 1 or 0/);
    expect(() => loadConfig({ ...token, BRT_SERVER_URL: "ws://h:1", BRT_ALLOW_INSECURE_WS: "0" })).toThrow(/BRT_ALLOW_INSECURE_WS=1/);
  });
});

describe("loopback hosts", () => {
  const loopback = new BlockList();
  loopback.addSubnet("127.0.0.0", 8, "ipv4");
  loopback.addAddress("::1", "ipv6");
  loopback.addSubnet("::ffff:127.0.0.0", 104, "ipv6");

  it("matches the socket addresses Node treats as loopback, and refuses names that only look local", () => {
    for (const address of [
      "127.0.0.1",
      "127.255.255.255",
      "128.0.0.1",
      "0.0.0.0",
      "10.1.2.3",
      "::1",
      "::",
      "0:0:0:0:0:0:0:1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
      "::ffff:0:7f00:1",
      "::ffff:7fff:ffff",
      "fe80::1",
    ]) {
      const family = isIP(address);
      const viaList = family !== 0 && loopback.check(address, family === 4 ? "ipv4" : "ipv6");
      expect(isLoopbackHost(address), address).toBe(viaList);
      expect(isLoopbackHost(`[${address}]`), address).toBe(viaList);
    }
    expect(isLoopbackHost("::1%lo")).toBe(true);
    expect(isLoopbackHost("fe80::1%eth0")).toBe(false);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("LOCALHOST")).toBe(true);
    expect(isLoopbackHost("localhost.")).toBe(true);
    expect(isLoopbackHost("localhost.localdomain")).toBe(false);
    expect(isLoopbackHost("localhost.example")).toBe(false);
    expect(isLoopbackHost("ip6-localhost")).toBe(false);
    expect(isLoopbackHost("127.0.0.1.nip.io")).toBe(false);
    expect(isLoopbackHost("127.0.0.1.evil.com")).toBe(false);
  });
});

describe("plaintext socket", () => {
  it("allows a loopback peer, refuses a remote peer, and allows that peer with the opt-in", () => {
    expect(remotePlaintextProblem("127.0.0.1", false, false)).toBeNull();
    expect(remotePlaintextProblem("::1", false, false)).toBeNull();
    expect(remotePlaintextProblem("::ffff:127.0.0.1", false, false)).toBeNull();
    expect(remotePlaintextProblem("10.1.2.3", false, false)).toMatch(/not on loopback/);
    expect(remotePlaintextProblem("::ffff:10.1.2.3", false, false)).toMatch(/not on loopback/);
    expect(remotePlaintextProblem(undefined, false, false)).toMatch(/not on loopback/);
    expect(remotePlaintextProblem("10.1.2.3", false, true)).toBeNull();
    expect(remotePlaintextProblem("10.1.2.3", true, false)).toBeNull();
  });

  it("suggests an address that a runner can dial: the port of the server only on loopback, where no TLS is needed", () => {
    expect(suggestedHubUrl("127.0.0.1", 7400)).toBe("ws://127.0.0.1:7400");
    expect(suggestedHubUrl("::1", 7400)).toBe("ws://[::1]:7400");
    expect(suggestedHubUrl("localhost", 7400)).toBe("ws://localhost:7400");
    expect(suggestedHubUrl("orchestrator.example", 7400)).toBe("wss://orchestrator.example");
    expect(suggestedHubUrl("2001:db8::5", 7400)).toBe("wss://[2001:db8::5]");
    expect(suggestedHubUrl("<orchestrator-address>", 7400)).toBe("wss://<orchestrator-address>");
  });

  it("takes the public URL of the settings when it is https", () => {
    expect(suggestedHubUrl("0.0.0.0", 7400, "https://brt.example/")).toBe("wss://brt.example");
    expect(suggestedHubUrl("other.example", 7400, "https://brt.example:8443")).toBe("wss://brt.example:8443");
    expect(suggestedHubUrl("other.example", 7400, "http://brt.example:7400")).toBe("wss://other.example");
    expect(suggestedHubUrl("other.example", 7400, "https://a$(id).example")).toBe("wss://other.example");
  });

  it("says how to trust the certificate of a company, and only then", () => {
    for (const code of ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "SELF_SIGNED_CERT_IN_CHAIN"]) expect(certificateHint(code)).toContain("NODE_EXTRA_CA_CERTS");
    for (const code of ["ECONNREFUSED", "CERT_HAS_EXPIRED", undefined]) expect(certificateHint(code)).toBe("");
  });
});
