// A server with a fake clock, the login of a user, and a fake runner that lists tickets.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect } from "vitest";
import { runnerCapabilities } from "../../../runner/src/runs/capabilities.ts";
import type { Run, RunnerFrame, Schedule, ScheduleHistoryEntry, ScheduleNotification, ServerFrame } from "@brt/protocol";
import { addUser } from "../access/users.ts";
import { createServer, type RunningServer, type ServerOptions } from "../http/server.ts";
import { api, connectRunner, login, type FakeRunner } from "./test-support.ts";

export const RUNNER_TOKEN = "runner-token";
export const LISTS = runnerCapabilities({ ticket: true, reads_keys: false, lists_tickets: true, workspace: false, preflight: false });

const open: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
});

export type Ask = Extract<ServerFrame, { type: "ticket.list" }>;

export type World = {
  server: RunningServer;
  url: string;
  cookie: string;
  dbPath: string;
  runner: FakeRunner;
  told: ScheduleNotification[];
  clock: { now: number };
};

export const DAILY = { name: "nightly", repo: "web-shop", label: "brt", days: [1, 2, 3, 4, 5, 6, 7], time: "02:00", time_zone: "UTC", cost_limit_usd: 5, max_runs: 2, daily_limit_usd: 100, enabled: true };

// 2026-03-10 is a Tuesday.
export const START = Date.parse("2026-03-10T00:00:00Z");

export async function world(options: Partial<ServerOptions> = {}, hello: Partial<Extract<RunnerFrame, { type: "hello" }>> = {}, clock = { now: START }): Promise<World> {
  let dbPath = options.dbPath;
  if (dbPath === undefined) {
    const dir = mkdtempSync(join(tmpdir(), "brt-schedules-"));
    open.push(() => rmSync(dir, { recursive: true, force: true }));
    dbPath = join(dir, "db.sqlite");
  }
  const told: ScheduleNotification[] = [];
  const server = await createServer({
    auth: { mode: "on", uiToken: "shared-login-token" },
    runnerToken: RUNNER_TOKEN,
    dbPath,
    scheduleClock: () => clock.now,
    scheduleCheckMs: 3_600_000,
    notifySchedule: async (_url, notification) => void told.push(notification),
    ...options,
  });
  let closed = false;
  const close = server.close;
  server.close = async () => {
    if (closed) return;
    closed = true;
    await close();
  };
  open.push(() => server.close());
  const users = server.orchestrator.store.listUsers();
  const cookie = await login(server.url, users.length === 0 ? addUser(server.orchestrator.store, "ana", "Ana").token : "shared-login-token");
  server.orchestrator.putSettings({ ...server.orchestrator.settings, webhook_url: "http://127.0.0.1:1/hook" });
  const runner = await connectRunner(server.url, RUNNER_TOKEN, { repos: ["web-shop"], capacity: 20, capabilities: LISTS, ...hello });
  return { server, url: server.url, cookie, dbPath, runner, told, clock };
}

export async function makeSchedule(w: World, over: object = {}): Promise<Schedule> {
  const made = await api<Schedule>(w.url, "POST", "/api/schedules", { ...DAILY, ...over }, w.cookie);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body;
}

export const nextAsk = async (w: World): Promise<Ask> => w.runner.frames.take((frame): frame is Ask => frame.type === "ticket.list") as Promise<Ask>;

export const issue = (number: number) => ({ number, url: `https://github.com/acme/web-shop/issues/${number}` });

export function answer(w: World, ask: Ask, numbers: number[], extra: object = {}): void {
  w.runner.send({ type: "ticket.list", list_id: ask.list_id, tickets: numbers.map(issue), ...extra });
}

// The timer comes, the runner answers with these tickets, and the check ends.
export async function fire(w: World, numbers: number[], at?: string): Promise<void> {
  if (at !== undefined) w.clock.now = Date.parse(at);
  w.server.schedules.tick();
  answer(w, await nextAsk(w), numbers);
  await w.server.schedules.settled();
}

export const history = async (w: World, id: string): Promise<ScheduleHistoryEntry[]> => (await api<{ entries: ScheduleHistoryEntry[] }>(w.url, "GET", `/api/schedules/${id}/history`, undefined, w.cookie)).body.entries;

export const runsByTicket = (w: World): Run[] => w.server.orchestrator.store.listRuns().sort((a, b) => (a.ticket?.number ?? 0) - (b.ticket?.number ?? 0));
export const tickets = (w: World): (number | undefined)[] => runsByTicket(w).map((run) => run.ticket?.number);
