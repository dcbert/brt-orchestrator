// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine, run, stored } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { buildTranscript } from "../../transcript/build.ts";
import { RunView } from "../run/RunView.tsx";
import { TopBar } from "../shell/TopBar.tsx";
import { Transcript } from "../run/Transcript.tsx";
import { forgetRunFilter } from "../shared/useRunFilter.ts";

afterEach(cleanup);

function renderRuns(snapshot: Parameters<typeof renderWithFeed>[1]) {
  const view = renderWithFeed(<TopBar route={{ page: "home" }} current="board" />, snapshot);
  openRuns();
  return view;
}
const openRuns = () => fireEvent.click(screen.getByRole("button", { name: "Runs" }));

const prepared = (fetched: boolean) =>
  stored(2, { type: "workspace.prepared", path: "/home/brt/runs/r1/solar", repo: "solar", base_ref: "main", base_sha: "4f2a1c9e0b7d6a5c4b3a29180716253443526170", fetched });

describe("workspace.prepared", () => {
  it("is one line with path, base and short sha", () => {
    render(<Transcript items={buildTranscript([prepared(true)])} />);
    const item = screen.getByTestId("workspace-item");
    expect(item.textContent).toContain("Workspace ready");
    expect(item.textContent).toContain("/home/brt/runs/r1/solar");
    expect(item.textContent).toContain("from main at 4f2a1c9");
    expect(item.textContent).not.toContain("remote could not be reached");
  });

  it("says when the base is the local copy", () => {
    render(<Transcript items={buildTranscript([prepared(false)])} />);
    expect(screen.getByText("The remote could not be reached; based on the local copy of the branch.")).toBeTruthy();
  });

  it("warns in the run header that the base is the local copy, and names the base in the details", async () => {
    const { socket } = renderWithFeed(<RunView runId="r1" />, { machines: [machine()], runs: [run({ state: "preparing" })] });
    act(() => socket.receive({ type: "event", event: prepared(false) }));
    expect(screen.getByTestId("local-copy").textContent).toBe("Based on the local copy of main: the remote could not be reached.");
    expect(screen.getByTestId("local-copy").querySelector('[data-kind="need"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const details = within(await screen.findByRole("dialog", { name: "Details of the run" }));
    expect(details.getByText("main @ 4f2a1c9")).toBeTruthy();
    expect(details.getByText("(local copy)")).toBeTruthy();
    expect(screen.getByTestId("preparing").textContent).toContain("Starting the session on atlas");
  });
});

describe("queued and preparing runs", () => {
  const q = (id: string, minute: number, over = {}) =>
    run({ id, state: "queued", machine_id: null, session_id: null, created_at: `2026-12-13T10:0${minute}:00.000Z`, ...over });

  it("explains what a queued run waits for, its position, and offers Stop", () => {
    renderWithFeed(<RunView runId="q2" />, {
      runs: [q("q1", 1), q("q2", 2, { queued_reason: "all machines with the repo are busy", labels: ["gpu"] }), q("q3", 3)],
    });
    const panel = within(screen.getByTestId("queued-panel"));
    expect(panel.getByRole("heading", { name: "Waiting in the queue, #2 of 3" })).toBeTruthy();
    expect(panel.getByTestId("queued-reason").textContent).toBe("All machines with the repo are busy.");
    expect(panel.getByText("gpu")).toBeTruthy();
    expect(screen.getByText("waiting, #2 of 3 in the queue")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(screen.getByRole("alertdialog", { name: "Stop this run for good?" }).textContent).toContain("The run leaves the queue and ends.");
  });

  it("shows the machine a queued run is pinned to", () => {
    renderWithFeed(<RunView runId="q1" />, {
      machines: [machine({ id: "w1", hostname: "worker-1" })],
      runs: [q("q1", 1, { pinned_machine_id: "w1" })],
    });
    expect(screen.getByTestId("pinned-machine").textContent).toBe(", pinned to worker-1");
  });

  it("tells two machines with one host name apart in the filter of the runs", () => {
    renderRuns({
      machines: [machine({ id: "m1", hostname: "box" }), machine({ id: "m2", hostname: "box" }), machine({ id: "m3", hostname: "solo" })],
      runs: [run()],
    });
    fireEvent.click(screen.getByRole("button", { name: "Filter runs" }));
    const options = within(screen.getByLabelText("Machine")).getAllByRole("option").map((o) => o.textContent);
    expect(options).toEqual(["All machines", "box (m1)", "box (m2)", "solo"]);
  });

  it("names the machine of a run with its id when the host name is shared", () => {
    renderWithFeed(<RunView runId="r1" />, {
      machines: [machine({ id: "m1", hostname: "box" }), machine({ id: "m2", hostname: "box" })],
      runs: [run({ state: "running", machine_id: "m2" })],
    });
    expect(screen.getByText("box (m2)")).toBeTruthy();
  });

  it("says where the workspace is being prepared", () => {
    renderWithFeed(<RunView runId="r1" />, { machines: [machine({ hostname: "worker-2" })], runs: [run({ state: "preparing" })] });
    expect(screen.getByTestId("preparing").textContent).toContain("Preparing the workspace on worker-2");
  });
});

describe("the filter of the runs", () => {
  beforeEach(() => {
    forgetRunFilter();
    window.history.replaceState(null, "", "#/");
  });

  const runs = [
    run({ id: "a", state: "running", repo: "solar", prompt: "alpha" }),
    run({ id: "b", state: "to_evaluate", repo: "solar", prompt: "bravo" }),
    run({ id: "c", state: "needs_attention", repo: "photobook", prompt: "charlie", machine_id: "m2" }),
    run({ id: "d", state: "queued", repo: "solar", prompt: "delta", machine_id: null, created_at: "2026-12-13T09:00:00.000Z", queued_reason: "no machine is free" }),
    run({ id: "e", state: "queued", repo: "solar", prompt: "echo", machine_id: null, created_at: "2026-12-13T09:30:00.000Z" }),
  ];
  const list = () => within(screen.getByTestId("run-list"));
  const group = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name}`) });
  const openFilters = () => fireEvent.click(screen.getByRole("button", { name: "Filter runs" }));

  it("counts groups, filters, writes the filter to the hash, and keeps it on links", async () => {
    renderRuns({ machines: [machine(), machine({ id: "m2", hostname: "forge" })], runs });
    openFilters();
    expect(group("Waiting for me").textContent).toBe("Waiting for me2");
    expect(group("Queued").textContent).toBe("Queued2");
    expect(list().getByText("#1")).toBeTruthy();
    expect(list().getByText("No machine is free")).toBeTruthy();

    act(() => fireEvent.click(group("Waiting for me")));
    expect(window.location.hash).toBe("#/?state=waiting");
    expect(list().getAllByRole("link").map((a) => a.textContent)).toEqual([expect.stringContaining("bravo"), expect.stringContaining("charlie")]);

    act(() => fireEvent.change(screen.getByLabelText("Machine"), { target: { value: "m2" } }));
    expect(window.location.hash).toBe("#/?state=waiting&machine=m2");
    expect(list().getAllByRole("link")).toHaveLength(1);

    // An app link without the filter gets it back.
    act(() => {
      window.history.replaceState(null, "", "#/runs/c?tab=graph");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(window.location.hash).toBe("#/runs/c?tab=graph&state=waiting&machine=m2");
    // Following a link closes the panel.
    await waitFor(() => expect(screen.queryByTestId("run-list")).toBeNull());
    openRuns();

    act(() => fireEvent.click(screen.getByRole("button", { name: "Clear the filter" })));
    expect(window.location.hash).toBe("#/runs/c?tab=graph");
    expect(list().getAllByRole("link")).toHaveLength(5);
  });

  it("shows the choice of automatic deliveries as a chip that takes it away", () => {
    window.history.replaceState(null, "", "#/?automatic=open");
    renderRuns({ runs: [...runs, run({ id: "auto", state: "delivered", delivered_by: "auto", prompt: "foxtrot" })] });
    expect(list().getAllByRole("link").map((a) => a.textContent)).toEqual([expect.stringContaining("foxtrot")]);
    act(() => fireEvent.click(screen.getByRole("button", { name: "Remove the filter Not looked at yet" })));
    expect(window.location.hash).toBe("#/");
    expect(list().getAllByRole("link")).toHaveLength(6);
  });

  it("restores the filter from a link", () => {
    window.history.replaceState(null, "", "#/?state=queued&repo=solar");
    renderRuns({ runs });
    expect(screen.getByRole("group", { name: "Active filters" }).textContent).toContain("Queued");
    openFilters();
    expect(group("Queued").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByLabelText<HTMLSelectElement>("Repository").value).toBe("solar");
    expect(list().getAllByRole("link").map((a) => a.textContent)).toEqual([expect.stringContaining("echo"), expect.stringContaining("delta")]);
    expect(screen.getByText("2 of 5")).toBeTruthy();
  });
});

describe("the end of the run list", () => {
  beforeEach(() => {
    forgetRunFilter();
    window.history.replaceState(null, "", "#/");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("shows a line at the bottom edge while runs are below, also when a row grows with the same count", () => {
    const observers: { cb: () => void; targets: Element[] }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        targets: Element[] = [];
        constructor(cb: () => void) {
          observers.push({ cb, targets: this.targets });
        }
        observe(el: Element) {
          this.targets.push(el);
        }
        disconnect() {}
      },
    );
    renderRuns({ runs: [run({ id: "a" }), run({ id: "b" })] });
    const nav = screen.getByTestId("run-list");
    expect(observers.at(-1)?.targets).toEqual([nav, nav.querySelector("ul")]);
    expect(nav.dataset.more).toBeUndefined();
    Object.defineProperty(nav, "clientHeight", { value: 100, configurable: true });
    Object.defineProperty(nav, "scrollHeight", { value: 160, configurable: true });
    act(() => observers.at(-1)?.cb());
    expect(nav.dataset.more).toBe("true");
    expect(nav.className).toContain("border-control");
    act(() => {
      nav.scrollTop = 60;
      fireEvent.scroll(nav);
    });
    expect(nav.dataset.more).toBeUndefined();
    expect(nav.className).toContain("border-transparent");
  });
});
