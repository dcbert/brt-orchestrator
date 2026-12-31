import { gateRoundsFromEvents } from "../pipeline/gates.ts";
import { describe, expect, it } from "vitest";
import { DECISION_CHECKS } from "@brt/protocol";
import type { FeedEvent } from "../feed/feed-event.ts";
import { stored } from "../testing/fixtures.ts";
import { buildTranscript, itemsOfAgent, summarizeToolInput, type TranscriptItem } from "./build.ts";

const kinds = (items: TranscriptItem[]) => items.map((i) => i.kind);

describe("buildTranscript", () => {
  it("pairs tool.started and tool.finished into one card", () => {
    const items = buildTranscript([
      stored(1, { type: "message.user", text: "count tests", source: "human" }),
      stored(2, { type: "tool.started", tool_use_id: "t1", name: "Bash", input: { command: "ls tests\nwc -l" } }),
      stored(3, { type: "message.assistant", text: "Checking." }),
      stored(4, { type: "tool.finished", tool_use_id: "t1", is_error: true, output: "boom", truncated: true }),
    ]);
    expect(kinds(items)).toEqual(["user", "tool", "assistant"]);
    expect(items[1]).toMatchObject({ name: "Bash", summary: "ls tests", status: "error", output: "boom", truncated: true });
  });

  it("shows a stop of a person, and no second one when a message takes it back", () => {
    const items = buildTranscript([stored(1, { type: "run.stop_requested" }), stored(2, { type: "run.stop_requested", taken_back: true })]);
    expect(kinds(items)).toEqual(["stop_requested", "stop_taken_back"]);
  });

  it("shows the answer of a person to an open decision", () => {
    const items = buildTranscript([stored(1, { type: "decision.answered", report: 1, entry: 0, decision: "The flag is --dry-run.", answer: "change", text: "Call it --check." })]);
    expect(items).toMatchObject([{ kind: "decision_answer", decision: "The flag is --dry-run.", answer: "change", text: "Call it --check." }]);
  });

  it("knows the events of the plan step", () => {
    const items = buildTranscript([
      stored(1, { type: "plan.requested", command_id: "r:plan:1", number: 1, attempt: 1 }),
      stored(2, { type: "plan.proposed", number: 1, hash: "h", problem: "no block", text: "t" }),
      stored(3, { type: "plan.decided", number: 1, hash: "h", decision: "without" }),
    ]);
    expect(items).toMatchObject([
      { kind: "plan", text: "The agent was asked for plan 1. It only reads.", toRead: false },
      { kind: "plan", text: "No plan that can be read came for plan 1.", toRead: true },
      { kind: "plan_decision", number: 1, decision: "without", answers: [] },
    ]);
  });

  it("sorts by cursor", () => {
    const items = buildTranscript([
      stored(5, { type: "message.assistant", text: "second" }),
      stored(2, { type: "message.assistant", text: "first" }),
    ]);
    expect(items.map((i) => (i.kind === "assistant" ? i.text : ""))).toEqual(["first", "second"]);
  });

  it("nests subagent events inside the agent block, also for nested subagents", () => {
    const items = buildTranscript([
      stored(1, { type: "tool.started", tool_use_id: "task1", name: "Task", input: { description: "scout" } }),
      stored(2, { type: "agent.started", agent_type: "repo-scout", parent_agent_id: null, tool_use_id: "task1", description: "Find usages" }, { agent_id: "a1" }),
      stored(3, { type: "tool.started", tool_use_id: "t2", name: "Grep", input: { pattern: "Run", path: "src" } }, { agent_id: "a1" }),
      stored(4, { type: "agent.started", agent_type: "helper", parent_agent_id: "a1" }, { agent_id: "a2" }),
      stored(5, { type: "message.assistant", text: "inner" }, { agent_id: "a2" }),
      stored(6, { type: "tool.finished", tool_use_id: "t2", is_error: false, output: "x", truncated: false }, { agent_id: "a1" }),
      stored(7, { type: "agent.ended", outcome: "completed", last_message: "done" }, { agent_id: "a1" }),
      stored(8, { type: "tool.finished", tool_use_id: "task1", is_error: false, output: "done", truncated: false }),
    ]);
    expect(kinds(items)).toEqual(["tool", "agent"]);
    const agent = items[1];
    if (agent?.kind !== "agent") throw new Error("expected agent");
    expect(agent).toMatchObject({ agentType: "repo-scout", description: "Find usages", status: "completed", lastMessage: "done" });
    expect(kinds(agent.items)).toEqual(["tool", "agent"]);
    expect(agent.items[0]).toMatchObject({ name: "Grep", summary: "Run in src", status: "ok" });
    const inner = agent.items[1];
    if (inner?.kind !== "agent") throw new Error("expected inner agent");
    expect(inner).toMatchObject({ agentType: "helper", status: "running" });
    expect(kinds(inner.items)).toEqual(["assistant"]);
  });

  it("creates a group for subagent events that arrive without agent.started", () => {
    const items = buildTranscript([stored(1, { type: "message.assistant", text: "hi" }, { agent_id: "a9" })]);
    expect(items[0]).toMatchObject({ kind: "agent", agentId: "a9", agentType: "subagent" });
  });

  it("keeps an unfinished tool running until the turn ends", () => {
    const start = stored(1, { type: "tool.started", tool_use_id: "t1", name: "Read", input: { file_path: "/w/a.ts" } });
    expect(buildTranscript([start])[0]).toMatchObject({ status: "running", summary: "/w/a.ts", output: undefined });

    const ended = buildTranscript([start, stored(2, { type: "turn.ended", outcome: "interrupted", num_turns: 2, usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.5 } })]);
    expect(ended[0]).toMatchObject({ status: "abandoned" });
    expect(ended[1]).toMatchObject({ kind: "turn", outcome: "interrupted", numTurns: 2, costUsd: 0.5 });
  });

  it("shows a policy denial on the matching tool card, whatever comes first", () => {
    const items = buildTranscript([
      stored(1, { type: "tool.started", tool_use_id: "e1", name: "Edit", input: { file_path: "a.ts", old_string: "a", new_string: "b" } }),
      stored(2, { type: "policy.denied", tool_use_id: "e1", name: "Edit", reason: "read-only session" }),
      stored(3, { type: "tool.finished", tool_use_id: "e1", is_error: true, output: "denied", truncated: false }),
      stored(4, { type: "policy.denied", tool_use_id: "w1", name: "WebFetch", reason: "no web access" }, { agent_id: "a1" }),
      stored(5, { type: "tool.started", tool_use_id: "w1", name: "WebFetch", input: { url: "https://x" } }, { agent_id: "a1" }),
      stored(6, { type: "policy.denied", name: "Bash", reason: "redirection" }),
    ]);
    expect(kinds(items)).toEqual(["tool", "agent", "denied"]);
    expect(items[0]).toMatchObject({ status: "denied", deniedReason: "read-only session", output: "denied", activity: "edit", input: { old_string: "a" } });
    const agent = items[1];
    if (agent?.kind !== "agent") throw new Error("expected agent");
    expect(agent.items).toHaveLength(1);
    expect(agent.items[0]).toMatchObject({ status: "denied", name: "WebFetch", summary: "https://x", activity: "web" });
    expect(items[2]).toEqual({ kind: "denied", key: "e6", name: "Bash", reason: "redirection" });
  });

  it("keeps a background subagent and its calls running after the turn ends", () => {
    const items = buildTranscript([
      stored(1, { type: "tool.started", tool_use_id: "m", name: "Bash", input: {} }),
      stored(2, { type: "agent.started", agent_type: "x", parent_agent_id: null }, { agent_id: "a1" }),
      stored(3, { type: "tool.started", tool_use_id: "t", name: "Grep", input: {} }, { agent_id: "a1" }),
      stored(4, { type: "turn.ended", outcome: "interrupted" }),
    ]);
    expect(items[0]).toMatchObject({ status: "abandoned" });
    expect(items[1]).toMatchObject({ status: "running", items: [{ status: "running" }] });
  });

  it("abandons the open calls of a subagent when it ends without their results", () => {
    const items = buildTranscript([
      stored(1, { type: "tool.started", tool_use_id: "call", name: "Agent", input: {} }),
      stored(2, { type: "agent.started", agent_type: "x", parent_agent_id: null, tool_use_id: "call" }, { agent_id: "a1" }),
      stored(3, { type: "tool.started", tool_use_id: "t", name: "Bash", input: {} }, { agent_id: "a1" }),
      stored(4, { type: "agent.started", agent_type: "y", parent_agent_id: null }, { agent_id: "a2" }),
      stored(5, { type: "tool.started", tool_use_id: "u", name: "Grep", input: {} }, { agent_id: "a2" }),
      stored(6, { type: "tool.finished", tool_use_id: "call", is_error: true, output: "rejected", truncated: false }),
      stored(7, { type: "agent.ended", outcome: "stopped" }, { agent_id: "a1" }),
    ]);
    expect(items[1]).toMatchObject({ status: "stopped", items: [{ status: "abandoned" }] });
    expect(items[2]).toMatchObject({ status: "running", items: [{ status: "running" }] });
  });

  it("finds the items of one agent", () => {
    const items = buildTranscript([
      stored(1, { type: "message.user", text: "go", source: "human" }),
      stored(2, { type: "agent.started", agent_type: "x", parent_agent_id: null }, { agent_id: "a1" }),
      stored(3, { type: "agent.started", agent_type: "y", parent_agent_id: "a1" }, { agent_id: "a2" }),
      stored(4, { type: "message.assistant", text: "deep" }, { agent_id: "a2" }),
    ]);
    expect(itemsOfAgent(items, null)).toBe(items);
    expect(itemsOfAgent(items, "a2")).toMatchObject([{ kind: "assistant", text: "deep" }]);
    expect(itemsOfAgent(items, "nope")).toBeNull();
  });

  it("shows an unknown event type as a placeholder instead of failing", () => {
    const unknown: FeedEvent = {
      cursor: 2,
      unknownType: "gate.finished",
      envelope: { ...stored(2, { type: "log", level: "info", message: "" }).envelope },
    };
    const items = buildTranscript([stored(1, { type: "log", level: "warn", message: "spool full" }), unknown]);
    expect(items).toEqual([
      { kind: "log", key: "e1", level: "warn", message: "spool full", origin: "runner" },
      { kind: "unknown", key: "e2", type: "gate.finished" },
    ]);
  });

  it("closes open tools and agents when the run reaches a final state without session.ended", () => {
    const items = buildTranscript([
      stored(1, { type: "tool.started", tool_use_id: "t1", name: "Read", input: {} }),
      stored(2, { type: "run.state_changed", state: "failed", reason: "machine m1 no longer has this session" }),
    ]);
    expect(items[0]).toMatchObject({ kind: "tool" });
    expect(JSON.stringify(items[0])).not.toContain('"running"');
    const stillOpen = buildTranscript([
      stored(1, { type: "tool.started", tool_use_id: "t1", name: "Read", input: {} }),
      stored(2, { type: "run.state_changed", state: "running" }),
    ]);
    expect(JSON.stringify(stillOpen[0])).not.toEqual(JSON.stringify(items[0]));
  });

  it("renders state changes and session lines, and skips usage updates", () => {
    const items = buildTranscript([
      stored(1, { type: "session.started", model: "opus", cwd: "/w", permission_mode: "dontAsk" }),
      stored(2, { type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } }),
      stored(3, { type: "run.state_changed", state: "to_evaluate" }),
      stored(4, { type: "session.ended", outcome: "stopped" }),
    ]);
    expect(kinds(items)).toEqual(["session", "state", "session_end"]);
  });
});

describe("buildTranscript: who wrote a line, refusals and delivery claims", () => {
  const server = { origin: "orchestrator" as const };
  const refusal = (count: number, last: string) =>
    stored(
      count,
      { type: "log", level: "warn", message: `${count} refused`, refused: { type: "gates.verdict", count, first_seq: 5, last_seq: 4 + count, first_at: "2026-12-13T10:00:00.000Z", last_at: last } },
      server,
    );

  it("names the origin of each log line, and reads a refusal count only from the server", () => {
    const copy = "runner event seq 7 was refused: a runner may not write gates.verdict";
    const forgedCount = { type: "gates.verdict", count: 99, first_seq: 1, last_seq: 99, first_at: "2026-12-13T10:00:00.000Z", last_at: "2026-12-13T10:00:00.000Z" };
    const items = buildTranscript([
      stored(1, { type: "log", level: "warn", message: copy }, server),
      stored(2, { type: "log", level: "warn", message: copy }),
      stored(3, { type: "log", level: "warn", message: "99 refused", refused: forgedCount }),
    ]);
    expect(items).toEqual([
      { kind: "log", key: "e1", level: "warn", message: copy, origin: "orchestrator" },
      { kind: "log", key: "e2", level: "warn", message: copy, origin: "runner" },
      { kind: "log", key: "e3", level: "warn", message: "99 refused", origin: "runner" },
    ]);
  });

  it("shows the refusals of one type once, at the first, with the latest count and time", () => {
    const items = buildTranscript([
      refusal(1, "2026-12-13T10:00:00.000Z"),
      refusal(10, "2026-12-13T10:00:01.000Z"),
      stored(20, { type: "message.assistant", text: "between" }),
      refusal(1234, "2026-12-13T10:00:09.000Z"),
      stored(1235, { type: "log", level: "warn", message: "1 refused", refused: { type: "stage.started", count: 1, first_seq: 2000, last_seq: 2000, first_at: "2026-12-13T10:00:10.000Z", last_at: "2026-12-13T10:00:10.000Z" } }, server),
    ]);
    expect(items).toEqual([
      { kind: "refusal", key: "e1", type: "gates.verdict", count: 1234, firstAt: "2026-12-13T10:00:00.000Z", lastAt: "2026-12-13T10:00:09.000Z" },
      { kind: "assistant", key: "e20", text: "between", ts: "2026-12-13T10:00:01.000Z" },
      { kind: "refusal", key: "e1235", type: "stage.started", count: 1, firstAt: "2026-12-13T10:00:10.000Z", lastAt: "2026-12-13T10:00:10.000Z" },
    ]);
  });

  it("shows a delivery only inside the deliver stage of the server", () => {
    const delivered = { type: "delivery.finished", ok: true, branch: "feature/GH-12", pr_url: "https://github.com/acme/solar/pull/99" } as const;
    const items = buildTranscript([
      stored(1, { type: "stage.started", stage: "evaluate" }, server),
      stored(2, delivered),
      stored(5, { type: "stage.started", stage: "deliver" }, server),
      stored(6, delivered),
      stored(7, { type: "stage.ended", stage: "deliver", outcome: "passed" }, server),
      stored(8, delivered),
    ]);
    expect(items.map((i) => i.kind)).toEqual(["stage", "delivery_claim", "stage", "delivery", "stage", "delivery_claim"]);
    expect(JSON.stringify(items.filter((i) => i.kind === "delivery_claim"))).not.toContain("pull/99");
  });

  it("shows the first result of the last delivery command also when it comes late, and says so", () => {
    const delivered = (attempt: number) => ({ type: "delivery.finished", ok: true, branch: "feature/GH-12", pr_url: `https://github.com/acme/solar/pull/${attempt}`, command_id: `r1:deliver:${attempt}` }) as const;
    const late = (...events: ReturnType<typeof delivered>[]) => {
      const list = [
        stored(1, { type: "stage.started", stage: "deliver" }, server),
        stored(2, { type: "stage.ended", stage: "deliver", outcome: "failed" }, server),
        stored(3, { type: "stage.started", stage: "deliver" }, server),
        stored(4, { type: "stage.ended", stage: "deliver", outcome: "failed" }, server),
        ...events.map((event, i) => stored(5 + i, event)),
      ];
      for (const item of list) item.envelope.run_id = "r1";
      return buildTranscript(list).slice(4);
    };
    expect(late(delivered(1), delivered(2), delivered(2))).toMatchObject([{ kind: "delivery_claim" }, { kind: "delivery", prUrl: "https://github.com/acme/solar/pull/2", late: true }, { kind: "delivery_claim" }]);
  });

  it("counts the delivery commands on above the last one that the runner says it has seen", () => {
    const list = [
      stored(1, { type: "stage.started", stage: "deliver" }, server),
      stored(2, { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_step: "push", error: "seen", last_attempt: 4, command_id: "r1:deliver:1" }),
      stored(3, { type: "stage.ended", stage: "deliver", outcome: "failed" }, server),
      stored(4, { type: "stage.started", stage: "deliver" }, server),
      stored(5, { type: "stage.ended", stage: "deliver", outcome: "failed" }, server),
      ...[2, 5].map((n) => stored(4 + n, { type: "delivery.finished", ok: true, branch: "feature/GH-12", command_id: `r1:deliver:${n}` })),
    ];
    for (const item of list) item.envelope.run_id = "r1";
    expect(buildTranscript(list).find((item) => item.kind === "delivery")).toMatchObject({ ok: false, failedStep: undefined });
    expect(buildTranscript(list).slice(5)).toMatchObject([{ kind: "delivery_claim" }, { kind: "delivery", ok: true, late: true }]);
  });

  it("shows a merge result of the runner as a claim the server did not count, with no forge text", () => {
    const items = buildTranscript([
      stored(1, { type: "stage.started", stage: "deliver" }, server),
      stored(2, { type: "merge.finished", kind: "delivery", state: "refused", repos: [{ repo: "acme/solar", commit_sha: "a".repeat(40), state: "refused", code: "forge_refused", error: "<b>merged</b>" }] }),
    ]);
    expect(items).toEqual([expect.objectContaining({ kind: "stage" }), { kind: "merge_claim", key: "e2", state: "refused", late: false }]);
  });

  it("shows the answers the server waited for once each, and any other one as not counted", () => {
    const sha = "a".repeat(40);
    const ask = (n: number, id: string, attempt: number): FeedEvent =>
      stored(n, { type: "merge.requested", command_id: id, kind: "delivery", attempt, repos: [{ repo: "acme/solar", branch: "feature/GH-1", commit_sha: sha, base_sha: "b".repeat(40), method: "merge", require_protection: false, limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] } }] }, server);
    const answer = (n: number, id: string, state: string, code?: string, repo = "acme/solar"): FeedEvent =>
      stored(n, { type: "merge.finished", command_id: id, kind: "delivery", state, repos: [{ repo, commit_sha: sha, state, ...(code ? { code } : {}) }] });
    const items = buildTranscript([
      stored(1, { type: "run.state_changed", state: "merging" }, server),
      ask(2, "c1", 1),
      answer(3, "c1", "waiting", "checks_pending"),
      ask(4, "c2", 2),
      answer(5, "c2", "waiting", "checks_pending"),
      ask(6, "c3", 3),
      answer(7, "c2", "merged"),
      answer(8, "c3", "merged", undefined, "evil/other"),
      answer(9, "c3", "merged"),
      stored(10, { type: "run.state_changed", state: "delivered" }, server),
      answer(11, "c3", "merged"),
    ]);
    expect(items.filter((i) => i.kind.startsWith("merge"))).toEqual([
      { kind: "merge_requested", key: "e2" },
      { kind: "merge_result", key: "e3", state: "waiting", code: "checks_pending" },
      { kind: "merge_claim", key: "e7", state: "merged", late: true },
      { kind: "merge_claim", key: "e8", state: "merged", late: true },
      { kind: "merge_result", key: "e9", state: "merged", code: undefined },
      { kind: "merge_claim", key: "e11", state: "merged", late: true },
    ]);
  });

  it("shows the first answer to the last command also after a stop or new work, as late, and no older one", () => {
    const sha = "a".repeat(40);
    const ask = (n: number, id: string): FeedEvent =>
      stored(n, { type: "merge.requested", command_id: id, kind: "delivery", attempt: 1, repos: [{ repo: "acme/solar", branch: "feature/GH-1", commit_sha: sha, base_sha: "b".repeat(40), method: "merge", require_protection: false, limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] } }] }, server);
    const answer = (n: number, id: string): FeedEvent => stored(n, { type: "merge.finished", command_id: id, kind: "delivery", state: "merged", repos: [{ repo: "acme/solar", commit_sha: sha, state: "merged" }] });
    const items = buildTranscript([
      stored(1, { type: "run.state_changed", state: "merging" }, server),
      ask(2, "c1"),
      ask(3, "c2"),
      stored(4, { type: "run.state_changed", state: "needs_attention" }, server),
      stored(5, { type: "run.state_changed", state: "merging" }, server),
      ask(6, "c3"),
      answer(7, "c1"),
      answer(8, "c2"),
      answer(9, "c2"),
      answer(10, "c3"),
    ]);
    expect(items.flatMap((i) => (i.kind === "merge_result" || i.kind === "merge_claim" ? [[i.key, i.kind, i.late]] : []))).toEqual([
      ["e7", "merge_claim", true],
      ["e8", "merge_result", true],
      ["e9", "merge_claim", true],
      ["e10", "merge_result", undefined],
    ]);
  });

  it("tells what happened to each repo of a workspace run, and counts no answer that leaves one out", () => {
    const [a, b] = ["a".repeat(40), "b".repeat(40)] as const;
    const limits = { max_changed_lines: 400, max_files: 15, protected_paths: [] };
    const target = (repo: string, commit_sha: string) => ({ repo, branch: "feature/GH-1", commit_sha, base_sha: "c".repeat(40), method: "merge" as const, require_protection: false, limits });
    const answer = (n: number, repos: { repo: string; commit_sha: string; state: string; code?: string }[]) => stored(n, { type: "merge.finished", command_id: "c1", kind: "delivery", state: "refused", repos });
    const items = buildTranscript([
      stored(1, { type: "run.state_changed", state: "merging" }, server),
      stored(2, { type: "merge.requested", command_id: "c1", kind: "delivery", attempt: 1, repos: [target("acme/api", a), target("acme/web", b)] }, server),
      answer(3, [{ repo: "acme/api", commit_sha: a, state: "merged" }]),
      answer(4, [{ repo: "acme/web", commit_sha: b, state: "refused", code: "base_moved" }, { repo: "acme/api", commit_sha: a, state: "merged" }]),
    ]);
    expect(items.filter((i) => i.kind.startsWith("merge"))).toEqual([
      { kind: "merge_requested", key: "e2", repos: 2 },
      { kind: "merge_claim", key: "e3", state: "refused", late: true },
      { kind: "merge_result", key: "e4-0", state: "merged", code: undefined, repo: "acme/api", forge: undefined },
      { kind: "merge_result", key: "e4-1", state: "refused", code: "base_moved", repo: "acme/web", forge: undefined },
    ]);
  });
});

describe("the revert of an automatic delivery", () => {
  const server = { origin: "orchestrator" as const };
  const branch = "chore/GH-1-revert-ccccccc";
  const sha = "a".repeat(40);
  const target = { repo: "acme/solar", branch, commit_sha: sha, base_sha: "b".repeat(40), method: "merge" as const, require_protection: false, limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] } };
  const asked = stored(1, { type: "revert.requested", command_id: "v1", attempt: 1, actor: { login: "0123abcd", name: "Dana" }, project: { forge: "github", host: "github.com", path: "acme/solar" }, merge_commit: "c".repeat(40), delivered_commit: "d".repeat(40), branch, title: "t", settings_line: 0 }, server);
  const texts = (events: FeedEvent[]) => buildTranscript(events).map((i) => (i.kind === "revert" ? `${i.text}${i.detail === undefined ? "" : ` ${i.detail}`}` : i.kind));

  it("of two repos of one run keep their own answers", () => {
    const of = (n: number, repo: string, id: string) => stored(n, { ...(asked as { envelope: { event: object } }).envelope.event, command_id: id, repo, project: { forge: "github", host: "github.com", path: `acme/${repo}` } } as never, server);
    const ask = (n: number, id: string, repo: string) => stored(n, { type: "merge.requested", command_id: id, kind: "revert", attempt: 1, repos: [{ ...target, repo: `acme/${repo}` }] }, server);
    const answer = (n: number, id: string, repo: string, state: string) => stored(n, { type: "merge.finished", command_id: id, kind: "revert", state, repos: [{ repo: `acme/${repo}`, commit_sha: sha, state }] });
    expect(texts([of(1, "api", "v1"), of(2, "web", "v2"), stored(3, { type: "revert.finished", command_id: "v1", ok: true, branch, commit_sha: sha }), ask(4, "m1", "api"), ask(5, "m2", "web"), answer(6, "m1", "api", "merged"), answer(7, "m2", "web", "refused")]).slice(2)).toEqual([
      "Repo api: The runner opened the revert pull request. The delivery is still on the default branch.",
      "Repo api: The server asked the runner to merge the revert.",
      "Repo web: The server asked the runner to merge the revert.",
      "Repo api: The runner reported that the revert is merged.",
      expect.stringMatching(/^Repo web: The runner did not merge the revert/),
    ]);
  });

  it("is told apart from the merge of the delivery, with one line for each new answer", () => {
    const ask = (n: number, id: string) => stored(n, { type: "merge.requested", command_id: id, kind: "revert", attempt: 1, repos: [target] }, server);
    const answer = (n: number, id: string, state: string, code?: string) => stored(n, { type: "merge.finished", command_id: id, kind: "revert", state, repos: [{ repo: "acme/solar", commit_sha: sha, state, ...(code ? { code } : {}) }] });
    expect(
      texts([asked, stored(2, { type: "revert.finished", command_id: "v1", ok: true, branch, commit_sha: sha, pr_url: "javascript:alert(1)" }), ask(3, "m1"), answer(4, "m1", "waiting", "checks_pending"), ask(5, "m2"), answer(6, "m2", "waiting", "checks_pending"), ask(7, "m3"), answer(8, "m3", "merged")]),
    ).toEqual([
      expect.stringContaining("A person asked to revert this delivery"),
      "The runner opened the revert pull request. The delivery is still on the default branch.",
      "The server asked the runner to merge the revert.",
      expect.stringContaining("The revert is not merged yet"),
      "The runner reported that the revert is merged.",
    ]);
  });

  it("says who merged or closed it on the forge, and that it is open when the runner failed after it", () => {
    const ask = stored(3, { type: "merge.requested", command_id: "m1", kind: "revert", attempt: 1, repos: [target] }, server);
    const made = stored(2, { type: "revert.finished", command_id: "v1", ok: true, branch, commit_sha: sha });
    const refused = (change_request: string) => stored(4, { type: "merge.finished", command_id: "m1", kind: "revert", state: "refused", repos: [{ repo: "acme/solar", commit_sha: sha, state: "refused", code: "not_open", change_request }] });
    expect(texts([asked, made, ask, refused("merged")]).at(-1)).toBe("The runner did not merge the revert: it was merged on the forge already.");
    expect(texts([asked, made, ask, refused("closed")]).at(-1)).toBe("The runner did not merge the revert: it was closed on the forge without a merge.");
    expect(texts([asked, stored(2, { type: "revert.finished", command_id: "v1", ok: false, branch, failed_step: "record", error: "ENOSPC", pr_url: "https://github.com/acme/solar/pull/8" })]).at(-1)).toBe("The runner opened the revert pull request and then failed: ENOSPC");
  });

  it("shows a failure and a stop with their reason, and an answer nobody waited for as not counted", () => {
    expect(texts([asked, stored(2, { type: "revert.finished", command_id: "v1", ok: false, branch, failed_step: "revert", error: "conflict" }), stored(3, { type: "revert.held", command_id: "v1", reason: "stopped" }, server)]).slice(1)).toEqual([
      "The runner did not make the revert (reverting the merge commit): conflict",
      "The server does not merge the revert automatically: stopped",
    ]);
    expect(texts([stored(1, { type: "revert.finished", command_id: "v1", ok: true, branch })])).toEqual([expect.stringContaining("did not count it")]);
  });
});

describe("a base merge", () => {
  const server = { origin: "orchestrator" as const };
  const target = { repo: "acme/solar", branch: "feature/GH-1", commit_sha: "a".repeat(40), from_base_sha: "b".repeat(40), base_sha: "c".repeat(40) };
  const ask = (n: number, id: string): FeedEvent =>
    stored(n, { type: "base_merge.requested", command_id: id, attempt: 1, ...target, carry: { limits: { max_changed_lines: 1, max_files: 1, protected_paths: [] }, method: "merge", settings_line: 0, projects: [] } }, server);
  const answer = (n: number, id: string, over: object): FeedEvent => stored(n, { type: "base.merged", command_id: id, commit_sha: target.commit_sha, from_base_sha: target.from_base_sha, base_sha: target.base_sha, ...over } as never);

  it("shows the request and the first answer, and any other answer as not counted", () => {
    const items = buildTranscript([ask(1, "c1"), answer(2, "c1", { ok: true, merge_commit_sha: "d".repeat(40) }), answer(3, "c1", { ok: false, code: "conflict" })]);
    expect(items).toEqual([
      { kind: "base_merge_requested", key: "e1", base: target.base_sha },
      { kind: "base_merge_result", key: "e2", ok: true, code: undefined, commit: "d".repeat(40), counted: true },
      { kind: "base_merge_result", key: "e3", ok: false, code: "conflict", commit: undefined, counted: false },
    ]);
  });

  it("starts the baseline of the gates again", () => {
    const gate = (n: number, status: string): FeedEvent => stored(n, { type: "gate.finished", gate_id: "test", round: 0, required: true, status, exit_code: 0, duration_ms: 1, output_tail: "" } as never);
    const events = [gate(1, "failed"), ask(2, "c1"), answer(3, "c1", { ok: true })];
    expect(gateRoundsFromEvents(events).baseline).toBeUndefined();
    expect(gateRoundsFromEvents([...events, gate(4, "passed")]).baseline?.results).toMatchObject([{ status: "passed" }]);
    expect(gateRoundsFromEvents([gate(1, "failed"), ask(2, "c1"), answer(3, "c1", { ok: false, code: "conflict" })]).baseline?.results).toHaveLength(1);
  });
});

describe("summarizeToolInput", () => {
  it.each([
    ["Bash", { command: "npm test" }, "npm test"],
    ["Read", { file_path: "/a/b.ts" }, "/a/b.ts"],
    ["Grep", { pattern: "foo" }, "foo"],
    ["WebFetch", { url: "https://x" }, "https://x"],
    ["Custom", { other: 1, name: "n" }, "n"],
    ["Custom", null, ""],
  ])("%s", (name, input, expected) => {
    expect(summarizeToolInput(name, input)).toBe(expected);
  });
});

describe("buildTranscript of a ticket run", () => {
  const impl = { session_id: "s-impl" };
  const rev = { session_id: "s-rev" };
  const orch = { session_id: null, origin: "orchestrator" as const };

  it("puts a header on each session and marks the return to the implement session", () => {
    const items = buildTranscript([
      stored(1, { type: "ticket.fetched", repo: "o/solar", number: 12, title: "Add a csv flag", body: "", labels: [], ticket_key: "GH" }, { session_id: null }),
      stored(2, { type: "stage.started", stage: "implement" }, orch),
      stored(3, { type: "session.started", model: "opus", cwd: "/w", permission_mode: "dontAsk", stage: "implement" }, impl),
      stored(4, { type: "message.assistant", text: "done" }, impl),
      stored(5, { type: "turn.ended", outcome: "success" }, impl),
      stored(6, { type: "report.parsed", report: { summary: "Added the flag", open_decisions: ["Used commas"] } }, orch),
      stored(7, { type: "session.started", model: "opus", cwd: "/w", permission_mode: "plan", stage: "review", read_only: true }, rev),
      stored(8, { type: "message.assistant", text: "one blocker" }, rev),
      stored(9, { type: "session.ended", outcome: "closed" }, rev),
      stored(10, { type: "review.parsed", blockers: [{ severity: "blocker", title: "No test", detail: "" }] }, orch),
      stored(11, { type: "message.user", text: "Fix the blocker", source: "orchestrator" }, impl),
      stored(12, { type: "message.assistant", text: "fixed" }, impl),
    ]);
    expect(kinds(items)).toEqual(["ticket", "stage", "session", "assistant", "turn", "report", "session", "assistant", "session_end", "review", "session_resume", "user", "assistant"]);
    expect(items[2]).toMatchObject({ kind: "session", stage: "implement", readOnly: false });
    expect(items[6]).toMatchObject({ kind: "session", stage: "review", readOnly: true });
    expect(items[10]).toMatchObject({ kind: "session_resume", stage: "implement" });
  });

  it("turns pipeline events into items", () => {
    const items = buildTranscript([
      stored(1, { type: "setup.finished", cmd: "npm ci", ok: true, exit_code: 0, duration_ms: 9000, output_tail: "" }, { session_id: null }),
      stored(2, { type: "gate.started", gate_id: "tests", round: 0 }, { session_id: null }),
      stored(3, { type: "gate.finished", gate_id: "tests", round: 0, required: true, status: "passed", exit_code: 0, duration_ms: 10, output_tail: "" }, { session_id: null }),
      stored(4, { type: "gates.finished", round: 0, configured: true }, { session_id: null }),
      stored(5, { type: "gates.finished", round: 1, configured: false }, { session_id: null }),
      stored(6, { type: "gates.verdict", round: 1, passed: true, verdicts: [] }, orch),
      stored(7, { type: "diff.captured", round: 1, base_sha: "abc", files: [], patch: "", truncated: false }, { session_id: null }),
      stored(8, { type: "evaluation.recorded", decision: "approve", override: true }, orch),
      stored(8.5, { type: "stage.started", stage: "deliver" }, orch),
      stored(9, { type: "delivery.finished", ok: true, branch: "feature/GH-12", pr_url: "https://x/pull/3" }, { session_id: null }),
      stored(10, { type: "stage.ended", stage: "deliver", outcome: "passed" }, orch),
      stored(11, { type: "ticket.commented", ok: false, tracker: "jira", ticket: "PROJ-12", pr_urls: ["https://x/pull/3"], error: "twg is not logged in" }, { session_id: null }),
      stored(12, { type: "cost_limit.changed", from: 1, to: 3, spent: 1.2 }, orch),
      stored(13, { type: "memory.served", stage: "implement", via: "prompt", node_ids: ["mem_aaaaaaaaaaaaaaaaaaaa", "mem_bbbbbbbbbbbbbbbbbbbb"], chars: 200 }, orch),
      stored(14, { type: "memory.served", stage: "fix", via: "tool", node_ids: ["mem_aaaaaaaaaaaaaaaaaaaa"], chars: 90, query: "retry queue" }, orch),
    ]);
    expect(kinds(items)).toEqual(["setup", "gate", "no_gates", "verdict", "diff", "evaluation", "stage", "delivery", "stage", "ticket_comment", "cost_limit", "memory_served", "memory_served"]);
    expect(items[11]).toEqual({ kind: "memory_served", key: expect.any(String), stage: "implement", count: 2 });
    expect(items[12]).toEqual({ kind: "memory_served", key: expect.any(String), stage: "fix", count: 1, asked: { query: "retry queue" } });
    expect(items[5]).toMatchObject({ decision: "approve", override: true });
    // No claim of the prepare stage: the server cannot check the link, so it is the runner's unchecked link.
    expect(items[7]).toMatchObject({ ok: true, prUrl: "https://x/pull/3", refusedUrl: undefined });
    expect(items[9]).toEqual({ kind: "ticket_comment", key: expect.any(String), ok: false, ticket: "PROJ-12", url: undefined, error: "twg is not logged in", forge: undefined });
    expect(items[10]).toMatchObject({ kind: "cost_limit", from: 1, to: 3, spent: 1.2 });
  });

  it("keeps a delivery link only when it is a change request of the run's own project", () => {
    const runner = { session_id: null };
    const orch = { origin: "orchestrator" as const };
    const delivered = (url: string) =>
      buildTranscript([
        stored(1, { type: "stage.started", stage: "prepare" }, orch),
        stored(2, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "", labels: [], ticket_key: "GH" }, runner),
        stored(3, { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "b", fetched: true, branch: "feature/GH-12", repo_remote: { alias: "solar", forge: "github", project: "acme/solar", origin: "git@github.com:acme/solar.git" } }, runner),
        stored(4, { type: "stage.started", stage: "deliver" }, orch),
        stored(5, { type: "delivery.finished", ok: true, branch: "feature/GH-12", pr_url: url }, runner),
      ]).find((i) => i.kind === "delivery");
    expect(delivered("https://github.com/acme/solar/pull/9")).toMatchObject({ prUrl: "https://github.com/acme/solar/pull/9", refusedUrl: undefined });
    expect(delivered("https://evil.example/acme/solar/pull/9")).toMatchObject({ prUrl: undefined, refusedUrl: "https://evil.example/acme/solar/pull/9" });
    expect(delivered("https://github.com/other/repo/pull/9")).toMatchObject({ prUrl: undefined, refusedUrl: "https://github.com/other/repo/pull/9" });
  });

  it("decides a delivery link by the first claim of the prepare stage or the bound project, never by a later claim", () => {
    const runner = { session_id: null };
    const orch = { origin: "orchestrator" as const };
    const fetched = (cursor: number, repo: string) => stored(cursor, { type: "ticket.fetched", repo, number: 12, title: "t", body: "", labels: [], ticket_key: "GH" }, runner);
    const prepared = (cursor: number, project: string) =>
      stored(cursor, { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "b", fetched: true, repo_remote: { alias: "solar", forge: "github", project, origin: `git@github.com:${project}.git` } }, runner);
    const deliver = (cursor: number, url: string) => [stored(cursor, { type: "stage.started", stage: "deliver" }, orch), stored(cursor + 1, { type: "delivery.finished", ok: true, branch: "b", pr_url: url }, runner)];
    const link = (events: FeedEvent[]) => buildTranscript(events).find((i) => i.kind === "delivery");
    const honest = [stored(1, { type: "stage.started", stage: "prepare" }, orch), fetched(2, "acme/solar"), prepared(3, "acme/solar"), stored(4, { type: "stage.ended", stage: "prepare", outcome: "passed" }, orch)];
    // A late claim of another project changes nothing.
    const late = [...honest, fetched(5, "evil/repo"), prepared(6, "evil/repo")];
    expect(link([...late, ...deliver(7, "https://github.com/evil/repo/pull/1")])).toMatchObject({ prUrl: undefined });
    expect(link([...late, ...deliver(7, "https://github.com/acme/solar/pull/1")])).toMatchObject({ prUrl: "https://github.com/acme/solar/pull/1" });
    // Claims made only after the prepare stage give nothing to check against: the link is the runner's unchecked one,
    // as on the server, and never said to be outside the project.
    const after = [stored(1, { type: "stage.started", stage: "prepare" }, orch), stored(2, { type: "stage.ended", stage: "prepare", outcome: "passed" }, orch), fetched(3, "acme/solar"), prepared(4, "evil/repo")];
    expect(link([...after, ...deliver(7, "https://github.com/acme/solar/pull/1")])).toMatchObject({ prUrl: "https://github.com/acme/solar/pull/1", refusedUrl: undefined });
    expect(link([...after, ...deliver(7, "javascript:alert(1)")])).toMatchObject({ prUrl: undefined, refusedUrl: undefined });
    // The bound project of the server's decision wins over the runner's claim.
    const bound = stored(5, { type: "delivery.decided", mode: "person", shadow: true, version: 3, checks: [], policy: { levels: [{ level: "repo", name: "solar", stored: true, enabled: true, bound: false, allowed: false, bound_project: "github.com/acme/real" }], login_required: true, setting_readable: true, limits: [], builtin_protected_paths: [] } }, orch);
    expect(link([...honest, bound, ...deliver(7, "https://github.com/acme/solar/pull/1")])).toMatchObject({ prUrl: undefined });
    expect(link([...honest, bound, ...deliver(7, "https://github.com/acme/real/pull/1")])).toMatchObject({ prUrl: "https://github.com/acme/real/pull/1" });
    // A runner may not write delivery.decided: its copy binds nothing.
    const forged = { ...bound, envelope: { ...bound.envelope, origin: "runner" as const } };
    expect(link([...honest, forged, ...deliver(7, "https://github.com/acme/solar/pull/1")])).toMatchObject({ prUrl: "https://github.com/acme/solar/pull/1" });
    expect(link([...honest, forged, ...deliver(7, "https://github.com/acme/real/pull/1")])).toMatchObject({ prUrl: undefined });
  });

  it("checks a link of a runner that reported no origin for the project and the form only, as the server does", () => {
    const runner = { session_id: null };
    const orch = { origin: "orchestrator" as const };
    const link = (url: string) =>
      buildTranscript([
        stored(1, { type: "stage.started", stage: "prepare" }, orch),
        stored(2, { type: "ticket.fetched", repo: "group/solar", number: 12, title: "t", body: "", labels: [], ticket_key: "GH" }, runner),
        stored(3, { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "b", fetched: true, forge: "gitlab" }, runner),
        stored(4, { type: "stage.started", stage: "deliver" }, orch),
        stored(5, { type: "delivery.finished", ok: true, branch: "b", pr_url: url }, runner),
      ]).find((i) => i.kind === "delivery");
    expect(link("https://git.example.com/group/solar/-/merge_requests/4")).toMatchObject({ prUrl: "https://git.example.com/group/solar/-/merge_requests/4" });
    expect(link("https://git.example.com/group/other/-/merge_requests/4")).toMatchObject({ prUrl: undefined });
  });

  it("keeps the runner's link unchecked, never refused, on a forge whose change request form the server does not know", () => {
    const runner = { session_id: null };
    const orch = { origin: "orchestrator" as const };
    const item = buildTranscript([
      stored(1, { type: "stage.started", stage: "prepare" }, orch),
      stored(2, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "", labels: [], ticket_key: "GH" }, runner),
      stored(3, { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "b", fetched: true, forge: "forgejo" }, runner),
      stored(4, { type: "stage.started", stage: "deliver" }, orch),
      stored(5, { type: "delivery.finished", ok: true, branch: "b", pr_url: "https://code.example/acme/solar/pulls/4" }, runner),
    ]).find((i) => i.kind === "delivery");
    expect(item).toMatchObject({ prUrl: "https://code.example/acme/solar/pulls/4", refusedUrl: undefined });
  });

  it("refuses a foreign link of a bound repo whose runner names a forge with an unknown change request form, as the server does", () => {
    const runner = { session_id: null };
    const orch = { origin: "orchestrator" as const };
    const item = buildTranscript([
      stored(1, { type: "stage.started", stage: "prepare" }, orch),
      stored(2, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "", labels: [], ticket_key: "GH" }, runner),
      stored(3, { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "b", fetched: true, forge: "forgejo", repo_remote: { alias: "solar", forge: "github", project: "acme/solar", origin: "git@github.com:acme/solar.git" } }, runner),
      stored(4, { type: "delivery.decided", mode: "person", shadow: true, version: 3, checks: [], policy: { levels: [{ level: "repo", name: "solar", stored: true, enabled: true, bound: true, allowed: true, bound_project: "github.com/acme/solar" }], login_required: true, setting_readable: true, limits: [], builtin_protected_paths: [] } }, orch),
      stored(5, { type: "stage.started", stage: "deliver" }, orch),
      stored(6, { type: "delivery.finished", ok: true, branch: "b", pr_url: "https://evil.example/phish/pull/1" }, runner),
    ]).find((i) => i.kind === "delivery");
    expect(item).toMatchObject({ prUrl: undefined, refusedUrl: "https://evil.example/phish/pull/1" });
  });

  it("checks the link of each repo of a workspace run against that repo's project", () => {
    const runner = { session_id: null };
    const orch = { origin: "orchestrator" as const };
    const repo = (name: string) => ({ repo: name, project: `acme/${name}`, path: `/w/${name}`, base_ref: "main", base_sha: "b", fetched: true });
    const links = buildTranscript([
      stored(1, { type: "stage.started", stage: "prepare" }, orch),
      stored(2, { type: "workspace.prepared", path: "/w", repo: "work", base_ref: "main", base_sha: "b", fetched: true, repos: [repo("api"), repo("web")] }, runner),
      stored(3, { type: "stage.started", stage: "deliver" }, orch),
      stored(4, { type: "delivery.finished", repo: "api", ok: true, branch: "b", pr_url: "https://github.com/acme/web/pull/2" }, runner),
      stored(5, { type: "delivery.finished", repo: "web", ok: true, branch: "b", pr_url: "https://github.com/acme/web/pull/2" }, runner),
      stored(6, { type: "delivery.finished", repo: "other", ok: true, branch: "b", pr_url: "https://github.com/acme/web/pull/2" }, runner),
    ]).flatMap((i) => (i.kind === "delivery" ? [i.prUrl ?? null] : []));
    expect(links).toEqual([null, "https://github.com/acme/web/pull/2", null]);
  });

  it("shows the server's delivery decision as a line, not as an unknown type", () => {
    const checks = DECISION_CHECKS.map((id) => ({ id, ok: true, reasons: [] }));
    const items = buildTranscript([
      stored(1, { type: "delivery.decided", mode: "person", shadow: true, version: 2, checks: [{ id: "setting", ok: false, reasons: [] }] }, { origin: "orchestrator" }),
      stored(2, { type: "delivery.decided", mode: "auto", shadow: true, version: 2, checks }, { origin: "orchestrator" }),
    ]);
    expect(items.map((i) => (i.kind === "delivery_decided" ? i.wouldQualify : i.kind))).toEqual([false, true]);
  });

  it("gives the delivery and the ticket comment the forge of the workspace", () => {
    const runner = { session_id: null };
    const items = buildTranscript([
      stored(1, { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "b", fetched: true, branch: "feature/PROJ-1", forge: "gitlab" }, runner),
      stored(1.5, { type: "stage.started", stage: "deliver" }, { origin: "orchestrator" }),
      stored(2, { type: "delivery.finished", ok: true, branch: "feature/PROJ-1", pr_url: "https://gl/g/p/-/merge_requests/3" }, runner),
      stored(3, { type: "ticket.commented", ok: true, tracker: "jira", ticket: "PROJ-1", pr_urls: ["https://gl/g/p/-/merge_requests/3"] }, runner),
    ]);
    expect(items.filter((i) => i.kind === "delivery" || i.kind === "ticket_comment").map((i) => ("forge" in i ? i.forge : null))).toEqual(["gitlab", "gitlab"]);
  });

  it("adds no resume marker in a prompt run", () => {
    const items = buildTranscript([
      stored(1, { type: "message.user", text: "hi", source: "human" }),
      stored(2, { type: "message.assistant", text: "hello" }),
    ]);
    expect(kinds(items)).toEqual(["user", "assistant"]);
  });

  it("shows the last assistant text of a hook-watched turn, and never twice when the session sent it", () => {
    const hooks = buildTranscript([
      stored(1, { type: "message.user", text: "why does it hang", source: "human" }),
      stored(2, { type: "tool.started", tool_use_id: "t1", name: "Bash", input: { command: "pytest" } }),
      stored(3, { type: "tool.finished", tool_use_id: "t1", is_error: false, output: "ok", truncated: false }),
      stored(4, { type: "turn.ended", outcome: "success", summary: "The timeout was 30 s." }),
    ]);
    expect(kinds(hooks)).toEqual(["user", "tool", "assistant", "turn"]);
    expect(hooks[2]).toMatchObject({ kind: "assistant", text: "The timeout was 30 s." });

    const sdk = buildTranscript([
      stored(1, { type: "message.user", text: "hi", source: "human" }),
      stored(2, { type: "message.assistant", text: "Hello." }),
      stored(3, { type: "turn.ended", outcome: "success", summary: "Hello." }),
      stored(4, { type: "message.user", text: "again", source: "human" }),
      stored(5, { type: "turn.ended", outcome: "error", summary: "boom" }),
    ]);
    expect(kinds(sdk)).toEqual(["user", "assistant", "turn", "user", "turn"]);
  });

  it("gives each call its time, names the repo of a captured change, warns of missing gates once and counts the reports", () => {
    const at = (cursor: number, ts: string, event: Parameters<typeof stored>[1]) => {
      const e = stored(cursor, event);
      return { ...e, envelope: { ...e.envelope, ts } };
    };
    const report = { summary: "done", commit_subject: "x", open_decisions: [] };
    const items = buildTranscript([
      at(1, "2026-12-13T10:00:01.000Z", { type: "tool.started", tool_use_id: "t1", name: "Bash", input: { command: "ls" } }),
      at(2, "2026-12-13T10:00:03.500Z", { type: "tool.finished", tool_use_id: "t1", is_error: false, output: "ok", truncated: false }),
      stored(3, { type: "tool.started", tool_use_id: "t2", name: "Bash", input: { command: "sleep 9" } }),
      stored(4, { type: "diff.captured", repo: "web", round: 1, base_sha: "abc", files: [], patch: "", truncated: false }),
      stored(5, { type: "gates.finished", round: 0, configured: false }),
      stored(6, { type: "gates.finished", round: 1, configured: false }),
      stored(7, { type: "report.parsed", report }),
      stored(8, { type: "report.parsed", report }),
    ]);
    expect(items[0]).toMatchObject({ kind: "tool", durationMs: 2500 });
    expect(items[1]).toMatchObject({ kind: "tool", status: "running", durationMs: undefined });
    expect(items.find((i) => i.kind === "diff")).toMatchObject({ repo: "web", round: 1 });
    expect(items.filter((i) => i.kind === "no_gates")).toHaveLength(1);
    expect(items.filter((i) => i.kind === "report").map((i) => (i.kind === "report" ? i.revision : 0))).toEqual([1, 2]);
  });

  it("marks a delivery that the runner stopped, and only that one", () => {
    const failed = { type: "delivery.finished", ok: false, branch: "b", failed_step: "push", error: "x" } as const;
    const items = (event: Parameters<typeof stored>[1]) => buildTranscript([stored(1, { type: "stage.started", stage: "deliver" }, orch), stored(2, event, { session_id: null })]).filter((item) => item.kind === "delivery");
    expect(items({ ...failed, stopped: { code: "not_open", change_request: "closed" } })).toMatchObject([{ ok: false, stopped: true }]);
    expect(items(failed)).toMatchObject([{ ok: false, stopped: false }]);
  });
});
