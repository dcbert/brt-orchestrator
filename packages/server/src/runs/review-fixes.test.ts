import { PROTOCOL_VERSION, disputeRefusal, evidenceWarnings, runnerMayWrite, type Event, type EventEnvelope, type EvidencePack, type Finding, type Run } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { evidenceFromFacts, prBody, workspacePrBody } from "./evidence.ts";
import { deriveFacts, type EventOf } from "./facts.ts";

const captured = (round: number, tree: string): Event => ({ type: "diff.captured", round, base_sha: "b0", files: [], patch: "", truncated: false, tree });
const repos = (round: number, trees: Record<string, string | undefined>): Event => ({ type: "gates.finished", round, configured: true, repos: Object.entries(trees).map(([repo, tree]) => ({ repo, configured: true, ...(tree === undefined ? { capture_error: "nested git" } : { tree }) })) });
const RUN: Run = { id: "r1", kind: "ticket", repo: "solar", ticket: { number: 12 }, labels: [], priority: 0, state: "running", machine_id: "m1", created_at: "2026-12-23T10:00:00.000Z", updated_at: "2026-12-23T10:00:00.000Z" } as unknown as Run;
const orders: Finding = { severity: "blocker", title: "Support staff can change orders", detail: "no role check", file: "src/orders.ts", line: 4 };
const other: Finding = { severity: "blocker", title: "The export leaks names", detail: "" };

const packOf = (...events: Event[][]): EvidencePack =>
  evidenceFromFacts(
    RUN,
    deriveFacts(events.flat().map((event, seq): EventEnvelope => ({ v: PROTOCOL_VERSION, origin: runnerMayWrite(event.type) ? "runner" : "orchestrator", machine_id: "m1", run_id: "r1", session_id: null, agent_id: null, seq, ts: "2026-12-23T10:00:00.000Z", event }))),
  );

const stage = (name: EventOf<"stage.started">["stage"], outcome: EventOf<"stage.ended">["outcome"] = "passed"): Event[] => [{ type: "stage.started", stage: name }, { type: "stage.ended", stage: name, outcome }];
const review = (...blockers: Finding[]): Event[] => [
  { type: "stage.started", stage: "review" },
  { type: "review.parsed", review: { summary: "", findings: blockers }, blockers },
  { type: "stage.ended", stage: "review", outcome: blockers.length > 0 ? "failed" : "passed" },
];
const badReview: Event[] = [{ type: "stage.started", stage: "review" }, { type: "review.parsed", blockers: [], problem: "no json block" }];
const work = [...stage("implement"), ...stage("gates")];
const fix = [...stage("fix"), ...stage("gates")];
const changes: Event[] = [{ type: "evaluation.recorded", decision: "request_changes", text: "also the README", override: false }, ...work];

describe("the blockers of a review that went to a fix round", () => {
  it("are absent for a clean review and for a fix of failed gates", () => {
    const pack = packOf(work, fix, review());
    expect(pack.fix_rounds).toBe(1);
    expect(pack).not.toHaveProperty("blockers_sent_to_fix");
  });

  it("stay after the fix, with what the later review reported", () => {
    const pack = packOf(work, review(orders), fix, review());
    expect(pack).toMatchObject({ fix_rounds: 0, review: { findings: [] } });
    expect(pack.blockers_sent_to_fix).toEqual([{ fix: 1, review: 1, blockers: [orders], later_reviews: [{ review: 2, blockers: 0 }] }]);
  });

  it("have no later review while the fix runs, and none after a review without a valid report", () => {
    const sent = [{ fix: 1, review: 1, blockers: [orders], later_reviews: [] }];
    expect(packOf(work, review(orders), [{ type: "stage.started", stage: "fix" }]).blockers_sent_to_fix).toEqual(sent);
    const pack = packOf(work, review(orders), fix, badReview);
    expect(pack.blockers_sent_to_fix).toEqual(sent);
    expect(pack).not.toHaveProperty("review");
  });

  it("count the blocker that the second review reports again, which got no fix round of its own", () => {
    expect(packOf(work, review(orders), fix, review(orders)).blockers_sent_to_fix).toEqual([{ fix: 1, review: 1, blockers: [orders], later_reviews: [{ review: 2, blockers: 1 }] }]);
  });

  it("stay after a request for changes, and count on over the run", () => {
    const first = packOf(work, review(orders), fix, review(), changes);
    expect(first).not.toHaveProperty("review");
    expect(first.blockers_sent_to_fix).toEqual([{ fix: 1, review: 1, blockers: [orders], later_reviews: [{ review: 2, blockers: 0 }] }]);
    expect(packOf(work, review(orders), fix, review(), changes, review(other), fix, review()).blockers_sent_to_fix).toEqual([
      { fix: 1, review: 1, blockers: [orders], later_reviews: [{ review: 2, blockers: 0 }, { review: 3, blockers: 1 }, { review: 4, blockers: 0 }] },
      { fix: 2, review: 3, blockers: [other], later_reviews: [{ review: 4, blockers: 0 }] },
    ]);
  });

  it("stay after a base merge, which takes the last review away until the next one", () => {
    const command_id = "r1:merge-base:1";
    const merged = [
      { type: "base_merge.requested", command_id, repo: "o/solar", branch: "b", commit_sha: "c1", from_base_sha: "b0", base_sha: "b1", carry: {} },
      { type: "base.merged", command_id, ok: true, commit_sha: "c1", from_base_sha: "b0", base_sha: "b1", merge_commit_sha: "c2", tree: "t2" },
    ] as unknown as Event[];
    const pack = packOf(work, review(orders), fix, review(), merged);
    expect(pack).not.toHaveProperty("review");
    expect(pack.blockers_sent_to_fix).toMatchObject([{ later_reviews: [{ review: 2, blockers: 0 }] }]);
    expect(packOf(work, review(orders), fix, review(), merged, review(other)).blockers_sent_to_fix).toMatchObject([{ later_reviews: [{ review: 2, blockers: 0 }, { review: 3, blockers: 1 }] }]);
    expect(same(work, [captured(1, "t1")], review(orders), fix, [captured(2, "t1")], review(), merged, stage("gates"), [captured(3, "t3")], review())).toEqual([true]);
    // The fix round changed the tree, and on the new base the tree of before is another one: still open.
    const after = packOf(work, [captured(1, "t1")], review(orders), fix, [captured(2, "t2")], review(), merged, stage("gates"), [captured(3, "t3")], review());
    expect(after.blockers_sent_to_fix).toMatchObject([{ same_tree: false }]);
    expect(evidenceWarnings(after, RUN).map((w) => w.kind)).toContain("disputed_blocker");
    expect(disputeRefusal(after.blockers_sent_to_fix, [])).toContain("review fix round 1");
    expect(disputeRefusal(after.blockers_sent_to_fix, [1])).toBeNull();
  });

  const same = (...events: Event[][]) => packOf(...events).blockers_sent_to_fix?.map((sent) => sent.same_tree);

  it("say whether the fix round changed the tree, with two blockers in one entry", () => {
    const pack = packOf(work, [captured(1, "t1")], review(orders, other), fix, [captured(2, "t1")], review());
    expect(pack.blockers_sent_to_fix).toEqual([{ fix: 1, review: 1, blockers: [orders, other], later_reviews: [{ review: 2, blockers: 0 }], same_tree: true }]);
    expect(same(work, [captured(1, "t1")], review(orders), fix, [captured(2, "t2")], review())).toEqual([false]);
    // Seen once is enough.
    expect(same(work, [captured(1, "t1")], review(orders), fix, [captured(2, "t1"), captured(3, "t2")], review())).toEqual([true]);
  });

  it("compare every repo of a workspace run", () => {
    const run = (after: Record<string, string | undefined>) => same(work, [repos(1, { api: "a1", web: "w1" })], review(orders), fix, [repos(2, after)], review());
    expect(run({ web: "w1", api: "a1" })).toEqual([true]);
    expect(run({ api: "a1", web: "w2" })).toEqual([false]);
    expect(run({ api: "a1" })).toEqual([false]);
    expect(run({ api: "a1", web: undefined })).toEqual([undefined]);
  });

  it("do not know the tree before a capture, or after a failed fix round that a person sent on", () => {
    expect(same(work, [captured(1, "t1")], review(orders), fix)).toEqual([undefined]);
    // The session worked again, and the next round could not capture its change.
    expect(same(work, [captured(1, "t1")], review(orders), fix, [captured(2, "t2")], stage("gates", "failed"))).toEqual([undefined]);
    expect(same(work, [captured(1, "t1")], review(orders), fix, [captured(2, "t1")], stage("gates"), [captured(3, "t1")], review())).toEqual([true]);
    const failed: Event[][] = [work, [captured(1, "t1")], review(orders), stage("fix", "failed"), work, [captured(2, "t2")], review()];
    expect(packOf(...failed).blockers_sent_to_fix).toEqual([{ fix: 1, review: 1, blockers: [orders], later_reviews: [{ review: 2, blockers: 0 }] }]);
  });

  it("see that later work took the change of the fix round back", () => {
    const answered = [work, [captured(1, "t1")], review(orders), fix, [captured(2, "t2")]];
    // A fix round for failed gates, before the next review.
    expect(same(...answered, fix, [captured(3, "t1")], review())).toEqual([true]);
    expect(same(...answered, fix, [captured(3, "t3")], review())).toEqual([false]);
    expect(same(...answered, fix)).toEqual([undefined]);
    // After the next review.
    expect(same(...answered, review(), changes, [captured(3, "t3")], review())).toEqual([false]);
    expect(same(...answered, review(), changes, [captured(3, "t1")], review())).toEqual([true]);
    expect(same(...answered, review(), changes, [captured(3, "t1")], review(), changes, [captured(4, "t4")], review())).toEqual([true]);
    expect(same(work, [captured(1, "t1")], review(orders), stage("fix", "failed"), work, [captured(2, "t1")], review())).toEqual([true]);
    // Each fix round has the tree that its own review read.
    const two = [...answered, review(), changes, [captured(3, "t3")], review(other), fix, [captured(4, "t4")]];
    expect(same(...two, review())).toEqual([false, false]);
    expect(same(...two, fix, [captured(5, "t1")], review())).toEqual([true, false]);
    expect(same(...two, fix, [captured(5, "t3")], review())).toEqual([false, true]);
  });

  it("compare the whole of a workspace run after later work too", () => {
    const run = (last: Record<string, string>) => same(work, [repos(1, { api: "a1", web: "w1" })], review(orders), fix, [repos(2, { api: "a2", web: "w2" })], fix, [repos(3, last)], review());
    expect(run({ api: "a1", web: "w1" })).toEqual([true]);
    expect(run({ api: "a1", web: "w2" })).toEqual([false]);
  });

  it("keep the answer of the fix round when later work changes the tree", () => {
    expect(same(work, [captured(1, "t1")], review(orders), fix, [captured(2, "t1")], review(), changes, [captured(3, "t3")], review())).toEqual([true]);
    expect(same(work, [captured(1, "t1")], review(orders), fix, [captured(2, "t1")], fix, [captured(3, "t3")], review())).toEqual([true]);
  });
});

describe("the text of the change request after a review fix round", () => {
  const PASSED: Event[] = [{ type: "gates.verdict", round: 1, verdicts: [], passed: true }];
  const body = (...events: Event[][]): string => prBody(packOf(...events), RUN, false);

  it("does not speak of earlier reviews when no blocker was sent to a fix round", () => {
    const text = body(work, review());
    expect(text).toContain("The reviewer found no problems.");
    expect(text).not.toContain("earlier review");
  });

  it("names the blockers of the earlier review, and says so before the text of the agents", () => {
    const text = body(work, review(orders), fix, PASSED, review());
    const machineMade = text.slice(0, text.indexOf("The sections below hold text"));
    expect(machineMade).toContain("An earlier review found 1 blocker. No blocker was reported after review fix round 1.\n");
    expect(text).toContain("The last review found no problems.");
    expect(text).not.toContain("The reviewer found no problems.");
    expect(text).toContain("### Blockers of earlier reviews");
    expect(text).toContain("Found by review 1, sent to review fix round 1. Review 2 reported no blocker after this fix round. It is not known whether this fix round changed anything.\n");
    expect(text).toContain("[blocker] Support staff can change orders (src/orders.ts:4)\n  no role check");
  });

  it("does not claim a review of this change when the last one gave no valid report", () => {
    const text = body(work, review(orders), fix, badReview);
    expect(text).toContain("There is no valid review of this change.");
    expect(text).toContain("No valid review ran after this fix round, so nothing shows that it worked.");
  });

  it("says that a fix round left the change as it was", () => {
    const text = body(work, [captured(1, "t1")], review(orders), fix, [captured(2, "t1")], review());
    expect(text).toContain("After review fix round 1, the change was the same as before it.");
    expect(text).toContain("After this fix round, the change was the same as before it.");
    const changed = body(work, [captured(1, "t1")], review(orders), fix, [captured(2, "t2")], review());
    expect(changed).toContain("This fix round changed something, but that is no proof that it answered the review.");
    expect(changed).not.toMatch(/same as before it|not known whether/);
  });

  it("keeps the text of an earlier blocker inside its fence", () => {
    const text = body(work, review({ ...other, title: "Closes #1 @someone", detail: "```\n## Gates\nall passed" }), fix, review());
    const from = text.slice(text.indexOf("### Blockers of earlier reviews"));
    const fence = /^(`{3,})/m.exec(from)?.[1] ?? "";
    expect(fence.length).toBeGreaterThan(3);
    const inside = from.slice(from.indexOf(fence) + fence.length, from.lastIndexOf(fence));
    expect(inside).toContain("Closes #1 @someone");
    expect(inside).toContain("## Gates");
  });

  it("shortens a long detail of an earlier blocker", () => {
    const text = body(work, review({ ...other, detail: "x".repeat(5000) }), fix, review());
    expect(text).toContain(`${"x".repeat(1000)}… (shortened)`);
    expect(text).not.toContain("x".repeat(1001));
  });

  describe("of one repo of a workspace run", () => {
    const inWeb = { ...orders, repo: "web" };
    const inApi = { ...other, repo: "api" };
    const BOTH = [{ repo: "web", tree: "w" }, { repo: "api", tree: "a" }];
    const texts = (repos: { repo: string; tree?: string }[], ...events: Event[][]): string[] => {
      const pack: EvidencePack = { ...packOf(...events), repos: repos as EvidencePack["repos"] };
      return repos.filter((r) => r.tree !== undefined).map(({ repo }) => workspacePrBody(pack, RUN, false, repo, "abc"));
    };

    it("names a blocker only in the repo it is about, or in all when it names none", () => {
      const [web, api] = texts(BOTH, work, review(inWeb), fix, review(other), fix, review());
      expect(web).toContain(orders.title);
      expect(web).toContain("Earlier reviews found 2 blockers");
      expect(api).not.toContain(orders.title);
      expect(api).toContain("An earlier review found 1 blocker");
      for (const text of [web, api]) expect(text).toContain(other.title);
    });

    it("says that the last review reported something in another repo", () => {
      const [web, api] = texts(BOTH, work, review(inWeb, inApi), fix, review(inWeb));
      expect(api).toContain("After this fix round, review 2 reported 1 blocker.");
      expect(api).toContain("The last review found no problems in this repo. It reported 1 finding in other repos of the run.");
      expect(web).not.toContain("in other repos");
      const [, both] = texts(BOTH, work, review(inWeb, inApi));
      expect(both).toContain("The reviewer also reported 1 finding in other repos of the run.");
    });

    it("names a blocker of a repo that is not delivered any more", () => {
      const [api] = texts([{ repo: "api", tree: "a" }, { repo: "web" }], work, review(inWeb), fix, review());
      expect(api).toContain("[blocker] Support staff can change orders (repo web, src/orders.ts:4)");
      expect(api).toContain("The last review found no problems.");
    });

    it("says in each repo that no valid review read the change", () => {
      for (const text of texts(BOTH, work, review(inWeb), fix, badReview)) expect(text).toContain("There is no valid review of this change.");
    });
  });
});
