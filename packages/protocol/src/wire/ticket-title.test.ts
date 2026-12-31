import { describe, expect, it } from "vitest";
import { Event, MAX_TICKET_TITLE } from "./events.ts";

describe("the title of a ticket.fetched event", () => {
  it("is cut, not refused", () => {
    const event = Event.parse({ type: "ticket.fetched", repo: "a/b", number: 1, title: "t".repeat(100_000), body: "" });
    expect(event.type === "ticket.fetched" && event.title).toHaveLength(MAX_TICKET_TITLE);
  });
});
