// Inherited GIT_* variables that stay. Everything else of the runner's own environment is dropped: GIT_DIR,
// GIT_WORK_TREE or GIT_INDEX_FILE point git at another repository, and GIT_CONFIG_PARAMETERS ranks above
// GIT_CONFIG_COUNT, so it could undo SAFE_GIT_CONFIG. Config files rank below both, so the GIT_CONFIG_GLOBAL
// and GIT_CONFIG_SYSTEM files cannot. docs/architecture/environment.md lists why each one stays.
const GIT_ENV_ALLOW = new Set([
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
  "GIT_HTTP_PROXY_AUTHMETHOD",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  // These run nothing and point nowhere. GIT_ALLOW_PROTOCOL replaces every protocol.*.allow setting, so it
  // would turn ext on again over SAFE_GIT_CONFIG: ext is taken out of it.
  "GIT_ALLOW_PROTOCOL",
  "GIT_PROTOCOL_FROM_USER",
  "GIT_CEILING_DIRECTORIES",
  "GIT_NO_LAZY_FETCH",
  "GIT_LFS_SKIP_SMUDGE",
  "GIT_TERMINAL_PROMPT",
]);
// Also kept for the runner's own git and gh calls, not for sessions, gates and setup steps: they run a
// command of their own choice (ssh, proxy, git programs) or hold a client certificate.
const RUNNER_GIT_ENV_ALLOW = new Set([
  ...GIT_ENV_ALLOW,
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_SSH_VARIANT",
  "GIT_PROXY_COMMAND",
  "GIT_SSL_CERT",
  "GIT_SSL_KEY",
  "GIT_SSL_CERT_PASSWORD_PROTECTED",
  "GIT_EXEC_PATH",
]);

export type GitEnvScope = "runner" | "session";

const withoutExt = (list: string): string =>
  list
    .split(":")
    .filter((name) => name.trim().toLowerCase() !== "ext")
    .join(":");

export function withoutInheritedGit(env: Record<string, string | undefined>, scope: GitEnvScope): Record<string, string | undefined> {
  const allow = scope === "runner" ? RUNNER_GIT_ENV_ALLOW : GIT_ENV_ALLOW;
  const out = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("GIT_") || allow.has(name)));
  if (out.GIT_ALLOW_PROTOCOL !== undefined) out.GIT_ALLOW_PROTOCOL = withoutExt(out.GIT_ALLOW_PROTOCOL);
  return out;
}

// For the warning at runner start: names only, a value can hold a token.
export function droppedGitVariables(env: Record<string, string | undefined>): string[] {
  const dropped = Object.keys(env).filter((name) => name.startsWith("GIT_") && !RUNNER_GIT_ENV_ALLOW.has(name));
  const allowed = env.GIT_ALLOW_PROTOCOL;
  if (allowed !== undefined && withoutExt(allowed) !== allowed) dropped.push("GIT_ALLOW_PROTOCOL (its ext entry)");
  return dropped.sort();
}

// The runner clones the source checkout over the file transport; these settings make every run fail there.
export function refusesFileTransport(env: Record<string, string | undefined>): boolean {
  const allowed = env.GIT_ALLOW_PROTOCOL;
  if (allowed !== undefined) return !withoutExt(allowed).split(":").some((name) => name.trim().toLowerCase() === "file");
  return env.GIT_PROTOCOL_FROM_USER === "0";
}

// The [warn] lines at runner start. processEnv is the runner's own environment; fileEnv holds only the lines of
// its env file, which go into the configuration and never reach git. Names only: a value can hold a token.
export function gitEnvWarnings(processEnv: Record<string, string | undefined>, fileEnv: Record<string, string | undefined> = {}): string[] {
  const warnings: string[] = [];
  const dropped = droppedGitVariables(processEnv);
  if (dropped.length > 0) warnings.push(`brt runner ignores these git variables of its environment (see docs/architecture/environment.md): ${dropped.join(", ")}`);
  if (refusesFileTransport(processEnv)) {
    warnings.push(
      "GIT_ALLOW_PROTOCOL or GIT_PROTOCOL_FROM_USER=0 refuses the file transport; every run will fail when it clones the source checkout (transport 'file' not allowed). Add file to GIT_ALLOW_PROTOCOL.",
    );
  }
  const inFile = Object.keys(fileEnv).filter((name) => name.startsWith("GIT_")).sort();
  if (inFile.length > 0) warnings.push(`these git variables of the env file have no effect, git never sees them: ${inFile.join(", ")}`);
  return warnings;
}
