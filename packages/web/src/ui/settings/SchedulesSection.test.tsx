// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Schedule } from "@brt/protocol";
import { renderWithFeed } from "../../testing/render.tsx";
import { daysText, SchedulesSection } from "./SchedulesSection.tsx";

const one: Schedule = {
  id: "5c0d11aa", rev: 3, name: "nightly billing", repo: "billing", label: "brt", days: [1, 2, 3, 4, 5], time: "02:00", time_zone: "Europe/Rome",
  cost_limit_usd: 5, max_runs: 3, daily_limit_usd: 12, enabled: true, checking: false, spent_today_usd: 0, next_at: "2026-03-10T01:00:00.000Z",
  unavailable: "no online machine with the repo billing takes new work",
  last: { at: "2026-03-09T01:00:00.000Z", trigger: "time", outcome: "started", runs: [{ ticket: 214, run_id: "r-214" }] },
};
let schedules: Schedule[];
let calls: string[];
let bodies: unknown[];
let refuse: number | null;

beforeEach(() => {
  schedules = [one];
  calls = [];
  bodies = [];
  refuse = null;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push(`${method} ${url}`);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (refuse !== null) return json({ error: "refused by the test" }, refuse);
    if (init.body !== undefined) bodies.push(JSON.parse(String(init.body)));
    if (method === "GET" && url.endsWith("/history")) return json({ entries: [{ at: "2026-03-08T01:00:00.000Z", outcome: "missed", reason: "the time was missed", runs: [] }] });
    if (method === "GET") return json({ schedules });
    if (method === "DELETE") {
      schedules = [];
      return new Response(null, { status: 204 });
    }
    if (url.endsWith("/run")) return json({});
    return json(one, method === "POST" ? 201 : 200);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const render = () => renderWithFeed(<SchedulesSection settings={{ templates: [] } as never} repos={["billing", "web-shop"]} />);

describe("the schedules of the Settings page", () => {
  it("shows what a schedule does, why it cannot work now and what it started", async () => {
    render();
    const row = await screen.findByTestId("schedule-row");
    expect(row.textContent).toContain("Monday to Friday at 02:00 (Europe/Rome)");
    expect(row.textContent).toContain("$0.00 of $12 counted today");
    expect(row.textContent).toContain("no online machine with the repo billing takes new work");
    expect(within(row).getByRole("link", { name: "#214" }).getAttribute("href")).toContain("r-214");
    expect(calls).toEqual(["GET /api/schedules"]);
    fireEvent.click(within(row).getByRole("button", { name: "History" }));
    expect((await screen.findByRole("list", { name: "History" })).textContent).toContain("Missed. The time was missed");
  });

  it("names a Jira ticket by its key", async () => {
    schedules = [{ ...one, last: { at: "2026-03-09T01:00:00.000Z", trigger: "time", outcome: "started", runs: [{ ticket: 41, key: "BILL-41", run_id: "r-41" }] } }];
    render();
    expect((await screen.findByRole("link", { name: "BILL-41" })).getAttribute("href")).toContain("r-41");
  });

  it("shows an old problem of the tracker check with its time, and does not say that it cannot look", async () => {
    schedules = [{ ...one, unavailable: undefined, tracker_check: { machine_id: "b-heron", at: "2026-03-09T00:00:00.000Z", message: "twg cannot search the project BILL" } }];
    render();
    const row = await screen.findByTestId("schedule-row");
    expect(row.textContent).toContain("The last check of machine b-heron");
    expect(row.textContent).toContain("ago, found a problem: Twg cannot search the project BILL. The schedule still tries.");
    expect(row.textContent).not.toContain("Cannot look for tickets now");
  });

  it("switches, runs now and deletes after a question", async () => {
    render();
    fireEvent.click(await screen.findByRole("switch", { name: "Schedule nightly billing is on" }));
    await waitFor(() => expect(calls).toContain("PATCH /api/schedules/5c0d11aa"));
    expect(bodies).toEqual([{ enabled: false }]);
    await waitFor(() => expect((screen.getByRole("button", { name: "Run now" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(calls).toContain("POST /api/schedules/5c0d11aa/run"));
    fireEvent.click(screen.getByRole("button", { name: "Delete schedule nightly billing" }));
    expect(calls.some((c) => c.startsWith("DELETE"))).toBe(false);
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete schedule" }));
    await screen.findByText(/No schedule yet/);
  });

  it("creates a schedule only when every step fits", async () => {
    schedules = [];
    render();
    fireEvent.click(await screen.findByRole("button", { name: "New schedule" }));
    const create = screen.getByRole("button", { name: "Create schedule" });
    fireEvent.click(create);
    expect(screen.getByText("Give the schedule a name without hidden characters.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "nightly" } });
    fireEvent.change(screen.getByLabelText("Limit per day in USD"), { target: { value: "4" } });
    fireEvent.click(create);
    expect(screen.getByText("The limit per day is at least the cost limit per run.")).toBeTruthy();
    expect(bodies).toEqual([]);
    fireEvent.change(screen.getByLabelText("Limit per day in USD"), { target: { value: "30" } });
    fireEvent.change(screen.getByLabelText("Time zone"), { target: { value: "UTC" } });
    fireEvent.click(create);
    fireEvent.click(create);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(bodies).toEqual([
      { name: "nightly", repo: "billing", label: "brt", days: [1, 2, 3, 4, 5], time: "02:00", time_zone: "UTC", cost_limit_usd: 5, max_runs: 3, daily_limit_usd: 30, enabled: true },
    ]);
  });

  it("has its own box for a plan, off, and says which plans wait", async () => {
    schedules = [{ ...one, plan: true, plans_waiting: [{ ticket: 41, key: "BILL-41", run_id: "r-41" }] }];
    render();
    const row = await screen.findByTestId("schedule-row");
    expect(row.textContent).toContain("with a plan to approve first");
    expect(screen.getByTestId("schedule-plans").textContent).toBe("A plan waits for you: BILL-41");
    fireEvent.click(screen.getByRole("button", { name: "Edit schedule nightly billing" }));
    const box = screen.getByRole("checkbox", { name: /Approve a plan first/ });
    expect(box.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("dialog").textContent).toContain("Plans are written at the planned time and wait for you.");
    expect(screen.getByTestId("schedule-most").textContent).toContain("and so can a plan that you approve later.");
    fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(bodies.at(-1)).toMatchObject({ plan: false });
  });

  it("saves an edit with the revision it read and keeps the form when the server refuses", async () => {
    render();
    fireEvent.click(await screen.findByRole("button", { name: "Edit schedule nightly billing" }));
    refuse = 409;
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    await screen.findByText("refused by the test");
    refuse = null;
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.filter((c) => c === "PUT /api/schedules/5c0d11aa")).toHaveLength(2);
    expect((bodies[0] as { rev: number }).rev).toBe(3);
  });

  it("takes a comma as the decimal point and says what a day can cost", async () => {
    schedules = [];
    render();
    fireEvent.click(await screen.findByRole("button", { name: "New schedule" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "nightly" } });
    fireEvent.change(screen.getByLabelText("Cost limit per run in USD"), { target: { value: "5,50" } });
    expect(screen.getByTestId("schedule-most").textContent).toContain("Most on one day: $20, plus the last model call of each run.");
    expect(screen.getByRole("dialog").textContent).not.toContain("Under $1");
    fireEvent.change(screen.getByLabelText("Cost limit per run in USD"), { target: { value: "0,50" } });
    expect(screen.getByRole("dialog").textContent).toContain("Under $1 a run may stop before its review.");
    fireEvent.change(screen.getByLabelText("Cost limit per run in USD"), { target: { value: "5,50" } });
    fireEvent.click(screen.getByRole("button", { name: "Create schedule" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((bodies[0] as { cost_limit_usd: number }).cost_limit_usd).toBe(5.5);
  });

  it("shows a schedule with a time zone this browser does not know, and can switch it off and save it", async () => {
    schedules = [{ ...one, time_zone: "Mars/Olympus", next_at: "2031-03-10T01:00:00.000Z", unavailable: "cannot run" }];
    render();
    const row = await screen.findByTestId("schedule-row");
    // The year, because it is not this one.
    expect(row.textContent).toContain("Mon, 10 Mar 2031");
    expect(row.textContent).toContain("01:00 UTC");
    fireEvent.click(within(row).getByRole("switch"));
    await waitFor(() => expect(calls).toContain("PATCH /api/schedules/5c0d11aa"));
    fireEvent.click(within(row).getByRole("button", { name: "Edit schedule nightly billing" }));
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((bodies[1] as { time_zone: string }).time_zone).toBe("Mars/Olympus");
  });

  it("says that an older server has no schedules", async () => {
    refuse = 404;
    render();
    await screen.findByText(/older than the page/);
    expect(screen.queryByRole("button", { name: "New schedule" })).toBeNull();
  });

  it("names the days in words", () => {
    expect(daysText([1, 2, 3, 4, 5, 6, 7])).toBe("every day");
    expect(daysText([1, 3])).toBe("Mon, Wed");
  });
});
