import { describe, expect, it } from "vitest";
import { createFakeDriver, FIXTURES, loadFixture, RESUMED, RESUME_FAILED, type DriverMessage, type FakeDriver } from "@brt/testkit";
import { hub, implementStart, logs, makeRunner, ofType, ticketStart, useTicketFixture } from "../testing/ticket-test-support.ts";
import { waitFor } from "../testing/test-support.ts";

useTicketFixture();

const recording = loadFixture(FIXTURES.toolUse);
const total = Number(recording.find((m) => m.type === "result")?.total_cost_usd);
const resume = (session_id: string) => ({ ...implementStart, resume: { session_id, prompt: "Fix the finding." } });

// The first session, and then a second one that goes on with it; `first` is what the second driver says before its messages.
async function twoRounds(first: DriverMessage[] = [], known = true): Promise<{ fake: FakeDriver; earlier: string; later: string }> {
  const { fake } = makeRunner(createFakeDriver({ messages: recording, distinctSessionIds: true, perSession: [recording, [...first, ...recording]] }));
  await hub.command("c1", ticketStart("r1"));
  await hub.command("c2", implementStart);
  await waitFor(() => ofType("r1", "turn.ended").length === 1);
  const earlier = hub.events("r1").find((e) => e.event.type === "session.started")?.session_id as string;
  await hub.command("c3", { type: "session.end", run_id: "r1", session_id: earlier });
  await hub.command("c4", resume(known ? earlier : "11111111-2222-4333-8444-555555555555"));
  await waitFor(() => ofType("r1", "turn.ended").length === 2);
  return { fake, earlier, later: hub.events("r1").findLast((e) => e.event.type === "session.started")?.session_id as string };
}

const prompts = () => ofType("r1", "message.user").map((e) => e.text);

describe("a session that goes on with an earlier conversation", () => {
  it("gives the driver the earlier session and the short text, and counts only what it spends itself", async () => {
    const carried = { type: RESUMED, total_cost_usd: total / 4, modelUsage: {} };
    const { fake, earlier, later } = await twoRounds([carried]);
    expect(fake.started[1]?.resume).toEqual({ session_id: earlier, prompt: expect.stringContaining("Fix the finding.") });
    expect(prompts()[1]).toContain("Fix the finding.");
    expect(prompts()[1]).not.toContain("Fix GH-12.");
    expect(later).not.toBe(earlier);
    const costs = hub.events("r1").flatMap((e) => (e.session_id === later && e.event.type === "usage.updated" ? [e.event.usage.cost_usd_estimate] : []));
    expect(costs).toEqual([expect.closeTo(total * 0.75, 9)]);
    expect(ofType("r1", "turn.ended")[1]?.usage?.cost_usd_estimate).toBeCloseTo(total * 0.75, 9);
    expect(logs("r1")).toEqual([]);
  });

  it("says that the conversation could not be loaded, and shows the full instruction it then works on", async () => {
    // The totals came, then the model did not answer: nothing of them may be taken off the fresh session.
    const { later } = await twoRounds([
      { type: RESUMED, total_cost_usd: total / 4, modelUsage: {} },
      { type: RESUME_FAILED, reason: "No conversation found" },
    ]);
    expect(logs("r1")).toEqual([expect.stringContaining("could not be loaded (No conversation found)")]);
    expect(prompts()[1]).toContain("Fix GH-12.");
    expect(ofType("r1", "turn.ended")[1]?.usage?.cost_usd_estimate).toBeCloseTo(total, 9);
    expect(later).toBeTruthy();
  });

  it("resumes only an implement session of the same run", async () => {
    const { fake } = await twoRounds([], false);
    expect(fake.started[1]?.resume).toBeUndefined();
    expect(prompts()[1]).toContain("Fix GH-12.");
    expect(logs("r1")).toEqual([expect.stringContaining("does not know it as a session of this run")]);
  });

  it("goes on from a planning session, for a new plan and for the build", async () => {
    const { fake } = makeRunner(createFakeDriver({ messages: recording, distinctSessionIds: true }));
    const planning = { ...implementStart, stage: "prepare" as const, read_only: true, plan: true as const };
    await hub.command("c1", ticketStart("r1"));
    await hub.command("c2", planning);
    await waitFor(() => ofType("r1", "turn.ended").length === 1);
    const earlier = hub.events("r1").find((e) => e.event.type === "session.started")?.session_id as string;
    await hub.command("c3", { type: "session.end", run_id: "r1", session_id: earlier });
    await hub.command("c4", { ...planning, resume: { session_id: earlier, prompt: "Again." } });
    await waitFor(() => ofType("r1", "turn.ended").length === 2);
    await hub.command("c5", resume(earlier));
    await waitFor(() => ofType("r1", "turn.ended").length === 3);
    expect(fake.started.map((s) => [s.resume?.session_id, s.workspace !== undefined])).toEqual([
      [undefined, false],
      [earlier, false],
      [earlier, true],
    ]);
  });

  it("marks the cost as not known when a result is below what was carried over", async () => {
    await twoRounds([{ type: RESUMED, total_cost_usd: total * 2, modelUsage: {} }]);
    const usage = ofType("r1", "usage.updated").at(-1)?.usage;
    expect(usage).toMatchObject({ cost_usd_estimate: 0, incomplete: true });
  });

  it("never resumes a review session: the review has to stay independent", async () => {
    const { fake } = makeRunner(createFakeDriver({ messages: recording, distinctSessionIds: true }));
    await hub.command("c1", ticketStart("r1"));
    await hub.command("c2", { ...implementStart, stage: "review", read_only: true });
    await waitFor(() => ofType("r1", "turn.ended").length === 1);
    const review = hub.events("r1").find((e) => e.event.type === "session.started")?.session_id as string;
    await hub.command("c3", resume(review));
    await waitFor(() => ofType("r1", "turn.ended").length === 2);
    expect(fake.started[1]?.resume).toBeUndefined();
    expect(logs("r1")).toEqual([expect.stringContaining("does not know it as a session of this run")]);
  });
});
