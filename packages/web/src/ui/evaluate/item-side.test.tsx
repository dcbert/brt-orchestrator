// @vitest-environment jsdom
import type { EvidencePack, Finding } from "@brt/protocol";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ItemSide, hasSide, type SideOf } from "./item-side.tsx";
import { filesOf } from "./path.ts";

afterEach(cleanup);

const patch = (path: string, line: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n x\n+${line}\n`;
const file = (path: string) => ({ path, status: "modified", added: 1, removed: 0, binary: false });
const pack = (over: object = {}) =>
  ({
    ticket: { repo: "o/shop", number: 12, title: "Retry payments", body: "Retry them **by itself**." },
    report: { summary: "Added the job.", open_decisions: [] },
    diff: { files: [file("src/pay.ts"), file("src/jobs.ts")], added: 2, removed: 0, truncated: false, patch: patch("src/pay.ts", "const retries = 3;") + patch("src/jobs.ts", "every(15);") },
    review: { summary: "", findings: [{ severity: "minor", title: "No limit", detail: "Give it one.", file: "src/pay.ts", line: 2 }] },
    latest: { round: 1, passed: false, results: [{ gate_id: "unit", round: 1, required: true, status: "failed", exit_code: 1, duration_ms: 5, output_tail: "1 test failed" }], verdicts: [{ gate_id: "unit", required: true, verdict: "failed", new_failures: [], fixed: [] }] },
    ...over,
  }) as unknown as EvidencePack;

const show = (side: SideOf, of = pack()) => {
  const onOpen = vi.fn();
  render(<ItemSide side={side} pack={of} raw={of} files={filesOf(of)} onOpen={onOpen} />);
  return { onOpen, side: within(screen.getByRole("complementary", { name: "What belongs to this item" })) };
};

describe("what stands beside an item", () => {
  it("is, for a choice, the file that its text names, the report and the ticket", () => {
    const { side, onOpen } = show({ kind: "decision", text: "At most 3 retries, in `src/pay.ts`." });
    expect(side.getByText("const retries = 3;")).toBeTruthy();
    expect(side.queryByText("every(15);")).toBeNull();
    expect(side.getByText("Added the job.")).toBeTruthy();
    expect(side.getByText("by itself").tagName).toBe("STRONG");
    fireEvent.click(side.getByRole("button", { name: "Open the file" }));
    expect(onOpen.mock.calls).toEqual([[`file:${filesOf(pack())[0]?.id}`]]);
  });

  it("gives the report, the ticket and the findings as they are written", () => {
    const { side } = show({ kind: "decide" });
    fireEvent.click(side.getByRole("button", { name: "Show as written" }));
    expect(side.getByText("Retry them **by itself**.")).toBeTruthy();
  });

  it("shows no code for a choice that names no file, and says so", () => {
    const { side } = show({ kind: "decision", text: "At most 3 retries for a payment." });
    expect(side.queryByTestId("diff")).toBeNull();
    expect(side.getByText("This text names no changed file. These are all of them.")).toBeTruthy();
    expect(side.getByRole("button", { name: /src\/jobs\.ts/ })).toBeTruthy();
  });

  it("is the place of a problem, the output of a failed gate, and the findings on a file", () => {
    const files = filesOf(pack());
    const place = show({ kind: "place", file: files[1]?.id ?? "", line: 2 });
    expect(place.side.getByText("every(15);")).toBeTruthy();
    cleanup();
    expect(show({ kind: "gates" }).side.getByText("1 test failed")).toBeTruthy();
    cleanup();
    const first = files[0];
    if (first === undefined) throw new Error("no file");
    expect(show({ kind: "file", file: first }).side.getByText("Give it one.")).toBeTruthy();
  });

  it("is the output of a gate that skipped every test", () => {
    const skipped = pack({ latest: { round: 1, passed: true, results: [{ gate_id: "e2e", round: 1, required: true, status: "passed", exit_code: 0, duration_ms: 5, tests_total: 10, tests_passed: 0, output_tail: "10 skipped: no browser" }], verdicts: [] } });
    expect(hasSide({ kind: "gates" }, skipped, filesOf(skipped))).toBe(true);
    show({ kind: "gates" }, skipped).side.getByText("10 skipped: no browser");
  });

  it("is the output of the gate in which fewer tests passed, not of another gate", () => {
    const result = (gate_id: string, round: number, tests_passed: number, output_tail: string) => ({ gate_id, round, required: gate_id === "unit", status: gate_id === "unit" ? ("passed" as const) : ("failed" as const), exit_code: 0, duration_ms: 5, tests_total: 10, tests_passed, output_tail });
    const verdict = (gate_id: string, passed: boolean) => ({ gate_id, required: passed, verdict: passed ? ("passed" as const) : ("failed" as const), new_failures: [], fixed: [] });
    const shown = pack({ baseline: { round: 0, results: [result("unit", 0, 10, "")] }, latest: { round: 1, passed: true, results: [result("unit", 1, 1, "9 skipped"), result("types", 1, 0, "1 type error")], verdicts: [verdict("unit", true), verdict("types", false)] } });
    const { side } = show({ kind: "gates", fewer: true }, shown);
    expect(side.getByText("9 skipped")).toBeTruthy();
    expect(side.queryByText("1 type error")).toBeNull();
  });

  it("is not there when nothing belongs to the item", () => {
    const files = filesOf(pack());
    const other: Finding = { severity: "blocker", title: "t", detail: "", file: "src/gone.ts" };
    const second = files[1];
    if (second === undefined) throw new Error("no file");
    expect(hasSide({ kind: "file", file: second }, pack(), files)).toBe(false);
    expect(hasSide({ kind: "blocker", findings: [other] }, pack(), files)).toBe(false);
    expect(hasSide({ kind: "decide" }, pack({ report: undefined, ticket: undefined }), files)).toBe(false);
    expect(hasSide(null, pack(), files)).toBe(false);
  });

  it("does not repeat an id of the change", () => {
    show({ kind: "decision", text: "src/pay.ts" });
    expect(document.querySelectorAll("[id*='patch-file']")).toHaveLength(0);
  });
});
