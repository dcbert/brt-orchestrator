// @vitest-environment jsdom
import type { Run } from "@brt/protocol";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { ClaimLine, ClaimMark } from "./Claim.tsx";
import { useFeed } from "../../feed/react.tsx";
import { AuthContext } from "./useAuth.ts";
import { NeedsYouPage } from "../shell/NeedsYou.tsx";
import { RunView } from "../run/RunView.tsx";

const ana = { id: "ana", name: "Ana" };
const at = "2026-12-13T10:00:00.000Z";
const waiting = (over: Partial<Run> = {}) => run({ state: "to_evaluate", ...over });
const byBen = waiting({ claimed_by: { user: "ben", name: "Ben", at } });
const text = (el: HTMLElement) => (el.textContent ?? "").replace(/[\u2068\u2069]/g, "");

const status = () => screen.getByTestId("claim-line").querySelector('[role="status"]');

let calls: { method: string; url: string; body: unknown }[];
let answer: () => Response;
beforeEach(() => {
  calls = [];
  answer = () => Response.json(waiting());
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    calls.push({ method: init.method ?? "GET", url, body: init.body === undefined ? undefined : JSON.parse(init.body as string) });
    return answer();
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Line() {
  const current = useFeed((s) => s.runs.r1);
  return current ? <ClaimLine run={current} now={Date.parse(at) + 300_000} /> : null;
}
const show = (first: Run, user?: typeof ana, ui = <Line />) =>
  renderWithFeed(<AuthContext.Provider value={{ required: true, user, logout: async () => undefined }}>{ui}</AuthContext.Provider>, { runs: [first] });

describe("the claim on a run that waits", () => {
  it("claims and releases, and shows the owner that the feed tells", async () => {
    const { socket } = show(waiting(), ana);
    fireEvent.click(screen.getByRole("button", { name: "I look at this" }));
    await waitFor(() => expect(calls).toEqual([{ method: "POST", url: "/api/runs/r1/claim", body: {} }]));
    act(() => socket.receive({ type: "run", run: waiting({ claimed_by: { user: "ana", name: "Ana", at } }) }));
    expect(text(screen.getByTestId("claim-line"))).toContain("You look at this run. Claimed 5 min ago.");
    fireEvent.click(await screen.findByRole("button", { name: "Release" }));
    await waitFor(() => expect(calls[1]).toMatchObject({ method: "DELETE", url: "/api/runs/r1/claim" }));
  });

  it("asks before it takes over, and names the owner it asked about", async () => {
    const { socket } = show(byBen, ana);
    expect(text(screen.getByTestId("claim-line"))).toContain("Ben (user ben) looks at this run. Claimed 5 min ago. You can still decide.");
    fireEvent.click(screen.getByRole("button", { name: "Take over" }));
    const dialog = screen.getByRole("alertdialog");
    expect(text(dialog)).toContain("Take over from Ben (user ben)?");
    expect(calls).toEqual([]);
    // Another user takes it while the question is open: the request still names the owner of the question.
    act(() => socket.receive({ type: "run", run: waiting({ claimed_by: { user: "eve", name: "Eve", at } }) }));
    answer = () => Response.json({ error: "Eve (user eve) is looking at this run. You can take it over." }, { status: 409 });
    fireEvent.click(within(dialog).getByRole("button", { name: "Take over" }));
    // The question can never succeed any more: it closes, and the next one asks about the new owner.
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(within(screen.getByTestId("claim-line")).getByRole("alert").textContent).toContain("Eve (user eve) is looking at this run");
    expect(calls).toEqual([{ method: "POST", url: "/api/runs/r1/claim", body: { take_over: "ben" } }]);
    await waitFor(() => expect(document.activeElement).toBe(status()));
    fireEvent.click(screen.getByRole("button", { name: "Take over" }));
    expect(text(screen.getByRole("alertdialog"))).toContain("Take over from Eve (user eve)?");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("leaves the focus on the line after a take over and after a claim, never on Release", async () => {
    const { socket } = show(byBen, ana);
    const mine = () => act(() => socket.receive({ type: "run", run: waiting({ claimed_by: { user: "ana", name: "Ana", at } }) }));
    // The feed tells the new owner before the answer comes, as the server does.
    const claimWith = async (button: HTMLElement) => {
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      vi.stubGlobal("fetch", async () => (await held, Response.json(waiting())));
      button.focus();
      fireEvent.click(button);
      await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(true));
      mine();
      expect(button.isConnected && button.textContent === "Release").toBe(false);
      await act(async () => (release(), await held));
      await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Release" }).disabled).toBe(false));
      await waitFor(() => expect(document.activeElement).toBe(status()));
    };
    fireEvent.click(screen.getByRole("button", { name: "Take over" }));
    await claimWith(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Take over" }));
    act(() => socket.receive({ type: "run", run: waiting() }));
    await claimWith(screen.getByRole("button", { name: "I look at this" }));
  });

  it("gives the focus back to the button after Cancel, and says it when the run stops waiting under the question", async () => {
    const { socket } = show(byBen, ana, <RunView runId="r1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Take over" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Take over" })));
    fireEvent.click(screen.getByRole("button", { name: "Take over" }));
    act(() => socket.receive({ type: "run", run: run({ state: "running" }) }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    const ended = screen.getByTestId("claim-ended");
    expect(ended.textContent).toContain("no longer waits for a person");
    await waitFor(() => expect(document.activeElement).toBe(ended));
    act(() => socket.receive({ type: "run", run: waiting() }));
    expect(screen.queryByTestId("claim-ended")).toBeNull();
  });

  it("offers nothing to the shared login, which still sees who looks", () => {
    const { unmount } = show(waiting());
    expect(screen.queryByTestId("claim-line")).toBeNull();
    unmount();
    show(byBen);
    expect(text(screen.getByTestId("claim-line"))).toContain("Ben (user ben) looks at this run");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows no claim on a run that waits no more, whatever is stored on it", () => {
    show({ ...byBen, state: "running" }, ana, (
      <>
        <Line />
        <ClaimMark run={{ ...byBen, state: "delivered" }} />
      </>
    ));
    expect(screen.queryByTestId("claim-line")).toBeNull();
    expect(screen.queryByTestId("claim-mark")).toBeNull();
  });

  it("says so when an older server knows no claims", async () => {
    answer = () => Response.json({ error: "not found" }, { status: 404 });
    show(waiting(), ana);
    fireEvent.click(screen.getByRole("button", { name: "I look at this" }));
    expect((await screen.findByRole("alert")).textContent).toContain("older than this page");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "I look at this" }).disabled).toBe(false);
  });

  it("marks the row of the list and the page of the run, and keeps the row", async () => {
    show(byBen, ana, <NeedsYouPage />);
    expect(text(await screen.findByTestId("claim-mark"))).toBe("ben looksBen (user ben) looks at this");
    expect(document.querySelectorAll("li[data-run-id]")).toHaveLength(1);
    cleanup();
    show(waiting({ started_by: { login: "aaaaaaaa", user: "ana", name: "Ana" } }), ana, <RunView runId="r1" />);
    expect(await screen.findByTestId("claim-line")).toBeTruthy();
    fireEvent.click(screen.getByTestId("run-details"));
    expect(text(await screen.findByTestId("detail-started-by"))).toContain("Ana (user ana)");
  });
});
