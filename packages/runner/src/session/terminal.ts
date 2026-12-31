import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type { Event, RunnerFrame, ServerFrame } from "@brt/protocol";
import type { HookRequest } from "./hook-listener.ts";
import { toolOutputText, type MappedEvent } from "./mapping.ts";
import { collectSecretValues, redactText, redactValue, secretValuesFromEnv } from "./redact.ts";
import type { RepoMap } from "../workspace/repos.ts";

export const TERMINAL_PREFIX = "term-";
export const MAX_TERMINAL_SESSIONS = 20;
export const TERMINAL_IDLE_MS = 12 * 60 * 60_000;
const MAX_KNOWN_SESSIONS = 1000;
const SECRET_REFRESH_MS = 5_000;

export type TerminalFrame = Extract<RunnerFrame, { type: "terminal.session" }>;

export const isTerminalRun = (runId: string): boolean => runId.startsWith(TERMINAL_PREFIX);

// Claude Code keeps the session id when a session is continued after its end (--continue, --resume), so each part
// after an end is a run of its own.
export const terminalRunId = (sessionId: string, part: number): string => `${TERMINAL_PREFIX}${sessionId}${part === 0 ? "" : `-${part}`}`;

type TerminalRefused = Extract<ServerFrame, { type: "terminal.refused" }>;

interface Open {
  frame: TerminalFrame;
  part: number;
  last_seen: number;
  // Subagents that have an agent.started.
  agents: Set<string>;
  // Real directory of the session. The frame cwd may be only a folder name.
  dir: string;
}

export interface TerminalOptions {
  repos: RepoMap;
  // Sessions the runner starts itself work below these folders.
  own_roots: string[];
  hook_all: boolean;
  // Open sessions are kept here, so a restart sends their frames again. null: memory only.
  file: string | null;
  emit: (runId: string, sessionId: string, agentId: string | null, event: Event) => void;
  announce: (frame: TerminalFrame) => void;
  log: (level: "info" | "warn" | "error", message: string, runId?: string) => void;
  now?: () => number;
  // Credential files under this home folder, and secret-named variables in env, are removed from hooks.
  home?: string;
  env?: NodeJS.ProcessEnv;
  known_secrets?: readonly string[];
}

const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

const within = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

// What a tool returned, as the text the SDK path would show: strings as they are, a shell result as its output.
// Secrets are removed before the size cap, so a token cut in half at the cap cannot remain.
export function hookToolOutput(response: unknown, known: readonly string[] = []): { output: string; truncated: boolean } {
  if (response && typeof response === "object" && !Array.isArray(response)) {
    const r = response as Record<string, unknown>;
    if (typeof r.stdout === "string" || typeof r.stderr === "string") {
      const text = [r.stdout, r.stderr].filter((part) => typeof part === "string" && part !== "").join("\n");
      return toolOutputText(redactText(text, known));
    }
  }
  if (typeof response === "string") return toolOutputText(redactText(response, known));
  return toolOutputText(redactValue(response, known));
}

/**
 * Sessions a person started in a terminal on this worker, seen through Claude Code hooks. Read-only: the runner
 * never answers a hook with a decision and has no handle on the session.
 */
export class TerminalSessions {
  private options: TerminalOptions;
  private open = new Map<string, Open>();
  // Frames of sessions that ended, kept while their events may still wait in the spool.
  private ended = new Map<string, TerminalFrame>();
  // Per session id: the part that the next hook belongs to. Kept after the session ends or is forgotten.
  private parts = new Map<string, number>();
  // Sessions the server refused to watch, with their part. Ignored until they end.
  private refusedParts = new Map<string, number>();
  private repoRoots: [string, string][];
  private ownRoots: string[];
  private now: () => number;
  private capWarned = false;
  private secretWarned = false;
  private envSecrets: string[] | null = null;
  private fileSecrets = new Map<string, { at: number; values: string[] }>();

  constructor(options: TerminalOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.repoRoots = [...options.repos].map(([alias, path]) => [alias, real(path)] as [string, string]).sort((a, b) => b[1].length - a[1].length);
    this.ownRoots = options.own_roots.map(real);
    const saved = this.load();
    for (const [id, part] of saved.parts) this.parts.set(id, part);
    for (const item of saved.open) {
      const part = this.parts.get(item.frame.session_id) ?? 0;
      this.open.set(item.frame.session_id, { frame: item.frame, part, last_seen: item.last_seen, agents: new Set(), dir: isAbsolute(item.frame.cwd) ? item.frame.cwd : "" });
    }
  }

  runIds(): string[] {
    return [...this.open.values()].map((s) => s.frame.run_id);
  }

  frames(): TerminalFrame[] {
    return [...this.open.values()].map((s) => s.frame);
  }

  endedFrames(): TerminalFrame[] {
    return [...this.ended.values()];
  }

  forget(runId: string): void {
    this.ended.delete(runId);
  }

  // The server will not watch this run. After an end, the next hook starts the next part; after a refusal for a limit
  // or a bad frame, the session is ignored until it ends.
  refused(frame: TerminalRefused): void {
    const session = [...this.open.values()].find((s) => s.frame.run_id === frame.run_id);
    this.ended.delete(frame.run_id);
    if (!session) return;
    const id = session.frame.session_id;
    this.open.delete(id);
    if (frame.cause === "ended") this.setPart(id, session.part + 1);
    else this.refusedParts.set(id, session.part);
    if (this.refusedParts.size > MAX_KNOWN_SESSIONS) this.refusedParts.delete(this.refusedParts.keys().next().value as string);
    this.options.log("warn", `the server does not watch terminal session ${frame.run_id}: ${frame.reason}`, frame.run_id);
    this.save();
  }

  // Forgets sessions with no hook for TERMINAL_IDLE_MS. The server ends their runs on its own; a later hook of the
  // session goes on in the same run, which the server opens again.
  sweep(): void {
    const now = this.now();
    let changed = false;
    for (const [id, session] of this.open) {
      if (now - session.last_seen <= TERMINAL_IDLE_MS) continue;
      this.open.delete(id);
      changed = true;
    }
    if (changed) this.save();
  }

  handle(request: HookRequest): void {
    const p = request.payload;
    const sessionId = str(p.session_id);
    const hook = str(p.hook_event_name);
    const cwd = str(p.cwd);
    if (!sessionId || !hook || !/^[A-Za-z0-9._-]{1,180}$/.test(sessionId)) return;
    if (request.brt_run_id !== "") return;
    const refusedPart = this.refusedParts.get(sessionId);
    if (refusedPart !== undefined) {
      if (hook !== "SessionEnd") return;
      this.refusedParts.delete(sessionId);
      this.setPart(sessionId, refusedPart + 1);
      this.save();
      return;
    }
    let session = this.open.get(sessionId);
    if (!session) {
      if (hook === "SessionEnd" || !cwd) return;
      const started = this.start(sessionId, cwd, p);
      if (!started) return;
      session = started;
    }
    if (cwd) session.dir = real(cwd);
    session.last_seen = this.now();
    const runId = session.frame.run_id;
    for (const mapped of this.map(session, hook, p)) this.options.emit(runId, sessionId, mapped.agent_id, mapped.event);
    if (hook === "SessionEnd") {
      this.open.delete(sessionId);
      this.ended.set(runId, session.frame);
      if (this.ended.size > 100) this.ended.delete(this.ended.keys().next().value as string);
      this.setPart(sessionId, session.part + 1);
      this.save();
    }
  }

  private start(sessionId: string, rawCwd: string, p: Record<string, unknown>): Open | null {
    const cwd = real(rawCwd);
    if (this.ownRoots.some((root) => within(root, cwd))) return null;
    const repo = this.repoRoots.find(([, path]) => within(path, cwd))?.[0];
    if (!repo && !this.options.hook_all) return null;
    if (this.open.size >= MAX_TERMINAL_SESSIONS) {
      if (!this.capWarned) this.options.log("warn", `already watching ${MAX_TERMINAL_SESSIONS} terminal sessions; new ones are ignored until one ends`);
      this.capWarned = true;
      return null;
    }
    this.capWarned = false;
    // Outside the runner's repos only the folder name is sent.
    const shown = repo ? cwd : basename(cwd) || "/";
    const part = this.parts.get(sessionId) ?? 0;
    const frame: TerminalFrame = { type: "terminal.session", run_id: terminalRunId(sessionId, part), session_id: sessionId, cwd: shown, started_at: new Date(this.now()).toISOString() };
    if (repo) frame.repo = repo;
    if (part > 0) frame.continues = terminalRunId(sessionId, part - 1);
    const session: Open = { frame, part, last_seen: this.now(), agents: new Set(), dir: cwd };
    this.open.set(sessionId, session);
    this.setPart(sessionId, part);
    this.save();
    this.options.announce(frame);
    const event: Event = { type: "session.started", model: str(p.model) ?? "unknown", cwd: shown, permission_mode: str(p.permission_mode) ?? "unknown" };
    this.options.emit(frame.run_id, sessionId, null, event);
    return session;
  }

  private agent(session: Open, p: Record<string, unknown>): { agent_id: string | null; events: MappedEvent[] } {
    const agentId = str(p.agent_id);
    if (!agentId) return { agent_id: null, events: [] };
    if (session.agents.has(agentId)) return { agent_id: agentId, events: [] };
    session.agents.add(agentId);
    return { agent_id: agentId, events: [{ agent_id: agentId, event: { type: "agent.started", agent_type: str(p.agent_type) ?? "unknown", parent_agent_id: null } }] };
  }

  private map(session: Open, hook: string, p: Record<string, unknown>): MappedEvent[] {
    const known = this.secrets(session);
    const text = (value: string) => redactText(value, known);
    switch (hook) {
      case "UserPromptSubmit": {
        return [{ agent_id: null, event: { type: "message.user", text: text(typeof p.prompt === "string" ? p.prompt : ""), source: "human" } }];
      }
      case "PreToolUse": {
        const id = str(p.tool_use_id);
        const name = str(p.tool_name);
        if (!id || !name) return [];
        const { agent_id, events } = this.agent(session, p);
        return [...events, { agent_id, event: { type: "tool.started", tool_use_id: id, name, input: redactValue(p.tool_input ?? {}, known) } }];
      }
      case "PostToolUse":
      case "PostToolUseFailure": {
        const id = str(p.tool_use_id);
        if (!id) return [];
        const { agent_id, events } = this.agent(session, p);
        const failed = hook === "PostToolUseFailure";
        const { output, truncated } = hookToolOutput(failed ? p.error : p.tool_response, known);
        return [...events, { agent_id, event: { type: "tool.finished", tool_use_id: id, is_error: failed, output, truncated } }];
      }
      case "SubagentStart":
        return this.agent(session, p).events;
      case "SubagentStop": {
        const agentId = str(p.agent_id);
        // Claude Code also reports the end of its own internal agents, which never started as a node.
        if (!agentId || !session.agents.has(agentId)) return [];
        session.agents.delete(agentId);
        const event: Event = { type: "agent.ended", outcome: "completed" };
        const last = str(p.last_assistant_message);
        if (last) event.last_message = hookToolOutput(last, known).output;
        return [{ agent_id: agentId, event }];
      }
      case "Stop": {
        const last = str(p.last_assistant_message);
        const ended: Event = { type: "turn.ended", outcome: "success" };
        if (!last) return [{ agent_id: null, event: ended }];
        const clean = text(last);
        ended.summary = clean;
        return [
          { agent_id: null, event: { type: "message.assistant", text: clean } },
          { agent_id: null, event: ended },
        ];
      }
      case "SessionEnd": {
        const event: Event = { type: "session.ended", outcome: "closed" };
        const reason = str(p.reason);
        if (reason) event.reason = text(reason);
        return [{ agent_id: null, event }];
      }
      default:
        return [];
    }
  }

  // Refreshed every few seconds: a .env written during the session is picked up, and a burst of tool calls does not
  // read the disk each time. A failure here must not drop the hook; shapes and KEY=value lines are still removed.
  private secrets(session: Open): string[] {
    const extra = this.options.known_secrets ?? [];
    if (this.envSecrets === null) this.envSecrets = secretValuesFromEnv(this.options.env ?? {});
    try {
      const dirs = session.dir ? [session.dir] : [];
      const root = session.dir ? this.repoRoots.find(([, path]) => within(path, session.dir))?.[1] : undefined;
      if (root && root !== session.dir) dirs.push(root);
      const home = this.options.home ?? null;
      const key = `${home ?? ""}\n${dirs.join("\n")}`;
      const now = this.now();
      let cached = this.fileSecrets.get(key);
      if (!cached || now - cached.at >= SECRET_REFRESH_MS) {
        cached = { at: now, values: collectSecretValues({ home, dirs }) };
        this.fileSecrets.set(key, cached);
      }
      return [...extra, ...this.envSecrets, ...cached.values];
    } catch (err) {
      if (!this.secretWarned) {
        this.secretWarned = true;
        this.options.log("warn", `could not read secret files for hook redaction: ${err instanceof Error ? err.message : String(err)}`);
      }
      return [...extra, ...this.envSecrets];
    }
  }

  private setPart(sessionId: string, part: number): void {
    this.parts.delete(sessionId);
    this.parts.set(sessionId, part);
    if (this.parts.size > MAX_KNOWN_SESSIONS) {
      const oldest = [...this.parts.keys()].find((id) => !this.open.has(id));
      if (oldest !== undefined) this.parts.delete(oldest);
    }
  }

  // The file was a plain list of open sessions before parts existed; that form still loads.
  private load(): { open: { frame: TerminalFrame; last_seen: number }[]; parts: [string, number][] } {
    const none = { open: [], parts: [] };
    const file = this.options.file;
    if (!file || !existsSync(file)) return none;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      const doc = (Array.isArray(parsed) ? { open: parsed, parts: [] } : parsed) as { open?: unknown; parts?: unknown } | null;
      if (!doc || !Array.isArray(doc.open)) return none;
      const parts = (Array.isArray(doc.parts) ? doc.parts : []).filter(
        (entry): entry is [string, number] => Array.isArray(entry) && typeof entry[0] === "string" && Number.isInteger(entry[1]) && (entry[1] as number) >= 0,
      );
      const open = doc.open
        .filter((item): item is { frame: TerminalFrame; last_seen: number } => {
          const frame = (item as { frame?: { type?: unknown; run_id?: unknown; session_id?: unknown } } | null)?.frame;
          return frame?.type === "terminal.session" && typeof frame.run_id === "string" && typeof frame.session_id === "string" && typeof item.last_seen === "number";
        })
        .slice(0, MAX_TERMINAL_SESSIONS);
      return { open, parts: parts.slice(-MAX_KNOWN_SESSIONS) };
    } catch {
      return none;
    }
  }

  private save(): void {
    const file = this.options.file;
    if (!file) return;
    try {
      const tmp = `${file}.tmp`;
      const open = [...this.open.values()].map((s) => ({ frame: s.frame, last_seen: s.last_seen }));
      writeFileSync(tmp, JSON.stringify({ open, parts: [...this.parts] }), { mode: 0o600 });
      renameSync(tmp, file);
    } catch (err) {
      this.options.log("warn", `could not save the open terminal sessions: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export const terminalSessionsFile = (stateDir: string): string => join(stateDir, "terminal-sessions.json");
