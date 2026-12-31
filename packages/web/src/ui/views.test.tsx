// @vitest-environment jsdom
import type { Event, StoredEvent } from "@brt/protocol";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRunGraph } from "../graph/build.ts";
import { MAIN_NODE_ID } from "../graph/model.ts";
import { parseRoute } from "../route.ts";
import { stored } from "../testing/fixtures.ts";
import { settleHistory } from "../testing/history.ts";
import { buildTranscript } from "../transcript/build.ts";
import { DrillDown } from "./graph/DrillDown.tsx";
import { SceneHost } from "./graph/SceneHost.tsx";
import { Transcript } from "./run/Transcript.tsx";

vi.mock("../scene/RunScene.tsx", () => ({
  default: () => {
    throw new Error("WebGL context lost");
  },
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

let n = 0;
const ev = (event: Event, agent: string | null = null): StoredEvent => stored(++n, event, { agent_id: agent });

function runEvents(): StoredEvent[] {
  n = 0;
  return [
    ev({ type: "message.user", text: "find fixtures", source: "human" }),
    ev({ type: "tool.started", tool_use_id: "ta", name: "Agent", input: { description: "scout" } }),
    ev({ type: "agent.started", agent_type: "repo-scout", parent_agent_id: null, tool_use_id: "ta", description: "Find fixtures", prompt: "Look in /home/u/repo/tests\nand report." }, "a1"),
    ev({ type: "tool.started", tool_use_id: "g", name: "Grep", input: { pattern: "fixture", path: "tests" } }, "a1"),
    ev({ type: "agent.started", agent_type: "helper", parent_agent_id: "a1", description: "Nested" }, "a2"),
    ev({ type: "tool.started", tool_use_id: "w", name: "WebFetch", input: { url: "https://x.org" } }, "a1"),
    ev({ type: "policy.denied", tool_use_id: "w", name: "WebFetch", reason: "Web access is denied." }, "a1"),
    ev({ type: "tool.finished", tool_use_id: "w", is_error: true, output: "Denied", truncated: false }, "a1"),
    ev({ type: "message.assistant", text: "main text only" }),
    ev({ type: "tool.started", tool_use_id: "e", name: "Edit", input: { file_path: "a.py", old_string: "x = 1\n", new_string: "x = 2\n" } }),
    ev({ type: "policy.denied", tool_use_id: "e", name: "Edit", reason: "Read-only session." }),
    ev({ type: "policy.denied", name: "Bash", reason: "Skill command not allowed." }),
  ];
}

describe("DrillDown", () => {
  it("shows the facts, the folded prompt and only this agent's transcript", () => {
    const events = runEvents();
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(<DrillDown events={events} graph={buildRunGraph(events)} nodeId="a1" onClose={onClose} onSelect={onSelect} />);
    expect(screen.getByText("Find fixtures", { selector: "p" })).toBeTruthy();
    expect(screen.getByText("1 tool call", { exact: false })).toBeTruthy();
    expect(screen.queryByText("subagent, repo-scout")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Show \d+ more/ }));
    expect(screen.getByText("subagent, repo-scout")).toBeTruthy();
    expect(screen.getByText("not reported for subagents")).toBeTruthy();
    expect(screen.getAllByText("fixture in tests")).toHaveLength(2);
    expect(screen.getByText("denied by policy")).toBeTruthy();
    expect(screen.queryByText("main text only")).toBeNull();
    const details = screen.getByText("Prompt").closest("details");
    expect(details?.open).toBe(false);

    fireEvent.click(screen.getByRole("link", { name: "main agent" }));
    expect(onSelect).toHaveBeenCalledWith(MAIN_NODE_ID);
    fireEvent.click(screen.getByRole("link", { name: /helper/ }));
    expect(onSelect).toHaveBeenCalledWith("a2");
    fireEvent.click(screen.getByLabelText("Close details"));
    expect(onClose).toHaveBeenCalled();
  });

  it("folds subagent blocks in the main agent's transcript and links them to the graph", () => {
    const events = runEvents();
    render(<DrillDown events={events} graph={buildRunGraph(events)} nodeId={MAIN_NODE_ID} onClose={() => undefined} />);
    expect(screen.getByText("main text only")).toBeTruthy();
    expect(screen.queryByText("fixture in tests")).toBeNull();
    const link = screen.getByRole("link", { name: /Show in graph/ });
    expect(link.getAttribute("href")).toBe("#/runs/r1?tab=graph&node=a1");
  });

  it("says when the node is not in the view yet", () => {
    const events = runEvents();
    render(<DrillDown events={events} graph={buildRunGraph(events, { upTo: 1 })} nodeId="a1" onClose={() => undefined} now={Date.parse(events[0]?.envelope.ts ?? "")} />);
    expect(screen.getByText("Not started at this time")).toBeTruthy();
  });

  it("marks the past and words the facts that depend on time for it", () => {
    const events = runEvents();
    render(<DrillDown events={events} graph={buildRunGraph(events)} nodeId="a1" onClose={() => undefined} now={Date.parse(events.at(-1)?.envelope.ts ?? "")} />);
    expect(screen.getByTestId("drilldown-past").textContent).toContain("Not live: state at");
    expect(screen.getByText("Running at that time")).toBeTruthy();
    expect(screen.queryByText("Running now")).toBeNull();
  });

  it("says plainly when the link names no agent of the run, and offers the way back", () => {
    const events = runEvents();
    const onClose = vi.fn();
    render(<DrillDown events={events} graph={buildRunGraph(events)} nodeId="nope" onClose={onClose} />);
    expect(screen.getByText("No agent with this id")).toBeTruthy();
    expect(screen.queryByText(/starts later/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all agents" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("goes from the transcript to the graph and back with the browser history", async () => {
    const events = runEvents();
    window.location.hash = "#/runs/r1?tab=transcript";
    const before = window.history.length;
    render(<Transcript items={buildTranscript(events)} runId="r1" />);
    const link = screen.getAllByRole("link", { name: /Show in graph/ })[0] as HTMLAnchorElement;
    window.location.hash = link.getAttribute("href") ?? "";
    expect(parseRoute(window.location.hash)).toEqual({ page: "run", runId: "r1", tab: "graph", node: "a1" });
    cleanup();
    render(<DrillDown events={events} graph={buildRunGraph(events)} nodeId="a1" onClose={() => undefined} />);
    fireEvent.click(screen.getByRole("link", { name: /helper/ }));
    expect(parseRoute(window.location.hash)).toEqual({ page: "run", runId: "r1", tab: "graph", node: "a2" });
    // Picking another agent replaces the entry, so Back leaves the graph for the transcript.
    expect(window.history.length).toBe(before + 1);
    window.history.back();
    await settleHistory();
    expect(parseRoute(window.location.hash)).toMatchObject({ tab: "transcript" });
  });

  it("closes on Escape and gives the focus back to the control that opened it", () => {
    const events = runEvents();
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const onClose = vi.fn();
    render(<DrillDown events={events} graph={buildRunGraph(events)} nodeId="a1" onClose={onClose} />);
    const close = screen.getByLabelText("Close details");
    close.focus();
    fireEvent.keyDown(close, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("names the problems of an agent first and keeps the same facts without a problem behind Show more", () => {
    const events = runEvents();
    render(<DrillDown events={events} graph={buildRunGraph(events)} nodeId="a1" onClose={() => undefined} />);
    const facts = screen.getByTestId("drilldown-facts");
    expect(within(facts).getByText("Denied")).toBeTruthy();
    expect(within(facts).getByText("1 tool call")).toBeTruthy();
    expect(within(facts).queryByText("Tool errors")).toBeNull();
    fireEvent.click(within(facts).getByRole("button", { name: /Show \d+ more/ }));
    expect(within(facts).getByText("Tool errors")).toBeTruthy();
  });
});

describe("Transcript tool cards", () => {
  it("renders a denied card with its reason, a standalone denial, and an edit diff", () => {
    render(<Transcript items={buildTranscript(runEvents())} />);
    const denied = document.querySelectorAll('[data-tool-status="denied"]');
    expect(denied).toHaveLength(3);
    expect(screen.getByText("Read-only session.")).toBeTruthy();
    expect(screen.getByText("Skill command not allowed.")).toBeTruthy();
    fireEvent.click(screen.getByText("a.py"));
    const diff = screen.getByTestId("diff");
    expect(diff.textContent).toContain("x = 1");
    expect(diff.textContent).toContain("x = 2");
    expect(diff.querySelectorAll("tr")).toHaveLength(2);
  });
});

describe("SceneHost", () => {
  const graph = buildRunGraph(runEvents());
  const webgl2 = { getExtension: () => null } as unknown as RenderingContext;

  it("shows a fallback without WebGL 2 that names where the same facts are", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((kind: string) => (kind === "webgl" ? webgl2 : null));
    render(<SceneHost graph={graph} selectedId={null} onSelect={() => undefined} onUseGraph={() => undefined} />);
    expect(screen.getByText("This browser cannot show the 3D scene")).toBeTruthy();
    expect(screen.getByText(/Graph view shows the same agents/)).toBeTruthy();
    expect(screen.getByTestId("graph-summary").textContent).toContain("3 agents");
  });

  it("says why it is empty when no agent has started", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(webgl2);
    render(<SceneHost graph={buildRunGraph([])} selectedId={null} onSelect={() => undefined} onUseGraph={() => undefined} />);
    expect(screen.getByText("No agent has started yet")).toBeTruthy();
  });

  it("catches a scene error and offers the graph", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(webgl2);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const onUseGraph = vi.fn();
    render(<SceneHost graph={graph} selectedId={null} onSelect={() => undefined} onUseGraph={onUseGraph} />);
    expect(await screen.findByText("The 3D scene stopped with an error")).toBeTruthy();
    expect(screen.getByText(/WebGL context lost/)).toBeTruthy();
    fireEvent.click(screen.getByText("Open the Graph view"));
    expect(onUseGraph).toHaveBeenCalled();
  });
});
