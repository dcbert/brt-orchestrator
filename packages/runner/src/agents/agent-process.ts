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
  // The agent does not say when an answer of the model ends, so max_turns counts the requests that the login proxy saw.
  calls_from_proxy?: true;
  // What it puts before the name of a model.
  model_prefix?: string;
  // Instruction files and folders that it loads from the root of the clone, besides those that are guarded for every agent.
  instructions?: readonly string[];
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
  // The model of this session costs nothing, whatever is known about its requests.
  free_model?: true;
  // What this session does not see or cannot do, and the person and the agent have to know.
  notes?: string[];
  // Why the login proxy refused a request to the model because of limits.max_cost_usd, the amount that this launch may
  // spend. "unknown": an answer did not tell its cost. null: it refused none.
  over_budget?(): "spent" | "unknown" | null;
  // Another amount in the place of limits.max_cost_usd, for the whole launch.
  limit_cost?(usd: number): void;
  // The turn has ended: no request to the model is passed on any more.
  end_turn?(): void;
  // What the login proxy saw since this launch, whatever the agent says. It counts what every command in the sandbox
  // asked too. It stays readable after stop(), and can still grow
  // for ten minutes: the proxy reads an answer to its end also when the agent is gone.
  model_use?(): ModelUse;
  // After stop(): resolves when model_use() does not change any more.
  answers_ended?(): Promise<void>;
}

export interface ModelUse {
  // Requests to the model that the host answered, or that broke off. Not the ones that it refused.
  requests: number;
  // Those whose answer told its cost. The others broke off, said nothing of it or are still open.
  counted: number;
  // Those whose answer has not ended and did not tell its cost yet.
  open: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  // The highest cost of one answer.
  dearest_usd: number;
  // The proxy computes the cost itself, from prices that the owner of the worker gave. So a cost of zero is a cost.
  computed?: true;
  // A part of input_tokens.
  cached_tokens?: number;
}

// Rejects with a text for the person when the agent cannot start: no program, no login, no sandbox.
// home: names the home folder of the session, [a-z0-9-]. The same for all turns of a session and for a resume of its
// conversation, and a new one for every other session of the run.
export type LaunchAgent = (profile: AgentProfile, options: StartSessionOptions, home: string) => Promise<AgentProcess>;
