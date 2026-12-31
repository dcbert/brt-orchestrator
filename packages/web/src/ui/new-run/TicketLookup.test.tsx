// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TicketLookupResult } from "@brt/protocol";
import { machine, run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { NewRunPage } from "./NewRun.tsx";

let asked: unknown[] = [];
let answer: (body: Record<string, unknown>) => { status: number; body: unknown } = () => ({ status: 200, body: {} });

beforeEach(() => {
  asked = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (url !== "/api/tickets/lookup") return new Response("null", { status: 404 });
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    asked.push(body);
    const { status, body: out } = answer(body);
    return new Response(JSON.stringify(out), { status });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ws = machine({ id: "w", hostname: "w", repos: ["solar"], capabilities: ["ticket", "ticket_lookup"] });
const type = (text: string) => fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: text } });
const line = () => screen.findByTestId("ticket-lookup", undefined, { timeout: 2000 });
const found = (title: string): TicketLookupResult => ({ status: "found", title, url: "https://github.com/o/solar/issues/42", machine_id: "w" });

describe("the ticket title under the issue field", () => {
  it("shows the title of the issue once the person stops typing, and asks once", async () => {
    answer = () => ({ status: 200, body: found("Add a --csv flag") });
    renderWithFeed(<NewRunPage />, { machines: [ws] });
    type("4");
    type("42");
    await vi.waitFor(() => expect(screen.getByTestId("ticket-lookup").dataset.status).toBe("found"), { timeout: 2000 });
    expect(screen.getByTestId("ticket-lookup").textContent).toBe("#42Add a --csv flagread by machine w");
    expect(screen.getByTestId("ticket-lookup-machine").textContent).toBe("read by machine w");
    expect(screen.getByRole("link", { name: "Add a --csv flag" }).getAttribute("href")).toBe("https://github.com/o/solar/issues/42");
    expect(asked).toEqual([{ repo: "solar", ticket_number: 42 }]);
  });

  it("asks for a key and takes no number when every worker of the repo reads tickets by key", async () => {
    const jira = machine({ id: "j", hostname: "j", repos: ["solar"], capabilities: ["ticket", "ticket_key", "ticket_lookup"] });
    const { unmount } = renderWithFeed(<NewRunPage />, { machines: [jira] });
    const field = screen.getByRole("textbox", { name: "Ticket key" });
    expect(screen.queryByText(/issue number/i)).toBeNull();
    fireEvent.change(field, { target: { value: "42" } });
    expect(document.getElementById("issue-hint")?.textContent).toBe("Write the key of the ticket, such as PROJ-123. The workers of this target read no issue numbers.");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    fireEvent.change(field, { target: { value: "proj-7" } });
    expect(field.getAttribute("aria-invalid")).toBe("false");
    unmount();
    renderWithFeed(<NewRunPage />, { machines: [jira, ws] });
    const placement = () => screen.getByTestId("placement").textContent;
    type("42");
    expect(placement()).toContain("Will start on w");
    type("PROJ-7");
    expect(placement()).toContain("Will start on j");
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    fireEvent.change(document.getElementById("new-run-machine") as HTMLElement, { target: { value: "w" } });
    expect(placement()).toContain("W cannot do ticket runs with a ticket key");
    fireEvent.change(document.getElementById("new-run-machine") as HTMLElement, { target: { value: "j" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Ticket key" }), { target: { value: "42" } });
    expect(document.getElementById("issue-hint")?.textContent).toBe("Write the key of the ticket, such as PROJ-123. The picked machine reads no issue numbers.");
    expect(placement()).toContain("J is a Jira worker");
  });

  it("takes a number while a machine that has not connected yet may read issue numbers", () => {
    const jira = machine({ id: "j", hostname: "j", repos: ["solar"], capabilities: ["ticket", "ticket_key"] });
    renderWithFeed(<NewRunPage />, { machines: [jira, machine({ id: "n", hostname: "n", repos: [], capabilities: [], online: false, last_seen: null })] });
    type("42");
    expect(document.getElementById("new-run-issue")?.getAttribute("aria-invalid")).toBe("false");
    expect(screen.getByTestId("placement").textContent).toContain("No machine with the repo solar reads issue numbers");
  });

  it("keeps the title of the number that was sent, also when the field has another one before the answer", async () => {
    answer = (body) => ({ status: 200, body: found(body.ticket_number === 42 ? "Forty two" : "Forty three") });
    const lookup = globalThis.fetch;
    let started: (r: Response) => void = () => {};
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => (url === "/api/runs" ? new Promise<Response>((resolve) => (started = resolve)) : lookup(url, init)));
    const { store } = renderWithFeed(<NewRunPage />, { machines: [ws] });
    type("42");
    await vi.waitFor(() => expect(screen.getByTestId("ticket-lookup").textContent).toContain("Forty two"), { timeout: 2000 });
    fireEvent.click(screen.getByRole("button", { name: "Start run" }));
    type("43");
    await vi.waitFor(() => expect(screen.getByTestId("ticket-lookup").textContent).toContain("Forty three"), { timeout: 2000 });
    started(new Response(JSON.stringify(run({ id: "r42", kind: "ticket", prompt: undefined, ticket: { number: 42 }, state: "queued" })), { status: 201 }));
    await vi.waitFor(() => expect(store.getState().runs.r42).toMatchObject({ ticket_title: "Forty two" }));
    window.location.hash = "";
  });

  it("sends a key as a key, and asks nothing for text that is no ticket", async () => {
    answer = () => ({ status: 200, body: found("Fix login") });
    renderWithFeed(<NewRunPage />, { machines: [ws] });
    type("abc");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(asked).toEqual([]);
    expect(screen.queryByTestId("ticket-lookup")).toBeNull();
    type("proj-7");
    await line();
    expect(asked).toEqual([{ repo: "solar", ticket_key: "PROJ-7" }]);
  });

  it("warns about a ticket that does not exist, and keeps the start button usable", async () => {
    answer = () => ({ status: 200, body: { status: "not_found", machine_id: "w", message: "#9 was not found" } });
    renderWithFeed(<NewRunPage />, { machines: [ws] });
    type("9");
    await vi.waitFor(() => expect(screen.getByTestId("ticket-lookup").dataset.status).toBe("not_found"), { timeout: 2000 });
    expect(screen.getByTestId("ticket-lookup").textContent).toBe("#9 was not found. Check the number or key; the run can still start.");
    expect((screen.getByRole("button", { name: /^Start/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("says when no machine can look it up, or the server cannot be asked", async () => {
    answer = () => ({ status: 200, body: { status: "unavailable", message: "No online machine with the repo solar can look up #3 now." } });
    renderWithFeed(<NewRunPage />, { machines: [ws] });
    type("3");
    await vi.waitFor(() => expect(screen.getByTestId("ticket-lookup").dataset.status).toBe("unavailable"), { timeout: 2000 });
    answer = () => ({ status: 500, body: { error: "boom" } });
    type("4");
    await vi.waitFor(() => expect(screen.getByTestId("ticket-lookup").dataset.status).toBe("error"), { timeout: 2000 });
    expect(screen.getByTestId("ticket-lookup").textContent).toBe("The title could not be looked up: boom The run can still start.");
  });

  describe("the start of a run for a ticket that could not be read", () => {
    let created: unknown[] = [];
    const start = () => fireEvent.click(screen.getByRole("button", { name: "Start run" }));
    const shows = (status: string) => vi.waitFor(() => expect(screen.getByTestId("ticket-lookup").dataset.status).toBe(status), { timeout: 2000 });

    beforeEach(() => {
      created = [];
      const lookup = fetch;
      vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
        if (url !== "/api/runs" || init.method !== "POST") return lookup(url, init);
        created.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ error: "stop here" }), { status: 409 });
      });
    });

    it.each([
      ["not_found", { status: "not_found", machine_id: "w", message: "#9 was not found" }],
      ["failed", { status: "failed", machine_id: "w", message: "machine w could not read #9: no login" }],
    ])("asks once when the lookup says %s, and starts only after a yes", async (status, body) => {
      answer = () => ({ status: 200, body });
      renderWithFeed(<NewRunPage />, { machines: [ws] });
      type("9");
      await shows(status);
      start();
      expect((await screen.findByTestId("unread-ticket")).textContent).toContain(body.message);
      fireEvent.click(screen.getByRole("button", { name: "Go back" }));
      await vi.waitFor(() => expect(screen.queryByTestId("unread-ticket")).toBeNull());
      expect(created).toEqual([]);
      start();
      fireEvent.click(await screen.findByRole("button", { name: "Start run anyway" }));
      await vi.waitFor(() => expect(created).toMatchObject([{ kind: "ticket", ticket_number: 9 }]));
      expect(screen.queryByTestId("unread-ticket")).toBeNull();
    });

    it("starts at once when no machine was asked, or the last lookup of the same number gave no answer", async () => {
      answer = () => ({ status: 200, body: { status: "failed", message: "Too many ticket lookups wait for an answer." } });
      renderWithFeed(<NewRunPage />, { machines: [ws] });
      type("5");
      await shows("failed");
      start();
      await vi.waitFor(() => expect(created).toHaveLength(1));
      answer = () => ({ status: 200, body: { status: "not_found", machine_id: "w", message: "#9 was not found" } });
      type("9");
      await shows("not_found");
      answer = () => ({ status: 500, body: { error: "boom" } });
      type("");
      type("9");
      await shows("error");
      start();
      await vi.waitFor(() => expect(created).toHaveLength(2));
      expect(screen.queryByTestId("unread-ticket")).toBeNull();
    });

    it("closes the question when the target changes, and does not open it again by itself", async () => {
      answer = () => ({ status: 200, body: { status: "not_found", machine_id: "w", message: "#9 was not found" } });
      const { socket } = renderWithFeed(<NewRunPage />, { machines: [ws] });
      type("9");
      await shows("not_found");
      start();
      await screen.findByTestId("unread-ticket");
      act(() => socket.receive({ type: "machine", machine: machine({ id: "a", hostname: "a", repos: ["alpha"], capabilities: ws.capabilities }) }));
      fireEvent.change(screen.getByLabelText("Repository"), { target: { value: "alpha" } });
      await vi.waitFor(() => expect(asked).toHaveLength(2), { timeout: 2000 });
      expect(asked[1]).toEqual({ repo: "alpha", ticket_number: 9 });
      await shows("not_found");
      expect(screen.queryByTestId("unread-ticket")).toBeNull();
    });

    it("starts at once when no machine could look, and when the number changed since the answer", async () => {
      answer = ({ ticket_number: n }) => ({ status: 200, body: n === 9 ? { status: "not_found", machine_id: "w", message: "#9 was not found" } : { status: "unavailable", message: "No online machine" } });
      renderWithFeed(<NewRunPage />, { machines: [ws] });
      type("3");
      await shows("unavailable");
      start();
      await vi.waitFor(() => expect(created).toHaveLength(1));
      type("9");
      await shows("not_found");
      type("8");
      await vi.waitFor(() => expect((screen.getByRole("button", { name: "Start run" }) as HTMLButtonElement).disabled).toBe(false));
      start();
      await vi.waitFor(() => expect(created).toMatchObject([{ ticket_number: 3 }, { ticket_number: 8 }]));
      expect(screen.queryByTestId("unread-ticket")).toBeNull();
    });
  });
});
