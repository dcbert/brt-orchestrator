import { afterEach, describe, expect, it, vi } from "vitest";
import { serverLog } from "./log.ts";

describe("serverLog", () => {
  afterEach(() => vi.useRealTimers());

  it("starts the line with the time, the level and the short run id", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    serverLog("warn", "dropped events", "1a2b3c4d-aaaa-bbbb-cccc-111122223333");
    expect(warn).toHaveBeenCalledWith("2026-12-15T10:00:00.000Z [warn] run=1a2b3c4d dropped events");
    warn.mockRestore();
  });
});
