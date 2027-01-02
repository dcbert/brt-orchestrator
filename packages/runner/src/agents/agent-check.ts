import { execFile } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { AGENT_TITLES, type AgentName, type MachineAgent } from "@brt/protocol";
import { real, type ResolvedSandbox } from "../sandbox/sandbox.ts";
import { OPENCODE_QUIET_ENV, askModels, keyPlace, opencodeSettings } from "./opencode.ts";
import { GROK_LOGIN_FILE, GROK_QUIET_ENV, grokLoginProblem, noGrokLogin, readGrokLogin } from "./agent-login.ts";

// Which coding agents this worker has besides Claude, and whether they can start. Calls no model. Only opencode
// asks a host: its service for the list of models.

export type OtherAgent = Exclude<AgentName, "claude">;

const VERSION_TIMEOUT_MS = 5_000;
const MAX_PROBLEM = 500;

// The variable that names the program, its name on PATH, and where its installer puts it, below the home folder.
const PROGRAMS: Readonly<Record<OtherAgent, { variable: string; name: string; home: string }>> = {
  grok: { variable: "BRT_GROK_BIN", name: "grok", home: join(".grok", "bin", "grok") },
  opencode: { variable: "BRT_OPENCODE_BIN", name: "opencode", home: join(".opencode", "bin", "opencode") },
};

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export type FoundProgram = { path: string } | { problem: string } | null;

/** The real path of the agent's program. null: the worker does not have it. */
export function findProgram(agent: OtherAgent, env: NodeJS.ProcessEnv, home: string): FoundProgram {
  const { variable, name, home: installed } = PROGRAMS[agent];
  const named = env[variable];
  if (named !== undefined && named !== "") {
    return isAbsolute(named) && executable(named) ? { path: real(named) } : { problem: `${variable} does not name a program: give the full path of ${name}` };
  }
  // A relative folder of PATH would depend on where the runner was started.
  const places = [...(env.PATH ?? "").split(delimiter).filter(isAbsolute).map((dir) => join(dir, name)), join(home, installed)];
  const found = places.find(executable);
  return found === undefined ? null : { path: real(found) };
}

/** Why no agent of this kind can start on the worker, whatever its login. null: the sandbox is there. */
export function agentSandboxProblem(agent: OtherAgent, sandbox: ResolvedSandbox | null, platform: string = process.platform): string | null {
  if (platform === "linux" && sandbox?.gates) return null;
  return `${AGENT_TITLES[agent]} runs only in the gate sandbox of BRT, which is off or does not work on this worker. Install bubblewrap, and do not set BRT_SANDBOX to off`;
}

export interface AgentCheckOptions {
  sandbox: ResolvedSandbox | null;
  env: NodeJS.ProcessEnv;
  home: string;
  state_dir: string;
  version_timeout_ms?: number;
}

function programVersion(path: string, options: AgentCheckOptions): Promise<string | null> {
  mkdirSync(options.state_dir, { recursive: true, mode: 0o700 });
  // Its own empty home folder: the question must not read or change a configuration.
  const dir = mkdtempSync(join(options.state_dir, "agent-version-"));
  return new Promise<string | null>((resolve) => {
    const env = { ...GROK_QUIET_ENV, ...OPENCODE_QUIET_ENV, HOME: dir, PATH: options.env.PATH ?? "/usr/bin:/bin" };
    const child = execFile(path, ["--version"], { cwd: dir, env, timeout: options.version_timeout_ms ?? VERSION_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 64 * 1024 }, (err, stdout) =>
      resolve(err ? null : (/\d+\.\d+[\w.+-]{0,60}/.exec(stdout)?.[0] ?? "")),
    );
    child.stdin?.end();
  }).finally(() => rmSync(dir, { recursive: true, force: true }));
}

// What keeps the agent from its model. null: nothing.
const notReady: Readonly<Record<OtherAgent, (options: AgentCheckOptions) => Promise<string | null>>> = {
  async grok({ home, env }) {
    const login = readGrokLogin(join(home, GROK_LOGIN_FILE));
    if (login === null) return noGrokLogin(env);
    return !login.renewable && login.expires_at !== undefined && login.expires_at <= Date.now() ? grokLoginProblem(env) : null;
  },
  async opencode({ env, home, state_dir, sandbox, version_timeout_ms }) {
    const settings = opencodeSettings(env, keyPlace(home, state_dir, sandbox));
    if ("problem" in settings) return settings.problem;
    const facts = await askModels(settings, version_timeout_ms);
    return "problem" in facts ? facts.problem : null;
  },
};

/** Makes the check. What a program said about its version is kept for as long as its file stays the same. */
export function createAgentCheck(options: AgentCheckOptions): () => Promise<MachineAgent[]> {
  const versions = new Map<string, string>();
  const one = async (agent: OtherAgent): Promise<MachineAgent[]> => {
    const not = (problem: string, version?: string): MachineAgent[] => [{ name: agent, ...(version ? { version } : {}), ready: false, problem: problem.slice(0, MAX_PROBLEM) }];
    const found = findProgram(agent, options.env, options.home);
    if (found === null) return [];
    if ("problem" in found) return not(found.problem);
    const info = statSync(found.path);
    const key = `${found.path} ${info.size} ${info.mtimeMs}`;
    const version = versions.get(key) ?? (await programVersion(found.path, options));
    if (version === null) return not(`the program of ${AGENT_TITLES[agent]} did not start or gave no answer to --version`);
    versions.set(key, version);
    const sandbox = agentSandboxProblem(agent, options.sandbox);
    if (sandbox !== null) return not(sandbox, version);
    const problem = await notReady[agent](options);
    if (problem !== null) return not(problem, version);
    return [{ name: agent, ...(version ? { version } : {}), ready: true }];
  };
  return async () => (await Promise.all((Object.keys(PROGRAMS) as OtherAgent[]).map((agent) => one(agent).catch(() => [])))).flat();
}
