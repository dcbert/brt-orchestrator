// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Timeline } from "../../replay/clock.ts";
import { clockTime, LIVE, ReplayBadge, ReplayBar } from "./ReplayBar.tsx";

afterEach(cleanup);

// 12 345 ms long, so the slider step is 12 ms and its last step (12 336 ms after the start) is 9 ms short of the end.
const timeline: Timeline = { times: [1_000_000, 1_012_345], cursors: [1, 2], start: 1_000_000, end: 1_012_345, turnEnds: [] };

describe("ReplayBar", () => {
  it("shows nothing when there is nothing to replay", () => {
    const one: Timeline = { times: [1_000_000], cursors: [1], start: 1_000_000, end: 1_000_000, turnEnds: [] };
    const view = render(<ReplayBar timeline={one} state={LIVE} onChange={() => undefined} />);
    expect(view.container.innerHTML).toBe("");
  });

  it("says when it does not show the present and goes back to live", () => {
    const onChange = vi.fn();
    const past = { ...LIVE, live: false, t: 1_006_000 };
    render(<ReplayBar timeline={timeline} state={past} onChange={onChange} />);
    expect(screen.getByTestId("replay-time").textContent).toContain(`${clockTime(1_006_000)}, not live`);
    fireEvent.click(screen.getByRole("button", { name: /Back to live/ }));
    expect(onChange).toHaveBeenLastCalledWith({ ...past, live: true, playing: false });
  });

  it("says live and the time of the latest event", () => {
    render(<ReplayBar timeline={timeline} state={LIVE} onChange={() => undefined} />);
    expect(screen.getByTestId("replay-time").textContent).toBe(`Livelatest event ${clockTime(1_012_345)}`);
    expect(screen.queryByRole("button", { name: /Back to live/ })).toBeNull();
  });

  it("shows the time over the picture while it shows the past", () => {
    const onLive = vi.fn();
    render(<ReplayBadge t={1_006_000} onLive={onLive} />);
    expect(screen.getByTestId("replay-badge").textContent).toContain(`Showing ${clockTime(1_006_000)}, not live`);
    fireEvent.click(screen.getByRole("button", { name: "Back to live" }));
    expect(onLive).toHaveBeenCalled();
  });

  it("moves to the end of the run when the slider is at its last step", () => {
    const onChange = vi.fn();
    render(<ReplayBar timeline={timeline} state={LIVE} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText("Replay position"), { target: { value: String(1_012_336) } });
    expect(onChange).toHaveBeenLastCalledWith({ ...LIVE, live: false, playing: false, t: 1_012_345 });
  });

  it("keeps a position before the last step", () => {
    const onChange = vi.fn();
    render(<ReplayBar timeline={timeline} state={LIVE} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText("Replay position"), { target: { value: String(1_006_000) } });
    expect(onChange).toHaveBeenLastCalledWith({ ...LIVE, live: false, playing: false, t: 1_006_000 });
  });
});
