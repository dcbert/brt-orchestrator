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
  // The agent says the cost of each turn, so a cost of zero for a turn with work of the model is not believed.
  reports_cost?: true;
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
  // What the login proxy saw since this launch, whatever the agent says. It counts what every command in the sandbox
  // asked too. It stays readable after stop().
  model_use?(): ModelUse;
}

export interface ModelUse {
  // Requests to the model that were passed on.
  requests: number;
  // Those whose answer told its usage. The others were cut, failed or are still open, and can have cost something.
  counted: number;
  input_tokens: number;
  output_tokens: number;
  // Only the part that the service put into its answers; 0 when it told none.
  cost_usd: number;
}

// Rejects with a text for the person when the agent cannot start: no program, no login, no sandbox.
// home: names the home folder of the session, [a-z0-9-]. The same for all turns of a session and for a resume of its
// conversation, and a new one for every other session of the run.
export type LaunchAgent = (profile: AgentProfile, options: StartSessionOptions, home: string) => Promise<AgentProcess>;
