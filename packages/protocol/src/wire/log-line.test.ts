import { describe, expect, it } from "vitest";
import { LOG_MESSAGE_MAX, formatLogLine } from "./log-line.ts";

const now = new Date("2026-12-15T10:00:00.000Z");

describe("formatLogLine", () => {
  it("starts with the ISO time in UTC and the level", () => {
    expect(formatLogLine("info", "connected", undefined, now)).toBe("2026-12-15T10:00:00.000Z [info] connected");
  });

  it("adds the short run id when a run is known", () => {
    expect(formatLogLine("warn", "stalled", "1a2b3c4d-aaaa-bbbb-cccc-111122223333", now)).toBe(
      "2026-12-15T10:00:00.000Z [warn] run=1a2b3c4d stalled",
    );
  });

  it("writes one line of bounded length whatever text a caller quotes", () => {
    const forged = "https://evil.example/x\n2026-12-21T00:00:00.000Z [warn] FORGED server line\u001b[2J" + "A".repeat(5000);
    const line = formatLogLine("info", `run r1: ${forged}`, "r1\nx", now);
    for (const ch of ["\n", "\r", "\u001b"]) expect(line).not.toContain(ch);
    expect(line).toContain("\\u000a2026-12-21T00:00:00.000Z [warn] FORGED");
    expect(line).toContain(" ... (3");
  });

  it.each([
    ["DEL", "\u007f", "\\u007f"],
    ["a C1 control", "\u009b", "\\u009b"],
    ["the backslash", "\\", "\\u005c"],
    ["an arabic letter mark", "\u061c", "\\u061c"],
    ["a zero-width space", "\u200b", "\\u200b"],
    ["a left-to-right mark", "\u200e", "\\u200e"],
    ["a right-to-left mark", "\u200f", "\\u200f"],
    ["a word joiner", "\u2060", "\\u2060"],
    ["a line separator", "\u2028", "\\u2028"],
    ["a right-to-left override", "\u202e", "\\u202e"],
    ["a left-to-right isolate", "\u2066", "\\u2066"],
    ["a first strong isolate", "\u2068", "\\u2068"],
    ["a pop directional isolate", "\u2069", "\\u2069"],
    ["a byte order mark", "\ufeff", "\\ufeff"],
    ["a tag character", "\u{e0041}", "\\u{e0041}"],
    ["a lone surrogate", "\ud800", "\\ud800"],
  ])("escapes %s", (_name, raw, shown) => {
    expect(formatLogLine("warn", `a${raw}b`, undefined, now)).toBe(`2026-12-15T10:00:00.000Z [warn] a${shown}b`);
  });

  it("never reads a typed escape as an escaped character", () => {
    expect(formatLogLine("info", "\\u001b and \u001b", undefined, now)).toBe("2026-12-15T10:00:00.000Z [info] \\u005cu001b and \\u001b");
  });

  it("cuts on whole characters and keeps the escaped message within the bound", () => {
    const prefix = "2026-12-15T10:00:00.000Z [info] ";
    const esc = formatLogLine("info", "\u001b".repeat(3000), undefined, now);
    const message = esc.slice(prefix.length);
    const [kept = "", note = ""] = message.split(" ... (");
    expect(kept.length).toBeLessThanOrEqual(LOG_MESSAGE_MAX);
    expect(kept).toBe("\\u001b".repeat(LOG_MESSAGE_MAX / 6 | 0));
    expect(note).toBe(`${3000 - ((LOG_MESSAGE_MAX / 6) | 0)} more characters)`);
    const emoji = formatLogLine("info", "x".repeat(LOG_MESSAGE_MAX - 1) + "\u{1f600}" + "y", undefined, now).slice(prefix.length);
    expect(emoji).toBe(`${"x".repeat(LOG_MESSAGE_MAX - 1)} ... (2 more characters)`);
    expect(emoji).not.toMatch(/[\ud800-\udfff]/);
  });
});
