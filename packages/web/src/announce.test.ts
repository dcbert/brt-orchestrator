import { describe, expect, it } from "vitest";
import { saidOfRuns, type RunsBefore } from "./announce.ts";
import { run } from "./testing/fixtures.ts";
import type { Run } from "@brt/protocol";

const task = { title: "Clean up", text: "x" };
const typed = (over: Partial<Run>) => run({ kind: "ticket", task, ticket_title: task.title, ...over });

function follow(steps: Run[][], over: { open?: string | null; silent?: (run: Run) => boolean; snapshots?: number[] } = {}): string[][] {
  let before: RunsBefore | null = null;
  return steps.map((runs, i) => {
    const result = saidOfRuns({ before, runs: Object.fromEntries(runs.map((r) => [r.id, r])), ready: true, snapshots: over.snapshots?.[i] ?? 1, open: over.open ?? null, silent: over.silent ?? (() => false) });
    before = result.before;
    return result.said;
  });
}

describe("what the page tells about the runs", () => {
  it("says once that the open run waits, and once what came of the decision", () => {
    const states = ["running", "to_evaluate", "to_evaluate", "delivering", "delivered", "delivered"] as const;
    expect(follow(states.map((state) => [typed({ id: "a", state })]), { open: "a" })).toEqual([[], ["This run needs you: to evaluate."], [], [], ["Approved and kept. Evaluate has the file and the commands."], []]);
  });

  it("names another run that waits, and only counts several", () => {
    const at = (state: Run["state"]) => [run({ id: "a", state, prompt: "Fix it" }), run({ id: "b", state })];
    expect(follow([at("running"), [at("needs_attention")[0] as Run, at("running")[1] as Run]])).toEqual([[], ["Another run needs you: needs attention, Fix it."]]);
    expect(follow([at("running"), at("to_evaluate")])).toEqual([[], ["2 other runs need you."]]);
  });

  it("is quiet about the end of another run, a silent run, and what a reconnect brings", () => {
    const at = (state: Run["state"]) => [run({ id: "a", state })];
    expect(follow([at("running"), at("failed")])[1]).toEqual([]);
    expect(follow([at("running"), at("to_evaluate")], { silent: () => true })[1]).toEqual([]);
    expect(follow([at("running"), at("to_evaluate")], { snapshots: [1, 2] })[1]).toEqual([]);
  });
});
