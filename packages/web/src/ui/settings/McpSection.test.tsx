// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpTokenList } from "@brt/protocol";
import { renderWithFeed } from "../../testing/render.tsx";
import { addCommand, addCommandByVariable, McpSection } from "./McpSection.tsx";

const TOKEN = `brt_mcp_0123abcd_${"a".repeat(43)}`;
const one = { id: "4f1c9a20", name: "work laptop", created_at: "2026-01-01T00:00:00.000Z" };
let list: McpTokenList;
let calls: string[];
let bodies: unknown[];
let status: number;

beforeEach(() => {
  list = { available: true, tokens: [one] };
  calls = [];
  bodies = [];
  status = 200;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push(`${method} ${url}`);
    if (status !== 200) return new Response(JSON.stringify({ error: "not found" }), { status });
    if (method === "GET") return new Response(JSON.stringify(list), { status: 200 });
    if (method === "DELETE") {
      list = { available: true, tokens: [] };
      return new Response(null, { status: 204 });
    }
    bodies.push(JSON.parse(String(init.body)));
    const record = { ...one, id: "0123abcd", name: (JSON.parse(String(init.body)) as { name: string }).name };
    list = { available: true, tokens: [one, record] };
    return new Response(JSON.stringify({ record, token: TOKEN }), { status: 201 });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the MCP tokens of the Settings page", () => {
  it("makes a token, shows the command once and drops it with Done", async () => {
    renderWithFeed(<McpSection />);
    const name = await screen.findByLabelText("Name of the new token");
    const make = screen.getByRole("button", { name: "Make token" }) as HTMLButtonElement;
    expect(make.disabled).toBe(true);
    fireEvent.change(name, { target: { value: " desk " } });
    fireEvent.click(make);
    fireEvent.click(make);
    const made = await screen.findByTestId("mcp-made");
    expect(within(made).getByText(addCommand(window.location.origin, TOKEN))).toBeTruthy();
    expect(calls.filter((c) => c === "POST /api/mcp-tokens")).toHaveLength(1);
    fireEvent.click(within(made).getByRole("button", { name: "Done" }));
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(await screen.findByRole("button", { name: "End token desk" })).toBeTruthy();
  });

  it("sends what a token may start, only when the switch is on and the numbers fit", async () => {
    renderWithFeed(<McpSection />);
    fireEvent.change(await screen.findByLabelText("Name of the new token"), { target: { value: "desk" } });
    fireEvent.click(screen.getByRole("switch", { name: "May start runs" }));
    const make = screen.getByRole("button", { name: "Make token" }) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText(/Runs per hour/), { target: { value: "0" } });
    expect(make.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Runs per hour/), { target: { value: "2" } });
    fireEvent.click(make);
    await screen.findByTestId("mcp-made");
    expect(bodies).toEqual([{ name: "desk", start: { runs_per_hour: 2, max_cost_usd: 5 } }]);
  });

  it("offers a command that holds only the name of a variable", async () => {
    renderWithFeed(<McpSection />);
    fireEvent.change(await screen.findByLabelText("Name of the new token"), { target: { value: "desk" } });
    fireEvent.click(screen.getByRole("button", { name: "Make token" }));
    const made = within(await screen.findByTestId("mcp-made"));
    fireEvent.click(made.getByRole("button", { name: "Keep the token out of the command" }));
    expect(made.getByText(addCommandByVariable(window.location.origin))).toBeTruthy();
    expect(addCommandByVariable(window.location.origin)).toMatch(/'Authorization: Bearer \$\{BRT_MCP_TOKEN\}'$/);
  });

  it("says that no token can be made before there is a form, and still ends the ones there are", async () => {
    list = { available: false, reason: "An MCP token goes only over TLS.", tokens: [one] };
    renderWithFeed(<McpSection />);
    expect(await screen.findByText("An MCP token goes only over TLS.")).toBeTruthy();
    expect(screen.queryByLabelText("Name of the new token")).toBeNull();
    expect(screen.getByRole("button", { name: "End token work laptop" })).toBeTruthy();
  });

  it("asks before it ends a token", async () => {
    renderWithFeed(<McpSection />);
    fireEvent.click(await screen.findByRole("button", { name: "End token work laptop" }));
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(calls.some((c) => c.startsWith("DELETE"))).toBe(false);
    fireEvent.click(dialog.getByRole("button", { name: "End token" }));
    await waitFor(() => expect(screen.getByText("No token yet. Make one to connect Claude Code.")).toBeTruthy());
    expect(calls).toContain("DELETE /api/mcp-tokens/4f1c9a20");
  });

  it("says why there is none: the login, or an older server", async () => {
    list = { available: false, reason: "An MCP token belongs to a user.", tokens: [] };
    renderWithFeed(<McpSection />);
    expect(await screen.findByText("An MCP token belongs to a user.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Make token" })).toBeNull();
    cleanup();
    status = 404;
    renderWithFeed(<McpSection />);
    expect(await screen.findByText(/This server is older than the page/)).toBeTruthy();
  });
});
