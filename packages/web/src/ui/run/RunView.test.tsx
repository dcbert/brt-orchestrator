// @vitest-environment jsdom
import type { Run, RunState } from "@brt/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeedProvider } from "../../feed/react.tsx";
import { createFeedStore } from "../../feed/store.ts";
import { UNCAPTURED_NOTE, UNCAPTURED_SHORT } from "../../board/model.ts";
import { fakeNetwork, machine, run, stored } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { GatesPanel } from "./Pipeline.tsx";
import { baseText, composerState, known, localCopyWarnings, typedTaskBase, RunView } from "./RunView.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

const stubFetch = () => {
  const fetchMock = vi.fn<(path: string) => Promise<Response>>(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

const recorded = [
  stored(1, { type: "session.started", model: "claude-opus-5-5", cwd: "/w/solar", permission_mode: "dontAsk" }),
  stored(2, { type: "message.user", text: "list the test files", source: "human" }),
  stored(3, { type: "tool.started", tool_use_id: "t1", name: "Bash", input: { command: "ls tests" } }),
  stored(4, { type: "tool.finished", tool_use_id: "t1", is_error: false, output: "test_a.py\ntest_b.py", truncated: false }),
  stored(5, { type: "agent.started", agent_type: "repo-scout", parent_agent_id: null, description: "Look for fixtures" }, { agent_id: "a1" }),
  stored(6, { type: "tool.started", tool_use_id: "t2", name: "Read", input: { file_path: "/w/solar/missing.py" } }, { agent_id: "a1" }),
  stored(7, { type: "tool.finished", tool_use_id: "t2", is_error: true, output: "File does not exist.", truncated: false }, { agent_id: "a1" }),
  stored(8, { type: "agent.ended", outcome: "completed" }, { agent_id: "a1" }),
  stored(9, { type: "message.assistant", text: "There are 2 test files:\n```\ntest_a.py\ntest_b.py\n```" }),
  stored(10, { type: "turn.ended", outcome: "success", num_turns: 3, duration_ms: 4200 }),
];

function renderRun(state: RunState, machineOver: { online: boolean } | null = { online: true }, runOver: Partial<Run> = {}) {
  const net = fakeNetwork();
  const store = createFeedStore({ url: "ws://x/api/feed", ...net });
  store.start();
  const socket = net.sockets[0];
  if (!socket) throw new Error("no socket");
  act(() => {
    socket.open();
    if (machineOver) socket.receive({ type: "machine", machine: machine(machineOver) });
    socket.receive({ type: "run", run: run({ state, ...runOver }) });
    socket.receive({ type: "ready" });
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FeedProvider store={store}>
        <RunView runId="r1" />
      </FeedProvider>
    </QueryClientProvider>,
  );
  act(() => {
    for (const e of recorded) socket.receive({ type: "event", event: e });
  });
  return { socket, store };
}

const composer = () => screen.getByLabelText<HTMLTextAreaElement>("Follow-up message");

describe("RunView", () => {
  it("renders the recorded transcript and subscribes to the run", () => {
    const { socket } = renderRun("to_evaluate");
    expect(socket.sent).toContainEqual({ type: "subscribe", run_id: "r1", after: 0 });
    expect(within(screen.getByTestId("transcript")).getByText("list the test files")).toBeTruthy();
    expect(screen.getByText("ls tests")).toBeTruthy();
    expect(screen.getByText("repo-scout")).toBeTruthy();
    expect(screen.getByText("/w/solar/missing.py")).toBeTruthy();
    expect(document.querySelector('[data-tool-status="error"]')).toBeTruthy();
    expect(screen.getByText(/^Turn finished/)).toBeTruthy();
    expect(screen.getByText(/test_a\.py\s+test_b\.py/, { selector: "code" })).toBeTruthy();
    expect(screen.getByText("atlas")).toBeTruthy();
  });

  it("shows the working time without the wait for a person, and the time since creation, in the details", async () => {
    const details = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Details" }));
      return within(await screen.findByRole("dialog", { name: "Details of the run" }));
    };
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000 - 30_000).toISOString();
    renderRun("to_evaluate", { online: true }, { created_at: ago(9), started_at: ago(8), worked_ms: 31_000, waits_since: ago(7), updated_at: ago(0) });
    expect((await details()).getByText("Working time").nextElementSibling?.textContent).toBe("31s");
    cleanup();
    renderRun("running", { online: true }, { created_at: ago(3), started_at: ago(2), worked_ms: 0, works_since: ago(1) });
    const open = await details();
    expect(open.getByText("Working time").nextElementSibling?.textContent).toMatch(/^1h 0\dm$/);
    expect(open.getByText(/since creation/).textContent).toMatch(/\(3h 0\dm since creation\)$/);
    cleanup();
    renderRun("running", { online: true }, { created_at: ago(3) });
    expect((await details()).getByText("Duration").nextElementSibling?.textContent).toMatch(/^3h 0\dm$/);
    cleanup();
    renderRun("running", { online: true }, { created_at: ago(3), started_at: ago(1) });
    const known = await details();
    expect(known.queryByText("Working time")).toBeNull();
    expect(known.getByText("Duration").nextElementSibling?.textContent).toMatch(/^1h 0\dm$/);
  });

  it("opens a tool card to show its output", () => {
    renderRun("to_evaluate");
    fireEvent.click(screen.getByText("ls tests"));
    expect(screen.getByText(/test_a\.py\s+test_b\.py/, { selector: "pre" })).toBeTruthy();
  });

  it.each([
    ["to_evaluate", true],
    ["needs_attention", true],
    ["running", false],
    ["queued", false],
    ["discarded", false],
    ["failed", false],
  ] as const)("composer in state %s enabled=%s", (state, enabled) => {
    renderRun(state);
    expect(composerState(state).enabled).toBe(enabled);
    if (enabled) {
      expect(composer().disabled).toBe(false);
    } else {
      expect(screen.queryByLabelText("Follow-up message")).toBeNull();
      expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
      expect(screen.getByTestId("composer-off").textContent).toContain(composerState(state).reason);
    }
  });

  it("shows Interrupt only while running and asks before Stop in a dialog that focuses Cancel", async () => {
    renderRun("running");
    expect(screen.getByRole("button", { name: "Interrupt" })).toBeTruthy();
    const stop = screen.getByRole("button", { name: "Stop" });
    act(() => stop.focus());
    fireEvent.click(stop);
    const dialog = within(screen.getByRole("alertdialog", { name: "Stop this run for good?" }));
    expect(dialog.getByRole("button", { name: "Stop run" })).toBeTruthy();
    await vi.waitFor(() => expect(document.activeElement).toBe(dialog.getByRole("button", { name: "Cancel" })));
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(stop));
  });

  it("does not stop the run on a double click or two Enter presses on Stop", async () => {
    const fetchMock = stubFetch();
    renderRun("running");
    const stop = screen.getByRole("button", { name: "Stop" });
    fireEvent.click(stop);
    fireEvent.click(stop);
    fireEvent.doubleClick(stop);
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Cancel"));
    fireEvent.click(document.activeElement as HTMLElement);
    await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    act(() => stop.focus());
    fireEvent.keyDown(stop, { key: "Enter" });
    fireEvent.click(stop);
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Cancel"));
    // The second Enter lands on Cancel, which has the focus.
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter" });
    fireEvent.click(document.activeElement as HTMLElement);
    await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops the run only from the confirmation in the dialog", async () => {
    const fetchMock = stubFetch();
    renderRun("running");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Stop run" }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/api/runs/r1/stop");
    await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("closes the Stop dialog with one Escape", async () => {
    renderRun("running");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    const dialog = screen.getByRole("alertdialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("disables Stop while the run is delivering and its machine is online", () => {
    renderRun("delivering");
    const stop = screen.getByRole("button", { name: "Stop" }) as HTMLButtonElement;
    expect(stop.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(stop.getAttribute("aria-describedby") ?? "")?.textContent).toBe("The run is being delivered. Wait for the result.");
  });

  it.each([
    ["the machine is offline", { online: false }],
    ["the machine is not in the feed", null],
  ] as const)("keeps Stop enabled while delivering when %s", (_name, machineOver) => {
    renderRun("delivering", machineOver);
    expect((screen.getByRole("button", { name: "Stop" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("disables the Stop run confirmation when the run starts delivering", () => {
    const { socket } = renderRun("running");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect((screen.getByRole("button", { name: "Stop run" }) as HTMLButtonElement).getAttribute("aria-disabled")).toBe("false");
    act(() => socket.receive({ type: "run", run: run({ state: "delivering", updated_at: "2026-12-13T12:00:00.000Z" }) }));
    const confirm = screen.getByRole("button", { name: "Stop run" });
    expect(confirm.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(confirm.getAttribute("aria-describedby") ?? "")?.textContent).toBe("The run is being delivered. Wait for the result.");
  });

  it("describes the disabled Stop for assistive technology", () => {
    renderRun("delivering");
    const stop = screen.getByRole("button", { name: "Stop" });
    expect(stop.getAttribute("aria-describedby")).toBeTruthy();
    expect(document.getElementById(stop.getAttribute("aria-describedby") ?? "")?.textContent).toBe("The run is being delivered. Wait for the result.");
  });

  it.each([
    ["the machine is offline", { online: false }, "machine atlas is offline"],
    ["the machine is not in the feed", null, "machine m1 is offline"],
  ] as const)("disables Interrupt with the host name in the reason when %s", (_name, machineOver, reason) => {
    renderRun("running", machineOver);
    const interrupt = screen.getByRole("button", { name: "Interrupt" });
    expect(interrupt.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(interrupt.getAttribute("aria-describedby") ?? "")?.textContent).toBe(reason);
    expect(screen.getByText(reason).className).not.toContain("sr-only");
  });

  it("keeps a blocked Interrupt reachable by keyboard and does nothing when it is clicked", async () => {
    const fetchMock = stubFetch();
    renderRun("running", { online: false });
    const interrupt = screen.getByRole("button", { name: "Interrupt" }) as HTMLButtonElement;
    expect(interrupt.disabled).toBe(false);
    act(() => interrupt.focus());
    expect(document.activeElement).toBe(interrupt);
    fireEvent.click(interrupt);
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps a blocked Stop reachable by keyboard and does not ask for confirmation when it is clicked", () => {
    renderRun("delivering");
    const stop = screen.getByRole("button", { name: "Stop" }) as HTMLButtonElement;
    expect(stop.disabled).toBe(false);
    act(() => stop.focus());
    expect(document.activeElement).toBe(stop);
    expect(screen.getByText("The run is being delivered. Wait for the result.").className).not.toContain("sr-only");
    fireEvent.click(stop);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("does not stop the run when the blocked Stop run is clicked", async () => {
    const fetchMock = stubFetch();
    const { socket } = renderRun("running");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    act(() => socket.receive({ type: "run", run: run({ state: "delivering", updated_at: "2026-12-13T12:00:00.000Z" }) }));
    fireEvent.click(screen.getByRole("button", { name: "Stop run" }));
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("calls the interrupt endpoint when Interrupt is not blocked", async () => {
    const fetchMock = stubFetch();
    renderRun("running");
    fireEvent.click(screen.getByRole("button", { name: "Interrupt" }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/api/runs/r1/interrupt");
  });

  it("disables Interrupt while the run has no session", () => {
    renderRun("running", { online: true }, { session_id: null });
    const interrupt = screen.getByRole("button", { name: "Interrupt" });
    expect(interrupt.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(interrupt.getAttribute("aria-describedby") ?? "")?.textContent).toBe("run has no session yet");
  });

  it.each([
    ["the machine is offline", { online: false }, "machine atlas is offline"],
    ["the machine is not in the feed", null, "machine m1 is offline"],
  ] as const)("disables the composer in to_evaluate with the reason of the server when %s", (_name, machineOver, reason) => {
    renderRun("to_evaluate", machineOver);
    expect(screen.queryByLabelText("Follow-up message")).toBeNull();
    expect(screen.getByTestId("composer-off").textContent).toContain(reason);
  });

  it("disables the composer in needs_attention while the run has no session", () => {
    renderRun("needs_attention", { online: true }, { session_id: null });
    expect(screen.queryByLabelText("Follow-up message")).toBeNull();
    expect(screen.getByTestId("composer-off").textContent).toContain("run has no session yet");
  });

  it("hides Interrupt when the turn has ended", () => {
    renderRun("to_evaluate");
    expect(screen.queryByRole("button", { name: "Interrupt" })).toBeNull();
  });

  it("names the change request of a GitLab run a merge request", () => {
    renderRun("delivered", { online: true }, { kind: "ticket", prompt: undefined, ticket: { number: 12 }, forge: "gitlab", pr_url: "https://gitlab.example.com/g/r/-/merge_requests/4" });
    expect(screen.getByText("Merge request")).toBeTruthy();
    expect(screen.getByRole("link", { name: "MR !4" }).getAttribute("href")).toBe("https://gitlab.example.com/g/r/-/merge_requests/4");
    expect(screen.queryByText("Pull request")).toBeNull();
  });

  it("shows the badges of the merge step in the header of a run that a person approved", () => {
    const merge = { state: "refused", delivered_commit: "c".repeat(40), method: "merge", since: "2026-12-13T12:00:00.000Z" } as const;
    renderRun("delivered", { online: true }, { kind: "ticket", prompt: undefined, ticket: { number: 12 }, merge, earlier_merge: { ...merge, state: "merged" } });
    expect(screen.getByText("Merge refused")).toBeTruthy();
    expect(screen.getByText("Earlier change merged")).toBeTruthy();
    expect(screen.queryByText("Delivered automatically")).toBeNull();
  });

  it("shows each change request of a delivered workspace run with its state", () => {
    renderRun("delivered", { online: true }, {
      kind: "ticket",
      prompt: undefined,
      ticket: { number: 12 },
      workspace: "work",
      change_requests: [
        { repo: "api", project: "o/api", url: "https://github.com/o/api/pull/3", state: "open", checks: "pending" },
        { repo: "web", project: "o/web", url: "https://github.com/o/web/pull/4", state: "merged", no_longer_changed: true },
      ],
    });
    expect(screen.getByText("api", { selector: "dt" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "PR #4" }).getAttribute("href")).toBe("https://github.com/o/web/pull/4");
    expect(screen.getByTestId("cr-status-api").textContent).toContain("checks pending");
    expect(screen.getByTestId("cr-status-web").textContent).toContain("Merged");
    expect(screen.getByText("not part of the change any more")).toBeTruthy();
  });

  it("says when a run does not exist", () => {
    const net = fakeNetwork();
    const store = createFeedStore({ url: "ws://x", ...net });
    store.start();
    act(() => {
      net.sockets[0]?.open();
      net.sockets[0]?.receive({ type: "ready" });
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <FeedProvider store={store}>
          <RunView runId="nope" />
        </FeedProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByText("Run not found")).toBeTruthy();
  });

  it.each(["running", "ended"] as const)("shows a terminal session (%s) read-only: no composer, stop, interrupt, evaluate or priority", async (state) => {
    const net = fakeNetwork();
    const store = createFeedStore({ url: "ws://x", ...net });
    store.start();
    const terminalEvents = [
      stored(1, { type: "session.started", model: "claude-opus-5-5", cwd: "/home/dev/solar", permission_mode: "default" }, { run_id: "term-1" }),
      stored(2, { type: "message.user", text: "why does the probe hang", source: "human" }, { run_id: "term-1" }),
      stored(3, { type: "tool.started", tool_use_id: "t1", name: "Bash", input: { command: "pytest -x" } }, { run_id: "term-1" }),
      stored(4, { type: "tool.finished", tool_use_id: "t1", is_error: false, output: "1 passed", truncated: false }, { run_id: "term-1" }),
      stored(5, { type: "turn.ended", outcome: "success" }, { run_id: "term-1" }),
    ];
    act(() => {
      net.sockets[0]?.open();
      net.sockets[0]?.receive({ type: "machine", machine: machine() });
      net.sockets[0]?.receive({ type: "run", run: run({ id: "term-1", kind: "terminal", prompt: undefined, state, ...(state === "ended" ? { cwd: "/srv/app/solar", continues_run_id: "term-0" } : {}) }) });
      net.sockets[0]?.receive({ type: "ready" });
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <FeedProvider store={store}>
          <RunView runId="term-1" tab="evaluate" />
        </FeedProvider>
      </QueryClientProvider>,
    );
    act(() => {
      for (const e of terminalEvents) net.sockets[0]?.receive({ type: "event", event: e });
    });
    expect(screen.getByText("Terminal session, read-only")).toBeTruthy();
    expect(screen.getByTestId("read-only-line").textContent).toBe("A person started this session in a terminal on atlas. The orchestrator only watches it.");
    expect(screen.getByText("Folder").nextElementSibling?.textContent).toBe(state === "ended" ? "/srv/app/solar" : "~/solar");
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const details = within(await screen.findByRole("dialog", { name: "Details of the run" }));
    expect(details.queryByTestId("continues-run")?.getAttribute("href") ?? null).toBe(state === "ended" ? "#/runs/term-0" : null);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("why does the probe hang")).toBeTruthy();
    expect(screen.getByText("pytest -x")).toBeTruthy();
    expect(screen.queryByLabelText("Follow-up message")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    for (const name of ["Interrupt", "Stop", "Send"]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(screen.queryByRole("tab", { name: /evaluat/i })).toBeNull();
    expect(screen.queryByRole("tab", { name: /gates|review|setup/i })).toBeNull();
    expect(screen.getByRole("tab", { name: "Transcript" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Graph" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Scene" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: /priority/i })).toBeNull();
  });
});

describe("Denials view", () => {
  it("lists each denial with its full command and copies the list", async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t: string) => void written.push(t) }, configurable: true });
    const net = fakeNetwork();
    const store = createFeedStore({ url: "ws://x/api/feed", ...net });
    store.start();
    const socket = net.sockets[0];
    if (!socket) throw new Error("no socket");
    act(() => {
      socket.open();
      socket.receive({ type: "machine", machine: machine() });
      socket.receive({ type: "run", run: run({ state: "running", denied_count: 1 }) });
      socket.receive({ type: "ready" });
    });
    act(() => {
      for (const e of [
        stored(1, { type: "tool.started", tool_use_id: "b1", name: "Bash", input: { command: "rm -rf build && ls" } }),
        stored(2, { type: "policy.denied", tool_use_id: "b1", name: "Bash", reason: "rm is not on the list." }),
      ]) {
        socket.receive({ type: "event", event: e });
      }
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <FeedProvider store={store}>
          <RunView runId="r1" tab="denials" />
        </FeedProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByText("rm -rf build && ls")).toBeTruthy();
    expect(screen.getByText("rm is not on the list.")).toBeTruthy();
    expect(screen.getByLabelText("1 denied").textContent).toBe("1");
    fireEvent.click(screen.getByLabelText("Copy the list of denials as text"));
    await screen.findByText("Copied");
    expect(written[0]).toContain("command: rm -rf build && ls");
  });
});

describe("Gates view", () => {
  it("shows why a round could not be checked", () => {
    const reason = ".git/hooks/pre-commit changed in the clone";
    const gate = (round: number, over: Record<string, unknown> = {}) =>
      ({ type: "gate.finished", gate_id: "tests", round, required: true, status: "passed", exit_code: 0, duration_ms: 10, output_tail: "", ...over }) as const;
    render(
      <GatesPanel
        events={[
          stored(1, gate(0)),
          stored(2, { type: "gates.finished", round: 0, configured: true }),
          stored(3, gate(1, { status: "error", exit_code: null, error: `not run: ${reason}` })),
          stored(4, { type: "gates.finished", round: 1, configured: true, capture_error: reason }),
        ]}
      />,
    );
    expect(screen.getByTestId("round-not-checked").textContent).toBe(`Round 1 could not be checked: ${reason}`);
  });
});

describe("Run view frame", () => {
  const ticketRun = (over: Partial<Run> = {}) => run({ kind: "ticket", prompt: undefined, ticket: { number: 12 }, ticket_title: "Add a csv flag", branch: "feature/GH-12", ...over });

  it("names the run, its repo, machine and branch, and keeps model, base and run id in the details", async () => {
    const { socket } = renderWithFeed(<RunView runId="r1" tab="transcript" />, { machines: [machine()], runs: [ticketRun({ model: "claude-opus-5-5" })] });
    act(() => socket.receive({ type: "event", event: stored(1, { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "4f2a1c9e0b7d6a5c4b3a29180716253443526170", fetched: true }) }));
    expect(screen.getByTestId("ticket-title").textContent).toBe("#12 Add a csv flag");
    expect(screen.getByText("Repo").nextElementSibling?.textContent).toBe("solar");
    expect(screen.getByText("Machine").nextElementSibling?.textContent).toBe("atlas");
    expect(screen.getByText("Branch").nextElementSibling?.textContent).toBe("feature/GH-12");
    expect(screen.queryByText("claude-opus-5-5")).toBeNull();
    expect(screen.queryByText("main @ 4f2a1c9")).toBeNull();
    expect(screen.queryByTestId("local-copy")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const details = within(await screen.findByRole("dialog", { name: "Details of the run" }));
    expect(details.getByText("claude-opus-5-5")).toBeTruthy();
    expect(details.getByText("main @ 4f2a1c9")).toBeTruthy();
    expect(details.getByTestId("detail-run-id").textContent).toBe("r1");
  });

  it("titles a prompt run with the first line of its prompt", () => {
    renderWithFeed(<RunView runId="r1" />, { machines: [machine()], runs: [run({ state: "to_evaluate" })] });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("list the test files");
  });

  it.each<[string, Partial<Run>, boolean]>([
    ["a waiting run", { state: "merging" }, true],
    ["a run past its merge", { state: "delivered" }, false],
  ])("names when the forge was read for %s only if the page shows that read", async (_name, over, shown) => {
    const merge = { state: "waiting" as const, delivered_commit: "c".repeat(40), method: "merge" as const, since: "2026-12-13T09:00:00.000Z", forge_read: { state: "open" as const, checked_at: "2026-12-13T09:59:00.000Z" } };
    renderWithFeed(<RunView runId="r1" />, { machines: [machine()], runs: [run({ ...over, merge })] });
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const details = within(await screen.findByRole("dialog", { name: "Details of the run" }));
    expect(details.queryByText("Forge read") !== null).toBe(shown);
  });

  it("shows the cost as a live number, and the tokens and their split in the details", async () => {
    const usage = { input_tokens: 10_000, output_tokens: 2_000, cache_read_tokens: 300, cache_creation_tokens: 40, cost_usd_estimate: 0.6, incomplete: true };
    renderWithFeed(<RunView runId="r1" />, { machines: [machine()], runs: [run({ state: "to_evaluate", usage })] });
    const numbers = within(screen.getByTestId("live-numbers"));
    expect(numbers.getByText("Cost").nextElementSibling?.textContent).toBe("at least ~$0.60 estimate");
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const details = within(await screen.findByRole("dialog", { name: "Details of the run" }));
    expect(details.getByText("Tokens").nextElementSibling?.textContent).toBe("at least 12.3k");
    expect(details.getByTestId("token-split").textContent).toBe("input 10000, output 2000, cache read 300, cache write 40");
    expect(details.getByText("Cost").nextElementSibling?.textContent).toBe("at least $0.60, an estimate and not a bill. A turn was cut before Claude Code reported its usage: the real cost is higher.");
  });

  it("shows no label without a value: no time under a second, no cost, no tokens, no base", () => {
    renderWithFeed(<RunView runId="r1" />, {
      machines: [machine()],
      runs: [run({ state: "failed", created_at: "2026-12-13T10:00:00.000Z", started_at: "2026-12-13T10:00:00.000Z", updated_at: "2026-12-13T10:00:00.200Z" })],
    });
    expect(screen.queryByTestId("live-numbers")).toBeNull();
    expect(screen.queryByText(/0ms/)).toBeNull();
    expect(screen.queryByText("Branch")).toBeNull();
  });

  it.each([
    ["needs_attention", { attention_reason: "could not fetch origin/main", base_not_fetched: true }, "The base branch could not be fetched."],
    ["needs_attention", { attention_reason: "the branch exists", remote_branch_found: true }, "The branch already exists on the remote."],
    ["needs_attention", { attention_reason: "the cost limit of $5.00 is reached", cost_limit_reached: true }, "Stopped at its cost limit of $5.00."],
    ["to_evaluate", {}, "Ready for your evaluation."],
  ] as const)("says in one line why a ticket run in %s needs the person, with the Board's words", (state, over, cause) => {
    renderWithFeed(<RunView runId="r1" tab="transcript" />, { machines: [machine()], runs: [ticketRun({ state, ...over })] });
    const line = screen.getByTestId("needs-you-line");
    expect(within(line).getByText(cause)).toBeTruthy();
    expect(within(line).getByRole("link", { name: /Open the evaluation/ }).getAttribute("href")).toBe("#/runs/r1?tab=evaluate");
  });

  it("cleans and isolates a reason that a runner or a gate wrote", () => {
    const hostile = "\u202Eevil gate text\u200B <b>bold</b> <script>x</script>";
    renderWithFeed(<RunView runId="r1" tab="transcript" />, { machines: [machine()], runs: [run({ state: "needs_attention", attention_reason: `${hostile}. ${UNCAPTURED_NOTE}` })] });
    const line = screen.getByTestId("needs-you-line");
    const texts = [...line.querySelectorAll("bdi")].map((b) => b.textContent);
    expect(texts.join("|")).not.toMatch(/[\u202e\u200b]/);
    expect(texts).toContain("evil gate text <b>bold</b> <script>x</script>");
    expect(line.querySelector("b, script")).toBeNull();
  });

  it("keeps every warning of the reason on the Evaluate view, without repeating the cause its banner shows", () => {
    renderWithFeed(<RunView runId="r1" tab="evaluate" />, {
      machines: [machine()],
      runs: [ticketRun({ state: "needs_attention", attention_reason: `The gates still fail. ${UNCAPTURED_NOTE}` })],
    });
    expect(screen.queryByTestId("needs-you-line")).toBeNull();
    expect(within(screen.getByRole("banner")).getByText(UNCAPTURED_SHORT)).toBeTruthy();
    expect(within(screen.getByRole("banner")).queryByRole("link", { name: /Open the evaluation/ })).toBeNull();
  });

  it("points a run whose plan waits to the plan, not to Evaluate", () => {
    renderWithFeed(<RunView runId="r1" tab="stats" />, { machines: [machine()], runs: [ticketRun({ state: "needs_input", plan: true })] });
    const line = within(screen.getByTestId("needs-you-line"));
    expect(line.getByText("Plan to approve.")).toBeTruthy();
    expect(line.getByRole("link", { name: /Read the plan/ }).getAttribute("href")).toBe("#/runs/r1?tab=prepare");
  });

  it("names each repo of a workspace run that is based on its local copy, and shows the base per repo in the details", async () => {
    const { socket } = renderWithFeed(<RunView runId="r1" tab="transcript" />, { machines: [machine()], runs: [ticketRun({ workspace: "work" })] });
    act(() =>
      socket.receive({
        type: "event",
        event: stored(1, {
          type: "workspace.prepared",
          path: "/w",
          repo: "work",
          base_ref: "",
          base_sha: "",
          fetched: false,
          workspace: "work",
          repos: [
            { repo: "api", project: "o/api", path: "/w/api", base_ref: "origin/main", base_sha: "4be1c0ffee12", fetched: true },
            { repo: "web", project: "o/web", path: "/w/web", base_ref: "origin/main", base_sha: "9ad5eed0b7a1", fetched: false },
          ],
        }),
      }),
    );
    expect(screen.getAllByTestId("local-copy").map((e) => e.textContent)).toEqual(["Repo web is based on the local copy of origin/main: the remote could not be reached."]);
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const details = await screen.findByRole("dialog", { name: "Details of the run" });
    expect(details.textContent).not.toMatch(/Base\s*@|Base@/);
    expect(within(details).getByText("Base of api").nextElementSibling?.textContent).toBe("origin/main @ 4be1c0f");
    expect(within(details).getByText("Base of web").nextElementSibling?.textContent).toBe("origin/main @ 9ad5eed (local copy)");
    expect(within(details).queryByText("Base")).toBeNull();
  });

  it("truncates a long branch in the header and keeps it whole in the details", async () => {
    const branch = "feature/GH-13-handle-a-missing-nvidia-smi-without-a-crash-and-report-it-clearly";
    renderWithFeed(<RunView runId="r1" tab="transcript" />, { machines: [machine()], runs: [ticketRun({ branch })] });
    expect(screen.getByTestId("header-branch").className).toContain("truncate");
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect((await screen.findByTestId("detail-branch")).textContent).toBe(branch);
  });

  it("sends one stop request when Stop run is activated twice at once", async () => {
    const fetchMock = stubFetch();
    renderWithFeed(<RunView runId="r1" />, { machines: [machine()], runs: [run({ state: "running" })] });
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    const confirm = within(screen.getByRole("alertdialog")).getByRole("button", { name: "Stop run" });
    act(() => {
      confirm.click();
      confirm.click();
    });
    await settle();
    expect(fetchMock.mock.calls.filter(([path]) => String(path).endsWith("/stop"))).toHaveLength(1);
  });

  it("says why Change of the cost limit is off, on keyboard focus", async () => {
    renderWithFeed(<RunView runId="r1" tab="transcript" />, { machines: [machine()], runs: [ticketRun({ state: "running", limits: { max_cost_usd: 5 } })] });
    const why = screen.getByTestId("cost-limit-why");
    expect(why.getAttribute("aria-label")).toBe("Why Change is off: The run is working. Interrupt it first, or wait until it needs you.");
    const now = vi.spyOn(performance, "now").mockReturnValue(Number.MAX_SAFE_INTEGER);
    act(() => fireEvent.focus(why));
    expect((await screen.findByRole("tooltip")).textContent).toContain("The run is working. Interrupt it first, or wait until it needs you.");
    now.mockRestore();
  });

  it("shows the full reason of a prompt run, and leads to its answer", () => {
    renderWithFeed(<RunView runId="r1" />, { machines: [machine()], runs: [run({ state: "needs_attention", attention_reason: "could not fetch origin/main of repo solar", base_not_fetched: true })] });
    const line = within(screen.getByTestId("needs-you-line"));
    expect(line.getByText("The base branch could not be fetched.")).toBeTruthy();
    expect(line.getByText("could not fetch origin/main of repo solar")).toBeTruthy();
    expect(line.getByRole("link", { name: "Open the answer" }).getAttribute("href")).toBe("#/runs/r1?tab=evaluate");
  });

  it("says why a run failed", () => {
    renderWithFeed(<RunView runId="r1" />, { machines: [machine()], runs: [run({ state: "failed", attention_reason: "The runner restarted." })] });
    expect(screen.getByTestId("failed-line").textContent).toBe("Failed: The runner restarted.");
    expect(screen.queryByTestId("needs-you-line")).toBeNull();
  });

  it("keeps the run on screen and says Reconnecting… when the feed drops", () => {
    const { net } = renderWithFeed(<RunView runId="r1" />, { machines: [machine()], runs: [run({ state: "running" })] });
    expect(screen.queryByTestId("run-reconnecting")).toBeNull();
    act(() => net.sockets[0]?.drop());
    expect(screen.getByTestId("run-reconnecting").textContent).toBe("Reconnecting…");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("list the test files");
  });

  it.each([
    ["queued", ticketRun({ state: "queued", machine_id: null })],
    ["preparing", ticketRun({ state: "preparing" })],
    ["preparing", run({ state: "preparing" })],
  ])("opens a run that is %s on Prepare until its session starts, unless the address names a view", (_, r) => {
    const view = renderWithFeed(<RunView runId="r1" tabChosen={false} />, { machines: [machine()], runs: [r] });
    expect(screen.getByRole("tab", { name: /^Prepare: / }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("prepare")).toBeTruthy();
    view.unmount();
    renderWithFeed(<RunView runId="r1" tab="transcript" tabChosen />, { machines: [machine()], runs: [r] });
    expect(screen.getByTestId("transcript")).toBeTruthy();
  });

  it("opens a ticket run that waits for the person on Evaluate, and every other run on the transcript", () => {
    const view = renderWithFeed(<RunView runId="r1" tabChosen={false} />, { machines: [machine()], runs: [ticketRun({ state: "to_evaluate" })] });
    expect(screen.getByRole("tab", { name: /^You: / }).getAttribute("aria-selected")).toBe("true");
    view.unmount();
    renderWithFeed(<RunView runId="r1" tabChosen={false} />, { machines: [machine()], runs: [ticketRun({ state: "running" })] });
    expect(screen.getByRole("tab", { name: /^Build: .*transcript/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("keeps each tab a link with its route and moves the route when a tab is chosen", () => {
    window.history.replaceState(null, "", "#/runs/r1");
    const view = renderWithFeed(<RunView runId="r1" />, { machines: [machine()], runs: [run({ state: "running" })] });
    expect(screen.getByRole("tab", { name: /transcript/ }).getAttribute("href")).toBe("#/runs/r1?tab=transcript");
    expect(screen.getByRole("tab", { name: "Stats" }).getAttribute("href")).toBe("#/runs/r1?tab=stats");
    expect(screen.getByRole("tab", { name: "Denials" }).textContent).toBe("Denials");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Stats" }));
    expect(window.location.hash).toBe("#/runs/r1?tab=stats");
    view.unmount();
    renderWithFeed(<RunView runId="r1" tab="gates" />, { machines: [machine()], runs: [ticketRun({ state: "running" })] });
    const tabs = screen.getAllByRole("tab").map((t) => [t.textContent?.replace(/:.*/, ""), t.getAttribute("href")]);
    expect(tabs).toEqual([
      ["Denials", "#/runs/r1?tab=denials"],
      ["Stats", "#/runs/r1?tab=stats"],
      ["Graph", "#/runs/r1?tab=graph"],
      ["Scene", "#/runs/r1?tab=scene"],
      ["Prepare", "#/runs/r1?tab=prepare"],
      ["Build", "#/runs/r1?tab=transcript"],
      ["Check", "#/runs/r1?tab=gates"],
      ["Review", "#/runs/r1?tab=review"],
      ["You", "#/runs/r1?tab=evaluate"],
    ]);
    expect(screen.getByRole("tab", { name: /^Check: .*gates/ }).getAttribute("aria-selected")).toBe("true");
    window.history.replaceState(null, "", "#/");
  });

  it("shows which view of the whole run is on, counts the refused calls and leads back to the station that was left", () => {
    const r = ticketRun({ state: "running", stage: "review", denied_count: 3 });
    let go: (tab: "gates" | "stats") => void = () => undefined;
    const Page = ({ first }: { first: "gates" | "stats" }) => {
      const [tab, setTab] = useState(first);
      go = setTab;
      return <RunView runId="r1" tab={tab} tabChosen />;
    };
    const view = renderWithFeed(<Page first="gates" />, { machines: [machine()], runs: [r] });
    expect(screen.queryByRole("link", { name: /^Back to/ })).toBeNull();
    expect(screen.getByRole("tab", { name: "Denials 3 denied" }).textContent).toBe("Denials 3");
    act(() => go("stats"));
    expect(screen.getByRole("tab", { name: "Stats" }).getAttribute("aria-selected")).toBe("true");
    const back = screen.getByRole("link", { name: "Back to Check" });
    expect(back.getAttribute("href")).toBe("#/runs/r1?tab=gates");
    fireEvent.click(back);
    act(() => go("gates"));
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: /^Check: / }));
    view.unmount();
    renderWithFeed(<Page first="stats" />, { machines: [machine()], runs: [ticketRun({ state: "to_evaluate", stage: "evaluate" })] });
    expect(screen.getByRole("link", { name: "Back to the evaluation" })).toBeTruthy();
  });

  it("names the current and the failed station in words and moves along the stations with the arrow keys", async () => {
    const { socket } = renderWithFeed(<RunView runId="r1" tab="transcript" />, { machines: [machine()], runs: [ticketRun({ state: "running", stage: "fix", fix_rounds: 1 })] });
    act(() => {
      [
        { type: "stage.started", stage: "prepare" },
        { type: "stage.ended", stage: "prepare", outcome: "passed" },
        { type: "stage.started", stage: "gates", round: 1 },
        { type: "stage.ended", stage: "gates", round: 1, outcome: "failed", reason: "1 new failing test" },
        { type: "stage.started", stage: "fix", round: 1 },
      ].forEach((e, i) => socket.receive({ type: "event", event: stored(i + 1, e as Parameters<typeof stored>[1], { origin: "orchestrator" }) }));
    });
    const build = screen.getByRole("tab", { name: /^Build: working, transcript/ });
    const check = screen.getByRole("tab", { name: /^Check: .*gates\. Failed in round 1$/ });
    expect(build.getAttribute("aria-current")).toBe("step");
    expect(check.getAttribute("aria-current")).toBeNull();
    expect(screen.getByTestId("fix-rounds").textContent).toBe("Fix round 1 of 3");
    // One Tab stop for the whole line, on the station that is open.
    act(() => screen.getByRole("tablist", { name: "Stations of the run" }).focus());
    expect(document.activeElement).toBe(build);
    fireEvent.keyDown(build, { key: "ArrowRight" });
    await vi.waitFor(() => expect(document.activeElement).toBe(check));
    expect(build.getAttribute("aria-selected")).toBe("true");
    // An Escape of an earlier test keeps a tooltip closed for a moment; see Hint.tsx.
    const now = vi.spyOn(performance, "now").mockReturnValue(Number.MAX_SAFE_INTEGER);
    act(() => fireEvent.focus(check));
    expect((await screen.findByRole("tooltip")).textContent).toContain("round 1: failed: 1 new failing test");
    now.mockRestore();
  });
});

describe("the answer of a prompt run", () => {
  it("has a way to Build and back to it while the run waits for a person", () => {
    let go: (tab: "transcript" | "stats") => void = () => undefined;
    const Page = () => {
      const [tab, setTab] = useState<"transcript" | "stats">("transcript");
      go = setTab;
      return <RunView runId="r1" tab={tab} tabChosen />;
    };
    renderWithFeed(<Page />, { machines: [machine()], runs: [run({ state: "to_evaluate" })] });
    expect(screen.getByRole("tab", { name: /^Build/ }).getAttribute("href")).toBe("#/runs/r1?tab=transcript");
    act(() => go("stats"));
    expect(screen.getByRole("link", { name: "Back to Build" }).getAttribute("href")).toBe("#/runs/r1?tab=transcript");
  });

  const said = (socket: { receive: (frame: never) => void }) =>
    act(() => {
      [
        { type: "message.user", text: "list the test files", source: "human" },
        { type: "message.assistant", text: "I look at the folder first." },
        { type: "message.assistant", text: "There are **2** test files." },
        { type: "turn.ended", outcome: "success" },
      ].forEach((e, i) => socket.receive({ type: "event", event: stored(i + 1, e as Parameters<typeof stored>[1]) } as never));
    });

  it("opens on the last station, which shows the answer and what a person can do with it", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => (calls.push(`${init?.method ?? "GET"} ${url} ${String(init?.body ?? "")}`), Promise.resolve(new Response(JSON.stringify(run({ state: "running" })), { status: 202, headers: { "content-type": "application/json" } })))));
    const { socket } = renderWithFeed(<RunView runId="r1" tabChosen={false} />, { machines: [machine({ online: true })], runs: [run({ state: "to_evaluate" })] });
    said(socket);
    const you = screen.getByRole("tab", { name: /^You: needs you, answer/ });
    expect(you.getAttribute("aria-selected")).toBe("true");
    expect(you.getAttribute("href")).toBe("#/runs/r1?tab=evaluate");
    expect(screen.getByRole("heading", { level: 2, name: "The answer is ready" })).toBeTruthy();
    expect(screen.getByTestId("answer").textContent).toBe("There are 2 test files.");
    expect(document.body.textContent).not.toContain("Ready for your evaluation");
    expect(screen.getByRole("link", { name: "Open the whole transcript" }).getAttribute("href")).toBe("#/runs/r1?tab=transcript");
    // One way to end the run on the page, with the question that Stop asks.
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "End the run…" }));
    expect(screen.getByRole("alertdialog", { name: "End this run for good?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.change(composer(), { target: { value: "And how many tests?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(calls.filter((c) => c.startsWith("POST"))).toEqual(['POST /api/runs/r1/messages {"text":"And how many tests?"}']));
  });

  it("stays there while the agent works on a follow-up, and after the run ended", () => {
    const { socket } = renderWithFeed(<RunView runId="r1" tabChosen={false} />, { machines: [machine({ online: true })], runs: [run({ state: "to_evaluate" }), run({ id: "r2", kind: "ticket", prompt: undefined, ticket: { number: 8 }, state: "to_evaluate" })] });
    said(socket);
    act(() => socket.receive({ type: "run", run: run({ state: "running", updated_at: "2026-07-02T00:00:00.000Z" }) } as never));
    expect(screen.getByRole("heading", { level: 2, name: "The agent works on it" })).toBeTruthy();
    act(() => socket.receive({ type: "run", run: run({ state: "discarded", updated_at: "2026-07-03T00:00:00.000Z" }) } as never));
    expect(screen.getByRole("heading", { level: 2, name: "The run is ended" })).toBeTruthy();
    expect(screen.getByTestId("answer").textContent).toBe("There are 2 test files.");
    expect(screen.getByTestId("next-run").textContent).toContain("Next run that needs you (1)");
  });

  it("opens a prompt run that works, or that ended, on the transcript", () => {
    for (const state of ["running", "discarded"] as const) {
      renderWithFeed(<RunView runId="r1" tabChosen={false} />, { machines: [machine()], runs: [run({ state })] });
      expect(screen.getByTestId("transcript")).toBeTruthy();
      cleanup();
    }
  });
});

describe("the last station", () => {
  const last = (over: Partial<Run>) => {
    renderWithFeed(<RunView runId="r1" />, { machines: [machine()], runs: [run({ kind: "ticket", prompt: undefined, ticket: { number: 12 }, ticket_title: "Add a csv flag", stage: "deliver", gates_passed: true, ...over })] });
    const text = screen.getByTestId("station-you").textContent;
    cleanup();
    return text;
  };

  it("is called Merged when nobody approved the change here, Deliver while it is merged, and You when a person decides", () => {
    expect(last({ state: "delivered", delivered_by: "auto" })).toMatch(/^Merged: automatically, evaluation\..*Without a person$/);
    expect(last({ state: "delivered", merge: { state: "refused", code: "not_open", merged_by: "forge", delivered_commit: "c".repeat(40), method: "merge", since: "2026-12-13T10:00:00.000Z" } as NonNullable<Run["merge"]> })).toMatch(/^Merged: on the forge, .*On the forge$/);
    expect(last({ state: "merging" })).toMatch(/^Deliver: being merged/);
    expect(last({ state: "delivered" })).toMatch(/^You: approved/);
    expect(last({ state: "to_evaluate" })).toMatch(/^You: needs you/);
  });
});

describe("the header", () => {
  const ticketRun = (over: Partial<Run> = {}) => run({ kind: "ticket", prompt: undefined, ticket: { number: 12 }, ticket_title: "Add a csv flag", branch: "feature/GH-12", ...over });
  const header = () => screen.getByRole("banner");
  const small = () => header().dataset.compact === "";
  const toggle = () => screen.getByRole("button", { name: /^(Show|Hide) the stations$/ });
  const scrollTo = (top: number) => {
    const box = screen.getByTestId("transcript");
    Object.defineProperty(box, "clientHeight", { configurable: true, value: 400 });
    box.scrollTop = top;
    fireEvent.scroll(box);
  };

  it("is one row while a person evaluates, with every station in reach, and shows the big line with one press", () => {
    renderWithFeed(<RunView runId="r1" tab="evaluate" />, { machines: [machine()], runs: [ticketRun({ state: "to_evaluate" })] });
    expect(small()).toBe(true);
    expect(within(header()).getByText("Add a csv flag")).toBeTruthy();
    expect(within(header()).getAllByRole("tab").map((t) => t.getAttribute("href"))).toEqual(["prepare", "transcript", "gates", "review", "evaluate"].map((t) => `#/runs/r1?tab=${t}`));
    expect(within(header()).queryByRole("button", { name: "Details" })).toBeNull();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle());
    expect(small()).toBe(false);
    expect(within(header()).getByRole("button", { name: "Details" })).toBeTruthy();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle());
    expect(small()).toBe(true);
  });

  it("gets small when a person scrolls down, and is whole again at the top", () => {
    renderWithFeed(<RunView runId="r1" tab="transcript" />, { machines: [machine()], runs: [ticketRun({ state: "delivered" })] });
    expect(small()).toBe(false);
    // The page itself scrolled, as when it follows new events.
    scrollTo(900);
    expect(small()).toBe(false);
    fireEvent.wheel(screen.getByTestId("transcript"));
    scrollTo(910);
    expect(small()).toBe(true);
    fireEvent.wheel(screen.getByTestId("transcript"));
    scrollTo(500);
    expect(small()).toBe(true);
    scrollTo(0);
    expect(small()).toBe(false);
  });

  it("gets small on a phone too, where the message field takes most of the view, but not for a table that scrolls in it", () => {
    renderWithFeed(<RunView runId="r1" tab="transcript" />, { machines: [machine()], runs: [ticketRun({ state: "delivered" })] });
    const box = screen.getByTestId("transcript");
    const view = screen.getByRole("tabpanel");
    Object.defineProperty(view, "clientHeight", { configurable: true, value: 1000 });
    const inner = document.createElement("div");
    inner.scrollTop = 900;
    box.style.overflowY = "auto";
    box.append(inner);
    fireEvent.wheel(box);
    fireEvent.scroll(inner);
    expect(small()).toBe(false);
    scrollTo(900);
    expect(small()).toBe(true);
  });

  it("starts small on a phone when the transcript opens at its end, and stays as it is after that", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(max-width: 639px)", addEventListener: () => {}, removeEventListener: () => {} }));
    try {
      const open = () => renderWithFeed(<RunView runId="r1" tab="transcript" />, { machines: [machine()], runs: [ticketRun({ state: "delivered" })] });
      open();
      scrollTo(900);
      expect(small()).toBe(true);
      cleanup();
      const start = performance.now();
      const clock = vi.spyOn(performance, "now").mockReturnValue(start);
      open();
      clock.mockReturnValue(start + 60_000);
      // New events of a run that works, long after it was opened.
      scrollTo(900);
      expect(small()).toBe(false);
      clock.mockRestore();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the state in words on a phone, and Stop while the run is on its way", () => {
    const onPhone = (el: Element | null) => el !== null && el.closest(".max-sm\\:hidden") === null;
    for (const [state, stop] of [["running", true], ["delivering", true], ["merging", true], ["to_evaluate", false]] as const) {
      renderWithFeed(<RunView runId="r1" tab="evaluate" />, { machines: [machine({ online: true })], runs: [ticketRun({ state })] });
      expect(small()).toBe(true);
      const word = { running: "Running", delivering: "Delivering", merging: "Merging", to_evaluate: "To evaluate" }[state];
      const badges = within(header()).getAllByText(word).filter((el) => el.closest("[hidden]") === null && el.closest(".sr-only") === null);
      expect(badges.some(onPhone), state).toBe(true);
      expect(onPhone(within(header()).getByRole("button", { name: "Stop" })), state).toBe(stop);
      cleanup();
    }
  });

  it.each([
    ["the reason why it needs a person", { state: "needs_attention", attention_reason: "The base branch could not be fetched." }, "The base branch could not be fetched.", "need"],
    ["a failure", { state: "failed", attention_reason: "The machine lost the workspace." }, "Failed: The machine lost the workspace.", "failed"],
    ["that no person approved it", { state: "delivered", delivered_by: "auto", merge: { state: "merged", delivered_commit: "c".repeat(40), method: "merge", since: "2026-12-13T12:00:00.000Z", no_independent_check: true } }, "No person approved this run.", null],
  ] as const)("keeps one line with %s when a person scrolls", (_, over, words, mark) => {
    renderWithFeed(<RunView runId="r1" tab="transcript" />, { machines: [machine()], runs: [ticketRun(over as Partial<Run>)] });
    fireEvent.wheel(screen.getByTestId("transcript"));
    scrollTo(900);
    expect(small()).toBe(true);
    const line = within(header()).getByTestId("small-notice");
    expect(line.textContent).toContain(words);
    expect(line.querySelector("[data-slot=mark]")?.getAttribute("data-kind") ?? null).toBe(mark);
  });

  it("calls a prompt run that a person ended Ended, and a ticket run Discarded", () => {
    for (const [over, word] of [[{}, "Ended"], [{ kind: "ticket", prompt: undefined, ticket: { number: 12 } }, "Discarded"]] as const) {
      renderWithFeed(<RunView runId="r1" tab="transcript" />, { machines: [machine()], runs: [run({ state: "discarded", ...over } as Partial<Run>)] });
      expect(within(header()).getAllByText(word).length).toBeGreaterThan(0);
      expect(within(header()).queryByText(word === "Ended" ? "Discarded" : "Ended")).toBeNull();
      cleanup();
    }
  });

  it("does not say that the ticket is not fetched when its title is known", () => {
    for (const [ticket_title, said] of [[undefined, true], ["Add a csv flag", false]] as const) {
      renderWithFeed(<RunView runId="r1" tab="prepare" />, { machines: [machine()], runs: [ticketRun({ state: "queued", ticket_title: ticket_title as string })] });
      expect(screen.queryByText("The ticket is not fetched yet.") !== null).toBe(said);
      cleanup();
    }
  });

  it("has no yellow mark for a warning on a run that ended", () => {
    for (const [state, mark] of [["running", "need"], ["discarded", undefined]] as const) {
      const { socket } = renderWithFeed(<RunView runId="r1" tab="transcript" />, { machines: [machine()], runs: [ticketRun({ state })] });
      act(() => socket.receive({ type: "event", event: stored(1, { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "4f2a1c9", fetched: false }) }));
      expect(screen.getByTestId("local-copy").textContent).toContain("the remote could not be reached");
      expect(screen.getByTestId("local-copy").querySelector<HTMLElement>("[data-slot=mark]")?.dataset.kind).toBe(mark);
      cleanup();
    }
  });

  it("has no yellow mark in the gates of a run that ended, and keeps the words", () => {
    for (const [state, marks] of [["to_evaluate", 3], ["discarded", 0]] as const) {
      const { socket } = renderWithFeed(<RunView runId="r1" tab="gates" />, { machines: [machine()], runs: [ticketRun({ state })] });
      act(() => {
        socket.receive({ type: "event", event: stored(1, { type: "gate.finished", gate_id: "lint", round: 1, required: false, status: "failed", exit_code: 1, duration_ms: 10, output_tail: "" }) });
        socket.receive({ type: "event", event: stored(2, { type: "gates.finished", round: 1, configured: true }) });
        socket.receive({ type: "event", event: stored(3, { type: "gates.verdict", round: 1, passed: true, verdicts: [{ gate_id: "lint", required: false, verdict: "failed", new_failures: ["x"], fixed: [] }] }, { origin: "orchestrator" }) });
      });
      const panel = screen.getByRole("tabpanel");
      expect(panel.textContent).toContain("Failed, not required");
      expect(panel.querySelectorAll("[data-slot=mark][data-kind=need]")).toHaveLength(marks);
      cleanup();
    }
  });

  it("does not change while a person types a message", () => {
    renderWithFeed(<RunView runId="r1" tab="transcript" />, { machines: [machine({ online: true })], runs: [ticketRun({ state: "to_evaluate" })] });
    fireEvent.keyDown(screen.getByLabelText("Message to the agent"), { key: " " });
    scrollTo(900);
    expect(small()).toBe(false);
  });

  it("says why Stop is off without a line of its own under the button", () => {
    renderWithFeed(<RunView runId="r1" tab="evaluate" />, { machines: [machine({ online: true })], runs: [ticketRun({ state: "delivering", stage: "deliver" })] });
    const reason = document.getElementById(screen.getByRole("button", { name: "Stop" }).getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toBe("The run is being delivered. Wait for the result.");
    expect(reason?.className).toContain("sr-only");
  });
});

describe("a queued run", () => {
  it("says the reason in one sentence, with the one action that helps, and the rules behind a button", () => {
    const queued = (over: Partial<Run>) => run({ state: "queued", machine_id: null, kind: "ticket", prompt: undefined, ticket: { number: 12 }, ...over });
    renderWithFeed(<RunView runId="r1" tabChosen={false} />, { machines: [machine({ id: "atlas", hostname: "atlas" })], runs: [queued({ queued_reason: "atlas is at its limit of 3 slots (set by a person; the runner offers 4)" })] });
    const panel = within(screen.getByTestId("queued-panel"));
    expect(panel.getByTestId("queued-reason").textContent).toBe("atlas is at its limit of 3 slots (set by a person; the runner offers 4).");
    expect(panel.getByRole("link", { name: "Change the limit of atlas" }).getAttribute("href")).toBe("#/fleet?slot_limit=atlas");
    const rules = panel.getByRole("button", { name: "How the queue works" });
    expect(rules.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(rules);
    expect(document.getElementById(rules.getAttribute("aria-controls") ?? "")?.textContent).toContain("by priority, then oldest first");
    cleanup();
    renderWithFeed(<RunView runId="r1" tabChosen={false} />, { machines: [machine()], runs: [queued({ queued_reason: "the only machine with the repo is draining" })] });
    expect(within(screen.getByTestId("queued-panel")).queryByRole("link")).toBeNull();
    cleanup();
    renderWithFeed(<RunView runId="r1" tabChosen={false} />, { machines: [machine()], runs: [queued({})] });
    expect(screen.getByTestId("queued-reason").textContent).toBe("Waiting for a machine that can take it.");
  });

  it("shows only the number of a ticket whose title is not known yet", () => {
    renderWithFeed(<RunView runId="r1" tabChosen={false} />, { machines: [machine()], runs: [run({ state: "queued", machine_id: null, kind: "ticket", prompt: undefined, ticket: { number: 12 } })] });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("#12");
  });
});

describe("pairs without a value", () => {
  it.each([[undefined], [null], [""], ["   "], ["\t\n"]])("treats %j as not known", (value) => {
    expect(known(value)).toBeNull();
    expect(baseText(value, value)).toBeNull();
  });

  it("keeps a known value and shows the part of a base that is known", () => {
    expect(known(" main ")).toBe("main");
    expect(baseText("main", "4f2a1c9e0b7d")).toBe("main @ 4f2a1c9");
    expect(baseText("main", "")).toBe("main");
    expect(baseText(" ", "4f2a1c9e0b7d")).toBe("4f2a1c9");
  });

  it("says for a typed task that nothing is fetched by design, and names no failed remote", () => {
    const base = { baseRef: "origin/main", baseSha: "99b35c2d0e9419af", baseDate: "2026-12-20", fetched: false, repos: [] };
    const task = { title: "Add a greeting", text: "" };
    expect(typedTaskBase({ task }, base)).toBe(
      "Starts from the worker's copy of origin/main (commit 99b35c2 of 2026-12-20). A typed task fetches nothing. For a newer start, run git fetch in the repo on the worker, then start a new run.",
    );
    expect(typedTaskBase({ task }, { ...base, baseRef: "main", baseDate: null })).toBe("Starts from the worker's copy of main (commit 99b35c2). A typed task fetches nothing.");
    expect(typedTaskBase({}, base)).toBeNull();
  });

  it("words the local-copy warning without an empty name", () => {
    expect(localCopyWarnings({ baseRef: null, baseSha: null, fetched: false, repos: [] })).toEqual(["Based on the local copy: the remote could not be reached."]);
    expect(localCopyWarnings({ baseRef: null, baseSha: null, fetched: false, repos: [{ repo: "web", baseRef: null, baseSha: null, fetched: false }] })).toEqual([
      "Repo web is based on the local copy: the remote could not be reached.",
    ]);
    expect(localCopyWarnings({ baseRef: "main", baseSha: "abc", fetched: true, repos: [] })).toEqual([]);
  });
});
