// @vitest-environment jsdom
import { QUICK_PRESET, type AdviceLog, type Machine, type Run, type RunDigest, type Settings } from "@brt/protocol";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine, run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { NewRunPage } from "./NewRun.tsx";
import { RunView } from "../run/RunView.tsx";

type Entry = { rule: string; subject: string; entry: string };
let log: AdviceLog;
let entries: Entry[] = [];
let failLog = false;
let failDismiss = false;
let digests: RunDigest[] | null = null;
let asked: string[] = [];
let olderServer = false;
let hold: Promise<void> | null = null;

beforeEach(() => {
  localStorage.clear();
  log = { dismissed: [], counts: {} };
  entries = [];
  failLog = failDismiss = false;
  digests = null;
  asked = [];
  hold = null;
  olderServer = false;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (url === "/api/advice") return failLog ? new Response(JSON.stringify({ error: "not found" }), { status: 404 }) : new Response(JSON.stringify(log), { status: 200 });
    if (url.startsWith("/api/advice/runs?")) {
      asked.push(url.slice(url.indexOf("?") + 1));
      if (olderServer && url.includes("review=")) return new Response(JSON.stringify({ error: "Unrecognized key: review" }), { status: 400 });
      if (hold !== null) {
        const { signal } = init;
        await Promise.race([hold, new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))))]);
      }
      if (digests !== null) return new Response(JSON.stringify({ runs: digests }), { status: 200 });
    }
    if (url === "/api/advice/log") {
      const body = JSON.parse(String(init.body)) as Entry;
      if (failDismiss && body.entry === "dismissed") return new Response(JSON.stringify({ error: "The disk is full." }), { status: 500 });
      entries.push(body);
      if (body.entry === "dismissed") log = { ...log, dismissed: [{ rule: body.rule, subject: body.subject, at: new Date().toISOString() }] };
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const confined = { gates: true, sessions: true, dedicated_user: true };
const open = { gates: false, sessions: false, dedicated_user: false };
// The ids decide the guess when both are free: "a" comes first.
const atlas = machine({ id: "a", hostname: "atlas", sandbox: open });
const lynx = machine({ id: "l", hostname: "lynx", sandbox: confined });
const recent = () => new Date(Date.now() - 86_400_000).toISOString();
const finished = (n = 5): Run[] =>
  Array.from({ length: n }, (_, i) =>
    run({ id: `f${i}`, kind: "ticket", prompt: undefined, ticket: { number: i + 1 }, state: "delivered", created_at: recent(), usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: i + 0.5 } }),
  );
const settings = (over: Partial<Settings> = {}): Settings => ({ repo_limits: {}, templates: [], new_run_cost_limit_usd: null, ...over });
const page = (over: { machines?: Machine[]; runs?: Run[]; settings?: Settings } = {}) => renderWithFeed(<NewRunPage />, { machines: [atlas, lynx], runs: finished(), settings: settings(), ...over });

const block = () => screen.queryByRole("region", { name: "Suggestion" });
const shown = () => screen.findByRole("region", { name: "Suggestion" });
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 30)));
const field = (id: string) => document.getElementById(id) as HTMLInputElement;
const said = (entry: string) => entries.filter((e) => e.entry === entry).map((e) => e.rule);

describe("the suggestion of the New run page", () => {
  it("shows only the first of two, still and neutral, under the warnings, and records it once", async () => {
    page();
    const el = await shown();
    expect(screen.getAllByRole("region", { name: "Suggestion" })).toHaveLength(1);
    expect(el.textContent).toBe("SuggestionThis run would start on atlas, which does not confine the code the run executes. lynx confines it and can take the run now.Pin to lynxNot useful");
    expect(el.closest("[role=status],[role=alert],[aria-live]")).toBeNull();
    expect(el.querySelector("[role=status],[role=alert],[aria-live]")).toBeNull();
    expect(el.outerHTML).not.toMatch(/\bst-|warning|accent/);
    expect(screen.getByTestId("safety-warnings").compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await settle();
    expect(entries).toEqual([{ rule: "placement.confined_free", subject: "repo solar", entry: "shown" }]);
  });

  it("changes nothing until it is used; then it pins the machine, shows the field, and the next one follows", async () => {
    page();
    await shown();
    expect(field("new-run-machine").value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Pin to lynx" }));
    expect(field("new-run-machine").value).toBe("l");
    expect(screen.getByRole("button", { name: "Options" }).getAttribute("aria-expanded")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(field("new-run-machine")));
    fireEvent.click(screen.getByRole("button", { name: "Set the limit to $9" }));
    expect(field("new-run-max-cost").value).toBe("9");
    await settle();
    expect(block()).toBeNull();
    expect(said("accepted")).toEqual(["placement.confined_free", "cost.no_limit"]);
    expect(said("expired")).toEqual([]);
  });

  it("stays away after Not useful, also after a reload and in another browser", async () => {
    page({ runs: [] });
    await shown();
    fireEvent.click(screen.getByRole("button", { name: "Not useful" }));
    await waitFor(() => expect(block()).toBeNull());
    expect(document.activeElement).toBe(field("new-run-summary"));
    expect(field("new-run-machine").value).toBe("");
    cleanup();
    // A new page with an empty cache reads the list of the server.
    localStorage.clear();
    page({ runs: [] });
    await settle();
    expect(block()).toBeNull();
    expect(said("expired")).toEqual([]);
  });

  it("stays, with the reason, when the dismissal was not stored", async () => {
    failDismiss = true;
    page({ runs: [] });
    await shown();
    fireEvent.click(screen.getByRole("button", { name: "Not useful" }));
    await waitFor(() => expect(block()?.textContent).toContain("Not saved: The disk is full. Try again."));
    expect(screen.getByText(/^Not saved/).getAttribute("role")).toBe("alert");
  });

  it("records that it went away without an answer", async () => {
    page({ machines: [lynx] });
    await shown();
    fireEvent.change(field("new-run-max-cost"), { target: { value: "3" } });
    await settle();
    expect(block()).toBeNull();
    expect(said("expired")).toEqual(["cost.no_limit"]);
  });

  it("follows the switches, and is silent without the log of the server", async () => {
    page({ settings: settings({ advice: { enabled: true, rules: { "placement.confined_free": false } } }) });
    expect((await shown()).textContent).toContain("no cost limit");
    cleanup();
    page({ settings: settings({ advice: { enabled: false, rules: {} } }) });
    await settle();
    expect(block()).toBeNull();
    cleanup();
    failLog = true;
    page();
    await settle();
    expect(block()).toBeNull();
  });

  it("offers no machine that is full, not fit or failed its preflight, and none when the person chose the machine", async () => {
    localStorage.setItem("brt.newRun.repo", "solar");
    const failed = { finished_at: recent(), duration_ms: 5, checks: [{ id: "forge_login", status: "failed" as const, message: "no login" }] };
    const others: Record<string, Machine> = {
      full: { ...lynx, capacity: 1, active_runs: ["x"] },
      "another repo": { ...lynx, repos: ["web"] },
      draining: { ...lynx, draining: true },
      "no ticket runs": { ...lynx, capabilities: [] },
      "failed preflight": { ...lynx, preflight: failed },
    };
    for (const [why, other] of Object.entries(others)) {
      page({ machines: [atlas, other], runs: [] });
      await settle();
      expect(screen.getByTestId("placement").textContent, why).toContain("atlas");
      expect(block(), why).toBeNull();
      cleanup();
    }
    page({ runs: [] });
    await shown();
    fireEvent.change(field("new-run-machine"), { target: { value: "a" } });
    expect(block()).toBeNull();
  });

  it("offers no machine where a ticket run is not verified or stops in prepare, and offers it to a run without gates", async () => {
    const gates = (status: "warn" | "failed" | "ok") => ({ ...lynx, preflight: { finished_at: recent(), duration_ms: 5, checks: [{ id: "gates", repo: "solar", status, message: "x" }] } });
    for (const status of ["warn", "failed"] as const) {
      page({ machines: [atlas, gates(status)], runs: [] });
      await settle();
      expect(screen.getByTestId("placement").textContent, status).toContain("atlas");
      expect(block(), status).toBeNull();
      fireEvent.click(screen.getByRole("radio", { name: /Prompt/ }));
      expect((await shown()).textContent, status).toContain("Pin to lynx");
      cleanup();
      localStorage.clear();
    }
    page({ machines: [atlas, gates("ok")], runs: [] });
    expect((await shown()).textContent).toContain("Pin to lynx");
  });

  it("leaves every warning as it is", async () => {
    const warnings = () => [screen.getByTestId("safety-warnings").outerHTML, screen.getByTestId("placement").outerHTML, screen.getByTestId("run-facts").outerHTML, screen.getByTestId("options-summary").outerHTML];
    page();
    await shown();
    const withOne = warnings();
    cleanup();
    page({ settings: settings({ advice: { enabled: false, rules: {} } }) });
    await settle();
    expect(block()).toBeNull();
    expect(warnings()).toEqual(withOne);
  });
});

describe("the suggestions from the history", () => {
  const digest = (i: number, over: Partial<RunDigest> = {}): RunDigest => ({ run_id: `f${i}`, state: "delivered", created_at: recent(), started: true, review: true, follow_up: false, cost_complete: true, cost_limit: { stops: 0, not_raised: 0 }, gates: [], denials: [], ...over });
  const three = (over: Partial<RunDigest>) => [0, 1, 2].map((i) => digest(i, over));
  const rules = (...ids: string[]) => settings({ advice: { enabled: true, rules: Object.fromEntries(["placement.confined_free", "cost.no_limit", ...ids].map((id) => [id, false])) } });
  const type = (id: string, value: string) => fireEvent.change(field(id), { target: { value } });

  it("sets the limit to the median of the raised ones, only when the form has a lower limit", async () => {
    digests = three({ cost_limit: { first: 5, last: 12, stops: 1, not_raised: 0 } });
    page({ machines: [lynx] });
    await shown();
    type("new-run-max-cost", "5");
    fireEvent.click(await screen.findByRole("button", { name: "Set the limit to $12" }));
    expect(field("new-run-max-cost").value).toBe("12");
    await waitFor(() => expect(block()).toBeNull());
    expect(asked.filter((q) => q.includes("review"))).toEqual(["kind=ticket&repo=solar&review=true&follow_up=false"]);
  });

  // The third stopped run is older than the last 10 runs of every sort.
  const stopped = { cost_limit: { first: 5, last: 12, stops: 1, not_raised: 0 } };
  const mixed = () => [...finished(3), ...Array.from({ length: 12 }, (_, i) => run({ id: `q${i}`, kind: "ticket", prompt: undefined, ticket: { number: 50 + i }, state: "delivered", created_at: recent(), preset: QUICK_PRESET }))];
  const costOnly = () => rules("gate.baseline_broken", "policy.same_denial");

  it("finds the stopped runs among many without a review, and asks for the sort of this run only", async () => {
    digests = three(stopped);
    page({ machines: [lynx], runs: mixed(), settings: costOnly() });
    type("new-run-max-cost", "5");
    expect((await shown()).textContent).toContain("stopped 3 of the last 3 comparable finished ticket runs of solar");
    expect(asked).toEqual(["kind=ticket&repo=solar&review=true&follow_up=false"]);
  });

  it("asks an older server, which refuses the sort, for the runs of every sort", async () => {
    olderServer = true;
    digests = [...three(stopped), digest(3, { review: false })];
    page({ machines: [lynx], runs: mixed(), settings: costOnly() });
    type("new-run-max-cost", "5");
    await screen.findByRole("button", { name: "Set the limit to $12" });
    expect(asked).toEqual(["kind=ticket&repo=solar&review=true&follow_up=false", "kind=ticket&repo=solar"]);
  });

  it("opens the gates and the denials of a run in a new tab, so the form stays", async () => {
    digests = three({ gates: [{ gate_id: "test", verdict: "baseline_broken" }], denials: [{ tool: "WebFetch", count: 4 }] });
    page({ machines: [lynx], settings: rules() });
    const gates = await screen.findByRole("link", { name: "Open the gates of the newest one" });
    expect([gates.getAttribute("href"), gates.getAttribute("target")]).toEqual(["#/runs/f0?tab=gates", "_blank"]);
    cleanup();
    page({ machines: [lynx], settings: rules("gate.baseline_broken") });
    const denials = await screen.findByRole("link", { name: "Open the newest list" });
    expect([denials.getAttribute("href"), denials.getAttribute("target")]).toEqual(["#/runs/f0?tab=denials", "_blank"]);
    fireEvent.click(screen.getByRole("button", { name: "Not useful" }));
    await waitFor(() => expect(block()).toBeNull());
  });

  it("still come when a suggestion was dismissed while they were loading", async () => {
    digests = three({ denials: [{ tool: "WebFetch", count: 4 }] });
    let answer = () => {};
    hold = new Promise((resolve) => {
      answer = resolve;
    });
    page({ settings: settings({ advice: { enabled: true, rules: { "cost.no_limit": false } } }) });
    expect((await shown()).textContent).toContain("Pin to lynx");
    fireEvent.click(screen.getByRole("button", { name: "Not useful" }));
    await waitFor(() => expect(block()).toBeNull());
    answer();
    await screen.findByRole("link", { name: "Open the newest list" });
    expect(asked).toHaveLength(1);
  });

  it("goes to the empty instructions of a ticket whose runs were discarded", async () => {
    digests = [0, 1].map((i) => digest(i, { state: "discarded", ended_by: "person" }));
    const runs = [0, 1].map((i) => run({ id: `f${i}`, kind: "ticket", prompt: undefined, ticket: { number: 12 }, state: "discarded", created_at: recent() }));
    page({ machines: [lynx], runs, settings: rules() });
    await settle();
    expect(asked).toEqual([]);
    type("new-run-issue", "12");
    fireEvent.click(await screen.findByRole("button", { name: "Go to the instructions" }));
    await waitFor(() => expect(document.activeElement).toBe(field("new-run-instructions")));
    expect(asked).toEqual(["kind=ticket&ticket=12&repo=solar"]);
    type("new-run-instructions", "Keep the API.");
    await waitFor(() => expect(block()).toBeNull());
  });

  it("asks nothing with too few runs or the rules off, and is silent with an older server", async () => {
    page({ machines: [lynx], runs: finished(2), settings: rules() });
    await settle();
    cleanup();
    page({ machines: [lynx], settings: rules("cost.limit_often_reached", "gate.baseline_broken", "policy.same_denial") });
    await settle();
    expect(asked).toEqual([]);
    cleanup();
    page({ machines: [lynx], settings: rules() });
    await waitFor(() => expect(asked).toHaveLength(1));
    await settle();
    expect(block()).toBeNull();
  });
});

describe("with a preset", () => {
  const small = { id: "small", name: "Small", review: true, fix_rounds: 1, review_rounds: 0, max_cost_usd: 5, model: "haiku" };
  const project = { id: "alpha", name: "Alpha", colour: "blue" as const, repos: ["solar"], workspaces: [], default_preset: "small" };
  const withPreset = (over: object = {}) => settings({ projects: [project], presets: [{ ...small, ...over }] });
  const raised = [0, 1, 2].map((i): RunDigest => ({ run_id: `f${i}`, state: "delivered", created_at: recent(), started: true, review: true, follow_up: false, cost_complete: true, cost_limit: { first: 5, last: 12, stops: 1, not_raised: 0 }, gates: [{ gate_id: "test", verdict: "baseline_broken" }], denials: [] }));

  it("looks at the limit of the preset, and the click changes the field that wins over it", async () => {
    page({ machines: [lynx], settings: withPreset() });
    await settle();
    expect(block()).toBeNull();
    cleanup();
    digests = raised;
    page({ machines: [lynx], settings: withPreset({ max_cost_usd: 6 }) });
    await screen.findByRole("link", { name: "Open the gates of the newest one" });
    cleanup();
    page({ machines: [lynx], settings: withPreset() });
    expect(field("new-run-max-cost").value).toBe("5");
    fireEvent.click(await screen.findByRole("button", { name: "Set the limit to $12" }));
    expect(field("new-run-max-cost").value).toBe("12");
    expect(screen.getByTestId("run-facts").textContent).toContain("$12");
    expect(screen.queryByRole("button", { name: "Set the limit to $12" })).toBeNull();
  });

  it("asks for no instructions when the preset has some", async () => {
    digests = [0, 1].map((i) => ({ ...(raised[i] as RunDigest), state: "discarded", ended_by: "person", gates: [] }));
    const runs = [0, 1].map((i) => run({ id: `f${i}`, kind: "ticket", prompt: undefined, ticket: { number: 12 }, state: "discarded", created_at: recent() }));
    const type = () => fireEvent.change(field("new-run-issue"), { target: { value: "12" } });
    page({ machines: [lynx], runs, settings: withPreset() });
    type();
    await screen.findByRole("button", { name: "Go to the instructions" });
    cleanup();
    page({ machines: [lynx], runs, settings: withPreset({ implement_instructions: "Keep it small." }) });
    type();
    await settle();
    expect(block()).toBeNull();
  });

  it("compares only runs without a review for Quick, and says nothing about gates or costs for Verify only", async () => {
    digests = raised;
    const choose = (id: string) => fireEvent.change(field("new-run-preset"), { target: { value: id } });
    page({ machines: [lynx] });
    await shown();
    expect(screen.getByRole("button", { name: "Set the limit to $9" })).toBeTruthy();
    choose("quick");
    await screen.findByRole("link", { name: "Open the gates of the newest one" });
    choose("verify");
    await waitFor(() => expect(block()).toBeNull());
  });

  it("is silent while the chosen preset does not exist any more", async () => {
    const template = { id: "t1", name: "Old", kind: "ticket" as const, repo: "solar", labels: [], limits: {}, priority: 0, preset: "gone" };
    page({ machines: [lynx], settings: settings({ templates: [template] }) });
    await shown();
    fireEvent.change(field("new-run-template"), { target: { value: "t1" } });
    await waitFor(() => expect(block()).toBeNull());
  });
});

describe("a follow-up run", () => {
  const branch = ["ticket", "remote_branch_start"];
  const delivered = run({ id: "d1", kind: "ticket", prompt: undefined, ticket: { number: 12 }, state: "delivered", branch: "brt/12", created_at: recent() });
  const start = (over: Partial<Machine>) => {
    window.location.hash = "#/new?ticket_repo=solar&ticket=12&follow_up=d1";
    page({ machines: [{ ...atlas, capabilities: branch }, { ...lynx, ...over }], runs: [delivered] });
  };
  afterEach(() => {
    window.location.hash = "";
  });

  it("is offered only a machine that can continue the branch", async () => {
    start({ capabilities: ["ticket"] });
    await settle();
    expect(screen.getByTestId("placement").textContent).toContain("atlas");
    expect(block()).toBeNull();
    cleanup();
    start({ capabilities: branch });
    expect((await shown()).textContent).toContain("Pin to lynx");
  });
});

describe("the Evaluate page", () => {
  it("shows no suggestion while both rules of New run hold", async () => {
    const waiting = run({ kind: "ticket", prompt: undefined, ticket: { number: 12 }, stage: "evaluate", state: "to_evaluate", machine_id: "a" });
    renderWithFeed(<RunView runId="r1" tab="evaluate" tabChosen />, { machines: [atlas, lynx], runs: [waiting, ...finished()], settings: settings() });
    await settle();
    expect(screen.getByRole("tab", { name: /^You: .*evaluation/ }).getAttribute("aria-selected")).toBe("true");
    expect(document.body.textContent).not.toMatch(/suggestion/i);
    expect(entries).toEqual([]);
  });
});
