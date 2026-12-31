import { describe, expect, it } from "vitest";
import { InputQueue } from "./sdk-driver.ts";

describe("session input", () => {
  it("puts the uuid of a send on its user message, so the result can name it", async () => {
    const input = new InputQueue();
    input.push("first", "1b4e28ba-2fa1-11d2-883f-0016d3cca427");
    input.push("second");
    input.close();
    const sent = [];
    for await (const message of input) sent.push(message);
    expect(sent).toEqual([
      { type: "user", message: { role: "user", content: "first" }, parent_tool_use_id: null, uuid: "1b4e28ba-2fa1-11d2-883f-0016d3cca427" },
      { type: "user", message: { role: "user", content: "second" }, parent_tool_use_id: null },
    ]);
  });
});
