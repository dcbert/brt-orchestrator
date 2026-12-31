import { join } from "node:path";

// Runs before every test file. The tests must not depend on the git settings of the process that started
// them: a gate passes safe.bareRepository=explicit and core.fsmonitor=false through GIT_CONFIG_*, a git hook
// passes GIT_DIR, and a gate sandbox hides the user's global git config with its identity.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("GIT_") || name === "BRT_OUT") Reflect.deleteProperty(process.env, name);
}
process.env.GIT_CONFIG_GLOBAL = join(import.meta.dirname, "test.gitconfig");
process.env.GIT_CONFIG_NOSYSTEM = "1";
