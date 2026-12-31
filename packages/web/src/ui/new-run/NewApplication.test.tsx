// @vitest-environment jsdom
import { newRepoCommand, newRepoPushCommand, newRepoReposLine, type Machine } from "@brt/protocol";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { NewRunPage } from "./NewRun.tsx";

let requests: string[] = [];
const copied = vi.fn<(text: string) => Promise<void>>(async () => {});

beforeEach(() => {
  requests = [];
  copied.mockClear();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    requests.push(`${init.method ?? "GET"} ${url}`);
    return new Response("{}", { status: 200 });
  });
  Object.defineProperty(navigator, "clipboard", { value: { writeText: copied }, configurable: true });
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const vega = (over: Partial<Machine> = {}) => machine({ id: "vega", hostname: "vega", repos: ["solar"], ...over });

function open(machines: Machine[]) {
  const page = renderWithFeed(<NewRunPage />, { machines });
  const opener = screen.getByRole("button", { name: "New application" });
  opener.focus();
  fireEvent.click(opener);
  return { page, opener, dialog: within(screen.getByRole("dialog", { name: "New application" })) };
}
const fill = (dialog: ReturnType<typeof within>, values: Record<string, string>) => {
  for (const [label, value] of Object.entries(values)) fireEvent.change(dialog.getByLabelText(label), { target: { value } });
};
const good = { Alias: "shop", "Project on the forge": "example/shop", Starter: "go" };
const shop = { alias: "shop", project: "example/shop" };

describe("New application", () => {
  it("shows the command and each step with a copy button, sends no request and stores nothing", async () => {
    const { dialog } = open([vega()]);
    const before = [...requests];
    const stored = JSON.stringify([{ ...localStorage }, { ...sessionStorage }]);
    expect(dialog.queryByTestId("new-app-steps")).toBeNull();
    fill(dialog, good);
    const texts: [string, string | null][] = [
      ["Copy the new-repo command", newRepoCommand(shop, "go")],
      ["Copy the GitHub command", newRepoPushCommand(shop, "github")],
      ["Copy the REPOS line", newRepoReposLine(shop)],
      ["Copy the restart command", "systemctl --user restart brt-runner"],
      ["Copy the doctor command", "node packages/runner/src/main.ts doctor shop"],
    ];
    for (const [name, text] of texts) {
      expect(dialog.getByText(text ?? "missing")).toBeTruthy();
      fireEvent.click(dialog.getByRole("button", { name }));
      await waitFor(() => expect(copied).toHaveBeenLastCalledWith(text));
    }
    expect(dialog.getAllByRole("button", { name: /^Copy / })).toHaveLength(texts.length);
    fireEvent.click(dialog.getByRole("button", { name: "Close" }));
    expect(requests).toEqual(before);
    expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }])).toBe(stored);
    fireEvent.click(screen.getByRole("button", { name: "New application" }));
    expect((screen.getByLabelText("Alias") as HTMLInputElement).value).toBe("");
  });

  it.each([
    ["Alias", "../shop"],
    ["Alias", "-shop"],
    ["Alias", "Shop"],
    ["Alias", "shop; rm -rf ~"],
    ["Alias", "$(id)"],
    ["Project on the forge", "shop"],
    ["Project on the forge", "example/shop;id"],
    ["Project on the forge", "example/`id`"],
    ["Project on the forge", "-example/shop"],
  ])("shows the reason at the field %s for %s, and no command", (field, value) => {
    const { dialog } = open([vega()]);
    fill(dialog, { ...good, [field]: value });
    const input = dialog.getByLabelText(field);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(input.getAttribute("aria-describedby") ?? "")?.textContent).toMatch(/^Not possible: a/);
    expect(dialog.queryByTestId("new-app-steps")).toBeNull();
    expect(dialog.queryByRole("button", { name: /^Copy / })).toBeNull();
  });

  it("checks the project for the chosen forge: neither step 2 nor step 3 has a command that a GitHub worker refuses", () => {
    const { dialog } = open([vega()]);
    const sub = { alias: "shop", project: "group/sub/shop" };
    fill(dialog, { ...good, "Project on the forge": sub.project });
    const input = dialog.getByLabelText("Project on the forge");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(dialog.getByText("Not possible: a project on GitHub is owner/name, with one /.")).toBeTruthy();
    expect(dialog.queryByTestId("new-app-steps")).toBeNull();
    expect(dialog.queryByRole("button", { name: /^Copy / })).toBeNull();

    fireEvent.click(dialog.getByRole("radio", { name: "GitLab" }));
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(dialog.getByText(newRepoCommand(sub, "go", "gitlab") ?? "missing")).toBeTruthy();
    expect(dialog.getByText(newRepoPushCommand(sub, "gitlab") ?? "missing")).toBeTruthy();
    expect(dialog.getByRole("button", { name: "Copy the GitLab command" })).toBeTruthy();
    expect(dialog.getByText(/on GitLab are not ready: they were never tried on a real GitLab/)).toBeTruthy();
  });

  it("says which steps are done when the machine reports the repo, its gates and the gates check", () => {
    const { dialog, page } = open([vega()]);
    fill(dialog, good);
    const steps = () => dialog.getByTestId("new-app-steps").textContent ?? "";
    expect(steps()).not.toContain("vega reports");
    const at = new Date().toISOString();
    const checks = [{ id: "gates", repo: "shop", status: "ok" as const, message: "x" }];
    const later = vega({ repos: ["solar", "shop"], preflight: { finished_at: at, duration_ms: 1, checks }, doctor: { enabled: true, repos: [] } });
    act(() => page.store.upsertMachine(later));
    expect(steps()).toContain("vega reports gates for shop.");
    expect(steps()).toContain("vega reports the repo shop.");
    expect(steps()).toContain("Gates check on vega: not checked yet");
    act(() => page.store.upsertMachine({ ...later, doctor: { enabled: true, repos: [{ repo: "shop", state: "passed", finished_at: at }] } }));
    expect(steps()).toContain("Gates check on vega: passed");
  });

  it("starts at the alias, does not submit the run on Enter, and gives the focus back", async () => {
    const { dialog, opener } = open([vega()]);
    const alias = dialog.getByLabelText("Alias");
    expect(document.activeElement).toBe(alias);
    const before = [...requests];
    fireEvent.keyDown(alias, { key: "Enter" });
    expect(requests).toEqual(before);
    expect(document.getElementById("new-run-issue")?.getAttribute("aria-invalid")).not.toBe("true");
    fireEvent.keyDown(alias, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("opens also when no machine has a repo", () => {
    const { dialog } = open([]);
    fill(dialog, good);
    expect(dialog.getByTestId("new-app-steps").textContent).toContain("Run this on the worker");
  });
});
