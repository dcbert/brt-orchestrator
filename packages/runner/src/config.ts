import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { allowInsecureWs, hubUrlProblem, installOf } from "@brt/protocol";
import { TRACKER_NAMES } from "./forge/adapters.ts";
import { parseSandboxSettings, type SandboxSettings } from "./sandbox/sandbox.ts";
import { DEFAULT_FETCH_TIMEOUT_MS, DEFAULT_WORKSPACE_TTL_DAYS } from "./workspace/workspace.ts";

export interface RunnerConfig {
  server_url: string;
  token: string;
  machine_id: string;
  hostname: string;
  labels: string[];
  state_dir: string;
  capacity: number;
  workspace_ttl_days: number;
  // BRT_KEPT_CHANGE_DAYS: days until the file of a kept change is removed. null or absent: never.
  kept_change_days?: number | null;
  fetch_timeout_ms: number;
  // Absent: no sandbox (tests build the config by hand).
  sandbox?: SandboxSettings;
  // Set by the system unit (BRT_DEDICATED_USER=1): the runner runs as a user made for it.
  dedicated_user?: boolean;
  // Port of the hook listener on 127.0.0.1. null or absent: no listener. 0: any free port (tests).
  hook_port?: number | null;
  // Listen on the hook socket in the state folder (BRT_HOOK_SOCKET, on unless "off" or "0"). Absent: no socket.
  hook_socket?: boolean;
  // Watch terminal sessions outside the runner's repos too (folder name only).
  hook_all?: boolean;
  // BRT_WORKSPACE_NAME: how the orchestrator names this worker's workspace. Absent: the name of the workspace folder.
  workspace_name?: string;
  // The preflight at the start and then every interval_ms (null: only at the start; absent: the default hour).
  // Absent: no preflight (tests build the config by hand). ticket: BRT_PREFLIGHT_TICKET.
  preflight?: { interval_ms?: number | null; ticket?: string };
  // How it is installed, when it runs in a container (installOf).
  install?: string;
  // BRT_IDLE_DOCTOR: run the gates doctor for new and changed gates entries while no run is at work. Absent: neither
  // run nor reported (tests build the config by hand).
  idle_doctor?: boolean;
  // BRT_TRACKER: where the tickets are. Absent: TRACKER of workflow.env, else GitHub.
  tracker?: string;
}

export const DEFAULT_HOOK_PORT = 7411;

function hookPort(value: string | undefined): number | null {
  if (value === undefined || value === "") return DEFAULT_HOOK_PORT;
  if (value === "0" || value === "off") return null;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`BRT_HOOK_PORT must be a port number, 0 or off (got "${value}")`);
  return port;
}

export const DEFAULT_KEPT_CHANGE_DAYS = 90;
const MAX_KEPT_CHANGE_DAYS = 36_500;

function keptChangeDays(value: string | undefined): number | null {
  if (value === undefined || value === "") return DEFAULT_KEPT_CHANGE_DAYS;
  if (value === "0" || value === "off") return null;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > MAX_KEPT_CHANGE_DAYS) throw new Error(`BRT_KEPT_CHANGE_DAYS must be a number of days (1 to ${MAX_KEPT_CHANGE_DAYS}), 0 or off (got "${value}")`);
  return days;
}

function trackerName(value: string | undefined): string | undefined {
  const name = value?.trim().toLowerCase();
  if (!name) return undefined;
  if (!TRACKER_NAMES.includes(name)) throw new Error(`BRT_TRACKER must be ${TRACKER_NAMES.join(" or ")} (got "${value}")`);
  return name;
}

export const DEFAULT_PREFLIGHT_INTERVAL_MS = 3_600_000;

// Minutes; 0 or off: only at the start.
function preflightInterval(value: string | undefined): number | null {
  if (value === undefined || value === "") return DEFAULT_PREFLIGHT_INTERVAL_MS;
  if (value === "0" || value === "off") return null;
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10_080) throw new Error(`BRT_PREFLIGHT_INTERVAL_MIN must be a number of minutes (1 to 10080), 0 or off (got "${value}")`);
  return minutes * 60_000;
}

function onUnlessOff(name: string, value: string | undefined): boolean {
  if (value === undefined || value === "" || value === "on" || value === "1") return true;
  if (value === "0" || value === "off") return false;
  throw new Error(`${name} must be on, 1, off or 0 (got "${value}")`);
}

// Docker names a container by its id, which no person chose: show such a machine by the name it has everywhere else.
export const shownHostname = (host: string, machineId: string): string => (/^[0-9a-f]{12}$/.test(host) ? machineId : host);

// token_required false: for commands that do not talk to the server (the doctor); the token is then "".
export function loadConfig(env: NodeJS.ProcessEnv, options: { token_required?: boolean; container?: boolean } = {}): RunnerConfig {
  const token = env.BRT_RUNNER_TOKEN ?? "";
  if (!token && options.token_required !== false) throw new Error("BRT_RUNNER_TOKEN is required");
  const capacity = env.BRT_CAPACITY === undefined ? 2 : Number(env.BRT_CAPACITY);
  if (!Number.isInteger(capacity) || capacity < 1) throw new Error("BRT_CAPACITY must be a positive integer");
  const ttlDays = env.BRT_WORKSPACE_TTL_DAYS === undefined ? DEFAULT_WORKSPACE_TTL_DAYS : Number(env.BRT_WORKSPACE_TTL_DAYS);
  if (!Number.isFinite(ttlDays) || ttlDays <= 0) throw new Error("BRT_WORKSPACE_TTL_DAYS must be a positive number of days");
  const fetchTimeout = env.BRT_FETCH_TIMEOUT_MS === undefined ? DEFAULT_FETCH_TIMEOUT_MS : Number(env.BRT_FETCH_TIMEOUT_MS);
  if (!Number.isInteger(fetchTimeout) || fetchTimeout < 1) throw new Error("BRT_FETCH_TIMEOUT_MS must be a positive integer");
  const server_url = env.BRT_SERVER_URL ?? "ws://127.0.0.1:7400";
  const hubProblem = hubUrlProblem(server_url, allowInsecureWs(env.BRT_ALLOW_INSECURE_WS));
  if (hubProblem !== null) throw new Error(hubProblem);
  const machineId = env.BRT_MACHINE_ID ?? hostname();
  const config: RunnerConfig = {
    server_url,
    token,
    machine_id: machineId,
    hostname: shownHostname(hostname(), machineId),
    labels: (env.BRT_LABELS ?? "")
      .split(",")
      .map((label) => label.trim())
      .filter(Boolean),
    state_dir: env.BRT_STATE_DIR ?? join(homedir(), ".local", "share", "brt"),
    capacity,
    workspace_ttl_days: ttlDays,
    kept_change_days: keptChangeDays(env.BRT_KEPT_CHANGE_DAYS),
    fetch_timeout_ms: fetchTimeout,
    sandbox: parseSandboxSettings(env),
    dedicated_user: env.BRT_DEDICATED_USER === "1",
    hook_port: hookPort(env.BRT_HOOK_PORT),
    hook_socket: onUnlessOff("BRT_HOOK_SOCKET", env.BRT_HOOK_SOCKET),
    hook_all: env.BRT_HOOK_ALL === "1",
  };
  config.idle_doctor = onUnlessOff("BRT_IDLE_DOCTOR", env.BRT_IDLE_DOCTOR);
  const tracker = trackerName(env.BRT_TRACKER);
  if (tracker !== undefined) config.tracker = tracker;
  if (env.BRT_WORKSPACE_NAME) config.workspace_name = env.BRT_WORKSPACE_NAME;
  const install = installOf(env, options.container ?? (existsSync("/.dockerenv") || existsSync("/run/.containerenv")));
  if (install !== undefined) config.install = install;
  config.preflight = { interval_ms: preflightInterval(env.BRT_PREFLIGHT_INTERVAL_MIN) };
  if (env.BRT_PREFLIGHT_TICKET) config.preflight.ticket = env.BRT_PREFLIGHT_TICKET.trim();
  return config;
}

export const defaultEnvFile = (home: string = homedir()) => join(home, ".config", "brt", "runner.env");

// KEY=value lines and # comments. No shell expansion; one pair of matching outer quotes is removed.
export function parseEnvFile(text: string, path: string): Record<string, string> {
  const values: Record<string, string> = {};
  text.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(trimmed);
    if (!match) throw new Error(`${path}:${index + 1}: expected KEY=value`);
    let value = (match[2] ?? "").trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1);
    values[match[1] as string] = value;
  });
  return values;
}

// The database of a server on this machine, when the runner's environment names it. A relative path is read from the
// folder the runner started in, as the server does with its own.
export function serverDatabase(env: NodeJS.ProcessEnv): string | null {
  return env.BRT_DB === undefined || env.BRT_DB === "" || env.BRT_DB === ":memory:" ? null : resolve(env.BRT_DB);
}

// The env file holds the token. Values from the process environment win over the file.
export function loadEnvFile(env: NodeJS.ProcessEnv, home: string = homedir()): { env: NodeJS.ProcessEnv; file: string | null } {
  const explicit = env.BRT_ENV_FILE;
  const path = explicit || defaultEnvFile(home);
  if (!existsSync(path)) {
    if (explicit) throw new Error(`BRT_ENV_FILE ${path} does not exist`);
    return { env, file: null };
  }
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) {
    throw new Error(`${path} holds the runner token and can be read by group or others (mode ${mode.toString(8)}). Run: chmod 600 ${path}`);
  }
  return { env: { ...parseEnvFile(readFileSync(path, "utf8"), path), ...env }, file: path };
}
