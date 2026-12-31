import type { Project } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { defaultFor, markClass, move, newProjectId, projectChanges } from "./model.ts";

const p = (id: string, repos: string[] = [], over: Partial<Project> = {}): Project => ({ id, name: id, colour: "blue", repos, workspaces: [], ...over });

describe("the projects model", () => {
  it("names the changes for the save bar", () => {
    const base = [p("a"), p("b", ["solar"])];
    expect(projectChanges(base, base)).toEqual([]);
    expect(projectChanges(base, [p("b", ["solar"]), p("a")])).toEqual(["order of projects"]);
    expect(projectChanges(base, [p("a", [], { name: "A2" }), p("c")])).toEqual(["project “A2”", "project “c” added", "project “b” deleted"]);
    expect(projectChanges(base, [p("a"), p("b", ["solar", "web"])])).toEqual(["project “b”"]);
  });

  it("gives the default only to the first project of a shared member", () => {
    const list = [p("a", ["solar"]), p("b", ["solar", "web"])];
    expect(defaultFor(list, list[0] as Project)).toEqual(["solar"]);
    expect(defaultFor(list, list[1] as Project)).toEqual([]);
  });

  it("moves within the list only", () => {
    expect(move(["a", "b", "c"], 0, -1)).toEqual(["a", "b", "c"]);
    expect(move(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"]);
    expect(move(["a", "b", "c"], 2, 1)).toEqual(["a", "b", "c"]);
  });

  it("makes a new id that is not taken, and a neutral mark for an unknown colour", () => {
    expect(newProjectId("Alpha", new Set())).toMatch(/^alpha-[a-z0-9]{4}$/);
    expect(markClass("violet")).toBe("bg-project-violet");
    expect(markClass("#ff0000")).toBe("bg-idle");
  });
});
