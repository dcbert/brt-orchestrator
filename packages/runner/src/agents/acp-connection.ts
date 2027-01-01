import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { errorText } from "../runs/run-state.ts";
import { redactText } from "../session/redact.ts";

// JSON-RPC 2.0 over the standard streams of an agent, one message per line, as the Agent Client Protocol asks.

export const MAX_LINE_BYTES = 16 * 1024 * 1024;
// A process of an agent lives for one turn, so this is also the limit of a turn.
// A long honest turn sends its text in many small pieces, each with about 300 bytes around it.
export const MAX_RECEIVED_BYTES = 2 * 1024 * 1024 * 1024;
// Answers that the agent did not read.
const MAX_UNREAD_BYTES = 4 * 1024 * 1024;
const MAX_ID = 200;
const MAX_ERROR_TEXT = 2_000;
const MAX_STDERR = 4_000;
// A program that the agent left behind can hold its streams open after the agent is gone.
const CLOSE_AFTER_EXIT_MS = 1_000;
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;
export const AUTH_REQUIRED = -32000;

export type Fields = Record<string, unknown>;
export const fields = (value: unknown): Fields => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {});

// The agent answered a request with an error. Every other failure is a plain Error and ends the connection.
export class AcpError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

// Grok says only "Internal error" in the message, and in data what the service answered.
function errorReason(data: unknown, message: unknown): string {
  const { message: inner, http_status } = fields(data);
  const reason = typeof data === "string" ? data : typeof inner === "string" ? inner : "";
  const status = Number.isInteger(http_status) ? ` (HTTP status ${http_status as number})` : "";
  const text = redactText(reason.slice(0, 2 * MAX_ERROR_TEXT)).slice(0, MAX_ERROR_TEXT).trim();
  return text === "" || text === message ? status : `: ${text}${text.includes(String(http_status)) ? "" : status}`;
}

export interface AcpHandlers {
  notification(method: string, params: Fields): void;
  // undefined: the client does not have this method.
  request(method: string, params: Fields): Fields | undefined;
  // true: what was given has not been worked on yet. Nothing more is read until resume().
  behind?(): boolean;
}

export interface AcpLimits {
  line_bytes: number;
  received_bytes: number;
}

interface Waiting {
  resolve: (result: Fields) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | undefined;
}

export class AcpConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly handlers: AcpHandlers;
  private readonly title: string;
  private readonly limits: AcpLimits;
  private readonly waiting = new Map<number, Waiting>();
  private nextId = 1;
  private line = Buffer.alloc(0);
  private size = 0;
  private received = 0;
  private stderr = "";
  private failure: Error | null = null;

  constructor(child: ChildProcessWithoutNullStreams, title: string, handlers: AcpHandlers, limits: Partial<AcpLimits> = {}) {
    this.child = child;
    this.title = title;
    this.handlers = handlers;
    this.limits = { line_bytes: MAX_LINE_BYTES, received_bytes: MAX_RECEIVED_BYTES, ...limits };
    child.stdout.on("data", (chunk: Buffer) => this.guarded(() => {
      this.read(chunk);
      if (this.failure === null && this.handlers.behind?.() === true) child.stdout.pause();
    }));
    child.stderr.on("data", (chunk: Buffer) => this.guarded(() => (this.stderr = (this.stderr + chunk.subarray(-4 * MAX_STDERR).toString("utf8")).slice(-MAX_STDERR))));
    // A stream that breaks because the agent is gone: its exit says more.
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", () => undefined);
    child.on("error", (err) => this.fail(`${title} could not run: ${errorText(err)}`));
    const ended = (code: number | null, signal: NodeJS.Signals | null) =>
      this.guarded(() => this.fail(`${title} ended unexpectedly (${signal === null ? `exit code ${code}` : `signal ${signal}`})${this.lastWords()}`));
    child.on("close", ended);
    child.on("exit", (code, signal) => void setTimeout(() => ended(code, signal), CLOSE_AFTER_EXIT_MS).unref());
    if (child.exitCode !== null || child.signalCode !== null) ended(child.exitCode, child.signalCode);
  }

  // ms: how long the answer may take. Without it the wait ends with the process.
  request(method: string, params: Fields, ms?: number): Promise<Fields> {
    if (this.failure !== null) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = ms === undefined ? undefined : setTimeout(() => this.guarded(() => this.fail(`${this.title} did not answer ${method} within ${ms / 1000} s${this.lastWords()}`)), ms);
      this.waiting.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: Fields): void {
    this.write({ method, params });
  }

  resume(): void {
    if (this.child.stdout.isPaused()) this.child.stdout.resume();
  }

  fail(reason: string): void {
    if (this.failure !== null) return;
    this.failure = new Error(reason);
    // Read on and drop it: a full pipe would keep the agent from its end.
    this.resume();
    this.line = Buffer.alloc(0);
    for (const { reject, timer } of this.waiting.values()) {
      clearTimeout(timer);
      reject(this.failure);
    }
    this.waiting.clear();
  }

  // Every message is the word of a program that nobody trusts. An error that it causes ends this session; thrown out of a
  // listener it would end the whole runner.
  private guarded(work: () => void): void {
    try {
      work();
    } catch (err) {
      this.fail(`a message of ${this.title} could not be handled: ${errorText(err).slice(0, MAX_ERROR_TEXT)}`);
    }
  }

  private lastWords(): string {
    const tail = redactText(this.stderr).trim().split("\n").slice(-5).join("\n");
    return tail === "" ? "" : `\n${tail}`;
  }

  private write(message: Fields): void {
    if (this.failure === null && this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  private read(chunk: Buffer): void {
    this.received += chunk.length;
    if (this.received > this.limits.received_bytes) return this.fail(`${this.title} sent more than ${this.limits.received_bytes} bytes in one turn`);
    let rest = chunk;
    while (this.failure === null) {
      const end = rest.indexOf(10);
      const part = end < 0 ? rest : rest.subarray(0, end);
      if (this.size + part.length > this.limits.line_bytes) return this.fail(`${this.title} sent a line of more than ${this.limits.line_bytes} bytes`);
      this.keep(part);
      if (end < 0) return;
      const line = this.line.toString("utf8", 0, this.size).trim();
      if (this.line.length > 1024 * 1024) this.line = Buffer.alloc(0);
      this.size = 0;
      if (line !== "") this.take(line);
      rest = rest.subarray(end + 1);
    }
  }

  // One buffer that doubles: a list of the parts would grow without limit when they come byte by byte.
  private keep(part: Buffer): void {
    if (this.size + part.length > this.line.length) {
      const larger = Buffer.allocUnsafe(Math.max(64 * 1024, 2 * this.line.length, this.size + part.length));
      this.line.copy(larger, 0, 0, this.size);
      this.line = larger;
    }
    part.copy(this.line, this.size);
    this.size += part.length;
  }

  private take(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return this.fail(`${this.title} sent a line that is not JSON: ${JSON.stringify(redactText(line.slice(0, 1_000)).slice(0, 200))}${this.lastWords()}`);
    }
    if (message === null || typeof message !== "object" || Array.isArray(message)) return this.fail(`${this.title} sent a line that is not a JSON-RPC message`);
    const { id, method, params, result, error } = message as Fields;
    if (typeof method === "string") {
      if (id === undefined) return this.handlers.notification(method, fields(params));
      if (!(typeof id === "string" ? id.length <= MAX_ID : Number.isFinite(id))) return this.fail(`${this.title} sent a request with an id that is not valid`);
      return this.answer(id as string | number, method, fields(params));
    }
    const waiting = typeof id === "number" ? this.waiting.get(id) : undefined;
    if (waiting === undefined) return;
    this.waiting.delete(id as number);
    clearTimeout(waiting.timer);
    if (error === undefined || error === null) return waiting.resolve(fields(result));
    const { code, message: text, data } = fields(error);
    waiting.reject(new AcpError(typeof code === "number" ? code : INTERNAL_ERROR, `${typeof text === "string" && text !== "" ? text.slice(0, MAX_ERROR_TEXT) : "no reason given"}${errorReason(data, text)}`));
  }

  private answer(id: string | number, method: string, params: Fields): void {
    if (this.child.stdin.writableLength > MAX_UNREAD_BYTES) return this.fail(`${this.title} does not read the answers to its requests`);
    const result = this.handlers.request(method, params);
    this.write(result === undefined ? { id, error: { code: METHOD_NOT_FOUND, message: `${method.slice(0, 100)} is not available here` } } : { id, result });
  }
}
