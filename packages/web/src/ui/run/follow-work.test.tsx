// @vitest-environment jsdom
import { LOCAL_COPY_START, type Run } from "@brt/protocol";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine, run, stored } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { RoutedRun } from "../../testing/routed-run.tsx";

const later = (over: Partial<Run>, minute = 1) => ({ type: "run" as const, run: run({ ...over, updated_at: `2027-07-02T00:0${minute}:00.000Z` }) });
const ticket = (over: Partial<Run> = {}): Partial<Run> => ({ kind: "ticket", prompt: undefined, ticket: { number: 12 }, ...over });

let answer: (path: string) => Response | Promise<Response>;
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const posts: string[] = [];

beforeEach(() => {
  posts.length = 0;
  answer = () => reply(202, {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method !== "POST") return reply(404, { error: "not here" });
      posts.push(path);
      return answer(path);
    }),
  );
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "#/");
});

function open(hash: string, over: Partial<Run> = {}) {
  window.history.replaceState(null, "", hash);
  const view = renderWithFeed(<RoutedRun />, { machines: [machine({ online: true, capabilities: [LOCAL_COPY_START] })], runs: [run({ state: "to_evaluate", ...over })] });
  act(() => view.socket.receive({ type: "event", event: stored(1, { type: "message.user", text: "list the test files", source: "human" }) }));
  return view;
}

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
const onTranscript = () => screen.queryByTestId("transcript") !== null;

const send = async () => {
  fireEvent.change(screen.getByLabelText("Follow-up message"), { target: { value: "And how many tests?" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await settle();
};

describe("after an action that gives the run back to the agent", () => {
  it.each(["#/runs/r1", "#/runs/r1?tab=evaluate"])("goes to the work from %s, and back when the run waits again", async (hash) => {
    const { socket } = open(hash);
    const length = window.history.length;
    await send();
    // The run has not started yet: nothing to go to.
    expect(screen.getByTestId("answer-view")).toBeTruthy();
    act(() => socket.receive(later({ state: "running" })));
    await waitFor(() => expect(onTranscript()).toBe(true));
    expect(window.location.hash).toBe("#/runs/r1");
    expect(window.history.length).toBe(length);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("tabpanel", { name: /^Build/ })));
    act(() => socket.receive(later({ state: "to_evaluate" }, 2)));
    expect(screen.getByTestId("answer-view")).toBeTruthy();
  });

  it("goes when the run works before the server has answered", async () => {
    let done: (res: Response) => void = () => undefined;
    answer = () => new Promise<Response>((resolve) => (done = resolve));
    const { socket } = open("#/runs/r1");
    await send();
    act(() => socket.receive(later({ state: "running" })));
    expect(screen.getByTestId("answer-view")).toBeTruthy();
    act(() => done(reply(202, {})));
    await waitFor(() => expect(onTranscript()).toBe(true));
  });

  it("stays when the action is refused, also when somebody else starts the run later", async () => {
    answer = () => reply(409, { error: "The machine is busy." });
    const { socket } = open("#/runs/r1");
    await send();
    expect(screen.getByRole("alert").textContent).toContain("The machine is busy.");
    act(() => socket.receive(later({ state: "running" })));
    await settle();
    expect(screen.getByTestId("answer-view")).toBeTruthy();
  });

  it("stays on the view that the person opened after the action", async () => {
    let done: (res: Response) => void = () => undefined;
    answer = () => new Promise<Response>((resolve) => (done = resolve));
    const { socket } = open("#/runs/r1");
    await send();
    act(() => {
      window.location.hash = "#/runs/r1?tab=stats";
    });
    await settle();
    act(() => done(reply(202, {})));
    act(() => socket.receive(later({ state: "running" })));
    await settle();
    expect(window.location.hash).toBe("#/runs/r1?tab=stats");
  });

  const stopped = ticket({ state: "needs_attention", cost_limit_reached: true, attention_reason: "cost limit", limits: { max_cost_usd: 1 }, stage: "implement" });
  const raise = async (name: string) => {
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    fireEvent.change(screen.getAllByTestId("cost-limit-input").at(-1) as HTMLElement, { target: { value: "9" } });
    fireEvent.click(screen.getAllByRole("button", { name }).at(-1) as HTMLElement);
    await settle();
  };

  it("goes after a raised cost limit that lets a stopped run go on", async () => {
    answer = () => reply(200, later({ ...stopped, state: "running", cost_limit_reached: undefined }).run);
    open("#/runs/r1?tab=stats", stopped);
    await raise("Raise and continue");
    await waitFor(() => expect(onTranscript()).toBe(true));
    expect(posts).toContain("/api/runs/r1/cost-limit");
    expect(window.location.hash).toBe("#/runs/r1");
  });

  it("stays after a new cost limit for a run that no limit stopped", async () => {
    const waiting = ticket({ stage: "evaluate", limits: { max_cost_usd: 1 } });
    answer = () => reply(200, later({ ...waiting, state: "running" }).run);
    open("#/runs/r1?tab=stats", waiting);
    await raise("Save");
    expect(window.location.hash).toBe("#/runs/r1?tab=stats");
  });

  it("goes to Prepare when a stopped run starts from the local copy", async () => {
    const based = ticket({ state: "needs_attention", base_not_fetched: true, stage: "prepare" });
    answer = () => reply(202, later({ ...based, state: "queued" }).run);
    open("#/runs/r1", based);
    fireEvent.click(screen.getByTestId("use-local-copy"));
    await waitFor(() => expect(screen.getByTestId("prepare")).toBeTruthy());
    await settle();
    expect(window.location.hash).toBe("#/runs/r1");
  });
});
