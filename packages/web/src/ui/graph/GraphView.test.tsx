// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRunGraph, createGraphBuilder } from "../../graph/build.ts";
import { setCalm } from "../../motion.ts";
import { stored } from "../../testing/fixtures.ts";
import { everyKind, graphOf } from "../../testing/graph.ts";
import { TooltipProvider } from "../../components/ui/tooltip.tsx";
import { GraphView } from "./GraphView.tsx";

const show = (ui: React.ReactElement) => render(ui, { wrapper: TooltipProvider });

const events = [
  stored(1, { type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk" }),
  stored(2, { type: "agent.started", agent_type: "Explore", parent_agent_id: null, tool_use_id: "t1", description: "one" }, { agent_id: "a1" }),
  stored(3, { type: "agent.started", agent_type: "Explore", parent_agent_id: null, tool_use_id: "t2", description: "two" }, { agent_id: "a2" }),
];

const zoom = () => {
  const transform = document.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform ?? "";
  return Number(/scale\(([\d.]+)\)/.exec(transform)?.[1]);
};

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        this.callback([{ target, contentRect: { width: 1000, height: 600 } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce"), addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const denied = [
  ...events,
  stored(4, { type: "tool.started", tool_use_id: "w", name: "WebFetch", input: { url: "https://x.org" } }, { agent_id: "a2" }),
  stored(5, { type: "policy.denied", tool_use_id: "w", name: "WebFetch", reason: "No web." }, { agent_id: "a2" }),
];

const nodeEl = (id: string) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);

describe("GraphView", () => {
  it("says why it is empty", () => {
    show(<GraphView graph={buildRunGraph([])} selectedId={null} onSelect={() => undefined} />);
    expect(screen.getByText("No agent has started yet")).toBeTruthy();
  });

  it("names the problems above the graph and selects the next agent with one", async () => {
    const onSelect = vi.fn();
    show(<GraphView graph={buildRunGraph(denied)} selectedId={null} onSelect={onSelect} />);
    await act(async () => {});
    const summary = screen.getByTestId("graph-summary");
    expect(summary.textContent).toContain("3 agents");
    const button = screen.getByRole("button", { name: "1 with denied tools: select the next one" });
    fireEvent.click(button);
    expect(onSelect).toHaveBeenCalledWith("a2");
    expect(nodeEl("a2")?.querySelector("[data-problem]")).toBeTruthy();
    expect(nodeEl("a2")?.textContent).toContain("1 denied");
    expect(nodeEl("a1")?.querySelector("[data-problem]")).toBeNull();
  });

  it("shows the order of attention on the cards, and the selection next to the state", async () => {
    const view = show(<GraphView graph={everyKind()} selectedId={null} onSelect={() => undefined} />);
    await act(async () => {});
    const card = (id: string) => nodeEl(id)?.querySelector<HTMLElement>("[data-node-status]");
    expect(card("failed")?.className).toContain("border-2 border-failed");
    expect(card("main")?.className).toContain("border-2 border-need");
    expect(card("errors")?.className).toMatch(/(^| )border border-ink/);
    expect(card("errors")?.textContent).toContain("Done with errors");
    expect(card("stopped")?.className).toContain("border-dashed");
    expect(card("denied")?.className).toContain("border-line-strong");
    expect(card("denied")?.textContent).toContain("3 denied");
    expect(card("fine")?.className).toContain("border-line-strong");
    expect(card("fine")?.dataset.problem).toBeUndefined();
    view.rerender(<GraphView graph={everyKind()} selectedId="failed" onSelect={() => undefined} />);
    await act(async () => {});
    expect(card("failed")?.className).toContain("border-failed");
    expect(card("failed")?.className).toContain("ring-ink");
  });

  it("starts the Tab stop on the most severe problem", async () => {
    show(<GraphView graph={everyKind()} selectedId={null} onSelect={() => undefined} />);
    await act(async () => {});
    expect([...document.querySelectorAll<HTMLElement>(".react-flow__node")].filter((el) => el.tabIndex === 0).map((el) => el.dataset.id)).toEqual(["failed"]);
  });

  it("does not animate edges with reduced motion", async () => {
    show(<GraphView graph={buildRunGraph(events)} selectedId={null} onSelect={() => undefined} />);
    await act(async () => {});
    expect(document.querySelectorAll(".react-flow__edge").length).toBe(2);
    expect(document.querySelectorAll(".react-flow__edge.animated").length).toBe(0);
    cleanup();
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    show(<GraphView graph={buildRunGraph(events)} selectedId={null} onSelect={() => undefined} />);
    await act(async () => {});
    expect(document.querySelectorAll(".react-flow__edge.animated").length).toBe(2);
  });

  it("animates edges until calm mode is switched on", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    show(<GraphView graph={buildRunGraph(events)} selectedId={null} onSelect={() => undefined} />);
    await act(async () => {});
    expect(document.querySelectorAll(".react-flow__edge.animated").length).toBe(2);
    await act(async () => setCalm(true));
    expect(document.querySelectorAll(".react-flow__edge").length).toBe(2);
    expect(document.querySelectorAll(".react-flow__edge.animated").length).toBe(0);
    await act(async () => setCalm(false));
  });

  it("gives the focus to the nearest node left when the focused node goes away", async () => {
    const all = everyKind();
    const view = show(<GraphView graph={all} selectedId={null} onSelect={() => undefined} />);
    await act(async () => {});
    nodeEl("stopped")?.focus();
    fireEvent.focus(nodeEl("stopped") as Element);
    view.rerender(<GraphView graph={graphOf(all.nodes.filter((n) => n.id !== "stopped"))} selectedId={null} onSelect={() => undefined} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
    expect(document.activeElement?.classList.contains("react-flow__node")).toBe(true);
    expect(document.activeElement?.getAttribute("data-id")).not.toBe("stopped");
  });

  it("has one Tab stop for the nodes and moves it with the arrow keys", async () => {
    show(<GraphView graph={buildRunGraph(events)} selectedId={null} onSelect={() => undefined} />);
    await act(async () => {});
    const stops = () => [...document.querySelectorAll<HTMLElement>(".react-flow__node")].filter((el) => el.tabIndex === 0).map((el) => el.dataset.id);
    expect(stops()).toEqual(["main"]);
    nodeEl("main")?.focus();
    fireEvent.keyDown(nodeEl("main") as Element, { key: "ArrowRight" });
    await act(async () => {});
    expect(stops()).toEqual(["a1"]);
    expect(document.activeElement).toBe(nodeEl("a1"));
    fireEvent.keyDown(nodeEl("a1") as Element, { key: "ArrowDown" });
    await act(async () => {});
    expect(document.activeElement).toBe(nodeEl("a2"));
    fireEvent.keyDown(nodeEl("a2") as Element, { key: "ArrowLeft" });
    await act(async () => {});
    expect(document.activeElement).toBe(nodeEl("main"));
  });

  it("stops following new nodes after the user zooms with the buttons", async () => {
    const view = show(<GraphView graph={buildRunGraph(events.slice(0, 2))} selectedId={null} onSelect={() => undefined} />);
    await act(async () => {});
    const auto = zoom();
    expect(auto).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    await act(async () => {});
    const chosen = zoom();
    expect(chosen).toBeLessThan(auto);
    view.rerender(<GraphView graph={buildRunGraph(events)} selectedId={null} onSelect={() => undefined} />);
    await act(async () => {});
    expect(zoom()).toBe(chosen);
  });

  it("redraws a card and its edge when the selection or the node status changes", async () => {
    const build = createGraphBuilder();
    const card = (id: string) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"] [data-node-status]`);
    const edgeStroke = (id: string) => document.querySelector<SVGPathElement>(`.react-flow__edge[data-id="${id}"] path.react-flow__edge-path`)?.style.stroke;

    const view = show(<GraphView graph={build(events)} selectedId={null} onSelect={() => undefined} />);
    await act(async () => {});
    expect(card("a1")?.dataset.nodeStatus).toBe("working");
    expect(card("a1")?.className).not.toContain("ring-ink");
    const working = edgeStroke("main>a1");
    expect(working).toBeTruthy();

    view.rerender(<GraphView graph={build(events)} selectedId="a1" onSelect={() => undefined} />);
    await act(async () => {});
    expect(card("a1")?.className).toContain("ring-ink");
    expect(card("a2")?.className).not.toContain("ring-ink");

    const ended = [...events, stored(4, { type: "agent.ended", outcome: "completed" }, { agent_id: "a1" })];
    view.rerender(<GraphView graph={build(ended)} selectedId="a1" onSelect={() => undefined} />);
    await act(async () => {});
    expect(card("a1")?.dataset.nodeStatus).toBe("done");
    expect(card("a2")?.dataset.nodeStatus).toBe("working");
    expect(edgeStroke("main>a1")).not.toBe(working);
    expect(edgeStroke("main>a2")).toBe(working);
  });
});
