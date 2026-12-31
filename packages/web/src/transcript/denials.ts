import { isUnknownEvent, type FeedEvent } from "../feed/feed-event.ts";

export interface Denial {
  key: string;
  ts: string;
  tool: string;
  // The whole command or path of the call; empty when the denial names no call or the call is not in the events.
  command: string;
  reason: string;
  // The subagent type, or "main" for the main session; in a ticket run "main" carries the stage of the session.
  agent: string;
}

const COMMAND_KEYS = ["command", "file_path", "url", "query", "skill"];

export function fullToolInput(name: string, input: unknown): string {
  if (typeof input === "string") return input;
  if (typeof input !== "object" || input === null) return "";
  const record = input as Record<string, unknown>;
  const pattern = record.pattern;
  if (typeof pattern === "string" && pattern.length > 0) {
    return typeof record.path === "string" && record.path.length > 0 ? `${pattern} in ${record.path}` : pattern;
  }
  for (const key of [...COMMAND_KEYS, "path"]) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return JSON.stringify(input);
}

export function buildDenials(events: readonly FeedEvent[]): Denial[] {
  const inputs = new Map<string, { name: string; input: unknown }>();
  const agents = new Map<string, string>();
  const owners = new Map<string, string | null>();
  const stages = new Map<string, string>();
  const out: Denial[] = [];
  for (const e of [...events].sort((a, b) => a.cursor - b.cursor)) {
    if (isUnknownEvent(e)) continue;
    const { event, agent_id: agentId, session_id: sessionId, ts } = e.envelope;
    if (event.type === "tool.started") {
      inputs.set(event.tool_use_id, { name: event.name, input: event.input });
      owners.set(event.tool_use_id, agentId);
    }
    else if (event.type === "session.started" && sessionId !== null && event.stage !== undefined) stages.set(sessionId, event.stage);
    else if (event.type === "agent.started" && agentId !== null) agents.set(agentId, event.agent_type);
    else if (event.type === "policy.denied") {
      const call = event.tool_use_id === undefined ? undefined : inputs.get(event.tool_use_id);
      const owner = event.tool_use_id === undefined ? undefined : owners.get(event.tool_use_id);
      const who = owner === undefined ? agentId : owner;
      const stage = sessionId === null ? undefined : stages.get(sessionId);
      out.push({
        key: `d${e.cursor}`,
        ts,
        tool: event.name,
        command: call === undefined ? "" : fullToolInput(call.name, call.input),
        reason: event.reason,
        agent: who === null ? (stage === undefined ? "main" : `main, ${stage}`) : (agents.get(who) ?? who),
      });
    }
  }
  return out;
}

// Control and direction characters could hide or forge text in what the user pastes elsewhere.
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;
const escapeChar = (c: string) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
const plain = (text: string) => text.replace(UNSAFE, escapeChar);

// Newlines of a command are indented, so a continuation line can never look like an entry of its own.
const indented = (text: string) => plain(text).split("\n").join("\n    ");

export function denialsAsText(denials: readonly Denial[]): string {
  return denials
    .map((d) =>
      [
        `${plain(d.ts)}  ${plain(d.tool)}  (${plain(d.agent)})`,
        d.command === "" ? "  command: not recorded" : `  command: ${indented(d.command)}`,
        `  reason: ${indented(d.reason)}`,
      ].join("\n"),
    )
    .join("\n\n");
}
