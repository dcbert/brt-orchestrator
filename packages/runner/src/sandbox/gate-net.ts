import { lookup } from "node:dns/promises";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { Agent, createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BlockList, connect, isIP, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

// Where the bridge inside the sandbox finds the gate proxy (a private /tmp of the sandbox).
export const SANDBOX_PROXY_SOCKET = "/tmp/.brt-gate-net.sock";
export const PROXY_NO_PROXY = "localhost,127.0.0.1,::1";

// The answers of the gate proxy name BRT in the status line: Gradle and others show only that line, and it must not
// read like an error of the server that the program asked for.
const BUSY_STATUS = "503 Too many open connections in the BRT gate proxy";
const DENIED_STATUS = "403 Forbidden by the BRT gate proxy";

// Runs inside the sandbox as `node -e BRIDGE_SCRIPT <socket> <relays> <command...>`, in a network namespace that has
// only its own loopback. It listens on that loopback, passes every connection to the gate proxy outside through the
// bound Unix socket, and runs the command with the proxy variables set. It ends with the command. For each relay
// (`port=host:port`, comma-separated) it also listens on that port of the loopback and asks the gate proxy for a tunnel
// to the target, so the proxy decides about it as about every other CONNECT.
// GRADLE_OPTS and MAVEN_OPTS: a Java program does not read the proxy variables. JAVA_TOOL_OPTIONS would reach every
// one, but then each of them prints a line about it, which breaks tests that read the output of a program.
export const BRIDGE_SCRIPT = `
const net = require("node:net");
const { spawn } = require("node:child_process");
const { constants } = require("node:os");
const [socket, relays, ...command] = process.argv.slice(1);
const say = (text) => process.stderr.write("brt gate sandbox: " + text + "\\n");
let busy = 0;
const count = (chunk) => { if (chunk.toString("latin1", 9, 80).startsWith(${JSON.stringify(BUSY_STATUS)})) busy += 1; };
const join = (client, upstream) => {
  for (const event of ["error", "close"]) {
    client.on(event, () => upstream.destroy());
    // What came from the proxy last is still written to the client.
    upstream.on(event, () => client.destroySoon());
  }
};
const server = net.createServer((client) => {
  const upstream = net.connect(socket);
  join(client, upstream);
  upstream.once("data", count);
  client.pipe(upstream).pipe(client);
});
const failed = (err) => { say("the network bridge could not start: " + err.message); process.exit(125); };
const relay = (target) => net.createServer((client) => {
  const upstream = net.connect(socket, () => upstream.write("CONNECT " + target + " HTTP/1.1\\r\\nHost: " + target + "\\r\\n\\r\\n"));
  join(client, upstream);
  let head = Buffer.alloc(0);
  const read = (chunk) => {
    head = Buffer.concat([head, chunk]);
    const at = head.indexOf("\\r\\n\\r\\n");
    if (at < 0) return;
    upstream.off("data", read);
    count(head);
    if (!/^HTTP\\/1\\.1 200 /.test(head.toString("latin1", 0, 13))) { say("no connection to " + target + ": " + head.toString("latin1", 9, head.indexOf("\\r\\n"))); client.destroy(); return; }
    if (head.length > at + 4) client.write(head.subarray(at + 4));
    client.pipe(upstream).pipe(client);
  };
  upstream.on("data", read);
});
const listen = (one, port) => new Promise((done) => { one.on("error", failed); one.listen(port, "127.0.0.1", done); });
const start = async () => {
  for (const item of relays.split(",").filter(Boolean)) {
    const at = item.indexOf("=");
    await listen(relay(item.slice(at + 1)), Number(item.slice(0, at)));
  }
  await listen(server, 0);
  const port = server.address().port;
  const proxy = "http://127.0.0.1:" + port;
  const local = ${JSON.stringify(PROXY_NO_PROXY)};
  const java = ["http", "https"].map((name) => "-D" + name + ".proxyHost=127.0.0.1 -D" + name + ".proxyPort=" + port).join(" ");
  const added = (name, more) => (process.env[name] ? process.env[name] + " " + more : more);
  const env = { ...process.env, http_proxy: proxy, https_proxy: proxy, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, no_proxy: local, NO_PROXY: local, NODE_USE_ENV_PROXY: "1", GRADLE_OPTS: added("GRADLE_OPTS", java), MAVEN_OPTS: added("MAVEN_OPTS", java + " -Daether.connector.http.useSystemProperties=true") };
  const child = spawn(command[0], command.slice(1), { stdio: "inherit", env });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  child.on("error", (err) => { say(err.message); process.exit(127); });
  child.on("exit", (code, signal) => {
    if (busy > 0) say("the gate proxy of BRT refused " + busy + (busy === 1 ? " connection" : " connections") + " of this command, because the run had too many open at the same time; let the build use fewer parallel downloads");
    process.exit(code ?? 128 + (constants.signals[signal] ?? 0));
  });
};
start();
`;

// IPv4 in IPv6 (::ffff:7f00:1 and ::ffff:127.0.0.1) as plain IPv4; the zone of a link-local address dropped.
export function canonicalAddress(address: string): string {
  const bare = address.replace(/%.*$/, "");
  if (isIP(bare) !== 6) return bare;
  const host = new URL(`http://[${bare}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!mapped) return host;
  const [high, low] = [parseInt(mapped[1] as string, 16), parseInt(mapped[2] as string, 16)];
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

export interface LocalRange {
  address: string;
  prefix: number;
}

// The local routes of the kernel's IPv4 table (/proc/net/fib_trie): every "host LOCAL" entry, with its prefix.
export function parseFibTrie(text: string): LocalRange[] {
  const out: LocalRange[] = [];
  let last: string | null = null;
  for (const line of text.split("\n")) {
    const leaf = /^\s*\|-- (\d+\.\d+\.\d+\.\d+)\s*$/.exec(line);
    if (leaf) {
      last = leaf[1] as string;
      continue;
    }
    const route = /^\s*\/(\d+) host LOCAL\s*$/.exec(line);
    if (route && last !== null) out.push({ address: last, prefix: Number(route[1]) });
  }
  return out;
}

const hexAddress = (hex: string): string => canonicalAddress((hex.match(/.{4}/g) ?? []).join(":"));

// Every IPv6 address of the worker (/proc/net/if_inet6), also on an interface that is down.
export function parseIfInet6(text: string): LocalRange[] {
  return text.split("\n").flatMap((line) => {
    const hex = /^([0-9a-f]{32})\s/i.exec(line.trim())?.[1];
    return hex ? [{ address: hexAddress(hex), prefix: 128 }] : [];
  });
}

const RTF_LOCAL = 0x80000000;
// The local routes of the IPv6 tables (/proc/net/ipv6_route).
export function parseIpv6Route(text: string): LocalRange[] {
  return text.split("\n").flatMap((line) => {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10 || !/^[0-9a-f]{32}$/i.test(fields[0] as string)) return [];
    if ((parseInt(fields[8] as string, 16) & RTF_LOCAL) === 0) return [];
    return [{ address: hexAddress(fields[0] as string), prefix: parseInt(fields[1] as string, 16) }];
  });
}

// A missing IPv6 file means IPv6 is off. Any other error is thrown: without the list, nothing can be allowed.
const readProc = (path: string, required: boolean): string => {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if (!required && (err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw new Error(`${path} cannot be read: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
};

/**
 * The addresses the kernel delivers to this worker: its local routes, all its IPv6 addresses, and what Node lists of
 * its interfaces. Node skips an interface that is down, while the kernel still answers on its addresses. Throws when
 * the kernel's lists cannot be read.
 */
export function localRanges(): LocalRange[] {
  const fromNode = Object.values(networkInterfaces())
    .flat()
    .flatMap((item) => (item ? [{ address: canonicalAddress(item.address), prefix: isIP(canonicalAddress(item.address)) === 4 ? 32 : 128 }] : []));
  return [
    ...parseFibTrie(readProc("/proc/net/fib_trie", true)),
    ...parseIfInet6(readProc("/proc/net/if_inet6", false)),
    ...parseIpv6Route(readProc("/proc/net/ipv6_route", false)),
    ...fromNode,
  ];
}

// Why the worker's own addresses cannot be read, for the start of the runner. null: they can.
export function localAddressError(read: () => LocalRange[] = localRanges): string | null {
  try {
    return read().some((range) => isIP(range.address) === 4) ? null : "no local IPv4 route was found in /proc/net/fib_trie";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export const ownAddresses = (): string[] => localRanges().map((range) => range.address);

// Not a public internet address. IPv4: this-network (0/8), private (10/8, 172.16/12, 192.168/16), CGNAT (100.64/10,
// which Tailscale uses), loopback, link-local, IETF protocol assignments (192.0.0.0/24), documentation
// (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24), benchmarking (198.18.0.0/15), multicast (224/4) and reserved
// (240/4, which holds the limited broadcast). A directed broadcast of a public subnet is not here: that subnet's
// prefix is not known. IPv6 global unicast is only 2000::/3, so everything outside it (ULA, including Tailscale
// fd7a:115c:a1e0::/48, link-local, multicast, the old site-local range) is refused, and so are documentation,
// benchmarking and ORCHID ranges inside it.
const IPV4_SPECIAL = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  IPV4_SPECIAL.addSubnet(address, prefix, "ipv4");
}

const IPV6_SPECIAL = new BlockList();
for (const [address, prefix] of [
  ["2001:db8::", 32],
  ["2001:2::", 48],
  ["2001:10::", 28],
  ["2001:20::", 28],
] as const) {
  IPV6_SPECIAL.addSubnet(address, prefix, "ipv6");
}

const ipv4FromWords = (hi: number, lo: number): string => `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;

// Eight hextets, or null when the text is not an IPv6 address. A trailing dotted IPv4 is the last 32 bits.
function ipv6Words(address: string): number[] | null {
  const bare = address.replace(/%.*$/, "");
  if (isIP(bare) !== 6) return null;
  let text: string;
  try {
    text = new URL(`http://[${bare}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  let tail: [number, number] | null = null;
  if (dotted) {
    const parts = (dotted[2] as string).split(".").map(Number);
    if (parts.some((part) => !Number.isInteger(part) || part > 255)) return null;
    tail = [((parts[0] as number) << 8) | (parts[1] as number), ((parts[2] as number) << 8) | (parts[3] as number)];
    text = `${dotted[1]}0:0`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (side: string): number[] | null => {
    if (side === "") return [];
    const words = side.split(":");
    if (words.some((word) => !/^[0-9a-f]{1,4}$/i.test(word))) return null;
    return words.map((word) => parseInt(word, 16));
  };
  const left = parse(halves[0] ?? "");
  const right = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if (!left || !right) return null;
  const gap = 8 - left.length - right.length;
  if (gap < 0 || (halves.length === 1 && gap !== 0)) return null;
  const words = left.concat(Array<number>(gap).fill(0), right);
  if (tail) {
    words[6] = tail[0];
    words[7] = tail[1];
  }
  return words;
}

// IPv4 addresses embedded in an IPv6 address. A private address written this way must not slip past the IPv4 list:
// IPv4-mapped (::ffff:0:0/96), IPv4-translated (::ffff:0:0:0/96), the deprecated compatible form (::/96), NAT64
// (64:ff9b::/96 and the local prefix 64:ff9b:1::/48), 6to4 (2002::/16), Teredo (2001:0000::/32, server and the
// inverted client) and ISATAP (interface id 0000:5efe or 0200:5efe).
function embeddedIpv4s(words: number[]): string[] {
  const out: string[] = [];
  const at = (index: number): number => words[index] ?? 0;
  const push = (hi: number, lo: number) => out.push(ipv4FromWords(hi, lo));
  const zeros = (from: number, to: number) => words.slice(from, to).every((word) => word === 0);
  if (zeros(0, 5) && at(5) === 0xffff) push(at(6), at(7));
  else if (zeros(0, 4) && at(4) === 0xffff && at(5) === 0) push(at(6), at(7));
  else if (zeros(0, 6) && (at(6) !== 0 || at(7) > 1)) push(at(6), at(7));
  if (at(0) === 0x64 && at(1) === 0xff9b && (zeros(2, 6) || (at(2) === 1 && zeros(3, 6)))) push(at(6), at(7));
  if (at(0) === 0x2002) push(at(1), at(2));
  if (at(0) === 0x2001 && at(1) === 0) {
    push(at(2), at(3));
    push(at(6) ^ 0xffff, at(7) ^ 0xffff);
  }
  if ((at(4) === 0 || at(4) === 0x200) && at(5) === 0x5efe) push(at(6), at(7));
  return out;
}

// 64:ff9b::/96 with the padding bits clear: the well-known NAT64 prefix. A public IPv4 written here is the public
// IPv4 internet reached through a translator, which an IPv6-only worker needs. The local prefix 64:ff9b:1::/48 is not.
function wellKnownNat64(words: number[]): boolean {
  return words[0] === 0x64 && words[1] === 0xff9b && words.slice(2, 6).every((word) => word === 0);
}

function deniedIpv4(address: string): boolean {
  return IPV4_SPECIAL.check(address, "ipv4");
}

function deniedIpv6(address: string): boolean {
  const words = ipv6Words(address);
  if (!words) return true;
  if (embeddedIpv4s(words).some((embedded) => deniedIpv4(embedded))) return true;
  if (wellKnownNat64(words)) return false;
  // Global unicast is 2000::/3. Everything else is reserved, local or multicast.
  const head = words[0] ?? 0;
  if ((head & 0xe000) !== 0x2000) return true;
  return IPV6_SPECIAL.check(address, "ipv6");
}

// True when the address is not a public internet address. An IPv4 mapped into IPv6 is judged as that IPv4.
function nonPublicAddress(address: string): boolean {
  const canonical = canonicalAddress(address);
  const family = isIP(canonical);
  if (family === 4) return deniedIpv4(canonical);
  if (family === 6) return deniedIpv6(canonical);
  return true;
}

// Addresses that are not public internet addresses, and every address the kernel delivers to the worker. Without
// the kernel's list every address is refused. An allowlist (BRT_SANDBOX_GATE_ALLOW) is applied by the caller.
export function deniedAddress(address: string, own?: readonly (string | LocalRange)[], read: () => LocalRange[] = localRanges): boolean {
  const canonical = canonicalAddress(address);
  const family = isIP(canonical);
  if (family === 0 || nonPublicAddress(canonical)) return true;
  let ranges: readonly (string | LocalRange)[];
  try {
    ranges = own ?? read();
  } catch {
    return true;
  }
  const list = new BlockList();
  for (const item of ranges) {
    const range = typeof item === "string" ? { address: canonicalAddress(item), prefix: isIP(canonicalAddress(item)) === 4 ? 32 : 128 } : item;
    const rangeFamily = isIP(range.address);
    if (rangeFamily === 0) continue;
    list.addSubnet(range.address, range.prefix, rangeFamily === 4 ? "ipv4" : "ipv6");
  }
  return list.check(canonical, family === 4 ? "ipv4" : "ipv6");
}

// Where a name of the allowlist may not lead, whoever answers for that name: the worker itself, and the link-local
// addresses, where a cloud machine gets its credentials. Some clouds have that service elsewhere (Alibaba, Oracle, and
// AWS and Google over IPv6).
const NEVER_BY_NAME = { ipv4: new BlockList(), ipv6: new BlockList() };
for (const [address, prefix] of [["0.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["100.100.100.200", 32], ["192.0.0.192", 32], ["224.0.0.0", 3]] as const) NEVER_BY_NAME.ipv4.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [["::", 127], ["fe80::", 10], ["fd00:ec2::254", 128], ["fd20:ce::254", 128], ["ff00::", 8]] as const) NEVER_BY_NAME.ipv6.addSubnet(address, prefix, "ipv6");

/** True for an address that a name in BRT_SANDBOX_GATE_ALLOW does not open; the owner has to write the address itself. */
export function notByName(address: string, read: () => LocalRange[] = localRanges): boolean {
  const canonical = canonicalAddress(address);
  const words = ipv6Words(canonical);
  const forms = [canonical, ...(words ? embeddedIpv4s(words) : [])];
  let ranges: LocalRange[];
  try {
    ranges = read();
  } catch {
    return true;
  }
  const own = new BlockList();
  for (const range of ranges) if (isIP(range.address) !== 0) own.addSubnet(range.address, range.prefix, isIP(range.address) === 4 ? "ipv4" : "ipv6");
  return forms.some((form) => {
    const family = isIP(form) === 4 ? "ipv4" : "ipv6";
    return isIP(form) === 0 || NEVER_BY_NAME[family].check(form, family) || own.check(form, family);
  });
}

export type Resolve = (host: string) => Promise<{ address: string; family: number }[]>;
const systemResolve: Resolve = (host) => lookup(host, { all: true, verbatim: true });

// What BRT_SANDBOX_GATE_ALLOW names. A CIDR matches any port. An endpoint matches that host (a name or an address)
// and that port only. A bare address is stored as a CIDR of one host.
export interface GateAllow {
  cidrs: { address: string; prefix: number; family: "ipv4" | "ipv6" }[];
  endpoints: { host: string; port: number }[];
  // `local=host:port`: an endpoint that the sandbox also offers on that port of its own loopback, for a program that
  // cannot use a proxy, such as a database driver.
  relays?: (GateRelay & { host: string; port: number })[];
}

export interface GateRelay {
  local: number;
  // host:port, as in a CONNECT request.
  target: string;
}

// port and allow together: an allowlist entry can depend on the port of this request.
export interface GatePermit {
  port: number;
  allow: GateAllow;
}

const DENIED_TARGET = "is not a public internet address, or it is an address of this worker; gate code cannot reach it. Set BRT_SANDBOX_GATE_ALLOW to a CIDR or host:port to allow that target";

// The first address of host that the gate may reach, or why there is none. permit overrides a refusal for an
// operator allowlist entry; without it only a public address that is not the worker's own is reachable.
export async function allowedAddress(
  host: string,
  resolve: Resolve = systemResolve,
  denied: (address: string) => boolean = (address) => deniedAddress(address),
  permit?: GatePermit,
  byName: (address: string) => boolean = (address) => !notByName(address),
): Promise<{ address: string } | { error: string }> {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  let addresses: { address: string }[];
  try {
    addresses = isIP(bare) !== 0 ? [{ address: bare }] : await resolve(bare);
  } catch (err) {
    return { error: `${bare} could not be resolved: ${err instanceof Error ? err.message : String(err)}` };
  }
  const allowed = addresses.find((item) => !denied(item.address) || (permit !== undefined && (coversAddress(item.address, permit) || (coversName(bare, permit) && byName(item.address)))));
  if (allowed) return { address: canonicalAddress(allowed.address) };
  if (permit !== undefined && coversName(bare, permit)) {
    return { error: `${bare} leads to ${addresses.map((item) => item.address).join(", ")}, an address of this worker or a link-local or metadata address; BRT_SANDBOX_GATE_ALLOW opens such an address only when it names the address and not a host name` };
  }
  return { error: `${bare} ${DENIED_TARGET}` };
}

// "host:port" or "[v6]:port" of a CONNECT request.
export function connectTarget(target: string): { host: string; port: number } | null {
  const match = /^\[([^\]]+)\]:(\d{1,5})$/.exec(target) ?? /^([^:[\]]+):(\d{1,5})$/.exec(target);
  if (!match) return null;
  const port = Number(match[2]);
  return port >= 1 && port <= 65535 ? { host: match[1] as string, port } : null;
}

function hostKey(host: string): string {
  const bare = (host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host).replace(/%.*$/, "");
  const canonical = isIP(bare) === 0 ? bare : canonicalAddress(bare);
  if (isIP(canonical) === 6) {
    const words = ipv6Words(canonical);
    if (words) return words.map((word) => word.toString(16)).join(":");
  }
  return isIP(canonical) === 0 ? canonical.toLowerCase().replace(/\.$/, "") : canonical;
}

// The address, and when it was an IPv4 written as IPv6, that IPv6 form too, so a CIDR of either spelling matches.
function addressForms(address: string): { address: string; family: "ipv4" | "ipv6" }[] {
  const bare = address.replace(/%.*$/, "");
  const forms: { address: string; family: "ipv4" | "ipv6" }[] = [];
  const canonical = canonicalAddress(bare);
  const family = isIP(canonical);
  if (family === 4) forms.push({ address: canonical, family: "ipv4" });
  else if (family === 6) forms.push({ address: canonical, family: "ipv6" });
  if (family === 4 && isIP(bare) === 6) {
    try {
      forms.push({ address: new URL(`http://[${bare}]/`).hostname.slice(1, -1), family: "ipv6" });
    } catch {
      // The mapped form was already classified as IPv4.
    }
  }
  return forms;
}

function cidrCovers(address: string, allow: GateAllow): boolean {
  for (const form of addressForms(address)) {
    const list = new BlockList();
    let any = false;
    for (const cidr of allow.cidrs) {
      if (cidr.family !== form.family) continue;
      list.addSubnet(cidr.address, cidr.prefix, cidr.family);
      any = true;
    }
    if (any && list.check(form.address, form.family)) return true;
  }
  return false;
}

// An allowlist entry that holds this address: a CIDR on any port, an endpoint on its port.
const coversAddress = (address: string, { port, allow }: GatePermit): boolean =>
  cidrCovers(address, allow) || allow.endpoints.some((entry) => entry.port === port && hostKey(entry.host) === hostKey(address));

// An endpoint that names the requested host by its name.
const coversName = (host: string, { port, allow }: GatePermit): boolean => isIP(host) === 0 && allow.endpoints.some((entry) => entry.port === port && hostKey(entry.host) === hostKey(host));

function parseAllowCidr(item: string): GateAllow["cidrs"][number] {
  const slash = item.lastIndexOf("/");
  const addressText = item.slice(0, slash).trim().replace(/%.*$/, "");
  const prefixText = item.slice(slash + 1).trim();
  if (!/^\d+$/.test(prefixText)) throw new Error(`BRT_SANDBOX_GATE_ALLOW CIDR "${item}" needs a numeric prefix`);
  let prefix = Number(prefixText);
  const rawFamily = isIP(addressText);
  // ::ffff:10.0.0.0/104 is the IPv4 range 10.0.0.0/8. Judging it as IPv6 would not match a connection to 10.0.0.1.
  const address = canonicalAddress(addressText);
  const familyNum = isIP(address);
  if (familyNum === 0) throw new Error(`BRT_SANDBOX_GATE_ALLOW CIDR "${item}" does not start with an IP address`);
  if (familyNum === 4 && rawFamily === 6) {
    if (prefix < 96) throw new Error(`BRT_SANDBOX_GATE_ALLOW CIDR "${item}" mixes IPv6 with a mapped IPv4; write the IPv4 range, for example 10.0.0.0/8`);
    prefix -= 96;
  }
  const family = familyNum === 4 ? "ipv4" : "ipv6";
  const max = familyNum === 4 ? 32 : 128;
  if (prefix > max) throw new Error(`BRT_SANDBOX_GATE_ALLOW CIDR "${item}" needs a prefix from 0 to ${max}`);
  try {
    new BlockList().addSubnet(address, prefix, family);
  } catch (err) {
    throw new Error(`BRT_SANDBOX_GATE_ALLOW CIDR "${item}" is not a usable range: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  return { address, prefix, family };
}

// Comma-separated CIDRs, bare addresses (that one host, any port) and host:port. Empty is no exception. A bad
// entry refuses the start: an allowlist that was not understood must not be ignored.
export function parseGateAllow(value: string | undefined): GateAllow {
  const cidrs: GateAllow["cidrs"] = [];
  const endpoints: GateAllow["endpoints"] = [];
  const relays: NonNullable<GateAllow["relays"]> = [];
  if (value === undefined || value.trim() === "") return { cidrs, endpoints };
  for (const raw of value.split(",")) {
    const item = raw.trim();
    if (item === "") continue;
    if (item.includes("/")) {
      cidrs.push(parseAllowCidr(item));
      continue;
    }
    const relay = /^(\d{1,5})=(.*)$/.exec(item);
    if (relay) {
      const local = Number(relay[1]);
      const target = connectTarget((relay[2] as string).trim());
      if (!target || !/^[A-Za-z0-9._:-]+$/.test(target.host)) throw new Error(`BRT_SANDBOX_GATE_ALLOW entry "${item}" needs one host:port after the "=" (15432=10.1.2.3:5432)`);
      if (local < 1024 || local > 65535) throw new Error(`BRT_SANDBOX_GATE_ALLOW entry "${item}" needs a local port from 1024 to 65535`);
      if (relays.some((other) => other.local === local)) throw new Error(`BRT_SANDBOX_GATE_ALLOW names the local port ${local} twice`);
      relays.push({ local, target: endpointText(target), ...target });
      endpoints.push(target);
      continue;
    }
    const endpoint = connectTarget(item);
    if (endpoint && endpoint.host !== "") {
      endpoints.push(endpoint);
      continue;
    }
    const bare = item.replace(/%.*$/, "");
    const family = isIP(bare);
    if (family === 4) {
      cidrs.push({ address: bare, prefix: 32, family: "ipv4" });
      continue;
    }
    if (family === 6) {
      cidrs.push({ address: canonicalAddress(bare), prefix: 128, family: "ipv6" });
      continue;
    }
    throw new Error(
      `BRT_SANDBOX_GATE_ALLOW entry "${item}" is not a CIDR (10.0.0.0/8, fd00::/8), a bare address, a host:port (10.1.2.3:8080, files.internal:443, [fd00::1]:443), or a local port for a host:port (15432=10.1.2.3:5432)`,
    );
  }
  return { cidrs, endpoints, ...(relays.length > 0 ? { relays } : {}) };
}

const endpointText = ({ host, port }: { host: string; port: number }): string => (host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`);

// One text per entry, for the start log and the Fleet page.
export function gateAllowTexts(allow: GateAllow): string[] {
  const relays = allow.relays ?? [];
  const relayed = new Set(relays.map(({ target }) => target));
  return [
    ...allow.cidrs.map((cidr) => `${cidr.address}/${cidr.prefix}`),
    ...allow.endpoints.map(endpointText).filter((text) => !relayed.has(text)),
    ...relays.map(({ local, target }) => `${target} (as 127.0.0.1:${local})`),
  ];
}

export const describeGateAllow = (allow: GateAllow): string => gateAllowTexts(allow).join(", ");

const HOP_HEADERS = new Set(["proxy-connection", "proxy-authorization", "connection", "keep-alive"]);
const forwardHeaders = (headers: IncomingHttpHeaders): IncomingHttpHeaders => Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP_HEADERS.has(name)));

const refuse = (socket: Socket, status: string, why: string) => {
  socket.end(`HTTP/1.1 ${status}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nbrt gate sandbox: ${why}\n`);
};

export interface GateProxy {
  // The socket for commands that belong to no run (the start probe).
  socket: string;
  // The socket of one run (its run folder), made on first use; each socket has its own limit of open connections.
  socketFor(runDir: string): string;
  // Connections open now: through all sockets, or through the socket of one run.
  open(runDir?: string): number;
  // Sockets accepted and not yet closed, also those refused over a limit.
  accepted(): number;
  // Closes the socket of a run that ended.
  release(runDir: string): void;
  close(): Promise<void>;
}

export interface GateProxyOptions {
  resolve?: Resolve;
  // Default: deniedAddress with the worker's addresses of the moment.
  denied?: (address: string) => boolean;
  // Whether a host name of the allowlist may lead to the address. Default: not notByName.
  by_name?: (address: string) => boolean;
  // Operator exceptions (BRT_SANDBOX_GATE_ALLOW). Absent: public addresses only.
  allow?: GateAllow;
  // Open connections through one socket (one run). Default MAX_CONNECTIONS_PER_RUN.
  max_per_run?: number;
  // Open connections through all sockets. Default 512.
  max_open?: number;
  // A connection, a tunnel or a request upstream with no data for this long is closed. Default 10 minutes.
  idle_ms?: number;
}

// Not the global agent: with NODE_USE_ENV_PROXY it sends the request to the proxy of the environment, while the
// proxy here must connect to the address it has checked.
const DIRECT = new Agent({ keepAlive: true, scheduling: "lifo", timeout: 5_000 });

// An upstream may answer any three digits; Node refuses to send a status outside 100-999.
export const forwardStatus = (status: number | undefined): number => (status !== undefined && Number.isInteger(status) && status >= 200 && status <= 599 ? status : 502);

const BUSY = `HTTP/1.1 ${BUSY_STATUS}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nbrt gate sandbox: too many open connections through the gate proxy\n`;

// Compiling spring-petclinic with an empty Gradle cache had 124 connections open at the same time (measured), so this
// is twice the need of a large build. The limit protects the runner, whose process holds two sockets for each of them.
export const MAX_CONNECTIONS_PER_RUN = 256;

const MAX_REFUSED = 64;

const runKey = (runDir: string): string => createHash("sha256").update(runDir).digest("hex").slice(0, 12);

/**
 * The gate proxy: an HTTP proxy on Unix sockets that the bridge in the sandbox talks to, one socket per run. It takes
 * CONNECT (HTTPS and any other TCP) and plain http:// requests, resolves the host itself and connects only to an
 * address that is a public internet address and not one of the worker's own, so gate code cannot reach the worker's
 * TCP and UDP services or a private, CGNAT or local address. BRT_SANDBOX_GATE_ALLOW names the exceptions. Every
 * accepted connection counts against the limit of its socket and the limit of all sockets, from the moment it is
 * accepted until it closes. It runs in the runner's process, so no error of a client or an upstream may throw out
 * of a handler.
 */
export function startGateProxy(socketPath: string, options: GateProxyOptions = {}): Promise<GateProxy> {
  const resolve = options.resolve ?? systemResolve;
  const denied = options.denied ?? ((address: string) => deniedAddress(address));
  const allow = options.allow ?? { cidrs: [], endpoints: [] };
  const decide = (host: string, port: number) => allowedAddress(host, resolve, denied, { port, allow }, options.by_name);
  const maxPerRun = options.max_per_run ?? MAX_CONNECTIONS_PER_RUN;
  const maxOpen = options.max_open ?? 512;
  const idleMs = options.idle_ms ?? 600_000;
  let open = 0;
  // Every socket not yet closed, the refused ones too.
  let accepted = 0;
  const servers = new Map<string, { server: Server; path: string; open: number }>();
  let answering = 0;
  // Over a limit: answered already, and whatever they still ask is not done.
  const refused = new WeakSet<Socket>();
  const swallow = (fn: () => void) => {
    try {
      fn();
    } catch {
      // Nothing more to do for this connection.
    }
  };

  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    req.on("error", () => req.socket.destroy());
    res.on("error", () => req.socket.destroy());
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      res.writeHead(400, { "content-type": "text/plain" }).end("brt gate sandbox: the gate proxy takes only absolute http:// URLs and CONNECT\n");
      return;
    }
    if (url.protocol !== "http:") {
      res.writeHead(400, { "content-type": "text/plain" }).end(`brt gate sandbox: ${url.protocol} is not proxied; use CONNECT\n`);
      return;
    }
    const fail = (status: number, why: string) =>
      swallow(() => {
        if (!res.headersSent) res.writeHead(status, ...(status === 403 ? [DENIED_STATUS.slice(4)] : []), { "content-type": "text/plain" });
        res.end(`brt gate sandbox: ${why}\n`);
      });
    decide(url.hostname, url.port === "" ? 80 : Number(url.port))
      .then((target) => {
        if (res.writableEnded || req.socket.destroyed) return;
        if ("error" in target) {
          fail(403, target.error);
          return;
        }
        const upstream = httpRequest(
          { agent: DIRECT, host: target.address, port: url.port === "" ? 80 : Number(url.port), method: req.method, path: `${url.pathname}${url.search}`, headers: forwardHeaders(req.headers), setHost: false },
          (answer) => {
            answer.on("error", () => req.socket.destroy());
            try {
              res.writeHead(forwardStatus(answer.statusCode), forwardHeaders(answer.headers));
            } catch (err) {
              answer.destroy();
              fail(502, err instanceof Error ? err.message : String(err));
              return;
            }
            answer.pipe(res);
          },
        );
        // A client that goes away, or an upstream that stays silent, must not leave the upstream socket open.
        upstream.setTimeout(idleMs, () => upstream.destroy(new Error("the upstream sent nothing for too long")));
        const gone = () => upstream.destroy();
        res.once("close", gone);
        req.socket.once("close", gone);
        upstream.once("close", () => req.socket.off("close", gone));
        upstream.on("error", (err) => fail(502, err.message));
        req.pipe(upstream);
      })
      .catch((err: unknown) => fail(502, err instanceof Error ? err.message : String(err)));
  };

  const onConnect = (req: IncomingMessage, client: Socket, head: Buffer) => {
    client.on("error", () => client.destroy());
    const target = connectTarget(req.url ?? "");
    if (!target) {
      refuse(client, "400 Bad Request", `"${req.url ?? ""}" is not host:port`);
      return;
    }
    // The tunnel leaves the HTTP server, which no longer watches it.
    client.setTimeout(idleMs, () => client.destroy());
    decide(target.host, target.port)
      .then((allowed) => {
        if (client.destroyed) return;
        if ("error" in allowed) {
          refuse(client, DENIED_STATUS, allowed.error);
          return;
        }
        const upstream = connect({ host: allowed.address, port: target.port });
        upstream.setTimeout(30_000, () => upstream.destroy(new Error("timed out")));
        upstream.once("connect", () => {
          upstream.setTimeout(idleMs, () => upstream.destroy());
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length > 0) upstream.write(head);
          upstream.pipe(client).pipe(upstream);
        });
        upstream.on("error", (err) => {
          if (client.writable && upstream.bytesRead === 0 && upstream.bytesWritten === 0) refuse(client, "502 Bad Gateway", err.message);
          else client.destroy();
        });
        client.on("close", () => upstream.destroy());
        // Not destroy(): the last data of the upstream may still wait for the client.
        upstream.on("close", () => client.destroySoon());
      })
      .catch(() => client.destroy());
  };

  const makeServer = (path: string): { server: Server; path: string; open: number } => {
    const entry = { server: createServer(), path, open: 0 };
    const server = entry.server;
    // Node's own timer for requests on a kept-alive connection: idle between requests and during each of them.
    server.timeout = idleMs;
    server.keepAliveTimeout = Math.min(idleMs, 5_000);
    server.on("timeout", (socket: Socket) => socket.destroy());
    server.on("connection", (socket: Socket) => {
      socket.on("error", () => socket.destroy());
      accepted += 1;
      socket.once("close", () => (accepted -= 1));
      if (open >= maxOpen || entry.open >= maxPerRun) {
        // Each refused connection still costs a socket of the runner while its answer goes out.
        if (answering >= MAX_REFUSED) return void socket.destroy();
        answering += 1;
        socket.once("close", () => (answering -= 1));
        refused.add(socket);
        // Closing with unread data would reset the connection, and the client would not see the answer.
        swallow(() => socket.end(BUSY));
        socket.once("end", () => socket.destroy());
        // A client that never reads must not keep the refused socket open.
        setTimeout(() => socket.destroy(), 1_000).unref();
        return;
      }
      open += 1;
      entry.open += 1;
      socket.once("close", () => {
        open -= 1;
        entry.open -= 1;
      });
    });
    server.on("request", (req: IncomingMessage, res: ServerResponse) => {
      if (!refused.has(req.socket)) swallow(() => onRequest(req, res));
    });
    server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
      if (refused.has(client)) client.resume();
      else swallow(() => onConnect(req, client, head));
    });
    server.on("clientError", (_err, socket) => socket.destroy());
    server.on("error", () => undefined);
    rmSync(path, { force: true });
    // Binding a Unix socket happens within listen(), so the path exists when this returns.
    server.listen(path);
    server.unref();
    return entry;
  };

  const release = (runDir: string): void => {
    const entry = runDir === "" ? undefined : servers.get(runDir);
    if (!entry) return;
    servers.delete(runDir);
    entry.server.close();
    entry.server.closeAllConnections();
    rmSync(entry.path, { force: true });
  };

  const socketFor = (runDir: string): string => {
    // A run whose folder is gone without a release (removed by hand) is closed too.
    for (const [key, entry] of servers) if (key !== "" && entry.open === 0 && !existsSync(key)) release(key);
    const known = servers.get(runDir);
    if (known) return known.path;
    const entry = makeServer(socketPath.replace(/\.sock$/, `-${runKey(runDir)}.sock`));
    servers.set(runDir, entry);
    return entry.path;
  };

  return new Promise((done, fail) => {
    const main = makeServer(socketPath);
    main.server.once("error", fail);
    main.server.once("listening", () => {
      main.server.off("error", fail);
      servers.set("", main);
      done({
        socket: socketPath,
        socketFor,
        open: (runDir) => (runDir === undefined ? open : (servers.get(runDir)?.open ?? 0)),
        accepted: () => accepted,
        release,
        close: () =>
          new Promise<void>((closed) => {
            let left = servers.size;
            if (left === 0) closed();
            for (const entry of servers.values()) {
              entry.server.close(() => {
                left -= 1;
                if (left === 0) closed();
              });
              entry.server.closeAllConnections();
              rmSync(entry.path, { force: true });
            }
            servers.clear();
          }),
      });
    });
  });
}

const SOCKET_NAME = /^(?:gate-net|agent-net|agent-key)-(\d+)(?:-[0-9a-f]{12})?\.sock$/;
// Unix socket paths are limited to 107 bytes on Linux; the socket of a run or of an agent adds up to 14 characters.
const MAX_SOCKET_PATH = 87;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

export class SocketPathTooLong extends Error {}

// The socket path of this process in the state folder; sockets of processes that are gone are removed. A temporary
// folder elsewhere could be visible in the sandbox, so a state folder whose path is too long is refused.
export function gateProxySocketPath(stateDir: string, pid: number = process.pid): string {
  const dir = join(stateDir, "net");
  const path = join(dir, `gate-net-${pid}.sock`);
  if (path.length > MAX_SOCKET_PATH) {
    throw new SocketPathTooLong(
      `the socket of the gate proxy, ${path}, is ${path.length} characters long and Unix sockets allow ${MAX_SOCKET_PATH} here; use a shorter BRT_STATE_DIR, or BRT_SANDBOX_NET=host`,
    );
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dir)) {
    const match = SOCKET_NAME.exec(name);
    if (match && Number(match[1]) !== pid && !alive(Number(match[1]))) rmSync(join(dir, name), { force: true });
  }
  return path;
}

// Connections through the gate proxy for the whole worker: what each run slot may have, at least 512.
export const gateProxyLimit = (capacity: number): number => Math.max(512, MAX_CONNECTIONS_PER_RUN * capacity);

// The gate proxy does not use a proxy of the runner's own environment.
export function upstreamProxyNote(env: NodeJS.ProcessEnv): string | null {
  const names = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"].filter((name) => (env[name] ?? "") !== "");
  if (names.length === 0) return null;
  return `the runner has ${names.join(", ")} set, but the gate proxy connects directly and does not use it; if setup and gates need that proxy, set BRT_SANDBOX_NET=host (gates then reach the worker's loopback services)`;
}
