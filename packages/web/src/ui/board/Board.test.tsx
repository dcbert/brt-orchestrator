// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine, run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { costStopReason } from "../../../../server/src/runs/facts.ts";
import { UNCAPTURED_NOTE as SERVER_UNCAPTURED_NOTE } from "../../../../server/src/runs/evidence.ts";
import { BoardPage } from "./Board.tsx";
import { basePack } from "../evaluate/warnings-parity.fixtures.ts";
import { forgetRunFilter } from "../shared/useRunFilter.ts";

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let reply: (call: Call) => Promise<{ status: number; body?: unknown }> = async () => ({ status: 200, body: {} });

beforeEach(() => {
  calls = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const call = { url, method: init.method ?? "GET", body: typeof init.body === "string" ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const { status, body } = await reply(call);
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  });
  forgetRunFilter();
  window.location.hash = "#/board";
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const column = (id: string) => {
  const el = document.querySelector<HTMLElement>(`[data-column="${id}"]`);
  if (!el) throw new Error(`no column ${id}`);
  return within(el);
};
const card = (id: string) => {
  const el = document.querySelector<HTMLElement>(`[data-run-id="${id}"]`);
  if (!el) throw new Error(`no card ${id}`);
  return within(el);
};

const queued = (id: string, minute: number, over = {}) =>
  run({ id, state: "queued", machine_id: null, session_id: null, created_at: `2026-12-13T10:0${minute}:00.000Z`, ...over });

describe("BoardPage", () => {
  it("shows the number of denied tool calls of a run that needs you and links to the list", () => {
    renderWithFeed(<BoardPage />, {
      machines: [machine()],
      runs: [run({ id: "e1", state: "to_evaluate", denied_count: 3 }), run({ id: "e2", state: "to_evaluate" }), run({ id: "w1", denied_count: 2 })],
    });
    const link = card("e1").getByText("3 denied");
    expect(link.getAttribute("href")).toBe("#/runs/e1?tab=denials");
    expect(card("e2").queryByText(/denied/)).toBeNull();
    // On a working run the count is one step away, in the run view the card opens.
    expect(card("w1").queryByText(/denied/)).toBeNull();
    expect(card("w1").getByRole("link").getAttribute("href")).toBe("#/runs/w1");
  });

  it("shows the working time since the start, or since the creation for a run without a start time", () => {
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000 - 30_000).toISOString();
    renderWithFeed(<BoardPage />, {
      machines: [machine()],
      runs: [run({ id: "s1", created_at: ago(3), started_at: ago(1) }), run({ id: "o1", created_at: ago(3) })],
    });
    expect(card("s1").getByText(/^1h 0\dm$/).parentElement?.textContent).toMatch(/^Time since the run started: 1h 0\dm$/);
    expect(card("o1").getByText(/^3h 0\dm$/).parentElement?.textContent).toMatch(/^Time since the run was created: 3h 0\dm$/);
  });

  it("shows on a waiting card the time since it began to wait, and keeps it when the run changes while it still waits", async () => {
    const base = Date.now();
    const ago = (hours: number) => new Date(base - hours * 3_600_000 - 30_000).toISOString();
    const waiting = run({ id: "e1", state: "to_evaluate", waits_since: ago(5), updated_at: ago(1) });
    const { socket } = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [waiting, run({ id: "e2", state: "to_evaluate", updated_at: ago(3) })] });
    const time = (id: string) => {
      const t = document.querySelector(`[data-run-id="${id}"] time`);
      return [t?.getAttribute("dateTime"), t?.textContent];
    };
    expect(time("e1")).toEqual([ago(5), "5h ago"]);
    expect(time("e2")).toEqual([ago(3), "3h ago"]);
    act(() => socket.receive({ type: "run", run: { ...waiting, usage: { input_tokens: 9, output_tokens: 9, cache_read_tokens: 0, cache_creation_tokens: 0 }, updated_at: new Date().toISOString() } }));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(time("e1")).toEqual([ago(5), "5h ago"]);
    expect([...document.querySelectorAll<HTMLElement>('[data-column="needs_you"] [data-run-id]')].map((el) => el.dataset.runId)).toEqual(["e1", "e2"]);
  });

  it("shows the runs in their columns with what each one waits for", () => {
    renderWithFeed(<BoardPage />, {
      machines: [machine()],
      runs: [
        queued("q1", 1, { queued_reason: "the repo solar is at its limit of 2 runs" }),
        run({ id: "w1", kind: "ticket", prompt: undefined, ticket: { number: 7 }, ticket_title: "Fix the probe", stage: "fix", fix_rounds: 2, usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.42 } }),
        run({ id: "e1", kind: "ticket", prompt: undefined, ticket: { number: 8 }, state: "to_evaluate", gates_passed: false, usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.42, incomplete: true } }),
        run({ id: "a1", state: "needs_attention", attention_reason: "The cost limit is reached." }),
        run({ id: "d1", state: "delivered", pr_url: "https://github.com/o/solar/pull/5", pr_state: "open", pr_checks: "failing" }),
        run({ id: "d2", state: "delivered", pr_url: "https://github.com/o/solar/pull/6", pr_state: "open", pr_checks: "passing", pr_not_found_since: "2026-01-01T00:00:00.000Z" }),
        run({ id: "x1", state: "failed" }),
      ],
    });
    expect(card("q1").getByText("The repo solar is at its limit of 2 runs")).toBeTruthy();
    expect(card("q1").getByText((_, el) => el?.textContent === "#1 in the queue" && el.children.length === 2)).toBeTruthy();
    expect(card("w1").getByTestId("card-stage").textContent).toBe("Build, Fix round 2 of 3");
    expect(card("w1").queryByText("~$0.42 est.")).toBeNull();
    expect(card("w1").getByText("atlas")).toBeTruthy();
    expect(card("e1").getByText("Check did not pass")).toBeTruthy();
    expect(card("e1").getByRole("link", { name: /#8/ }).getAttribute("href")).toBe("#/runs/e1?tab=evaluate");
    // The first run is open on the desk; another one opens there on request.
    expect(card("e1").getByTestId("card-cost").textContent).toBe("Cost at least ~$0.42 (estimate)");
    expect(card("e1").queryByTestId("desk-questions")).toBeNull();
    fireEvent.click(card("e1").getByRole("button", { name: "Open #8 here" }));
    expect(card("e1").getByTestId("desk-questions")).toBeTruthy();
    expect(card("e1").getByTestId("card-cost").textContent).toBe("Cost at least ~$0.42 (estimate)");
    expect(card("a1").getByRole("button", { name: /^Open .* here$/ })).toBeTruthy();
    expect(card("a1").getByText("The cost limit is reached.")).toBeTruthy();
    expect(card("d1").getByTestId("pr-status").textContent).toContain("Open");
    expect(card("d1").getByTestId("pr-status").textContent).toContain("checks failing");
    expect(card("d2").getByTestId("pr-status").textContent).toContain("No PR found");
    expect(card("d2").getByTestId("pr-status").textContent).not.toContain("checks passing");
    expect(column("needs_you").getAllByRole("article").map((a) => a.getAttribute("data-run-id"))).toEqual(["a1", "e1"]);
    expect(document.querySelector('[data-run-id="x1"]')).toBeNull();
    expect(screen.getByTestId("ended-count").textContent).toBe("1");
    const ended = screen.getByRole("button", { name: "1 ended" });
    expect(ended.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(ended);
    expect(ended.getAttribute("aria-expanded")).toBe("true");
    expect(card("x1").getByText("Failed")).toBeTruthy();
  });

  it("says MR for a run delivered on GitLab and PR for a run without a forge", () => {
    renderWithFeed(<BoardPage />, {
      runs: [
        run({ id: "gl", state: "delivered", forge: "gitlab", pr_url: "https://gitlab.example.com/g/sub/solar/-/merge_requests/7", pr_state: "open", pr_not_found_since: "2026-01-01T00:00:00.000Z" }),
        run({ id: "gl2", kind: "ticket", prompt: undefined, ticket: { number: 9 }, state: "delivered", forge: "gitlab" }),
        run({ id: "gh", state: "delivered", pr_url: "https://github.com/o/solar/pull/5", pr_state: "open" }),
      ],
    });
    expect(card("gl").getByRole("link", { name: "MR !7" }).getAttribute("href")).toBe("https://gitlab.example.com/g/sub/solar/-/merge_requests/7");
    expect(card("gl").getByTestId("pr-status").textContent).toContain("No MR found");
    expect(card("gl2").getByText("No merge request recorded.")).toBeTruthy();
    expect(card("gh").getByRole("link", { name: "PR #5" })).toBeTruthy();
  });

  it("shows the state of every change request of a delivered workspace run", () => {
    const ticket = { kind: "ticket" as const, prompt: undefined, ticket: { number: 9 }, workspace: "work", state: "delivered" as const };
    renderWithFeed(<BoardPage />, {
      runs: [
        run({
          id: "ws",
          ...ticket,
          change_requests: [
            { repo: "api", project: "o/api", url: "https://github.com/o/api/pull/3", state: "open", checks: "failing" },
            { repo: "web", project: "o/web", url: "https://github.com/o/web/pull/4", state: "merged", checks: "passing" },
            { repo: "docs", project: "o/docs", url: "https://github.com/o/docs/pull/5", no_longer_changed: true, not_found_since: "2026-01-01T00:00:00.000Z" },
            { repo: "cli", project: "o/cli", url: "https://github.com/o/cli/pull/6" },
          ],
        }),
        run({
          id: "done",
          ...ticket,
          change_requests: [
            { repo: "api", project: "o/api", url: "https://github.com/o/api/pull/8", state: "merged" },
            { repo: "web", project: "o/web", url: "https://github.com/o/web/pull/9", state: "closed" },
          ],
        }),
      ],
    });
    expect(card("ws").queryByTestId("pr-status")).toBeNull();
    expect(card("ws").getAllByRole("listitem").map((li) => li.getAttribute("data-testid"))).toEqual(["card-cr-api", "card-cr-web", "card-cr-docs", "card-cr-cli"]);
    expect(within(card("ws").getByTestId("card-cr-api")).getByRole("link", { name: "PR #3" }).getAttribute("href")).toBe("https://github.com/o/api/pull/3");
    expect(card("ws").getByTestId("cr-status-api").textContent).toBe("Openchecks failing");
    expect(card("ws").getByTestId("cr-status-web").textContent).toBe("Mergedchecks passing");
    expect(card("ws").getByTestId("cr-status-docs").textContent).toContain("No PR found");
    expect(card("ws").getByTestId("card-cr-docs").textContent).toContain("not part of the change any more");
    expect(card("ws").getByTestId("cr-status-cli").textContent).toContain("state not read yet");
    // A finished card is dimmed with a muted title, not with opacity, so every text keeps its contrast.
    expect(document.querySelector('[data-run-id="ws"]')?.hasAttribute("data-finished")).toBe(false);
    expect(document.querySelector('[data-run-id="done"]')?.getAttribute("data-finished")).toBe("true");
    expect(document.querySelector('[data-run-id="done"] a')?.className).toContain("text-muted");
    expect(document.querySelector('[data-run-id="done"] [class*="opacity-"]')).toBeNull();
  });

  it("shows the newest delivered runs, 30 on request, and then more", () => {
    const delivered = Array.from({ length: 40 }, (_, i) => run({ id: `d${i}`, state: "delivered", created_at: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString() }));
    renderWithFeed(<BoardPage />, { runs: delivered });
    expect(column("delivered").getAllByRole("article").map((a) => a.getAttribute("data-run-id"))).toEqual(["d39", "d38", "d37", "d36"]);
    expect(column("delivered").getByTestId("column-count").textContent).toBe("40");
    fireEvent.click(column("delivered").getByRole("button", { name: "Show more delivered runs" }));
    expect(column("delivered").getAllByRole("article")).toHaveLength(30);
    fireEvent.click(column("delivered").getByRole("button", { name: "Show 10 more (10 hidden)" }));
    expect(column("delivered").getAllByRole("article")).toHaveLength(40);
  });

  it("never folds a delivered run that needs a look, also an old one behind the first page", () => {
    const at = (i: number) => new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString();
    const pr = { kind: "ticket" as const, prompt: undefined, ticket: { number: 1 }, state: "delivered" as const, pr_url: "https://github.com/o/solar/pull/7", pr_state: "open" as const };
    const failing = Array.from({ length: 15 }, (_, i) => run({ id: `bad${i}`, ...pr, pr_checks: "failing", pr_look: ["checks"], created_at: at(i) }));
    const fine = Array.from({ length: 40 }, (_, i) => run({ id: `ok${i}`, ...pr, pr_checks: "passing", created_at: at(100 + i) }));
    renderWithFeed(<BoardPage />, { runs: [...failing, ...fine] });
    const shown = () => column("delivered").getAllByRole("article").map((a) => a.getAttribute("data-run-id"));
    const bad = failing.map((r) => r.id).reverse();
    expect(shown()).toEqual(bad);
    fireEvent.click(column("delivered").getByRole("button", { name: "Show more delivered runs" }));
    expect(shown().filter((id) => id?.startsWith("bad"))).toEqual(bad);
    expect(shown()).toHaveLength(45);
    fireEvent.click(column("delivered").getByRole("button", { name: "Show 10 more (10 hidden)" }));
    expect(shown()).toHaveLength(55);
  });

  it.each([
    ["a revert that failed", { delivered_by: "auto", revert: { state: "failed" } }],
    ["a revert that waits for its checks", { delivered_by: "auto", revert: { state: "waiting" } }],
    ["a revert that is not merged", { delivered_by: "auto", revert: { state: "open" }, looked_at: { at: "2026-12-13T12:00:00.000Z", actor: { login: "0123abcd" } } }],
    ["a revert in one repo of a workspace", { workspace: "shop", change_requests: [{ repo: "web", project: "o/web", url: "https://github.com/o/web/pull/1", revert: { state: "failed" } }] }],
    ["an open pull request that is not part of the change any more", { workspace: "shop", change_requests: [{ repo: "web", project: "o/web", url: "https://github.com/o/web/pull/1", state: "open", checks: "passing", no_longer_changed: true }] }],
    ["no pull request any more", { pr_not_found_since: "2026-12-13T12:00:00.000Z" }],
    ["failing checks and no reason from the runner", { pr_state: "open", pr_checks: "failing" }],
  ])("shows a delivered run with %s before the newer ones", (_name, over) => {
    const revert = { attempt: 1, requested_at: "2026-12-13T12:00:00.000Z", requested_by: { login: "0123abcd" }, merge_commit: "c".repeat(40), branch: "revert/x" };
    const full = JSON.parse(JSON.stringify(over), (key, value: unknown) => (key === "revert" ? { ...revert, ...(value as object) } : value)) as object;
    const old = run({ id: "old", kind: "ticket", prompt: undefined, ticket: { number: 1 }, state: "delivered", pr_url: "https://github.com/o/solar/pull/7", created_at: "2026-11-01T00:00:00.000Z", ...full });
    const newer = Array.from({ length: 40 }, (_, i) => run({ id: `d${i}`, state: "delivered", created_at: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString() }));
    renderWithFeed(<BoardPage />, { runs: [old, ...newer] });
    expect(column("delivered").getAllByRole("article").map((a) => a.getAttribute("data-run-id"))).toEqual(["old", "d39", "d38", "d37"]);
  });

  it.each(["delivering", "merging"] as const)("says in words that the check did not pass while a run is %s", (state) => {
    const over = { kind: "ticket" as const, prompt: undefined, ticket: { number: 1 }, state, stage: "deliver" as const };
    renderWithFeed(<BoardPage />, { runs: [run({ id: "no", ...over, gates_passed: false }), run({ id: "yes", ...over, gates_passed: true }), run({ id: "unknown", ...over })] });
    expect(card("no").getByText("Check did not pass").querySelector("[data-kind=failed]")).toBeTruthy();
    expect(card("yes").queryByText("Check did not pass")).toBeNull();
    expect(card("unknown").queryByText("Check did not pass")).toBeNull();
  });

  it("says on every card that needs you why, and keeps every warning of the reason on the card", () => {
    const ticket = { kind: "ticket" as const, prompt: undefined, ticket: { number: 4 }, state: "needs_attention" as const };
    const withNote = (cause: string) => [cause, SERVER_UNCAPTURED_NOTE].join(". ");
    renderWithFeed(<BoardPage />, {
      machines: [machine()],
      runs: [
        run({ id: "cost", ...ticket, cost_limit_reached: true, attention_reason: withNote(costStopReason(5)), gates_passed: false }),
        run({ id: "base", ...ticket, base_not_fetched: true, attention_reason: "could not fetch origin/main" }),
        run({ id: "remote", ...ticket, remote_branch_found: true }),
        run({ id: "gates", ...ticket, gates_passed: false, attention_reason: "the gates still fail after 3 fix rounds: tests" }),
        run({ id: "ask", state: "needs_input" }),
        run({ id: "eval", ...ticket, state: "to_evaluate", gates_passed: true }),
        run({ id: "evalx", ...ticket, state: "to_evaluate", gates_passed: false }),
        run({ id: "deliv", state: "delivering", attention_reason: SERVER_UNCAPTURED_NOTE }),
      ],
    });
    expect(card("cost").getByTestId("card-why").textContent).toBe("Stopped at its cost limit of $5.00.");
    expect(card("cost").getByTestId("card-note").textContent).toBe("Changes after the last gate round are not in the delivery.");
    expect(card("cost").getByText("Check did not pass")).toBeTruthy();
    expect(card("base").getByTestId("card-why").textContent).toBe("The base branch could not be fetched.");
    expect(card("base").queryByTestId("card-note")).toBeNull();
    expect(card("remote").getByTestId("card-why").textContent).toBe("The branch already exists on the remote.");
    // The cause names the gates: the verdict is not said a second time.
    expect(card("gates").getByTestId("card-why").textContent).toBe("The gates still fail after 3 fix rounds: tests");
    expect(card("gates").queryByText("Check did not pass")).toBeNull();
    expect(card("ask").getByTestId("card-why").textContent).toBe("No code is written before you approve it.");
    expect(card("ask").getByRole("link", { name: /list the test files/ }).getAttribute("href")).toBe("#/runs/ask");
    // Its group says that it is ready, and nothing went wrong.
    expect(card("eval").queryByTestId("card-why")).toBeNull();
    expect(card("eval").getByRole("link", { name: "Open the evaluation: #4" }).getAttribute("href")).toBe("#/runs/eval?tab=evaluate");
    expect(card("evalx").getByTestId("card-why").textContent).toBe("Check did not pass");
    expect(card("deliv").getByTestId("card-note").textContent).toBe("Changes after the last gate round are not in the delivery.");
  });

  it("gives the full text of a long reason on keyboard focus", async () => {
    const reason = `gate round 1 could not be checked: ${"the hook changed in the clone, ".repeat(6)}end of the reason`;
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [run({ id: "a1", state: "needs_attention", attention_reason: reason })] });
    const text = card("a1").getByTestId("card-why").querySelector<HTMLElement>("[tabindex='0']");
    expect(text?.textContent).toBe(`G${reason.slice(1)}`);
    act(() => text?.focus());
    expect((await screen.findByRole("tooltip")).textContent).toContain("end of the reason");
  });

  it("cleans and isolates a reason that a runner or a gate wrote, so the server's note next to it reads as written", () => {
    const hostile = "\u202Eevil gate text\u200B <b>bold</b> <script>x</script>";
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [run({ id: "h", state: "needs_attention", attention_reason: `${hostile}. ${SERVER_UNCAPTURED_NOTE}` })] });
    const why = card("h").getByTestId("card-why");
    const bdi = why.querySelector("bdi");
    expect(bdi?.textContent).toBe("evil gate text <b>bold</b> <script>x</script>");
    expect(why.querySelector("b, script")).toBeNull();
    expect(card("h").getByTestId("card-note").textContent).toBe("Changes after the last gate round are not in the delivery.");
  });

  it("explains a missing PR on the card with a hint on keyboard focus", async () => {
    renderWithFeed(<BoardPage />, {
      runs: [run({ id: "d", state: "delivered", branch: "feature/x", pr_url: "https://github.com/o/solar/pull/6", pr_not_found_since: "2026-01-01T00:00:00.000Z" })],
    });
    const missing = card("d").getByText("No PR found");
    act(() => missing.focus());
    expect((await screen.findByRole("tooltip")).textContent).toContain("No pull request has the branch feature/x since 2026-01-01T00:00:00.000Z");
  });

  it("names the machine, or says that there is none", () => {
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [run({ id: "w" }), run({ id: "n", state: "failed", machine_id: null })] });
    expect(card("w").getByText("atlas")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "1 ended" }));
    expect(card("n").getByText("no machine")).toBeTruthy();
  });

  it("says that a terminal run is read-only", () => {
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [run({ id: "t", kind: "terminal" })] });
    expect(card("t").getByText("Read-only: a person works in a terminal.")).toBeTruthy();
  });

  it("shows the repo and machine filter it applies as chips, and says that a state filter is for the run list only", () => {
    window.location.hash = "#/board?state=waiting&repo=other&machine=m1";
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [run({ id: "a" }), run({ id: "b", repo: "other" })] });
    expect(screen.queryByRole("combobox")).toBeNull();
    const toolbar = within(screen.getByRole("group", { name: "Board filter" }));
    expect(toolbar.getByText("Board shows:")).toBeTruthy();
    expect(toolbar.getByText("atlas")).toBeTruthy();
    expect(toolbar.queryByRole("button", { name: /Waiting for me/ })).toBeNull();
    expect(toolbar.getByTestId("board-state-note").textContent).toBe("The state filter “Waiting for me” applies to the run list only.");
    fireEvent.click(toolbar.getByRole("button", { name: "Remove the filter other" }));
    expect(window.location.hash).toBe("#/board?state=waiting&machine=m1");
    fireEvent.click(toolbar.getByRole("button", { name: "Show all repos and machines" }));
    expect(window.location.hash).toBe("#/board?state=waiting");
    expect(screen.getByRole("group", { name: "Board filter" }).textContent).toBe("The state filter “Waiting for me” applies to the run list only.");
  });

  it("keeps the cards and the counts while the feed reconnects, and says so", () => {
    const { socket } = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [run({ id: "w1" }), run({ id: "e1", state: "to_evaluate" })] });
    act(() => socket.drop());
    expect(screen.getByTestId("board-reconnecting").textContent).toBe(" · Reconnecting…");
    expect(screen.getByTestId("board-summary").textContent).toContain("1 needs you");
    expect(document.querySelector('[data-run-id="w1"]')).not.toBeNull();
    expect(screen.queryByLabelText("Loading the board")).toBeNull();
  });

  it("says the counts only to screen readers, in the words and order of the status line", () => {
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [run({ id: "w1" }), run({ id: "e1", state: "to_evaluate" }), run({ id: "q1", state: "queued", machine_id: null })] });
    const summary = screen.getByTestId("board-summary");
    expect(summary.className.split(" ")).toContain("sr-only");
    expect(summary.closest("[aria-live], [role=status]")).toBeNull();
    expect(summary.textContent).toBe("1 working · 1 needs you · 1 queued");
    expect(screen.queryByTestId("board-filtered-count")).toBeNull();
  });

  it("shows how many runs the Board filter keeps, and the hidden counts follow the filter", () => {
    window.location.hash = "#/board?repo=other";
    renderWithFeed(<BoardPage />, { runs: [run({ id: "a" }), run({ id: "b", repo: "other" }), run({ id: "c", repo: "other", state: "to_evaluate" })] });
    expect(screen.getByTestId("board-filtered-count").textContent).toBe("Showing 2 of 3 runs");
    expect(screen.getByTestId("board-summary").textContent).toBe("1 working · 1 needs you · 0 queued");
  });

  it("filters by repo with the filter of the URL", () => {
    window.location.hash = "#/board?repo=other";
    renderWithFeed(<BoardPage />, { runs: [run({ id: "a" }), run({ id: "b", repo: "other" })] });
    expect(document.querySelector('[data-run-id="a"]')).toBeNull();
    expect(document.querySelector('[data-run-id="b"]')).not.toBeNull();
  });
});

describe("the desk and the floor", () => {
  const wait = (id: string, minute: number, over = {}) => run({ id, state: "to_evaluate", waits_since: `2026-12-13T10:0${minute}:00.000Z`, ...over });
  const openRun = () => document.querySelector<HTMLElement>("[data-open]")?.dataset.runId;

  it("keeps the open run when a more urgent one arrives, and moves on when it no longer waits", async () => {
    const { socket } = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [wait("e1", 1), wait("e2", 2)] });
    expect(openRun()).toBe("e1");
    const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));
    act(() => socket.receive({ type: "run", run: run({ id: "a1", state: "needs_attention" }) }));
    await settle();
    expect(column("needs_you").getAllByRole("article").map((a) => a.getAttribute("data-run-id"))).toEqual(["a1", "e1", "e2"]);
    expect(openRun()).toBe("e1");
    act(() => socket.receive({ type: "run", run: wait("e1", 1, { state: "discarded" }) }));
    await settle();
    expect(openRun()).toBe("a1");
  });

  it("opens another run in place and moves the focus to it", () => {
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [wait("e1", 1), wait("e2", 2, { prompt: "second" })] });
    fireEvent.click(card("e2").getByRole("button", { name: "Open second here" }));
    expect(openRun()).toBe("e2");
    expect(document.activeElement).toBe(card("e2").getAllByRole("link")[0]);
  });

  it("asks for the questions of the open ticket run only, and says when they do not load", async () => {
    reply = async () => ({ status: 500, body: { error: "x" } });
    const ticket = { kind: "ticket" as const, prompt: undefined, ticket: { number: 4 } };
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [wait("e1", 1, ticket), wait("e2", 2, ticket)] });
    expect(await card("e1").findByText("The questions of this run did not load. The evaluation shows them.", undefined, { timeout: 4000 })).toBeTruthy();
    // It asks once more by itself before it says so.
    expect(calls.map((c) => c.url)).toEqual(["/api/runs/e1/evidence", "/api/runs/e1/evidence"]);
    expect(card("e1").getByRole("link", { name: /^Evaluate/ }).getAttribute("href")).toBe("#/runs/e1?tab=evaluate");
  });

  describe("the questions of the open run", () => {
    const ticket = { kind: "ticket" as const, prompt: undefined, ticket: { number: 4 }, gates_passed: true };
    const finding = (title: string, round = 1) => ({ status: 200, body: basePack({ review: { summary: "", findings: [{ severity: "major", title, detail: "" }] }, latest: { round, results: [], passed: true } }) });
    type Answer = { status: number; body?: unknown };
    // Every request waits until the test answers it.
    const held = () => {
      const open: ((answer: Answer) => void)[] = [];
      reply = () => new Promise((resolve) => open.push(resolve));
      return { count: () => open.length, answer: (i: number, answer: Answer) => act(async () => open[i]?.(answer)) };
    };
    const changed = (minute: number) => wait("e1", 1, { ...ticket, updated_at: `2026-12-13T11:0${minute}:00.000Z` });

    it("stay while new ones load, and are marked as older", async () => {
      const server = held();
      const { socket } = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [changed(1)] });
      await server.answer(0, finding("The flag has no test"));
      expect(await card("e1").findByText("The flag has no test")).toBeTruthy();
      expect(card("e1").getByText(/^Check passed in round 1\./)).toBeTruthy();
      act(() => socket.receive({ type: "run", run: changed(2) }));
      await waitFor(() => expect(server.count()).toBe(2));
      expect(card("e1").getByText("The flag has no test")).toBeTruthy();
      expect(card("e1").getByTestId("desk-points").getAttribute("aria-busy")).toBe("true");
      expect(card("e1").getByText("From before the last change of the run. Loading again.")).toBeTruthy();
      // What the old round measured is not said of the new one.
      expect(card("e1").queryByText(/Check passed in round/)).toBeNull();
      await server.answer(1, finding("The docs are missing", 2));
      expect(await card("e1").findByText("The docs are missing")).toBeTruthy();
      expect(card("e1").queryByText("The flag has no test")).toBeNull();
      expect(card("e1").queryByText(/Loading again/)).toBeNull();
      expect(card("e1").getByText(/^Check passed in round 2\./)).toBeTruthy();
    });

    it("can be asked for again after an error, and the old ones stay marked as older", async () => {
      const server = held();
      const { socket } = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [changed(1)] });
      await server.answer(0, finding("The flag has no test"));
      await card("e1").findByText("The flag has no test");
      act(() => socket.receive({ type: "run", run: changed(2) }));
      await waitFor(() => expect(server.count()).toBe(2));
      await server.answer(1, { status: 500, body: { error: "x" } });
      await waitFor(() => expect(server.count()).toBe(3), { timeout: 4000 });
      await server.answer(2, { status: 500, body: { error: "x" } });
      expect(await card("e1").findByText("The questions did not load again. These are from before the last change of the run.")).toBeTruthy();
      expect(card("e1").getByText("The flag has no test")).toBeTruthy();
      const button = card("e1").getByRole("button", { name: "Try again" });
      button.focus();
      fireEvent.click(button);
      await waitFor(() => expect(server.count()).toBe(4));
      // The button keeps the focus while it loads.
      expect(document.activeElement?.textContent).toBe("Loading…");
      await server.answer(3, finding("The docs are missing", 2));
      expect(await card("e1").findByText("The docs are missing")).toBeTruthy();
      expect(card("e1").queryByRole("button", { name: "Try again" })).toBeNull();
      expect(card("e1").getByTestId("desk-questions").contains(document.activeElement)).toBe(true);
    });

    it("are never those of another run", async () => {
      const server = held();
      renderWithFeed(<BoardPage />, { machines: [machine()], runs: [changed(1), wait("e2", 2, { ...ticket, ticket: { number: 5 } })] });
      await server.answer(0, finding("The flag has no test"));
      await card("e1").findByText("The flag has no test");
      fireEvent.click(card("e2").getByRole("button", { name: "Open #5 here" }));
      await waitFor(() => expect(server.count()).toBe(2));
      expect(screen.queryByText("The flag has no test")).toBeNull();
      expect(card("e2").getByLabelText("Loading the questions")).toBeTruthy();
    });
  });

  it("puts the runs that need a person into two groups, what stopped first, each with its number", () => {
    const at = (day: number) => ({ waits_since: `2026-12-0${day}T00:00:00.000Z`, kind: "ticket" as const, prompt: undefined, ticket: { number: day }, gates_passed: true });
    renderWithFeed(<BoardPage />, {
      machines: [machine()],
      runs: [run({ id: "e1", state: "to_evaluate", ...at(1) }), run({ id: "a2", state: "needs_attention", ...at(4) }), run({ id: "a1", state: "needs_attention", ...at(3) }), run({ id: "p", state: "to_evaluate", waits_since: "2026-12-05T00:00:00.000Z" })],
    });
    const groups = column("needs_you").getAllByRole("region");
    expect(groups.map((g) => [within(g).getByRole("heading", { level: 3 }).textContent, within(g).getAllByRole("article").map((a) => a.dataset.runId)])).toEqual([
      ["Stopped 2", ["a1", "a2"]],
      ["Ready to evaluate 2", ["e1", "p"]],
    ]);
    expect(card("p").getByTestId("card-why").textContent).toBe("The answer is ready.");
    expect(card("p").getByRole("link", { name: /list the test files/ }).getAttribute("href")).toBe("#/runs/p?tab=evaluate");
    // One yellow mark says it for all of them.
    expect(document.querySelectorAll('[data-column="needs_you"] [data-slot="mark"][data-kind="need"]')).toHaveLength(0);
  });

  it("marks only a failure in the list of the person, beside the words that say it", () => {
    const over = { kind: "ticket" as const, prompt: undefined, ticket: { number: 5 } };
    renderWithFeed(<BoardPage />, {
      machines: [machine()],
      runs: [
        run({ id: "open", state: "to_evaluate", waits_since: "2026-12-01T00:00:00.000Z" }),
        run({ id: "bad", state: "to_evaluate", ...over, gates_passed: false }),
        run({ id: "both", state: "needs_attention", ...over, gates_passed: false, attention_reason: "Stopped at its cost limit of $5.00." }),
        run({ id: "stop", state: "needs_attention", ...over, attention_reason: "The base branch could not be fetched." }),
      ],
    });
    const marks = (id: string) => [...document.querySelectorAll(`[data-column="needs_you"] [data-run-id="${id}"] [data-slot="mark"]`)].map((m) => [m.getAttribute("data-kind"), m.parentElement?.textContent]);
    expect(marks("open")).toEqual([]);
    expect(marks("stop")).toEqual([]);
    expect(marks("bad")).toEqual([["failed", "Check did not pass"]]);
    expect(marks("both")).toEqual([["failed", "Check did not pass"]]);
  });

  it("calls a prompt run that a person ended Ended", () => {
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [run({ id: "p", state: "discarded" }), run({ id: "t", kind: "ticket", prompt: undefined, ticket: { number: 5 }, state: "discarded" })] });
    fireEvent.click(screen.getByRole("button", { name: "2 ended" }));
    const row = (id: string) => document.querySelector(`[data-run-id="${id}"]`)?.textContent;
    expect(row("p")).toContain("Ended");
    expect(row("p")).not.toContain("Discarded");
    expect(row("t")).toContain("Discarded");
  });

  it("opens the first run that nobody else looks at", () => {
    const wait = (id: string, minute: number, over = {}) => run({ id, state: "needs_attention", waits_since: `2026-12-13T09:0${minute}:00.000Z`, ...over });
    const claimed = (user: string) => ({ claimed_by: { user, name: user, at: "2026-12-13T10:00:00.000Z" } });
    const open = () => document.querySelector<HTMLElement>("[data-open]")?.dataset.runId;
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [wait("one", 1, claimed("ben")), wait("two", 2), wait("three", 3)] });
    expect(open()).toBe("two");
    cleanup();
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [wait("one", 1, claimed("ben")), wait("two", 2, claimed("cleo"))] });
    expect(open()).toBe("one");
  });

  it("chooses the open run from the whole list, not from the runs that came first", () => {
    const wait = (id: string, minute: number) => run({ id, state: "needs_attention", waits_since: `2026-12-13T09:0${minute}:00.000Z` });
    const open = () => document.querySelector<HTMLElement>("[data-open]")?.dataset.runId;
    const { socket } = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [wait("late", 5)], ready: false });
    act(() => {
      socket.receive({ type: "run", run: wait("early", 1) });
      socket.receive({ type: "ready" });
    });
    expect(open()).toBe("early");
    // From here on nothing moves under a click.
    act(() => socket.receive({ type: "run", run: wait("earliest", 0) }));
    expect(open()).toBe("early");
  });

  it("keeps the big mark of the person out of the way: only the heading stays when the page scrolls", () => {
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [run({ id: "e", state: "to_evaluate" })] });
    const marks = [...document.querySelectorAll('[data-column="needs_you"] [data-slot="desk-mark"]')];
    expect(marks.length).toBeGreaterThan(0);
    for (const mark of marks) {
      let inSticky = false;
      for (let el: Element | null = mark; el; el = el.parentElement) if (/\/board:sticky/.test(el.getAttribute("class") ?? "")) inSticky = true;
      expect(inSticky && !/\/board:hidden/.test(mark.getAttribute("class") ?? "")).toBe(false);
    }
  });

  it("has a station for the runs on their way out only while there is one", () => {
    const station = (name: string) => within(screen.getByRole("group", { name: "Stations" })).queryByRole("button", { name });
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [run({ id: "b" })] });
    expect(station("0 in Deliver")).toBeNull();
    cleanup();
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [run({ id: "b" }), run({ id: "d", kind: "ticket", prompt: undefined, ticket: { number: 7 }, stage: "deliver", state: "delivering" }), run({ id: "m", kind: "ticket", prompt: undefined, ticket: { number: 8 }, stage: "deliver", state: "merging" })] });
    expect(column("working").getByRole("heading", { level: 2 }).textContent).toBe("3 working");
    fireEvent.click(station("2 in Deliver") as HTMLElement);
    expect(column("working").getAllByRole("article").map((a) => a.dataset.runId)).toEqual(["d", "m"]);
    // No session works there, so there is no activity to miss.
    expect(card("d").queryByText("No activity reported yet")).toBeNull();
  });

  it("counts every working run at its station, folds a long station and shows one station on request", () => {
    const build = Array.from({ length: 12 }, (_, i) => run({ id: `b${i}`, created_at: new Date(Date.UTC(2026, 11, 13, 9, i)).toISOString() }));
    const noted = run({ id: "note", created_at: "2026-12-13T09:59:00.000Z", attention_reason: SERVER_UNCAPTURED_NOTE });
    const check = run({ id: "c1", kind: "ticket", prompt: undefined, ticket: { number: 7 }, stage: "gates" });
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [...build, noted, check, run({ id: "t", kind: "terminal" })] });
    const shown = () => column("working").getAllByRole("article").map((a) => a.getAttribute("data-run-id"));
    const station = (name: string) => within(screen.getByRole("group", { name: "Stations" })).getByRole("button", { name });
    // The number of the heading is the sum of the stations, and a session in a terminal stands apart.
    expect(column("working").getByRole("heading", { level: 2 }).textContent).toBe("14 working, 1 in a terminal");
    expect(station("13 in Build")).toBeTruthy();
    expect((station("0 in Review") as HTMLButtonElement).disabled).toBe(true);
    // A run with a warning is never folded away.
    expect(shown()).toEqual(["c1", ...build.slice(0, 8).map((r) => r.id), "note", "t"]);
    fireEvent.click(screen.getByRole("button", { name: "Show 4 more in Build" }));
    expect(shown()).toHaveLength(15);
    fireEvent.click(station("1 in Check"));
    expect(shown()).toEqual(["c1"]);
    expect(station("1 in Check").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: /Show every station/ }));
    expect(shown()).toContain("t");
  });
});

describe("a long station whose folded runs all have a warning", () => {
  it("has no button that shows 0 more", () => {
    const runs = Array.from({ length: 12 }, (_, i) => run({ id: `b${i}`, created_at: new Date(Date.UTC(2026, 11, 13, 9, i)).toISOString(), ...(i < 8 ? {} : { attention_reason: SERVER_UNCAPTURED_NOTE }) }));
    renderWithFeed(<BoardPage />, { machines: [machine()], runs });
    expect(column("working").getAllByRole("article")).toHaveLength(12);
    expect(screen.queryByRole("button", { name: /more in Build|Show fewer/ })).toBeNull();
  });
});

describe("priority buttons", () => {
  it("send the new priority, are disabled while the request runs, and show the new number", async () => {
    let release: () => void = () => undefined;
    reply = (call) =>
      new Promise((resolve) => {
        release = () => resolve({ status: 200, body: { ...queued("q1", 1), priority: (call.body as { priority: number }).priority, updated_at: "2026-12-13T11:00:00.000Z" } });
      });
    renderWithFeed(<BoardPage />, { runs: [queued("q1", 1, { priority: 2 })] });
    const raise = card("q1").getByRole("button", { name: "Raise priority" }) as HTMLButtonElement;
    const lower = card("q1").getByRole("button", { name: "Lower priority" }) as HTMLButtonElement;
    expect(card("q1").getByTestId("priority-value").textContent).toBe("+2");
    fireEvent.click(raise);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({ url: "/api/runs/q1", method: "PATCH", body: { priority: 3 } });
    expect(raise.disabled).toBe(true);
    expect(lower.disabled).toBe(true);
    await act(async () => release());
    await waitFor(() => expect(card("q1").getByTestId("priority-value").textContent).toBe("+3"));
    expect(raise.disabled).toBe(false);
  });

  it("are disabled with a reason for a queued run that already has a machine", () => {
    renderWithFeed(<BoardPage />, { runs: [queued("q1", 1, { machine_id: "m1" })] });
    const raise = card("q1").getByRole("button", { name: "Raise priority" }) as HTMLButtonElement;
    expect(raise.disabled).toBe(true);
    expect(card("q1").getByText("The run already has a machine.")).toBeTruthy();
    expect(document.getElementById(raise.getAttribute("aria-describedby") ?? "")?.textContent).toBe("The run already has a machine.");
  });

  it("cannot go past the limits", () => {
    renderWithFeed(<BoardPage />, { runs: [queued("hi", 1, { priority: 100 }), queued("lo", 2, { priority: -100 })] });
    expect((card("hi").getByRole("button", { name: "Raise priority" }) as HTMLButtonElement).disabled).toBe(true);
    expect((card("hi").getByRole("button", { name: "Lower priority" }) as HTMLButtonElement).disabled).toBe(false);
    expect((card("lo").getByRole("button", { name: "Lower priority" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the server's text when the run left the queue", async () => {
    reply = async () => ({ status: 409, body: { error: "The run is running; only a queued run can change its priority." } });
    renderWithFeed(<BoardPage />, { runs: [queued("q1", 1)] });
    fireEvent.click(card("q1").getByRole("button", { name: "Lower priority" }));
    expect((await card("q1").findByRole("alert")).textContent).toContain("The run is running; only a queued run can change its priority.");
  });
});

describe("the empty board", () => {
  it("points to the Fleet page when no machine is enrolled", () => {
    renderWithFeed(<BoardPage />, { machines: [], runs: [] });
    const empty = screen.getByTestId("board-no-machine");
    expect(empty.textContent).toContain("Enrol your first machine");
    expect(within(empty).getByRole("link", { name: "Enrol a machine" }).getAttribute("href")).toBe("#/fleet");
  });

  it("says that no machine is online, and leads to the Fleet", () => {
    renderWithFeed(<BoardPage />, { machines: [machine({ online: false })], runs: [] });
    const empty = screen.getByTestId("board-no-machine");
    expect(within(empty).getByRole("heading", { level: 2 }).textContent).toBe("No machine is online");
    expect(within(empty).getByRole("link", { name: "Open Fleet" }).getAttribute("href")).toBe("#/fleet");
    expect(document.body.textContent).not.toMatch(/No runs yet|New run/);
  });

  it("says it over the runs too, instead of a new run that could not start", () => {
    renderWithFeed(<BoardPage />, { machines: [machine({ online: false })], runs: [run({ id: "d", state: "delivered" })] });
    const line = column("working").getByTestId("no-machine-online");
    expect(line.textContent).toBe("No machine is online, so no run starts. Open Fleet");
    expect(column("working").queryByRole("link", { name: "Start a run" })).toBeNull();
  });

  it("offers a new run once a machine is enrolled", () => {
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [] });
    expect(screen.queryByTestId("board-no-machine")).toBeNull();
    expect(screen.getByText("No runs yet")).toBeTruthy();
  });
});

describe("the automatic deliveries on the Board", () => {
  const merge = { state: "merged" as const, delivered_commit: "c".repeat(40), method: "merge" as const, since: "2026-12-13T12:00:00.000Z" };
  const look = { looked_at: { at: "2026-12-13T12:00:00.000Z", actor: { login: "0123abcd" } } };
  const pr = { kind: "ticket" as const, ticket: { number: 3 }, state: "delivered" as const, pr_url: "https://github.com/o/solar/pull/7" };
  const runs = [
    run({ id: "new", ...pr, delivered_by: "auto", merge }),
    run({ id: "seen", ...pr, delivered_by: "auto", merge, ...look }),
    run({ id: "web", ...pr, repo: "web", delivered_by: "auto", merge }),
    run({ id: "approved", ...pr, merge: { ...merge, state: "refused" }, pr_state: "merged" }),
    run({ id: "wait", kind: "ticket", state: "to_evaluate" }),
  ];
  const shown = () => [...document.querySelectorAll<HTMLElement>("[data-run-id]")].map((el) => el.dataset.runId).sort();
  const chip = (name: RegExp) => within(screen.getByTestId("auto-filter")).getByRole("radio", { name });

  it("name the delivery and the mark on the card, and open on the evidence", () => {
    renderWithFeed(<BoardPage />, { machines: [machine()], runs });
    expect(card("new").getByTestId("card-merge-marks").textContent).toBe("Delivered automaticallyNot looked at yet");
    expect(card("seen").getByTestId("card-merge-marks").textContent).toBe("Delivered automaticallyLooked at");
    expect(card("approved").queryByTestId("card-merge-marks")).toBeNull();
    expect(document.querySelector('[data-run-id="new"] a')?.getAttribute("href")).toBe("#/runs/new?tab=evaluate");
  });

  it("the filter shows only them, works with the repo filter, and is kept in the link", () => {
    renderWithFeed(<BoardPage />, { machines: [machine()], runs });
    expect(chip(/^Delivered automatically/).textContent).toContain("3");
    fireEvent.click(chip(/^Delivered automatically/));
    expect(shown()).toEqual(["new", "seen", "web"]);
    expect(window.location.hash).toBe("#/board?automatic=all");
    expect(document.querySelectorAll("[data-column]")).toHaveLength(1);
    expect(screen.getByTestId("board-summary").textContent).not.toContain("Nothing needs you");
    fireEvent.click(chip(/^Not looked at yet/));
    expect(shown()).toEqual(["new", "web"]);
    act(() => {
      window.location.hash = "#/board?automatic=open&repo=web";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(shown()).toEqual(["web"]);
    expect(chip(/^Not looked at yet/).textContent).toContain("1");
    fireEvent.click(chip(/^Not looked at yet/));
    expect(window.location.hash).toBe("#/board?repo=web");
  });

  it("the filter shows a run that was stopped while brt merged it in the column of its state", () => {
    window.location.hash = "#/board?automatic=open";
    const stopped = run({ id: "stopped", ...pr, state: "discarded", merge });
    const view = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [...runs, stopped] });
    expect(shown()).toEqual(["new", "stopped", "web"]);
    expect([...document.querySelectorAll<HTMLElement>("[data-column]")].map((el) => el.dataset.column)).toEqual(["delivered", "ended"]);
    expect(screen.getByTestId("board-summary").textContent).toContain("3");
    view.unmount();
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [stopped] });
    expect(shown()).toEqual(["stopped"]);
    expect(screen.queryByText("No automatic delivery waits for a look.")).toBeNull();
  });

  it("the filter draws a run that waits, works or is queued as the whole Board does", async () => {
    reply = async () => ({ status: 200, body: basePack() });
    const earlier = { kind: "ticket" as const, prompt: undefined, ticket: { number: 3 }, earlier_merge: { ...merge, pr_url: "https://github.com/o/solar/pull/6" } };
    const every = [
      run({ id: "stop", ...earlier, state: "needs_attention", attention_reason: `The base moved. ${SERVER_UNCAPTURED_NOTE}`, claimed_by: { user: "u1", name: "Ada", at: "2026-12-13T12:00:00.000Z" } }),
      run({ id: "ready", ...earlier, state: "to_evaluate", gates_passed: false }),
      run({ id: "work", ...earlier, stage: "fix", fix_rounds: 1, attention_reason: SERVER_UNCAPTURED_NOTE }),
      queued("first", 1, { ...earlier, queued_reason: "the repo solar is at its limit of 2 runs" }),
      queued("second", 2, earlier),
    ];
    const other = queued("other", 0);
    const texts = () => Object.fromEntries(every.map((r) => [r.id, document.querySelector(`[data-run-id="${r.id}"]`)?.textContent]));
    const view = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [...every, other] });
    // Ada looks at the first one already.
    await card("ready").findByTestId("desk-questions");
    await waitFor(() => expect(screen.queryByLabelText("Loading the questions")).toBeNull());
    const whole = texts();
    view.unmount();
    window.location.hash = "#/board?automatic=all";
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [...every, other] });
    await waitFor(() => expect(texts()).toEqual(whole));
    expect(document.querySelector('[data-run-id="other"]')).toBeNull();
    // The place in the queue of every run, and not of the runs that the filter shows.
    expect(card("first").getByText((_, el) => el?.textContent === "#2 in the queue" && el.children.length === 2)).toBeTruthy();
    expect(card("first").getAllByRole("button", { name: /priority/i }).length).toBeGreaterThan(0);
    expect(card("work").getByTestId("card-activity")).toBeTruthy();
    expect(card("stop").getByText(/Ada/)).toBeTruthy();
    expect(card("stop").getByTestId("card-note")).toBeTruthy();
    fireEvent.click(card("stop").getByRole("button", { name: "Open #3 here" }));
    expect(card("stop").getByTestId("desk-questions")).toBeTruthy();
  });

  it("the filter is not offered before the first one, and an empty choice says so", () => {
    const view = renderWithFeed(<BoardPage />, { machines: [machine()], runs: runs.slice(3) });
    expect(screen.queryByTestId("auto-filter")).toBeNull();
    view.unmount();
    window.location.hash = "#/board?automatic=open";
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: runs.slice(1, 2) });
    expect(screen.getByText("No automatic delivery waits for a look.")).toBeTruthy();
  });
});

it("names a preset that is not Full on the card", () => {
  const over = { kind: "ticket" as const, prompt: undefined, ticket: { number: 1 }, ticket_title: "t", state: "to_evaluate" as const };
  const quick = { id: "quick", name: "Quick", review: false, fix_rounds: 3, review_rounds: 0 };
  renderWithFeed(<BoardPage />, {
    runs: [run({ ...over, id: "q", preset: quick }), run({ ...over, id: "v", mode: "verify" }), run({ ...over, id: "f", preset: { ...quick, id: "full", name: "Full", review: true, review_rounds: 1 } }), run({ ...over, id: "n" })],
  });
  const shown = (id: string) => document.querySelector(`[data-run-id="${id}"] [data-slot="card-preset"]`)?.textContent ?? null;
  expect(["q", "v", "f", "n"].map(shown)).toEqual([", preset Quick", ", preset Verify only", null, null]);
});
