import type { RunActivity } from "../../feed/store.ts";
import { activityOf } from "../../graph/activity.ts";
import type { ActivityClass } from "../../graph/model.ts";
import { relativeTime } from "../../format.ts";

export const NO_ACTIVITY = "No activity reported yet";
// A time is shown only from this age on, so a fresh line does not tick every second.
export const FRESH_MS = 60_000;

type Kind = Exclude<ActivityClass, "other">;
type Phase = "open" | "done" | "last";

// Present tense while the call is open, past tense once it ended, a neutral noun when its end is not known.
const WORDS: Record<Kind, Record<Phase, string>> = {
  edit: { open: "Editing", done: "Edited", last: "Last action: edit" },
  read: { open: "Reading", done: "Read", last: "Last action: read" },
  search: { open: "Searching", done: "Searched", last: "Last action: search" },
  shell: { open: "Running a command", done: "Ran a command", last: "Last action: command" },
  agent: { open: "Running a subagent", done: "Ran a subagent", last: "Last action: subagent" },
  web: { open: "Reading the web", done: "Read the web", last: "Last action: web" },
};
const NO_TARGET: Partial<Record<Kind, Record<Phase, string>>> = {
  edit: { open: "Editing a file", done: "Edited a file", last: "Last action: edit" },
  read: { open: "Reading files", done: "Read files", last: "Last action: read" },
};

export interface ActivityParts {
  // The words that always show.
  lead: string;
  // The file name: the only part that is cut when the line has no room.
  target?: string;
  // ", 10m" for an open call, ", 2m ago" for an ended one; always set while the feed is not live.
  tail?: string;
}

function minutes(ms: number): string {
  const m = Math.floor(ms / 60_000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

// stale: the feed is not live, so the page cannot say what the run does now; a time is always shown then.
export function activityParts(activity: RunActivity | undefined, now: number, stale = false): ActivityParts {
  if (!activity) return { lead: NO_ACTIVITY };
  const kind = activityOf(activity.tool);
  const phase: Phase = activity.end_unknown ? "last" : activity.ended_at !== undefined ? "done" : "open";
  const target = kind === "edit" || kind === "read" ? activity.target : undefined;
  let lead: string;
  if (kind === "other") lead = phase === "open" ? `Using ${activity.tool}` : phase === "done" ? `Used ${activity.tool}` : `Last action: ${activity.tool}`;
  else lead = (target === undefined ? NO_TARGET[kind] : undefined)?.[phase] ?? WORDS[kind][phase];
  const since = phase === "done" ? (activity.ended_at ?? activity.at) : activity.at;
  const age = now - Date.parse(since);
  let tail: string | undefined;
  if (phase === "open") tail = stale ? `, started ${relativeTime(since, now)}` : age >= FRESH_MS ? `, ${minutes(age)}` : undefined;
  else tail = stale || age >= FRESH_MS ? `, ${relativeTime(since, now)}` : undefined;
  return { lead, ...(target !== undefined ? { target } : {}), ...(tail !== undefined ? { tail } : {}) };
}

export function activityText(activity: RunActivity | undefined, now: number, stale = false): string {
  const p = activityParts(activity, now, stale);
  return `${p.lead}${p.target !== undefined ? ` ${p.target}` : ""}${p.tail ?? ""}`;
}
