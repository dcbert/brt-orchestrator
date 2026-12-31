// Inherited GH_* and GITHUB_* variables that the runner's own gh calls keep (also when git starts gh as a
// credential helper). Everything else is dropped: GH_REPO picks the repository of a call without --repo, GH_DEBUG
// writes request and answer bodies into the error text, GH_PAGER, GH_BROWSER, GH_EDITOR and GH_PATH name a
// program, GH_FORCE_TTY changes the output, GH_HOST is set per call from the forge host (forge.ts). The runner sets GH_PROMPT_DISABLED and GH_NO_UPDATE_NOTIFIER itself.
// docs/architecture/environment.md lists why each one stays.
const GH_ENV_ALLOW = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  // The login the operator gave the runner, like GIT_CONFIG_GLOBAL for git.
  "GH_CONFIG_DIR",
]);
// Set by the runner for every gh call; an inherited value is replaced, so the warning does not name them.
const SET_BY_RUNNER = new Set(["GH_PROMPT_DISABLED", "GH_NO_UPDATE_NOTIFIER"]);
// Names without the GH_ prefix that gh reads too (gh help environment): DEBUG=api logs the HTTP traffic like
// GH_DEBUG, the others name a program or change the output form. Dropped for gh calls only, not for git.
const GH_CALL_DROP = ["DEBUG", "PAGER", "BROWSER", "EDITOR", "VISUAL", "CLICOLOR_FORCE", "GLAMOUR_STYLE"];

const isGh = (name: string): boolean => name.startsWith("GH_") || name.startsWith("GITHUB_");

// GH_TELEMETRY=log prints telemetry after the real error, and the runner keeps only the last lines of it.
const keeps = (env: Record<string, string | undefined>, name: string): boolean =>
  GH_ENV_ALLOW.has(name) || (name === "GH_TELEMETRY" && env.GH_TELEMETRY?.trim().toLowerCase() !== "log");

export function withoutInheritedGh(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !isGh(name) || keeps(env, name)));
}

// The environment of the runner's own gh calls.
export function ghCallEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = withoutInheritedGh(env);
  for (const name of GH_CALL_DROP) Reflect.deleteProperty(out, name);
  return out;
}

// Names only: a value can hold a token.
export function droppedGhVariables(env: Record<string, string | undefined>): string[] {
  return Object.keys(env)
    .filter((name) => isGh(name) && !keeps(env, name) && !SET_BY_RUNNER.has(name) && name !== "GH_HOST")
    .sort();
}

// The [warn] lines at runner start, as gitEnvWarnings in git-env.ts. Lines of the env file only go into the
// configuration: a GH_TOKEN there does not log gh in.
export function ghEnvWarnings(processEnv: Record<string, string | undefined>, fileEnv: Record<string, string | undefined> = {}): string[] {
  const warnings: string[] = [];
  const dropped = droppedGhVariables(processEnv);
  if (dropped.length > 0) warnings.push(`brt runner ignores these gh variables of its environment (see docs/architecture/environment.md): ${dropped.join(", ")}`);
  if (processEnv.GH_HOST !== undefined) {
    warnings.push("brt runner ignores GH_HOST of its environment: its gh calls go to FORGE_HOST of workflow.env, else to the host of the repo's origin URL");
  }
  const inFile = Object.keys(fileEnv).filter(isGh).sort();
  if (inFile.length > 0) warnings.push(`these gh variables of the env file have no effect, gh never sees them: ${inFile.join(", ")}`);
  return warnings;
}
