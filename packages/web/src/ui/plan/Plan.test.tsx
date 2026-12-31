// @vitest-environment jsdom
import type { Plan, Run } from "@brt/protocol";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { machine, run, stored } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { RunActions } from "../run/RunActions.tsx";
import { RunView } from "../run/RunView.tsx";
import { RoutedRun } from "../../testing/routed-run.tsx";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

const HASH = "a".repeat(64);
const PLAN: Plan = {
  goal: "Write the report as CSV\u202E.",
  changes: [{ paths: ["src/report.py"], what: "Add the flag, see [docs](http://example.test/x)." }],
  checks: ["The header row is there"],
  not_doing: ["No file output"],
  questions: [
    { question: "Which delimiter?", suggestion: "A comma", why: "The name says so." },
    { question: "Two decimals?", suggestion: "Yes", why: "" },
  ],
};

const ticketRun = (over: Partial<Run> = {}) =>
  run({ kind: "ticket", prompt: undefined, ticket: { number: 12 }, ticket_title: "Add a csv flag", state: "needs_input", stage: "prepare", plan: true, ...over });

const orchestrator = { origin: "orchestrator" } as const;
const requested = (cursor: number, number: number) => stored(cursor, { type: "plan.requested", command_id: `c${cursor}`, number, attempt: 1 }, orchestrator);
const proposed = (cursor: number, number: number, body: { plan?: Plan; problem?: string; text?: string } = { plan: PLAN }) =>
  stored(cursor, { type: "plan.proposed", number, hash: HASH, ...body }, orchestrator);
const decided = (cursor: number, decision: "approve" | "change", text?: string) =>
  stored(cursor, { type: "plan.decided", number: 1, hash: HASH, decision, ...(text === undefined ? {} : { text }), by: { login: "0a1b2c3d" } }, orchestrator);

function show(over: Partial<Run> = {}, events = [requested(1, 1), proposed(2, 1)], online = true) {
  const view = renderWithFeed(<RunView runId="r1" tabChosen={false} />, { machines: [machine({ online })], runs: [ticketRun(over)] });
  const send = (...list: typeof events) => act(() => list.forEach((event) => view.socket.receive({ type: "event", event })));
  send(...events);
  act(() => view.socket.receive({ type: "subscribed", run_id: "r1" }));
  return { ...view, send };
}

const answerWith = (status: number, body: unknown) => {
  const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, sent: () => fetchMock.mock.calls.filter(([path]) => path.endsWith("/plan")).map(([, init]) => JSON.parse(String(init?.body)) as unknown) };
};

const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const page = () => screen.getByTestId("plan");

describe("a plan that waits", () => {
  it("shows the planned changes before the questions, with hidden characters as codes and no link", () => {
    show();
    const text = page().textContent ?? "";
    const order = ["Goal", "What changes", "How it is tested", "What it does not do", "2 questions for you"].map((part) => text.indexOf(part));
    expect(order.every((at, i) => at >= 0 && (i === 0 || at > (order[i - 1] as number)))).toBe(true);
    expect(text).toContain("\\u202E");
    expect(text).not.toContain("\u202E");
    expect(text).toContain("Nothing here was checked.");
    expect(within(page()).queryByRole("link", { name: "docs" })).toBeNull();
    expect(screen.getByText("No code is written yet.")).toBeTruthy();
  });

  it("formats the text of the plan without a link or a picture, and gives it as it is written", () => {
    const plan: Plan = { ...PLAN, goal: "Write **CSV**, see https://a.example/x and ![p](https://t.example/p.png)", checks: ["Run `npm test`"] };
    show({}, [requested(1, 1), proposed(2, 1, { plan })]);
    expect(page().querySelector("strong")?.textContent).toBe("CSV");
    expect(page().querySelector("code")?.textContent).toBe("npm test");
    expect(page().querySelector("img, a[href^='http']")).toBeNull();
    expect(page().textContent).toContain("https://a.example/x");
    fireEvent.click(button("Show as written"));
    expect(page().textContent).toContain(plan.goal);
    expect(page().textContent).toContain("Run `npm test`");
  });

  it("says that the run keeps the ticket as it was read, and nothing of it for a typed task", () => {
    const line = "Later changes of the ticket are not in this run.";
    show();
    expect(screen.getByText(line)).toBeTruthy();
    cleanup();
    show({ ticket: undefined, task: { title: "Add a csv flag", text: "" } });
    expect(screen.queryByText(line)).toBeNull();
  });

  it("names on the button what is approved, and sends only the answers of the person", async () => {
    const api = answerWith(200, ticketRun({ state: "running" }));
    show();
    expect(button("Approve with 2 suggestions").disabled).toBe(false);
    fireEvent.click(screen.getAllByRole("button", { name: "Answer…" })[1] as HTMLElement);
    const field = screen.getByLabelText("Your answer");
    expect(document.activeElement).toBe(field);
    expect(button("Approve with 1 answer and 1 suggestion").disabled).toBe(true);
    expect(screen.getByText("Write your answer, or take the suggestion.")).toBeTruthy();
    fireEvent.change(field, { target: { value: "No, three" } });
    fireEvent.click(button("Take the suggestion"));
    fireEvent.click(button("Approve with 1 answer and 1 suggestion"));
    await waitFor(() => expect(api.sent()).toEqual([{ number: 1, hash: HASH, decision: "approve", answers: [{ question: 1, answer: "No, three" }] }]));
  });

  it("asks for a new plan with a correction", async () => {
    const api = answerWith(200, ticketRun({ state: "running" }));
    show();
    fireEvent.click(button("Correct the plan…"));
    const field = screen.getByLabelText("What must be different in the plan?");
    expect(button("Ask for a new plan").disabled).toBe(true);
    fireEvent.change(field, { target: { value: "Use a semicolon" } });
    fireEvent.click(button("Ask for a new plan"));
    await waitFor(() => expect(api.sent()).toEqual([{ number: 1, hash: HASH, decision: "change", text: "Use a semicolon" }]));
  });

  it("keeps what was typed through a reload", () => {
    show();
    fireEvent.click(screen.getAllByRole("button", { name: "Answer…" })[0] as HTMLElement);
    fireEvent.change(screen.getByLabelText("Your answer"), { target: { value: "A tab" } });
    cleanup();
    show();
    expect((screen.getByLabelText("Your answer") as HTMLTextAreaElement).value).toBe("A tab");
  });

  it("says that there is a newer plan and shows the typed text until it is discarded", () => {
    const view = show();
    fireEvent.click(screen.getAllByRole("button", { name: "Answer…" })[0] as HTMLElement);
    fireEvent.change(screen.getByLabelText("Your answer"), { target: { value: "A tab" } });
    view.send(decided(3, "change", "Again"), requested(4, 2), proposed(5, 2));
    expect(screen.getByRole("heading", { name: "Plan 2" })).toBeTruthy();
    const kept = screen.getByTestId("kept-text");
    expect(kept.textContent).toContain("There is a newer plan. What you typed for plan 1 was not sent:");
    expect(kept.textContent).toContain("A tab");
    fireEvent.click(button("Discard this text"));
    expect(screen.queryByTestId("kept-text")).toBeNull();
  });

  it("says that the plan was decided elsewhere and keeps the typed text", () => {
    const view = show();
    fireEvent.click(button("Correct the plan…"));
    fireEvent.change(screen.getByLabelText("What must be different in the plan?"), { target: { value: "Less code" } });
    view.send(decided(3, "approve"));
    act(() => view.socket.receive({ type: "run", run: ticketRun({ state: "running" }) }));
    expect(screen.getByTestId("plan-status").textContent).toContain("The approved plan");
    expect(screen.getByTestId("kept-text").textContent).toContain("This plan was already decided.");
    expect(screen.getByTestId("kept-text").textContent).toContain("Less code");
  });

  it("shows the answer of the server when a decision is refused", async () => {
    answerWith(409, { error: "This plan was already decided." });
    show();
    fireEvent.click(button("Approve with 2 suggestions"));
    await waitFor(() => expect(within(screen.getByTestId("plan-bar")).getByText("This plan was already decided.")).toBeTruthy());
  });

  it("offers the limit first when too little is left of it", () => {
    show({ limits: { max_cost_usd: 0.4 }, usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.3 } });
    expect(screen.getByTestId("plan-limit").textContent).toContain("Too little is left of the cost limit of $0.40");
    expect(button("Raise the limit")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Approve with/ })).toBeNull();
  });

  it("offers no raised limit for a run over several repos, which cannot have one", () => {
    show({ workspace: "work", limits: { max_cost_usd: 0.4 }, usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.3 } });
    expect(screen.getByTestId("plan-limit").textContent).toContain("cannot raise it: stop the run");
    expect(screen.queryByRole("button", { name: /^(Raise|Approve)/ })).toBeNull();
    cleanup();
    show({ workspace: "work", state: "needs_attention", cost_limit_reached: true, limits: { max_cost_usd: 1 } }, [requested(1, 1)]);
    expect(screen.getByTestId("plan-status").textContent).toContain("cannot raise its cost limit");
    expect(screen.queryByRole("button", { name: /^Raise/ })).toBeNull();
    expect(button("Stop this run")).toBeTruthy();
  });

  it("sends nothing for a text with nothing to see", () => {
    show();
    fireEvent.click(screen.getAllByRole("button", { name: "Answer…" })[0] as HTMLElement);
    fireEvent.change(screen.getByLabelText("Your answer"), { target: { value: "\u200B \u2800" } });
    expect(button("Approve with 1 answer and 1 suggestion").disabled).toBe(true);
    fireEvent.click(button("Correct the plan…"));
    fireEvent.change(screen.getByLabelText("What must be different in the plan?"), { target: { value: "\u200B" } });
    expect(button("Ask for a new plan").disabled).toBe(true);
  });

  it("says that the worker is away and can still be decided", () => {
    show({}, undefined, false);
    expect(screen.getByTestId("plan-bar").textContent).toContain("The worker atlas is away. You can decide now");
    expect(button("Approve with 2 suggestions").disabled).toBe(false);
  });

  it("offers to ask again or to go on when the plan cannot be read", async () => {
    const api = answerWith(200, ticketRun({ state: "running" }));
    show({}, [requested(1, 1), proposed(2, 1, { problem: "no fenced json block", text: "I cannot say yet." })]);
    expect(screen.getByRole("heading", { name: "The agent gave no plan that can be read" })).toBeTruthy();
    expect(screen.getByTestId("plan-answer").textContent).toBe("I cannot say yet.");
    expect(screen.queryByRole("button", { name: /^Approve/ })).toBeNull();
    fireEvent.click(button("Go on without a plan…"));
    fireEvent.click(button("Go on without a plan"));
    await waitFor(() => expect(api.sent()).toEqual([{ number: 1, hash: HASH, decision: "without" }]));
  });
});

describe("a plan that does not wait", () => {
  const status = () => screen.getByTestId("plan-status").textContent;

  it("is being written", () => {
    show({ state: "running" }, [requested(1, 1)]);
    expect(status()).toContain("The agent writes the plan");
    expect(screen.queryByTestId("plan")).toBeNull();
  });

  it("stopped the run at its cost limit", () => {
    show({ state: "needs_attention", cost_limit_reached: true, limits: { max_cost_usd: 1 } }, [requested(1, 1)]);
    expect(status()).toContain("Stopped at its cost limit before a plan was approved");
    expect(button("Raise and continue")).toBeTruthy();
  });

  it("stopped to a person with no plan approved: offers only to stop it", () => {
    const api = answerWith(202, ticketRun({ state: "discarded" }));
    const reason = "the server held back session.input: no person approved a plan of this run. Stop the run and start a new one.";
    show({ state: "needs_attention", attention_reason: reason });
    expect(status()).toContain("The run stopped before a plan was approved");
    expect(status()).toContain("Stop the run and start a new one.");
    expect(screen.queryByRole("button", { name: /^(Approve|Correct|Request changes|Raise)/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    fireEvent.click(button("Stop this run"));
    fireEvent.click(button("Stop run"));
    return waitFor(() => expect(api.fetchMock.mock.calls.some(([path]) => path.endsWith("/stop"))).toBe(true));
  });

  it("stays readable after the run was stopped at it", () => {
    show({ state: "discarded" });
    expect(status()).toContain("The run was stopped at the plan");
    expect(status()).toContain("No file output");
  });
});

describe("what was typed is not dropped", () => {
  const correction = () => screen.getByLabelText("What must be different in the plan?") as HTMLTextAreaElement;

  it("keeps a correction through Escape and Cancel, and ignores the Escape of an input method", () => {
    show();
    fireEvent.click(button("Correct the plan…"));
    fireEvent.change(correction(), { target: { value: "Less code" } });
    fireEvent.keyDown(correction(), { key: "Escape", isComposing: true });
    expect(correction().value).toBe("Less code");
    fireEvent.keyDown(correction(), { key: "Escape" });
    expect(screen.queryByLabelText("What must be different in the plan?")).toBeNull();
    expect(document.activeElement).toBe(button("Correct the plan…"));
    fireEvent.click(button("Correct the plan…"));
    expect(correction().value).toBe("Less code");
    fireEvent.click(button("Cancel"));
    fireEvent.click(button("Correct the plan…"));
    expect(correction().value).toBe("Less code");
  });

  it("brings an undone answer back", () => {
    show();
    const answer = () => fireEvent.click(screen.getAllByRole("button", { name: "Answer…" })[0] as HTMLElement);
    answer();
    fireEvent.change(screen.getByLabelText("Your answer"), { target: { value: "A tab" } });
    fireEvent.click(button("Undo"));
    answer();
    expect((screen.getByLabelText("Your answer") as HTMLTextAreaElement).value).toBe("A tab");
  });

  it("keeps what was typed while the decision was on its way", async () => {
    let reply: (answer: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (reply = resolve))));
    show();
    fireEvent.click(screen.getAllByRole("button", { name: "Answer…" })[0] as HTMLElement);
    fireEvent.change(screen.getByLabelText("Your answer"), { target: { value: "A tab" } });
    fireEvent.click(button(/^Approve with/));
    fireEvent.change(screen.getByLabelText("Your answer"), { target: { value: "A tab, please" } });
    await act(async () => reply(new Response(JSON.stringify(ticketRun({ state: "running" })), { status: 202, headers: { "content-type": "application/json" } })));
    await waitFor(() => expect(sessionStorage.getItem(Object.keys(sessionStorage)[0] ?? "") ?? "").toContain("A tab, please"));
  });
});

describe("the focus", () => {
  const heading = (name: string | RegExp) => screen.getByRole("heading", { name });
  const later = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
  const said = () => screen.getByTestId("plan-said").textContent;

  it.each([
    ["an approval", () => [decided(3, "approve")], "The approved plan", "The plan is approved.", "running"],
    ["a correction", () => [decided(3, "change", "Again"), requested(4, 2)], "The agent writes a new plan", "The agent writes a new plan.", "running"],
    ["a new plan", () => [decided(3, "change", "Again"), requested(4, 2), proposed(5, 2)], "Plan 2", "Plan 2 is there.", "needs_input"],
  ])("goes to the heading of what is there after %s", async (_, events, name, words, state) => {
    const view = show();
    button(/^Approve with/).focus();
    (document.activeElement as HTMLElement).blur();
    view.send(...events());
    act(() => view.socket.receive({ type: "run", run: ticketRun({ state: state as Run["state"] }) }));
    await later();
    expect(document.activeElement).toBe(heading(name));
    expect(said()).toBe(words);
  });

  it("goes to the heading after a stop", async () => {
    const view = show();
    act(() => view.socket.receive({ type: "run", run: ticketRun({ state: "discarded" }) }));
    await later();
    expect(document.activeElement).toBe(heading("The run was stopped at the plan"));
    expect(said()).toBe("The run was stopped.");
  });

  it("is left alone when the page only loads", async () => {
    show();
    await later();
    expect(document.activeElement).toBe(document.body);
    expect(said()).toBe("");
  });
});

describe("a plan that replaced the one being read", () => {
  it("is not approved by the next press", async () => {
    const api = answerWith(202, ticketRun({ state: "running" }));
    const view = show();
    view.send(decided(3, "change", "Again"), requested(4, 2), proposed(5, 2));
    expect(screen.getByTestId("plan-bar").textContent).toContain("Plan 2 replaced the plan you were reading.");
    expect(screen.queryByRole("button", { name: /^Approve/ })).toBeNull();
    fireEvent.click(button("Read plan 2"));
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Plan 2" }));
    expect(api.sent()).toEqual([]);
    expect(button(/^Approve with/).disabled).toBe(false);
  });

  it("is not announced after the person asked for it", async () => {
    answerWith(202, ticketRun({ state: "running" }));
    const view = show();
    fireEvent.click(button("Correct the plan…"));
    fireEvent.change(screen.getByLabelText("What must be different in the plan?"), { target: { value: "Again" } });
    fireEvent.click(button("Ask for a new plan"));
    await waitFor(() => expect(screen.queryByLabelText("What must be different in the plan?")).toBeNull());
    view.send(decided(3, "change", "Again"), requested(4, 2), proposed(5, 2));
    act(() => view.socket.receive({ type: "run", run: ticketRun({ updated_at: "2027-01-01T00:00:00.000Z" }) }));
    expect(screen.getByTestId("plan-bar").textContent).not.toContain("replaced");
  });
});

describe("what the review found", () => {
  it("does not send a person to questions when a plan names no change", () => {
    show({}, [requested(1, 1), proposed(2, 1, { plan: { ...PLAN, changes: [] } })]);
    expect(page().textContent).toContain("The plan names no change. If you approve it, the agent writes the code now");
    expect(page().textContent).not.toContain("answer its questions first");
    expect(button("Correct the plan…").dataset.variant).toBe("default");
    expect(button(/^Approve with/).dataset.variant).toBe("outline");
  });

  it("drops the old refusal once the limit is raised", async () => {
    answerWith(409, { error: "Less than $0.25 is left of the cost limit of $1.00. Raise the limit." });
    const view = show({ limits: { max_cost_usd: 1 } });
    fireEvent.click(button(/^Approve with/));
    await waitFor(() => expect(screen.getByTestId("plan-limit")).toBeTruthy());
    act(() => view.socket.receive({ type: "run", run: ticketRun({ limits: { max_cost_usd: 3 } }) }));
    await waitFor(() => expect(screen.queryByTestId("plan-limit")).toBeNull());
    expect(screen.queryByText(/Less than \$0.25/)).toBeNull();
  });

  it("does not speak of a newer plan while there is only a request", () => {
    const view = show();
    fireEvent.click(screen.getAllByRole("button", { name: "Answer…" })[0] as HTMLElement);
    fireEvent.change(screen.getByLabelText("Your answer"), { target: { value: "A tab" } });
    act(() => view.socket.receive({ type: "run", run: ticketRun({ state: "running" }) }));
    view.send(decided(3, "change", "Again"), requested(4, 2));
    expect(screen.getByTestId("kept-text").textContent).toContain("A new plan was asked for.");
  });

  it("does not call the decision of another person yours", () => {
    const view = show();
    view.send(stored(3, { type: "plan.decided", number: 1, hash: HASH, decision: "approve", answers: [{ question: "Which delimiter?", answer: "A tab", own: true }], by: { login: "0a1b2c3d", name: "Ann" } }, orchestrator));
    act(() => view.socket.receive({ type: "run", run: ticketRun({ state: "running" }) }));
    const text = screen.getByTestId("plan-status").textContent ?? "";
    expect(text).toContain("Own answer: A tab");
    expect(text).not.toMatch(/\b[Yy]ou(r)?\b/);
  });

  it("does not offer to stop an approved run while its events are still coming", () => {
    const view = renderWithFeed(<RunView runId="r1" tabChosen={false} />, { machines: [machine()], runs: [ticketRun({ state: "needs_attention" })] });
    const send = (...list: ReturnType<typeof requested>[]) => act(() => list.forEach((event) => view.socket.receive({ type: "event", event })));
    send(requested(1, 1), proposed(2, 1));
    expect(screen.queryByRole("button", { name: "Stop this run" })).toBeNull();
    send(decided(3, "approve"));
    act(() => view.socket.receive({ type: "subscribed", run_id: "r1" }));
    expect(screen.queryByTestId("plan-status")).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop this run" })).toBeNull();
  });
});

describe("Stop on a small screen", () => {
  it("stays in the small header while a plan waits, as the page speaks of it", () => {
    renderWithFeed(<RunActions run={ticketRun()} compact />, { machines: [machine()] });
    expect((button("Stop").closest("div.flex-col") as HTMLElement).className).not.toContain("max-sm:hidden");
  });
});

describe("the feed", () => {
  it("knows which events are complete, and that they are not after a lost connection", () => {
    const { store, socket } = renderWithFeed(<span />);
    expect(store.getState().replayed.r1).toBeUndefined();
    act(() => store.watchRun("r1"));
    act(() => socket.receive({ type: "subscribed", run_id: "r1" }));
    expect(store.getState().replayed.r1).toBe("current");
    act(() => socket.drop());
    expect(store.getState().replayed.r1).toBe("stale");
  });
});

describe("after a decision about a plan", () => {
  afterEach(() => window.history.replaceState(null, "", "#/"));

  const routed = (hash: string) => {
    window.history.replaceState(null, "", hash);
    const view = renderWithFeed(<RoutedRun />, { machines: [machine({ online: true })], runs: [ticketRun()] });
    act(() => [requested(1, 1), proposed(2, 1)].forEach((event) => view.socket.receive({ type: "event", event })));
    act(() => view.socket.receive({ type: "subscribed", run_id: "r1" }));
    return view;
  };

  it.each(["#/runs/r1", "#/runs/r1?tab=prepare"])("goes to Build after an approval from %s", async (hash) => {
    answerWith(202, ticketRun({ state: "running", stage: "implement", updated_at: "2027-07-02T00:00:00.000Z" }));
    const view = routed(hash);
    fireEvent.click(button(/^Approve/));
    // The events can come after the answer of the server.
    await waitFor(() => expect(window.location.hash).toBe("#/runs/r1"));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 40)));
    act(() => view.socket.receive({ type: "event", event: decided(3, "approve") }));
    await waitFor(() => expect(screen.getByTestId("transcript")).toBeTruthy());
    expect(window.location.hash).toBe("#/runs/r1");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("tabpanel", { name: /^Build/ })));
  });

  it("stays at Prepare after a change to the plan, where the agent works", async () => {
    const api = answerWith(202, ticketRun({ state: "running", updated_at: "2027-07-02T00:00:00.000Z" }));
    const view = routed("#/runs/r1?tab=prepare");
    fireEvent.click(button("Correct the plan…"));
    fireEvent.change(screen.getByLabelText("What must be different in the plan?"), { target: { value: "Less code" } });
    fireEvent.click(button("Ask for a new plan"));
    await waitFor(() => expect(api.sent()).toHaveLength(1));
    act(() => [decided(3, "change", "Less code"), requested(4, 2)].forEach((event) => view.socket.receive({ type: "event", event })));
    await waitFor(() => expect(window.location.hash).toBe("#/runs/r1"));
    expect(screen.getByTestId("prepare")).toBeTruthy();
    expect(screen.queryByTestId("transcript")).toBeNull();
  });
});
