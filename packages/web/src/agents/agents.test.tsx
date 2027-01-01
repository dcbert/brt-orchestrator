// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import type { EvidencePack, Run } from "@brt/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { agentOption, agentProgram, otherAgent } from "./title.ts";
import { queuedOnlyFor } from "../fleet/queue.ts";
import { incompleteNote } from "../format.ts";
import { machine, run, stored } from "../testing/fixtures.ts";
import { buildTranscript } from "../transcript/build.ts";
import { Where } from "../ui/board/parts.tsx";
import { renderWithFeed } from "../testing/render.tsx";
import { FactsSection } from "../ui/evaluate/details.tsx";
import { Transcript } from "../ui/run/Transcript.tsx";

afterEach(cleanup);

const session = (over: object) => render(<Transcript items={buildTranscript([stored(1, { type: "session.started", model: "m", cwd: "/w", permission_mode: "default", stage: "implement", ...over })])} />);

describe("the agent of a run", () => {
  it("is named by its session with its own version", () => {
    session({ agent: "grok", agent_version: "1.0.122" });
    expect(screen.getByTestId("session-header").textContent).toContain("Grok Build 1.0.122");
    cleanup();
    session({ claude_code_version: "2.4.0" });
    expect(screen.getByTestId("session-header").textContent).toContain("Claude Code 2.4.0");
  });

  it("is named on a card only when it is not Claude", () => {
    const { container } = renderWithFeed(<><Where run={run()} /><Where run={run({ agent: "claude" })} /><Where run={run({ agent: "grok" })} /></>);
    expect([...container.querySelectorAll('[data-slot="card-agent"]')].map((e) => e.textContent)).toEqual([", agent Grok Build"]);
  });

  it("is named as it is when this page does not know it", () => {
    const next = { agent: "next" as "grok" };
    expect([otherAgent(next), agentProgram(next), agentOption(next.agent)]).toEqual(["next", "next", "next"]);
    const { container } = renderWithFeed(<Where run={run(next)} />);
    expect(container.textContent).toContain("agent next");
  });

  it("hides the Claude models in the copy of the preset when it is not Claude", () => {
    const preset = { id: "p", name: "Mine", review: true, fix_rounds: 1, review_rounds: 0, model: "opus", review_model: "haiku" };
    const pack = { preset, fix_rounds: 0, rounds: [], findings: [], decisions: [] } as unknown as EvidencePack;
    const text = (of: Run) => {
      cleanup();
      renderWithFeed(<FactsSection pack={pack} run={of} />);
      return screen.getByTestId("facts").textContent;
    };
    expect(text(run({ model: "opus" }))).toMatch(/opus.*haiku/);
    expect(text(run({ agent: "grok" }))).not.toMatch(/opus|haiku/);
  });

  it("is named in the note of a cut turn", () => {
    expect(incompleteNote({})).toContain("before Claude Code reported");
    expect(incompleteNote({ agent: "grok" })).toContain("before Grok Build reported");
  });

  it("counts for the queued runs that only one machine can serve", () => {
    const a = machine({ id: "a", capabilities: ["ticket", "typed_task"], agents: [{ name: "grok", ready: true }] });
    const b = machine({ id: "b", capabilities: ["ticket", "typed_task"] });
    const waiting = run({ kind: "ticket", task: { title: "t", text: "" }, state: "queued", machine_id: null });
    expect(queuedOnlyFor(a, [a, b], [waiting])).toBe(0);
    expect(queuedOnlyFor(a, [a, b], [{ ...waiting, agent: "grok" }])).toBe(1);
  });
});
