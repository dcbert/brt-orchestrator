// @vitest-environment jsdom
import type { Run, Usage } from "@brt/protocol";
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { turnOpen, withOpenTurn } from "../../format.ts";
import { costOfAll, costText } from "../../projects/cost.ts";
import { statusLine } from "../../status/line.ts";
import { machine, run } from "../../testing/fixtures.ts";
import type { Chapter } from "../../transcript/chapters.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { BoardPage } from "../board/Board.tsx";
import { RunView } from "../run/RunView.tsx";
import { chapterFacts } from "../run/Transcript.tsx";

afterEach(cleanup);

const usage = (cost: number): Usage => ({ input_tokens: 1000, output_tokens: 1000, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: cost });
const ticket = (over: Partial<Run>): Run => run({ kind: "ticket", stage: "implement", ...over });

const CASES: [string, Partial<Run>, string | null][] = [
  ["working in the first turn", { state: "running" }, "cost not counted yet"],
  ["working in a later turn", { state: "running", usage: usage(0.43) }, "~$0.43, this turn not counted yet"],
  ["turn ended", { state: "to_evaluate", usage: usage(0.43) }, "~$0.43"],
  ["waiting for a person", { state: "needs_input", stage: "prepare", usage: usage(0.43) }, "~$0.43"],
  ["finished", { state: "delivered", stage: "deliver", usage: usage(0.43) }, "~$0.43"],
  ["checks at work, so no turn is open", { state: "running", stage: "gates", usage: usage(0.43) }, "~$0.43"],
];

describe("the cost of a run with an open turn", () => {
  it.each(CASES)("%s", (_name, over, text) => {
    const r = ticket(over);
    const usd = r.usage?.cost_usd_estimate;
    expect(withOpenTurn(usd === undefined ? null : `~$${usd}`, turnOpen(r), usd)).toBe(text);
  });

  it("never shows a figure of zero, and knows no open turn in a terminal", () => {
    expect(withOpenTurn("<$0.01", true, 0)).toBe("cost not counted yet");
    expect(turnOpen({ kind: "terminal", state: "running", stage: undefined })).toBe(false);
    expect(turnOpen({ kind: "prompt", state: "running", stage: undefined })).toBe(true);
  });

  it("shows no cost of a working run on the Board", () => {
    renderWithFeed(<BoardPage />, { machines: [machine()], runs: [ticket({ id: "r1", state: "running" }), ticket({ id: "r2", state: "running", usage: usage(0.43) })] });
    expect(screen.queryByTestId("card-cost")).toBeNull();
    expect(document.body.textContent).not.toContain("$0.00");
  });

  it.each(CASES)("on the run page: %s", (_name, over, text) => {
    renderWithFeed(<RunView runId="r1" tab="transcript" />, { machines: [machine()], runs: [ticket({ id: "r1", ...over })] });
    const numbers = screen.getByTestId("live-numbers");
    const note = within(numbers).queryByTestId("cost-open-turn")?.textContent ?? null;
    expect(note).toBe(text?.includes("counted") ? text.replace(/^.*, /, "") : null);
    expect(numbers.textContent).not.toContain("$0.00");
    if (over.usage) expect(numbers.textContent).toContain("~$0.43");
  });

  it("says it in the head of the station that is open", () => {
    const chapter = { durationMs: undefined, costUsd: undefined } as Chapter;
    expect(chapterFacts(chapter, true)).toEqual(["cost not counted yet"]);
    expect(chapterFacts({ ...chapter, costUsd: 0.43 }, true)).toEqual(["~$0.43, this turn not counted yet"]);
    expect(chapterFacts({ ...chapter, costUsd: 0.43 })).toEqual(["~$0.43"]);
  });

  it("says it next to the sum of the working runs", () => {
    const sum = (r: Run) => statusLine([r], [machine()]).find((p) => p.id === "cost");
    expect(sum(ticket({ state: "running", usage: usage(0.43) }))).toMatchObject({ usd: 0.43, open: true });
    expect(sum(ticket({ state: "running", stage: "gates", usage: usage(0.43) }))).toMatchObject({ open: false });
    expect(sum(ticket({ state: "running" }))).toBeUndefined();
  });

  it("says it next to the cost of the last days", () => {
    const now = Date.parse("2026-12-30T12:00:00Z");
    const at = { created_at: "2026-12-30T11:00:00Z" };
    expect(costText(costOfAll([ticket({ state: "running", ...at })], now))).toBe("cost not counted yet last 7 days, cost not counted yet last 30 days");
    expect(costText(costOfAll([ticket({ state: "running", usage: usage(2), ...at })], now))).toBe("~$2.00 last 7 days, ~$2.00 last 30 days, open turns not counted yet");
    expect(costText(costOfAll([ticket({ state: "delivered", usage: usage(2), ...at })], now))).toBe("~$2.00 last 7 days, ~$2.00 last 30 days");
  });
});
