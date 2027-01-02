import { AGENT_TITLES, type AgentName } from "@brt/protocol";
import { INSTRUCTIONS_GUARDED } from "../workspace/guard.ts";
import type { AgentProfile } from "./agent-process.ts";
import { OPENCODE_PROVIDER } from "./opencode.ts";

const grok: AgentProfile = {
  name: "grok",
  // The sandbox is the limit, so Grok asks for nothing. Without --no-leader it could join a process outside of it.
  args: ({ model }) => ["agent", ...(model === undefined ? [] : ["--model", model]), "--always-approve", "--no-leader", "stdio"],
  env: (model_url) => ({
    GROK_CLI_CHAT_PROXY_BASE_URL: new URL(model_url).pathname === "/" ? new URL("/v1", model_url).href : model_url,
    GROK_DISABLE_AUTOUPDATER: "1",
    GROK_DISABLE_EXPERIMENTS: "1",
    GROK_TELEMETRY_ENABLED: "false",
    GROK_TELEMETRY_TRACE_UPLOAD: "false",
    GROK_FEEDBACK_ENABLED: "0",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    // Notes of one run must not reach another one.
    GROK_MEMORY: "0",
    // Their work and their cost do not show in the messages of the session.
    GROK_SUBAGENTS: "0",
    GROK_WORKFLOWS: "0",
    GROK_GOAL: "0",
    // Calls to the model after the end of a turn, when its process is stopped.
    GROK_TURN_SUMMARY: "0",
    GROK_TITLE_REFRESH: "0",
    GROK_SESSION_RECAP: "0",
    GROK_PROMPT_SUGGESTIONS: "0",
    // Nobody is there to answer.
    GROK_ASK_USER_QUESTION: "0",
    GROK_CLAUDE_MCPS_ENABLED: "false",
    GROK_CURSOR_MCPS_ENABLED: "false",
    GROK_CURSOR_HOOKS_ENABLED: "false",
    // .cursor and .cursorrules are not guarded, so a session could write rules there for its review.
    GROK_CURSOR_RULES_ENABLED: "false",
    GROK_CURSOR_AGENTS_ENABLED: "false",
    GROK_CURSOR_SKILLS_ENABLED: "false",
  }),
  auth_method: "cached_token",
  reports_cost: true,
  instructions: ["Agents.md", "Claude.md", "AGENT.md", ".grok/rules", ".claude/rules"],
};

// Its configuration depends on the worker and the session, so its sandbox makes it (opencode.ts).
const opencode: AgentProfile = {
  name: "opencode",
  args: () => ["acp"],
  env: () => ({}),
  calls_from_proxy: true,
  model_prefix: `${OPENCODE_PROVIDER}/`,
};

// Every agent but Claude, which has a driver of its own.
export const AGENT_PROFILES: Readonly<Record<Exclude<AgentName, "claude">, AgentProfile>> = { grok, opencode };

/** The paths in the root of a clone that tell this agent what to do. A later session loads them, so none may change. */
export const instructionPaths = (agent: AgentName | undefined): readonly string[] => (agent === undefined || agent === "claude" ? INSTRUCTIONS_GUARDED : [...INSTRUCTIONS_GUARDED, ...(AGENT_PROFILES[agent].instructions ?? [])]);

// The name of the program in texts for a person.
export const agentTitle = (agent: AgentName): string => (agent === "claude" ? "Claude Code" : AGENT_TITLES[agent]);

/** What a session of such an agent can do. The whole agent runs in the sandbox, its file tools too. */
export function agentSandboxNote(options: { agent?: AgentName; write: boolean; network: boolean }): string {
  const place = options.write
    ? `You and every command you run are in a sandbox. You may run any command. You can write only inside the clone and $BRT_OUT. The .git folder, .claude, .mcp.json and the instruction files of the top folder (AGENTS.md, CLAUDE.md and every other one that you load by itself${options.agent === "opencode" ? "" : ", also in .grok/rules"}) are read-only, and making a new one ends the run: git status, diff, log and show work, and git add, commit, stash, checkout, branches and push fail. The runner makes the commit from the files of the clone.`
    : "You and every command you run are in a sandbox where the clone is read-only. This session only reads: do not try to change a file.";
  const net = options.network ? "The network reaches public addresses only, not this machine or its local network." : "There is no network except for your own model service, so installing a new package fails.";
  return `${place} ${net} When your turn ends, every process you started is ended, so do not leave work in the background. Nobody answers questions during your turn: choose your recommended option and record it as an open decision.`;
}
