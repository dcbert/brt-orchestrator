import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DECISION_VERSION, evidenceWarnings, type Command, type Event, type Run } from "@brt/protocol";
import { deriveFacts } from "../runs/facts.ts";
import type { OrchestratorOptions } from "../orchestrator/orchestrator.ts";
import { UNREAD_REVIEW_REFUSAL, stepPipeline } from "./pipeline.ts";
import { dirs, fence, gatesRound, Harness, IMPL, toDecision, turn, toReview } from "../testing/test-support-delivery.ts";
import { SHOP, allOn, shop, treeOf, wsDecision, wsGates } from "../testing/test-support-workspace.ts";

// A review that reported a blocker and decided nothing: its stage was skipped, stopped or lost before the report was used.

const ON = { loginRequired: true, autoDeliveryOn: true } satisfies Partial<OrchestratorOptions>;
const blocker = { severity: "blocker", title: "The flag is ignored", detail: "it is never read", file: "src/cli.ts", line: 4 };
const OPEN = "Blockers of an earlier review may still be open";
const UNREADABLE = "Done.\n\n```json\n{ \"summary\": \"cut";
const DONE = fence({ summary: "Done.", commit_subject: "add the dry-run flag", open_decisions: [] });
const report = (...findings: unknown[]) => fence({ summary: "Read.", findings });
const run = (h: Harness, id: string): Run => h.store.getRun(id) as Run;
const count = (h: Harness, type: string): number => h.commandTypes().filter((t) => t === type).length;
const entries = (h: Harness, id: string) => h.orchestrator.evidence(id).blockers_sent_to_fix;
const unused = (h: Harness, id: string) => h.events(id).filter((e): e is Extract<Event, { type: "review.parsed" }> => e.type === "review.parsed" && e.unused_review !== undefined);
const usage = (cost_usd_estimate: number): Event => ({ type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate } });
const say = (h: Harness, id: string, sid: string, text: string) => h.emit(id, { type: "message.assistant", text }, sid);
const endTurn = (h: Harness, id: string, sid: string, outcome: "success" | "interrupted" | "error" = "success") => h.emit(id, { type: "turn.ended", outcome } as Event, sid);
const closed = (h: Harness, id: string, sid: string) => h.emit(id, { type: "session.ended", outcome: "closed" }, sid);

function startReview(h: Harness, id: string, sid: string): void {
  h.take("session.start");
  h.emit(id, { type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk", stage: "review", read_only: true }, sid);
  h.emit(id, { type: "message.user", text: "Review it.", source: "orchestrator" }, sid);
}

function cleanReview(h: Harness, id: string, sid: string): void {
  startReview(h, id, sid);
  say(h, id, sid, report());
  endTurn(h, id, sid);
  h.take("session.end");
  closed(h, id, sid);
}

// The first decision waits for a person, because the repo is switched on only after it. Review 2 is at work at the end.
function reviewing(options: { path?: string; limit?: number } = {}): { h: Harness; id: string; restart: () => void } {
  const h = new Harness(options.path ?? ":memory:", ON);
  if (options.limit !== undefined) h.limits = { max_cost_usd: options.limit };
  const id = toDecision(h);
  h.switchOn();
  h.tree = (round) => (round >= 2 ? "tree2" : `tree${round}`);
  h.orchestrator.evaluate(id, { decision: "request_changes", text: "Also the README.", override: false });
  h.take("session.send");
  turn(h, id, IMPL, DONE);
  gatesRound(h, id, 2);
  startReview(h, id, "s-a");
  const restart = () => {
    h.restart();
    h.connect(["ticket", "merge", "change_request_check"]);
  };
  return { h, id, restart };
}

const onDisk = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "brt-tests-unused-"));
  dirs.push(dir);
  return join(dir, "db.sqlite");
};

// The implement session works on what the run sends it next, then the gates and a clean review.
function goOn(h: Harness, id: string, round = 3): void {
  let sid = IMPL;
  try {
    h.take("session.send");
  } catch {
    h.take("session.start");
    sid = "s-new";
    h.emit(id, { type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk", stage: "implement" }, sid);
  }
  turn(h, id, sid, DONE);
  gatesRound(h, id, round);
  cleanReview(h, id, `s-clean${round}`);
}

function asksAPerson(h: Harness, id: string, confirmed = [1]): void {
  expect(run(h, id).state).toBe("to_evaluate");
  expect(h.decisions(id).at(-1)).toMatchObject({ mode: "person", version: DECISION_VERSION });
  expect(reasonKinds(h, id)).toEqual([...confirmed.map(() => "disputed_blocker")]);
  const approve = { decision: "approve", tree: "tree2" } as const;
  for (const override of [false, true]) expect(() => h.orchestrator.evaluate(id, { ...approve, override })).toThrow(OPEN);
  expect(count(h, "run.deliver")).toBe(0);
  h.orchestrator.evaluate(id, { ...approve, override: false, confirmed_disputes: confirmed });
  expect(count(h, "run.deliver")).toBe(1);
}

// Each of these runs was sent on by a person, which holds it too; this is what else holds it.
const reasonKinds = (h: Harness, id: string) => h.decisions(id).at(-1)?.checks.flatMap((c) => c.reasons.map((r) => r.kind ?? r.code)).filter((kind) => kind !== "person_stepped_in");

const onlyThePersonHolds = (h: Harness, id: string): void => {
  expect(reasonKinds(h, id)).toEqual([]);
  expect(run(h, id).state).toBe("to_evaluate");
};

describe("a review that is skipped because the implement session worked", () => {
  function skipped(h: Harness, id: string, text: string): void {
    turn(h, id, IMPL, DONE);
    say(h, id, "s-a", text);
    endTurn(h, id, "s-a");
    h.take("session.end");
    closed(h, id, "s-a");
  }

  it("keeps its blocker, and a clean review after it does not deliver the run", () => {
    const { h, id } = reviewing();
    skipped(h, id, report(blocker, { ...blocker, severity: "minor", title: "A name" }));
    expect(unused(h, id)).toMatchObject([{ unused_review: 2, review: { findings: [{}, {}] }, blockers: [{ title: blocker.title }] }]);
    gatesRound(h, id, 3);
    cleanReview(h, id, "s-b");
    expect(entries(h, id)).toMatchObject([{ fix: 1, review: 2, not_sent: true, blockers: [{ title: blocker.title }], later_reviews: [{ review: 3, blockers: 0 }] }]);
    expect(evidenceWarnings(h.orchestrator.evidence(id), run(h, id)).map((w) => w.kind)).toEqual(["disputed_blocker"]);
    asksAPerson(h, id);
    const deliver = h.take("run.deliver").command as Extract<Command, { type: "run.deliver" }>;
    expect(deliver.pr_body).toContain("Review 2 found 1 blocker, and the run did not use it.");
    expect(deliver.pr_body).toContain("The human confirmed that the run did not use the report of review 2, and that a blocker in it may still be open.");
    expect(deliver.pr_body).not.toContain("fix round");
  });

  it("asks a person also after a restart", { timeout: 30_000 }, () => {
    const { h, id, restart } = reviewing({ path: onDisk() });
    skipped(h, id, report(blocker));
    restart();
    gatesRound(h, id, 3);
    cleanReview(h, id, "s-b");
    restart();
    expect(unused(h, id)).toHaveLength(1);
    asksAPerson(h, id);
  });

  it("does not count as clean when its report cannot be read", () => {
    for (const text of [UNREADABLE, "I found a blocker, see above."]) {
      const { h, id } = reviewing();
      skipped(h, id, text);
      expect(unused(h, id)).toMatchObject([{ blockers: [], problem: expect.any(String) }]);
      gatesRound(h, id, 3);
      cleanReview(h, id, "s-b");
      expect(entries(h, id)).toMatchObject([{ blockers: [], not_sent: true, unreadable: true }]);
      asksAPerson(h, id);
      expect((h.take("run.deliver").command as Extract<Command, { type: "run.deliver" }>).pr_body).toContain("Review 2 gave a report that could not be read, and the run did not use it.");
    }
  });

  it("stops nothing when it found no blocker", () => {
    const { h, id } = reviewing();
    skipped(h, id, report({ ...blocker, severity: "minor" }));
    expect(unused(h, id)).toMatchObject([{ unused_review: 2, blockers: [] }]);
    gatesRound(h, id, 3);
    cleanReview(h, id, "s-b");
    expect(entries(h, id)).toBeUndefined();
    onlyThePersonHolds(h, id);
  });

  it("is a later review for a blocker that went to a fix round before it, and keeps that round apart", () => {
    const { h, id } = reviewing();
    say(h, id, "s-a", report(blocker));
    endTurn(h, id, "s-a");
    closed(h, id, "s-a");
    h.take("session.send");
    turn(h, id, IMPL, DONE);
    gatesRound(h, id, 3);
    startReview(h, id, "s-b");
    turn(h, id, IMPL, DONE);
    say(h, id, "s-b", report({ ...blocker, title: "Another one" }));
    endTurn(h, id, "s-b");
    closed(h, id, "s-b");
    gatesRound(h, id, 4);
    cleanReview(h, id, "s-c");
    const [sent, dropped] = entries(h, id) ?? [];
    expect(sent).toMatchObject({ fix: 1, review: 2, same_tree: true, later_reviews: [{ review: 3, blockers: 1 }, { review: 4, blockers: 0 }] });
    expect(sent).not.toHaveProperty("not_sent");
    expect(dropped).toMatchObject({ fix: 2, review: 3, not_sent: true, later_reviews: [{ review: 4, blockers: 0 }] });
    expect(() => h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: "tree2", confirmed_disputes: [1] })).toThrow("the run did not use the report of review 3");
    asksAPerson(h, id, [1, 2]);
  });
});

describe("a review at which the run stops at its cost limit", () => {
  const raise = (h: Harness, id: string): void => {
    h.orchestrator.updateCostLimit(id, 50);
    goOn(h, id);
  };

  it.each(["success", "interrupted"] as const)("keeps its blocker when the turn ends with %s", (outcome) => {
    const { h, id } = reviewing({ limit: 5 });
    say(h, id, "s-a", report(blocker));
    h.emit(id, usage(6), "s-a");
    expect(run(h, id)).toMatchObject({ state: "needs_attention", cost_limit_reached: true });
    // Before the end of the turn, so an approval at once cannot miss it.
    expect(() => h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: "tree2" })).toThrow(OPEN);
    endTurn(h, id, "s-a", outcome);
    closed(h, id, "s-a");
    expect(unused(h, id)).toHaveLength(1);
    raise(h, id);
    asksAPerson(h, id);
  });

  it("keeps a blocker that is reported after the stop, also after a restart", { timeout: 30_000 }, () => {
    const { h, id, restart } = reviewing({ path: onDisk(), limit: 5 });
    h.emit(id, usage(6), "s-a");
    restart();
    say(h, id, "s-a", report(blocker));
    endTurn(h, id, "s-a");
    closed(h, id, "s-a");
    restart();
    raise(h, id);
    restart();
    asksAPerson(h, id);
  });

  it("keeps a blocker that arrives when the run works again", () => {
    const { h, id } = reviewing({ limit: 5 });
    h.emit(id, usage(6), "s-a");
    h.orchestrator.updateCostLimit(id, 50);
    say(h, id, "s-a", report(blocker));
    endTurn(h, id, "s-a");
    closed(h, id, "s-a");
    goOn(h, id);
    asksAPerson(h, id);
  });

  it("does not count as clean when it ended well and cannot be read", () => {
    const { h, id } = reviewing({ limit: 5 });
    h.emit(id, usage(6), "s-a");
    say(h, id, "s-a", UNREADABLE);
    endTurn(h, id, "s-a");
    closed(h, id, "s-a");
    raise(h, id);
    expect(entries(h, id)).toMatchObject([{ unreadable: true }]);
    asksAPerson(h, id);
  });

  it("stops nothing when the review was stopped before it reported anything", () => {
    const { h, id } = reviewing({ limit: 5 });
    say(h, id, "s-a", "I read the change now.");
    h.emit(id, usage(6), "s-a");
    endTurn(h, id, "s-a", "interrupted");
    closed(h, id, "s-a");
    raise(h, id);
    expect(unused(h, id)).toEqual([]);
    onlyThePersonHolds(h, id);
  });

  it("keeps the blocker of a review that was over while the implement session still worked", () => {
    const { h, id } = reviewing({ limit: 5 });
    h.emit(id, { type: "message.user", text: "more", source: "orchestrator" }, IMPL);
    say(h, id, "s-a", report(blocker));
    endTurn(h, id, "s-a");
    expect(unused(h, id)).toEqual([]);
    h.emit(id, usage(6), IMPL);
    expect(unused(h, id)).toHaveLength(1);
    endTurn(h, id, IMPL, "interrupted");
    raise(h, id);
    asksAPerson(h, id);
  });
});

describe("a review that ends in another way", () => {
  it.each(["interrupted", "error"] as const)("keeps its blocker when the turn ends with %s", (outcome) => {
    const { h, id } = reviewing();
    say(h, id, "s-a", report(blocker));
    endTurn(h, id, "s-a", outcome);
    closed(h, id, "s-a");
    expect(run(h, id).state).toBe("needs_attention");
    expect(entries(h, id)).toMatchObject([{ review: 2, not_sent: true }]);
    h.orchestrator.sendMessage(id, "Go on.");
    goOn(h, id);
    asksAPerson(h, id);
  });

  it("keeps its blocker when the session is lost before the end of the turn", { timeout: 30_000 }, () => {
    const { h, id, restart } = reviewing({ path: onDisk() });
    say(h, id, "s-a", report(blocker));
    expect(unused(h, id)).toEqual([]);
    restart();
    h.emit(id, { type: "session.ended", outcome: "error", reason: "crashed" }, "s-a");
    expect(run(h, id).state).toBe("needs_attention");
    h.orchestrator.sendMessage(id, "Go on.");
    goOn(h, id);
    asksAPerson(h, id);
  });

  describe.each(["live", "after a restart"])("well, but without a valid report in its last message (%s)", (how) => {
    it.each([
      ["a report with a blocker, then other words", [report(blocker), "All done."], { blockers: [{ title: blocker.title }] }],
      ["a report with a blocker, then words about it", [report(blocker), "I reported one blocker."], { blockers: [{ title: blocker.title }] }],
      ["a report with a blocker that is no valid JSON", [report(blocker).replace('"findings":', '"findings"')], { unreadable: true }],
      ["only prose", ["I read all of it. The flag is ignored."], { unreadable: true }],
      ["a clean report, then a blocker in prose", [report(), "Wait, there are two blockers."], { unreadable: true }],
    ] as const)("asks a person: %s", { timeout: 30_000 }, (_name, texts, entry) => {
      const { h, id, restart } = reviewing(how === "live" ? {} : { path: onDisk() });
      const maybeRestart = how === "live" ? () => {} : restart;
      for (const text of texts) say(h, id, "s-a", text);
      maybeRestart();
      endTurn(h, id, "s-a");
      closed(h, id, "s-a");
      expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the review gave no valid report") });
      expect(entries(h, id)).toMatchObject([{ review: 2, not_sent: true, ...entry }]);
      maybeRestart();
      h.orchestrator.sendMessage(id, "Go on.");
      goOn(h, id);
      maybeRestart();
      expect(unused(h, id)).toHaveLength(1);
      asksAPerson(h, id);
    });
  });

  it("without a question when its only valid report has no blocker", () => {
    const { h, id } = reviewing();
    for (const text of [report(), "All done."]) say(h, id, "s-a", text);
    endTurn(h, id, "s-a");
    closed(h, id, "s-a");
    h.orchestrator.sendMessage(id, "Go on.");
    goOn(h, id);
    onlyThePersonHolds(h, id);
  });

  it("asks when a review that was cut off named a blocker only in prose", () => {
    const { h, id } = reviewing({ limit: 5 });
    say(h, id, "s-a", "This is a blocker: the flag is ignored.");
    h.emit(id, usage(6), "s-a");
    endTurn(h, id, "s-a", "interrupted");
    closed(h, id, "s-a");
    h.orchestrator.updateCostLimit(id, 50);
    goOn(h, id);
    expect(entries(h, id)).toMatchObject([{ unreadable: true }]);
    asksAPerson(h, id);
  });

  it("is read once when nothing went wrong", () => {
    const { h, id } = reviewing();
    say(h, id, "s-a", report());
    endTurn(h, id, "s-a");
    closed(h, id, "s-a");
    expect(unused(h, id)).toEqual([]);
    onlyThePersonHolds(h, id);
  });

  it("ends for good when a person stops the run", () => {
    const { h, id } = reviewing();
    say(h, id, "s-a", report(blocker));
    h.orchestrator.stop(id);
    h.take("run.stop");
    expect(run(h, id).state).toBe("discarded");
    expect(() => h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: "tree2" })).toThrow();
    expect(count(h, "run.deliver")).toBe(0);
  });

  it("holds an automatic delivery that is on its way", () => {
    // No person sent this run on: its first review is stopped by the cost limit.
    const h = new Harness(":memory:", ON);
    h.limits = { max_cost_usd: 5 };
    h.switchOn();
    const id = toReview(h);
    h.emit(id, usage(6), "s-rev");
    h.orchestrator.updateCostLimit(id, 50);
    goOn(h, id, 2);
    expect(h.decisions(id).at(-1)).toMatchObject({ mode: "auto", shadow: false });
    expect(run(h, id).state).toBe("delivering");
    say(h, id, "s-rev", report(blocker));
    const deliver = h.take("run.deliver").command as Extract<Command, { type: "run.deliver" }>;
    h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: "d".repeat(40), pr_url: "https://github.com/acme/solar/pull/7" });
    expect(deliver.automatic).toBe(true);
    h.orchestrator.checkMerges();
    h.orchestrator.checkMerges();
    expect(run(h, id).state).toBe("needs_attention");
    expect(count(h, "change_request.merge")).toBe(0);
  });
});

describe("a blocker that is left after the last fix round", () => {
  it.each(["live", "after a restart"])("needs a confirmation once a person sends the run on, and is counted once (%s)", { timeout: 30_000 }, (how) => {
    const { h, id, restart } = reviewing(how === "live" ? {} : { path: onDisk() });
    const maybeRestart = how === "live" ? () => {} : restart;
    const blocked = (sid: string): void => {
      say(h, id, sid, report(blocker));
      endTurn(h, id, sid);
      closed(h, id, sid);
    };
    blocked("s-a");
    h.take("session.send");
    turn(h, id, IMPL, DONE);
    expect(entries(h, id)).toHaveLength(1);
    gatesRound(h, id, 3);
    startReview(h, id, "s-b");
    blocked("s-b");
    expect(run(h, id).state).toBe("needs_attention");
    expect(entries(h, id)).toHaveLength(1);
    maybeRestart();
    h.orchestrator.sendMessage(id, "Go on.");
    goOn(h, id, 4);
    maybeRestart();
    const [sent, left, ...more] = entries(h, id) ?? [];
    expect(more).toEqual([]);
    expect(sent).toMatchObject({ fix: 1, review: 2 });
    expect(sent).not.toHaveProperty("not_sent");
    expect(left).toMatchObject({ fix: 2, review: 3, to_person: true, later_reviews: [{ review: 4, blockers: 0 }] });
    asksAPerson(h, id, [1, 2]);
    const { pr_body } = h.take("run.deliver").command as Extract<Command, { type: "run.deliver" }>;
    expect(pr_body).toContain("Review 3 found 1 blocker, and a person sent the run on after it.");
    expect(pr_body).toContain("The human confirmed that the blockers of review 3, after which a person sent the run on, may still be open.");
    expect(pr_body).not.toContain("did not use");
  });
});

describe("events of an older server", () => {
  // As version 12 left them: the review was skipped or stopped, and nothing says what it found.
  function forget(h: Harness, id: string): void {
    const drop = h.store.eventsAfter(id, 0).filter((e) => e.envelope.event.type === "review.parsed" && e.envelope.event.unused_review !== undefined);
    expect(drop).toHaveLength(1);
    h.dropEvents(drop.map((e) => e.cursor));
  }

  it("are read at the next start, before the run can be delivered", { timeout: 30_000 }, () => {
    const { h, id } = reviewing({ path: onDisk(), limit: 5 });
    h.emit(id, usage(6), "s-a");
    say(h, id, "s-a", report(blocker));
    endTurn(h, id, "s-a");
    closed(h, id, "s-a");
    h.orchestrator.updateCostLimit(id, 50);
    goOn(h, id);
    forget(h, id);
    h.restart();
    // The machine is not connected yet, so nothing read the review.
    expect(entries(h, id)).toBeUndefined();
    const facts = deriveFacts(h.store.eventsAfter(id, 0).map((e) => e.envelope));
    expect(() => stepPipeline(run(h, id), facts, { kind: "evaluate", request: { decision: "approve", override: false, tree: "tree2" } })).toThrow(UNREAD_REVIEW_REFUSAL);
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(entries(h, id)).toMatchObject([{ review: 2, not_sent: true, later_reviews: [{ review: 3, blockers: 0 }] }]);
    expect(() => h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: "tree2" })).toThrow(OPEN);
    expect(count(h, "run.deliver")).toBe(0);
  });

  it("are read when the review gave no valid report", { timeout: 30_000 }, () => {
    const { h, id, restart } = reviewing({ path: onDisk() });
    for (const text of [report(blocker), "All done."]) say(h, id, "s-a", text);
    endTurn(h, id, "s-a");
    closed(h, id, "s-a");
    forget(h, id);
    restart();
    expect(entries(h, id)).toMatchObject([{ review: 2, blockers: [{ title: blocker.title }] }]);
    h.orchestrator.sendMessage(id, "Go on.");
    goOn(h, id);
    asksAPerson(h, id);
  });
});

describe("in a workspace run", () => {
  it.each(["skipped", "cost limit"])("keeps the blocker of a review: %s", (how) => {
    const h = shop();
    h.limits = { max_cost_usd: 5 };
    const id = wsDecision(h);
    allOn(h);
    h.orchestrator.evaluate(id, { decision: "request_changes", text: "Also the README.", override: false });
    h.take("session.send");
    turn(h, id, IMPL, DONE);
    wsGates(h, id, 2);
    startReview(h, id, "s-a");
    if (how === "skipped") turn(h, id, IMPL, DONE);
    else h.emit(id, usage(6), "s-a");
    say(h, id, "s-a", report({ ...blocker, repo: SHOP[0] }));
    endTurn(h, id, "s-a");
    closed(h, id, "s-a");
    // The limit of a workspace run cannot be raised, so a person decides about round 2.
    const round = how === "skipped" ? 3 : 2;
    if (how === "skipped") {
      wsGates(h, id, 3);
      cleanReview(h, id, "s-b");
      expect(h.decisions(id).at(-1)).toMatchObject({ round: 3, mode: "person" });
    } else expect(run(h, id).state).toBe("needs_attention");
    expect(entries(h, id)).toMatchObject([{ review: 2, not_sent: true }]);
    const approve = { decision: "approve", override: false, trees: SHOP.map((repo) => ({ repo, tree: treeOf(repo, round) })) } as const;
    expect(() => h.orchestrator.evaluate(id, approve)).toThrow(OPEN);
    expect(count(h, "workspace.deliver")).toBe(0);
    h.orchestrator.evaluate(id, { ...approve, confirmed_disputes: [1] });
    expect(count(h, "workspace.deliver")).toBe(1);
  });
});
