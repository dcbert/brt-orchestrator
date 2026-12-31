// @vitest-environment jsdom
import { act, cleanup, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReplayChanges } from "../../scene/fleet/changes.ts";
import { machine, run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { FleetSceneHost } from "./FleetSceneHost.tsx";
import { clock } from "../shell/StatusLine.tsx";

const scene = vi.hoisted(() => ({ onReplay: undefined as ((shown: unknown) => void) | undefined }));

vi.mock("../../scene/fleet/FleetScenePage.tsx", () => ({
  default: ({ onReplay }: { onReplay(shown: unknown): void }) => {
    scene.onReplay = onReplay;
    return <p>fleet scene</p>;
  },
}));

beforeEach(() => vi.stubGlobal("fetch", async () => new Response("[]", { status: 200 })));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const list = () => screen.getByRole("region", { name: "Recent changes" });
const lines = () => within(list()).queryAllByRole("listitem").map((li) => li.textContent);
const at = "2026-12-13T10:00:05.000Z";

describe("Recent changes", () => {
  it.each([true, false])("lists a change with a link to the run (WebGL: %s)", async (webgl) => {
    const { socket } = renderWithFeed(<FleetSceneHost webgl={webgl} />, { machines: [machine()], runs: [run({ state: "queued", machine_id: null })] });
    if (webgl) await screen.findByText("fleet scene");
    else expect(document.querySelector("[data-testid=board]")).not.toBeNull();
    expect(list().textContent).toContain("No change yet.");
    act(() => socket.receive({ type: "run", run: run({ updated_at: at }) }));
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain("Started on atlas · solar");
    expect(lines()[0]).toContain(clock(Date.parse(at)));
    act(() => socket.receive({ type: "run", run: run({ state: "to_evaluate", updated_at: at }) }));
    expect(lines()).toHaveLength(2);
    expect(lines()[0]).toContain("Waits for you: to evaluate");
    const link = within(list()).getAllByRole("link", { name: "list the test files" })[0];
    expect(link?.getAttribute("href")).toBe("#/runs/r1");
    link?.focus();
    expect(document.activeElement).toBe(link);
    expect(list().querySelector("[aria-live], [role=status], [role=alert], [role=log]")).toBeNull();
  });

  it("keeps its lines, and goes on, while another page is open", () => {
    let open: (on: boolean) => void = () => undefined;
    function Pages() {
      const [on, setOn] = useState(true);
      open = setOn;
      return on ? <FleetSceneHost webgl={false} /> : <p>another page</p>;
    }
    const { socket } = renderWithFeed(<Pages />, { machines: [machine()], runs: [run()] });
    act(() => socket.receive({ type: "run", run: run({ state: "to_evaluate" }) }));
    act(() => open(false));
    expect(screen.queryByRole("region", { name: "Recent changes" })).toBeNull();
    act(() => socket.receive({ type: "run", run: run({ state: "discarded" }) }));
    act(() => open(true));
    expect(lines()).toHaveLength(2);
    expect(lines()[0]).toContain("Ended");
  });

  it("says when the feed is not live and that it reconnected", () => {
    const { socket, net } = renderWithFeed(<FleetSceneHost webgl={false} />, { runs: [run()] });
    act(() => socket.drop());
    expect(list().textContent).toContain("Reconnecting. As of");
    act(() => net.runTimers());
    const next = net.sockets.at(-1);
    act(() => {
      next?.open();
      next?.receive({ type: "run", run: run({ state: "delivered" }) });
      next?.receive({ type: "ready" });
    });
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(/^Reconnected at \d\d:\d\d$/);
  });

  it("does not say since when once older lines fell off", () => {
    const { socket } = renderWithFeed(<FleetSceneHost webgl={false} />, { runs: [] });
    act(() => {
      for (let i = 0; i < 50; i++) socket.receive({ type: "run", run: run({ id: `r${i}` }) });
    });
    expect(list().textContent).toContain("Since ");
    act(() => socket.receive({ type: "run", run: run({ id: "last" }) }));
    expect(lines()).toHaveLength(50);
    expect(list().textContent).toContain("Newest 50");
    expect(list().textContent).not.toContain("Since ");
  });

  it("shows the changes of the replay and says that it is not live", async () => {
    const { socket } = renderWithFeed(<FleetSceneHost webgl />, { machines: [machine()], runs: [run()] });
    await screen.findByText("fleet scene");
    act(() => socket.receive({ type: "run", run: run({ state: "failed" }) }));
    const past: ReplayChanges = {
      at: Date.parse(at),
      changes: [{ id: 4, runId: "old", at: Date.parse(at) - 60_000, title: "Old run", repo: null, what: "delivered", machine: "m1" }],
    };
    act(() => scene.onReplay?.(past));
    expect(list().textContent).toMatch(/Showing .*, not live/);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain("Old run");
    act(() => scene.onReplay?.(null));
    expect(lines()[0]).toContain("Failed");
    expect(list().textContent).not.toContain("not live");
  });
});
