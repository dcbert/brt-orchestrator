import { FULL_PRESET, OTHER_PROJECT, VERIFY_PRESET, defaultPresetOf, projectOf, type Preset, type RunMode, type Settings } from "@brt/protocol";

type Start = { kind: "ticket" | "prompt"; repo?: string | undefined; workspace?: string | undefined; project?: string | undefined; mode?: RunMode | undefined };

// As the form of the web page: a ticket run without a preset takes the default of its project. A mode that the start
// names counts more than a default that does not fit it.
export function projectDefaultPreset(settings: Settings, input: Start): Preset | undefined {
  const repo = input.repo ?? input.workspace;
  if (input.kind !== "ticket" || input.mode === "verify" || repo === undefined) return undefined;
  const projects = settings.projects;
  const project = projects?.find((p) => p.id === input.project) ?? projectOf({ repo, workspace: input.workspace }, projects);
  const preset = defaultPresetOf(project === OTHER_PROJECT ? undefined : project, settings.presets);
  return preset.id === FULL_PRESET.id || (input.mode === "full" && preset.id === VERIFY_PRESET.id) ? undefined : preset;
}
