import { z } from "zod";
import { Id, MAX_LOOKUP_REPO, ScheduleLabel, TicketKey, Timestamp } from "../models.ts";
import { MAX_COST_LIMIT_USD, PresetId, VERIFY_PRESET } from "../projects/presets.ts";
import { nameError, PROJECT_ID_PATTERN } from "../projects/projects.ts";
import { NOTIFICATION_REASON_MAX } from "./api.ts";

// A schedule starts ticket runs by itself at set times. A person approves every run it starts.

export const SCHEDULE_LIMITS = {
  schedules: 20,
  name: 60,
  runsPerTime: 10,
  timeZone: 64,
  // Lines of history a schedule keeps, and how many a page asks for.
  historyKept: 200,
  historyShown: 20,
  reason: 500,
  // A time that is noticed later than this is missed: it is not made up.
  graceMs: 10 * 60_000,
} as const;

export function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

// Why a Jira tracker cannot look for this label, or null. The label goes into a query between quotes, and Jira has no
// label with a space; refusing the quote and the backslash leaves nothing that could end the text.
export function jiraLabelProblem(label: string): string | null {
  return /[\s"'\\]|\p{C}/u.test(label) ? "a label of a Jira ticket has no space, quote or backslash. Edit the schedule and give another label" : null;
}

const Amount = z.number().positive().max(MAX_COST_LIMIT_USD);

const fields = {
  // The name goes into messages: the rules of a project name.
  name: z
    .string()
    .trim()
    .max(SCHEDULE_LIMITS.name)
    .refine((name) => nameError("project", name, [], [], SCHEDULE_LIMITS.name) === null, "a name has at least one visible character and no control, bidi or zero-width character"),
  repo: z.string().min(1).max(MAX_LOOKUP_REPO),
  project: z.string().regex(PROJECT_ID_PATTERN).optional(),
  label: ScheduleLabel,
  // 1 is Monday, 7 is Sunday.
  days: z
    .array(z.number().int().min(1).max(7))
    .min(1)
    .max(7)
    .transform((days) => [...new Set(days)].sort((a, b) => a - b)),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "a time is HH:MM, from 00:00 to 23:59"),
  time_zone: z.string().max(SCHEDULE_LIMITS.timeZone).refine(isTimeZone, "not a time zone that this server knows, such as Europe/Rome or UTC"),
  preset: PresetId.optional(),
  // Every run of the schedule starts with a plan step, whatever its preset says. Absent: none, and on PUT the stored value.
  plan: z.boolean().optional(),
  cost_limit_usd: Amount,
  max_runs: z.number().int().min(1).max(SCHEDULE_LIMITS.runsPerTime),
  daily_limit_usd: Amount,
  enabled: z.boolean(),
};

const dailyFits = (s: { cost_limit_usd: number; daily_limit_usd: number }): boolean => s.daily_limit_usd >= s.cost_limit_usd;
const DAILY_REFUSAL = { message: "the limit per day must be at least the cost limit per run, or no run can start", path: ["daily_limit_usd"] };

const planFits = (s: { plan?: boolean | undefined; preset?: string | undefined }): boolean => s.plan !== true || s.preset !== VERIFY_PRESET.id;
const PLAN_REFUSAL = { message: "a verify-only run writes no code, so it has no plan step", path: ["plan"] };

export const ScheduleInput = z.strictObject(fields).refine(dailyFits, DAILY_REFUSAL).refine(planFits, PLAN_REFUSAL);
export type ScheduleInput = z.infer<typeof ScheduleInput>;

// PUT: rev is the one the form started from, so a stale page does not undo another change.
export const ScheduleReplace = z.strictObject({ ...fields, rev: z.number().int().positive() }).refine(dailyFits, DAILY_REFUSAL).refine(planFits, PLAN_REFUSAL);
export type ScheduleReplace = z.infer<typeof ScheduleReplace>;

export const ScheduleSwitch = z.strictObject({ enabled: z.boolean() });

export const ScheduleOutcome = z.enum(["checking", "started", "nothing_new", "skipped", "missed", "failed", "paused", "interrupted"]);
export type ScheduleOutcome = z.infer<typeof ScheduleOutcome>;

export const ScheduleHistoryEntry = z.object({
  at: Timestamp,
  // Absent for a pause by the server.
  trigger: z.enum(["time", "run_now"]).optional(),
  outcome: ScheduleOutcome,
  // In words of the server. It can quote an error of the runner or of the forge.
  reason: z.string().max(SCHEDULE_LIMITS.reason).optional(),
  // key: set for a ticket named by a key (PROJ-123); ticket is then its number part.
  runs: z.array(z.object({ ticket: z.number().int().positive(), key: TicketKey.optional(), run_id: Id })),
});
export type ScheduleHistoryEntry = z.infer<typeof ScheduleHistoryEntry>;

export const ScheduleHistory = z.object({ entries: z.array(ScheduleHistoryEntry) });

// What the server answers is not held to the rules of a save: a browser that does not know a zone, or a row stored by
// another version, must not hide the list.
export const Schedule = z.object({
  ...fields,
  name: z.string(),
  time_zone: z.string(),
  id: Id,
  rev: z.number().int().positive(),
  // Absent while it is off.
  next_at: Timestamp.optional(),
  // Counted against daily_limit_usd for the day of now in its time zone.
  spent_today_usd: z.number().nonnegative(),
  // Why it cannot look for tickets now.
  unavailable: z.string().optional(),
  // The last preflight of the Jira worker that would be asked found a problem of its tracker. It can be old, so it
  // holds nothing back.
  tracker_check: z.object({ machine_id: z.string(), at: Timestamp, message: z.string() }).optional(),
  // A check is at work.
  checking: z.boolean(),
  // Its runs whose plan waits for a person, oldest first.
  plans_waiting: z.array(z.object({ ticket: z.number().int().positive(), key: TicketKey.optional(), run_id: Id })).optional(),
  last: ScheduleHistoryEntry.optional(),
});
export type Schedule = z.infer<typeof Schedule>;

export const ScheduleList = z.object({ schedules: z.array(Schedule) });
export type ScheduleList = z.infer<typeof ScheduleList>;

// Sent to the webhook once when a schedule starts to be held back, not at every time.
export const ScheduleNotification = z.object({
  type: z.literal("schedule"),
  schedule: z.object({ id: Id, name: z.string() }),
  outcome: ScheduleOutcome,
  reason: z.string().max(NOTIFICATION_REASON_MAX),
  url: z.string().optional(),
});
export type ScheduleNotification = z.infer<typeof ScheduleNotification>;
