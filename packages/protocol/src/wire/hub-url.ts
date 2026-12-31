import { isLoopbackHost } from "./loopback.ts";

export const ALLOW_INSECURE_WS = "BRT_ALLOW_INSECURE_WS";

// 1 allows a plaintext ws:// hub URL, and a feed or hub upgrade, whose other end is not loopback.
// Anything else that is set is a mistake: failing closed would look like the opt-in was ignored.
export function allowInsecureWs(value: string | undefined): boolean {
  if (value === undefined || value === "" || value === "0") return false;
  if (value === "1") return true;
  throw new Error(`${ALLOW_INSECURE_WS} must be 1 or 0 (got ${JSON.stringify(value)})`);
}

// null when the runner may dial this hub URL.
export function hubUrlProblem(url: string, allowInsecure: boolean): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `BRT_SERVER_URL must be a ws:// or wss:// URL (got ${JSON.stringify(url)})`;
  }
  if (parsed.protocol === "wss:") return null;
  if (parsed.protocol !== "ws:") return `BRT_SERVER_URL must be a ws:// or wss:// URL (got ${JSON.stringify(url)})`;
  if (isLoopbackHost(parsed.hostname) || allowInsecure) return null;
  return (
    `BRT_SERVER_URL is ws://${parsed.host}. A plaintext ws:// hub URL is refused when the host is not loopback ` +
    `(127.0.0.0/8, ::1 or localhost). Use wss://, or set ${ALLOW_INSECURE_WS}=1 to send the machine token in clear.`
  );
}

// Logged at start when the opt-in is on. null when it is off.
export function insecureWsNote(url: string, allowInsecure: boolean): string | null {
  if (!allowInsecure) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "ws:" && !isLoopbackHost(parsed.hostname)) {
      return `${ALLOW_INSECURE_WS}=1: this runner sends its machine token over plaintext ${parsed.protocol}//${parsed.host}. Prefer wss://.`;
    }
  } catch {
    // hubUrlProblem already refused a URL that does not parse.
  }
  return `${ALLOW_INSECURE_WS}=1 is set, so a plaintext ws:// hub URL for a host that is not loopback would be allowed. Prefer wss://.`;
}

export const INSECURE_SOCKET_NOTE =
  `${ALLOW_INSECURE_WS}=1: the feed and the runner hub accept plaintext WebSocket connections from clients that are not on loopback. ` +
  "The machine token, the login cookie and the live feed then travel in clear. Prefer TLS (a reverse proxy or Tailscale).";

// Logged when the process listens beyond loopback and the opt-in is off.
export function plaintextBindNote(bindHost: string, allowInsecure: boolean): string | null {
  if (allowInsecure || isLoopbackHost(bindHost)) return null;
  return (
    "plaintext feed and hub connections are accepted only from loopback clients. " +
    `A client elsewhere needs TLS (a reverse proxy or Tailscale, with BRT_TRUST_PROXY=1) or ${ALLOW_INSECURE_WS}=1.`
  );
}

// null when a WebSocket upgrade from this peer may proceed in clear.
// https is true only when a trusted proxy says the browser or runner used TLS.
export function remotePlaintextProblem(peer: string | undefined, https: boolean, allowInsecure: boolean): string | null {
  if (https || allowInsecure) return null;
  if (peer !== undefined && isLoopbackHost(peer)) return null;
  return (
    "plaintext WebSocket from a client that is not on loopback is refused. " +
    `Terminate TLS at a reverse proxy or with Tailscale and set BRT_TRUST_PROXY=1, or set ${ALLOW_INSECURE_WS}=1.`
  );
}

// What `enrol` tells a person to put in BRT_SERVER_URL. publicUrl: the public URL of the settings, which counts when it
// is https. The server itself has no TLS, so its own port is never the one of a wss:// address: only loopback gets it.
export function suggestedHubUrl(address: string, port: number, publicUrl?: string): string {
  if (publicUrl !== undefined && URL.canParse(publicUrl)) {
    const parsed = new URL(publicUrl);
    // The result goes into a command line, and a URL may have "$" or ";" in its host.
    if (parsed.protocol === "https:" && /^[\w.:[\]-]+$/.test(parsed.host)) return `wss://${parsed.host}`;
  }
  const host = address.startsWith("[") || address.startsWith("<") || !address.includes(":") ? address : `[${address}]`;
  return isLoopbackHost(address) ? `ws://${host}:${port}` : `wss://${host}`;
}
