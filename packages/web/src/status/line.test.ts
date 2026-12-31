import type { Machine, Run, RunState, Usage } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { buildBoard, countNeedsYou } from "../board/model.ts";
import { fleetSlots } from "../fleet/queue.ts";
import { machine, run } from "../testing/fixtures.ts";
import { statusLine, type LinePart } from "./line.ts";

const usage = (cost: number, over: Partial<Usage> = {}): Usage => ({ input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: cost, ...over });
const runs = (state: RunState, n: number, over: Partial<Run> = {}) => Array.from({ length: n }, (_, i) => run({ id: `${state}-${i}`, state, ...over }));
const texts = (parts: LinePart[]) => parts.map((p) => (p.id === "cost" ? `cost ${p.atLeast ? "at least " : ""}${p.usd.toFixed(2)}` : p.text));
const part = (parts: LinePart[], id: LinePart["id"]) => parts.find((p) => p.id === id);
const atlas = machine({ id: "m1", hostname: "atlas", capacity: 3 });
const vega = machine({ id: "m2", hostname: "vega", capacity: 2 });

describe("statusLine", () => {
  it("counts working runs: preparing, running and delivering", () => {
    expect(part(statusLine(runs("running", 1), [atlas]), "working")).toMatchObject({ text: "1 run working", href: "#/board" });
    const many = [...runs("preparing", 1), ...runs("running", 1), ...runs("delivering", 1), ...runs("delivered", 2), ...runs("failed", 1)];
    expect(part(statusLine(many, [atlas]), "working")).toMatchObject({ text: "3 runs working" });
    expect(part(statusLine(runs("needs_input", 1), [atlas]), "working")).toBeUndefined();
  });

  it("counts a session in a terminal apart, as the Board does", () => {
    const terminal = run({ id: "t", kind: "terminal", state: "running" });
    expect(part(statusLine([...runs("running", 10), terminal], [atlas]), "working")).toMatchObject({ text: "10 runs working, 1 in a terminal" });
    expect(part(statusLine([terminal], [atlas]), "working")).toMatchObject({ text: "1 in a terminal" });
    expect(part(statusLine([terminal], [atlas]), "idle")).toBeUndefined();
  });

  it("counts the runs that wait for a person and links one run directly", () => {
    const one = statusLine([run({ id: "r9", state: "to_evaluate" })], [atlas]);
    expect(part(one, "needs")).toEqual({ id: "needs", text: "1 needs you", href: "#/runs/r9" });
    const three = [...runs("to_evaluate", 1), ...runs("needs_attention", 1), ...runs("needs_input", 1)];
    expect(part(statusLine(three, [atlas]), "needs")).toEqual({ id: "needs", text: "3 need you", href: "#/board" });
    expect(part(statusLine([], [atlas]), "needs")).toBeUndefined();
  });

  it("counts queued runs", () => {
    expect(part(statusLine(runs("queued", 1, { machine_id: null }), [atlas]), "queued")).toMatchObject({ text: "1 queued", href: "#/board" });
    expect(part(statusLine(runs("queued", 4, { machine_id: null }), [atlas]), "queued")).toMatchObject({ text: "4 queued" });
    expect(part(statusLine(runs("running", 1), [atlas]), "queued")).toBeUndefined();
  });

  it("names the one machine that takes work, and sums the slots of several", () => {
    expect(part(statusLine(runs("running", 2), [atlas]), "slots")).toEqual({ id: "slots", text: "atlas at 2 of 3 slots", href: "#/fleet" });
    const both = [...runs("running", 2), run({ id: "v1", machine_id: "m2" })];
    expect(part(statusLine(both, [atlas, vega]), "slots")).toMatchObject({ text: "3 of 5 slots in use" });
    expect(part(statusLine(runs("running", 1), [machine({ capacity: 4, slot_limit: 1 })]), "slots")).toMatchObject({ text: "atlas at 1 of 1 slot" });
  });

  it("counts the slots of online, enabled machines, names the draining ones, and leaves out disabled and offline ones", () => {
    const others = [machine({ id: "x", hostname: "off", capacity: 4, enabled: false }), machine({ id: "o", hostname: "gone", capacity: 4, online: false })];
    expect(part(statusLine(runs("running", 1), [atlas, ...others]), "slots")).toMatchObject({ text: "atlas at 1 of 3 slots" });
    const drain = machine({ id: "d", hostname: "drain", capacity: 4, draining: true });
    expect(part(statusLine(runs("running", 1), [atlas, drain, ...others]), "slots")).toMatchObject({ text: "1 of 7 slots in use, 1 draining" });
  });

  it("says a load above the slot limit in words, never as 3 of 1", () => {
    const lowered = machine({ id: "m1", hostname: "lynx", capacity: 2, slot_limit: 1 });
    expect(part(statusLine(runs("running", 2), [lowered]), "slots")).toMatchObject({ text: "lynx over its limit: 2 working, limit 1" });
    const vegaZero = machine({ id: "m2", hostname: "vega", capacity: 1, slot_limit: 0 });
    const two = [lowered, vegaZero];
    expect(part(statusLine([...runs("running", 2), run({ id: "v", machine_id: "m2" })], two), "slots")).toMatchObject({ text: "Over the slot limit: 3 working, limit 1" });
    expect(part(statusLine([...runs("running", 2), run({ id: "v", machine_id: "m2" })], [machine({ id: "m1", capacity: 4 }), vegaZero]), "slots")).toMatchObject({ text: "3 of 4 slots in use" });
  });

  it("writes counts and the cost with thousands separators", () => {
    const many = runs("running", 1200);
    const line = statusLine(many, [machine({ capacity: 2000 })]);
    expect(part(line, "working")).toMatchObject({ text: "1,200 runs working" });
    expect(part(line, "slots")).toMatchObject({ text: "atlas at 1,200 of 2,000 slots" });
  });

  it("gives the same slots in use as the Fleet page on the seeded and the fleet shapes", () => {
    const seeded = [atlas, vega, machine({ id: "k", hostname: "kestrel", capacity: 1, draining: true }), machine({ id: "f", hostname: "forge", capacity: 4, online: false })];
    const all = [...runs("running", 3), run({ id: "v1", machine_id: "m2" }), run({ id: "v2", machine_id: "m2" })];
    const slots = fleetSlots(seeded, all);
    expect(part(statusLine(all, seeded), "slots")).toMatchObject({ text: `${slots.used} of ${slots.capacity} slots in use, 1 draining` });
  });

  it("gives no slot to a run that waits for a person or to a terminal session", () => {
    const line = statusLine([run({ id: "a", state: "running" }), run({ id: "b", state: "to_evaluate" }), run({ id: "c", kind: "terminal", state: "running" })], [atlas]);
    expect(part(line, "slots")).toMatchObject({ text: "atlas at 1 of 3 slots" });
  });

  it("sums the cost estimates of the working runs only, and says at least when a usage is incomplete", () => {
    const line = statusLine([run({ id: "a", usage: usage(0.5) }), run({ id: "b", state: "delivering", usage: usage(0.9) }), run({ id: "c", state: "to_evaluate", usage: usage(5) })], [atlas]);
    expect(part(line, "cost")).toEqual({ id: "cost", usd: 1.4, atLeast: false, open: true });
    const cut = statusLine([run({ id: "a", usage: usage(0.5) }), run({ id: "b", usage: usage(0.9, { incomplete: true }) })], [atlas]);
    expect(part(cut, "cost")).toEqual({ id: "cost", usd: 1.4, atLeast: true, open: true });
    expect(part(statusLine([run({ usage: usage(0.004) })], [atlas]), "cost")).toBeUndefined();
    expect(part(statusLine(runs("running", 1), [atlas]), "cost")).toBeUndefined();
  });

  it("keeps the parts in a fixed order", () => {
    const all = [run({ id: "a", usage: usage(1) }), ...runs("to_evaluate", 1), ...runs("queued", 1, { machine_id: null })];
    expect(statusLine(all, [atlas]).map((p) => p.id)).toEqual(["working", "needs", "queued", "slots", "cost"]);
  });

  it("says nothing is running, with the free slots, when nothing works, waits or is queued", () => {
    expect(texts(statusLine(runs("delivered", 3), [atlas, vega]))).toEqual(["Nothing is running", "2 machines online, 5 slots free"]);
    expect(texts(statusLine([], [machine({ capacity: 1 })]))).toEqual(["Nothing is running", "1 machine online, 1 slot free"]);
  });

  it("shows only what waits when nothing works but a run waits for a person", () => {
    expect(texts(statusLine([run({ id: "w", state: "to_evaluate" })], [atlas, vega]))).toEqual(["1 needs you", "2 machines online, 5 slots free"]);
  });

  it("says no machine online, no machine yet, or no machine takes work, with a link to Fleet", () => {
    expect(part(statusLine([], [machine({ online: false })]), "slots")).toEqual({ id: "slots", text: "No machine online", href: "#/fleet" });
    expect(texts(statusLine([], []))).toEqual(["Nothing is running", "No machine yet"]);
    expect(part(statusLine([], [machine({ enabled: false })]), "slots")).toMatchObject({ text: "No machine takes work" });
  });

  it("gives the same counts as the top bar and the Board", () => {
    const all: Run[] = [
      ...runs("running", 3),
      ...runs("preparing", 1),
      ...runs("to_evaluate", 2),
      ...runs("needs_input", 1),
      ...runs("needs_attention", 1),
      ...runs("queued", 2, { machine_id: null }),
      ...runs("delivered", 4),
    ];
    const machines: Machine[] = [atlas, vega];
    const board = buildBoard(all);
    const line = texts(statusLine(all, machines));
    expect(line[0]).toBe(`${board.columns.working.total} runs working`);
    expect(line[1]).toBe(`${countNeedsYou(all)} need you`);
    expect(line[1]).toBe(`${board.columns.needs_you.total} need you`);
    expect(line[2]).toBe(`${board.columns.queued.total} queued`);
  });
});

describe("statusLine with a project in focus", () => {
  const mine = [run({ id: "w1", usage: usage(0.4) }), run({ id: "e1", state: "to_evaluate" })];
  const theirs = [run({ id: "w2", repo: "web", usage: usage(2), machine_id: "m2" }), run({ id: "e2", repo: "web", state: "needs_input" }), run({ id: "e3", repo: "web", state: "needs_attention" })];
  const all = [...mine, ...theirs];
  const scope = { runs: mine, needsElsewhere: 2, elsewhereHref: "#/board?project=all" };

  // Two runs hold a slot: one of the project and one of another project.
  it("counts the project, adds the runs that need you elsewhere after need you, and keeps the slots of the fleet", () => {
    const parts = statusLine(all, [atlas, vega], scope);
    expect(parts.map((p) => p.id)).toEqual(["working", "needs", "elsewhere", "slots", "cost"]);
    expect(texts(parts)).toEqual(["1 run working", "1 needs you", "2 need you in other projects", "2 of 5 slots in use", "cost 0.40"]);
    expect(part(parts, "elsewhere")).toEqual({ id: "elsewhere", text: "2 need you in other projects", href: "#/board?project=all" });
    expect(part(parts, "needs")).toMatchObject({ href: "#/runs/e1" });
    expect(part(statusLine(all, [atlas, vega], { ...scope, needsElsewhere: 1 }), "elsewhere")).toMatchObject({ text: "1 needs you in other projects" });
  });

  it("leaves the part out at 0, and says when nothing runs in the project", () => {
    const parts = statusLine(theirs, [atlas, vega], { runs: [], needsElsewhere: 0, elsewhereHref: "#/" });
    expect(part(parts, "elsewhere")).toBeUndefined();
    expect(part(parts, "idle")).toMatchObject({ text: "Nothing is running in this project" });
    const quiet = statusLine(theirs, [atlas, vega], { runs: [], needsElsewhere: 2, elsewhereHref: "#/" });
    expect(quiet.map((p) => p.id)).toEqual(["idle", "elsewhere", "slots"]);
  });

  it("is the line of today without a focus", () => {
    expect(statusLine(all, [atlas, vega])).toEqual(statusLine(all, [atlas, vega], undefined));
    expect(part(statusLine(all, [atlas, vega]), "elsewhere")).toBeUndefined();
  });
});
