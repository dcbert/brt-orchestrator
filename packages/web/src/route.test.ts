import { describe, expect, it } from "vitest";
import { parseRoute, runHref, runViewHref } from "./route.ts";

describe("route", () => {
  it("parses pages, tab and node", () => {
    expect(parseRoute("")).toEqual({ page: "home" });
    expect(parseRoute("#/new")).toEqual({ page: "new" });
    expect(parseRoute("#/memory")).toEqual({ page: "memory" });
    expect(parseRoute("#/memory/repo/solar?q=x")).toEqual({ page: "memory" });
    expect(parseRoute("#/needs-you?project=alpha")).toEqual({ page: "needs-you" });
    expect(parseRoute("#/runs/%E0%A4%A")).toEqual({ page: "home" });
    expect(parseRoute("#/runs/run-1")).toEqual({ page: "run", runId: "run-1", tab: "transcript", node: null });
    expect(parseRoute("#/runs/run-1?tab=graph&node=a%2F1")).toEqual({ page: "run", runId: "run-1", tab: "graph", node: "a/1" });
    expect(parseRoute("#/runs/run-1?tab=nope")).toMatchObject({ tab: "transcript" });
  });

  it("builds links that parse back", () => {
    expect(runHref("r 1")).toBe("#/runs/r%201");
    const href = runHref("r1", { tab: "scene", node: "main" });
    expect(href).toBe("#/runs/r1?tab=scene&node=main");
    expect(parseRoute(href)).toEqual({ page: "run", runId: "r1", tab: "scene", node: "main" });
    expect(runViewHref(href, { node: "a2" })).toBe("#/runs/r1?tab=scene&node=a2");
    expect(runViewHref(href, { node: null })).toBe("#/runs/r1?tab=scene");
    expect(runViewHref("#/new", { node: "x" })).toBeNull();
  });
});
