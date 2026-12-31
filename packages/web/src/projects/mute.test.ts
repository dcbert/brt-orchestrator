// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from "vitest";
import { MUTE_KEY, mutedProjects, setProjectMuted } from "./mute.ts";

const projects = [{ id: "alpha" }, { id: "beta" }];

beforeEach(() => localStorage.clear());

describe("project mutes in this browser", () => {
  it("reads only ids that name a project now, never other, and survives bad stored values", () => {
    localStorage.setItem(MUTE_KEY, JSON.stringify(["gone", "alpha", "other", 5]));
    expect([...mutedProjects(projects)]).toEqual(["alpha"]);
    localStorage.setItem(MUTE_KEY, "{not json");
    expect(mutedProjects(projects).size).toBe(0);
    localStorage.setItem(MUTE_KEY, JSON.stringify({ alpha: true }));
    expect(mutedProjects(projects).size).toBe(0);
  });

  it("drops the id of a deleted project at the next change, and removes the key when nothing is muted", () => {
    localStorage.setItem(MUTE_KEY, JSON.stringify(["gone", "alpha"]));
    expect(setProjectMuted("beta", true, projects)).toBe(true);
    expect(localStorage.getItem(MUTE_KEY)).toBe(JSON.stringify(["alpha", "beta"]));
    setProjectMuted("other", true, projects);
    expect(localStorage.getItem(MUTE_KEY)).toBe(JSON.stringify(["alpha", "beta"]));
    setProjectMuted("alpha", false, projects);
    setProjectMuted("beta", false, projects);
    expect(localStorage.getItem(MUTE_KEY)).toBeNull();
  });
});
