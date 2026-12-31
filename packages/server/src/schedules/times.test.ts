import { describe, expect, it } from "vitest";
import { dayIn, nextTime } from "./times.ts";

const EVERY = [1, 2, 3, 4, 5, 6, 7];
const next = (time: string, time_zone: string, after: string, days: number[] = EVERY): string => new Date(nextTime({ days, time, time_zone }, Date.parse(after))).toISOString();

// The first `count` times after `after`.
function row(time: string, zone: string, after: string, count: number): string[] {
  const times: string[] = [];
  for (let at = after; times.length < count; ) times.push((at = next(time, zone, at)));
  return times;
}

describe("the times of a schedule", () => {
  it("takes the wall clock time of the zone, only on the chosen days", () => {
    expect(next("02:00", "UTC", "2026-03-10T00:00:00Z")).toBe("2026-03-10T02:00:00.000Z");
    expect(next("02:00", "UTC", "2026-03-10T02:00:00Z")).toBe("2026-03-11T02:00:00.000Z");
    // 2026-03-10 is a Tuesday: the next Monday.
    expect(next("02:00", "UTC", "2026-03-10T00:00:00Z", [1])).toBe("2026-03-16T02:00:00.000Z");
    expect(next("00:30", "Asia/Tokyo", "2026-03-09T15:00:00Z", [2])).toBe("2026-03-09T15:30:00.000Z");
  });

  it("comes later on the day whose time the clock skips", () => {
    // Europe/Rome jumps from 02:00 to 03:00 on 2026-03-29.
    expect(row("02:30", "Europe/Rome", "2026-03-28T00:00:00Z", 3)).toEqual(["2026-03-28T01:30:00.000Z", "2026-03-29T01:30:00.000Z", "2026-03-30T00:30:00.000Z"]);
    expect(row("02:30", "America/New_York", "2026-03-08T00:00:00Z", 2)).toEqual(["2026-03-08T07:30:00.000Z", "2026-03-09T06:30:00.000Z"]);
  });

  it("takes the first of a time that the clock shows twice, and only once that day", () => {
    // Europe/Rome goes from 03:00 back to 02:00 on 2026-10-25: 02:30 is 00:30Z and again 01:30Z.
    expect(row("02:30", "Europe/Rome", "2026-10-24T01:00:00Z", 2)).toEqual(["2026-10-25T00:30:00.000Z", "2026-10-26T01:30:00.000Z"]);
    expect(next("02:30", "Europe/Rome", "2026-10-25T01:00:00Z")).toBe("2026-10-26T01:30:00.000Z");
  });

  it("names the day of the zone", () => {
    expect(dayIn(Date.parse("2026-03-10T23:30:00Z"), "Europe/Rome")).toBe("2026-03-11");
    expect(dayIn(Date.parse("2026-03-10T23:30:00Z"), "America/New_York")).toBe("2026-03-10");
  });
});
