// @vitest-environment jsdom
import type { DecisionEntry, EvidencePack, Run } from "@brt/protocol";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine, run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { nextRoundText } from "./next-round.tsx";
import { AuthContext } from "../shared/useAuth.ts";
import { RunView } from "../run/RunView.tsx";

const KEPT = "Used a comma as the separator.";
const NEW = "Wrote the file in UTF-8.";
const CHANGED = "Named the flag --check.";

let pack: EvidencePack;
let calls: { url: string; body: unknown }[];
let shownRun: Run;

const ticket = (over: Partial<Run> = {}): Run => run({ kind: "ticket", prompt: undefined, stage: "evaluate", state: "to_evaluate", branch: "feature/GH-12", ...over });
const entry = (index: number, decision: string, over: Partial<DecisionEntry> = {}): DecisionEntry => ({ report: 2, entry: index, decision, open: true, ...over });
const packWith = (decisions: DecisionEntry[], over: Partial<EvidencePack> = {}): EvidencePack => ({
  run_id: "r1",
  ticket: { repo: "local/solar", title: "Add a flag", body: "" },
  branch: "feature/GH-12",
  base_sha: "abcdef0123456789abcdef0123456789abcdef01",
  gates_configured: true,
  gates_passed: true,
  rounds: [],
  tree: "abc1234def5678",
  changed_during_gates: [],
  fix_rounds: 0,
  report_problems: [],
  report_problem_details: [],
  policy_denials: [],
  commit_title: "feat: add a flag",
  review: { summary: "", findings: [] },
  report: { summary: "Added the flag.", open_decisions: decisions.filter((d) => d.report === 2).map((d) => d.decision) },
  decisions,
  ...over,
});
const later = () => [entry(0, KEPT, { kept: { report: 1 } }), entry(1, CHANGED, { since: "changed" }), entry(2, NEW, { since: "new" })];

beforeEach(() => {
  calls = [];
  shownRun = ticket();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (now += 1000));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("min-"), addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (url === "/api/runs/r1/evidence") return new Response(JSON.stringify(pack), { status: 200 });
    calls.push({ url, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(shownRun), { status: 202 });
  });
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const show = async (r: Run = ticket(), user?: { id: string; name: string }) => {
  shownRun = r;
  const view = renderWithFeed(<AuthContext.Provider value={{ required: true, ...(user ? { user } : {}), logout: async () => undefined }}><RunView runId="r1" tab="evaluate" tabChosen /></AuthContext.Provider>, { runs: [r], machines: [machine()] });
  await screen.findByTestId("verdict-strip");
  return view;
};
const item = () => screen.getByTestId("item");
const stop = (id: string) => document.querySelector<HTMLElement>(`[data-stop="${id}"]`);
const see = (id: string) => {
  if (!stop(id)) fireEvent.click(within(screen.getByTestId("step-1")).getAllByRole("button")[0] as HTMLElement);
  fireEvent.click(stop(id) as HTMLElement);
};
const decide = () => fireEvent.click(screen.getByRole("button", { name: /^(Go to|Open) the decision$/ }));
const sent = () => calls.filter((call) => call.url === "/api/runs/r1/answers").map((call) => call.body);

describe("a choice that the person answered in an earlier round", () => {
  it("asks only for the new and changed ones, marks them, and lists the kept one last", async () => {
    pack = packWith(later());
    await show();
    expect(screen.getByTestId("step-1-state").textContent).toMatch(/2 questions, 1 accepted before$/);
    expect(item().dataset.item).not.toBe("decision:0");
    const step = screen.getByTestId("step-1");
    expect(step.textContent).toContain("New");
    expect(step.textContent).toContain("Changed after your request");
    const stops = [...step.querySelectorAll<HTMLElement>('[data-stop^="decision:"]')].map((e) => e.dataset.stop);
    expect(stops.at(-1)).toBe("decision:0");
    see("decision:0");
    expect(screen.getByTestId("kept-answer").textContent).toContain("Accepted in the round before.");
    expect(screen.getByTestId("kept-answer").textContent).toContain("The answer is from an earlier change");
    expect(within(item()).queryByRole("button", { name: "Accept" })).toBeNull();
  });

  it.each([
    ["the person who looks", { login: "a1a1a1a1", user: "ana", name: "Ana" }, "Accepted by you in the round before."],
    ["another person", { login: "b2b2b2b2", user: "bob", name: "Bob" }, "Accepted by Bob (user bob) in the round before."],
    ["a user without a name", { login: "b2b2b2b2", user: "bob" }, "Accepted by the user bob in the round before."],
    ["a name typed at the shared login", { login: "c3c3c3c3", name: "Ana" }, "Accepted by a person with the shared login, who typed the name Ana, in the round before."],
    ["a login without a person", { login: "c3c3c3c3" }, "Accepted in the round before."],
  ])("names %s", async (who, by, text) => {
    pack = packWith([entry(0, KEPT, { kept: { report: 1, by } })]);
    await show(ticket(), { id: "ana", name: "Ana" });
    see("decision:0");
    const said = (item().textContent ?? "").replace(/[\u2068\u2069]/g, "");
    expect(said).toContain(text);
    if (who !== "the person who looks") expect(said).not.toMatch(/\bby you\b|\byour? (accepted|decided|answer)/i);
  });

  it("says nowhere that the reader decided what somebody else decided", async () => {
    pack = packWith([entry(0, NEW, { open: false, answer: "accept", by: { login: "b2b2b2b2", user: "bob", name: "Bob" } })]);
    await show(ticket(), { id: "ana", name: "Ana" });
    expect(screen.getByTestId("after-answers").textContent).toContain("The answers are saved.");
    see("decision:0");
    expect(item().textContent).toContain("Decided by a person. Accepted by Bob");
    fireEvent.click(within(screen.getByTestId("step-2")).getAllByRole("button")[0] as HTMLElement);
    fireEvent.click(stop("report") as HTMLElement);
    expect(screen.getByTestId("decided-by-you").textContent).toContain("Decided by a person (1)");
    expect(document.body.textContent).not.toMatch(/by you\b|you decided|you accepted|you answered|your answers/i);
  });

  it("can be opened again and answered", async () => {
    pack = packWith(later());
    await show();
    see("decision:0");
    fireEvent.click(within(item()).getByRole("button", { name: "Open it again" }));
    expect(screen.getByTestId("step-1-state").textContent).toMatch(/3 questions$/);
    see("decision:0");
    fireEvent.click(within(item()).getByRole("button", { name: "Change…" }));
    fireEvent.change(screen.getByLabelText("What should the agent do?"), { target: { value: "Use a semicolon." } });
    decide();
    fireEvent.click(screen.getByRole("button", { name: "Send 1 change to the agent" }));
    await waitFor(() => expect(sent()).toEqual([{ report: 2, answers: [{ entry: 0, decision: KEPT, answer: "change", text: "Use a semicolon." }] }]));
  });
});

describe("after the last answer", () => {
  it("says that the answers are saved and that the agent waits, and leads to the decision", async () => {
    pack = packWith([entry(0, NEW)]);
    await show();
    expect(screen.queryByTestId("after-answers")).toBeNull();
    pack = packWith([entry(0, NEW, { open: false, answer: "accept" })]);
    fireEvent.click(within(item()).getByRole("button", { name: "Accept" }));
    const said = await screen.findByTestId("after-answers");
    expect(said.textContent).toContain("The answers are saved. The agent waits for your decision.");
    fireEvent.click(within(said).getByRole("button", { name: "Open the decision" }));
    expect(await screen.findByTestId("decision")).toBeTruthy();
  });

  it("does not count a change without a text as an answer, nor as a change that is not sent", async () => {
    pack = packWith([entry(0, NEW)]);
    await show();
    fireEvent.click(within(item()).getByRole("button", { name: "Change…" }));
    expect(screen.queryByTestId("after-answers")).toBeNull();
    expect(screen.getByTestId("step-1-state").textContent).toContain("1 question");
    decide();
    expect(screen.queryByTestId("not-sent-yet")).toBeNull();
  });

  it("counts the same changes in the button, in the step and in the line below", async () => {
    pack = packWith([entry(0, KEPT), entry(1, NEW)]);
    await show();
    see("decision:0");
    fireEvent.click(within(item()).getByRole("button", { name: "Change…" }));
    fireEvent.change(screen.getByLabelText("What should the agent do?"), { target: { value: "Use Latin-1." } });
    see("decision:1");
    fireEvent.click(within(item()).getByRole("button", { name: "Change…" }));
    decide();
    expect((screen.getByRole("button", { name: "Send 1 change to the agent" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("not-sent-yet").textContent).toContain("1 change is not sent yet.");
    expect(document.body.textContent).toContain("1 change to send");
    expect(document.body.textContent).not.toMatch(/2 changes/);
  });

  it("names a change that was not sent", async () => {
    pack = packWith([entry(0, NEW)]);
    await show();
    fireEvent.click(within(item()).getByRole("button", { name: "Change…" }));
    fireEvent.change(screen.getByLabelText("What should the agent do?"), { target: { value: "Use Latin-1." } });
    const said = await screen.findByTestId("after-answers");
    expect(said.textContent).toContain("1 change is not sent yet.");
    expect(said.textContent).not.toContain("are saved");
    expect(sent()).toEqual([]);
  });
});

describe("the money for another round", () => {
  const poor = () => ticket({ state: "needs_attention", limits: { max_cost_usd: 6 }, attention_reason: "the review found a blocker" });
  const money = { left_usd: 0.13, min_usd: 0.25, enough_usd: 8, last_round_usd: 1.87 };

  it("is named beside Request changes with $0.13 left, also when the limit did not stop the run", async () => {
    pack = packWith([], { next_round: money });
    await show(poor());
    decide();
    expect(screen.queryByTestId("raise-cost-limit")).toBeNull();
    const said = screen.getByTestId("next-round");
    expect(said.textContent).toContain("$0.13 of the cost limit of $6.00 is left. The agent needs $0.25 to start, so it cannot work on a change now. The last round cost $1.87.");
  });

  it("raises the limit there and starts nothing", async () => {
    pack = packWith([], { next_round: money });
    await show(poor());
    decide();
    fireEvent.click(screen.getByRole("button", { name: "Raise the limit…" }));
    const panel = screen.getByTestId("next-round");
    expect(panel.closest("form")).toBeNull();
    fireEvent.change(within(panel).getByLabelText("New limit (USD)"), { target: { value: "9" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Save the limit" }));
    await waitFor(() => expect(calls).toEqual([{ url: "/api/runs/r1/cost-limit", body: { max_cost_usd: 9 } }]));
  });

  it("rounds the rest down, so that it never looks like enough", () => {
    const said = (left_usd: number) => nextRoundText(poor(), { next_round: { left_usd, min_usd: 0.25, enough_usd: 8 } })?.text;
    expect(said(0.2496)).toContain("$0.24 of the cost limit");
    expect(said(0.13)).toContain("$0.13 of the cost limit");
    expect(said(0.25)).toBeUndefined();
  });

  it("says nothing when enough is left", async () => {
    pack = packWith([], { next_round: { ...money, left_usd: 4 } });
    await show(poor());
    decide();
    expect(screen.queryByTestId("next-round")).toBeNull();
  });
});
