import { describe, expect, it } from "vitest";
import { agentForRun, agentProblem, agentRefusal, type AgentRun } from "./agents.ts";
import { Settings, SettingsUpdate, applySettingsUpdate } from "../wire/api.ts";
import { Event } from "../wire/events.ts";
import { fitsRun, type PlacementMachine } from "./placement.ts";

const TYPED: AgentRun = { kind: "ticket", typed: true };
const OTHERS: AgentRun[] = [{ kind: "ticket" }, { kind: "ticket", typed: false }, { kind: "prompt" }, { kind: "prompt", typed: true }, { kind: "terminal" }, {}];

describe("the agent of a run", () => {
  it("is refused when it cannot do the run; Claude does all", () => {
    for (const run of [TYPED, ...OTHERS]) expect(agentRefusal("claude", run)).toBeNull();
    expect(agentRefusal("grok", TYPED)).toBeNull();
    for (const run of OTHERS) expect(agentRefusal("grok", run)).toBe("Grok Build can only do typed tasks for now");
  });

  it("is the chosen one, else the default that can do the run, else Claude", () => {
    expect(agentForRun("claude", "grok", TYPED)).toBe("claude");
    expect(agentForRun(undefined, "grok", TYPED)).toBe("grok");
    expect(agentForRun(undefined, "grok", { kind: "prompt" })).toBe("claude");
    expect(agentForRun(undefined, undefined, TYPED)).toBe("claude");
    // Kept, so that the caller refuses it: no other agent is taken without a word.
    expect(agentForRun("grok", undefined, { kind: "prompt" })).toBe("grok");
  });

  it("must be on the machine and ready; a machine that lists none has Claude", () => {
    expect(agentProblem("claude", {})).toBeNull();
    expect(agentProblem("grok", {})).toBe("it has no Grok Build");
    expect(agentProblem("grok", { agents: [{ name: "future", ready: true }] })).toBe("it has no Grok Build");
    expect(agentProblem("grok", { agents: [{ name: "grok", ready: false }] })).toBe("its Grok Build is not ready");
    expect(agentProblem("grok", { agents: [{ name: "grok", ready: false, problem: "no login" }] })).toBe("no login");
    const machine: PlacementMachine = { id: "m", online: true, enabled: true, draining: false, repos: ["solar"], labels: [], capacity: 1, capabilities: ["ticket", "typed_task"] };
    const run = { kind: "ticket" as const, typed: true, repo: "solar", labels: [], pinned: null };
    expect(fitsRun(run, machine)).toBe(true);
    expect(fitsRun({ ...run, agent: "grok" }, machine)).toBe(false);
    expect(fitsRun({ ...run, agent: "grok" }, { ...machine, agents: [{ name: "grok", ready: true }] })).toBe(true);
  });

  it("the default agent stays when a save does not name it", () => {
    const stored = Settings.parse({ default_agent: "grok" });
    const save = (body: object) => applySettingsUpdate(stored, SettingsUpdate.parse(body)).default_agent;
    expect(save({})).toBe("grok");
    expect(save({ default_agent: "claude" })).toBe("claude");
    expect(SettingsUpdate.safeParse({ default_agent: "nope" }).success).toBe(false);
  });
});

it("a session of an agent that this version does not know can still be read", () => {
  const event = { type: "session.started", model: "m", cwd: "/w", permission_mode: "x", agent: "future" };
  expect(Event.parse(event)).toEqual(event);
  for (const agent of ["", "a".repeat(41)]) expect(Event.safeParse({ ...event, agent }).success).toBe(false);
});
