// @vitest-environment jsdom
import type { AutoDeliveryRepo, AutoDeliverySettings, Settings } from "@brt/protocol";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithFeed } from "../../testing/render.tsx";
import { AuthContext } from "../shared/useAuth.ts";
import { AutoDeliveryMark } from "./Mark.tsx";

const at = "2026-12-20T10:00:00.000Z";
const on: AutoDeliveryRepo = {
  enabled: true,
  max_changed_lines: 400,
  max_files: 15,
  protected_paths: [],
  merge_method: "squash",
  changed_at: at,
  changed_by: { login: "3f9a0c21", name: "Ann" },
  binding: { project: { forge: "github", host: "github.com", path: "acmeco/solar" }, machines: [{ id: "m1", enrolled_at: at }] },
};

let posts: string[] = [];
let hold: Promise<void> | null = null;
let fail: string | null = null;
beforeEach(() => {
  posts = [];
  hold = null;
  fail = null;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if ((init.method ?? "GET") !== "GET") posts.push(url);
    if (hold) await hold;
    if (fail !== null) return new Response(JSON.stringify({ error: fail }), { status: 500 });
    return new Response(JSON.stringify({ auto_delivery: { repos: {}, workspaces: {}, stopped: { at, by: { login: "3f9a0c21" } } }, builtin_protected_paths: [], login_required: true }), { status: 200 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// The strip of the runs panel says every state; the one of the pages only what has to be known at once.
function shell(auto: AutoDeliverySettings | undefined, mode?: "on" | "shadow", panel = true) {
  const settings: Settings = { repo_limits: {}, templates: [], ...(auto ? { auto_delivery: auto } : {}) };
  return renderWithFeed(
    <AuthContext.Provider value={{ required: true, logout: async () => undefined }}>
      <AutoDeliveryMark panel={panel} />
    </AuthContext.Provider>,
    { settings, ...(mode ? { mode } : {}) },
  );
}

describe("the automatic delivery mark", () => {
  it("is absent with nothing on, and shows with one level on, with its words and the stop", () => {
    shell({ repos: { solar: { ...on, enabled: false } }, workspaces: {} });
    expect(screen.queryByTestId("auto-delivery-mark")).toBeNull();
    cleanup();
    shell({ repos: { solar: on }, workspaces: {} });
    const mark = screen.getByTestId("auto-delivery-mark");
    expect(mark.textContent).toContain("Automatic delivery is on for 1 repo in shadow mode: every run waits for you.");
    expect(screen.getByRole("button", { name: "Stop all automatic deliveries" })).toBeTruthy();
  });

  it("stays, quieter, for an entry that is on but not bound, with the stop", () => {
    const unbound = { ...on };
    delete unbound.binding;
    shell({ repos: { solar: unbound }, workspaces: {} });
    const mark = screen.getByTestId("auto-delivery-mark");
    expect(mark.dataset.mark).toBe("inactive");
    expect(screen.getByTestId("mark-text").textContent).toBe("Automatic delivery is on for 1 repo, but not active (not bound): every run waits for you.");
    expect(screen.getByTestId("mark-stop")).toBeTruthy();
  });

  it("is still, and outside every fold", () => {
    shell({ repos: { solar: on }, workspaces: {} });
    const mark = screen.getByTestId("auto-delivery-mark");
    for (const el of [mark, ...mark.querySelectorAll("*")]) expect(el.getAttribute("class") ?? "").not.toMatch(/animate|brt-pulse|brt-spin|brt-light/);
    for (let el: HTMLElement | null = mark; el; el = el.parentElement) {
      expect(el.hidden).toBe(false);
      expect(el.getAttribute("data-state")).not.toBe("closed");
      expect(el.getAttribute("data-slot")).not.toBe("disclosure");
    }
  });

  it("counts what is on, says what the mode does, and leads to the settings", () => {
    shell({ repos: { solar: on, web: on }, workspaces: {} }, "on");
    const mark = screen.getByTestId("auto-delivery-mark");
    expect(mark.querySelector("a")?.textContent).toBe("Automatic delivery: on for 2 repos");
    expect(mark.querySelector("a")?.getAttribute("href")).toBe("#/settings?section=auto-delivery");
    expect(mark.textContent).toContain("Merges without a person");
  });

  it("stops with one request on a double click, then says stopped", async () => {
    shell({ repos: { solar: on }, workspaces: {} }, "on");
    let release: () => void = () => undefined;
    hold = new Promise((r) => (release = r));
    fireEvent.click(screen.getByTestId("mark-stop"));
    fireEvent.click(screen.getByTestId("mark-stop"));
    await act(async () => release());
    await waitFor(() => expect(screen.getByTestId("auto-delivery-mark").textContent).toBe("Automatic delivery stopped"));
    expect(posts).toEqual(["/api/auto-delivery/stop"]);
  });

  it("does not say stopped before the server answered", async () => {
    shell({ repos: { solar: on }, workspaces: {} }, "on");
    let release: () => void = () => undefined;
    hold = new Promise((r) => (release = r));
    fireEvent.click(screen.getByTestId("mark-stop"));
    expect(screen.getByTestId("mark-text").textContent).toBe("Automatic delivery: on for 1 repo");
    await act(async () => release());
    await waitFor(() => expect(screen.getByTestId("mark-text").textContent).toBe("Automatic delivery stopped"));
  });

  it("shows a failed stop, still on, with a retry, until it works", async () => {
    fail = "disk full";
    shell({ repos: { solar: on }, workspaces: {} }, "on");
    fireEvent.click(screen.getByTestId("mark-stop"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Stop failed: automatic delivery is still on.");
    expect(alert.textContent).toContain("disk full");
    expect(alert.className).not.toContain("sr-only");
    expect(screen.getByTestId("mark-text").textContent).toBe("Automatic delivery: on for 1 repo");
    fail = null;
    fireEvent.click(screen.getByRole("button", { name: "Try the stop again" }));
    await waitFor(() => expect(screen.getByTestId("mark-text").textContent).toBe("Automatic delivery stopped"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(posts).toEqual(["/api/auto-delivery/stop", "/api/auto-delivery/stop"]);
  });

  it("keeps a failed stop on screen until the person dismisses it, with the delivery still on", async () => {
    fail = "disk full";
    shell({ repos: { solar: on }, workspaces: {} }, "on");
    fireEvent.click(screen.getByTestId("mark-stop"));
    expect((await screen.findByTestId("stop-failed")).textContent).toContain("Stop failed: automatic delivery is still on. disk full");
    expect(screen.getByTestId("auto-delivery-mark").dataset.mark).toBe("on");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByTestId("stop-failed")).toBeNull());
    expect(screen.getByTestId("mark-stop")).toBeTruthy();
  });

  it("stands on every page only when a merge without a person can happen, or the state is not known", () => {
    shell({ repos: { solar: on }, workspaces: {} }, "shadow", false);
    expect(screen.queryByTestId("auto-delivery-mark")).toBeNull();
    cleanup();
    const view = shell({ repos: { solar: on }, workspaces: {} }, "on", false);
    expect(screen.getByTestId("mark-text").textContent).toBe("Automatic delivery: on for 1 repo");
    cleanup();
    view.store.stop();
    const quiet = shell({ repos: { solar: on }, workspaces: {} }, "shadow", false);
    act(() => quiet.socket.drop());
    expect(screen.getByTestId("mark-text").textContent).toBe("Automatic delivery: the state is not known while the page reconnects.");
  });
});
