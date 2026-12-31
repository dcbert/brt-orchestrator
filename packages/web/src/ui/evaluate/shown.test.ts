import { describe, expect, it } from "vitest";
import { visible } from "./shown.tsx";

describe("visible", () => {
  it.each(["\u3164", "\u115F", "\u034F", "\u2800", "\uFE00", "\u{E0100}", "\u{E0041}", "\u200D", "\u200B"])("shows %j as its code", (c) => {
    expect(visible(`a${c}b`)).toBe(`a\\u${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}b`);
  });

  it("leaves emoji and line breaks as they are", () => {
    const text = "ok \u2764\uFE0F \u{1F469}\u200D\u{1F4BB} \u{1F44D}\u{1F3FD} 1\uFE0F\u20E3 \u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}\n\tend";
    expect(visible(text)).toBe(text);
  });

  it("never lets a run of selectors through", () => {
    expect(visible("\u2764\uFE0F\uFE0F\uFE0F")).toBe("\u2764\uFE0F\\uFE0F\\uFE0F");
    expect(visible("a\uFE0F")).toBe("a\\uFE0F");
  });
});
