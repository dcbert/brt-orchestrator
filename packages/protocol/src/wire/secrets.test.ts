import { describe, expect, it } from "vitest";
import { redactTokens } from "./secrets.ts";

describe("redactTokens", () => {
  it("takes the whole of an MCP token with a hyphen where a shorter token shape would end", () => {
    const token = `brt_mcp_0123abcd_${"a".repeat(30)}-${"b".repeat(12)}`;
    expect(redactTokens(`the token is ${token}.`)).toBe("the token is [redacted].");
  });
});
