// The schedules of the mock server: one that works, one that a missing runner holds back.
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ScheduleInput, ScheduleReplace, type Schedule, type ScheduleHistoryEntry } from "@brt/protocol";

const at = (hours: number): string => new Date(Date.now() + hours * 3_600_000).toISOString();
// 02:00 in Rome in winter.
const night = (days: number): string => {
  const day = new Date(Date.now() + days * 86_400_000);
  day.setUTCHours(1, 0, 0, 0);
  return day.toISOString();
};
const ago = (hours: number, outcome: ScheduleHistoryEntry["outcome"], rest: Partial<ScheduleHistoryEntry> = {}): ScheduleHistoryEntry => ({ at: night(-hours), trigger: "time", outcome, runs: [], ...rest });

const histories = new Map<string, ScheduleHistoryEntry[]>([
  [
    "5c0d11aa",
    [
      ago(0, "started", { runs: [{ ticket: 214, run_id: "r-214" }, { ticket: 219, run_id: "r-219" }], reason: "the limit per day is reached: $10 of $12 count for today, and a run can cost $5" }),
      ago(1, "nothing_new"),
      ago(2, "failed", { reason: "machine a-raven could not list the tickets: gh is not logged in on this machine" }),
      ago(3, "missed", { reason: "the time was missed: the server was not running, or the clock of its machine jumped. It is not made up" }),
    ],
  ],
  ["3f7a90bc", [ago(0, "started", { runs: [{ ticket: 41, key: "BILL-41", run_id: "r-41" }, { ticket: 57, key: "BILL-57", run_id: "r-57" }] })]],
  ["9e2b40cd", [ago(1, "skipped", { reason: "no online machine with the repo web-shop takes new work" })]],
]);

const base = { rev: 1, checking: false, days: [1, 2, 3, 4, 5], time_zone: "Europe/Rome" };
const schedules: Schedule[] = [
  { ...base, id: "5c0d11aa", name: "nightly billing", repo: "billing", label: "brt", time: "02:00", cost_limit_usd: 5, max_runs: 3, daily_limit_usd: 12, enabled: true, next_at: night(1), spent_today_usd: 10, ...(process.env.MOCK_PLAN === "1" ? { plan: true, plans_waiting: [{ ticket: 51, run_id: "run-051" }] } : {}) },
  { ...base, id: "3f7a90bc", name: "Jira backlog", repo: "billing-api", label: "brt", time: "02:00", cost_limit_usd: 4, max_runs: 2, daily_limit_usd: 8, enabled: true, next_at: night(1), spent_today_usd: 0, tracker_check: { machine_id: "b-heron", at: at(-2), message: "the jira login works. Schedules of this worker cannot list tickets: twg cannot search the project BILL (TICKET_KEY of workflow.env). A run that you start by key still works" } },
  { ...base, id: "9e2b40cd", name: "shop bugs", repo: "web-shop", label: "bug", time: "22:30", cost_limit_usd: 3, max_runs: 2, daily_limit_usd: 9, enabled: false, spent_today_usd: 0, unavailable: "no online machine with the repo web-shop takes new work" },
];

export async function schedulesRoute(req: IncomingMessage, res: ServerResponse, path: string, body: () => Promise<unknown>, send: (res: ServerResponse, status: number, answer: unknown) => void): Promise<void> {
  const [, , , id, action] = path.split("/");
  const shown = (s: Schedule): Schedule => ({ ...s, last: histories.get(s.id)?.[0] });
  const found = schedules.find((s) => s.id === id);
  const none = (): void => {
    res.writeHead(204);
    res.end();
  };
  if (id === undefined) {
    if (req.method === "GET") return send(res, 200, { schedules: schedules.map(shown) });
    const parsed = ScheduleInput.safeParse(await body());
    if (!parsed.success) return send(res, 400, { error: parsed.error.issues[0]?.message });
    const made: Schedule = { ...parsed.data, id: randomBytes(4).toString("hex"), rev: 1, checking: false, spent_today_usd: 0, ...(parsed.data.enabled ? { next_at: at(10) } : {}) };
    schedules.push(made);
    return send(res, 201, made);
  }
  if (found === undefined) return send(res, 404, { error: "there is no schedule with this id" });
  if (action === "history") return send(res, 200, { entries: histories.get(found.id) ?? [] });
  if (action === "run") {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const entry: ScheduleHistoryEntry = { at: at(0), trigger: "run_now", outcome: "nothing_new", runs: [] };
    histories.set(found.id, [entry, ...(histories.get(found.id) ?? [])]);
    return send(res, 200, entry);
  }
  if (req.method === "DELETE") {
    schedules.splice(schedules.indexOf(found), 1);
    return none();
  }
  if (req.method === "PATCH") {
    found.enabled = (await body() as { enabled: boolean }).enabled;
    found.next_at = found.enabled ? at(10) : undefined;
    return send(res, 200, found);
  }
  const parsed = ScheduleReplace.safeParse(await body());
  if (!parsed.success) return send(res, 400, { error: parsed.error.issues[0]?.message });
  Object.assign(found, parsed.data, { rev: parsed.data.rev + 1 });
  return send(res, 200, found);
}
