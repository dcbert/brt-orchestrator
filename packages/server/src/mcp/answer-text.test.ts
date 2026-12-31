import { describe, expect, it } from "vitest";
import { cleanText } from "./answer-text.ts";

const TOKEN = `ghp_${"a1".repeat(18)}`;

describe("cleanText", () => {
  it("reads only the start of a long text, so a word of 1 MB costs nothing", () => {
    const before = performance.now();
    expect(cleanText("a".repeat(1_000_000), 100)).toBe("…");
    expect(cleanText(`hello ${"a".repeat(1_000_000)}`, 100)).toBe("hello…");
    expect(performance.now() - before).toBeLessThan(5000);
  });

  it("leaves no half of a credential where it cuts the long text", () => {
    // Blanks shrink to one, so the end of the first 8192 characters is inside what is shown.
    const pad = `a${" ".repeat(8170)}`;
    expect(cleanText(`${pad}${TOKEN} end`, 100)).toBe("a…");
    const key = `-----BEGIN PRIVATE KEY-----\n${"MIIEvQIBADANBg\n".repeat(800)}-----END PRIVATE KEY-----`;
    expect(cleanText(`before ${key}`, 100)).toBe("before…");
    expect(cleanText(`${key.slice(0, 40)}\n-----END PRIVATE KEY----- then ${key}`, 100)).toBe("[redacted] then…");
  });
});
