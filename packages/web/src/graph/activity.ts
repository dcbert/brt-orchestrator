import type { ActivityClass } from "./model.ts";

/**
 * The one place that decides what kind of work a tool call is. The transcript tool cards, the 2D graph and
 * the 3D scene all use it, so a colour or icon means the same thing everywhere.
 *
 *   read    Read, NotebookRead, LS: look at one known file or folder
 *   search  Grep, Glob, ToolSearch: look for something whose place is not known
 *   shell   Bash and its helpers, PowerShell, Monitor. A read-only `grep` through Bash is still "shell":
 *           the class follows the tool, never a guess about the command.
 *   edit    Edit, MultiEdit, Write, NotebookEdit: change a file
 *   agent   Agent, and Task (its older name): start a subagent
 *   web     WebFetch, WebSearch
 *   other   everything else, MCP tools (mcp__*) included, because their effect is unknown
 */
const BY_NAME: Readonly<Record<string, ActivityClass>> = {
  Read: "read",
  NotebookRead: "read",
  LS: "read",
  Grep: "search",
  Glob: "search",
  ToolSearch: "search",
  Bash: "shell",
  BashOutput: "shell",
  KillBash: "shell",
  KillShell: "shell",
  PowerShell: "shell",
  Monitor: "shell",
  Edit: "edit",
  MultiEdit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  Agent: "agent",
  Task: "agent",
  WebFetch: "web",
  WebSearch: "web",
  // Grok Build
  read_file: "read",
  list_dir: "read",
  grep: "search",
  glob: "search",
  run_terminal_command: "shell",
  search_replace: "edit",
  write: "edit",
  write_file: "edit",
  // opencode, which also has grep, glob and write
  read: "read",
  shell: "shell",
  edit: "edit",
  spawn_subagent: "agent",
  web_fetch: "web",
  web_search: "web",
};

export function activityOf(toolName: string): ActivityClass {
  return Object.hasOwn(BY_NAME, toolName) ? (BY_NAME[toolName] ?? "other") : "other";
}
