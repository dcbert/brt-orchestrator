// @vitest-environment jsdom
import type { Event } from "@brt/protocol";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stored } from "../../testing/fixtures.ts";
import { buildTranscript } from "../../transcript/build.ts";
import { Transcript } from "./Transcript.tsx";

const window = (width: number) =>
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: width >= Number(/min-width: (\d+)px/.exec(query)?.[1] ?? Infinity), addEventListener() {}, removeEventListener() {} }));

beforeEach(() => window(1920));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const start = (stage: string, round: number) => ({ type: "stage.started", stage, round }) as Event;
const end = (stage: string, outcome: string, round: number) => ({ type: "stage.ended", stage, outcome, round }) as Event;
const call = (id: string, command: string, output: string, is_error = false): Event[] => [
  { type: "tool.started", tool_use_id: id, name: "Bash", input: { command } },
  { type: "tool.finished", tool_use_id: id, is_error, output, truncated: false },
];
const PATCH = "diff --git a/src/pay.ts b/src/pay.ts\n--- a/src/pay.ts\n+++ b/src/pay.ts\n@@ -1 +1,2 @@\n const a = 1;\n+const retries = 3;\n";
const LOOP: Event[] = [
  start("implement", 1),
  ...call("t1", "ls -la", "one\ntwo"),
  ...call("t2", "npm test", "3 tests failed", true),
  end("implement", "passed", 1),
  start("gates", 1),
  { type: "diff.captured", round: 1, tree: "a".repeat(40), files: [{ path: "src/pay.ts", status: "modified", added: 1, removed: 0, binary: false }], patch: PATCH, truncated: false } as unknown as Event,
  { type: "gate.finished", gate_id: "unit", round: 1, required: true, status: "passed", exit_code: 0, duration_ms: 1200, output_tail: "12 passed" } as unknown as Event,
  { type: "gates.verdict", round: 1, passed: true, verdicts: [] },
  end("gates", "passed", 1),
];
const show = (events: Event[] = LOOP) => render(<Transcript items={buildTranscript(events.map((e, i) => stored(i + 1, e)))} />);
const side = () => within(screen.getByTestId("build-side"));
const line = (text: string) => [...document.querySelectorAll<HTMLElement>("[data-tool-line]")].find((l) => l.textContent?.includes(text)) as HTMLElement;

describe("the panel beside the Build view", () => {
  it("opens a line there and not in the text, and Escape goes back to the station and the line keeps the focus", () => {
    show();
    const ls = line("ls -la");
    ls.focus();
    fireEvent.click(ls);
    expect(side().getByRole("heading", { level: 2 }).textContent).toBe("Bash");
    expect(side().getByText(/^one/).textContent).toBe("one\ntwo");
    expect(screen.getAllByText(/^one/)).toHaveLength(1);
    expect(ls.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(ls.getAttribute("aria-controls") ?? "")).toBe(screen.getByTestId("build-side"));
    expect(document.activeElement).toBe(ls);
    fireEvent.click(side().getByRole("button", { name: "Close" }));
    expect(ls.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(ls);
    fireEvent.click(ls);
    fireEvent.keyDown(side().getByRole("button", { name: "Close" }), { key: "Escape" });
    expect(ls.getAttribute("aria-expanded")).toBe("false");
  });

  it("shows for a station the change, the output of its gates and its lines, and opens one file", () => {
    show();
    // Without a scroll position the last station counts.
    expect(side().getByRole("heading", { level: 2 }).textContent).toBe("Check round 1");
    expect(side().getByText("12 passed")).toBeTruthy();
    expect(side().getByText("const retries = 3;")).toBeTruthy();
    fireEvent.click(side().getByRole("button", { name: /src\/pay\.ts/ }));
    const title = side().getByRole("heading", { level: 2 });
    expect(title.textContent).toBe("src/pay.ts");
    expect(document.activeElement).toBe(title);
  });

  it("names the calls that failed, and one press shows the output", () => {
    show(LOOP.slice(0, 6));
    fireEvent.click(side().getByRole("button", { name: /npm test/ }));
    expect(side().getByText("3 tests failed")).toBeTruthy();
    expect(line("npm test").getAttribute("aria-expanded")).toBe("true");
  });

  it("is not there in a normal window, where a line opens in its place", () => {
    window(1440);
    show();
    expect(screen.queryByTestId("build-side")).toBeNull();
    fireEvent.click(line("ls -la"));
    expect(line("ls -la").getAttribute("aria-controls")).toBeNull();
    expect(screen.getByText(/^one/)).toBeTruthy();
  });
});
