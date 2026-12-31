// @vitest-environment jsdom
import type { Event, StoredEvent } from "@brt/protocol";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { stored } from "../../testing/fixtures.ts";
import { buildTranscript } from "../../transcript/build.ts";
import { Transcript } from "./Transcript.tsx";

afterEach(cleanup);

const fence = "```";
const report = { summary: "Adds the **export**.", commit_subject: "add the export", open_decisions: ["A comma as `sep`."], follow_ups: [] };
const asJson = `${fence}json\n${JSON.stringify(report)}\n${fence}`;
const PROMPT = `# Task\n\n${"Follow the rules of the repo.\n".repeat(80)}\nLast line of the prompt.`;

const show = (events: Event[], live = false) => render(<Transcript items={buildTranscript(events.map((e, i): StoredEvent => stored(i + 1, e)))} live={live} />);
const RUN = [
  { type: "stage.started", stage: "prepare" },
  { type: "stage.ended", stage: "prepare", outcome: "passed" },
  { type: "stage.started", stage: "implement", round: 1 },
  { type: "message.user", text: PROMPT, source: "orchestrator" },
  { type: "message.assistant", text: `I read \`src/export.js\`.\n\n${asJson}` },
  { type: "report.parsed", report },
  { type: "stage.ended", stage: "implement", outcome: "passed", round: 1 },
  { type: "stage.started", stage: "gates", round: 1 },
] as unknown as Event[];

describe("the chapters of the Build view", () => {
  it("have a head with the station and its result, and an outline that leads to each", () => {
    show(RUN, true);
    const heads = screen.getAllByTestId("stage-item");
    expect(heads).toHaveLength(3);
    expect(heads[1]?.textContent).toContain("Build round 1");
    expect(heads[1]?.textContent).toContain("Done");
    expect(heads[2]?.textContent).toContain("Now");
    const entries = within(screen.getByTestId("outline")).getAllByRole("button");
    expect(entries).toHaveLength(3);
    expect(entries.map((e) => e.textContent)).toEqual([expect.stringContaining("Prepare"), expect.stringContaining("Build round 1"), expect.stringContaining("Check round 1")]);
  });

  it("have no outline when there is only one", () => {
    show(RUN.slice(0, 2));
    expect(screen.queryByTestId("outline")).toBeNull();
  });

  it("fold what BRT sent to the agent to one line, and open it in full", () => {
    show(RUN);
    const sent = screen.getByTestId("brt-message");
    expect(sent.textContent).toContain("BRT sent the task");
    expect(sent.textContent).not.toContain("Last line of the prompt.");
    fireEvent.click(within(sent).getByRole("button"));
    expect(sent.textContent).toContain("Last line of the prompt.");
  });

  it("show the report once, with its JSON one click away", () => {
    show(RUN);
    const block = screen.getByTestId("report-item");
    expect(block.querySelector("strong")?.textContent).toBe("export");
    expect(document.body.textContent).not.toContain('"commit_subject"');
    expect(document.body.textContent?.match(/Adds the/g)).toHaveLength(1);
    expect(screen.getByText("src/export.js").tagName).toBe("CODE");
    fireEvent.click(screen.getByRole("button", { name: "Show the raw JSON" }));
    expect(block.textContent).toContain('"commit_subject": "add the export"');
  });
});
