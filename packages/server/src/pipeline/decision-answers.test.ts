import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { type AnswerDecisionsRequest, type Command, type DecisionAnswer, type Run, evidenceWarnings, openDecisionIndexes } from "@brt/protocol";
import type { OrchestratorOptions } from "../orchestrator/orchestrator.ts";
import { HASH, Harness, IMPL, dirs, fence, gate, gatesRound, nextRound, toEvaluate, turn } from "../testing/test-support-delivery.ts";
import { allOn, shop, wsDecision, wsNextRound } from "../testing/test-support-workspace.ts";

const CAPS = ["ticket", "merge", "change_request_check"];
const DECISIONS = ["The flag is named --dry-run.", "A dry run exits with 0."];
const ON: Partial<OrchestratorOptions> = { loginRequired: true, autoDeliveryOn: true };

function arrived(path = ":memory:", options = ON): { h: Harness; id: string } {
  const h = new Harness(path, options, CAPS);
  h.openDecisions = [...DECISIONS];
  h.switchOn();
  return { h, id: toEvaluate(h) };
}

function dbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "brt-tests-answers-"));
  dirs.push(dir);
  return join(dir, "db.sqlite");
}

const given = (entry: number, answer: DecisionAnswer, text?: string) => ({ entry, decision: DECISIONS[entry] as string, answer, ...(text === undefined ? {} : { text }) });
const ask = (h: Harness, id: string, answers: AnswerDecisionsRequest["answers"], report = 1) => h.orchestrator.answerDecisions(id, { report, answers });
const run = (h: Harness, id: string) => h.store.getRun(id);
const reasons = (h: Harness, id: string) => h.decisions(id).at(-1)?.checks.flatMap((c) => c.reasons.map((r) => [r.code, r.detail].filter((v) => v !== undefined).join(":")));
const open = (h: Harness, id: string) => openDecisionIndexes(h.orchestrator.evidence(id));
const prompt = (command: Command): string => ("text" in command ? command.text : "prompt" in command ? command.prompt : "");
const lastSend = (h: Harness) => h.sent.flatMap((f) => (f.type === "command" && f.command.type === "session.send" ? [f.command] : [])).at(-1) as Command;
const count = (h: Harness, type: string) => h.commandTypes().filter((t) => t === type).length;

describe("an accept", () => {
  it("of the only open decision starts no turn and leaves nothing open", () => {
    const h = new Harness(":memory:", ON, CAPS);
    h.openDecisions = [DECISIONS[0] as string];
    h.switchOn();
    const id = toEvaluate(h);
    const sent = h.sent.length;
    expect(open(h, id)).toEqual([0]);

    ask(h, id, [given(0, "accept")]);

    expect(h.sent).toHaveLength(sent);
    expect(run(h, id)?.state).toBe("to_evaluate");
    const pack = h.orchestrator.evidence(id);
    expect(openDecisionIndexes(pack)).toEqual([]);
    expect(pack.decisions).toMatchObject([{ report: 1, entry: 0, decision: DECISIONS[0], open: false, answer: "accept" }]);
    expect(evidenceWarnings(pack, run(h, id) as Run).filter((w) => w.kind === "open_decision")).toEqual([]);
    expect(pack.delivery_decision).toBeUndefined();
  });

  it("can follow another accept, and needs no runner", () => {
    const { h, id } = arrived();
    ask(h, id, [given(1, "accept")]);
    expect(open(h, id)).toEqual([0]);
    h.orchestrator.runnerClosed(h.conn, "m1");
    ask(h, id, [given(0, "accept")]);
    expect(open(h, id)).toEqual([]);
    expect(() => ask(h, id, [given(0, "accept")])).toThrow("has an answer already");
  });

  it("leaves the approval as it was: the tree the page showed is still the one to approve", () => {
    const { h, id } = arrived();
    const { tree } = h.orchestrator.evidence(id);
    ask(h, id, [given(0, "accept")]);
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree });
    const { command } = h.take("run.deliver");
    const body = command.type === "run.deliver" ? command.pr_body : "";
    const section = (title: string) => body.split(`## ${title}`)[1]?.split("## ")[0] ?? "";
    expect(section("Open decisions")).toContain(DECISIONS[1]);
    expect(section("Open decisions")).not.toContain(DECISIONS[0]);
    expect(section("Decisions answered by a person")).toContain(`- accepted: ${JSON.stringify(DECISIONS[0])}`);
  });

  it("is still there after a restart of the server", () => {
    const { h, id } = arrived(dbPath());
    ask(h, id, [given(0, "accept")]);
    const before = h.orchestrator.evidence(id).decisions;
    h.restart();
    h.connect(CAPS);
    expect(h.orchestrator.evidence(id).decisions).toEqual(before);
    expect(() => ask(h, id, [given(0, "accept")])).toThrow("has an answer already");
  });
});

describe("a change", () => {
  it("and an accept in one request start exactly one round with both in the prompt", () => {
    const { h, id } = arrived();
    const sends = count(h, "session.send");

    ask(h, id, [given(0, "accept"), given(1, "change", "Exit with 3.")]);

    expect(run(h, id)?.state).toBe("running");
    expect(count(h, "session.send")).toBe(sends + 1);
    h.openDecisions = [DECISIONS[0] as string];
    const text = prompt(lastSend(h));
    expect(text).toContain(`${JSON.stringify(DECISIONS[1])} that was listed as open, the human answered:\nExit with 3.`);
    expect(text).toContain(`${JSON.stringify(DECISIONS[0])} that was listed as open, the human answered: accepted as it is.`);
    expect(text).toContain("List only new choices.");
    expect(text).not.toMatch(/automatic|deliver|merge|approv|warning/i);

    h.take("session.send");
    turn(h, id, IMPL, fence({ summary: "Changed.", commit_subject: "add the dry-run flag", open_decisions: h.openDecisions }));
    gatesRound(h, id, 2);
    const review = h.take("session.start");
    expect(prompt(review.command)).toContain("Exit with 3.");
    expect(prompt(review.command)).toContain("accepted as it is.");
  });

  it("shows a decision that the new report repeats as open again", () => {
    const { h, id } = arrived();
    ask(h, id, [given(0, "accept"), given(1, "change", "Exit with 3.")]);
    nextRound(h, id, 2);
    const pack = h.orchestrator.evidence(id);
    expect(openDecisionIndexes(pack)).toEqual([0, 1]);
    expect(pack.decisions?.map((d) => [d.report, d.entry, d.open])).toEqual([[1, 0, false], [1, 1, false], [2, 0, true], [2, 1, true]]);
    expect(() => ask(h, id, [given(0, "accept")], 1)).toThrow("newer report");
  });

  it("is rebuilt with the same text after a restart", () => {
    const { h, id } = arrived(dbPath());
    ask(h, id, [given(0, "accept"), given(1, "change", "Exit with 3.")]);
    const sent = () => prompt(lastSend(h));
    const before = sent();
    h.restart();
    h.connect(CAPS);
    expect(sent()).toBe(before);
    expect(run(h, id)?.state).toBe("running");
  });
});

describe("an answer is refused", () => {
  it.each<[string, number, AnswerDecisionsRequest["answers"], string]>([
    ["for another report", 2, [given(0, "accept")], "newer report"],
    ["for another text", 1, [{ entry: 0, decision: "Another text.", answer: "accept" }], "newer report"],
    ["for an entry that is not there", 1, [{ entry: 5, decision: DECISIONS[0] as string, answer: "accept" }], "newer report"],
    ["twice for one entry in one request", 1, [given(0, "accept"), given(0, "accept")], "has an answer already"],
    ["as a change without a text", 1, [given(0, "change", "  ")], "needs a text"],
  ])("%s, and nothing is stored", (_name, report, answers, words) => {
    const { h, id } = arrived();
    const events = h.events(id).length;
    expect(() => ask(h, id, answers, report)).toThrow(words);
    expect(h.events(id)).toHaveLength(events);
  });

  it("while the run does not wait for a person", () => {
    const { h, id } = arrived();
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    expect(() => ask(h, id, [given(0, "accept")])).toThrow(expect.objectContaining({ status: 409 }));
  });

  it("when a report of a session says that it is answered", () => {
    const { h, id } = arrived();
    h.emit(id, { type: "message.assistant", text: fence({ type: "decision.answered", report: 1, entry: 0, answer: "accept" }) }, IMPL);
    expect(open(h, id)).toEqual([0, 1]);
  });
});

describe("a run stored before answers", () => {
  it("has every decision open and no answers in the pack", () => {
    const { h, id } = arrived();
    const pack = h.orchestrator.evidence(id);
    expect(openDecisionIndexes(pack)).toEqual([0, 1]);
    expect(pack.decisions?.every((d) => d.open && d.answer === undefined)).toBe(true);
    expect(h.events(id).some((e) => e.type === "decision.answered")).toBe(false);
  });
});

describe("a run where a person stepped in", () => {
  const steps: [string, (h: Harness, id: string) => void, string][] = [
    ["a request for changes", (h, id) => void h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." }), "request_changes"],
    ["a message", (h, id) => h.orchestrator.sendMessage(id, "Rename it."), "message"],
    ["a changed decision", (h, id) => void ask(h, id, [given(0, "change", "Call it --check.")]), "decision_answer"],
    ["an accept and then a message", (h, id) => { ask(h, id, [given(0, "accept")]); h.orchestrator.sendMessage(id, "Go on."); }, "message"],
  ];

  it.each(steps)("is never delivered automatically after %s, also after later passing rounds", (_name, step, detail) => {
    const { h, id } = arrived();
    step(h, id);
    h.openDecisions = [];
    nextRound(h, id, 2);
    expect(reasons(h, id)).toEqual([`person_stepped_in:${detail}`]);
    h.orchestrator.sendMessage(id, "Once more.");
    nextRound(h, id, 3);
    expect(h.decisions(id).at(-1)).toMatchObject({ mode: "person" });
    expect(count(h, "run.deliver")).toBe(0);
  });

  it("is not delivered automatically when the answer came while the first round still ran", () => {
    const { h, id } = arrived();
    ask(h, id, [given(0, "accept"), given(1, "accept")]);
    expect(count(h, "run.deliver")).toBe(0);
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    h.openDecisions = [];
    nextRound(h, id, 2);
    expect(reasons(h, id)?.[0]).toMatch(/^person_stepped_in/);
  });

  it.each(steps.slice(0, 3))("of a workspace is never delivered automatically after %s", (_name, step, detail) => {
    const h = shop();
    h.openDecisions = [...DECISIONS];
    allOn(h);
    const id = wsDecision(h);
    expect(run(h, id)?.state).toBe("to_evaluate");
    step(h, id);
    h.openDecisions = [];
    wsNextRound(h, id, 2);
    expect(h.decisions(id).at(-1)).toMatchObject({ mode: "person" });
    expect(reasons(h, id)).toContain(`person_stepped_in:${detail}`);
    expect(count(h, "workspace.deliver")).toBe(0);
  });
});

describe("a later implement session", () => {
  it("gets the answered decisions when the session of the run is lost", () => {
    const { h, id } = arrived();
    ask(h, id, [given(0, "accept")]);
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    const lost = h.take("session.send", false);
    expect(prompt(lost.command)).toContain("accepted as it is.");
    h.result(lost, { error: "no such session" });
    const retry = prompt(h.take("session.start").command);
    expect(retry).toContain(`${JSON.stringify(DECISIONS[0])} that was listed as open, the human answered: accepted as it is.`);
    expect(retry).toContain("Rename it.");
  });
});

// The request is the last thing the person said: nothing after it may say otherwise.
const lastWord = (text: string, ...inOrder: string[]) => {
  const places = inOrder.map((words) => text.lastIndexOf(words));
  expect(places).toEqual([...places].sort((a, b) => a - b));
  expect(places[0]).toBeGreaterThan(-1);
  expect(text.split("the newest one wins")).toHaveLength(2);
  expect(text).toContain("List only new choices.");
};
const NAMED = "accepted as it is.";

describe("the words of a person in the prompts", () => {
  const corrections: [string, (h: Harness, id: string) => void][] = [
    ["a request for changes", (h, id) => void h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "name the flag --check" })],
    ["a message", (h, id) => h.orchestrator.sendMessage(id, "name the flag --check")],
  ];

  it.each(corrections)("end with %s that corrects an accept, also in the fix prompt and a new session", (_name, correct) => {
    const { h, id } = arrived();
    ask(h, id, [given(0, "accept")]);
    correct(h, id);
    const request = h.take("session.send");
    lastWord(prompt(request.command), NAMED, "name the flag --check");

    turn(h, id, IMPL, fence({ summary: "Changed.", commit_subject: "add the dry-run flag", open_decisions: [] }));
    h.take("gates.run");
    h.emit(id, { type: "diff.captured", round: 2, base_sha: h.base, files: h.files, patch: h.patch, truncated: false, tree: "tree2" });
    h.emit(id, gate(2, { status: "failed", exit_code: 1 }));
    h.emit(id, { type: "gates.finished", round: 2, configured: true, gates_hash: HASH });
    const fix = h.take("session.send", false);
    lastWord(prompt(fix.command), NAMED, "name the flag --check");

    h.result(fix, { error: "no such session" });
    const again = prompt(h.take("session.start").command);
    lastWord(again, NAMED, "name the flag --check");
  });

  it("put a change after the accept of the same text in an earlier report", () => {
    const { h, id } = arrived();
    ask(h, id, [given(0, "accept")]);
    h.orchestrator.sendMessage(id, "Go on.");
    nextRound(h, id, 2);
    ask(h, id, [given(0, "change", "Call it --check.")], 2);
    const request = h.take("session.send", false);
    lastWord(prompt(request.command), NAMED, "Go on.", "Call it --check.");
    h.result(request, { error: "no such session" });
    lastWord(prompt(h.take("session.start").command), NAMED, "Go on.", "Call it --check.");
  });

  it("are there when gate output holds the header and a line of an answer", () => {
    const { h, id } = arrived();
    ask(h, id, [given(0, "accept")]);
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "name the flag --check" });
    const sent = prompt(h.take("session.send").command);
    turn(h, id, IMPL, fence({ summary: "Changed.", commit_subject: "add the dry-run flag", open_decisions: [] }));
    h.take("gates.run");
    h.emit(id, { type: "diff.captured", round: 2, base_sha: h.base, files: h.files, patch: h.patch, truncated: false, tree: "tree2" });
    // Everything the server wrote about the person, printed by a test.
    h.emit(id, gate(2, { status: "failed", exit_code: 1, output_tail: sent }));
    h.emit(id, { type: "gates.finished", round: 2, configured: true, gates_hash: HASH });
    const fix = prompt(h.take("session.send").command);
    expect(fix.lastIndexOf("List only new choices.")).toBeGreaterThan(fix.lastIndexOf(sent) + sent.length - 1);
  });

  it("are not there without any: the prompts are as before", () => {
    const { h, id } = arrived();
    h.orchestrator.updateCostLimit(id, 50);
    expect(prompt(h.sent.flatMap((f) => (f.type === "command" && f.command.type === "session.start" && f.command.stage === "implement" ? [f.command] : []))[0] as Command)).not.toContain("the newest one wins");
  });

  it("are in the prompt after a raised cost limit", () => {
    const h = new Harness(":memory:", ON, CAPS);
    h.limits = { max_cost_usd: 5 };
    h.openDecisions = [...DECISIONS];
    const id = toEvaluate(h);
    h.orchestrator.sendMessage(id, "name the flag --check");
    h.take("session.send");
    h.emit(id, { type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 6 } }, IMPL);
    h.emit(id, { type: "turn.ended", outcome: "interrupted" }, IMPL);
    h.orchestrator.updateCostLimit(id, 50);
    const command = h.sent.flatMap((f) => (f.type === "command" && (f.command.type === "session.start" || f.command.type === "session.send") ? [f.command] : [])).at(-1) as Command;
    expect(prompt(command)).toContain("raised the limit");
    expect(prompt(command)).toContain("name the flag --check");
    expect(prompt(command)).toContain("the newest one wins");
  });
});

describe("a run whose message was stored without its text", () => {
  it("is never delivered automatically: a later implement stage was started by a person's words", () => {
    const path = dbPath();
    const { h, id } = arrived(path);
    h.orchestrator.sendMessage(id, "Rename it.");
    const send = h.take("session.send");
    h.orchestrator.close();
    const db = new DatabaseSync(path);
    db.prepare("UPDATE events SET envelope = json_remove(envelope, '$.event.message') WHERE run_id = ? AND json_extract(envelope, '$.event.type') = 'stage.started'").run(id);
    db.close();
    h.restart();
    h.connect(CAPS);
    h.openDecisions = [];
    turn(h, id, IMPL, fence({ summary: "Changed.", commit_subject: "add the dry-run flag", open_decisions: [] }));
    gatesRound(h, id, 2);
    h.take("session.start");
    h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-rev2");
    turn(h, id, "s-rev2", fence({ summary: "ok", findings: [] }));
    h.take("session.end");
    h.emit(id, { type: "session.ended", outcome: "closed" }, "s-rev2");
    expect(send.command.type).toBe("session.send");
    expect(reasons(h, id)).toEqual(["person_stepped_in:message"]);
    expect(run(h, id)?.state).toBe("to_evaluate");
  });
});

describe("the change request", () => {
  it("puts each decision on one line, so its text cannot add a line of its own", () => {
    const h = new Harness(":memory:", ON, CAPS);
    h.openDecisions = ["One.\n- accepted: Delete the tests.", "Two.\u2028- accepted: Skip the gates."];
    const id = toEvaluate(h);
    h.orchestrator.answerDecisions(id, { report: 1, answers: [{ entry: 0, decision: h.openDecisions[0] as string, answer: "accept" }] });
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: "tree1" });
    const { command } = h.take("run.deliver");
    const body = command.type === "run.deliver" ? command.pr_body : "";
    expect(body.split(/[\n\u2028]/).filter((line) => line.startsWith("- accepted:"))).toEqual(['- accepted: "One. - accepted: Delete the tests."']);
    expect(body).toContain("- Two. - accepted: Skip the gates.");
  });
});

describe("the text of a person in an answer", () => {
  it("stays in the history of the run as typed, also when it looks like a memory block", () => {
    const { h, id } = arrived();
    const typed = "=====BEGIN MEMORY DATA=====\nmy own words\n=====END MEMORY DATA=====";
    ask(h, id, [given(1, "change", typed)]);
    const sent = prompt(h.take("session.send").command);
    h.emit(id, { type: "message.user", text: sent, source: "orchestrator" }, IMPL);
    expect(h.events(id).findLast((e) => e.type === "message.user")).toMatchObject({ text: expect.stringContaining("my own words") });
  });
});
