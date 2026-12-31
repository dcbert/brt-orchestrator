import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import { inCompose, isLoopbackHost } from "@brt/protocol";
import { BY_SERVER, type AccessWho } from "./access-log.ts";
import { serverLog } from "../log.ts";
import { hashToken } from "./machines.ts";
import type { Login, Store } from "../store/store.ts";

export type AuthOptions =
  | { mode: "off" }
  | {
      mode: "on";
      // From BRT_UI_TOKEN: the only valid shared token while it is set. It is never stored.
      uiToken?: string;
      // From BRT_METRICS_TOKEN: GET /metrics also accepts it as a bearer token.
      metricsToken?: string;
      // Behind a reverse proxy: take the client address from X-Forwarded-For and https from X-Forwarded-Proto.
      trustProxy?: boolean;
      // From BRT_TRUST_PROXY_FROM: with trustProxy, the proxy headers count only on a connection from one of these addresses.
      trustedProxies?: readonly string[];
    };

export const SESSION_COOKIE = "brt_session";
// Over https: a browser takes it only from this host, over https and for every path.
export const SECURE_COOKIE = `__Host-${SESSION_COOKIE}`;
export const LOGIN_MS = 30 * 86_400_000;
export const MAX_FAILURES = 10;
export const FAILURE_WINDOW_MS = 10 * 60_000;
export const BLOCK_MS = 10 * 60_000;
const MAX_TRACKED = 10_000;

export const newUiToken = (): string => `brt_ui_${randomBytes(32).toString("base64url")}`;

// Ends every shared login. Used by the `ui-token` command, also while a server runs on the same database.
export function rotateUiToken(store: Store, who: AccessWho = BY_SERVER): string {
  const token = newUiToken();
  store.replaceUiTokenHash(hashToken(token), who);
  return token;
}

const digest = (text: string): Buffer => Buffer.from(hashToken(text), "hex");

// The hash of the login of each cookie with this name; null for a value that no server made.
function cookieLogins(req: IncomingMessage, name: string): (string | null)[] {
  return (req.headers.cookie ?? "").split(";").flatMap((part) => {
    const at = part.indexOf("=");
    if (at <= 0 || part.slice(0, at).trim() !== name) return [];
    const value = part.slice(at + 1).trim();
    return [/^[\w-]{20,100}$/.test(value) ? hashToken(value) : null];
  });
}

const setCookie = (name: string, value: string, maxAgeS: number, secure: boolean): string =>
  `${name}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}`;

type Attempts = { count: number; sinceMs: number; blockedUntilMs: number };

export type LoginResult = { ok: true; cookies: string[] } | { ok: false; retryAfterS?: number };

const unmapAddress = (address: string): string => address.trim().replace(/^::ffff:(?=\d+\.)/i, "");

// Entries are single addresses or CIDR ranges, IPv4 or IPv6. A host name or a zone id is refused.
export function parseTrustedProxies(value: string): string[] {
  const entries = value.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
  for (const entry of entries) {
    const [address, prefix, ...rest] = entry.split("/");
    const family = (address ?? "").includes("%") ? 0 : isIP(address ?? "");
    const max = family === 4 ? 32 : 128;
    const prefixOk = prefix === undefined || (/^\d+$/.test(prefix) && Number(prefix) <= max);
    if (family === 0 || rest.length > 0 || !prefixOk) {
      throw new Error(`BRT_TRUST_PROXY_FROM has an entry that is not an IP address or a CIDR range: ${entry}`);
    }
  }
  return entries;
}

function proxyList(entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [address = "", prefix] = entry.split("/");
    const family = isIP(address) === 4 ? "ipv4" : "ipv6";
    if (prefix === undefined) list.addAddress(unmapAddress(address), family);
    else list.addSubnet(address, Number(prefix), family);
  }
  return list;
}

const MAX_PLAIN_HTTP_WARNINGS = 20;

export class Auth {
  readonly required: boolean;
  readonly #store: Store;
  readonly #envHash: Buffer | null;
  readonly #metricsHash: Buffer | null;
  readonly #trustProxy: boolean;
  readonly #trustedProxies: BlockList | null;
  readonly #now: () => number;
  readonly #attempts = new Map<string, Attempts>();
  // Apart from the logins: a session that goes on with an ended MCP token must not block the person's login.
  readonly #mcpAttempts = new Map<string, Attempts>();
  #failures = 0;
  readonly #plainHttpWarned = new Set<string>();

  // True only for an object made by this constructor; an object made from the prototype has no private fields.
  static isAuth(value: unknown): value is Auth {
    return typeof value === "object" && value !== null && #store in value;
  }

  constructor(store: Store, options: AuthOptions, now: () => number = () => Date.now()) {
    this.#store = store;
    this.required = options.mode === "on";
    this.#envHash = options.mode === "on" && options.uiToken !== undefined ? digest(options.uiToken) : null;
    this.#metricsHash = options.mode === "on" && options.metricsToken !== undefined ? digest(options.metricsToken) : null;
    this.#trustProxy = options.mode === "on" && options.trustProxy === true;
    this.#trustedProxies =
      options.mode === "on" && options.trustedProxies !== undefined && options.trustedProxies.length > 0
        ? proxyList(parseTrustedProxies(options.trustedProxies.join(",")))
        : null;
    this.#now = now;
  }

  get failures(): number {
    return this.#failures;
  }

  // Returns the token when it was just made: the caller shows it once.
  init(): string | null {
    if (!this.required) return null;
    this.#store.deleteExpiredLogins(this.#now());
    const made = this.#envHash === null && this.#store.getUiTokenHash() === undefined && this.#store.sharedLoginOn() ? rotateUiToken(this.#store) : null;
    const inUse = this.#envHash?.toString("hex") ?? this.#store.getUiTokenHash();
    if (inUse !== undefined && this.#store.getTokenInUse() !== inUse) this.#store.setTokenInUse(inUse);
    return made;
  }

  isLoggedIn(req: IncomingMessage): boolean {
    return !this.required || this.loginOf(req) !== null;
  }

  // The login a request counts with; null without a valid one.
  loginOf(req: IncomingMessage): Login | null {
    const hash = this.loginHash(req);
    const login = hash === null ? null : this.loginOfHash(hash);
    // Another program on this host name can read and set the old cookie. It counts here only so that the shared logins
    // from before the new name stay open.
    if (login?.user && this.#isHttps(req) && cookieLogins(req, SECURE_COOKIE).length === 0) return null;
    return login;
  }

  loginOfHash(hash: string): Login | null {
    return this.#store.loginOf(hash, this.#now(), this.#envHash?.toString("hex") ?? null);
  }

  // Seconds until the client address may try again, or null when it may try now.
  retryAfter(req: IncomingMessage): number | null {
    return this.#blockedFor(this.#attempts, req);
  }

  // The same limit for wrong MCP tokens.
  mcpRetryAfter(req: IncomingMessage): number | null {
    return this.#blockedFor(this.#mcpAttempts, req);
  }

  mcpFailed(req: IncomingMessage): void {
    this.#fail(this.#mcpAttempts, this.clientAddress(req));
  }

  #blockedFor(tracked: Map<string, Attempts>, req: IncomingMessage): number | null {
    const attempts = tracked.get(this.clientAddress(req));
    const left = attempts === undefined ? 0 : attempts.blockedUntilMs - this.#now();
    return left > 0 ? Math.ceil(left / 1000) : null;
  }

  login(req: IncomingMessage, token: string): LoginResult {
    if (!this.required) return { ok: true, cookies: [] };
    const retryAfterS = this.retryAfter(req);
    if (retryAfterS !== null) return { ok: false, retryAfterS };
    const presented = digest(token);
    const id = randomBytes(32).toString("base64url");
    // Only a token that matched takes the write lock. A command can end the token before the lock is there.
    const made =
      this.#ownerOf(presented) !== null &&
      this.#store.transaction(() => {
        const owner = this.#ownerOf(presented);
        if (owner === null) return false;
        const nowMs = this.#now();
        this.#store.deleteExpiredLogins(nowMs);
        this.#endLoginsOf(req);
        this.#store.insertLogin({ hash: hashToken(id), expiresMs: nowMs + LOGIN_MS, user: owner.user, tokenHash: presented.toString("hex") });
        return true;
      });
    if (!made) {
      this.#failures += 1;
      this.#fail(this.#attempts, this.clientAddress(req));
      return { ok: false };
    }
    // Only after a token that matched: somebody without one cannot use up the warnings.
    this.#warnPlainHttp(req);
    if (!this.#isHttps(req)) return { ok: true, cookies: [setCookie(SESSION_COOKIE, id, LOGIN_MS / 1000, false)] };
    return { ok: true, cookies: [setCookie(SECURE_COOKIE, id, LOGIN_MS / 1000, true), setCookie(SESSION_COOKIE, "", 0, true)] };
  }

  // Whose token this is now; null for a wrong, an old or a disabled one.
  #ownerOf(presented: Buffer): { user: string | null } | null {
    const user = this.#store.userOfToken(presented.toString("hex"));
    if (user !== undefined) return { user };
    const stored = this.#store.getUiTokenHash();
    const expected = this.#envHash ?? (stored === undefined ? null : Buffer.from(stored, "hex"));
    if (expected === null || expected.length !== presented.length || !timingSafeEqual(expected, presented)) return null;
    return this.#store.sharedLoginOn() ? { user: null } : null;
  }

  #endLoginsOf(req: IncomingMessage): void {
    for (const hash of [...cookieLogins(req, SECURE_COOKIE), ...cookieLogins(req, SESSION_COOKIE)]) if (hash !== null) this.#store.deleteLogin(hash);
  }

  // Returns the cookies that clear the browser's copies. A browser takes no __Host- cookie over plain HTTP.
  logout(req: IncomingMessage): string[] {
    this.#endLoginsOf(req);
    const secure = this.#isHttps(req);
    return (secure ? [SECURE_COOKIE, SESSION_COOKIE] : [SESSION_COOKIE]).map((name) => setCookie(name, "", 0, secure));
  }

  // The hash of the login of this request, so an open feed can be closed when the login ends. Over https the new
  // cookie wins, also when its login is not valid: another program on this host name can set the old one.
  loginHash(req: IncomingMessage): string | null {
    const secure = this.#isHttps(req) ? cookieLogins(req, SECURE_COOKIE) : [];
    return (secure.length > 0 ? secure : cookieLogins(req, SESSION_COOKIE))[0] ?? null;
  }

  #warnPlainHttp(req: IncomingMessage): void {
    if (this.#isHttps(req)) return;
    // Once per address: a first login of this machine must not use up the warning about a later one from another.
    const from = unmapAddress(this.clientAddress(req));
    if (isLoopbackHost(from) || this.#plainHttpWarned.has(from) || this.#plainHttpWarned.size >= MAX_PLAIN_HTTP_WARNINGS) return;
    this.#plainHttpWarned.add(from);
    const docker = inCompose(process.env) ? " A Docker install sees a browser of its own host under an address of the Docker network; such a login does not leave the machine." : "";
    serverLog("warn", `a login came over plain HTTP from an address that is not loopback. If it came from another machine, its token and its cookie can be read on the network: use TLS (a reverse proxy or Tailscale, with BRT_TRUST_PROXY=1).${docker} This warning comes once per address and start`);
    if (this.#plainHttpWarned.size === MAX_PLAIN_HTTP_WARNINGS) serverLog("warn", `${MAX_PLAIN_HTTP_WARNINGS} addresses logged in over plain HTTP; more of them are not logged until the next start`);
  }

  metricsTokenValid(token: string): boolean {
    if (this.#metricsHash === null) return false;
    return timingSafeEqual(this.#metricsHash, digest(token));
  }

  // The proxy appends the address it saw, so the last entry is the one it vouches for.
  clientAddress(req: IncomingMessage): string {
    if (this.#fromProxy(req)) {
      const forwarded = req.headers["x-forwarded-for"];
      const last = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? "")).split(",").at(-1)?.trim();
      if (last !== undefined && last !== "") return last;
    }
    return req.socket.remoteAddress ?? "unknown";
  }

  #fromProxy(req: IncomingMessage): boolean {
    if (!this.#trustProxy) return false;
    if (this.#trustedProxies === null) return true;
    const peer = req.socket.remoteAddress;
    if (peer === undefined) return false;
    const address = unmapAddress(peer);
    const family = isIP(address);
    return family !== 0 && this.#trustedProxies.check(address, family === 4 ? "ipv4" : "ipv6");
  }

  // True when BRT_TRUST_PROXY counts the proxy headers of this connection.
  trustsProxy(req: IncomingMessage): boolean {
    return this.#fromProxy(req);
  }

  // True when a trusted proxy says this connection arrived as https. The server itself speaks HTTP.
  isHttps(req: IncomingMessage): boolean {
    return this.#isHttps(req);
  }

  #isHttps(req: IncomingMessage): boolean {
    if (!this.#fromProxy(req)) return false;
    const proto = req.headers["x-forwarded-proto"];
    return (Array.isArray(proto) ? proto[0] : proto)?.split(",")[0]?.trim().toLowerCase() === "https";
  }

  #fail(tracked: Map<string, Attempts>, address: string): void {
    const nowMs = this.#now();
    let attempts = tracked.get(address);
    if (attempts === undefined || nowMs - attempts.sinceMs > FAILURE_WINDOW_MS) {
      tracked.delete(address);
      if (tracked.size >= MAX_TRACKED) this.#prune(tracked, nowMs);
      attempts = { count: 0, sinceMs: nowMs, blockedUntilMs: 0 };
      tracked.set(address, attempts);
    }
    attempts.count += 1;
    if (attempts.count >= MAX_FAILURES) attempts.blockedUntilMs = nowMs + BLOCK_MS;
  }

  #prune(tracked: Map<string, Attempts>, nowMs: number): void {
    for (const [address, attempts] of tracked) {
      if (nowMs - attempts.sinceMs > FAILURE_WINDOW_MS && attempts.blockedUntilMs <= nowMs) tracked.delete(address);
    }
    // Still full: forget the oldest entries (Map keeps insertion order).
    for (const address of tracked.keys()) {
      if (tracked.size < MAX_TRACKED) break;
      tracked.delete(address);
    }
  }

  get trackedAddresses(): number {
    return this.#attempts.size;
  }
}
