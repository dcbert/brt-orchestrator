import { describe, expect, it } from "vitest";
import { applySettingsUpdate, CreateRunRequest, Settings, SettingsUpdate, settingsUpdateError } from "../wire/api.ts";
import { BUILTIN_PRESETS, defaultPresetOf, FULL_PRESET, Preset, presetHold, PRESET_LIMITS, presetText, QUICK_PRESET, runPreset, UNREADABLE_PRESET, VERIFY_PRESET } from "./presets.ts";

const own: Preset = { id: "own-a1b2", name: "Own", review: true, fix_rounds: 2, review_rounds: 1 };
const stored = Settings.parse({ version: 3, presets: [own] });
const errorOf = (presets: unknown[], version: number | undefined = 3) => settingsUpdateError(stored, SettingsUpdate.parse({ version, presets }));

describe("the values of a preset", () => {
  it.each([
    ["more fix rounds than today", { fix_rounds: 4 }],
    ["more review rounds than today", { review_rounds: 2 }],
    ["a negative number", { fix_rounds: -1 }],
    ["a fraction", { fix_rounds: 1.5 }],
    ["a cost limit above the cap", { max_cost_usd: 10_001 }],
    ["no cost", { max_cost_usd: 0 }],
    ["instructions that are too long", { implement_instructions: "x".repeat(PRESET_LIMITS.instructions + 1) }],
    ["empty instructions", { review_instructions: " " }],
    ["an unknown field", { gates: false }],
    ["review rounds without a review", { review: false }],
    ["review instructions without a review", { review: false, review_rounds: 0, review_instructions: "x" }],
    ["a review model without a review", { review: false, review_rounds: 0, review_model: "x" }],
    ["an id with other characters", { id: "Own" }],
  ])("refuses %s", (_, over) => {
    expect(Preset.safeParse({ ...own, ...over }).success).toBe(false);
    expect(runPreset({ preset: { ...own, ...over } })).toEqual(UNREADABLE_PRESET);
  });

  it("no preset on a run is Full, and only an absent one", () => {
    expect(runPreset({})).toEqual(FULL_PRESET);
    expect(runPreset({ preset: null })).toEqual(UNREADABLE_PRESET);
    expect(runPreset({ preset: own })).toEqual(own);
  });

  it("says which presets always wait for a person", () => {
    expect([...BUILTIN_PRESETS, own, { ...own, review_instructions: "x" }, UNREADABLE_PRESET].map(presetHold)).toEqual([undefined, "review_off", "review_off", undefined, "review_instructions", "unreadable"]);
  });

  it("has words for each built-in preset", () => {
    expect([FULL_PRESET, QUICK_PRESET, VERIFY_PRESET].map(presetText)).toEqual([
      "A review with at most 1 fix round for its blockers. For failed gates at most 3 fix rounds.",
      "No review: a person must approve. For failed gates at most 3 fix rounds.",
      "Read-only: no change, no review and no delivery.",
    ]);
  });
});

describe("a save of the presets", () => {
  it("refuses a list without a version, too many, a repeated or reserved id, and a repeated or reserved name", () => {
    expect(settingsUpdateError(stored, SettingsUpdate.parse({ presets: [] }))).toContain("send the version");
    expect(errorOf(Array.from({ length: 21 }, (_, i) => ({ ...own, id: `p-${i}`, name: `P ${i}` })))).toBe("presets: at most 20 saved presets.");
    expect(errorOf(Array.from({ length: 20 }, (_, i) => ({ ...own, id: `p-${i}`, name: `P ${i}` })))).toBeNull();
    expect(errorOf([own, own])).toBe("presets: two presets have the id own-a1b2.");
    for (const id of ["full", "quick", "verify", "unreadable"]) expect(errorOf([{ ...own, id }])).toBe(`presets: the id ${id} is reserved.`);
    expect(errorOf([own, { ...own, id: "b", name: "OWN" }])).toContain("another preset has the same name");
    expect(errorOf([{ ...own, name: "Quick" }])).toBe("presets: the preset number 1: the name “Quick” is reserved.");
    expect(errorOf([{ ...own, name: "x".repeat(61) }])).toContain("longer than 60 characters");
  });

  it("without the field keeps the stored ones; an empty list deletes them", () => {
    expect(applySettingsUpdate(stored, SettingsUpdate.parse({ version: 3 })).presets).toEqual([own]);
    expect(applySettingsUpdate(stored, SettingsUpdate.parse({ version: 3, presets: [] })).presets).toEqual([]);
  });
});

describe("the default preset of a project", () => {
  const alpha = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [] };
  const before = Settings.parse({ version: 3, presets: [own], projects: [{ ...alpha, default_preset: own.id }] });
  const put = (body: object) => {
    const update = SettingsUpdate.parse({ version: 3, ...body });
    return { error: settingsUpdateError(before, update), project: applySettingsUpdate(before, update).projects?.[0] };
  };
  it("is kept by a page that does not know it, set, and removed with null", () => {
    expect(put({ projects: [alpha] })).toEqual({ error: null, project: { ...alpha, default_preset: own.id } });
    expect(put({ projects: [{ ...alpha, default_preset: "quick" }] })).toEqual({ error: null, project: { ...alpha, default_preset: "quick" } });
    expect(put({ projects: [{ ...alpha, default_preset: null }] })).toEqual({ error: null, project: alpha });
  });

  it("must name a preset that exists after the save", () => {
    expect(put({ projects: [{ ...alpha, default_preset: "gone" }] }).error).toBe("projects: the project “Alpha”: its default preset gone does not exist.");
    expect(put({ projects: [{ ...alpha, default_preset: "new-1" }], presets: [own, { ...own, id: "new-1", name: "New" }] }).error).toBeNull();
    expect(SettingsUpdate.safeParse({ projects: [{ ...alpha, default_preset: "Not an id" }] }).success).toBe(false);
  });

  it("goes with its preset, whatever the save says of the projects", () => {
    for (const body of [{ presets: [] }, { presets: [], projects: [alpha] }, { presets: [], projects: [{ ...alpha, default_preset: own.id }] }]) expect(put(body)).toEqual({ error: null, project: alpha });
  });

  it("is Full when it names no preset now", () => {
    expect(defaultPresetOf(before.projects?.[0], before.presets)).toEqual(own);
    expect(defaultPresetOf(before.projects?.[0], [])).toEqual(FULL_PRESET);
    expect(defaultPresetOf(undefined, [own])).toEqual(FULL_PRESET);
  });
});

it("a template can hold a preset of a ticket run only", () => {
  const template = { id: "t", name: "T", repo: "solar", labels: [], limits: {}, priority: 0, preset: "quick" };
  const error = (kind: string) => settingsUpdateError(stored, SettingsUpdate.parse({ templates: [{ ...template, kind }] }));
  expect(error("ticket")).toBeNull();
  expect(error("prompt")).toBe("The template “T”: its preset is only for a ticket template.");
});

describe("the preset of a stored template", () => {
  const verify = { id: "t1", name: "Look", kind: "ticket", repo: "solar", labels: [], limits: {}, priority: 0, preset: "verify" } as const;
  const quick = { ...verify, id: "t2", name: "Fast", preset: "quick" } as const;
  // As a page sends it that does not know the field.
  const oldVerify = { ...verify, preset: undefined };
  const oldQuick = { ...quick, preset: undefined };
  const before = Settings.parse({ version: 1, templates: [verify, quick] });
  const saved = (templates: unknown[]) => applySettingsUpdate(before, SettingsUpdate.parse({ version: 1, templates })).templates.map((t) => [t.id, t.preset]);

  it("is kept by a page that does not know it, by the id, also when the template is renamed or moved", () => {
    expect(saved([{ ...oldQuick, name: "Look" }, { ...oldVerify, name: "Fast" }])).toEqual([["t2", "quick"], ["t1", "verify"]]);
  });

  it("is changed, removed with null, and not given to a new template or to a prompt template", () => {
    expect(saved([{ ...verify, preset: "full" }, { ...quick, preset: null }])).toEqual([["t1", "full"], ["t2", undefined]]);
    expect(saved([{ ...oldVerify, id: "t3" }, { ...oldQuick, kind: "prompt" }])).toEqual([["t3", undefined], ["t2", undefined]]);
    const update = SettingsUpdate.parse({ version: 1, templates: [{ ...quick, kind: "prompt", preset: null }] });
    expect(settingsUpdateError(before, update)).toBeNull();
    expect(applySettingsUpdate(before, update).templates[0]).not.toHaveProperty("preset");
  });
});

describe("the preset of a new run", () => {
  const ticket = { kind: "ticket", repo: "solar", ticket_number: 1 };
  const ok = (body: object) => CreateRunRequest.safeParse(body).success;
  it("is an id, fits the mode, and is refused for a prompt run", () => {
    expect(ok({ ...ticket, preset: "quick" })).toBe(true);
    expect(ok({ ...ticket, preset: "verify", mode: "verify", verify_gates: true })).toBe(true);
    expect(ok({ ...ticket, preset: "verify", verify_gates: true })).toBe(true);
    expect(ok({ ...ticket, preset: "quick", mode: "full" })).toBe(true);
    expect(ok({ ...ticket, preset: "quick", mode: "verify" })).toBe(false);
    expect(ok({ ...ticket, preset: "verify", mode: "full" })).toBe(false);
    expect(ok({ ...ticket, preset: "quick", verify_gates: true })).toBe(false);
    expect(ok({ ...ticket, preset: QUICK_PRESET })).toBe(false);
    expect(ok({ ...ticket, preset: null })).toBe(false);
    const prompt = CreateRunRequest.safeParse({ kind: "prompt", repo: "solar", prompt: "x", preset: "verify" });
    expect(prompt.error?.issues[0]?.message).toBe("a preset is only for a ticket run");
  });
});
