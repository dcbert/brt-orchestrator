// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cn } from "../../lib/utils.ts";
import { DetailPanel } from "./detail-panel.tsx";
import { EmptyState, ListSkeleton } from "./empty-state.tsx";
import type { Station } from "../../line/model.ts";
import { FactList } from "./fact-list.tsx";
import { BigLine, Line, LineLoading } from "./line.tsx";
import { List, ListRow } from "./list.tsx";
import { Page, PageBody, PageHeader } from "./page.tsx";
import { Section } from "./section.tsx";
import { StatusBadge } from "./status-badge.tsx";
import { FilterChip, Toolbar } from "./toolbar.tsx";

afterEach(cleanup);

describe("shared building blocks", () => {
  it("names the page and its parts with real headings", () => {
    render(
      <Page>
        <PageHeader title="Fleet" summary="One line" actions={<button type="button">Act</button>} />
        <PageBody>
          <Section title="Machines" description="Online first">
            <p>body</p>
          </Section>
        </PageBody>
      </Page>,
    );
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Fleet");
    expect(screen.getByRole("region", { name: "Machines" }).textContent).toContain("Online first");
  });

  it("shows the first facts and the rest after Show more", () => {
    render(<FactList facts={[{ label: "Repos", value: "solar" }]} more={[{ label: "Versions", value: "2.4.0", testId: "v" }]} />);
    expect(screen.getByText("solar")).toBeTruthy();
    expect(screen.queryByText("2.4.0")).toBeNull();
    const more = screen.getByRole("button", { name: "Show 1 more" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(more);
    expect(screen.getByTestId("v").textContent).toBe("2.4.0");
    expect(screen.getByRole("button", { name: "Show less" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("has no Show more button when every fact is shown", () => {
    render(<FactList facts={[{ label: "Repos", value: "solar" }]} />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says a state in words and keeps its tone in an attribute", () => {
    render(<StatusBadge tone="attention">Draining</StatusBadge>);
    const badge = screen.getByText("Draining");
    expect(badge.getAttribute("data-tone")).toBe("attention");
    expect(badge.querySelector("[data-slot=mark]")?.getAttribute("data-kind")).toBe("need");
  });

  it("gives a normal state no mark: only the word", () => {
    render(<StatusBadge tone="ok">Online</StatusBadge>);
    expect(screen.getByText("Online").querySelector("[data-slot=mark]")).toBeNull();
  });

  it("removes a filter from its chip", () => {
    const onRemove = vi.fn();
    render(
      <Toolbar label="Filter the list">
        <FilterChip label="Remove the filter solar" onRemove={onRemove}>
          solar
        </FilterChip>
      </Toolbar>,
    );
    fireEvent.click(within(screen.getByRole("group", { name: "Filter the list" })).getByRole("button", { name: "Remove the filter solar" }));
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it("tells what an empty list will hold and offers the next step", () => {
    render(<EmptyState title="No machine yet" body="Enrol one." action={<button type="button">Enrol</button>} />);
    expect(screen.getByRole("heading", { name: "No machine yet" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Enrol" })).toBeTruthy();
  });

  it("marks a loading list as busy", () => {
    render(<ListSkeleton rows={2} label="Loading" />);
    const list = screen.getByRole("list", { name: "Loading" });
    expect(list.getAttribute("aria-busy")).toBe("true");
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
  });

  it("opens the detail panel as a named dialog, closes on Escape and gives the focus back", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            atlas
          </button>
          <DetailPanel open={open} onOpenChange={setOpen} title="atlas" footer={<button type="button">Drain</button>}>
            <p>facts</p>
          </DetailPanel>
        </>
      );
    }
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "atlas" });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole("dialog", { name: "atlas" });
    expect(within(dialog).getByRole("button", { name: "Drain" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("keeps a type scale size when a colour follows it", () => {
    expect(cn("text-body", "text-fg")).toBe("text-body text-fg");
    expect(cn("text-body text-muted", "text-title")).toBe("text-muted text-title");
  });
});

describe("the line", () => {
  const stations: Station[] = [
    { id: "prepare", state: "past" },
    { id: "build", state: "works" },
    { id: "check", state: "back" },
    { id: "you", state: "todo" },
  ];

  it("is one sentence for a screen reader and only shapes for the eye", () => {
    const { container } = render(<Line stations={stations} />);
    expect(container.textContent).toBe("Prepare reached, Build working, Check ran on an earlier change");
    for (const s of container.querySelectorAll("[data-station]")) expect(s.closest('[aria-hidden="true"]')).toBeTruthy();
    expect([...container.querySelectorAll("[data-station]")].map((s) => s.getAttribute("data-state"))).toEqual(["past", "works", "back", "todo"]);
  });

  // The row says the state of the run, and its marks are only for the eye.
  it("says a check that did not pass also in a row that has the state in words", () => {
    const row = (state: Station["state"], word?: string) => render(<Line label={false} stations={[{ id: "build", state: "past" }, { id: "check", state, ...(word ? { word } : {}) }, { id: "you", state: "approved" }]} />).container.textContent;
    expect(row("failed", "not passed")).toBe("Check not passed");
    expect(row("past", "did not fail")).toBe("");
  });

  it("says nothing twice when its row has the state in words, and draws nothing without stations", () => {
    expect(render(<Line stations={stations} label={false} />).container.textContent).toBe("");
    expect(render(<Line stations={[]} />).container.innerHTML).toBe("");
  });

  it("names every station of the large line with its state, its note and the way back", () => {
    render(<BigLine stations={stations} note={(id) => (id === "build" ? "Fix round 1 of 3" : null)} loop="1 fix round" />);
    const items = within(screen.getByRole("list", { name: "Stations of the run" })).getAllByRole("listitem");
    expect(items.map((i) => i.textContent)).toEqual(["Prepare: reached", "1 fix roundBuild: workingFix round 1 of 3", "Check: ran on an earlier change", "You: not reached"]);
  });

  it("says what loads, and its squares are decoration", () => {
    render(<LineLoading label="Connecting…" />);
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("Connecting…");
    expect(status.getAttribute("aria-busy")).toBe("true");
  });
});

describe("a list", () => {
  it("has rows that are links, marks the open one and keeps an action out of the link", () => {
    render(
      <List aria-label="Runs">
        <ListRow href="#/runs/a" title="Fix the reader" time="4m ago" current action={<button type="button">Stop</button>}>
          <span>solar</span>
        </ListRow>
        <ListRow href="#/runs/b" title="Add a chart" />
      </List>,
    );
    const [open, other] = within(screen.getByRole("list", { name: "Runs" })).getAllByRole("link") as [HTMLElement, HTMLElement];
    expect(open.textContent).toBe("Fix the reader4m agosolar");
    expect(open.getAttribute("aria-current")).toBe("page");
    expect(other.getAttribute("aria-current")).toBeNull();
    expect(screen.getByRole("button", { name: "Stop" }).closest("a")).toBeNull();
  });
});
