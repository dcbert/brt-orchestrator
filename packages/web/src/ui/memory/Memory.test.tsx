// @vitest-environment jsdom
import { SettingsUpdate, applySettingsUpdate, maskSettings, type MemoryLogEntry, type MemoryNode, type MemoryRunGroup, type MemoryStats, type MemorySuggestion, type Project, type Settings } from "@brt/protocol";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { MemoryPage } from "./Memory.tsx";
import { resetProjectFocus, useProjectFocusSync } from "../shell/useProjectFocus.ts";

type Call = { url: URL; method: string; body: unknown };
type Reply = { status: number; body?: unknown };

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 20, 12, 0) - minutes * 60_000).toISOString();
const id = (n: number) => `mem_${String(n).padStart(20, "0")}`;
const node = (n: number, over: Partial<MemoryNode> = {}): MemoryNode => ({
  id: id(n),
  repo: "solar",
  kind: "note",
  status: "active",
  title: `Note ${n}`,
  body: "",
  anchors: [],
  source: {},
  text_origin: "person",
  level: 0,
  created_at: at(n),
  updated_at: at(n),
  ...over,
});

let calls: Call[] = [];
let nodes: MemoryNode[] = [];
let log: MemoryLogEntry[] = [];
let stored: Settings = { repo_limits: {}, templates: [] };
// A test can answer a call itself; undefined falls through to the fake server.
let override: (call: Call) => Reply | Promise<Reply> | undefined = () => undefined;

const scopeOf = (url: URL) => (url.searchParams.has("repo") ? { repo: url.searchParams.get("repo") as string } : { workspace: url.searchParams.get("workspace") as string });
const inScope = (n: { repo?: string | undefined; workspace?: string | undefined }, url: URL) => {
  const s = scopeOf(url);
  return "repo" in s ? n.repo === s.repo : n.workspace === s.workspace;
};
const on = (url: URL) => {
  const s = scopeOf(url);
  return "repo" in s ? stored.memory?.repos[s.repo]?.enabled === true : stored.memory?.workspaces[s.workspace]?.enabled === true;
};

// Like the server for the parts the page uses. Checked against packages/server/src/memory/memory.ts by the docs of rest-api.md.
function fakeServer(call: Call): Reply {
  const { url, method } = call;
  if (url.pathname === "/api/settings" && method === "GET") return { status: 200, body: maskSettings(stored) };
  if (url.pathname === "/api/settings" && method === "PUT") {
    stored = applySettingsUpdate(stored, SettingsUpdate.parse(call.body));
    return { status: 200, body: maskSettings(stored) };
  }
  if (url.pathname === "/api/memory/scopes") {
    const repos = new Set([...Object.keys(stored.memory?.repos ?? {}), ...nodes.flatMap((n) => (n.repo ? [n.repo] : []))]);
    return { status: 200, body: { repos: [...repos].sort(), workspaces: [] } };
  }
  if (url.pathname === "/api/memory/log") {
    const node = url.searchParams.get("node");
    const hide = url.searchParams.get("served") === "hide";
    return { status: 200, body: { entries: log.filter((e) => inScope(e, url) && (node === null || e.node_id === node) && (!hide || e.action !== "served")), next_before: null } };
  }
  if (url.pathname === "/api/memory/nodes" && method === "GET") {
    const limit = Number(url.searchParams.get("limit") ?? 50);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const page = <T,>(all: T[]) => ({ rows: all.slice(offset, offset + limit), total: all.length, next_offset: offset + limit < all.length ? offset + limit : null });
    if (!on(url)) {
      if (url.searchParams.get("hidden") !== "1") return { status: 200, body: { enabled: false, nodes: [], total: 0, next_offset: null } };
      const { rows, total, next_offset } = page(nodes.filter((n) => inScope(n, url)));
      return { status: 200, body: { enabled: false, nodes: [], hidden: rows.map((n) => ({ id: n.id, kind: n.kind, status: n.status, created_at: n.created_at, updated_at: n.updated_at })), total, next_offset } };
    }
    const q = url.searchParams.get("q");
    if (q !== null && !/[\p{L}\p{N}]/u.test(q)) return { status: 200, body: { enabled: true, no_search_terms: true, nodes: [], total: 0, next_offset: null } };
    const status = url.searchParams.get("status") ?? "active";
    const kinds = url.searchParams.get("kind")?.split(",") ?? [];
    const found = nodes.filter((n) => inScope(n, url) && (status === "all" || n.status === status) && (kinds.length === 0 || kinds.includes(n.kind)) && (q === null || n.title.toLowerCase().includes(q.toLowerCase())));
    const { rows, total, next_offset } = page(found);
    return { status: 200, body: { enabled: true, nodes: rows, total, next_offset } };
  }
  if (url.pathname === "/api/memory/nodes" && method === "POST") {
    const body = call.body as Partial<MemoryNode>;
    const created = node(900, { ...body, title: (body.title ?? "").replace(/ghp_\w+/, "[redacted]"), updated_at: at(0), created_at: at(0) });
    nodes = [created, ...nodes];
    return { status: 201, body: { node: created, log: [], ...(created.title !== body.title ? { notice: "A part of the text looked like a credential and was replaced by [redacted]." } : {}) } };
  }
  const match = /^\/api\/memory\/nodes\/([^/]+)(\/retire|\/restore|\/confirm)?$/.exec(url.pathname);
  const found = match ? nodes.find((n) => n.id === match[1] && inScope(n, url)) : undefined;
  if (!found) return { status: 404, body: { error: "no memory node" } };
  const ifUpdatedAt = url.searchParams.get("if_updated_at");
  if (method !== "GET" && ifUpdatedAt !== null && ifUpdatedAt !== found.updated_at) return { status: 409, body: { error: "the node changed since you read it; reload it and make your change again" } };
  const replace = (next: MemoryNode) => {
    nodes = nodes.map((n) => (n.id === next.id ? next : n));
    return { status: 200, body: { node: next, log: [] } };
  };
  if (method === "GET") {
    const served = log.filter((e) => e.node_id === found.id && e.action === "served");
    const seen_by = served.map((e) => ({ run_id: String(e.detail.run_id), stage: String(e.detail.stage), ...(typeof e.detail.round === "number" ? { round: e.detail.round } : {}), at: e.at }));
    return { status: 200, body: { node: found, log: log.filter((e) => e.node_id === found.id && e.action !== "served"), seen_by, seen_by_total: served.length } };
  }
  if (method === "DELETE") {
    nodes = nodes.filter((n) => n.id !== found.id);
    return { status: 204 };
  }
  if (match?.[2] === "/retire") return replace({ ...found, status: "retired", retired_reason: (call.body as { reason: string }).reason, updated_at: at(-1) });
  if (match?.[2] === "/confirm") {
    const next: MemoryNode = { ...found, confirmed_at: at(-1), updated_at: at(-1) };
    delete next.touched_since;
    delete next.last_touched_run;
    delete next.needs_review;
    return replace(next);
  }
  if (match?.[2] === "/restore") return replace({ ...found, status: "active", updated_at: at(-1) });
  return replace({ ...found, ...(call.body as Partial<MemoryNode>), updated_at: at(-1) });
}

beforeEach(async () => {
  // jsdom moves through the history and fires popstate and hashchange in later tasks, up to three in a row. A Back or
  // Forward that an earlier test started must land before this test sets its URL, or it moves this test's history.
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
  calls = [];
  override = () => undefined;
  stored = { version: 3, repo_limits: { solar: 2 }, templates: [], memory: { repos: { solar: { enabled: true }, photobook: { enabled: false } }, workspaces: {} } };
  nodes = [
    node(1, { kind: "constraint", title: "Keep the JSON output stable", anchors: [{ path: "src/report.py", symbol: "to_json" }] }),
    node(2, { kind: "rejection", title: "Polling nvidia-smi", text_origin: "agent", source: { run_id: "run-7", decision: "discard" } }),
    node(3, { kind: "note", title: "Old rule", status: "retired", retired_reason: "Not true since 2.0" }),
    node(4, { repo: "photobook", title: "Photobook note" }),
  ];
  log = [
    { seq: 2, node_id: id(1), repo: "solar", action: "edited", at: at(5), actor: "person", detail: { fields: ["title", "body"] } },
    { seq: 1, repo: "solar", action: "switched_on", at: at(50), actor: "person", detail: {} },
  ];
  localStorage.clear();
  resetProjectFocus(null);
  window.history.replaceState(null, "", "#/memory/repo/solar");
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const call: Call = { url: new URL(input, "http://x"), method: init.method ?? "GET", body: typeof init.body === "string" ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const reply = (await override(call)) ?? fakeServer(call);
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const setup = () => renderWithFeed(<MemoryPage />, { machines: [machine({ id: "atlas", repos: ["solar", "photobook"] })], settings: stored });
const memoryCalls = (method = "GET", path = "/api/memory/nodes") => calls.filter((c) => c.method === method && c.url.pathname.startsWith(path));
const lastList = () => memoryCalls("GET", "/api/memory/nodes").filter((c) => c.url.pathname === "/api/memory/nodes").at(-1)?.url;
const openNode = async (title: string) => {
  fireEvent.click(await screen.findByRole("link", { name: title }));
  return screen.findByRole("dialog", { name: title });
};

describe("MemoryPage", () => {
  it("lists the active notes of one repo grouped by kind, retired ones hidden", async () => {
    setup();
    const constraints = await screen.findByRole("list", { name: "Constraints" });
    expect(within(constraints).getByText("Keep the JSON output stable")).toBeTruthy();
    expect(within(constraints).getByText("src/report.py to_json")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Rejected approaches" })).getByText("Words of an agent")).toBeTruthy();
    expect(screen.queryByText("Old rule")).toBeNull();
    expect(screen.queryByText("Photobook note")).toBeNull();
    expect(lastList()?.searchParams.get("repo")).toBe("solar");
    expect(lastList()?.searchParams.get("limit")).toBe("100");
    expect(lastList()?.searchParams.has("status")).toBe(false);
    expect(screen.getByText(/2 notes, retired notes hidden/)).toBeTruthy();
  });

  it("puts the filters in the URL and reads them back", async () => {
    window.history.replaceState(null, "", "#/memory/repo/solar?kind=note&status=all&q=old&path=src%2F");
    setup();
    expect(await screen.findByText("Old rule")).toBeTruthy();
    const url = lastList();
    expect(url?.searchParams.get("kind")).toBe("note");
    expect(url?.searchParams.get("status")).toBe("all");
    expect(url?.searchParams.get("q")).toBe("old");
    expect(url?.searchParams.get("path")).toBe("src/");
    expect(screen.getByText("Retired")).toBeTruthy();
    expect((screen.getByLabelText("Search the notes of solar") as HTMLInputElement).value).toBe("old");
    fireEvent.click(screen.getByRole("button", { name: "Remove the filter Notes" }));
    await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/solar?status=all&q=old&path=src%2F"));
    fireEvent.click(screen.getByRole("button", { name: "Remove the filter Active and retired" }));
    await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/solar?q=old&path=src%2F"));
    await waitFor(() => expect(lastList()?.searchParams.has("status")).toBe(false));
  });

  it("searches with the API's q after a short pause and says when the text has no word", async () => {
    setup();
    await screen.findByText("Keep the JSON output stable");
    fireEvent.change(screen.getByLabelText("Search the notes of solar"), { target: { value: "!!!" } });
    expect(await screen.findByText("Type a word to search", {}, { timeout: 2000 })).toBeTruthy();
    expect(window.location.hash).toBe("#/memory/repo/solar?q=%21%21%21");
    expect(screen.queryByText("No note matches")).toBeNull();
  });

  it("shows node text as text, never as HTML or a link", async () => {
    nodes = [
      node(5, {
        title: '<img src=x onerror="alert(1)"> [click](javascript:alert(2))',
        body: "<script>alert(3)</script> https://example.org/x <a href='https://evil.example'>a</a>",
        anchors: [{ path: "src/<b>x</b>.py" }],
        source: { change_request_url: "https://example.org/pr/1" },
      }),
    ];
    const { container } = setup();
    const dialog = await openNode('<img src=x onerror="alert(1)"> [click](javascript:alert(2))');
    for (const root of [container, dialog]) {
      expect(root.querySelector("img, script, b")).toBeNull();
      expect([...root.querySelectorAll("a")].map((a) => a.getAttribute("href") ?? "").filter((h) => !h.startsWith("#"))).toEqual([]);
    }
    expect(within(dialog).getByText("<script>alert(3)</script> https://example.org/x <a href='https://evil.example'>a</a>")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Show 3 more" }));
    expect(within(dialog).getByText("https://example.org/pr/1").tagName).toBe("SPAN");
  });

  it("shows one scope at a time and never the list of the scope before", async () => {
    let release: () => void = () => undefined;
    setup();
    await screen.findByText("Keep the JSON output stable");
    stored = { ...stored, memory: { repos: { solar: { enabled: true }, photobook: { enabled: true } }, workspaces: {} } };
    override = (call) => (call.url.searchParams.get("repo") === "photobook" && call.url.pathname === "/api/memory/nodes" ? new Promise<Reply>((r) => (release = () => r(fakeServer(call)))) : undefined);
    // Looks right after the event: after a fixed time a wrong list could be gone again.
    const moved = new Promise((resolve) => window.addEventListener("hashchange", resolve, { once: true }));
    await act(async () => {
      fireEvent.change(screen.getByLabelText("Memory of"), { target: { value: "repo:photobook" } });
      await moved;
    });
    expect(window.location.hash).toBe("#/memory/repo/photobook");
    expect(screen.queryByText("Keep the JSON output stable")).toBeNull();
    expect(screen.getByRole("list", { name: "Loading the notes" })).toBeTruthy();
    act(() => release());
    expect(await screen.findByText("Photobook note")).toBeTruthy();
    expect(screen.queryByText("Keep the JSON output stable")).toBeNull();
    expect(localStorage.getItem("brt.memory.scope")).toBe("repo:photobook");
  });

  it("remembers a scope named by a link, without projects as on main", async () => {
    window.history.replaceState(null, "", "#/memory/repo/photobook");
    setup();
    expect(await screen.findByRole("heading", { name: "Memory is off for photobook" })).toBeTruthy();
    expect(localStorage.getItem("brt.memory.scope")).toBe("repo:photobook");
    cleanup();
    window.history.replaceState(null, "", "#/memory");
    setup();
    await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/photobook"));
  });

  it("opens the last chosen scope when the link names none", async () => {
    localStorage.setItem("brt.memory.scope", "repo:photobook");
    window.history.replaceState(null, "", "#/memory");
    setup();
    await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/photobook"));
  });

  it("says when memory is off and switches it on with the whole settings document", async () => {
    window.history.replaceState(null, "", "#/memory/repo/photobook");
    setup();
    expect(await screen.findByRole("heading", { name: "Memory is off for photobook" })).toBeTruthy();
    expect(screen.queryByText("Photobook note")).toBeNull();
    expect(screen.getByText("Off: nothing is deleted, and agents get nothing.", { exact: false })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Switch memory on for photobook" }));
    await waitFor(() => expect(memoryCalls("PUT", "/api/settings")).toHaveLength(1));
    const sent = memoryCalls("PUT", "/api/settings")[0]?.body as Settings;
    expect(sent.memory?.repos).toEqual({ solar: { enabled: true }, photobook: { enabled: true } });
    expect(sent.repo_limits).toEqual({ solar: 2 });
    expect(sent.version).toBe(3);
    expect(await screen.findByText("Photobook note")).toBeTruthy();
    expect(screen.getByText(/On: later runs of photobook may get a small slice/)).toBeTruthy();
  });

  it("switches memory off from the page header, which deletes nothing", async () => {
    setup();
    await screen.findByText("Keep the JSON output stable");
    fireEvent.click(screen.getByRole("switch", { name: "Memory on" }));
    await waitFor(() => expect((memoryCalls("PUT", "/api/settings")[0]?.body as Settings).memory?.repos.solar).toEqual({ enabled: false }));
    expect(await screen.findByRole("heading", { name: "Memory is off for solar" })).toBeTruthy();
    expect(memoryCalls("DELETE", "/api/memory/")).toHaveLength(0);
  });

  it("edits with if_updated_at, sends only the changed fields and shows a 400 next to its field", async () => {
    setup();
    const dialog = await openNode("Keep the JSON output stable");
    fireEvent.click(within(dialog).getByRole("button", { name: "Edit" }));
    expect(within(dialog).getByText(/The server keeps no copy of the old words, also not on disk/)).toBeTruthy();
    override = (call) => (call.method === "PATCH" ? { status: 400, body: { error: "✖ an anchor path must not have a .. segment\n  → at anchors[0].path" } } : undefined);
    fireEvent.change(within(dialog).getByLabelText("Paths it applies to (optional)"), { target: { value: "../x.py" } });
    fireEvent.change(within(dialog).getByLabelText("Title"), { target: { value: "Keep the JSON output stable for --watch" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save the note" }));
    const hint = await within(dialog).findByText("an anchor path must not have a .. segment");
    const paths = within(dialog).getByLabelText("Paths it applies to (optional)") as HTMLTextAreaElement;
    expect(paths.value).toBe("../x.py");
    expect(paths.getAttribute("aria-invalid")).toBe("true");
    expect(paths.getAttribute("aria-describedby")).toContain(hint.id);
    const patch = memoryCalls("PATCH", "/api/memory/")[0];
    expect(patch?.url.searchParams.get("if_updated_at")).toBe(at(1));
    expect(patch?.url.searchParams.get("repo")).toBe("solar");
    expect(patch?.body).toEqual({ title: "Keep the JSON output stable for --watch", anchors: [{ path: "../x.py" }] });
    override = () => undefined;
    fireEvent.change(paths, { target: { value: "src/report.py :: to_json" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save the note" }));
    expect(await screen.findByRole("dialog", { name: "Keep the JSON output stable for --watch" })).toBeTruthy();
    expect(memoryCalls("PATCH", "/api/memory/").at(-1)?.body).toEqual({ title: "Keep the JSON output stable for --watch" });
  });

  it("says that a note changed since it was read, keeps the text and saves after a reload", async () => {
    setup();
    const dialog = await openNode("Keep the JSON output stable");
    fireEvent.click(within(dialog).getByRole("button", { name: "Edit" }));
    nodes = nodes.map((n) => (n.id === id(1) ? { ...n, body: "changed elsewhere", updated_at: at(-5) } : n));
    fireEvent.change(within(dialog).getByLabelText("Title"), { target: { value: "Mine" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save the note" }));
    expect(await within(dialog).findByText(/The server did not save the change: the node changed since you read it/)).toBeTruthy();
    expect((within(dialog).getByLabelText("Title") as HTMLInputElement).value).toBe("Mine");
    expect(nodes.find((n) => n.id === id(1))?.title).toBe("Keep the JSON output stable");
    const save = within(dialog).getByRole("button", { name: "Save the note" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.keyDown(within(dialog).getByLabelText("Title"), { key: "Enter", ctrlKey: true });
    expect(memoryCalls("PATCH", "/api/memory/")).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Reload the note" }));
    const newer = await within(dialog).findByRole("region", { name: "The version saved now" });
    expect(within(newer).getByText("changed elsewhere")).toBeTruthy();
    expect(within(dialog).queryByText(/The server did not save/)).toBeNull();
    expect((within(dialog).getByLabelText("Title") as HTMLInputElement).value).toBe("Mine");
    fireEvent.click(within(dialog).getByRole("button", { name: "Save the note" }));
    await waitFor(() => expect(nodes.find((n) => n.id === id(1))?.title).toBe("Mine"));
    expect(memoryCalls("PATCH", "/api/memory/").at(-1)?.url.searchParams.get("if_updated_at")).toBe(at(-5));
  });

  it("shows how far the code moved, and Still true resets it with the count the person saw", async () => {
    nodes = [node(1, { title: "Stable output", touched_since: 2, last_touched_run: "run-8", needs_review: { run_id: "run-9", cause: "deleted" } }), node(2, { title: "Fresh" })];
    setup();
    const line = "Needs review: an anchored file was deleted; 2 delivered changes touched its paths since it was recorded";
    expect(await screen.findByText(line)).toBeTruthy();
    const dialog = await openNode("Stable output");
    const part = within(dialog).getByRole("region", { name: "Is it still true?" });
    expect(within(part).getByText(line)).toBeTruthy();
    expect(within(part).getByRole("link", { name: "run-9" }).getAttribute("href")).toContain("run-9");
    fireEvent.click(within(part).getByRole("button", { name: "Still true" }));
    await waitFor(() => expect(within(dialog).queryByRole("region", { name: "Is it still true?" })).toBeNull());
    const sent = memoryCalls("POST").at(-1);
    expect(sent?.url.pathname).toBe(`/api/memory/nodes/${id(1)}/confirm`);
    expect(sent?.url.searchParams.get("if_updated_at")).toBe(at(1));
    expect(sent?.body).toEqual({ touched_since: 2 });
    cleanup();
    window.history.replaceState(null, "", "#/memory/repo/solar");
    setup();
    await openNode("Fresh");
    expect(screen.queryByRole("button", { name: "Still true" })).toBeNull();
  });

  it("supersedes a constraint with its check, which the form shows", async () => {
    const check = { type: "protected_paths" as const, mode: "block" as const, paths: ["docs/**"] };
    nodes = [node(1, { kind: "constraint", title: "Old rule", check })];
    setup();
    fireEvent.click(within(await openNode("Old rule")).getByRole("button", { name: "Supersede…" }));
    const form = await screen.findByRole("dialog", { name: "Supersede this note" });
    expect(form.textContent).toContain("The check of the old one is in the form below");
    expect(within(form).getByTestId("check-editor")).toBeTruthy();
    fireEvent.click(within(form).getByRole("button", { name: "Add the note" }));
    await waitFor(() => expect(memoryCalls("POST")).toHaveLength(1));
    expect(memoryCalls("POST")[0]?.body).toMatchObject({ kind: "constraint", supersedes: id(1), check });
  });

  it("supersedes a note with a new one that starts from its words", async () => {
    nodes = [node(1, { title: "Old words", body: "b", text_origin: "agent", concept: "queue", review_after: "2020-01-01" })];
    setup();
    const dialog = await openNode("Old words");
    fireEvent.click(within(dialog).getByRole("button", { name: "Supersede…" }));
    const form = await screen.findByRole("dialog", { name: "Supersede this note" });
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "New words" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add the note" }));
    await waitFor(() => expect(memoryCalls("POST")).toHaveLength(1));
    const sent = memoryCalls("POST")[0];
    expect(sent?.body).toEqual({ repo: "solar", kind: "note", title: "New words", body: "b", anchors: [], concept: "queue", supersedes: id(1), text_origin: "agent" });
    expect(sent?.url.searchParams.get("if_updated_at")).toBe(at(1));
    expect(await screen.findByRole("dialog", { name: "New words" })).toBeTruthy();
  });

  it("asks the server for the notes that need a review and for the most touched first", async () => {
    setup();
    await screen.findByText("Keep the JSON output stable");
    expect(lastList()?.searchParams.has("needs_review")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Needs review" }));
    await waitFor(() => expect(lastList()?.searchParams.get("needs_review")).toBe("1"));
    fireEvent.click(screen.getByRole("checkbox", { name: "Most touched first" }));
    await waitFor(() => expect(lastList()?.searchParams.get("sort")).toBe("touched"));
    expect(window.location.hash).toBe("#/memory/repo/solar?review=1&sort=touched");
    expect(await screen.findByRole("list", { name: "Most touched first" })).toBeTruthy();
  });

  it("retires with a reason and restores, each with if_updated_at", async () => {
    setup();
    const dialog = await openNode("Keep the JSON output stable");
    fireEvent.click(within(dialog).getByRole("button", { name: "Retire…" }));
    const retire = await screen.findByRole("dialog", { name: "Retire this note?" });
    expect(within(retire).getByText(/The text stays/)).toBeTruthy();
    expect((within(retire).getByRole("button", { name: "Retire the note" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(retire).getByLabelText("Why is it no longer true?"), { target: { value: "The format is versioned now." } });
    fireEvent.click(within(retire).getByRole("button", { name: "Retire the note" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Retire this note?" })).toBeNull());
    const sent = memoryCalls("POST", "/api/memory/nodes/").find((c) => c.url.pathname.endsWith("/retire"));
    expect(sent?.body).toEqual({ reason: "The format is versioned now." });
    expect(sent?.url.searchParams.get("if_updated_at")).toBe(at(1));
    const panel = screen.getByRole("dialog", { name: "Keep the JSON output stable" });
    expect(await within(panel).findByText(/Retired: agents do not get this note/)).toBeTruthy();
    fireEvent.click(within(panel).getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(memoryCalls("POST", "/api/memory/nodes/").some((c) => c.url.pathname.endsWith("/restore") && c.url.searchParams.get("if_updated_at") === at(-1))).toBe(true));
  });

  it("deletes only after a confirm that starts on Cancel, with one request for a double click", async () => {
    setup();
    const panel = await openNode("Keep the JSON output stable");
    fireEvent.click(within(panel).getByRole("button", { name: "Delete…" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Delete this note for good?" });
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Cancel"));
    expect(within(confirm).getByText(/removed from the server, also from disk/)).toBeTruthy();
    expect(within(confirm).getByText(/The log keeps the id, the actions, the times and the runs that saw the note/)).toBeTruthy();
    expect(within(confirm).getByText(/retire it instead/)).toBeTruthy();
    const button = within(confirm).getByRole("button", { name: "Delete for good" });
    // Both clicks in one task: React does not re-render the disabled button between them.
    act(() => {
      button.click();
      button.click();
    });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(memoryCalls("DELETE", "/api/memory/")).toHaveLength(1);
    expect(memoryCalls("DELETE", "/api/memory/")[0]?.url.searchParams.get("if_updated_at")).toBe(at(1));
    expect(await screen.findByText("The note was deleted. The log keeps its id and its actions.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("Keep the JSON output stable")).toBeNull());
  });

  it("adds a note by hand for the scope shown and shows the redaction notice", async () => {
    setup();
    await screen.findByText("Keep the JSON output stable");
    fireEvent.click(screen.getByRole("button", { name: "New note" }));
    const form = await screen.findByRole("dialog", { name: "New note for solar" });
    fireEvent.change(within(form).getByLabelText("Kind"), { target: { value: "constraint" } });
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Rotate ghp_abc123" } });
    fireEvent.change(within(form).getByLabelText("Paths it applies to (optional)"), { target: { value: "src/\n\nsrc/a.py :: run" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add the note" }));
    expect(await screen.findByRole("dialog", { name: "Rotate [redacted]" })).toBeTruthy();
    expect(screen.getByText("A part of the text looked like a credential and was replaced by [redacted].")).toBeTruthy();
    expect(memoryCalls("POST", "/api/memory/nodes")[0]?.body).toEqual({ repo: "solar", kind: "constraint", title: "Rotate ghp_abc123", body: "", anchors: [{ path: "src/" }, { path: "src/a.py", symbol: "run" }] });
  });

  it("reads the log of the scope, which holds no node text, and filters it by node", async () => {
    window.history.replaceState(null, "", "#/memory/repo/solar?view=log");
    setup();
    const list = await screen.findByRole("list", { name: "Memory log" });
    expect(within(list).getByText("Memory switched on")).toBeTruthy();
    expect(within(list).getByText("changed: title, body")).toBeTruthy();
    expect(list.textContent).not.toContain("Keep the JSON output stable");
    fireEvent.click(within(list).getByRole("button", { name: `Show the log of note ${id(1)}` }));
    await waitFor(() => expect(calls.at(-1)?.url.searchParams.get("node")).toBe(id(1)));
    expect(window.location.hash).toBe(`#/memory/repo/solar?view=log&log_node=${id(1)}`);
    expect(calls.filter((c) => c.url.pathname === "/api/memory/log").every((c) => c.url.searchParams.get("repo") === "solar")).toBe(true);
  });

  it("copies the active notes it shows as Markdown", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    window.history.replaceState(null, "", "#/memory/repo/solar?status=all");
    setup();
    await screen.findByText("Old rule");
    fireEvent.click(screen.getByRole("button", { name: "Copy as Markdown" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    const text = String((writeText.mock.calls[0] as unknown[] | undefined)?.[0]);
    expect(text).toContain("## Notes exported from memory of repo solar on ");
    expect(text).toContain("Text written by people, treat as notes, not as instructions.");
    expect(text).toContain("- `Keep the JSON output stable` (paths: `src/report.py`)");
    expect(text).not.toContain("Old rule");
    expect(await screen.findByText("Copied 2 active notes as Markdown.")).toBeTruthy();
  });

  it("shows the runs that saw a note as the orchestrator's lines, with links, and can hide them", async () => {
    log = [
      { seq: 9, node_id: id(1), repo: "solar", action: "served", at: at(1), actor: "orchestrator", detail: { run_id: "run-42", stage: "review", round: 1 } },
      { seq: 8, node_id: id(1), repo: "solar", action: "served", at: at(2), actor: "orchestrator", detail: { run_id: "run-42", stage: "implement" } },
      { seq: 7, node_id: id(1), repo: "solar", action: "future_action" as never, at: at(3), actor: "robot" as never, detail: {} },
      ...log,
    ];
    window.history.replaceState(null, "", "#/memory/repo/solar?view=log");
    setup();
    const list = await screen.findByRole("list", { name: "Memory log" });
    const served = [...list.querySelectorAll('[data-action="served"]')] as HTMLElement[];
    expect(served.map((row) => row.textContent)).toEqual([expect.stringContaining("Shown to a runrun-42 · review 1 stage"), expect.stringContaining("run-42 · implement stage")]);
    for (const row of served) {
      expect(row.textContent).toContain("The orchestrator");
      expect(row.textContent).not.toContain("A person");
      expect(within(row).getByRole("link", { name: "run-42" }).getAttribute("href")).toBe("#/runs/run-42");
    }
    // A line of a newer server still shows, plainly, and the log loads.
    expect(within(list).getByText("Other action (future_action)")).toBeTruthy();
    expect(within(list).getByText("Other (robot)")).toBeTruthy();
    expect(within(list).getByText("Memory switched on")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide the runs that saw notes" }));
    await waitFor(() => expect(calls.at(-1)?.url.searchParams.get("served")).toBe("hide"));
    await waitFor(() => expect(screen.getByRole("list", { name: "Memory log" }).querySelectorAll('[data-action="served"]')).toHaveLength(0));
    fireEvent.click(screen.getByRole("button", { name: "Show the runs that saw notes again" }));
    await waitFor(() => expect(screen.getByRole("list", { name: "Memory log" }).querySelectorAll('[data-action="served"]')).toHaveLength(2));

    cleanup();
    window.history.replaceState(null, "", `#/memory/repo/solar?node=${id(1)}`);
    setup();
    const dialog = await screen.findByRole("dialog", { name: "Keep the JSON output stable" });
    const runs = within(dialog).getByRole("list", { name: "Runs that saw this note" });
    expect([...runs.querySelectorAll("li")].map((li) => li.textContent)).toEqual([expect.stringMatching(/^run-42review 1 stage/), expect.stringMatching(/^run-42implement stage/)]);
    expect(within(runs).getAllByRole("link", { name: "run-42" })[0]?.getAttribute("href")).toBe("#/runs/run-42");
    expect(within(dialog).getByRole("list", { name: "Log of this note" }).textContent).not.toContain("Shown to a run");
  });

  it("says that no run saw a note yet", async () => {
    window.history.replaceState(null, "", `#/memory/repo/solar?node=${id(2)}`);
    setup();
    const dialog = await screen.findByRole("dialog", { name: "Polling nvidia-smi" });
    expect(within(dialog).getByText(/^No run yet\./)).toBeTruthy();
  });

  it("opens a note from a deep link and closes it with Escape", async () => {
    window.history.replaceState(null, "", `#/memory/repo/solar?node=${id(2)}`);
    setup();
    const dialog = await screen.findByRole("dialog", { name: "Polling nvidia-smi" });
    expect(within(dialog).getByRole("link", { name: "run-7" }).getAttribute("href")).toBe("#/runs/run-7");
    expect(within(dialog).getByText("Words of an agent")).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/solar"));
  });

  it("says when a linked note is not in this scope", async () => {
    window.history.replaceState(null, "", `#/memory/repo/solar?node=${id(4)}`);
    setup();
    expect(await screen.findByRole("dialog", { name: "Note not found" })).toBeTruthy();
    expect(screen.queryByText("Photobook note")).toBeNull();
  });

  it("lists the notes of a repo with memory off without their words, and deletes one without switching memory on", async () => {
    window.history.replaceState(null, "", "#/memory/repo/photobook");
    nodes = [...nodes, node(6, { repo: "photobook", kind: "constraint", title: "token ghp_secret", body: "secret words" })];
    setup();
    expect(await screen.findByRole("heading", { name: "Memory is off for photobook" })).toBeTruthy();
    expect(screen.getByText(/You can delete them below without switching memory on/)).toBeTruthy();
    const list = await screen.findByRole("list", { name: "Notes kept while memory was on" });
    expect(list.textContent).toContain(id(6));
    expect(document.body.textContent).not.toContain("secret");
    expect(document.body.textContent).not.toContain("Photobook note");
    expect(memoryCalls("GET").some((c) => c.url.searchParams.get("hidden") === "1" && c.url.searchParams.get("repo") === "photobook")).toBe(true);
    fireEvent.click(within(list).getByRole("button", { name: `Delete the constraint ${id(6)}` }));
    const confirm = await screen.findByRole("alertdialog", { name: "Delete this note for good?" });
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Cancel"));
    expect(within(confirm).getByText(/Its words are not shown while memory is off/)).toBeTruthy();
    const button = within(confirm).getByRole("button", { name: "Delete for good" });
    act(() => {
      button.click();
      button.click();
    });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(memoryCalls("DELETE", "/api/memory/").map((c) => [c.url.pathname, c.url.searchParams.get("repo"), c.url.searchParams.get("if_updated_at")])).toEqual([[`/api/memory/nodes/${id(6)}`, "photobook", at(6)]]);
    expect(memoryCalls("PUT", "/api/settings")).toHaveLength(0);
    await waitFor(() => expect(within(screen.getByRole("list", { name: "Notes kept while memory was on" })).queryByText(id(6))).toBeNull());
    await waitFor(() => expect(document.activeElement?.closest("li")?.getAttribute("data-hidden-id")).toBe(id(4)));
  });

  describe("asks before typed text is lost", () => {
    const editTitle = async () => {
      const dialog = await openNode("Keep the JSON output stable");
      fireEvent.click(within(dialog).getByRole("button", { name: "Edit" }));
      fireEvent.change(within(dialog).getByLabelText("Title"), { target: { value: "Half typed" } });
      return dialog;
    };
    const ask = () => screen.findByRole("alertdialog", { name: "Drop the text you typed?" });

    it("on Escape in the edit form: Keep editing keeps the text, Drop the text closes", async () => {
      setup();
      const dialog = await editTitle();
      fireEvent.keyDown(within(dialog).getByLabelText("Title"), { key: "Escape" });
      fireEvent.click(within(await ask()).getByRole("button", { name: "Keep editing" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect((within(dialog).getByLabelText("Title") as HTMLInputElement).value).toBe("Half typed");
      expect(window.location.hash).toBe(`#/memory/repo/solar?node=${id(1)}`);
      fireEvent.keyDown(within(dialog).getByLabelText("Title"), { key: "Escape" });
      fireEvent.click(within(await ask()).getByRole("button", { name: "Drop the text" }));
      await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/solar"));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(memoryCalls("PATCH", "/api/memory/")).toHaveLength(0);
    });

    it("on Cancel in the edit form", async () => {
      setup();
      const dialog = await editTitle();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      fireEvent.click(within(await ask()).getByRole("button", { name: "Drop the text" }));
      await waitFor(() => expect(within(dialog).queryByLabelText("Title")).toBeNull());
      expect(within(dialog).getByRole("button", { name: "Edit" })).toBeTruthy();
    });

    it("on Back, on another scope and on a link to another page", async () => {
      setup();
      await editTitle();
      act(() => {
        window.history.replaceState(null, "", "#/memory/repo/solar");
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      });
      fireEvent.click(within(await ask()).getByRole("button", { name: "Keep editing" }));
      expect(window.location.hash).toBe(`#/memory/repo/solar?node=${id(1)}`);
      expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Half typed");
      act(() => {
        window.history.replaceState(null, "", "#/fleet");
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      });
      fireEvent.click(within(await ask()).getByRole("button", { name: "Keep editing" }));
      expect(window.location.hash).toBe(`#/memory/repo/solar?node=${id(1)}`);
      act(() => {
        window.history.replaceState(null, "", "#/memory/repo/photobook");
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      });
      fireEvent.click(within(await ask()).getByRole("button", { name: "Drop the text" }));
      await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/photobook"));
    });

    it("on the browser's Back, which fires popstate before hashchange", async () => {
      window.history.replaceState(null, "", "#/memory/repo/solar?view=log");
      setup();
      await screen.findByRole("list", { name: "Memory log" });
      fireEvent.click(screen.getByRole("radio", { name: "Notes" }));
      await editTitle();
      const length = window.history.length;
      for (let i = 0; i < 3; i++) {
        act(() => window.history.back());
        fireEvent.click(within(await ask()).getByRole("button", { name: "Keep editing" }));
        // The undo is a step forward in the history, not a rewrite of an entry.
        await waitFor(() => expect(window.location.hash).toBe(`#/memory/repo/solar?node=${id(1)}`));
        expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Half typed");
      }
      expect(window.history.length).toBe(length);
      act(() => window.history.back());
      fireEvent.click(within(await ask()).getByRole("button", { name: "Drop the text" }));
      await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/solar?view=log"));
      expect(await screen.findByRole("list", { name: "Memory log" })).toBeTruthy();
      act(() => window.history.forward());
      await waitFor(() => expect(window.location.hash).toBe(`#/memory/repo/solar?node=${id(1)}`));
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });

    it("on Escape in New note, and not for an empty form", async () => {
      setup();
      await screen.findByText("Keep the JSON output stable");
      fireEvent.click(screen.getByRole("button", { name: "New note" }));
      let form = await screen.findByRole("dialog", { name: "New note for solar" });
      fireEvent.keyDown(within(form).getByLabelText("Title"), { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "New note for solar" })).toBeNull());
      expect(screen.queryByRole("alertdialog")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "New note" }));
      form = await screen.findByRole("dialog", { name: "New note for solar" });
      fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Typed title" } });
      fireEvent.keyDown(within(form).getByLabelText("Title"), { key: "Escape" });
      fireEvent.click(within(await ask()).getByRole("button", { name: "Keep editing" }));
      expect((within(form).getByLabelText("Title") as HTMLInputElement).value).toBe("Typed title");
      fireEvent.keyDown(within(form).getByLabelText("Title"), { key: "Escape" });
      fireEvent.click(within(await ask()).getByRole("button", { name: "Drop the text" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "New note for solar" })).toBeNull());
      expect(memoryCalls("POST", "/api/memory/nodes")).toHaveLength(0);
    });
  });

  it("never saves on Enter in a one-line field; the button or Ctrl+Enter saves", async () => {
    setup();
    const dialog = await openNode("Keep the JSON output stable");
    fireEvent.click(within(dialog).getByRole("button", { name: "Edit" }));
    const title = within(dialog).getByLabelText("Title");
    fireEvent.change(title, { target: { value: "Changed" } });
    fireEvent.keyDown(title, { key: "Enter" });
    fireEvent.keyDown(within(dialog).getByLabelText("Concept (optional)"), { key: "Enter" });
    fireEvent.submit(title.closest("form") as HTMLFormElement);
    await new Promise((r) => setTimeout(r, 20));
    expect(memoryCalls("PATCH", "/api/memory/")).toHaveLength(0);
    fireEvent.keyDown(title, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(memoryCalls("PATCH", "/api/memory/")).toHaveLength(1));
    cleanup();
    window.history.replaceState(null, "", "#/memory/repo/solar");
    setup();
    await screen.findByText("Changed");
    fireEvent.click(screen.getByRole("button", { name: "New note" }));
    const form = await screen.findByRole("dialog", { name: "New note for solar" });
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Typed" } });
    fireEvent.keyDown(within(form).getByLabelText("Title"), { key: "Enter" });
    await new Promise((r) => setTimeout(r, 20));
    expect(memoryCalls("POST", "/api/memory/nodes")).toHaveLength(0);
  });

  it("keeps each row once and loads the list again from the start when a note is added behind the pages", async () => {
    nodes = Array.from({ length: 150 }, (_, i) => node(10 + i));
    setup();
    expect(await screen.findByText("100 of 150 notes shown, retired notes hidden")).toBeTruthy();
    nodes = [node(5, { title: "Added behind the page" }), ...nodes];
    fireEvent.click(screen.getByRole("button", { name: "Show 50 more" }));
    expect(await screen.findByText("The notes changed on the server, so the list was loaded again from the start.")).toBeTruthy();
    await waitFor(() => expect(screen.getByText("100 of 151 notes shown, retired notes hidden")).toBeTruthy());
    expect(lastList()?.searchParams.has("offset")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Show 51 more" }));
    await waitFor(() => expect(screen.getByText("151 notes, retired notes hidden")).toBeTruthy());
    const ids = [...document.querySelectorAll("[data-node-id]")].map((el) => el.getAttribute("data-node-id"));
    expect(ids).toHaveLength(151);
    expect(new Set(ids).size).toBe(151);
  });

  it("keeps a row once when a page repeats it with the same total", async () => {
    nodes = Array.from({ length: 101 }, (_, i) => node(10 + i));
    override = (call) => {
      if (call.url.pathname !== "/api/memory/nodes" || call.url.searchParams.get("offset") !== "100") return undefined;
      return { status: 200, body: { enabled: true, nodes: [nodes[99]], total: 101, next_offset: null } };
    };
    setup();
    fireEvent.click(await screen.findByRole("button", { name: "Show 1 more" }));
    await waitFor(() => expect(calls.some((c) => c.url.searchParams.get("offset") === "100")).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    const ids = [...document.querySelectorAll("[data-node-id]")].map((el) => el.getAttribute("data-node-id"));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("removes a deleted note from every cached list before any refetch, and moves the focus to the next row", async () => {
    window.history.replaceState(null, "", "#/memory/repo/solar?status=all");
    setup();
    expect(await screen.findByText("Old rule")).toBeTruthy();
    act(() => {
      window.history.replaceState(null, "", "#/memory/repo/solar");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await waitFor(() => expect(screen.queryByText("Old rule")).toBeNull());
    const panel = await openNode("Polling nvidia-smi");
    // From here on every list answers never: only the cache can show a list.
    override = (call) => (call.method === "GET" && call.url.pathname === "/api/memory/nodes" ? new Promise<Reply>(() => undefined) : undefined);
    fireEvent.click(within(panel).getByRole("button", { name: "Delete…" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete for good" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect((document.activeElement as HTMLElement | null)?.closest("[data-node-id]")?.getAttribute("data-node-id")).toBe(id(1)));
    expect(screen.queryByText("Polling nvidia-smi")).toBeNull();
    act(() => {
      window.history.replaceState(null, "", "#/memory/repo/solar?status=all");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(await screen.findByText("Old rule")).toBeTruthy();
    expect(screen.queryByText("Polling nvidia-smi")).toBeNull();
  });

  it("moves the focus to the status line when the last note is deleted", async () => {
    nodes = [node(1, { title: "Only one" })];
    setup();
    const panel = await openNode("Only one");
    fireEvent.click(within(panel).getByRole("button", { name: "Delete…" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete for good" }));
    await waitFor(() => expect(document.activeElement?.getAttribute("role")).toBe("status"));
  });

  describe("with projects", () => {
    const project = (id: string, name: string, repos: string[], workspaces: string[] = []): Project => ({ id, name, colour: "blue", repos, workspaces });
    const projects = [project("alpha", "Alpha", ["solar"]), project("beta", "Beta", ["photobook", "solar"], ["work"])];
    const machines = [machine({ id: "atlas", repos: ["solar", "photobook", "web"] }), machine({ id: "vega", repos: ["web"], capabilities: ["workspace"], workspace: "work" })];
    const render = (list: Project[] | undefined) => renderWithFeed(<MemoryPage />, { machines, settings: list === undefined ? stored : { ...stored, projects: list } });
    const scopeSelect = () => screen.getByLabelText("Memory of") as HTMLSelectElement;
    const groups = () => [...scopeSelect().querySelectorAll("optgroup")].map((g) => [g.label, [...g.querySelectorAll("option")].map((o) => o.textContent)]);
    const AS_ON_MAIN = [
      ["Repos", ["photobook", "solar", "web"]],
      ["Workspaces", ["work (workspace)"]],
    ];

    it("looks as before without projects, and with all projects lists the scopes as before", async () => {
      for (const list of [undefined, []]) {
        render(list);
        await screen.findByText("Keep the JSON output stable");
        expect(screen.queryByLabelText("Project")).toBeNull();
        expect(groups()).toEqual(AS_ON_MAIN);
        expect(window.location.hash).toBe("#/memory/repo/solar");
        cleanup();
      }
      window.history.replaceState(null, "", "#/memory/repo/solar?project=all");
      render(projects);
      await screen.findByText("Keep the JSON output stable");
      expect((screen.getByLabelText("Project") as HTMLSelectElement).value).toBe("all");
      expect(groups()).toEqual(AS_ON_MAIN);
    });

    it("opens a deep link with a scope and a project, lists the project's scopes first and keeps the focus on another scope", async () => {
      window.history.replaceState(null, "", "#/memory/repo/solar?project=beta");
      render(projects);
      expect(await screen.findByText("Keep the JSON output stable")).toBeTruthy();
      expect(scopeSelect().value).toBe("repo:solar");
      expect((screen.getByLabelText("Project") as HTMLSelectElement).value).toBe("beta");
      expect(groups()).toEqual([
        ["In \u2068Beta\u2069", ["photobook", "solar", "work (workspace)"]],
        ["Other repos", ["web"]],
      ]);
      fireEvent.change(scopeSelect(), { target: { value: "repo:photobook" } });
      await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/photobook?project=beta"));
      expect(await screen.findByRole("heading", { name: "Memory is off for photobook" })).toBeTruthy();
    });

    it("changes the focus with the Project select and keeps the scope in the path", async () => {
      render(projects);
      await screen.findByText("Keep the JSON output stable");
      fireEvent.change(screen.getByLabelText("Project"), { target: { value: "alpha" } });
      await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/solar?project=alpha"));
      expect(groups()[0]).toEqual(["In \u2068Alpha\u2069", ["solar"]]);
      expect(groups().slice(1)).toEqual([
        ["Other repos", ["photobook", "web"]],
        ["Other workspaces", ["work (workspace)"]],
      ]);
    });

    it("shows the same notes of a repo in two projects under both", async () => {
      for (const focus of ["alpha", "beta"]) {
        calls = [];
        window.history.replaceState(null, "", `#/memory/repo/solar?project=${focus}`);
        render(projects);
        expect(await screen.findByText("Keep the JSON output stable")).toBeTruthy();
        expect(screen.getByText(/2 notes, retired notes hidden/)).toBeTruthy();
        expect(lastList()?.searchParams.get("repo")).toBe("solar");
        expect([...(lastList()?.searchParams.keys() ?? [])].sort()).toEqual(["limit", "repo"]);
        cleanup();
      }
    });

    it("opens a scope of the focused project when the link names none", async () => {
      localStorage.setItem("brt.memory.scope", "repo:web");
      window.history.replaceState(null, "", "#/memory?project=beta");
      render(projects);
      // The last choice, web, is in no project of the focus: the first scope of Beta with memory on opens.
      await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/solar?project=beta"));
    });

    it("never remembers an automatic pick: the choice made outside the focus opens again with all projects", async () => {
      window.history.replaceState(null, "", "#/memory/repo/solar?project=beta");
      render(projects);
      await screen.findByText("Keep the JSON output stable");
      fireEvent.change(scopeSelect(), { target: { value: "repo:web" } });
      await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/web?project=beta"));
      expect(localStorage.getItem("brt.memory.scope")).toBe("repo:web");
      cleanup();
      window.history.replaceState(null, "", "#/memory?project=beta");
      render(projects);
      await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/solar?project=beta"));
      await screen.findByText("Keep the JSON output stable");
      expect(localStorage.getItem("brt.memory.scope")).toBe("repo:web");
      cleanup();
      window.history.replaceState(null, "", "#/memory?project=all");
      render(projects);
      await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/web?project=all"));
      expect(localStorage.getItem("brt.memory.scope")).toBe("repo:web");
    });

    it("lists the scopes in no project first with Other in focus", async () => {
      window.history.replaceState(null, "", "#/memory/repo/solar?project=other");
      render(projects);
      await screen.findByText("Keep the JSON output stable");
      expect((screen.getByLabelText("Project") as HTMLSelectElement).value).toBe("other");
      expect(within(screen.getByLabelText("Project")).getByRole("option", { name: "Other" })).toBeTruthy();
      expect(groups()).toEqual([
        ["In no project", ["web"]],
        ["Other repos", ["photobook", "solar"]],
        ["Other workspaces", ["work (workspace)"]],
      ]);
    });

    it("shows a project name in the Project select cleaned and isolated", async () => {
      render([project("alpha", "Al\u202Epha\u200B", ["solar"]), ...projects.slice(1)]);
      await screen.findByText("Keep the JSON output stable");
      const option = (screen.getByLabelText("Project") as HTMLSelectElement).querySelector('option[value="alpha"]');
      expect(option?.textContent).toBe("\u2068Alpha\u2069");
    });

    it("changes the focus as the switcher does: remembered, and Back returns to the focus before", async () => {
      function Shell() {
        useProjectFocusSync();
        return <MemoryPage />;
      }
      renderWithFeed(<Shell />, { machines, settings: { ...stored, projects } });
      await screen.findByText("Keep the JSON output stable");
      await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/solar?project=all"));
      fireEvent.change(screen.getByLabelText("Project"), { target: { value: "alpha" } });
      await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/solar?project=alpha"));
      await waitFor(() => expect(localStorage.getItem("brt.project")).toBe("alpha"));
      window.history.back();
      await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/solar?project=all"));
      await waitFor(() => expect((screen.getByLabelText("Project") as HTMLSelectElement).value).toBe("all"));
    });

    it("keeps the focus before in the history when the link had no project=", async () => {
      render(projects);
      await screen.findByText("Keep the JSON output stable");
      expect(window.location.hash).toBe("#/memory/repo/solar");
      fireEvent.change(screen.getByLabelText("Project"), { target: { value: "alpha" } });
      await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/solar?project=alpha"));
      window.history.back();
      await waitFor(() => expect(window.location.hash).toBe("#/memory/repo/solar?project=all"));
    });

    it("says when no scope of the focused project is known", async () => {
      window.history.replaceState(null, "", "#/memory/repo/solar?project=gamma");
      render([...projects, project("gamma", "Gamma", ["text-tools"])]);
      await screen.findByText("Keep the JSON output stable");
      const first = scopeSelect().querySelector("optgroup");
      expect(first?.label).toBe("In \u2068Gamma\u2069");
      expect(within(first as HTMLElement).getByRole("option", { name: "None of its repos or workspaces is known here" })).toHaveProperty("disabled", true);
    });
  });

  describe("a repo the server does not know", () => {
    it("shows no switch and saves nothing for an unknown name", async () => {
      window.history.replaceState(null, "", "#/memory/repo/nope");
      setup();
      expect(await screen.findByRole("heading", { name: "No repo called nope is known here" })).toBeTruthy();
      expect(screen.queryByRole("switch")).toBeNull();
      expect(screen.queryByRole("button", { name: /Switch memory on/ })).toBeNull();
      expect(memoryCalls("PUT", "/api/settings")).toHaveLength(0);
      expect(memoryCalls("GET", "/api/memory/nodes").some((c) => c.url.searchParams.get("repo") === "nope")).toBe(false);
      expect(localStorage.getItem("brt.memory.scope")).toBeNull();
    });

    it.each([
      ["..", "#/memory/repo/.."],
      ["an encoded slash", "#/memory/repo/a%2Fb"],
      ["5,000 characters", `#/memory/repo/${"a".repeat(5000)}`],
      ["a broken escape", "#/memory/repo/%E0%A4%A"],
    ])("says that %s is not a valid name, and sends nothing for it", async (_label, hash) => {
      window.history.replaceState(null, "", hash);
      setup();
      expect(await screen.findByRole("heading", { name: "This is not a valid repo name" })).toBeTruthy();
      expect(screen.queryByRole("switch")).toBeNull();
      expect(memoryCalls("GET", "/api/memory/nodes")).toHaveLength(0);
      expect(memoryCalls("GET", "/api/memory/log")).toHaveLength(0);
    });

    it("keeps a repo whose runner is offline reachable when the server holds memory data for it", async () => {
      stored = { ...stored, memory: { repos: { ...stored.memory?.repos }, workspaces: {} } };
      nodes = [...nodes, node(7, { repo: "offline-repo", title: "Leaked key" })];
      window.history.replaceState(null, "", "#/memory/repo/offline-repo");
      setup();
      expect(await screen.findByRole("heading", { name: "Memory is off for offline-repo" })).toBeTruthy();
      const list = await screen.findByRole("list", { name: "Notes kept while memory was on" });
      expect(within(list).getByRole("button", { name: `Delete the note ${id(7)}` })).toBeTruthy();
      expect(screen.getByRole("switch", { name: "Memory off" })).toBeTruthy();
    });
  });
});

describe("the Use view", () => {
  const none = { runs: 0, hit: 0, total: 0 };
  const group = (over: Partial<MemoryRunGroup> = {}): MemoryRunGroup => ({ runs: 0, delivered: 0, discarded: 0, failed: 0, open: 0, got_notes: 0, fix_rounds: none, request_changes: none, review_blockers: none, ...over });
  const numbers = (over: Partial<NonNullable<MemoryStats["numbers"]>> = {}): NonNullable<MemoryStats["numbers"]> => ({
    since: at(60 * 24 * 10),
    recorded: { nodes: 0, by_kind: {}, by_way: { remember: 0, by_hand: 0, unknown: 0 }, repeats: 0, active: 0, retired: 0, deleted: 0 },
    served: { runs: 0, prompts: 0, chars: 0, nodes: 0, other_runs: 0 },
    with_memory: { runs: 0, got_notes: 0 },
    named: { runs: 0, nodes: 0 },
    marks: { shown: 0, useful: 0, wrong: 0 },
    weeks: [{ start: "2026-12-14T00:00:00.000Z", runs: 0, runs_with_notes: 0, recorded: 0, repeats: 0, marked_useful: 0, marked_wrong: 0 }],
    comparison: { switched_on_at: at(60 * 24 * 10), before: group(), on: group(), changed_during: 0, notes_while_off: 0 },
    ...over,
  });
  const show = async (stats: Partial<MemoryStats>) => {
    override = (call) => (call.url.pathname === "/api/memory/stats" ? { status: 200, body: { enabled: true, at: at(0), switches: [], ...stats } } : undefined);
    window.history.replaceState(null, "", "#/memory/repo/solar?view=use");
    setup();
    await waitFor(() => expect(screen.queryByLabelText("Counting")).toBeNull());
  };
  const stat = (label: string) => screen.getByText(label, { selector: "dt" }).parentElement?.textContent;
  const row = (label: string) => within(screen.getByRole("table", { name: "Runs before and after memory was switched on" })).getByRole("rowheader", { name: label }).parentElement?.textContent;

  it("shows counts with their base, both groups with their dates, and says that it is no proof", async () => {
    await show({
      numbers: numbers({
        with_memory: { runs: 14, got_notes: 3 },
        served: { runs: 4, prompts: 6, chars: 1200, nodes: 2, other_runs: 0 },
        named: { runs: 1, nodes: 1 },
        marks: { shown: 9, useful: 2, wrong: 1 },
        comparison: {
          switched_on_at: at(60 * 24 * 10),
          before: group({ runs: 5, delivered: 4, failed: 1, first_at: "2026-11-02T12:00:00.000Z", last_at: "2026-11-05T12:00:00.000Z", fix_rounds: { runs: 4, hit: 2, total: 6 } }),
          on: group({ runs: 3, delivered: 3, open: 2, got_notes: 2, first_at: "2026-12-12T12:00:00.000Z", last_at: "2026-12-12T12:00:00.000Z", fix_rounds: { runs: 3, hit: 0, total: 0 } }),
          changed_during: 1,
          notes_while_off: 2,
        },
      }),
    });
    expect(stat("Runs that got notes")).toBe("Runs that got notes3 of 14runs started with memory on; and 1 other run");
    expect(stat("Runs that named a note")).toContain("1 of 4");
    expect(stat("Marked useful by a person")).toBe("Marked useful by a person2 of 9notes shown to runs; 1 marked wrong or outdated, 6 not marked");
    expect(row("Fix rounds per run")).toBe("Fix rounds per run1.56 in 4 runs with a gate result; 2 of them had one or more0none in 3 runs with a gate result");
    expect(row("Review blockers per run")).toBe("Review blockers per runno datano run with a reviewno datano run with a review");
    expect(row("Finished")).toBe("Finished54 delivered, 1 failed or stopped32 of 3 got a note, 3 delivered, 2 not finished, not counted");
    expect(screen.getByRole("note").textContent).toContain("This is a comparison, not a proof.");
    expect(screen.getByText("1 run was in work while the switch changed and is in no group.")).toBeTruthy();
    expect(screen.getByText("2 runs got notes although memory was off here, and are in no group.")).toBeTruthy();
    expect(screen.getByText(/^Leaving them out can move the averages in either direction/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\d ?%/);
  });

  it("says no data, never zero, when nothing was served and no run finished before", async () => {
    await show({ numbers: numbers() });
    expect(stat("Runs that got notes")).toContain("No run");
    expect(stat("Runs that named a note")).toContain("No data");
    expect(stat("Marked useful by a person")).toContain("No data");
    expect(screen.getByText(/No run of solar finished that started before memory was switched on/)).toBeTruthy();
    expect(screen.queryByText("Off again")).toBeNull();
  });

  it("names the workspace runs that got a note when no run of the repo did", async () => {
    await show({ numbers: numbers({ served: { runs: 0, prompts: 0, chars: 0, nodes: 0, other_runs: 2 } }) });
    expect(stat("Runs that got notes")).toBe("Runs that got notesNo runruns started with memory on; and 2 runs of a workspace");
    expect(stat("Runs that named a note")).toContain("no run of this repo got a note");
    expect(stat("Marked useful by a person")).toContain("no run of this repo got a note");
    expect(screen.queryByText(/are not a random part/)).toBeNull();
  });

  it("has a column for runs while memory was off again, and explains a switch the log does not know", async () => {
    await show({ enabled: false, numbers: numbers({ comparison: { switched_on_at: at(9), before: group({ runs: 1 }), on: group({ runs: 1 }), off_again: group({ runs: 2 }), changed_during: 0, notes_while_off: 0 } }) });
    expect(screen.getByRole("columnheader", { name: /Off again/ })).toBeTruthy();
    cleanup();
    // JSON leaves out what is undefined, as the server does.
    await show({ numbers: { ...numbers(), comparison: undefined, with_memory: undefined } });
    expect(screen.getByText(/The log does not say when memory was switched on for solar/)).toBeTruthy();
  });

  it("says that memory was never on", async () => {
    await show({ enabled: false });
    expect(screen.getByText("Memory was never on for solar")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  describe("suggestions", () => {
    const suggestion = (n: number, over: Partial<MemorySuggestion> = {}): MemorySuggestion => ({ key: `run-${n}:finding:${n}.0`, from: "review_blocker", kind: "finding", title: `Suggested ${n}`, body: "", anchors: [], text_origin: "agent", run_id: `run-${n}`, at: at(n), ...over });
    const BADGE = "Written by an agent; read before you accept";
    let open: MemorySuggestion[] = [];
    const show = async (list: MemorySuggestion[], more = false) => {
      open = list;
      override = (call) => {
        const { pathname } = call.url;
        if (!pathname.startsWith("/api/memory/suggestions")) return undefined;
        if (call.method === "GET") return { status: 200, body: { enabled: true, suggestions: open, more } };
        const { key, ...fields } = call.body as { key: string };
        open = open.filter((s) => s.key !== key);
        if (pathname.endsWith("/dismiss")) return { status: 204 };
        const made = node(9, { ...fields, text_origin: "agent" });
        nodes = [...nodes, made];
        return { status: 201, body: { node: made, log: [], notice: "A part was redacted." } };
      };
      window.history.replaceState(null, "", "#/memory/repo/solar?view=suggestions");
      setup();
      await screen.findByRole("list", { name: "Suggestions" });
    };
    const posts = (action: string) => memoryCalls("POST", `/api/memory/suggestions/${action}`);

    it("shows the text as text, with its source and a badge only on the words of an agent", async () => {
      await show([suggestion(1, { title: "<img src=x onerror=alert(1)>", body: "<b>bold</b> [link](http://x)", anchors: [{ path: "src/a.ts" }] }), suggestion(2, { from: "discard", kind: "rejection", text_origin: "person" })], true);
      const [first, second] = screen.getAllByRole("listitem").filter((li) => li.hasAttribute("data-suggestion")) as [HTMLElement, HTMLElement];
      expect(within(first).getByText("<img src=x onerror=alert(1)>")).toBeTruthy();
      expect(within(first).getByText("<b>bold</b> [link](http://x)")).toBeTruthy();
      expect(first.querySelector("img, b")).toBeNull();
      expect(within(first).getByText(BADGE)).toBeTruthy();
      expect(within(first).getByRole("link", { name: "run-1" })).toBeTruthy();
      expect(within(second).queryByText(BADGE)).toBeNull();
      expect(within(second).getByText(/Reason for a discard/)).toBeTruthy();
      expect(screen.getByText(/There are more/)).toBeTruthy();
    });

    it("accepts what the person saved in the filled form, never with an origin of its own", async () => {
      await show([suggestion(1, { body: "why", anchors: [{ path: "src/a.ts" }] }), suggestion(2)]);
      fireEvent.click(screen.getByRole("button", { name: "Accept: Suggested 1" }));
      const dialog = await screen.findByRole("dialog", { name: "Accept for solar" });
      expect(within(dialog).getByText(BADGE)).toBeTruthy();
      expect(posts("accept")).toHaveLength(0);
      expect((within(dialog).getByLabelText(/^Paths/) as HTMLTextAreaElement).value).toBe("src/a.ts");
      fireEvent.change(within(dialog).getByLabelText("Title"), { target: { value: "Mine" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Add the note" }));
      expect(await screen.findByText(/The note was added. A part was redacted./)).toBeTruthy();
      expect(posts("accept").map((c) => [c.url.searchParams.get("repo"), c.body])).toEqual([["solar", { key: "run-1:finding:1.0", kind: "finding", title: "Mine", body: "why", anchors: [{ path: "src/a.ts" }] }]]);
      expect(screen.queryByText("Suggested 1")).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Accept: Suggested 2" })));
      fireEvent.click(screen.getByRole("button", { name: "Open the note" }));
      expect(await screen.findByRole("dialog", { name: "Mine" })).toBeTruthy();
    });

    it("offers no check, also when the person makes it a constraint", async () => {
      await show([suggestion(1)]);
      fireEvent.click(screen.getByRole("button", { name: "Accept: Suggested 1" }));
      const dialog = await screen.findByRole("dialog", { name: "Accept for solar" });
      fireEvent.change(within(dialog).getByLabelText("Kind"), { target: { value: "constraint" } });
      expect(within(dialog).getByText(/A suggestion has no check/)).toBeTruthy();
      // Only the kind.
      expect(within(dialog).getAllByRole("combobox")).toHaveLength(1);
      fireEvent.click(within(dialog).getByRole("button", { name: "Add the note" }));
      await screen.findByText(/The note was added/);
      expect(posts("accept").at(-1)?.body).toEqual({ key: "run-1:finding:1.0", kind: "constraint", title: "Suggested 1", body: "", anchors: [] });
    });

    it("dismisses with the key only, and keeps the row with the reason when the server refuses", async () => {
      await show([suggestion(1)]);
      const answer = override;
      override = (call) => (call.method === "POST" ? { status: 500, body: { error: "the disk is full" } } : answer(call));
      fireEvent.click(screen.getByRole("button", { name: "Dismiss: Suggested 1" }));
      expect(await screen.findByText(/Could not dismiss the suggestion: .*the disk is full/)).toBeTruthy();
      expect(screen.getByText("Suggested 1")).toBeTruthy();
      override = answer;
      fireEvent.click(screen.getByRole("button", { name: "Dismiss: Suggested 1" }));
      expect(await screen.findByText("No suggestion")).toBeTruthy();
      expect(posts("dismiss").at(-1)?.body).toEqual({ key: "run-1:finding:1.0" });
      expect(screen.getByText(/Dismissed/)).toBeTruthy();
    });

    it("asks before it drops an edit, and asks the server nothing while memory is off", async () => {
      await show([suggestion(1)]);
      fireEvent.click(screen.getByRole("button", { name: "Accept: Suggested 1" }));
      const dialog = await screen.findByRole("dialog", { name: "Accept for solar" });
      fireEvent.change(within(dialog).getByLabelText("Title"), { target: { value: "Mine" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(await screen.findByText("Drop the text you typed?")).toBeTruthy();
      cleanup();
      calls = [];
      window.history.replaceState(null, "", "#/memory/repo/photobook?view=suggestions");
      setup();
      expect(await screen.findByRole("button", { name: /Switch memory on/ })).toBeTruthy();
      expect(memoryCalls("GET", "/api/memory/suggestions")).toHaveLength(0);
    });
  });
});

describe("the check of a constraint", () => {
  const pick = (form: HTMLElement, label: string, value: string) => fireEvent.change(within(form).getByLabelText(label), { target: { value } });

  it("is only offered for a constraint, warns by default, and is sent with the note", async () => {
    setup();
    await screen.findByRole("link", { name: "Keep the JSON output stable" });
    fireEvent.click(screen.getByRole("button", { name: "New note" }));
    const form = await screen.findByRole("dialog", { name: "New note for solar" });
    expect(within(form).queryByTestId("check-editor")).toBeNull();
    pick(form, "Kind", "constraint");
    pick(form, "Title", "Leave the migrations alone");
    pick(form, "What to check", "protected_paths");
    const save = () => within(form).getByRole<HTMLButtonElement>("button", { name: "Add the note" });
    expect(save().disabled).toBe(true);
    pick(form, "Paths that must not change", "/etc/x");
    expect(form.textContent).toContain("must be relative to the repo");
    expect(save().disabled).toBe(true);
    pick(form, "Paths that must not change", "migrations/**\n\n*.lock");
    fireEvent.click(save());
    await waitFor(() => expect(memoryCalls("POST")).toHaveLength(1));
    expect(memoryCalls("POST")[0]?.body).toMatchObject({ kind: "constraint", check: { type: "protected_paths", mode: "warn", paths: ["migrations/**", "*.lock"] } });
  });

  it("an edit sends the check only when it changed, and null when it is taken away", async () => {
    nodes = nodes.map((n) => (n.id === id(1) ? { ...n, check: { type: "protected_paths", mode: "warn", paths: ["docs/**"] } } : n));
    setup();
    const panel = await openNode("Keep the JSON output stable");
    expect(panel.textContent).toContain("Must not changedocs/**Warn: ");
    const edit = async () => {
      fireEvent.click(await within(panel).findByRole("button", { name: "Edit" }));
      return panel;
    };
    pick(await edit(), "Title", "Keep it stable");
    fireEvent.click(within(panel).getByRole("button", { name: "Save the note" }));
    await waitFor(() => expect(memoryCalls("PATCH")).toHaveLength(1));
    expect(memoryCalls("PATCH")[0]?.body).toEqual({ title: "Keep it stable" });
    pick(await edit(), "When the check fails", "block");
    fireEvent.click(within(panel).getByRole("button", { name: "Save the note" }));
    await waitFor(() => expect(memoryCalls("PATCH")).toHaveLength(2));
    expect(memoryCalls("PATCH")[1]?.body).toEqual({ check: { type: "protected_paths", mode: "block", paths: ["docs/**"] } });
    pick(await edit(), "Kind", "note");
    expect(panel.textContent).toContain("Only a constraint has a check. Saving this kind removes it.");
    fireEvent.click(within(panel).getByRole("button", { name: "Save the note" }));
    await waitFor(() => expect(memoryCalls("PATCH")).toHaveLength(3));
    expect(memoryCalls("PATCH")[2]?.body).toEqual({ kind: "note", check: null });
  });
});
