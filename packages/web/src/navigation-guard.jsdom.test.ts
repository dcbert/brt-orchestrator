// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { setNavigationGuard } from "./navigation-guard.ts";

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => setNavigationGuard(null));

// jsdom counts a step from the entry at the time of the call, as a browser can.
it.each([
  ["before the undo has arrived", (go: () => void) => queueMicrotask(go)],
  ["after it", (go: () => void) => void setTimeout(go, 50)],
])("goes on when the person chose so %s", async (_when, answer) => {
  window.location.hash = "#/a";
  await later(20);
  window.location.hash = "#/b";
  await later(20);
  let asked = 0;
  setNavigationGuard((_from, _to, go) => {
    asked++;
    answer(go);
    return true;
  });
  window.history.back();
  await later(200);
  expect(window.location.hash).toBe("#/a");
  expect(asked).toBe(1);
});
