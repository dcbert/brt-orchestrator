// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFollowScroll } from "./follow.ts";

let resized: (() => void) | null = null;
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(changed: () => void) {
        resized = changed;
      }
      observe() {}
      unobserve() {}
      disconnect() {
        resized = null;
      }
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Box() {
  const { ref, following, onScroll } = useFollowScroll(0);
  return (
    <div ref={ref} onScroll={onScroll} data-testid="box" data-following={following}>
      <p />
    </div>
  );
}

function open() {
  render(<Box />);
  const box = screen.getByTestId("box");
  let height = 1000;
  Object.defineProperties(box, { scrollHeight: { get: () => height }, clientHeight: { value: 400 } });
  box.scrollTop = 600;
  return { box, grow: (by: number) => (height += by) };
}

describe("useFollowScroll", () => {
  it("keeps the end in view while a view that opens changes its size", () => {
    const { box, grow } = open();
    grow(300);
    fireEvent.scroll(box);
    expect(box.dataset.following).toBe("true");
    resized?.();
    expect(box.scrollTop).toBe(1300);
  });

  it("stops when the person scrolls up, and goes on at the end", () => {
    const { box } = open();
    fireEvent.wheel(box);
    box.scrollTop = 100;
    fireEvent.scroll(box);
    expect(box.dataset.following).toBe("false");
    box.scrollTop = 600;
    fireEvent.scroll(box);
    expect(box.dataset.following).toBe("true");
  });

  it("does not move the text when the person opens something in it", () => {
    const { box, grow } = open();
    fireEvent.pointerDown(box);
    grow(300);
    resized?.();
    expect(box.scrollTop).toBe(600);
  });
});
