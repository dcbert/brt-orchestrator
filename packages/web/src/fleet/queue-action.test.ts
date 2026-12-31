import type { Run } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { machine, run } from "../testing/fixtures.ts";
import { queueAction } from "./queue-action.ts";

const machines = [machine({ id: "m1", hostname: "atlas", repos: ["solar"] }), machine({ id: "m2", hostname: "vega", repos: ["solar", "web"], draining: true })];
const action = (reason: string | undefined, over: Partial<Run> = {}) => queueAction(run({ repo: "solar", queued_reason: reason, ...over }), machines);

describe("the one action of a waiting run", () => {
  it.each([
    ["the repo solar is at its limit of 1 run", "Change the limit of solar", "#/settings?section=repo-limits&limit_of=solar"],
    ["the repo web of the workspace work is at its limit of 2 runs", "Change the limit of web", "#/settings?section=repo-limits&limit_of=web"],
    ["the project Alpha is at its limit of 1 run", "Change the limit of the project", "#/settings?section=projects"],
    ["machine m1 is at its limit of 1 slot (set by a person; the runner offers 4)", "Change the limit of atlas", "#/fleet?slot_limit=m1"],
    ["atlas is at its limit of 1 slot (set by a person; the runner offers 4)", "Change the limit of atlas", "#/fleet?slot_limit=m1"],
    ["all machines with the repo solar are busy (2 of 2 slots used)", "See what runs there", "#/fleet?with_repo=solar"],
    ["all 4 slots of atlas are in use", "See what runs there", "#/fleet?with_repo=solar"],
    ["machine m1 is busy (1 of 1 slot used)", "See what runs there", "#/fleet?with_repo=solar"],
    ["all available machines with the repo solar are busy (2 of 2 slots used); m2 is draining", "See what runs there", "#/fleet?with_repo=solar"],
    ["machine m2 is draining", "Resume vega", "#/fleet?resume=m2"],
    ["vega is draining; the run starts when it is resumed", "Resume vega", "#/fleet?resume=m2"],
    ["the only machine with the repo is draining", "Resume vega", "#/fleet?resume=m2"],
    ["no machine with the repo solar is available: m1 is offline, m2 is draining", "Resume vega", "#/fleet?resume=m2"],
  ])("%s", (reason, label, href) => {
    expect(action(reason)).toEqual({ label, href });
  });

  it("leads to the machines of the workspace of a workspace run", () => {
    expect(action("all machines with the workspace work are busy (2 of 2 slots used)", { workspace: "work" })?.href).toBe("#/fleet?with_workspace=work");
  });

  it.each([undefined, "no enrolled machine has the repo solar", "machine m1 is offline"])("has none for %s", (reason) => {
    expect(action(reason)).toBeNull();
  });
});
