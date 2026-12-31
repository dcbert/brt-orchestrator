// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TYPED_TASK, type Machine } from "@brt/protocol";
import { machine } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { NewRunPage } from "./NewRun.tsx";

let sent: unknown[] = [];

beforeEach(() => {
  localStorage.clear();
  sent = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (url === "/api/runs") sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ error: "not set" }), { status: 500 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// A worker without a GitHub login: what the preflight says of the tracker, the forge and the remote.
const noLogin = (): Machine =>
  machine({
    repos: ["solar"],
    capabilities: ["ticket", TYPED_TASK],
    sandbox: { gates: true, sessions: true, dedicated_user: true },
    preflight: {
      finished_at: "2026-12-13T10:00:00.000Z",
      duration_ms: 1,
      checks: [
        { id: "tracker", status: "failed", message: "gh is not logged in" },
        { id: "fetch", repo: "solar", status: "failed", message: "origin could not be read" },
        { id: "checks_read", repo: "solar", status: "warn", message: "the login cannot read the checks" },
      ],
    },
  });

const page = () => document.body.textContent ?? "";

describe("a typed task in the new run form", () => {
  it("does not count the checks of the tracker and the forge, which an issue number does", () => {
    renderWithFeed(<NewRunPage />, { machines: [noLogin()] });
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Issue number" }), { button: 0 });
    expect(page()).toContain("Not a safe start here: preflight failed");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Type the task" }), { button: 0 });
    expect(page()).not.toContain("Not a safe start here");
    expect(page()).not.toContain("Preflight failed");
    expect(page()).not.toContain("cannot read the checks");
  });

  const chosen = () => screen.getAllByRole("tab").find((tab) => tab.getAttribute("aria-selected") === "true" && /Issue|Type|Ticket/.test(tab.textContent ?? ""))?.textContent;
  const tracker = (check: object, over: Partial<Machine> = {}) => machine({ repos: ["solar"], capabilities: ["ticket", TYPED_TASK], preflight: { finished_at: "2026-12-13T10:00:00.000Z", duration_ms: 1, checks: [{ id: "tracker", status: "ok", message: "x", ...check }] }, ...over });

  it.each<[string, Machine[], string]>([
    ["no machine can read an issue", [noLogin()], "Type the task"],
    ["the login was left out", [tracker({ status: "skipped", left_out: true })], "Type the task"],
    ["the repo is on no forge", [tracker({}, { local_repos: ["solar"] })], "Type the task"],
    ["the login works", [tracker({})], "Issue number"],
    ["one of two machines can read it", [noLogin(), tracker({}, { id: "b", hostname: "b" })], "Issue number"],
    ["a Jira worker has a tracker problem", [tracker({ status: "failed" }, { capabilities: ["ticket", TYPED_TASK, "ticket_key"] })], "Ticket key"],
  ])("opens on the way that works when %s", (_when, machines, tab) => {
    renderWithFeed(<NewRunPage />, { machines });
    expect(chosen()).toBe(tab);
  });

  it("says what a run with an issue number misses when the GitHub login was left out", () => {
    renderWithFeed(<NewRunPage />, { machines: [tracker({ status: "skipped", left_out: true })] });
    expect(page()).not.toContain("No GitHub login on");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Issue number" }), { button: 0 });
    expect(page()).toContain("No GitHub login on");
  });

  it("still says that the checkout of the repo is not there", () => {
    const gone = machine({ repos: ["solar"], capabilities: ["ticket", TYPED_TASK], preflight: { finished_at: "2026-12-13T10:00:00.000Z", duration_ms: 1, checks: [{ id: "checkout", repo: "solar", status: "failed", message: "not found" }] } });
    renderWithFeed(<NewRunPage />, { machines: [gone] });
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Type the task" }), { button: 0 });
    expect(page()).toContain("Preflight failed");
    expect(page()).toContain("Checkout solar");
  });

  it("starts the run with the title and the text and no issue number", async () => {
    renderWithFeed(<NewRunPage />, { machines: [noLogin()] });
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Type the task" }), { button: 0 });
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Add a greeting" } });
    fireEvent.click(screen.getByRole("button", { name: "Start run" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ kind: "ticket", repo: "solar", task: { title: "Add a greeting" } });
    expect(sent[0]).not.toHaveProperty("ticket_number");
  });
});
