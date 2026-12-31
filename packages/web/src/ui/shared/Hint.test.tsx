// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../components/ui/tooltip.tsx";
import { ESCAPE_QUIET_MS, FOCUS_SCROLL_MS, Hint } from "./Hint.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const renderHint = () =>
  render(
    <TooltipProvider delayDuration={0}>
      <Hint text="Explains the button">
        <button type="button">Filter runs</button>
      </Hint>
    </TooltipProvider>,
  );

describe("Hint", () => {
  it("opens on keyboard focus", async () => {
    renderHint();
    act(() => fireEvent.focus(screen.getByRole("button")));
    expect((await screen.findByRole("tooltip")).textContent).toBe("Explains the button");
  });

  it("stays open when the focus scrolls its list, and closes on a later scroll and on Escape", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(20_000);
    render(
      <TooltipProvider delayDuration={0}>
        <div data-testid="list">
          <Hint text="b4891d7e86eeb3f1707e958e334861e017e51769">
            <span tabIndex={0}>b4891d7</span>
          </Hint>
        </div>
      </TooltipProvider>,
    );
    const trigger = screen.getByText("b4891d7");
    act(() => {
      trigger.focus();
      fireEvent.focus(trigger);
    });
    await screen.findByRole("tooltip");
    act(() => fireEvent.scroll(screen.getByTestId("list")));
    expect(screen.queryByRole("tooltip")).not.toBeNull();
    now.mockReturnValue(20_000 + FOCUS_SCROLL_MS + 1);
    act(() => fireEvent.scroll(screen.getByTestId("list")));
    expect(screen.queryByRole("tooltip")).toBeNull();

    now.mockReturnValue(30_000);
    act(() => {
      trigger.blur();
      trigger.focus();
      fireEvent.focus(trigger);
    });
    await screen.findByRole("tooltip");
    now.mockReturnValue(30_010);
    act(() => fireEvent.keyDown(document, { key: "Escape" }));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("stays closed when the focus comes back right after Escape, so the next Escape reaches the next layer", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(10_000);
    renderHint();
    fireEvent.keyDown(document, { key: "Escape" });
    act(() => fireEvent.focus(screen.getByRole("button")));
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => fireEvent.blur(screen.getByRole("button")));
    now.mockReturnValue(10_000 + ESCAPE_QUIET_MS + 1);
    act(() => fireEvent.focus(screen.getByRole("button")));
    expect(await screen.findByRole("tooltip")).toBeTruthy();
  });
});
