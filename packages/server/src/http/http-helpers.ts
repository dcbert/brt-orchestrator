import type { IncomingMessage, ServerResponse } from "node:http";
import { inspect } from "node:util";
import type { Duplex } from "node:stream";
import type { WebSocket } from "ws";
import type { ApiError } from "@brt/protocol";
import { z } from "zod";
import { HttpError } from "../http-error.ts";
import { serverLog } from "../log.ts";
import { LoginEndedError } from "../access/memory-actor.ts";
import { LooseningRemovalError, isDatabaseBusy } from "../store/store.ts";

const MAX_BODY = 1024 * 1024;

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

export const sendError = (res: ServerResponse, status: number, error: string): void => sendJson(res, status, { error } satisfies ApiError);

// `target` is what the client sent: "//" or "http://" is no URL, and new URL throws for it.
export function requestUrl(target: string | undefined): URL {
  try {
    return new URL(target ?? "/", "http://localhost");
  } catch {
    throw new HttpError(400, "the request target is not a valid URL");
  }
}

export function pathParts(pathname: string): string[] {
  try {
    return pathname.split("/").filter((part) => part !== "").map(decodeURIComponent);
  } catch {
    throw new HttpError(400, "the path has an invalid percent code");
  }
}

// The end of every request that failed. The client never gets the text of an unexpected error.
export function answerError(res: ServerResponse, error: unknown): void {
  const known = error instanceof HttpError || error instanceof LoginEndedError || error instanceof LooseningRemovalError;
  if (!known) serverLog("error", errorText(error));
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (error instanceof MethodNotAllowed) res.setHeader("allow", error.allow);
  if (error instanceof HttpError) return sendError(res, error.status, error.message);
  if (error instanceof LoginEndedError) return sendError(res, 401, error.message);
  if (error instanceof LooseningRemovalError) return sendJson(res, 409, { error: error.message, code: "project_guard" } satisfies ApiError);
  if (isDatabaseBusy(error)) return sendError(res, 503, "the database of the server is locked by another program, so the change may not be stored; look at the page again and retry in a few seconds");
  sendError(res, 500, "internal error");
}

// A request whose body was read before its route runs. The type keeps a route from waiting for a body itself, after
// the login was checked.
export type ApiRequest = IncomingMessage & { body: Buffer };

export async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    const cut = (): void => reject(new HttpError(400, "the connection closed before the whole body arrived"));
    // Not a loop over the request: leaving one closes the connection, often before the client has read the answer. The
    // rest of a body that is too large is read and dropped, until Node's time limit of a request.
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY) return void chunks.push(chunk);
      chunks.length = 0;
      reject(new HttpError(413, "body too large"));
    });
    req.on("end", resolve);
    req.on("error", cut);
    req.on("close", cut);
  });
  return Buffer.concat(chunks);
}

export function readJson(req: ApiRequest, required = false): unknown {
  if (req.body.length === 0) {
    if (required) throw new HttpError(400, "the request needs a JSON body");
    return {};
  }
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "content-type must be application/json");
  try {
    return JSON.parse(req.body.toString("utf8"));
  } catch {
    throw new HttpError(400, "body is not valid JSON");
  }
}

export function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.infer<S> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new HttpError(400, z.prettifyError(parsed.error));
  return parsed.data;
}

export const Cursor = z.coerce.number().int().nonnegative();

class MethodNotAllowed extends HttpError {
  readonly allow: string;
  constructor(allow: string) {
    super(405, "method not allowed");
    this.allow = allow;
  }
}

export function notAllowed(...methods: string[]): MethodNotAllowed {
  return new MethodNotAllowed(methods.join(", "));
}

export function noContent(res: ServerResponse, cookies: string[] = []): void {
  res.writeHead(204, cookies.length === 0 ? {} : { "set-cookie": cookies, "cache-control": "no-store" });
  res.end();
}

const UPGRADE_STATUS: Record<number, string> = { 400: "400 Bad Request", 401: "401 Unauthorized", 503: "503 Service Unavailable" };

export function upgradeError(error: unknown): string {
  if (error instanceof HttpError) return UPGRADE_STATUS[error.status] ?? "500 Internal Server Error";
  serverLog("error", `an upgrade failed: ${errorText(error)}`);
  return isDatabaseBusy(error) ? "503 Service Unavailable" : "500 Internal Server Error";
}

export function rejectUpgrade(socket: Duplex, status: string): void {
  // Otherwise a client that never closes its side keeps the socket open.
  socket.once("finish", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function wsSender<T>(ws: WebSocket): (frame: T) => boolean {
  return (frame) => {
    if (ws.readyState !== ws.OPEN) return false;
    ws.send(JSON.stringify(frame));
    return true;
  };
}

export const errorText = (error: unknown): string => (error instanceof Error ? (error.stack ?? error.message) : inspect(error));
