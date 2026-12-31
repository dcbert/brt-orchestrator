import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import { MCP_PATH, MCP_TOKEN_PREFIX, remotePlaintextProblem } from "@brt/protocol";
import type { Auth } from "./auth.ts";
import { hashToken } from "./machines.ts";
import type { Store } from "../store/store.ts";
import type { McpTokenRow } from "../store/mcp-token-tables.ts";

// A request with a limited token is refused everywhere but on these paths, before any route sees it. A new route is
// refused until somebody adds it here.
export const MCP_TOKEN_PATHS: ReadonlySet<string> = new Set([MCP_PATH]);

export const carriesMcpToken = (req: IncomingMessage): boolean => req.headers.authorization?.includes(MCP_TOKEN_PREFIX) === true;

const SHAPE = new RegExp(`^${MCP_TOKEN_PREFIX}([0-9a-f]{8})_[A-Za-z0-9_-]{43}$`);

export function newMcpToken(): { id: string; token: string; hash: string } {
  const id = randomBytes(4).toString("hex");
  const token = `${MCP_TOKEN_PREFIX}${id}_${randomBytes(32).toString("base64url")}`;
  return { id, token, hash: hashToken(token) };
}

// The live token that this text is; null for a wrong, an ended one, and for one of a disabled user.
export function mcpTokenRow(store: Store, token: string): McpTokenRow | null {
  const id = SHAPE.exec(token)?.[1];
  const row = id === undefined ? undefined : store.liveMcpToken(id);
  if (row === undefined) return null;
  return timingSafeEqual(Buffer.from(row.hash, "hex"), Buffer.from(hashToken(token), "hex")) ? row : null;
}

const PRIVATE = new BlockList();
for (const [net, prefix] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["127.0.0.0", 8]] as const) PRIVATE.addSubnet(net, prefix, "ipv4");
PRIVATE.addAddress("::1", "ipv6");
PRIVATE.addSubnet("fc00::", 7, "ipv6");

const PROXY_HEADERS = new Set(["forwarded", "via", "x-real-ip", "x-client-ip", "x-original-forwarded-for", "cf-connecting-ip", "true-client-ip"]);
const forwarded = (req: IncomingMessage): boolean => Object.keys(req.headers).some((name) => PROXY_HEADERS.has(name) || name.startsWith("x-forwarded-"));

// The browser or client was told to reach this machine itself, as with a port that Docker publishes on 127.0.0.1: the
// server then sees the address of the Docker network. A proxy that adds its headers is not taken for that.
function ownMachine(req: IncomingMessage): boolean {
  if (forwarded(req) || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host ?? "")) return false;
  const peer = req.socket.remoteAddress?.replace(/^::ffff:(?=\d+\.)/i, "") ?? "";
  const family = isIP(peer);
  return family !== 0 && PRIVATE.check(peer, family === 4 ? "ipv4" : "ipv6");
}

// Why the token must not travel on this connection, or null. Stricter than for the sockets: BRT_ALLOW_INSECURE_WS does
// not count, and behind a proxy its client counts too.
export function mcpTransportProblem(auth: Auth, req: IncomingMessage): string | null {
  if (ownMachine(req)) return null;
  const https = auth.isHttps(req);
  // A proxy that is not trusted: its client may be anywhere.
  const hidden = forwarded(req) && !auth.trustsProxy(req);
  const problem = hidden ? "proxy" : (remotePlaintextProblem(req.socket.remoteAddress, https, false) ?? remotePlaintextProblem(auth.clientAddress(req), https, false));
  if (problem === null) return null;
  return "An MCP token goes only over TLS or to the machine itself: open BRT as http://localhost, or put the server behind a TLS proxy or Tailscale and set BRT_TRUST_PROXY=1.";
}
