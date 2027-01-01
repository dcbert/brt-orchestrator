// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { Machine, Settings } from "@brt/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { SettingsPage } from "./Settings.tsx";

const saves: Settings[] = [];
beforeEach(() => {
  saves.length = 0;
  window.location.hash = "#/settings?section=default-agent";
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (String(url) !== "/api/settings") return new Response("{}", { status: 200 });
    saves.push(JSON.parse(String(init.body)));
    return new Response(String(init.body), { status: 200 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const withGrok = (ready: boolean) => machine({ agents: [{ name: "grok", ready, ...(ready ? {} : { problem: "not logged in" }) }] });
const page = (over: Partial<Settings> = {}, machines: Machine[] = [withGrok(true)]) => renderWithFeed(<SettingsPage />, { machines, settings: { repo_limits: {}, templates: [], ...over } });
const choose = (value: string) => fireEvent.change(document.getElementById("default-agent") as HTMLSelectElement, { target: { value } });
const save = async () => {
  fireEvent.click(screen.getByRole("button", { name: /^Save/ }));
  await waitFor(() => expect(saves).toHaveLength(1));
  return saves[0]?.default_agent;
};

describe("the default agent in Settings", () => {
  it("is Claude at first, and saves another one", async () => {
    page();
    expect((document.getElementById("default-agent") as HTMLSelectElement).value).toBe("claude");
    choose("grok");
    expect(screen.getByTestId("changes").textContent).toContain("default agent Grok Build");
    expect(document.getElementById("default-agent-help")?.textContent).toContain("Grok Build can only do typed tasks for now: every other run uses Claude");
    expect(screen.queryByTestId("default-agent-waits")).toBeNull();
    expect(await save()).toBe("grok");
  });

  it("is no change when Claude is chosen again", () => {
    page();
    choose("grok");
    choose("claude");
    expect(screen.queryByTestId("save-bar")).toBeNull();
  });

  it("sends Claude by name when another agent was stored", async () => {
    page({ default_agent: "grok" });
    choose("claude");
    expect(await save()).toBe("claude");
  });

  it.each([
    ["it is not logged in", [withGrok(false)], "atlas: not logged in"],
    ["no machine has it", [machine()], "No machine has Grok Build."],
  ])("warns when %s", (_, machines, text) => {
    page({ default_agent: "grok" }, machines);
    expect(screen.getByTestId("default-agent-waits").textContent).toContain(text);
  });
});
