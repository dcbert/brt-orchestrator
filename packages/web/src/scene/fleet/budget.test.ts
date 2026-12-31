import { describe, expect, it } from "vitest";
import { FrameBudget } from "./budget.ts";

// Draws for `ms` at `fps` and gives the form of the last frame.
function player(budget = new FrameBudget()) {
  let now = 0;
  return {
    draw(ms: number, fps: number) {
      const end = now + ms;
      while (now < end) {
        now += 1000 / fps;
        budget.frame(now);
      }
      return budget.simple;
    },
    pause: (ms: number) => void (now += ms),
  };
}

describe("frame budget", () => {
  it.each([60, 30, 29])("keeps the full picture at %i frames per second", (fps) => {
    expect(player().draw(20_000, fps)).toBe(false);
  });

  it.each([25, 10, 1.5])("draws the simple form at %f frames per second", (fps) => {
    expect(player().draw(6000, fps)).toBe(true);
  });

  it("does not take a hidden tab for a slow scene", () => {
    const p = player();
    p.draw(5000, 60);
    p.pause(60 * 60_000);
    expect(p.draw(5000, 60)).toBe(false);
  });

  it("tries the full picture again, and waits longer after each failure", () => {
    const p = player();
    expect(p.draw(4000, 10)).toBe(true);
    // The simple form is fast; that alone does not bring the full one back.
    expect(p.draw(25_000, 60)).toBe(true);
    expect(p.draw(6000, 60)).toBe(false);
    expect(p.draw(4000, 10)).toBe(true);
    expect(p.draw(50_000, 60)).toBe(true);
    expect(p.draw(12_000, 60)).toBe(false);
  });

  it("starts with the short wait again once the full picture held for a minute", () => {
    const p = player();
    p.draw(4000, 10);
    p.draw(32_000, 60);
    p.draw(4000, 10);
    expect(p.draw(65_000, 60)).toBe(false);
    p.draw(70_000, 60);
    expect(p.draw(4000, 10)).toBe(true);
    expect(p.draw(32_000, 60)).toBe(false);
  });
});
