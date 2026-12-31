// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setNavigationGuard } from "./navigation-guard.ts";

// Which clicks on a link the guard takes for itself. A click it leaves alone does what the browser does with it, such as
// opening a new tab, so it must not ask.
describe("navigation guard, clicks on links", () => {
  const guard = vi.fn(() => true);
  // Listens after the guard: keeps what the guard did, then stops jsdom from following the link.
  let held: boolean | null = null;
  const after = (e: Event) => {
    held = e.defaultPrevented;
    e.preventDefault();
  };

  beforeEach(() => {
    window.history.replaceState(null, "", "#/settings");
    guard.mockClear();
    held = null;
    setNavigationGuard(guard);
    window.addEventListener("click", after);
  });
  afterEach(() => {
    setNavigationGuard(null);
    window.removeEventListener("click", after);
    document.body.replaceChildren();
  });

  const link = (attributes: Record<string, string> = {}) => {
    const a = document.createElement("a");
    for (const [name, value] of Object.entries({ href: "#/board", ...attributes })) a.setAttribute(name, value);
    document.body.append(a);
    return a;
  };
  const click = (a: HTMLElement, init: MouseEventInit = {}) => a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));

  it.each([
    ["a plain link", {}],
    ["a link to its own tab", { target: "_self" }],
  ])("holds a click on %s", (_name, attributes) => {
    click(link(attributes));
    expect(guard).toHaveBeenCalledWith("#/settings", "#/board", expect.any(Function));
    expect(held).toBe(true);
  });

  it.each([
    ["the middle button", { button: 1 }],
    ["Meta", { metaKey: true }],
    ["Ctrl", { ctrlKey: true }],
    ["Shift", { shiftKey: true }],
    ["Alt", { altKey: true }],
  ])("leaves a click with %s alone", (_name, init) => {
    click(link(), init);
    expect(guard).not.toHaveBeenCalled();
    expect(held).toBe(false);
  });

  it.each<[string, Record<string, string>]>([
    ["opens another window", { target: "_blank" }],
    ["downloads", { download: "" }],
    ["leads out of the app's hash routes", { href: "/api/export" }],
  ])("leaves a link that %s alone", (_name, attributes) => {
    click(link(attributes));
    expect(guard).not.toHaveBeenCalled();
    expect(held).toBe(false);
  });

  it("leaves a click that the app already handled alone", () => {
    const a = link();
    a.addEventListener("click", (e) => e.preventDefault());
    click(a);
    expect(guard).not.toHaveBeenCalled();
  });
});
