import type { Limits } from "@brt/protocol";

// A raw message as the driver produced it (for the real driver: one SDK message, unchanged).
export type DriverMessage = { type: string } & Record<string, unknown>;

export type MemoryOp = "search" | "expand";

export const POLICY_DENIED = "brt.policy_denied";

// Not SDK messages. RESUMED comes before the first message of a resumed session: total_cost_usd and modelUsage are what
// Claude Code carries over from the earlier one, and counts again in every result. RESUME_FAILED (reason: text): the
// conversation was not loaded, and what follows is a new session without it.
export const RESUMED = "brt.resumed";
export const RESUME_FAILED = "brt.resume_failed";

// Not an SDK message: the driver's own policy refused a tool call. It travels in the same stream as the
// SDK messages, so a recording keeps it in place and the fake driver replays it.
export interface PolicyDeniedMessage {
  type: typeof POLICY_DENIED;
  name: string;
  reason: string;
  tool_use_id?: string;
  // Set when a subagent made the call: the same id as the agent_id on that subagent's SDK messages.
  agent_id?: string;
  session_id?: string;
  [key: string]: unknown;
}

// Where a session may write. Without it the session is read-only.
export interface WorkspaceAccess {
  // Real path of the run workspace.
  root: string;
  // Real paths inside it that stay read-only (kit files the runner copied in).
  protected: string[];
  // Workspace runs: the real paths of the clones below root. The session may write inside them and nowhere else.
  clones?: string[];
}

export interface BashCall {
  // The command did not end within its timeout and goes on in the background.
  backgrounded: boolean;
}

export interface StartSessionOptions {
  cwd: string;
  model?: string | undefined;
  limits: Limits;
  prompt: string;
  // Client uuid of the first prompt. Claude Code echoes it on the result of the turn that consumed it.
  prompt_uuid?: string | undefined;
  workspace?: WorkspaceAccess | undefined;
  // Real path of the run directory (the clone and the files above it). The session may read only there.
  run_dir?: string | undefined;
  // Added to the environment of the Claude Code process.
  env?: Record<string, string> | undefined;
  // Bash timeout of the session in ms: both the default of a call and its maximum. Set by the runner, last, so that
  // options.env cannot change it.
  bash_timeout_ms?: number | undefined;
  // Commands the session may run with Bash besides the read-only ones: exact text after trimming.
  allowed_commands?: string[] | undefined;
  // Called after every Bash call that ran to its end or moved to the background, also one of a subagent, before
  // the session goes on. Not called for a call stopped by an interrupt. The caller ends the session itself: Claude
  // Code honours a stop answer only for a main-thread call that did not fail.
  after_bash?: ((call: BashCall) => string | null) | undefined;
  // Real paths the Bash tool may not write when the session sandbox is on, besides .git, .claude and .mcp.json of cwd.
  deny_write?: string[] | undefined;
  // Bash may run any command when the driver runs it in the session sandbox. Without that sandbox, or for a
  // session without a workspace, Bash keeps the read-only shell.
  general_shell?: boolean | undefined;
  // Real paths of the clones of the run. In the read-only shell `git -C` may name the top folder of one of them.
  git_clones?: string[] | undefined;
  // Folders under the home folder, relative to it, that the repo's gates.json opens for its gates (checked by
  // the runner). The session sandbox shows them read-only.
  home_read?: string[] | undefined;
  // A home folder inside the run for the Bash commands of a sandboxed session, which may write it, and the file that sets
  // HOME to it. Claude Code itself keeps the home folder of the runner.
  shell_home?: { dir: string; env_file: string } | undefined;
  // The session gets the two memory tools (MEMORY_TOOLS), and a call is answered with this text. Unset: no memory tools.
  memory?: ((op: MemoryOp, input: Record<string, unknown>) => Promise<string>) | undefined;
  // Go on with the conversation of an ended session of the same cwd: the new session gets a copy of it under an id of
  // its own and reads resume.prompt instead of prompt. limits.max_cost_usd counts only what the new session spends.
  // When the conversation cannot be loaded, the driver starts with `prompt` and says RESUME_FAILED.
  resume?: { session_id: string; prompt: string } | undefined;
}

export interface DriverSession {
  // SDK messages plus PolicyDeniedMessage. Ends when the session is over. Throws when the driver fails for good.
  readonly messages: AsyncIterable<DriverMessage>;
  // uuid: as prompt_uuid, for this message.
  send(text: string, uuid?: string): void;
  interrupt(): Promise<void>;
  stop(): Promise<void>;
}

export interface SessionDriver {
  start(options: StartSessionOptions): DriverSession;
}
