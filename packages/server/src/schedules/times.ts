// The times of a schedule, in its time zone. A wall clock time that the zone skips (the clock jumps forward) means the
// moment it would have been, so it comes as much later as the clock jumped. A time that exists twice (the clock goes
// back) means the first one. So a schedule has at most one time per day.

const DAY_MS = 86_400_000;

const formats = new Map<string, Intl.DateTimeFormat>();

type Wall = { year: number; month: number; day: number; hour: number; minute: number; second: number };

function wallAt(ms: number, zone: string): Wall {
  let format = formats.get(zone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    formats.set(zone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(ms).map((part) => [part.type, Number(part.value)]));
  return parts as Wall;
}

// How far the zone is ahead of UTC at this moment.
function offsetAt(ms: number, zone: string): number {
  const w = wallAt(ms, zone);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - Math.floor(ms / 1000) * 1000;
}

// `wall` is the wall clock time written as if it were UTC.
function instantOf(wall: number, zone: string): number {
  const before = offsetAt(wall - DAY_MS, zone);
  const valid = [before, offsetAt(wall + DAY_MS, zone)].map((offset) => [offset, wall - offset] as const).filter(([offset, at]) => offsetAt(at, zone) === offset);
  return valid.length > 0 ? Math.min(...valid.map(([, at]) => at)) : wall - before;
}

// The first time of the schedule after `afterMs`. days: 1 is Monday, 7 is Sunday.
export function nextTime({ days, time, time_zone }: { days: readonly number[]; time: string; time_zone: string }, afterMs: number): number {
  const [hour = 0, minute = 0] = time.split(":").map(Number);
  const now = wallAt(afterMs, time_zone);
  const today = Date.UTC(now.year, now.month - 1, now.day);
  for (let i = -1; i <= 8; i++) {
    const date = today + i * DAY_MS;
    if (!days.includes(new Date(date).getUTCDay() || 7)) continue;
    const at = instantOf(date + (hour * 60 + minute) * 60_000, time_zone);
    if (at > afterMs) return at;
  }
  // Only for a zone that skips a whole day.
  return afterMs + 7 * DAY_MS;
}

// The calendar day of a moment in the zone, such as 2026-03-29.
export function dayIn(ms: number, zone: string): string {
  const w = wallAt(ms, zone);
  return `${w.year}-${String(w.month).padStart(2, "0")}-${String(w.day).padStart(2, "0")}`;
}
