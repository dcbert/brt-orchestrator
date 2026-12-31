import { describe, expect, it } from "vitest";
import { DeliveryStop, EarlierDelivery, changeRequestNumber, deliveryAttempt, deliveryCommandId } from "./earlier-delivery.ts";

const commit_sha = "a".repeat(40);

describe("the change request of an earlier delivery", () => {
  it.each([
    ["https://github.com/acme/solar/pull/7", 7],
    ["https://git.example.com/group/sub/repo/-/merge_requests/12", 12],
    ["https://github.com/acme/solar/pull/0", undefined],
    ["https://github.com/acme/solar/pull/7/files", undefined],
    ["https://github.com/acme/solar/issues/7", undefined],
    [undefined, undefined],
  ])("%s has the number %s", (url, number) => {
    expect(changeRequestNumber(url)).toBe(number);
    expect(EarlierDelivery.safeParse({ pr_url: url, commit_sha }).success).toBe(number !== undefined);
  });

  it("an answer keeps a code it does not know, and no free text as a code", () => {
    expect(DeliveryStop.parse({ code: "locked_by_owner", change_request: "locked" })).toEqual({ code: "locked_by_owner", change_request: "locked" });
    expect(DeliveryStop.safeParse({ code: "It was closed" }).success).toBe(false);
  });
});

it("reads the number of a delivery command back from its id, and from no other id", () => {
  expect(deliveryAttempt(deliveryCommandId("r1", 12))).toBe(12);
  for (const id of ["d1", "r1:deliver:", "r1:merge:1:2", "r1:deliver:1:x"]) expect(deliveryAttempt(id)).toBeUndefined();
});
