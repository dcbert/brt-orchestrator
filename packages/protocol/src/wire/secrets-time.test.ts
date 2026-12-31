import { describe, expect, it } from "vitest";
import { redactTokens } from "./secrets.ts";

// One block repeated many times. A pattern that scans the text again from each block takes minutes on these, a linear
// one some ten milliseconds, so the limit is far from both.
const BLOCKS = ["a", "a.", "a-", "-eyJ", "-eyJaaaaaaaaa", "eyJ.", "-eyJaaaaaaaaaaaa.", "-xoxb-", "-sk-", "a://", "a://x:", "://x:x", "-----BEGIN PRIVATE KEY-----", "-----BEGIN ", "Bearer ", " "];
const SIZE = 400_000;

describe("redactTokens on a long hostile text", () => {
  it.each(BLOCKS)("takes time linear in a text of repeated %j", (block) => {
    const text = block.repeat(Math.ceil(SIZE / block.length));
    const before = performance.now();
    redactTokens(text);
    expect(performance.now() - before).toBeLessThan(5000);
  });

  it("redacts what it redacted before", () => {
    const key = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----";
    const jwt = `eyJ${"a".repeat(12)}.${"b".repeat(12)}.${"c".repeat(12)}`;
    expect(redactTokens(`x ${key} y ${key} -----BEGIN PRIVATE KEY----- z`)).toBe("x [redacted] y [redacted] -----BEGIN PRIVATE KEY----- z");
    expect(redactTokens(`${jwt} id-${jwt} git+ssh://me:hunter22@host/x 1https://a:b@c`)).toBe("[redacted] id-[redacted] git+ssh://[redacted]@host/x 1https://[redacted]@c");
    // A first part with "-eyJ" inside is taken from there: what stays is a piece of the header.
    expect(redactTokens(`eyJhbGci-eyJ${"d".repeat(12)}.${"b".repeat(12)}.${"c".repeat(12)}`)).toBe("eyJhbGci-[redacted]");
    // The header {"a":"ab>{"}: its "-eyJ9" is too short to be a start.
    expect(redactTokens(`eyJhIjoiYWI-eyJ9.${"b".repeat(12)}.${"c".repeat(12)}`)).toBe("[redacted]");
  });
});
