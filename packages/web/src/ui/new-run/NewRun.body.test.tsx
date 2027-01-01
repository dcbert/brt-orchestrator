// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine, run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { NewRunPage } from "./NewRun.tsx";

// The request each run kind sends, recorded from the form before its redesign with the same steps. The redesign
// must send the same bytes for the same inputs.
const RECORDED: Record<string, string> = {
  "ticket, repo and number": "{\"kind\":\"ticket\",\"repo\":\"api\",\"ticket_number\":12,\"labels\":[],\"limits\":{}}",
  "ticket, every option": "{\"kind\":\"ticket\",\"repo\":\"zeta\",\"ticket_key\":\"PROJ-9\",\"labels\":[\"gpu\"],\"limits\":{\"max_cost_usd\":2.5},\"change_type\":\"fix\",\"instructions\":\"Keep the API.\",\"allow_unfetched_base\":true,\"mode\":\"verify\",\"verify_gates\":true,\"priority\":-4,\"machine_id\":\"a\",\"model\":\"claude-opus-5-5\",\"agent\":\"claude\"}",
  "ticket, workspace with a number and picked repos": "{\"kind\":\"ticket\",\"workspace\":\"work\",\"repo\":\"web\",\"picked_repos\":[\"web\"],\"ticket_number\":7,\"labels\":[],\"limits\":{},\"priority\":5}",
  "ticket, workspace with a key": "{\"kind\":\"ticket\",\"workspace\":\"work\",\"ticket_key\":\"PROJ-3\",\"labels\":[],\"limits\":{},\"mode\":\"verify\"}",
  "prompt, defaults": "{\"kind\":\"prompt\",\"repo\":\"api\",\"prompt\":\"Count the tests\",\"labels\":[],\"limits\":{}}",
  "prompt, every option": "{\"kind\":\"prompt\",\"repo\":\"zeta\",\"prompt\":\"Where is the CLI parsed?\",\"labels\":[\"linux\",\"gpu\"],\"limits\":{\"max_cost_usd\":10000},\"mode\":\"verify\",\"priority\":100,\"machine_id\":\"a\",\"model\":\"sonnet\",\"agent\":\"claude\"}",
};

const posts: { url: string; method: string; body: string }[] = [];
beforeEach(() => {
  posts.length = 0;
  localStorage.clear();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (String(url) === "/api/runs") posts.push({ url: String(url), method: init.method ?? "GET", body: String(init.body) });
    return new Response(JSON.stringify(run({ id: "new1" })), { status: 200 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const field = (id: string) => document.getElementById(id) as HTMLInputElement;
const set = (id: string, value: string) => fireEvent.change(field(id), { target: { value } });
const tick = (label: RegExp) => fireEvent.click(screen.getByLabelText(label));
const addLabel = (value: string) => {
  const input = screen.getByLabelText(/^Machine labels/);
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: "Enter" });
};
const kind = (name: "Ticket" | "Prompt") => fireEvent.click(screen.getByRole("radio", { name }));
const start = () => fireEvent.click(screen.getByRole("button", { name: /^(Start|Queue)/ }));
const workspace = () => {
  const target = field("new-run-repo") as unknown as HTMLSelectElement;
  fireEvent.change(target, { target: { value: [...target.options].find((o) => o.textContent === "workspace work")?.value } });
};

const plain = machine({ id: "a", hostname: "a", repos: ["solar", "zeta"], capabilities: ["ticket", "read_only_prompt", "local_copy_start"], capacity: 2 });
const ws = machine({ id: "w", hostname: "w", repos: ["api", "web"], capabilities: ["ticket", "workspace", "workspace_pick"], workspace: "work", capacity: 2 });

const scenarios: Record<string, () => void> = {
  "ticket, repo and number": () => {
    kind("Ticket");
    set("new-run-issue", "12");
  },
  "ticket, every option": () => {
    kind("Ticket");
    set("new-run-repo", "zeta");
    set("new-run-issue", "proj-9");
    set("new-run-instructions", "  Keep the API.  ");
    set("new-run-machine", "a");
    set("new-run-model", " claude-opus-5-5 ");
    addLabel("gpu");
    set("new-run-change-type", "fix");
    set("new-run-max-cost", "2.50");
    set("new-run-priority", "-4");
    tick(/Use the local copy/);
    set("new-run-preset", "verify");
    tick(/Run the gates on the base/);
  },
  "ticket, workspace with a number and picked repos": () => {
    kind("Ticket");
    workspace();
    set("new-run-issue", "7");
    set("new-run-issue-repo", "web");
    fireEvent.click(screen.getByRole("checkbox", { name: "api" }));
    set("new-run-priority", "5");
  },
  "ticket, workspace with a key": () => {
    kind("Ticket");
    workspace();
    set("new-run-issue", "PROJ-3");
    set("new-run-preset", "verify");
  },
  "prompt, defaults": () => {
    kind("Prompt");
    set("new-run-prompt", "  Count the tests\n");
  },
  "prompt, every option": () => {
    kind("Prompt");
    set("new-run-repo", "zeta");
    set("new-run-prompt", "Where is the CLI parsed?");
    set("new-run-machine", "a");
    set("new-run-model", "sonnet");
    addLabel("linux");
    addLabel("gpu");
    set("new-run-max-cost", "10000");
    set("new-run-priority", "100");
    tick(/^Verify only/);
  },
};

describe("the request of each run kind", () => {
  it.each(Object.keys(scenarios))("%s", async (name) => {
    localStorage.setItem("brt.newRun.repo", "api");
    renderWithFeed(<NewRunPage />, { machines: [plain, ws] });
    scenarios[name]?.();
    start();
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.method).toBe("POST");
    if (process.env.RECORD_BODIES) console.log(`RECORDED ${JSON.stringify(name)}: ${JSON.stringify(posts[0]?.body)},`);
    else expect(posts[0]?.body).toBe(RECORDED[name]);
  });
});
