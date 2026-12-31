import { describe, expect, it } from "vitest";
import { type AnswerDecisionsRequest, askedDecisionIndexes, evidenceWarnings, openDecisionIndexes, type Command, type EvidencePack, type Run } from "@brt/protocol";
import type { OrchestratorOptions } from "../orchestrator/orchestrator.ts";
import { readTools } from "../mcp/read-tools.ts";
import { Harness, IMPL, fence, gatesRound, toEvaluate, turn } from "../testing/test-support-delivery.ts";

const ON: Partial<OrchestratorOptions> = { loginRequired: true, autoDeliveryOn: true };
const NAME = "The flag is named --dry-run.";
const CODE = "A dry run exits with 0.";
const [SHORT_NAME, SHORT_CODE] = ["Flag: --dry-run.", "Exit code 0."];

type Report = { texts: string[]; short?: string[]; after?: unknown[]; plan?: string[] };
const reportText = ({ texts, short, after, plan }: Report) =>
  fence({ summary: "Done.", commit_subject: "add the flag", open_decisions: texts, ...(short ? { open_decisions_short: short } : {}), ...(after ? { open_decisions_after_request: after } : {}), ...(plan ? { open_decisions_plan: plan } : {}) });

const CAPS = ["ticket", "merge", "change_request_check", "resume_session"];

function start(first: Report, limits: { max_cost_usd?: number } = {}): { h: Harness; id: string } {
  const h = new Harness(":memory:", ON, CAPS);
  h.limits = limits;
  h.openDecisions = first.texts;
  const id = toEvaluate(h);
  return { h, id };
}

const lastPrompt = (h: Harness): string => {
  const command = h.sent.flatMap((f) => (f.type === "command" && ["session.send", "session.start"].includes(f.command.type) ? [f.command as Command] : [])).at(-1);
  return command?.type === "session.send" ? command.text : command?.type === "session.start" ? (command.resume?.prompt ?? command.prompt) : "";
};

function round(h: Harness, id: string, n: number, report: Report): EvidencePack {
  h.take("session.send");
  turn(h, id, IMPL, reportText(report));
  gatesRound(h, id, n);
  h.take("session.start");
  h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, `s-rev${n}`);
  turn(h, id, `s-rev${n}`, fence({ summary: "ok", findings: [] }));
  h.take("session.end");
  h.emit(id, { type: "session.ended", outcome: "closed" }, `s-rev${n}`);
  return h.orchestrator.evidence(id);
}

const answer = (h: Harness, id: string, report: number, answers: AnswerDecisionsRequest["answers"]) => h.orchestrator.answerDecisions(id, { report, answers });
const accept = (h: Harness, id: string, report: number, entry: number, decision: string) => answer(h, id, report, [{ entry, decision, answer: "accept" }]);
const ask = (h: Harness, id: string, text: string) => void h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text });
const latest = (pack: EvidencePack) => {
  const report = Math.max(...(pack.decisions ?? []).map((d) => d.report));
  return (pack.decisions ?? []).filter((d) => d.report === report).map((d) => (d.kept ? `kept:${d.kept.report}` : (d.since ?? "-")));
};

describe("an accepted choice that a later report repeats", () => {
  it("keeps its answer when the text is the same, and only then", () => {
    const { h, id } = start({ texts: [NAME, CODE] });
    accept(h, id, 1, 0, NAME);
    accept(h, id, 1, 1, CODE);
    ask(h, id, "Write a test.");
    const pack = round(h, id, 2, { texts: [NAME, `${CODE} `, "The test uses a temporary folder."] });
    expect(latest(pack)).toEqual(["kept:1", "new", "new"]);
    expect(askedDecisionIndexes(pack)).toEqual([1, 2]);
  });

  it("stays kept over more rounds, and can be answered again", () => {
    const { h, id } = start({ texts: [NAME] });
    accept(h, id, 1, 0, NAME);
    ask(h, id, "Write a test.");
    round(h, id, 2, { texts: [NAME] });
    ask(h, id, "Write one more.");
    expect(latest(round(h, id, 3, { texts: [NAME] }))).toEqual(["kept:1"]);
    answer(h, id, 3, [{ entry: 0, decision: NAME, answer: "change", text: "Call it --check." }]);
    expect(latest(round(h, id, 4, { texts: [NAME] }))).toEqual(["unchanged"]);
  });

  it("is open again for the automatic delivery, which stops as it did before", () => {
    const { h, id } = start({ texts: [NAME] });
    accept(h, id, 1, 0, NAME);
    ask(h, id, "Write a test.");
    const pack = round(h, id, 2, { texts: [NAME] });
    expect(openDecisionIndexes(pack)).toEqual([0]);
    expect(evidenceWarnings(pack, h.store.getRun(id) as Run).filter((w) => w.kind === "open_decision")).toHaveLength(1);
  });

  it("is not named as open in the change request", () => {
    const { h, id } = start({ texts: [NAME, CODE] });
    accept(h, id, 1, 0, NAME);
    ask(h, id, "Write a test.");
    const { tree } = round(h, id, 2, { texts: [NAME, CODE] });
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree });
    const { command } = h.take("run.deliver");
    const body = command.type === "run.deliver" ? command.pr_body : "";
    expect(body.split("## Open decisions")[1]?.split("## ")[0]).not.toContain(NAME);
    expect(body.split("## Decisions answered by a person")[1]).toContain(`- accepted: ${JSON.stringify(NAME)}`);
  });
});

const bodyOf = (h: Harness, id: string, pack: EvidencePack): string => {
  h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: pack.tree });
  const { command } = h.take("run.deliver");
  return command.type === "run.deliver" ? (command.pr_body.split("## Open decisions")[1]?.split("## ")[0] ?? "") : "";
};

describe("a text that stands more than once in a report", () => {
  it.each([
    ["in both reports", [NAME, NAME], [NAME, NAME]],
    ["only in the later report", [NAME], [NAME, NAME]],
    ["only in the answered report", [NAME, NAME], [NAME]],
    ["with other spaces", [NAME, `${NAME} `], [NAME]],
  ])("keeps no answer: %s", (_name, first, second) => {
    const { h, id } = start({ texts: first });
    accept(h, id, 1, 0, NAME);
    ask(h, id, "Write a test.");
    const pack = round(h, id, 2, { texts: second });
    expect(latest(pack)).toEqual(second.map(() => "-"));
    expect(askedDecisionIndexes(pack)).toEqual(second.map((_, i) => i));
    expect(evidenceWarnings(pack, h.store.getRun(id) as Run).filter((w) => w.kind === "open_decision")).toHaveLength(second.length);
    expect(bodyOf(h, id, pack).split(NAME)).toHaveLength(second.length + 1);
  });

  it("is still open for a new session, and stays so in every later round", () => {
    const { h, id } = start({ texts: [NAME] });
    accept(h, id, 1, 0, NAME);
    ask(h, id, "Write a test.");
    round(h, id, 2, { texts: [NAME, NAME] });
    ask(h, id, "Go on.");
    h.result(h.take("session.send", false), { error: "no such session" });
    const { command } = h.take("session.start");
    expect(command.type === "session.start" ? command.prompt : "").toContain(`Its open decisions:\n- ${NAME}\n- ${NAME}\n`);
  });

  it("is on no answer of the MCP tools, which name no open decision at all", async () => {
    const { h, id } = start({ texts: [NAME, NAME] });
    accept(h, id, 1, 0, NAME);
    const tool = readTools({ orchestrator: h.orchestrator, base: "http://x" } as never).find((t) => t.name === "get_run");
    const said = JSON.stringify(await (tool as unknown as { call: (input: unknown) => unknown }).call({ run_id: id }));
    expect(said).toContain("to_evaluate");
    expect(said).not.toMatch(/open.decision|--dry-run/i);
  });
});

describe("an answer to one of several entries with the same text", () => {
  it("says so to the agent, with the entries that are still open", () => {
    const { h, id } = start({ texts: [CODE, NAME, `${CODE} `] });
    answer(h, id, 1, [{ entry: 1, decision: NAME, answer: "accept" }, { entry: 2, decision: `${CODE} `, answer: "change", text: "Exit with 3." }]);
    const prompt = lastPrompt(h);
    expect(prompt).toContain("This answer is only about entry 3 of the list.\nEntry 1 with the same text is still open, unless the human answered it too: list it again, with the place in the code that it is about.\nAbout entry 3 the human answered:\nExit with 3.");
    expect(prompt).toContain(`About the choice ${JSON.stringify(NAME)} that was listed as open, the human answered: accepted as it is.`);
    expect(prompt).toContain("Where the human answered one of several entries with the same text, the others are still open");
  });
});

describe("a choice that never keeps an answer", () => {
  it("is one that the agent puts to a request in the person's own words", () => {
    const { h, id } = start({ texts: [NAME, CODE] });
    accept(h, id, 1, 0, NAME);
    accept(h, id, 1, 1, CODE);
    ask(h, id, "Call the flag --check instead.");
    expect(latest(round(h, id, 2, { texts: [NAME, CODE], after: [true, false] }))).toEqual(["unchanged", "kept:1"]);
  });

  it.each([["a word", [false, "no"], ["kept:1", "-"]], ["null", [null, false], ["-", "kept:1"]], ["no list", "false", ["-", "-"]]])("is one with %s where the agent must say yes or no", (_, after, marks) => {
    const { h, id } = start({ texts: [NAME, CODE] });
    accept(h, id, 1, 0, NAME);
    accept(h, id, 1, 1, CODE);
    ask(h, id, "Write a test.");
    expect(latest(round(h, id, 2, { texts: [NAME, CODE], after: after as unknown[] })).map((mark) => (mark.startsWith("kept") ? mark : "-"))).toEqual(marks);
  });

  it("is every one when the agent says so for an entry that cannot be named", () => {
    const { h, id } = start({ texts: [NAME, CODE] });
    accept(h, id, 1, 0, NAME);
    accept(h, id, 1, 1, CODE);
    ask(h, id, "Call the flag --check instead.");
    expect(latest(round(h, id, 2, { texts: [NAME, CODE], after: [true] }))).toEqual(["-", "-"]);
  });

  it("is one that the person asked to change, in an answer or in a request that quotes it", () => {
    const { h, id } = start({ texts: [NAME, CODE] });
    answer(h, id, 1, [{ entry: 0, decision: NAME, answer: "accept" }, { entry: 1, decision: CODE, answer: "change", text: "Exit with 3." }]);
    expect(latest(round(h, id, 2, { texts: [NAME, CODE] }))).toEqual(["kept:1", "unchanged"]);
    ask(h, id, `Change this decision: "${NAME}"\nCall it --check.`);
    expect(latest(round(h, id, 3, { texts: [NAME] }))).toEqual(["unchanged"]);
  });

  it("is one with the same short sentence and another text, or the same text and another short sentence", () => {
    const { h, id } = start({ texts: [] });
    ask(h, id, "Go on.");
    round(h, id, 2, { texts: [NAME, CODE], short: [SHORT_NAME, SHORT_CODE] });
    accept(h, id, 2, 0, NAME);
    accept(h, id, 2, 1, CODE);
    ask(h, id, "Write a test.");
    const pack = round(h, id, 3, { texts: [`${NAME} It also deletes the logs.`, CODE], short: [SHORT_NAME, "Nothing to see."] });
    expect(latest(pack)).toEqual(["new", "new"]);
  });

  it.each([
    ["a character without a width", "The flag is named --dry\u200b-run."],
    ["a character that turns the text", "The flag is named \u202e--dry-run."],
    ["a tag character", "The flag is named --dry-run.\u{E0041}"],
  ])("is one with %s", (_name, text) => {
    const { h, id } = start({ texts: [text] });
    accept(h, id, 1, 0, text);
    ask(h, id, "Write a test.");
    expect(latest(round(h, id, 2, { texts: [text] }))).toEqual(["-"]);
  });

  it("is one that nobody answered", () => {
    const { h, id } = start({ texts: [NAME] });
    ask(h, id, "Write a test.");
    expect(latest(round(h, id, 2, { texts: [NAME] }))).toEqual(["-"]);
  });
});

describe("the mark of an entry", () => {
  it("is changed only for a new text that the agent puts to a request, and only after one", () => {
    const { h, id } = start({ texts: [NAME] });
    answer(h, id, 1, [{ entry: 0, decision: NAME, answer: "change", text: "Call it --check." }]);
    const pack = round(h, id, 2, { texts: ["The flag is named --check.", CODE], after: [true, false] });
    expect(latest(pack)).toEqual(["changed", "new"]);
    h.orchestrator.sendMessage(id, "Go on.");
    expect(latest(round(h, id, 3, { texts: ["A third choice."], after: [true, false] }))).toEqual(["new"]);
  });

  it("is absent on the first report that a person reads", () => {
    const { h, id } = start({ texts: [NAME] });
    expect(latest(h.orchestrator.evidence(id))).toEqual(["-"]);
  });
});

describe("the message to the agent", () => {
  it("after a request names what was accepted, and asks only for the choices that are left", () => {
    const { h, id } = start({ texts: [NAME, CODE] });
    accept(h, id, 1, 0, NAME);
    ask(h, id, "Write a test.");
    const text = lastPrompt(h);
    expect(text).toContain(`${JSON.stringify(NAME)} that was listed as open, the human answered: accepted as it is.`);
    expect(text).toContain("that the human has not answered");
    expect(text).not.toContain("in the whole run so far");
  });

  // The conversation goes on in a new process with only the new words: an accept alone was never sent to it.
  it("that goes on with a conversation after a raised limit has the accepted choices too, with the request last", () => {
    const { h, id } = start({ texts: [NAME, CODE] }, { max_cost_usd: 2 });
    accept(h, id, 1, 0, NAME);
    h.orchestrator.updateCostLimit(id, 4);
    ask(h, id, "Write a test.");
    const command = h.sent.flatMap((f) => (f.type === "command" && f.command.type === "session.start" ? [f.command] : [])).at(-1);
    expect(command?.resume?.session_id).toBe(IMPL);
    const text = command?.resume?.prompt ?? "";
    expect(text).toContain(`${JSON.stringify(NAME)} that was listed as open, the human answered: accepted as it is.`);
    expect(text.lastIndexOf("Write a test.")).toBeGreaterThan(text.lastIndexOf("accepted as it is."));
  });

  it("leaves a kept choice out of what a new session reads as open", () => {
    const { h, id } = start({ texts: [NAME, CODE] });
    accept(h, id, 1, 0, NAME);
    ask(h, id, "Write a test.");
    round(h, id, 2, { texts: [NAME, CODE] });
    ask(h, id, "Go on.");
    h.result(h.take("session.send", false), { error: "no such session" });
    const { command } = h.take("session.start");
    const prompt = command.type === "session.start" ? command.prompt : "";
    expect(prompt).toContain(`Its open decisions:\n- ${CODE}\n`);
    expect(prompt).not.toContain(`- ${NAME}`);
  });
});

describe("the money for another round", () => {
  const spend = (h: Harness, id: string, usd: number, session = IMPL) => h.emit(id, { type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: usd } }, session);

  it("is what the limit leaves, with the cost of the last round", () => {
    const { h, id } = start({ texts: [NAME] }, { max_cost_usd: 2 });
    spend(h, id, 1.87);
    expect(h.orchestrator.evidence(id).next_round).toEqual({ left_usd: 0.13, min_usd: 0.25, enough_usd: 2.87, last_round_usd: 1.87 });
    expect(() => ask(h, id, "Write a test.")).toThrow("Raise the limit to $2.87 or more");
  });

  it("is not there without a limit, and not while the run works", () => {
    const free = start({ texts: [NAME] });
    expect(free.h.orchestrator.evidence(free.id).next_round).toBeUndefined();
    const { h, id } = start({ texts: [NAME] }, { max_cost_usd: 9 });
    ask(h, id, "Write a test.");
    expect(h.orchestrator.evidence(id).next_round).toBeUndefined();
  });

  it("can be raised without starting the run, also when it needs attention for another reason", () => {
    const { h, id } = start({ texts: [NAME] }, { max_cost_usd: 2 });
    spend(h, id, 1.87);
    const sent = h.commandTypes().filter((t) => t === "session.start" || t === "session.send").length;
    h.orchestrator.updateCostLimit(id, 4);
    expect(h.store.getRun(id)?.state).toBe("to_evaluate");
    expect(h.commandTypes().filter((t) => t === "session.start" || t === "session.send")).toHaveLength(sent);
    expect(h.orchestrator.evidence(id).next_round?.left_usd).toBe(2.13);
  });
});
