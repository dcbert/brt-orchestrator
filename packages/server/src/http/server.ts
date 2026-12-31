import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { resolve } from "node:path";
import { WebSocketServer } from "ws";
import { remotePlaintextProblem, FEED_PATH, HUB_PATH, MCP_PATH, brtCommand, inCompose } from "@brt/protocol";
import { Auth, type AuthOptions } from "../access/auth.ts";
import { AutoDelivery } from "../delivery/auto-delivery.ts";
import { MAX_FEED_FRAME, watchFeeds } from "./feed-socket.ts";
import { HttpError } from "../http-error.ts";
import { sendError, requestUrl, answerError, readBody, upgradeError, rejectUpgrade, errorText } from "./http-helpers.ts";
import { attachRunner } from "./hub-socket.ts";
import { serverLog } from "../log.ts";
import { bearerToken } from "../access/machines.ts";
import { MCP_TOKEN_PATHS, carriesMcpToken } from "../access/mcp-tokens.ts";
import { MemoryUse } from "../memory/memory-stats.ts";
import { Memory } from "../memory/memory.ts";
import { METRICS_CONTENT_TYPE, renderMetrics } from "../orchestrator/metrics.ts";
import { Orchestrator, type Notifier, type ScheduleNotifier } from "../orchestrator/orchestrator.ts";
import { ProjectDelivery } from "../delivery/project-delivery.ts";
import { requireLogin } from "./request-login.ts";
import { handleApi } from "./routes.ts";
import { handleMcp } from "./routes-mcp.ts";
import { RunnerTraffic, type TrafficClock, type TrafficLimits } from "./runner-traffic.ts";
import { setSecurityHeaders } from "./security-headers.ts";
import { serveStatic, webBuild } from "./static-files.ts";
import { Store } from "../store/store.ts";
import { Schedules } from "../schedules/schedules.ts";

export { FEED_LOGIN_ENDED } from "./feed-socket.ts";

export type ServerOptions = {
  // Login for the web UI and the API. The runner hub does not use it.
  auth: AuthOptions;
  // Dev mode: a token shared by all runners. Without it only enrolled machines can connect.
  runnerToken?: string;
  dbPath?: string;
  host?: string;
  port?: number;
  webDist?: string;
  // Extra host names the browser may use to reach the server, for example a VPN name. localhost is always allowed.
  allowedHosts?: string[];
  // BRT_ALLOW_INSECURE_WS=1. Plaintext feed and hub upgrades from a client that is not on loopback.
  allowInsecureWs?: boolean;
  commandTimeoutMs?: number;
  heartbeatTimeoutMs?: number;
  heartbeatCheckMs?: number;
  // How often the server looks whether the logins of the open feeds still count.
  feedCheckMs?: number;
  // How often the token and the switch of every connected machine are compared with the database.
  machineCheckMs?: number;
  lostRunGraceMs?: number;
  capacityHoldMs?: number;
  preflightRunTimeoutMs?: number;
  // How long the server waits for a runner's answer about the protection of a default branch.
  protectionTimeoutMs?: number;
  helloTimeoutMs?: number;
  // How often the server asks runners for the state of delivered PRs.
  prPollMs?: number;
  // How often the server looks for terminal runs without events for a long time.
  terminalCheckMs?: number;
  // Sends a RunNotification to the webhook. Tests replace it.
  notify?: Notifier;
  // Sends a ScheduleNotification to the same webhook. Tests replace it.
  notifySchedule?: ScheduleNotifier;
  // BRT_AUTO_DELIVERY=off.
  autoDeliveryOff?: boolean;
  // BRT_AUTO_DELIVERY=on: the server acts on automatic decisions. Without both it only records them.
  autoDeliveryOn?: boolean;
  // The wait before the first merge command of an automatic delivery and between two of them.
  mergeGapMs?: number;
  mergeCheckMs?: number;
  // Tests set these: the limits of what a runner may send, and the clock they are counted with.
  trafficLimits?: Partial<TrafficLimits>;
  trafficClock?: TrafficClock;
  trafficCheckMs?: number;
  // How often the server looks for a schedule whose time has come.
  scheduleCheckMs?: number;
  // How long a schedule waits for a runner to list the tickets.
  ticketListTimeoutMs?: number;
  // Tests set it: the clock of the schedules.
  scheduleClock?: () => number;
};

export type RunningServer = {
  url: string;
  port: number;
  orchestrator: Orchestrator;
  schedules: Schedules;
  close(): Promise<void>;
};

const hostName = (host: string): string => host.toLowerCase().replace(/:\d+$/, "");

// A browser sends the page's Origin on every WebSocket and every cross-site request, and a Host the server
// can check. Without these two checks any web page the user opens could reach a server bound to localhost.
function requestProblem(req: IncomingMessage, allowedHosts: ReadonlySet<string>): string | null {
  const host = req.headers.host;
  if (host === undefined || !allowedHosts.has(hostName(host))) return "this host name is not allowed (see BRT_ALLOWED_HOSTS)";
  const origin = req.headers.origin;
  if (origin === undefined) return null;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return "bad Origin header";
  }
  return originHost.toLowerCase() === host.toLowerCase() ? null : "requests from another site are not allowed";
}

// Open without a login. Every other /api route needs one.
const OPEN_API = /^\/api\/(session|login|logout|health)\/?$/;

const MCP_TOKEN_REFUSAL = `an MCP token works only on POST ${MCP_PATH}`;

// The message says what to do; it needs no stack.
export class StartRefusedError extends Error {}

export async function createServer(options: ServerOptions): Promise<RunningServer> {
  if (options.runnerToken === "") throw new Error("runnerToken must not be empty");
  const store = new Store(options.dbPath ?? ":memory:");
  const orchestratorOptions: ConstructorParameters<typeof Orchestrator>[0] = { store };
  if (options.runnerToken !== undefined) orchestratorOptions.sharedToken = options.runnerToken;
  if (options.commandTimeoutMs !== undefined) orchestratorOptions.commandTimeoutMs = options.commandTimeoutMs;
  if (options.heartbeatTimeoutMs !== undefined) orchestratorOptions.heartbeatTimeoutMs = options.heartbeatTimeoutMs;
  if (options.lostRunGraceMs !== undefined) orchestratorOptions.lostRunGraceMs = options.lostRunGraceMs;
  if (options.capacityHoldMs !== undefined) orchestratorOptions.capacityHoldMs = options.capacityHoldMs;
  if (options.preflightRunTimeoutMs !== undefined) orchestratorOptions.preflightRunTimeoutMs = options.preflightRunTimeoutMs;
  if (options.protectionTimeoutMs !== undefined) orchestratorOptions.protectionTimeoutMs = options.protectionTimeoutMs;
  if (options.notify !== undefined) orchestratorOptions.notify = options.notify;
  if (options.notifySchedule !== undefined) orchestratorOptions.notifySchedule = options.notifySchedule;
  if (options.autoDeliveryOff === true) orchestratorOptions.autoDeliveryOff = true;
  if (options.autoDeliveryOn === true) orchestratorOptions.autoDeliveryOn = true;
  if (options.mergeGapMs !== undefined) orchestratorOptions.mergeGapMs = options.mergeGapMs;
  if (options.auth.mode === "off") {
    const users = store.listUsers().filter((user) => user.disabled_at === null);
    if (users.length > 0) {
      store.close();
      throw new StartRefusedError(
        `BRT_AUTH=off is not possible while there are users (${users.map((user) => user.id).join(", ")}): without a login everybody who reaches this server could use it without a name. Remove BRT_AUTH=off, or disable each user with: ${brtCommand("server", "user disable <id>", inCompose(process.env))}`,
      );
    }
  }
  const auth = new Auth(store, options.auth);
  if (auth.required) orchestratorOptions.loginRequired = true;
  const orchestrator = new Orchestrator(orchestratorOptions);
  const memory = new Memory(store, () => orchestrator.settings);
  orchestrator.setMemory(memory);
  const memoryUse = new MemoryUse(store, () => orchestrator.settings);
  const autoDelivery = new AutoDelivery(orchestrator, auth);
  const projectDelivery = new ProjectDelivery(orchestrator, auth);
  const schedules = new Schedules(orchestrator, {
    ...(options.scheduleClock === undefined ? {} : { now: options.scheduleClock }),
    ...(options.ticketListTimeoutMs === undefined ? {} : { listTimeoutMs: options.ticketListTimeoutMs }),
  });
  const firstToken = auth.init();
  if (firstToken !== null) {
    console.log(`login token for the web UI (shown only this once; the server keeps only a hash): ${firstToken}`);
  }
  const webRoot = options.webDist === undefined ? undefined : resolve(options.webDist);

  const bindHost = options.host ?? "127.0.0.1";
  const allowedHosts = new Set(
    ["localhost", "127.0.0.1", "[::1]", bindHost, ...(options.allowedHosts ?? [])].map((name) => name.toLowerCase()),
  );

  const hub = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  const feed = new WebSocketServer({ noServer: true, maxPayload: MAX_FEED_FRAME });

  let requestsOpen = 0;
  const traffic = new RunnerTraffic((id, shown) => orchestrator.setMachineTraffic(id, shown), options.trafficLimits, options.trafficClock, () => requestsOpen > 0);

  const metrics = (): string =>
    renderMetrics({
      runs: store.runCounts(),
      machines: orchestrator.machineStats(),
      events: store.lastCursor(),
      notificationsFailed: orchestrator.notificationsFailed,
      terminalSessionsRefused: orchestrator.terminalSessionsRefused,
      hubConnections: hub.clients.size,
      loginsFailed: auth.failures,
    });

  const answerApi = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    // Host and Origin first, then the login, then the route: a 401 says nothing about what exists.
    const problem = requestProblem(req, allowedHosts);
    if (problem !== null) throw new HttpError(403, problem);
    const open = OPEN_API.test(url.pathname);
    if (!open) requireLogin(auth, req);
    let body: Buffer = Buffer.alloc(0);
    if (req.method !== "GET" && req.method !== "HEAD") {
      body = await readBody(req);
      // The client decides how long the body takes. The login may have ended since the first check.
      if (!open) requireLogin(auth, req);
    }
    await handleApi(orchestrator, memory, memoryUse, autoDelivery, projectDelivery, schedules, auth, Object.assign(req, { body }), res, url);
  };

  const answer = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = requestUrl(req.url);
    // Before every route, also the open ones and also with BRT_AUTH=off.
    if (carriesMcpToken(req) && !MCP_TOKEN_PATHS.has(url.pathname)) return sendError(res, 403, MCP_TOKEN_REFUSAL);
    if (url.pathname === MCP_PATH) {
      const problem = requestProblem(req, allowedHosts);
      if (problem !== null) return sendError(res, 403, problem);
      return handleMcp(orchestrator, auth, req, res);
    }
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return answerApi(req, res, url);
    if (url.pathname === "/metrics") {
      // A scraper sends no browser headers; the Host and Origin checks guard the cookie path only.
      const bearer = bearerToken(req.headers.authorization);
      if (bearer !== null) {
        if (!auth.metricsTokenValid(bearer)) return sendError(res, 401, "wrong metrics token");
      } else {
        const problem = requestProblem(req, allowedHosts);
        if (problem !== null) return sendError(res, 403, problem);
        requireLogin(auth, req);
      }
      if (req.method !== "GET") return sendError(res, 405, "method not allowed");
      const text = metrics();
      res.writeHead(200, { "content-type": METRICS_CONTENT_TYPE, "content-length": Buffer.byteLength(text) });
      res.end(text);
      return;
    }
    if (webRoot !== undefined && (req.method === "GET" || req.method === "HEAD")) return serveStatic(webRoot, url.pathname, res);
    sendError(res, 404, "not found");
  };

  const http = createHttpServer((req, res) => {
    requestsOpen += 1;
    setSecurityHeaders(res);
    res.on("close", () => (requestsOpen -= 1));
    answer(req, res).catch((error: unknown) => answerError(res, error));
  });

  const helloTimeoutMs = options.helloTimeoutMs ?? 10_000;
  const checkFeedLogins = watchFeeds(feed, orchestrator, auth, () => (webRoot === undefined ? undefined : webBuild(webRoot)));

  const allowInsecureWs = options.allowInsecureWs === true;
  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const { pathname } = requestUrl(req.url);
    if (carriesMcpToken(req)) return rejectUpgrade(socket, "403 Forbidden");
    if (pathname === HUB_PATH || pathname === FEED_PATH) {
      const problem = remotePlaintextProblem(req.socket.remoteAddress, auth.isHttps(req), allowInsecureWs);
      // The machine token and the live feed would otherwise leave the machine in clear. The browser shows
      // nothing of a refused upgrade, so the reason is logged here.
      if (problem !== null) {
        serverLog("warn", `${problem} (${pathname} from ${req.socket.remoteAddress ?? "unknown"})`);
        return rejectUpgrade(socket, "403 Forbidden");
      }
    }
    if (pathname === HUB_PATH) {
      const auth = orchestrator.authenticateHub(req.headers.authorization);
      if (auth === 401) return rejectUpgrade(socket, "401 Unauthorized");
      if (auth === 403) return rejectUpgrade(socket, "403 Forbidden");
      hub.handleUpgrade(req, socket, head, (ws) => attachRunner(orchestrator, traffic, ws, auth, helloTimeoutMs));
    } else if (pathname === FEED_PATH) {
      if (requestProblem(req, allowedHosts) !== null) return rejectUpgrade(socket, "403 Forbidden");
      requireLogin(auth, req);
      feed.handleUpgrade(req, socket, head, (ws) => feed.emit("connection", ws, req));
    } else {
      rejectUpgrade(socket, "404 Not Found");
    }
  };
  http.on("upgrade", (req, socket, head) => {
    // Node removes its own listener from a socket it hands over; a client that resets it would end the server.
    socket.on("error", () => socket.destroy());
    try {
      upgrade(req, socket, head);
    } catch (error) {
      rejectUpgrade(socket, upgradeError(error));
    }
  });

  // An error in a timer, such as a locked database, must not end the server: the next turn tries again.
  const guarded = (what: string, act: () => void) => (): void => {
    try {
      act();
    } catch (error) {
      serverLog("error", `${what} failed: ${errorText(error)}`);
    }
  };
  // After a pause of the whole process its timers run before it reads the sockets, so the heartbeats that came in the
  // meantime are not seen yet. A late check leaves the decision to the next one, but never two times in a row. Both
  // clocks: the monotonic one stands still while the machine is suspended, and the heartbeats are judged by the other.
  const heartbeatCheckMs = options.heartbeatCheckMs ?? 5_000;
  const now = () => [performance.now(), Date.now()] as const;
  let checked = now();
  let skipped = false;
  const checkHeartbeats = guarded("the heartbeat check", () => {
    const [steady, wall] = now();
    const pausedMs = Math.max(steady - checked[0], wall - checked[1]) - heartbeatCheckMs;
    checked = [steady, wall];
    skipped = !skipped && pausedMs > heartbeatCheckMs;
    if (skipped) serverLog("warn", `the server did not run for ${Math.round(pausedMs / 1000)} s (a busy disk, a suspended machine or a changed clock), so the heartbeats of the machines are checked at the next turn`);
    else orchestrator.checkHeartbeats();
  });
  const watchdog = setInterval(checkHeartbeats, heartbeatCheckMs);
  watchdog.unref();
  const feedCheck = setInterval(guarded("the check of the logins of the feeds", checkFeedLogins), options.feedCheckMs ?? 5_000);
  feedCheck.unref();
  const machineCheck = setInterval(guarded("the check of the machine tokens and the disabled users", () => (orchestrator.checkMachineAccess(), orchestrator.checkClaims())), options.machineCheckMs ?? 5_000);
  machineCheck.unref();
  const trafficCheck = setInterval(guarded("the check of the runner traffic", () => traffic.check()), options.trafficCheckMs ?? 1_000);
  trafficCheck.unref();
  const terminalCheck = setInterval(guarded("the check of terminal runs", () => orchestrator.closeIdleTerminalRuns()), options.terminalCheckMs ?? 10 * 60_000);
  terminalCheck.unref();
  const prPoll = setInterval(guarded("the check of change requests", () => orchestrator.pollPrs()), options.prPollMs ?? 180_000);
  prPoll.unref();
  const mergeCheck = setInterval(guarded("the check of merges", () => orchestrator.checkMerges()), options.mergeCheckMs ?? 5_000);
  mergeCheck.unref();
  const scheduleCheck = setInterval(guarded("the check of the schedules", () => schedules.tick()), options.scheduleCheckMs ?? 15_000);
  scheduleCheck.unref();

  await new Promise<void>((resolveListen, reject) => {
    http.once("error", reject);
    http.listen(options.port ?? 0, bindHost, () => resolveListen());
  });
  // For example a connection that cannot be accepted because the process has too many open files.
  http.on("error", (error) => serverLog("error", `the HTTP server reported: ${errorText(error)}`));
  const { port, address, family } = http.address() as AddressInfo;
  const host = family === "IPv6" ? `[${address}]` : address;

  return {
    url: `http://${host}:${port}`,
    port,
    orchestrator,
    schedules,
    close: async () => {
      clearInterval(watchdog);
      clearInterval(feedCheck);
      clearInterval(machineCheck);
      clearInterval(prPoll);
      clearInterval(mergeCheck);
      clearInterval(scheduleCheck);
      schedules.close();
      clearInterval(terminalCheck);
      clearInterval(trafficCheck);
      traffic.close();
      orchestrator.close();
      for (const ws of feed.clients) ws.terminate();
      for (const ws of hub.clients) ws.terminate();
      const closed = new Promise<void>((done) => http.close(() => done()));
      http.closeAllConnections();
      await closed;
      store.close();
    },
  };
}
