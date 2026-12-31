// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { readLegendOpen, storeLegendOpen } from "./legend.ts";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("scene legend", () => {
  it("is closed until the person opens it", () => {
    expect(readLegendOpen("k")).toBe(false);
    expect(readLegendOpen("k")).toBe(false);
  });

  it("stays as the person left it", () => {
    storeLegendOpen("k", true);
    expect(readLegendOpen("k")).toBe(true);
    storeLegendOpen("k", false);
    expect(readLegendOpen("k")).toBe(false);
  });

  it("is closed when storage is blocked", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readLegendOpen("k")).toBe(false);
  });
});
