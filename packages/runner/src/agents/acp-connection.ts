import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { errorText } from "../runs/run-state.ts";
import { redactText } from "../session/redact.ts";

// JSON-RPC 2.0 over the standard streams of an agent, one message per line, as the Agent Client Protocol asks.

export const MAX_LINE_BYTES = 16 * 1024 * 1024;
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

export interface AcpHandlers {
  notification(method: string, params: Fields): void;
  // undefined: the client does not have this method.
  request(method: string, params: Fields): Fields | undefined;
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
  private readonly max: number;
  private readonly waiting = new Map<number, Waiting>();
  private nextId = 1;
  private parts: Buffer[] = [];
  private size = 0;
  private stderr = "";
  private failure: Error | null = null;

  constructor(child: ChildProcessWithoutNullStreams, title: string, handlers: AcpHandlers, maxLineBytes = MAX_LINE_BYTES) {
    this.child = child;
    this.title = title;
    this.handlers = handlers;
    this.max = maxLineBytes;
    child.stdout.on("data", (chunk: Buffer) => this.read(chunk));
    child.stderr.on("data", (chunk: Buffer) => (this.stderr = (this.stderr + chunk.toString("utf8")).slice(-MAX_STDERR)));
    // A write to an agent that is gone: its exit says more.
    child.stdin.on("error", () => undefined);
    child.on("error", (err) => this.fail(`${title} could not run: ${errorText(err)}`));
    const ended = (code: number | null, signal: NodeJS.Signals | null) => this.fail(`${title} ended unexpectedly (${signal === null ? `exit code ${code}` : `signal ${signal}`})${this.lastWords()}`);
    child.on("close", ended);
    child.on("exit", (code, signal) => void setTimeout(() => ended(code, signal), CLOSE_AFTER_EXIT_MS).unref());
    if (child.exitCode !== null || child.signalCode !== null) ended(child.exitCode, child.signalCode);
  }

  // ms: how long the answer may take. Without it the wait ends with the process.
  request(method: string, params: Fields, ms?: number): Promise<Fields> {
    if (this.failure !== null) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = ms === undefined ? undefined : setTimeout(() => this.fail(`${this.title} did not answer ${method} within ${ms / 1000} s${this.lastWords()}`), ms);
      this.waiting.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: Fields): void {
    this.write({ method, params });
  }

  fail(reason: string): void {
    if (this.failure !== null) return;
    this.failure = new Error(reason);
    this.parts = [];
    for (const { reject, timer } of this.waiting.values()) {
      clearTimeout(timer);
      reject(this.failure);
    }
    this.waiting.clear();
  }

  private lastWords(): string {
    const tail = redactText(this.stderr).trim().split("\n").slice(-5).join("\n");
    return tail === "" ? "" : `\n${tail}`;
  }

  private write(message: Fields): void {
    if (this.failure === null && this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  private read(chunk: Buffer): void {
    let rest = chunk;
    while (this.failure === null) {
      const end = rest.indexOf(10);
      const part = end < 0 ? rest : rest.subarray(0, end);
      this.size += part.length;
      if (this.size > this.max) return this.fail(`${this.title} sent a line of more than ${this.max} bytes`);
      if (part.length > 0) this.parts.push(part);
      if (end < 0) return;
      const line = Buffer.concat(this.parts).toString("utf8").trim();
      this.parts = [];
      this.size = 0;
      if (line !== "") this.take(line);
      rest = rest.subarray(end + 1);
    }
  }

  private take(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return this.fail(`${this.title} sent a line that is not JSON`);
    }
    if (message === null || typeof message !== "object" || Array.isArray(message)) return this.fail(`${this.title} sent a line that is not a JSON-RPC message`);
    const { id, method, params, result, error } = message as Fields;
    if (typeof method === "string") {
      if (id === undefined) return this.handlers.notification(method, fields(params));
      return this.answer(id, method, fields(params));
    }
    const waiting = typeof id === "number" ? this.waiting.get(id) : undefined;
    if (waiting === undefined) return;
    this.waiting.delete(id as number);
    clearTimeout(waiting.timer);
    if (error === undefined || error === null) return waiting.resolve(fields(result));
    const { code, message: text } = fields(error);
    waiting.reject(new AcpError(typeof code === "number" ? code : INTERNAL_ERROR, typeof text === "string" && text !== "" ? text : "no reason given"));
  }

  private answer(id: unknown, method: string, params: Fields): void {
    try {
      const result = this.handlers.request(method, params);
      this.write(result === undefined ? { id, error: { code: METHOD_NOT_FOUND, message: `${method} is not available here` } } : { id, result });
    } catch (err) {
      this.write({ id, error: { code: INTERNAL_ERROR, message: errorText(err) } });
    }
  }
}
