// @vitest-environment jsdom
import { GATE_TEMPLATES, type Machine } from "@brt/protocol";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newFileText } from "../../fleet/gates-setup.ts";
import { machine } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { FleetPage } from "./Fleet.tsx";
import { NewRunPage } from "../new-run/NewRun.tsx";

let requests: string[] = [];
let listed: Machine[] = [];
const copied = vi.fn<(text: string) => Promise<void>>(async () => {});

beforeEach(() => {
  requests = [];
  copied.mockClear();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    requests.push(`${init.method ?? "GET"} ${url}`);
    return new Response(JSON.stringify(url === "/api/machines" ? listed : {}), { status: 200 });
  });
  Object.defineProperty(navigator, "clipboard", { value: { writeText: copied }, configurable: true });
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const at = new Date().toISOString();
const vega = (repos: Record<string, "ok" | "warn">, over: Partial<Machine> = {}) =>
  machine({
    id: "vega",
    hostname: "vega",
    repos: Object.keys(repos),
    preflight: { finished_at: at, duration_ms: 1, checks: Object.entries(repos).map(([repo, status]) => ({ id: "gates", repo, status, message: "x" })) },
    doctor: { enabled: true, repos: [] },
    ...over,
  });

function openFromNewRun(machines: Machine[], repo = "web") {
  localStorage.setItem("brt.newRun.repo", repo);
  const page = renderWithFeed(<NewRunPage />, { machines });
  fireEvent.click(screen.getByRole("button", { name: `Set up gates for ${repo}` }));
  return { page, dialog: within(screen.getByRole("dialog", { name: `Set up gates for ${repo}` })) };
}
const pick = (dialog: ReturnType<typeof within>, template: string) => fireEvent.change(dialog.getByLabelText(/What builds and tests/), { target: { value: template } });
const shown = (dialog: ReturnType<typeof within>) => dialog.queryByTestId("gates-text")?.textContent ?? null;

describe("Set up gates", () => {
  it("makes the text of the template for a new file, copies it, and sends nothing", async () => {
    const { dialog } = openFromNewRun([vega({ web: "warn" })]);
    expect(dialog.getByRole("note").textContent).toContain("These commands run on the worker.");
    expect(shown(dialog)).toBeNull();
    const before = [...requests];
    pick(dialog, "go");
    const go = GATE_TEMPLATES.find((t) => t.name === "go");
    const text = newFileText("web", go?.entry ?? {});
    expect(shown(dialog)).toBe(text);
    fireEvent.click(dialog.getByRole("button", { name: "Copy the gates text" }));
    await waitFor(() => expect(copied).toHaveBeenCalledWith(text));
    expect(requests).toEqual(before);
  });

  it("lets a person write the commands of a repo that no template fits", () => {
    const { dialog } = openFromNewRun([vega({ web: "warn" })]);
    pick(dialog, "other");
    expect(shown(dialog)).toBeNull();
    fireEvent.change(dialog.getByLabelText("Command"), { target: { value: "vendor/bin/phpunit" } });
    expect(shown(dialog)).toBe(newFileText("web", { setup: [], gates: [{ id: "test", cmd: "vendor/bin/phpunit" }] }));
  });

  it("offers the entry alone when another repo of the machine has gates", () => {
    const { dialog } = openFromNewRun([vega({ web: "warn", zed: "ok" })]);
    pick(dialog, "node-npm");
    expect(shown(dialog)).toMatch(/^ {2}"web": \{[\s\S]*\n {2}\},\n$/);
    expect(dialog.getByTestId("gates-merge").textContent).toContain("Paste this text right after the first {");
    const steps = dialog.getByTestId("gates-merge").textContent;
    expect(steps).toContain("If the file is empty or has only {}, choose No file yet");
    expect(steps).toContain('entry "web" already, copy its sandbox settings into the new entry first, then remove the old one');
    expect(steps).toContain("This form does not have the sandbox settings");
    fireEvent.click(dialog.getByRole("radio", { name: "No file yet" }));
    expect(shown(dialog)).toMatch(/^\{\n {2}"web"/);
    expect(dialog.getByTestId("gates-merge").textContent).toContain("also when the file is empty or has only {}");
  });

  it("keeps the choice about the file when another template is picked", () => {
    const { dialog } = openFromNewRun([vega({ web: "warn" })]);
    pick(dialog, "node-npm");
    fireEvent.click(dialog.getByRole("radio", { name: "The file exists" }));
    pick(dialog, "go");
    expect(dialog.getByRole("radio", { name: "The file exists" }).getAttribute("aria-checked")).toBe("true");
    expect(shown(dialog)).toMatch(/^ {2}"web"/);
  });

  it("promises no result for an entry without a gate", () => {
    const { dialog } = openFromNewRun([vega({ web: "warn" })]);
    pick(dialog, "java-maven");
    fireEvent.click(dialog.getByRole("button", { name: "Remove gate 1" }));
    const after = dialog.getByTestId("gates-after").textContent;
    expect(after).toContain("The runner does not check an entry without a gate, so no result appears here.");
    expect(after).not.toContain("every minute");
    expect(dialog.queryByRole("list", { name: "Last gates check" })).toBeNull();
  });

  it.each(["web; rm -rf ~", "$(id)", "__proto__"])("gives no command and no button for a repo named %s, on both pages", (repo) => {
    listed = [vega({ [repo]: "warn" })];
    Object.assign(listed[0] as Machine, { repos: [repo], preflight: { finished_at: at, duration_ms: 1, checks: [{ id: "gates", repo, status: "warn", message: "x" }] } });
    renderWithFeed(<NewRunPage />, { machines: listed });
    expect(screen.getByTestId("gates-line").textContent).toContain("cannot");
    expect(screen.queryByTestId("gates-command")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Set up gates/ })).toBeNull();
    cleanup();
    renderWithFeed(<FleetPage />, { machines: listed });
    fireEvent.click(screen.getByRole("button", { name: "vega" }));
    expect(screen.getByTestId("no-gates-repos").textContent).toContain("cannot");
    expect(screen.getByTestId("no-gates-repos").textContent).not.toContain("main.ts");
    expect(screen.queryByRole("button", { name: /^Set up gates/ })).toBeNull();
  });

  it("gives no doctor command for a failed repo whose name is no alias", () => {
    const repo = "web; rm -rf ~";
    listed = [machine({ id: "vega", hostname: "vega", repos: [repo], doctor: { enabled: true, repos: [{ repo, state: "failed", finished_at: at }] } })];
    renderWithFeed(<FleetPage />, { machines: listed });
    fireEvent.click(screen.getByRole("button", { name: "vega" }));
    expect(screen.getByTestId("machine-doctor").textContent).toContain("Runs can still start.");
    expect(screen.getByTestId("machine-doctor").textContent).not.toContain("main.ts");
  });

  it("shows an error at its field and no text until it is corrected", () => {
    const { dialog } = openFromNewRun([vega({ web: "warn" })]);
    pick(dialog, "python-pytest");
    const id = dialog.getByLabelText("Id");
    fireEvent.change(id, { target: { value: "bad id!" } });
    expect(id.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(id.getAttribute("aria-describedby") ?? "")?.textContent).toContain("Use 1 to 60 letters");
    expect(shown(dialog)).toBeNull();
    fireEvent.change(id, { target: { value: "unit" } });
    fireEvent.click(dialog.getByRole("checkbox", { name: /Required/ }));
    expect(JSON.parse(shown(dialog) ?? "").web.gates).toEqual([expect.objectContaining({ id: "unit", parser: "junit", required: false })]);
  });

  it("moves the focus to an added gate and back to the button after a removal, and keeps edits of a template", () => {
    const { dialog } = openFromNewRun([vega({ web: "warn" })]);
    pick(dialog, "java-maven");
    fireEvent.click(dialog.getByRole("button", { name: "Add a gate" }));
    expect(document.activeElement).toBe(dialog.getAllByLabelText("Id")[1]);
    fireEvent.click(dialog.getByRole("button", { name: "Remove gate 1" }));
    expect(document.activeElement).toBe(dialog.getByRole("button", { name: "Add a gate" }));
    pick(dialog, "go");
    pick(dialog, "java-maven");
    expect(dialog.getAllByLabelText("Id")).toHaveLength(1);
    fireEvent.click(dialog.getByRole("button", { name: "Undo my changes" }));
    expect((dialog.getByLabelText("Id") as HTMLInputElement).value).toBe("verify");
  });

  it("does not try to start the run when Enter is pressed in a field", () => {
    const { dialog } = openFromNewRun([vega({ web: "warn" })]);
    pick(dialog, "java-maven");
    fireEvent.keyDown(dialog.getByLabelText("Id"), { key: "Enter" });
    expect(document.getElementById("new-run-issue")?.getAttribute("aria-invalid")).not.toBe("true");
  });

  it("stays open and shows the result when the runner has checked the new entry", () => {
    const { page, dialog } = openFromNewRun([vega({ web: "warn" })]);
    pick(dialog, "go");
    fireEvent.change(dialog.getAllByLabelText("Id")[0] as HTMLElement, { target: { value: "compile" } });
    expect(dialog.getByTestId("gates-after").textContent).toContain("vega: no result yet");
    act(() => page.store.upsertMachine(vega({ web: "warn" }, { doctor: { enabled: true, repos: [{ repo: "web", state: "failed", failing_gates: ["test"], finished_at: at }] } })));
    expect(screen.queryByTestId("gates-command")).toBeNull();
    expect(dialog.getByTestId("gates-after").textContent).toContain("vega: failed (test)");
    expect((dialog.getAllByLabelText("Id")[0] as HTMLInputElement).value).toBe("compile");
  });

  it("says when no result will appear", () => {
    const { dialog } = openFromNewRun([vega({ web: "warn" }, { doctor: { enabled: false, repos: [] } })]);
    pick(dialog, "go");
    expect(dialog.getByTestId("gates-after").textContent).toContain("off on vega (BRT_IDLE_DOCTOR), so no result appears here");
    expect(dialog.queryByRole("list", { name: "Last gates check" })).toBeNull();
  });

  it("opens from the machine panel of the Fleet page, one button per repo without gates", () => {
    listed = [vega({ web: "warn", docs: "warn", api: "ok" }, { capabilities: [] })];
    renderWithFeed(<FleetPage />, { machines: listed });
    fireEvent.click(screen.getByRole("button", { name: "vega" }));
    expect(screen.getAllByRole("button", { name: /^Set up gates for/ }).map((b) => b.textContent)).toEqual(["Set up gates for web", "Set up gates for docs"]);
    fireEvent.click(screen.getByRole("button", { name: "Set up gates for docs" }));
    const dialog = within(screen.getByRole("dialog", { name: "Set up gates for docs" }));
    pick(dialog, "rust");
    expect(dialog.getByText(/takes no ticket runs\. If it has no workspace folder/)).toBeTruthy();
  });
});
