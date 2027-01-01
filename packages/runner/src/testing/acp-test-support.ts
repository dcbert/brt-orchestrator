import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentProfile, LaunchAgent } from "../agents/agent-process.ts";
import type { Step } from "./fake-acp-agent.ts";

const PROGRAM = fileURLToPath(new URL("./fake-acp-agent.ts", import.meta.url));

export const steps = (...list: Step[]): string => JSON.stringify(list);

export const FAKE_PROFILE: AgentProfile = { name: "grok", args: ({ model }) => (model === undefined ? [] : ["--model", model]), env: () => ({}), auth_method: "cached_token", reports_cost: true };

type Logged = Record<string, unknown> & { method?: string; params?: Record<string, unknown>; start?: string[]; pid?: number };

/** Starts the fake agent without a sandbox. env: read at each start. */
export function fakeLaunch(dir: string, env: () => Record<string, string> = () => ({})) {
  const launched: { options: Parameters<LaunchAgent>[1]; home: string; stopped: boolean }[] = [];
  const launch: LaunchAgent = async (profile, options, home) => {
    const child = spawn(process.execPath, [PROGRAM, dir, ...profile.args(options)], { stdio: "pipe", cwd: options.cwd, env: { PATH: process.env.PATH, ...env() } });
    const entry = { options, home, stopped: false };
    launched.push(entry);
    const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    return {
      child,
      cwd: options.cwd,
      stop: async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await gone;
        entry.stopped = true;
      },
    };
  };
  const log = (): Logged[] => {
    const path = join(dir, "agent.log");
    return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Logged) : [];
  };
  return { launch, launched, log, calls: (method: string) => log().filter((entry) => entry.method === method) };
}
