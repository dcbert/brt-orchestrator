import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { AgentName } from "@brt/protocol";
import type { StartSessionOptions } from "@brt/testkit";

// What joins the ACP driver (acp-driver.ts) to the sandbox that its agent runs in (agent-sandbox.ts). The driver knows
// the protocol and nothing of mounts or logins; the sandbox knows nothing of ACP.

export interface AgentProfile {
  name: AgentName;
  // Arguments of the agent's program for ACP over stdio.
  args(options: Pick<StartSessionOptions, "model">): string[];
  // Environment inside the sandbox besides the one that every agent gets. model_url: the address of the login proxy there.
  env(model_url: string): Record<string, string>;
  // The ACP authentication method to call after initialize.
  auth_method?: string;
}

export interface AgentProcess {
  child: ChildProcessWithoutNullStreams;
  // The run workspace as the agent sees it.
  cwd: string;
  // Ends the process and everything it started, and closes the login proxy of this session. Safe to call twice.
  stop(): Promise<void>;
  // Set while the service refuses the login of the worker: a text for the person, who has to log in again. An agent may
  // show only a part of what the login proxy answered, so the driver puts this text on the turn that failed.
  login_problem?(): string | null;
}

// Rejects with a text for the person when the agent cannot start: no program, no login, no sandbox.
export type LaunchAgent = (profile: AgentProfile, options: StartSessionOptions) => Promise<AgentProcess>;
