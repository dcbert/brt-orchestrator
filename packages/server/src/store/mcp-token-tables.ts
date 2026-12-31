import type { DatabaseSync } from "node:sqlite";
import type { McpStart } from "@brt/protocol";

// The limited tokens of POST /mcp. user_token_hash is the login token of the user when the token was made: a token
// counts only while that is still the user's, so a new login token ends it also when an older server made it.
export const MCP_TOKEN_TABLES = `
CREATE TABLE IF NOT EXISTS mcp_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  hash TEXT NOT NULL,
  user_token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE TABLE IF NOT EXISTS mcp_token_starts (token_id TEXT NOT NULL, at_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS mcp_token_starts_of ON mcp_token_starts (token_id, at_ms);`;

const HOUR_MS = 3_600_000;

// Apart from CREATE TABLE: a token made before these columns only reads. runs_per_hour 0: it starts no run.
export function addMcpStartColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(mcp_tokens)").all() as { name: string }[];
  if (columns.some((column) => column.name === "runs_per_hour")) return;
  db.exec("ALTER TABLE mcp_tokens ADD COLUMN runs_per_hour INTEGER NOT NULL DEFAULT 0");
  db.exec("ALTER TABLE mcp_tokens ADD COLUMN max_cost_usd REAL NOT NULL DEFAULT 0");
}

export function mcpStartsInLastHour(db: DatabaseSync, id: string, nowMs: number): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM mcp_token_starts WHERE token_id = ? AND at_ms > ?").get(id, nowMs - HOUR_MS) as { n: number }).n;
}

// Inside the write transaction that stores the run, so two requests cannot both take the last one.
export function takeMcpStart(db: DatabaseSync, id: string, perHour: number, nowMs: number): boolean {
  db.prepare("DELETE FROM mcp_token_starts WHERE at_ms <= ?").run(nowMs - HOUR_MS);
  if (mcpStartsInLastHour(db, id, nowMs) >= perHour) return false;
  db.prepare("INSERT INTO mcp_token_starts (token_id, at_ms) VALUES (?, ?)").run(id, nowMs);
  return true;
}

export type McpTokenRow = { id: string; name: string; created_at: string; user_id: string; user_name: string; hash: string; runs_per_hour: number; max_cost_usd: number };

const ALIVE = `FROM mcp_tokens t JOIN users u ON u.id = t.user_id
  WHERE t.ended_at IS NULL AND u.disabled_at IS NULL AND u.token_hash = t.user_token_hash`;
const COLUMNS = "t.id, t.name, t.created_at, t.user_id, u.name AS user_name, t.hash, t.runs_per_hour, t.max_cost_usd";

export const liveMcpToken = (db: DatabaseSync, id: string): McpTokenRow | undefined => db.prepare(`SELECT ${COLUMNS} ${ALIVE} AND t.id = ?`).get(id) as McpTokenRow | undefined;

export const liveMcpTokensOf = (db: DatabaseSync, userId: string): McpTokenRow[] =>
  db.prepare(`SELECT ${COLUMNS} ${ALIVE} AND t.user_id = ? ORDER BY t.created_at, t.id`).all(userId) as McpTokenRow[];

export type NewMcpToken = { id: string; userId: string; name: string; hash: string; start?: McpStart | undefined };

export function insertMcpToken(db: DatabaseSync, token: NewMcpToken & { createdAt: string }): void {
  db.prepare(
    "INSERT INTO mcp_tokens (id, user_id, name, hash, user_token_hash, created_at, runs_per_hour, max_cost_usd) SELECT ?, id, ?, ?, token_hash, ?, ?, ? FROM users WHERE id = ?",
  ).run(token.id, token.name, token.hash, token.createdAt, token.start?.runs_per_hour ?? 0, token.start?.max_cost_usd ?? 0, token.userId);
}

// userId undefined: the tokens of every user. id undefined: every token of the user.
export function endMcpTokens(db: DatabaseSync, userId?: string, id?: string): number {
  const where = ["ended_at IS NULL", ...(userId === undefined ? [] : ["user_id = ?"]), ...(id === undefined ? [] : ["id = ?"])];
  const values = [userId, id].filter((value) => value !== undefined);
  return Number(db.prepare(`UPDATE mcp_tokens SET ended_at = ? WHERE ${where.join(" AND ")}`).run(new Date().toISOString(), ...values).changes);
}
