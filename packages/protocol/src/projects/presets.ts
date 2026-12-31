import { z } from "zod";
import { nameError, PROJECT_ID_PATTERN, type Project, type ProjectUpdate } from "./projects.ts";
import { Timestamp } from "../models.ts";

// Repo rule 3: a preset is a set of values for the stages that exist. It can only lower the limits below. The order of
// the stages, the baseline, the gates and the evaluation are code, and no field of a preset names them.

export const MAX_FIX_ROUNDS = 3;
// How often blockers of the reviewer are sent back to the implement session.
export const MAX_REVIEW_ROUNDS = 1;
// The highest cost limit, in USD, of a new run and of a change. A run created before this cap with a higher limit can
// still be changed up to that limit.
export const MAX_COST_LIMIT_USD = 10_000;

export const PRESET_LIMITS = { saved: 20, name: 60, model: 100, instructions: 2000, logPageDefault: 50, logPageMax: 200 } as const;

export const PresetId = z.string().regex(PROJECT_ID_PATTERN, "a preset id is 1 to 40 of a-z, 0-9 and -");

const Instructions = z.string().trim().min(1).max(PRESET_LIMITS.instructions);
const Model = z.string().trim().min(1).max(PRESET_LIMITS.model);

// As read: a page that is older than the server does not know a field added later.
export const RunPreset = z.object({
  id: PresetId,
  name: z.string().trim().normalize("NFC").min(1),
  review: z.boolean(),
  fix_rounds: z.number().int().min(0).max(MAX_FIX_ROUNDS),
  // 0 without a review.
  review_rounds: z.number().int().min(0).max(MAX_REVIEW_ROUNDS),
  // Values for a run whose request does not give its own.
  max_cost_usd: z.number().positive().max(MAX_COST_LIMIT_USD).optional(),
  model: Model.optional(),
  // Absent: the model of the run.
  review_model: Model.optional(),
  implement_instructions: Instructions.optional(),
  review_instructions: Instructions.optional(),
  // A run with this preset starts with a plan step unless the request says otherwise. Stored apart from the rest of the
  // preset and never in the copy of a run: an older server would call both unreadable.
  plan: z.literal(true).optional(),
});
export type RunPreset = z.infer<typeof RunPreset>;

const reviewFits = (p: Pick<RunPreset, "review" | "review_rounds" | "review_model" | "review_instructions">): boolean =>
  p.review || (p.review_rounds === 0 && p.review_model === undefined && p.review_instructions === undefined);
const REVIEW_REFUSAL = "without a review, review_rounds is 0 and there is no review_model and no review_instructions";

// As the server saves it and follows it: a field it does not know could ask for something it does not do.
export const Preset = RunPreset.strict().refine(reviewFits, REVIEW_REFUSAL);
export type Preset = z.infer<typeof Preset>;

// A preset in PUT /api/settings. plan: absent keeps the stored value (a page or script that does not know it), null removes it.
export const PresetUpdate = RunPreset.extend({ plan: z.literal(true).nullable().optional() })
  .strict()
  .refine(reviewFits, REVIEW_REFUSAL);
export type PresetUpdate = z.infer<typeof PresetUpdate>;

export const applyPresetsUpdate = (stored: readonly Preset[] | undefined, update: readonly PresetUpdate[]): Preset[] =>
  update.map(({ plan, ...preset }) => ((plan === undefined ? stored?.find((p) => p.id === preset.id)?.plan : plan) === true ? { ...preset, plan: true } : preset));

export const FULL_PRESET: Preset = { id: "full", name: "Full", review: true, fix_rounds: MAX_FIX_ROUNDS, review_rounds: MAX_REVIEW_ROUNDS };
export const QUICK_PRESET: Preset = { id: "quick", name: "Quick", review: false, fix_rounds: MAX_FIX_ROUNDS, review_rounds: 0 };
// The mode "verify" of a ticket run. The mode is what the pipeline follows.
export const VERIFY_PRESET: Preset = { id: "verify", name: "Verify only", review: false, fix_rounds: 0, review_rounds: 0 };
export const BUILTIN_PRESETS: readonly Preset[] = [FULL_PRESET, QUICK_PRESET, VERIFY_PRESET];

// Stands for a stored copy that cannot be read: the review runs, and everything else goes to a person.
export const UNREADABLE_PRESET: Preset = { id: "unreadable", name: "Unreadable preset", review: true, fix_rounds: 0, review_rounds: 0 };

const RESERVED = [...BUILTIN_PRESETS, UNREADABLE_PRESET];

export const findPreset = (id: string, saved: readonly Preset[] | undefined): Preset | undefined => [...BUILTIN_PRESETS, ...(saved ?? [])].find((p) => p.id === id);

// The preset the form offers first for a run of this project. A default that names no preset now is "Full".
export const defaultPresetOf = (project: Pick<Project, "default_preset"> | undefined, saved: readonly Preset[] | undefined): Preset =>
  (project?.default_preset === undefined ? undefined : findPreset(project.default_preset, saved)) ?? FULL_PRESET;

// A default whose preset this save deletes goes with it, so a later preset with the same id is nobody's default.
export function withoutDeletedDefaults(projects: Project[], before: readonly Preset[] | undefined, now: readonly Preset[] | undefined): Project[] {
  const deleted = new Set((before ?? []).filter((p) => findPreset(p.id, now) === undefined).map((p) => p.id));
  return projects.map((project) => {
    if (project.default_preset === undefined || !deleted.has(project.default_preset)) return project;
    const { default_preset, ...rest } = project;
    void default_preset;
    return rest;
  });
}

const LoggedDefault = z.object({ id: z.string(), name: z.string() });

// One change of a saved preset (GET /api/presets/log), or of the default preset of a project (action "default"). old and
// new: absent when there is none, or when the logged values cannot be read. For "default", preset_id and name are those of
// the new default, or of the old one when it was removed.
export const PresetLogEntry = z.object({
  seq: z.number().int().positive(),
  at: Timestamp,
  action: z.enum(["added", "changed", "deleted", "default"]),
  preset_id: z.string(),
  name: z.string(),
  old: RunPreset.optional(),
  new: RunPreset.optional(),
  // Only for "default". Absent old_default or new_default: the project had, or has, none.
  project: z.object({ id: z.string(), name: z.string() }).optional(),
  old_default: LoggedDefault.optional(),
  new_default: LoggedDefault.optional(),
});
export type PresetLogEntry = z.infer<typeof PresetLogEntry>;

export const PresetLogPage = z.object({ entries: z.array(PresetLogEntry), next_before: z.number().int().positive().nullable() });
export type PresetLogPage = z.infer<typeof PresetLogPage>;

// The one way to read the preset of a run. A run without the field is "Full", also every run stored before it.
export function runPreset(run: { preset?: unknown }): Preset {
  if (run.preset === undefined) return FULL_PRESET;
  const parsed = Preset.safeParse(run.preset);
  return parsed.success ? parsed.data : UNREADABLE_PRESET;
}

// Why a run with this preset is never delivered without a person, as the detail of the decision reason "preset".
export function presetHold(preset: Preset): "unreadable" | "review_off" | "review_instructions" | undefined {
  if (preset.id === UNREADABLE_PRESET.id) return "unreadable";
  if (!preset.review) return "review_off";
  return preset.review_instructions === undefined ? undefined : "review_instructions";
}

const rounds = (n: number, what: string): string => (n === 0 ? `no ${what} round` : `at most ${n} ${what} round${n === 1 ? "" : "s"}`);

// What the preset does, in words for the user.
export function presetText(preset: RunPreset): string {
  if (preset.id === VERIFY_PRESET.id) return "Read-only: no change, no review and no delivery.";
  const review = preset.review ? `A review with ${rounds(preset.review_rounds, "fix")} for its blockers` : "No review: a person must approve";
  return `${review}. For failed gates ${rounds(preset.fix_rounds, "fix")}.`;
}

// The checks of Project.default_preset in a save. Only a new or changed value is checked: a stored one can name a preset
// that this save deletes, or one that cannot be read.
export function defaultPresetsError(stored: readonly Project[] | undefined, update: readonly ProjectUpdate[] | undefined, presets: readonly Preset[] | undefined): string | null {
  const before = new Map((stored ?? []).map((p) => [p.id, p.default_preset]));
  for (const p of update ?? []) {
    const id = p.default_preset;
    if (id != null && id !== before.get(p.id) && findPreset(id, presets) === undefined) return `projects: the project “${p.name.trim()}”: its default preset ${id} does not exist.`;
  }
  return null;
}

export const presetNameError = (name: string, others: readonly string[]): string | null => nameError("preset", name, others, RESERVED.map((r) => r.name), PRESET_LIMITS.name);

// The checks of Settings.presets in a save that the schema cannot do, in words for the user.
export function presetsUpdateError(stored: readonly Preset[] | undefined, update: readonly Preset[] | undefined, version?: number): string | null {
  if (update === undefined) return null;
  // The list replaces the stored one, as for the projects.
  if (version === undefined) return "presets: send the version of the settings you read (GET /api/settings) with a change of presets; a list without it could delete presets that another save added.";
  if (update.length > PRESET_LIMITS.saved) return `presets: at most ${PRESET_LIMITS.saved} saved presets.`;
  const before = new Map((stored ?? []).map((p) => [p.id, p]));
  const ids = new Set<string>();
  for (const [i, p] of update.entries()) {
    if (ids.has(p.id)) return `presets: two presets have the id ${p.id}.`;
    ids.add(p.id);
    if (RESERVED.some((r) => r.id === p.id)) return `presets: the id ${p.id} is reserved.`;
    if (before.get(p.id)?.name === p.name) continue;
    const error = presetNameError(p.name, update.filter((_, j) => j !== i).map((q) => q.name));
    if (error !== null) return `presets: the preset number ${i + 1}: ${error}.`;
  }
  return null;
}
