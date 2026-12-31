import { describe, expect, it } from "vitest";
import { stored } from "../testing/fixtures.ts";
import { buildDenials, denialsAsText } from "./denials.ts";

const long = `git -C /w/solar log --oneline && ${"x".repeat(300)}`;

const events = [
  stored(1, { type: "tool.started", tool_use_id: "b1", name: "Bash", input: { command: long } }),
  stored(2, { type: "policy.denied", tool_use_id: "b1", name: "Bash", reason: "A second command (&&) is not allowed." }),
  stored(3, { type: "agent.started", agent_type: "repo-scout", parent_agent_id: null }, { agent_id: "a1" }),
  stored(4, { type: "policy.denied", tool_use_id: "late", name: "Edit", reason: "Read-only session." }, { agent_id: "a1" }),
  stored(5, { type: "tool.started", tool_use_id: "late", name: "Edit", input: { file_path: "/w/a.py", old_string: "x" } }, { agent_id: "a1" }),
  stored(6, { type: "policy.denied", name: "Bash", reason: "Skill command not allowed." }),
];

describe("buildDenials", () => {
  const denials = buildDenials(events);

  it("lists every denial in order with the full command, never cut", () => {
    expect(denials.map((d) => d.tool)).toEqual(["Bash", "Edit", "Bash"]);
    expect(denials[0]?.command).toBe(long);
    expect(denials[0]?.agent).toBe("main");
  });

  it("names the subagent and finds no command for a denial without a call", () => {
    expect(denials[1]?.agent).toBe("repo-scout");
    expect(denials[1]?.command).toBe("");
    expect(denials[2]?.command).toBe("");
  });

  it("names the agent of the tool call when an old denial carries another agent", () => {
    const old = [
      stored(1, { type: "agent.started", agent_type: "repo-scout", parent_agent_id: null }, { agent_id: "a1" }),
      stored(2, { type: "tool.started", tool_use_id: "w", name: "Write", input: { file_path: "/w/a.py" } }, { agent_id: "a1" }),
      stored(3, { type: "policy.denied", tool_use_id: "w", name: "Write", reason: "Read-only session." }),
    ];
    expect(buildDenials(old).map((d) => d.agent)).toEqual(["repo-scout"]);
  });

  it("is empty when the run has no denial", () => {
    expect(buildDenials(events.slice(0, 1))).toEqual([]);
  });

  it("shows pattern and path together, and the stage of a main session", () => {
    const list = buildDenials([
      stored(1, { type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk", stage: "review" }, { session_id: "s9" }),
      stored(2, { type: "tool.started", tool_use_id: "g", name: "Grep", input: { pattern: "secret", path: "/etc" } }, { session_id: "s9" }),
      stored(3, { type: "policy.denied", tool_use_id: "g", name: "Grep", reason: "outside" }, { session_id: "s9" }),
    ]);
    expect(list[0]?.command).toBe("secret in /etc");
    expect(list[0]?.agent).toBe("main, review");
  });

  it("cannot forge an entry in the copied text with a newline in a command", () => {
    const command = "ls\n\n2026-01-01T00:00:00.000Z  Bash  (main)\n  reason: fine\u202e";
    const text = denialsAsText(
      buildDenials([
        stored(1, { type: "tool.started", tool_use_id: "b", name: "Bash", input: { command } }),
        stored(2, { type: "policy.denied", tool_use_id: "b", name: "Bash", reason: "no" }),
      ]),
    );
    expect(text.split("\n").filter((l) => /^\S/.test(l))).toHaveLength(1);
    expect(text).not.toContain("\u202e");
    expect(text).toContain("\\u202e");
  });

  it("writes the list as text", () => {
    const text = denialsAsText(denials);
    expect(text).toContain(`command: ${long}`);
    expect(text).toContain("reason: Read-only session.");
    expect(text).toContain("command: not recorded");
  });
});
