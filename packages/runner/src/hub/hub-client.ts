import WebSocket from "ws";
import { HUB_PATH, PROTOCOL_VERSION, decodeServerFrame, type RunnerFrame, type ServerFrame } from "@brt/protocol";

const UNTRUSTED = new Set(["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_GET_ISSUER_CERT"]);

// Node reads NODE_EXTRA_CA_CERTS once at its start, so a line in runner.env comes too late.
export const certificateHint = (code: string | undefined): string =>
  code !== undefined && UNTRUSTED.has(code)
    ? ". This worker does not trust the certificate of the server. For a certificate authority of your company, start the runner with NODE_EXTRA_CA_CERTS=<file> in its environment (not in runner.env), or build it into the worker image: docs/guides/runner-image.md, \"A certificate of your company\""
    : "";

export interface HubClientOptions {
  server_url: string;
  token: string;
  hello: () => Extract<RunnerFrame, { type: "hello" }>;
  heartbeat: () => Extract<RunnerFrame, { type: "heartbeat" }>;
  onReady: () => void;
  onFrame: (frame: ServerFrame) => void;
  log: (level: "info" | "warn" | "error", message: string) => void;
  heartbeatMs?: number;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  authBackoffMinMs?: number;
  authBackoffMaxMs?: number;
}

export const AUTH_BACKOFF_MIN_MS = 10_000;
export const AUTH_BACKOFF_MAX_MS = 5 * 60_000;

// "auth": the hub refused this runner (token, machine id, disabled machine, protocol). Retrying soon will
// not help, so the runner waits up to 5 minutes. 4000 "replaced by a newer connection" and 4003 "no heartbeat"
// are not refusals.
export function closeClass(close: { status?: number; code?: number; reason?: string }): "auth" | "retry" {
  if (close.status !== undefined) return close.status === 401 || close.status === 403 ? "auth" : "retry";
  const code = close.code ?? 0;
  if (code < 4000 || code > 4099 || code === 4000 || code === 4003) return "retry";
  return /^replaced by|heartbeat/i.test(close.reason ?? "") ? "retry" : "auth";
}

// Dials out to the orchestrator and keeps trying forever. "ready" means the welcome arrived.
export class HubClient {
  private options: HubClientOptions;
  private socket: WebSocket | null = null;
  private ready = false;
  private serverCapabilities: readonly string[] = [];
  private stopped = false;
  private backoff: number;
  private authBackoff = 0;
  private authReason: string | null = null;
  private refusal: string | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(options: HubClientOptions) {
    this.options = options;
    this.backoff = options.backoffMinMs ?? 1000;
  }

  get isReady(): boolean {
    return this.ready;
  }

  // Whether the server of this connection said in its welcome that it knows the capability. A new connection asks again.
  serverSays(capability: string): boolean {
    return this.ready && this.serverCapabilities.includes(capability);
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  // Closes cleanly so frames already handed to the socket still reach the server.
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const socket = this.socket;
    if (socket && socket.readyState === WebSocket.OPEN) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        socket.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
        socket.close(1000);
      });
    }
    this.teardown();
  }

  // Connects again, so that the server gets a new hello. Nothing is lost: it is what a short break of the link does.
  greetAgain(why: string): void {
    if (!this.ready || this.socket === null) return;
    this.options.log("info", `${why}: connecting again to tell the server`);
    this.socket.close(1000);
  }

  send(frame: RunnerFrame): boolean {
    if (!this.ready || !this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(frame));
    return true;
  }

  private connect(): void {
    const url = `${this.options.server_url.replace(/\/$/, "")}${HUB_PATH}`;
    const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${this.options.token}` } });
    this.socket = socket;
    this.refusal = null;
    socket.on("unexpected-response", (_req, res) => {
      if (closeClass({ status: res.statusCode ?? 0 }) === "auth") this.refusal = `the hub answered HTTP ${res.statusCode} to the connection`;
      else this.options.log("warn", `hub answered HTTP ${res.statusCode} to the connection`);
      socket.terminate();
    });
    socket.on("open", () => {
      socket.send(JSON.stringify(this.options.hello()));
    });
    socket.on("message", (data) => {
      const decoded = decodeServerFrame(data.toString());
      if (!decoded.ok) {
        this.options.log("warn", `bad frame from server: ${decoded.error}`);
        return;
      }
      const frame = decoded.frame;
      if (frame.type === "welcome") {
        if (frame.protocol !== PROTOCOL_VERSION) {
          this.options.log("error", `server speaks protocol ${frame.protocol}, runner speaks ${PROTOCOL_VERSION}`);
          socket.close();
          return;
        }
        this.ready = true;
        this.serverCapabilities = frame.capabilities ?? [];
        this.backoff = this.options.backoffMinMs ?? 1000;
        this.authBackoff = 0;
        this.authReason = null;
        this.heartbeatTimer = setInterval(() => this.send(this.options.heartbeat()), this.options.heartbeatMs ?? 15_000);
        this.options.log("info", `connected to ${url}`);
        this.options.onReady();
        return;
      }
      if (this.ready) this.options.onFrame(frame);
    });
    socket.on("error", (err) => {
      if (this.refusal === null) this.options.log("warn", `hub connection error: ${err.message}${certificateHint((err as NodeJS.ErrnoException).code)}`);
    });
    socket.on("close", (code, reason) => {
      if (this.socket !== socket) return;
      const text = reason.toString();
      if (this.refusal === null && closeClass({ code, reason: text }) === "auth") this.refusal = `the hub closed the connection: ${code} ${text}`.trim();
      if (this.refusal === null && code >= 4000) this.options.log("warn", `the hub closed the connection: ${code} ${text}`.trim());
      this.teardown();
      if (!this.stopped) this.scheduleReconnect();
    });
  }

  private teardown(): void {
    this.ready = false;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
  }

  private scheduleReconnect(): void {
    if (this.refusal !== null) {
      const min = this.options.authBackoffMinMs ?? AUTH_BACKOFF_MIN_MS;
      const max = this.options.authBackoffMaxMs ?? AUTH_BACKOFF_MAX_MS;
      this.authBackoff = Math.min(Math.max(this.authBackoff * 2, min), max);
      // Logged once per new reason, so a runner left with a revoked token does not fill the journal.
      if (this.refusal !== this.authReason) {
        this.authReason = this.refusal;
        this.options.log("error", `${this.refusal}. Check BRT_RUNNER_TOKEN and BRT_MACHINE_ID. Retrying with a backoff of up to ${Math.round(max / 1000)} s`);
      }
      this.reconnectTimer = setTimeout(() => this.connect(), this.authBackoff);
      return;
    }
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, this.options.backoffMaxMs ?? 30_000);
    this.options.log("info", `reconnecting in ${delay} ms`);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }
}
