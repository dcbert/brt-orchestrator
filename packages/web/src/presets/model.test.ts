import { FULL_PRESET, VERIFY_PRESET, type Preset, type Project, type RunTemplate } from "@brt/protocol";
import { expect, it } from "vitest";
import { run } from "../testing/fixtures.ts";
import { presetChanges, presetDiff, presetExtras, presetHoldText, presetLabel, projectsWithDefault, samePresets, templatesWith } from "./model.ts";

const own: Preset = { id: "own-a1b2", name: "Own", review: true, fix_rounds: 1, review_rounds: 1, max_cost_usd: 8 };

it("names a preset only when it is not Full", () => {
  expect(presetLabel(run({ kind: "ticket" }))).toBeNull();
  expect(presetLabel(run({ kind: "ticket", preset: FULL_PRESET }))).toBeNull();
  expect(presetLabel(run({ kind: "ticket", preset: own }))).toBe("Own");
  expect(presetLabel(run({ kind: "ticket", mode: "verify" }))).toBe(VERIFY_PRESET.name);
});

it("says what a preset holds, and why a person approves", () => {
  expect(presetExtras(own)).toEqual(["cost limit $8"]);
  expect(presetHoldText(own)).toBeNull();
  expect(presetHoldText({ ...own, review: false, review_rounds: 0 })).toBe("has no review");
  expect(presetHoldText({ ...own, review_instructions: "x" })).toBe("gives the reviewer instructions");
});

it("compares presets by their values", () => {
  expect(presetDiff(own, own)).toEqual([]);
  expect(presetDiff(own, { ...own, fix_rounds: 2, model: "haiku" })).toHaveLength(2);
  expect(samePresets([own], [{ ...own }])).toBe(true);
  expect(samePresets([own], [{ ...own, name: "Other" }])).toBe(false);
  expect(presetChanges([own], [])).toHaveLength(1);
});

it("finds the projects and the templates that use a preset", () => {
  const project: Project = { id: "a-1111", name: "A", colour: "blue", repos: [], workspaces: [], default_preset: own.id };
  const template: RunTemplate = { id: "t", name: "T", kind: "ticket", repo: "solar", labels: [], limits: {}, priority: 0, preset: own.id };
  expect(projectsWithDefault([project, { ...project, id: "b-1111", default_preset: "quick" }], own.id)).toEqual([project]);
  expect(templatesWith([template, { ...template, preset: undefined }], own.id)).toEqual([template]);
});
