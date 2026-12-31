import { ORCHESTRATOR_ACTOR, type AutoDeliveryActor, type Run } from "@brt/protocol";

// Who changed what, for `access-log` and the list of `user disable`. Append-only, as memory_log. It never holds a token,
// a hash, an address or the text of a message, only names of things and fields. No route reads it.
export const ACCESS_LOG_TABLE = `
CREATE TABLE IF NOT EXISTS access_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  detail TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS access_log_no_update BEFORE UPDATE ON access_log BEGIN SELECT RAISE(ABORT, 'access_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS access_log_no_delete BEFORE DELETE ON access_log BEGIN SELECT RAISE(ABORT, 'access_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS access_log_no_replace BEFORE INSERT ON access_log WHEN EXISTS (SELECT 1 FROM access_log WHERE seq = NEW.seq) BEGIN SELECT RAISE(ABORT, 'access_log is append-only'); END;
`;

export type AccessActor = AutoDeliveryActor | { command: true };

// check: throws when the login has ended since the request came; it runs in the write transaction of the change.
// through: the request came with an MCP token, or a schedule starts the run; the run keeps that.
// stored: runs in the transaction that stores a new run; a throw keeps the run out.
export type AccessWho = { actor: AccessActor; check: () => void; through?: "mcp" | "schedule"; schedule?: { id: string; name: string; forge?: string }; stored?: (run: Run) => void };

export const BY_SERVER: AccessWho = { actor: ORCHESTRATOR_ACTOR, check: () => {} };
export const BY_COMMAND: AccessWho = { actor: { command: true }, check: () => {} };

export type AccessAction =
  | `machine.${"enrol" | "token" | "enable" | "disable" | "change" | "delete"}`
  | "settings.save"
  | `auto-delivery.${"enabled" | "binding" | "condition" | "protection" | "stop" | "release"}`
  | `project.${"remove-member" | "delete"}`
  | `run.${"start" | "message" | "evaluate" | "cost-limit" | "stop" | "interrupt" | "revert" | "push-branch"}`
  | `user.${"add" | "token" | "disable"}`
  | `mcp-token.${"add" | "end"}`
  | `schedule.${"add" | "change" | "on" | "off" | "delete" | "run-now"}`
  | `shared-login.${"on" | "off"}`
  | "ui-token"
  | "after-restore";

export type AccessLine = { seq: number; at: string; actor: AccessActor; action: AccessAction; target: string; detail: string[] };

export const accessUser = (actor: AccessActor): string | undefined => ("command" in actor ? undefined : actor.user);

// For the terminal. A name that somebody typed never looks like the name of a user, and the id of a user is always
// there: two names can look the same with letters of another alphabet.
export function accessActorText(actor: AccessActor): string {
  if ("command" in actor) return "command on the server";
  if (actor.login === "orchestrator") return "the server";
  if (actor.user !== undefined) return `user ${actor.user} (${actor.name ?? "no name"})`;
  if (actor.login === "unknown") return "not recorded";
  const login = actor.login === "no-login" ? "no login" : `shared login ${actor.login}`;
  return actor.name === undefined ? login : `${login}, typed '${actor.name}', not checked`;
}
