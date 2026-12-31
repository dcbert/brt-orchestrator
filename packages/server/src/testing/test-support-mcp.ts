// A server with users, the login of one of them, and requests with an MCP token.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect } from "vitest";
import { MCP_PATH, type CreatedMcpToken } from "@brt/protocol";
import { addUser } from "../access/users.ts";
import { createServer, type RunningServer, type ServerOptions } from "../http/server.ts";
import { api, login } from "./test-support.ts";

const open: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
});

export const SHARED = "shared-login-token";

export type McpServer = { server: RunningServer; url: string; cookie: string; dir: string };

export async function mcpServer(options: Partial<ServerOptions> = {}): Promise<McpServer> {
  const dir = mkdtempSync(join(tmpdir(), "brt-mcp-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html>");
  const server = await createServer({ auth: { mode: "on", uiToken: SHARED }, dbPath: join(dir, "db.sqlite"), webDist: dir, ...options });
  open.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => server.close(),
  );
  const cookie = await userLogin(server, "ana", "Ana");
  return { server, url: server.url, cookie, dir };
}

export async function userLogin(server: RunningServer, id: string, name: string): Promise<string> {
  return login(server.url, addUser(server.orchestrator.store, id, name).token);
}

export async function makeToken(url: string, cookie: string, body: object = { name: "laptop" }): Promise<CreatedMcpToken> {
  const made = await api<CreatedMcpToken>(url, "POST", "/api/mcp-tokens", body, cookie);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body;
}

// The body of a JSON-RPC answer, as JSON.parse gives it.
type Json = ReturnType<typeof JSON.parse>;
export type Rpc = { status: number; headers: Headers; body: Json };

export async function rpc(url: string, token: string | null, message: unknown, headers: Record<string, string> = {}, method = "POST"): Promise<Rpc> {
  const res = await fetch(url + MCP_PATH, {
    method,
    headers: { connection: "close", "content-type": "application/json", accept: "application/json, text/event-stream", ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...headers },
    ...(method === "POST" ? { body: typeof message === "string" ? message : JSON.stringify(message) } : {}),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text === "" ? undefined : JSON.parse(text) };
}

export const ping = { jsonrpc: "2.0", id: 1, method: "ping" };

export async function callTool(url: string, token: string, name: string, args: object = {}): Promise<{ isError: boolean; text: string; data: Json }> {
  const answer = await rpc(url, token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  const { content, isError = false } = answer.body.result;
  const text: string = content[0].text;
  return { isError, text, data: isError ? undefined : JSON.parse(text) };
}
