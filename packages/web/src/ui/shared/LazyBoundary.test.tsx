// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { lazy } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LazyBoundary, isLoadError } from "./LazyBoundary.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("LazyBoundary", () => {
  it("says a part could not be loaded, keeps the rest of the app, and loads the page again on Try again", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const Broken = lazy(async () => {
      throw new TypeError("Failed to fetch dynamically imported module");
    });
    const reload = vi.fn();
    render(
      <div>
        <nav>Sidebar</nav>
        <LazyBoundary what="The Memory page" fallback={<p>Loading</p>} reload={reload}>
          <Broken />
        </LazyBoundary>
      </div>,
    );
    expect(screen.getByText("Loading")).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "The Memory page could not be loaded" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Failed to fetch dynamically imported module");
    expect(screen.getByText("Sidebar")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(reload).toHaveBeenCalledOnce();
  });

  it.each([
    ["Chromium", "Failed to fetch dynamically imported module: http://x/assets/Memory-a1.js"],
    ["Firefox", "error loading dynamically imported module: http://x/assets/Memory-a1.js"],
    ["Safari", "Importing a module script failed."],
    ["Vite", "Unable to preload CSS for /assets/Memory-a1.css"],
  ])("knows a failed load in %s", (_browser, message) => {
    expect(isLoadError(new TypeError(message))).toBe(true);
  });

  it("names a render error as an error of the page, not of the connection, and still logs it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const Broken = () => {
      throw new TypeError("Cannot read properties of undefined (reading 'title')");
    };
    const reload = vi.fn();
    render(
      <LazyBoundary what="The Memory page" fallback={<p>Loading</p>} reload={reload}>
        <Broken />
      </LazyBoundary>,
    );
    expect(await screen.findByRole("heading", { name: "The Memory page hit an error" })).toBeTruthy();
    expect(screen.getByText("Cannot read properties of undefined (reading 'title')")).toBeTruthy();
    expect(screen.queryByText(/connection/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reload the page" }));
    expect(reload).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalled();
  });

  it("shows the part once it is loaded", async () => {
    const Part = lazy(async () => ({ default: () => <p>Loaded</p> }));
    render(
      <LazyBoundary what="The graph" fallback={<p>Loading</p>}>
        <Part />
      </LazyBoundary>,
    );
    expect(await screen.findByText("Loaded")).toBeTruthy();
  });
});
