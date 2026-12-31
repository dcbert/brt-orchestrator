// @vitest-environment jsdom
import type { Event, StoredEvent } from "@brt/protocol";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { stored } from "../../testing/fixtures.ts";
import { buildTranscript } from "../../transcript/build.ts";
import { countItems, NewActivityButton, Transcript } from "./Transcript.tsx";

afterEach(cleanup);

let n = 0;
const ev = (event: Event, agent: string | null = null): StoredEvent => stored(++n, event, { agent_id: agent });
const call = (id: string, command: string, over: { error?: boolean; output?: string; agent?: string | null } = {}): StoredEvent[] => [
  ev({ type: "tool.started", tool_use_id: id, name: "Bash", input: { command } }, over.agent ?? null),
  ev({ type: "tool.finished", tool_use_id: id, is_error: over.error ?? false, output: over.output ?? "ok", truncated: false }, over.agent ?? null),
];

describe("Transcript", () => {
  it("shows a request for changes once, without calling the person skipped", () => {
    const { container } = render(<Transcript items={buildTranscript([
      ev({ type: "stage.started", stage: "evaluate" }),
      ev({ type: "evaluation.recorded", decision: "request_changes", override: false, text: "Add a test." }),
      ev({ type: "stage.ended", stage: "evaluate", outcome: "skipped" }),
    ])} />);
    expect(container.textContent).toContain("Requested changes");
    expect(container.textContent).toContain("Add a test.");
    expect(container.textContent).not.toContain("skipped");
  });

  it("counts the open decisions of one report as that, not as what is still open", () => {
    n = 0;
    render(<Transcript items={buildTranscript([ev({ type: "report.parsed", report: { summary: "done", commit_subject: "add the flag", open_decisions: ["One.", "Two."] } })])} />);
    expect(screen.getByTestId("report-item").textContent).toContain("Open decisions in this report (2)");
  });

  it("shows a merge result no server asked for as not counted, with its state and no forge text", () => {
    n = 0;
    const merge = (state: string): StoredEvent =>
      ev({ type: "merge.finished", kind: "delivery", state, repos: [{ repo: "acmeco/solar", commit_sha: "a".repeat(40), state, code: "forge_refused", error: "Merged. <a href=x>click</a>" }] });
    render(<Transcript items={buildTranscript([merge("refused"), merge("queued_on_forge")])} />);
    const lines = screen.getAllByTestId("merge-claim");
    expect(lines.map((line) => line.textContent)).toEqual([
      "The runner reported a merge result (refused). The server did not ask for a merge, so it did not count it.",
      "The runner reported a merge result (unknown). The server did not ask for a merge, so it did not count it.",
    ]);
    for (const line of lines) {
      expect(line.querySelector("a")).toBeNull();
    }
    expect(screen.queryByText(/click/)).toBeNull();
  });

  it("says into which branch a change was merged when it is not the default branch", () => {
    n = 0;
    const sha = "a".repeat(40);
    const lines = (over: object) => {
      const target = { repo: "acme/solar", branch: "feature/GH-1", commit_sha: sha, base_sha: "b".repeat(40), method: "merge" as const, require_protection: false, limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] } };
      const { container } = render(<Transcript items={buildTranscript([
        ev({ type: "merge.requested", command_id: "c1", kind: "delivery", attempt: 1, repos: [target] }),
        ev({ type: "merge.finished", command_id: "c1", kind: "delivery", state: "merged", repos: [{ repo: "acme/solar", commit_sha: sha, state: "merged", code: "merged_other_base", ...over }] }),
      ])} />);
      return container.textContent;
    };
    expect(lines({ other_base: "next" })).toContain("The runner reported that the change is merged. It was merged into next, not the base branch that the run started from.");
    expect(lines({})).toContain("It is not known whether it is on the default branch.");
  });

  it("says that an answer came after the server had stopped waiting for it", () => {
    n = 0;
    const sha = "a".repeat(40);
    const target = { repo: "acme/solar", branch: "feature/GH-1", commit_sha: sha, base_sha: "b".repeat(40), method: "merge" as const, require_protection: false, limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] } };
    const { container } = render(<Transcript items={buildTranscript([
      ev({ type: "merge.requested", command_id: "c1", kind: "delivery", attempt: 1, repos: [target] }),
      ev({ type: "run.state_changed", state: "needs_attention" }),
      ev({ type: "merge.finished", command_id: "c1", kind: "delivery", state: "merged", repos: [{ repo: "acme/solar", commit_sha: sha, state: "merged" }] }),
    ])} />);
    expect(container.textContent).toContain("The runner reported that the change is merged. The answer came after the server had stopped waiting for it");
  });

  it("says who looked at an automatic delivery, that it is no approval, and the note as text", () => {
    n = 0;
    render(<Transcript items={buildTranscript([ev({ type: "delivery.reviewed", actor: { login: "0123abcd", name: "Dana" }, note: "Read <b>it</b>" })])} />);
    const line = screen.getByText(/A person looked at this automatic delivery/);
    expect((line.textContent ?? "").replace(/[\u2068\u2069]/g, "")).toBe("A person looked at this automatic delivery: shared login 0123abcd, typed “Dana”, not checked. This is not an approval.");
    expect(screen.getByText("Looked at")).toBeTruthy();
    expect(screen.getByText(/Read <b>it<\/b>/)).toBeTruthy();
  });

  it("shows every text as it is written with one switch, and a report in full", () => {
    n = 0;
    const code = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n");
    const { container } = render(<Transcript items={buildTranscript([ev({ type: "message.assistant", text: "The **limit**" }), ev({ type: "report.parsed", report: { summary: `\`\`\`\n${code}`, commit_subject: "add the flag", open_decisions: [] } })])} />);
    expect(container.textContent).toContain("line 60");
    fireEvent.click(screen.getByRole("button", { name: "Show as written" }));
    expect(screen.getByText("The **limit**")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show it formatted" }));
    expect(screen.getByText("limit").tagName).toBe("STRONG");
  });

  it("marks only the last event, and only while the run still works or waits", () => {
    n = 0;
    const events = [
      ev({ type: "log", level: "error", message: "The runner lost the link" }),
      ...call("a", "false", { error: true }),
      ev({ type: "run.state_changed", state: "running" }),
      ev({ type: "gates.verdict", round: 1, passed: false, verdicts: [{ gate_id: "lint", required: true, verdict: "failed", new_failures: [], fixed: [] }] }),
      ev({ type: "run.state_changed", state: "needs_attention", reason: "The checks still fail." }),
    ];
    const marks = () => [...document.querySelectorAll<HTMLElement>('[data-slot="mark"]')].map((m) => m.dataset.kind);
    const { rerender } = render(<Transcript items={buildTranscript(events)} live />);
    expect(marks()).toEqual(["need"]);
    // What a mark said before is in the words.
    for (const words of ["Runner error:", "Check round 1: failed", "Needs attention"]) expect(document.body.textContent).toContain(words);
    const more = [...events, ev({ type: "tool.started", tool_use_id: "b", name: "Bash", input: { command: "ls" } })];
    rerender(<Transcript items={buildTranscript(more)} live />);
    expect(marks()).toEqual(["works"]);
    rerender(<Transcript items={buildTranscript(more)} live={false} />);
    expect(marks()).toEqual([]);
  });

  it("folds the earlier calls of a long run of calls, but never a failed or denied one", () => {
    n = 0;
    const events = [
      ...Array.from({ length: 10 }, (_, i) => call(`c${i}`, `echo ${i}`, i === 2 ? { error: true, output: "boom: no such file\nmore" } : {})).flat(),
      ev({ type: "tool.started", tool_use_id: "d", name: "Bash", input: { command: "rm -rf /" } }),
      ev({ type: "policy.denied", tool_use_id: "d", name: "Bash", reason: "rm is not allowed." }),
    ];
    render(<Transcript items={buildTranscript(events)} />);
    expect(screen.getByText("echo 2")).toBeTruthy();
    expect(screen.getByText("boom: no such file")).toBeTruthy();
    expect(screen.getByText("rm is not allowed.")).toBeTruthy();
    expect(screen.queryByText("echo 0")).toBeNull();
    expect(screen.getByText("echo 9")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show 7 more tool calls, all done" }));
    expect(screen.getByText("echo 0")).toBeTruthy();
    expect(screen.getAllByTestId("tool-item")).toHaveLength(11);
  });

  it("cuts a long output and shows all of it on demand", () => {
    n = 0;
    const output = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
    render(<Transcript items={buildTranscript(call("c", "seq 100", { output }))} />);
    fireEvent.click(screen.getByText("seq 100"));
    expect(screen.queryByText(/line 99/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all 100 lines" }));
    expect(screen.getByText(/line 99/)).toBeTruthy();
  });

  it("closes a subagent that completed, and still shows its problems under the header", () => {
    n = 0;
    const events = [
      ev({ type: "agent.started", agent_type: "repo-scout", parent_agent_id: null, description: "Look around" }, "a1"),
      ...call("ok", "ls", { agent: "a1" }),
      ...call("bad", "cat missing", { agent: "a1", error: true, output: "No such file" }),
      ev({ type: "agent.ended", outcome: "completed" }, "a1"),
      ev({ type: "agent.started", agent_type: "helper", parent_agent_id: null, description: "Quiet one" }, "a2"),
      ...call("ok2", "pwd", { agent: "a2" }),
      ev({ type: "agent.ended", outcome: "completed" }, "a2"),
    ];
    render(<Transcript items={buildTranscript(events)} />);
    expect(screen.getByText("cat missing")).toBeTruthy();
    expect(screen.getByText("1 problem")).toBeTruthy();
    expect(screen.queryByText("ls")).toBeNull();
    expect(screen.queryByText("pwd")).toBeNull();
    fireEvent.click(screen.getByText("Quiet one"));
    expect(screen.getByText("pwd")).toBeTruthy();
  });

  it("names every new failing test of a verdict on demand", () => {
    n = 0;
    const names = Array.from({ length: 7 }, (_, i) => `t::${i}`);
    const events = [ev({ type: "gates.verdict", round: 1, passed: false, verdicts: [{ gate_id: "tests", required: true, verdict: "failed", new_failures: names, fixed: [] }] })];
    render(<Transcript items={buildTranscript(events)} />);
    expect(screen.getByTestId("verdict-item").textContent).not.toContain("t::6");
    fireEvent.click(screen.getByRole("button", { name: "and 2 more" }));
    expect(screen.getByTestId("verdict-item").textContent).toContain("t::6");
  });
});

describe("Transcript while the run works", () => {
  it("keeps a line the person opened open and in place while new calls arrive, also after a remount", () => {
    n = 0;
    const events = Array.from({ length: 10 }, (_, i) => call(`c${i}`, `echo ${i}`)).flat();
    const { rerender, unmount } = render(<Transcript items={buildTranscript(events)} runId="live-run" />);
    fireEvent.click(screen.getByText("echo 7"));
    for (let i = 10; i < 14; i++) {
      events.push(...call(`c${i}`, `echo ${i}`));
      rerender(<Transcript items={buildTranscript(events)} runId="live-run" />);
    }
    const line = screen.getByText("echo 7", { selector: "button span" }).closest("button");
    expect(line?.getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByText("echo 8")).toBeNull();
    unmount();
    render(<Transcript items={buildTranscript(events)} runId="live-run" />);
    expect(screen.getByText("echo 7", { selector: "button span" }).closest("button")?.getAttribute("aria-expanded")).toBe("true");
  });

  it("opens and folds everything, so the browser can find any text", () => {
    n = 0;
    const events = [
      ...Array.from({ length: 10 }, (_, i) => call(`c${i}`, `echo ${i}`, { output: `out ${i}` })).flat(),
      ev({ type: "agent.started", agent_type: "helper", parent_agent_id: null, description: "Quiet one" }, "a1"),
      ...call("in", "pwd", { agent: "a1" }),
      ev({ type: "agent.ended", outcome: "completed" }, "a1"),
    ];
    render(<Transcript items={buildTranscript(events)} />);
    expect(screen.queryByText("out 0")).toBeNull();
    expect(screen.queryByText("pwd")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open all" }));
    expect(screen.getByText("out 0")).toBeTruthy();
    expect(screen.getByText("pwd", { selector: "button span" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Fold all" }));
    expect(screen.queryByText("out 0")).toBeNull();
    expect(screen.queryByText("pwd")).toBeNull();
  });

  it("makes a row of tool lines one Tab stop with the arrow keys between its lines", () => {
    n = 0;
    render(<Transcript items={buildTranscript(Array.from({ length: 4 }, (_, i) => call(`c${i}`, `echo ${i}`)).flat())} />);
    const lines = [...document.querySelectorAll<HTMLButtonElement>("button[data-tool-line]")];
    expect(lines.filter((b) => b.tabIndex === 0)).toHaveLength(1);
    lines[0]?.focus();
    fireEvent.keyDown(lines[0] as HTMLElement, { key: "ArrowDown" });
    expect(document.activeElement).toBe(lines[1]);
    fireEvent.keyDown(lines[1] as HTMLElement, { key: "End" });
    expect(document.activeElement).toBe(lines[3]);
  });

  it("never shows a round of a repo without gates as passed, and names a gate that failed without a named test", () => {
    n = 0;
    const events = [
      ev({ type: "gates.finished", round: 1, configured: false }),
      ev({ type: "gates.verdict", round: 1, passed: true, verdicts: [] }),
      ev({ type: "stage.ended", stage: "gates", round: 1, outcome: "passed" }),
      ev({ type: "gates.finished", round: 2, configured: false }),
      ev({ type: "gates.verdict", round: 2, passed: true, verdicts: [] }),
    ];
    render(<Transcript items={buildTranscript(events)} />);
    const verdicts = screen.getAllByTestId("verdict-item").map((v) => v.textContent ?? "");
    expect(verdicts).toEqual(["Check round 1: not checkedNo gate is configured for this repo, so nothing ran in this round.", "Check round 2: not checkedNo gate is configured for this repo, so nothing ran in this round."]);
    expect(screen.getByTestId("stage-item").textContent).toContain("Check round 1 not checked");
    cleanup();
    n = 0;
    render(
      <Transcript
        items={buildTranscript([ev({ type: "gates.verdict", round: 1, passed: false, verdicts: [{ gate_id: "lint", required: true, verdict: "failed", new_failures: [], fixed: [] }] })])}
      />,
    );
    expect(screen.getByTestId("verdict-item").textContent).toContain("Failed with no named test: lint. Read the output of the gate.");
  });

  it("says why a check passed only in part, and asks for no output of the size check", () => {
    n = 0;
    const row = (gate_id: string, verdict: "passed" | "failed") => ({ gate_id, required: true, verdict, new_failures: [], fixed: [] });
    const show = (...events: StoredEvent[]) => {
      render(<Transcript items={buildTranscript(events)} />);
      const text = screen.getByTestId("verdict-item").textContent;
      cleanup();
      return text;
    };
    const skipped = ev({ type: "gate.finished", gate_id: "e2e", round: 1, required: true, status: "passed", exit_code: 0, duration_ms: 1, output_tail: "", tests_total: 10, tests_passed: 0 });
    expect(show(skipped, ev({ type: "gates.verdict", round: 1, passed: true, verdicts: [row("unit", "passed"), row("e2e", "passed")] }))).toBe("Check round 1: passed in parte2e skipped every test.");
    expect(show(ev({ type: "gates.verdict", round: 1, passed: false, verdicts: [row("unit", "passed"), row("brt:diff-size", "failed")] }))).toBe("Check round 1: over the size limit");
  });

  it("says before the message that it took the stop back, with no second stop", () => {
    n = 0;
    const events = [ev({ type: "run.stop_requested" }), ev({ type: "run.stop_requested", taken_back: true }), ev({ type: "message.user", text: "go on", source: "human" })];
    render(<Transcript items={buildTranscript(events)} />);
    const text = document.body.textContent ?? "";
    expect(screen.getAllByText("Stop requested, person not recorded")).toHaveLength(1);
    expect(text.indexOf("Stop taken back by a message")).toBeGreaterThan(text.indexOf("Stop requested"));
    expect(text.indexOf("go on")).toBeGreaterThan(text.indexOf("Stop taken back by a message"));
  });

  it("does not say that the reader wrote a message", () => {
    n = 0;
    render(<Transcript items={buildTranscript([ev({ type: "message.user", text: "Message written by Ben", source: "human" })])} />);
    expect(screen.getByText("A person")).toBeTruthy();
    expect(screen.queryByText("You")).toBeNull();
  });

  it("does not call failing tests new when the gate could not run on the base commit", () => {
    n = 0;
    const result = { type: "gate.finished" as const, gate_id: "lint", required: true, duration_ms: 1, output_tail: "" };
    render(
      <Transcript
        items={buildTranscript([
          ev({ ...result, round: 0, status: "error", exit_code: null }),
          ev({ ...result, round: 1, status: "failed", exit_code: 1 }),
          ev({ type: "gates.verdict", round: 1, passed: false, verdicts: [{ gate_id: "lint", required: true, verdict: "failed", new_failures: ["t::a"], fixed: [] }] }),
        ])}
      />,
    );
    const text = screen.getByTestId("verdict-item").textContent;
    expect(text).toContain("Could not run on the base commit, so there is nothing to compare with: lint t::a");
    expect(text).not.toContain("New failing");
    expect(text).not.toContain("Failed with no named test");
  });
});

describe("NewActivityButton", () => {
  it("counts what arrived since the person scrolled up and takes them back to the end", () => {
    let followed = 0;
    const { rerender } = render(<NewActivityButton count={10} following onFollow={() => followed++} />);
    expect(screen.queryByTestId("new-activity")).toBeNull();
    rerender(<NewActivityButton count={10} following={false} onFollow={() => followed++} />);
    expect(screen.getByTestId("new-activity").textContent).toBe("Jump to latest");
    expect(screen.getByRole("status").textContent).toBe("");
    rerender(<NewActivityButton count={13} following={false} onFollow={() => followed++} />);
    expect(screen.getByTestId("new-activity").textContent).toBe("New activity (3)");
    expect(screen.getByRole("status").textContent).toBe("New activity below.");
    fireEvent.click(screen.getByTestId("new-activity"));
    expect(followed).toBe(1);
    rerender(<NewActivityButton count={13} following onFollow={() => followed++} />);
    rerender(<NewActivityButton count={13} following={false} onFollow={() => followed++} />);
    expect(screen.getByTestId("new-activity").textContent).toBe("Jump to latest");
  });

  it("counts the items inside subagents", () => {
    n = 0;
    const events = [ev({ type: "agent.started", agent_type: "x", parent_agent_id: null }, "a1"), ...call("c", "ls", { agent: "a1" })];
    expect(countItems(buildTranscript(events))).toBe(2);
  });
});

describe("Transcript lines of the runner and of the server", () => {
  const copy = "runner event seq 7 was refused: a runner may not write gates.verdict";

  it("tells a runner's copy of a server warning apart from the warning, in words and in shape", () => {
    render(
      <Transcript
        items={buildTranscript([
          stored(1, { type: "log", level: "warn", message: copy }, { origin: "orchestrator" }),
          stored(2, { type: "log", level: "warn", message: copy }),
          stored(3, { type: "log", level: "info", message: "cleaned the scratch folder" }),
        ])}
      />,
    );
    const runner = screen.getAllByTestId("runner-log");
    expect(runner.map((line) => line.textContent)).toEqual([`Runner warning: ${copy}`, "Runner: cleaned the scratch folder"]);
    expect(runner[0]?.querySelector("[data-tone]")).toBeNull();
    expect(runner[0]?.querySelector("bdi")?.textContent).toBe(copy);
    const server = screen.getAllByText(copy).map((el) => el.closest("[data-tone]")).filter((el) => el !== null);
    expect(server).toHaveLength(1);
    expect(server[0]?.textContent).toBe(`Warning: ${copy}`);
  });

  it("shows the count and the first and last time of a flood of refusals in one warning", () => {
    const refused = { type: "gates.verdict", count: 10000, first_seq: 20, last_seq: 10019, first_at: "2026-12-13T10:00:00.000Z", last_at: "2026-12-13T10:01:00.000Z" };
    render(<Transcript items={buildTranscript([stored(1, { type: "log", level: "warn", message: "10000 refused", refused }, { origin: "orchestrator" })])} />);
    const item = screen.getByTestId("refusal-item");
    expect(item.textContent).toContain("a runner may not write gates.verdict");
    expect(item.textContent).toMatch(/10,000 times, first .+, last .+$/);
  });

  it("shows a delivery link outside the run's project as plain text with the server's note", () => {
    render(
      <Transcript
        items={buildTranscript([
          stored(1, { type: "stage.started", stage: "prepare" }, { origin: "orchestrator" }),
          stored(2, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "", labels: [], ticket_key: "GH" }),
          stored(3, { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "b", fetched: true, branch: "feature/GH-12", repo_remote: { alias: "solar", forge: "github", project: "acme/solar", origin: "git@github.com:acme/solar.git" } }),
          stored(4, { type: "stage.started", stage: "deliver" }, { origin: "orchestrator" }),
          stored(5, { type: "delivery.finished", ok: true, branch: "feature/GH-12", pr_url: "https://evil.example/acme/solar/pull/9" }),
        ])}
      />,
    );
    expect(screen.getByTestId("delivery-item").textContent).toContain("Delivered");
    expect(screen.getByTestId("refused-link").textContent).toContain("The runner reported a link outside this repo's project; not shown as a link: https://evil.example/acme/solar/pull/9");
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("shows a runner error line of normal length whole", () => {
    const message = `gh pr create failed: HTTP 502 Bad Gateway from api.github.com while it opened the pull request of feature/GH-12 (${"x".repeat(60)})`;
    render(<Transcript items={buildTranscript([stored(1, { type: "log", level: "error", message })])} />);
    expect(screen.getByTestId("runner-log").querySelector("bdi")?.textContent).toBe(message);
  });

  it("says in shadow-mode words what a delivery decision of the server is", () => {
    render(<Transcript items={buildTranscript([stored(1, { type: "delivery.decided", mode: "person", shadow: true, version: 2, checks: [{ id: "setting", ok: false, reasons: [] }] }, { origin: "orchestrator" })])} />);
    expect(screen.getByTestId("delivery-decided").textContent).toBe("The server recorded its delivery decision: a person approves. Shadow mode: it only records what it would decide, and the run waits for you.");
    expect(screen.queryByText(/older than the server/)).toBeNull();
  });

  it("shows a delivery claim outside the deliver stage without a link", () => {
    render(<Transcript items={buildTranscript([stored(1, { type: "delivery.finished", ok: true, branch: "feature/GH-12", pr_url: "https://github.com/acme/solar/pull/99" })])} />);
    expect(screen.getByTestId("delivery-claim").textContent).toContain("outside the deliver stage");
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByText(/pull\/99/)).toBeNull();
  });
});
