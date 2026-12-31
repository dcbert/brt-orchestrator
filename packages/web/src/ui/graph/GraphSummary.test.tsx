// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { GraphNode } from "../../graph/model.ts";
import { everyKind, graphOf } from "../../testing/graph.ts";
import { GraphSummary, problemsOf, statusWords } from "./GraphSummary.tsx";
import { ReplayBadge } from "./ReplayBar.tsx";

afterEach(cleanup);

describe("GraphSummary", () => {
  it("counts each kind of problem, most severe first, and a fine agent apart", () => {
    const problems = problemsOf(everyKind().nodes);
    expect(problems.map((p) => [p.key, p.nodes.map((n) => n.id)])).toEqual([
      ["failed", ["failed"]],
      ["waiting", ["main"]],
      ["errors", ["errors"]],
      ["stopped", ["stopped"]],
      ["denied", ["denied"]],
    ]);
    render(<GraphSummary graph={everyKind()} selectedId={null} onSelect={() => undefined} />);
    const text = screen.getByTestId("graph-summary").textContent ?? "";
    expect(text).toContain("7 agents");
    for (const words of ["1 failed", "1 waiting", "1 with tool errors", "1 stopped", "1 with denied tools", "1 working", "2 done without errors"]) expect(text).toContain(words);
    expect([...document.querySelectorAll("[data-problem]")].map((b) => b.getAttribute("data-problem"))).toEqual(["failed", "waiting", "errors", "stopped", "denied"]);
  });

  it("never lets a done agent with tool errors read as plainly done", () => {
    expect(statusWords(everyKind().nodes[2] as GraphNode).label).toBe("Done with errors");
    expect(statusWords(everyKind().nodes[5] as GraphNode).label).toBe("Done");
  });

  it("moves the focus to the nearest problem left when the focused one goes away", () => {
    const view = render(<GraphSummary graph={everyKind()} selectedId={null} onSelect={() => undefined} />);
    const stopped = screen.getByRole("button", { name: /1 stopped/ });
    stopped.focus();
    const without = graphOf(everyKind().nodes.filter((n) => n.id !== "stopped"));
    act(() => view.rerender(<GraphSummary graph={without} selectedId={null} onSelect={() => undefined} />));
    expect(document.activeElement?.getAttribute("data-problem")).toBe("denied");
  });

  it("shows the past time in its line, with what shows the past, and goes back to live", () => {
    let live = 0;
    render(
      <>
        <ReplayBadge t={Date.parse("2026-12-19T10:00:30Z")} onLive={() => (live += 1)} />
        <GraphSummary graph={everyKind()} selectedId={null} onSelect={() => undefined} />
      </>,
    );
    const mark = screen.getByTestId("replay-mark");
    expect(mark.textContent).toContain("not live");
    expect(mark.textContent).toContain("Only the graph, scene and agent detail show the past.");
    expect(screen.queryByTestId("replay-badge")).toBeNull();
    expect(screen.getByTestId("replay-frame")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Back to live/ }));
    expect(live).toBe(1);
  });
});
