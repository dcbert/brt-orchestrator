// Requests and database states of the tests of users and their logins.

import type { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import type { WebSocket } from "ws";
import type { SessionInfo } from "@brt/protocol";
import { SESSION_COOKIE } from "../access/auth.ts";
import { hashToken } from "../access/machines.ts";
import { command, undo, type Printed } from "./process-test-support.ts";
import { api, connectFeed } from "./test-support.ts";

export const HTTPS = { "x-forwarded-proto": "https" };
export const PROXY = { BRT_TRUST_PROXY: "1" };
const day = 86_400_000;

export const userTokenOf = (printed: Printed): string => /brt_user_[\w-]+/.exec(printed.text)?.[0] ?? "";

export function addUser(env: NodeJS.ProcessEnv, id: string, name = id): string {
  const printed = command(env, "user", "add", id, name);
  expect(printed.code, printed.text).toBe(0);
  const token = userTokenOf(printed);
  expect(token).toMatch(/^brt_user_[\w-]{43}$/);
  expect(printed.text.split(token)).toHaveLength(2);
  return token;
}

type Target = { url: string };

// `command` blocks this process, so an idle connection may be closed by the server before the next request.
export const CLOSE = { connection: "close" };

export async function postLogin(server: Target, token: string, headers: Record<string, string> = {}): Promise<{ status: number; cookies: string[]; text: string }> {
  const res = await fetch(`${server.url}/api/login`, { method: "POST", headers: { ...CLOSE, "content-type": "application/json", ...headers }, body: JSON.stringify({ token }) });
  return { status: res.status, cookies: res.headers.getSetCookie(), text: await res.text() };
}

export async function loginAs(server: Target, token: string, headers: Record<string, string> = {}): Promise<string> {
  const { status, cookies } = await postLogin(server, token, headers);
  expect(status).toBe(204);
  return cookies[0]?.split(";")[0] ?? "";
}

export const statusWith = async (server: Target, cookie: string, headers: Record<string, string> = {}): Promise<number> => (await fetch(`${server.url}/api/runs`, { headers: { ...CLOSE, cookie, ...headers } })).status;
export const sessionOf = async (server: Target, cookie: string): Promise<SessionInfo> => (await api<SessionInfo>(server.url, "GET", "/api/session", undefined, cookie)).body;

export async function feedOf(server: Target, cookie: string): Promise<{ ws: WebSocket; closed: Promise<number> }> {
  const { ws } = await connectFeed(server.url, cookie);
  undo.push(() => ws.terminate());
  return { ws, closed: new Promise((resolve) => ws.once("close", resolve)) };
}

export const loginRows = (db: DatabaseSync): unknown[] => db.prepare("SELECT * FROM logins").all();
export const hashOf = (cookie: string): string => hashToken(cookie.split("=")[1] ?? "");
export const cookieWith = (name: string, cookie: string): string => `${name}=${cookie.split("=")[1] ?? ""}`;

// The database as the version before users left it.
export function makeOld(db: DatabaseSync): void {
  db.exec("DROP TABLE users; CREATE TABLE old (hash TEXT PRIMARY KEY, expires_ms INTEGER NOT NULL); INSERT INTO old SELECT hash, expires_ms FROM logins; DROP TABLE logins; ALTER TABLE old RENAME TO logins;");
}

// What the older server does when somebody logs in.
export const oldLogin = (db: DatabaseSync, value: string): string => {
  db.prepare("INSERT INTO logins (hash, expires_ms) VALUES (?, ?)").run(hashToken(value), Date.now() + day);
  return `${SESSION_COOKIE}=${value}`;
};
