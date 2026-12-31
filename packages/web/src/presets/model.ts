import { defaultPresetOf, findPreset, FULL_PRESET, isVerifyOnly, presetHold, runPreset, VERIFY_PRESET, type Preset, type Project, type Run, type RunPreset, type RunTemplate, type Settings } from "@brt/protocol";

// The preset of a run as the Board card and the run header name it. null for "Full", and for a run that is no ticket run.
export function presetLabel(run: Run): string | null {
  if (run.kind !== "ticket") return null;
  if (isVerifyOnly(run)) return VERIFY_PRESET.name;
  const preset = runPreset(run);
  return preset.id === FULL_PRESET.id ? null : preset.name;
}

export interface PresetChoice {
  // What the run would get. "Full" while the choice is stale: the form then waits.
  preset: Preset;
  // The preset of a run without a choice.
  fallback: Preset;
  // The person's choice (select or template) names no preset now.
  stale: boolean;
  // The project has a default that names no preset now.
  lostDefault: boolean;
  // The default is "Verify only", and this run is a follow-up run, which cannot be read-only.
  notReadOnly: boolean;
}

export function presetChoice(saved: readonly Preset[] | undefined, project: Project | undefined, chosen: string | null, followUp = false): PresetChoice {
  const ofProject = defaultPresetOf(project, saved);
  const notReadOnly = followUp && ofProject.id === VERIFY_PRESET.id;
  const fallback = notReadOnly ? FULL_PRESET : ofProject;
  const found = chosen === null ? fallback : findPreset(chosen, saved);
  return {
    preset: found ?? FULL_PRESET,
    fallback,
    stale: found === undefined,
    lostDefault: project?.default_preset !== undefined && findPreset(project.default_preset, saved) === undefined,
    notReadOnly,
  };
}

// The values of a preset that presetText does not say.
export function presetExtras(p: RunPreset): string[] {
  return [
    ...(p.max_cost_usd === undefined ? [] : [`cost limit $${p.max_cost_usd}`]),
    ...(p.model === undefined ? [] : [`model ${p.model}`]),
    ...(p.review_model === undefined ? [] : [`review model ${p.review_model}`]),
    ...(p.implement_instructions === undefined ? [] : ["instructions for the implement session"]),
    ...(p.review_instructions === undefined ? [] : ["instructions for the reviewer"]),
    ...(p.plan === true ? ["a plan to approve first"] : []),
  ];
}

// Why a person approves a run with this preset also when automatic delivery is on, as the end of a sentence.
export function presetHoldText(p: Preset): string | null {
  const hold = presetHold(p);
  if (hold === "review_off") return "has no review";
  if (hold === "review_instructions") return "gives the reviewer instructions";
  return hold === "unreadable" ? "cannot be read" : null;
}

const FIELDS: readonly [keyof RunPreset, string, (v: unknown) => string][] = [
  ["name", "Name", String],
  ["review", "Review", (v) => (v === true ? "on" : "off")],
  ["fix_rounds", "Fix rounds", String],
  ["review_rounds", "Review rounds", String],
  ["max_cost_usd", "Cost limit", (v) => (v === undefined ? "none" : `$${String(v)}`)],
  ["model", "Model", (v) => (v === undefined ? "none" : String(v))],
  ["review_model", "Review model", (v) => (v === undefined ? "none" : String(v))],
  ["implement_instructions", "Implement instructions", (v) => (v === undefined ? "none" : `“${String(v)}”`)],
  ["review_instructions", "Review instructions", (v) => (v === undefined ? "none" : `“${String(v)}”`)],
  ["plan", "Approve a plan first", (v) => (v === true ? "on" : "off")],
];

// What one line of the change log changed.
export const presetDiff = (before: RunPreset, after: RunPreset): { field: string; from: string; to: string }[] =>
  FIELDS.flatMap(([key, field, text]) => (before[key] === after[key] ? [] : [{ field, from: text(before[key]), to: text(after[key]) }]));

const same = (a: RunPreset, b: RunPreset) => presetDiff(a, b).length === 0;

export const samePresets = (a: readonly RunPreset[], b: readonly RunPreset[]): boolean => a.length === b.length && a.every((p, i) => p.id === b[i]?.id && same(p, b[i]));

// What changed in the presets, in words for the save bar.
export function presetChanges(base: readonly RunPreset[], now: readonly RunPreset[]): string[] {
  const added = now.flatMap((p) => {
    const old = base.find((b) => b.id === p.id);
    return old === undefined ? [`preset “${p.name}” added`] : same(old, p) ? [] : [`preset “${p.name}”`];
  });
  return [...added, ...base.filter((b) => !now.some((p) => p.id === b.id)).map((b) => `preset “${b.name}” deleted`)];
}

export const projectsWithDefault = (projects: readonly Project[], id: string): Project[] => projects.filter((p) => p.default_preset === id);
export const templatesWith = (templates: readonly RunTemplate[], id: string): RunTemplate[] => templates.filter((t) => t.preset === id);

export const savedPresets = (settings: Settings | null | undefined): readonly Preset[] => settings?.presets ?? [];
