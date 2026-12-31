import { z } from "zod";
import { Timestamp } from "../models.ts";
import { MAX_COST_LIMIT_USD } from "../projects/presets.ts";

// The limited tokens that let a Claude Code session reach POST /mcp, and nothing else. They belong to a user.
export const MCP_PATH = "/mcp";
export const MCP_TOKEN_PREFIX = "brt_mcp_";
export const MCP_LIMITS = { tokensPerUser: 10, name: 60, runsPerHour: 60 } as const;
// What the page offers for a token that may start runs.
export const MCP_START_DEFAULTS = { runs_per_hour: 5, max_cost_usd: 5 } as const;

// max_cost_usd: the most a run of this token may cost, and its limit when the call gives none.
export const McpStart = z.strictObject({
  runs_per_hour: z.number().int().min(1).max(MCP_LIMITS.runsPerHour),
  max_cost_usd: z.number().positive().max(MAX_COST_LIMIT_USD),
});
export type McpStart = z.infer<typeof McpStart>;

// start absent: the token only reads.
export const McpToken = z.object({ id: z.string(), name: z.string(), created_at: Timestamp, start: McpStart.optional() });
export type McpToken = z.infer<typeof McpToken>;

// available false: this login can have no token, and `reason` says why.
export const McpTokenList = z.object({ available: z.boolean(), reason: z.string().optional(), tokens: z.array(McpToken) });
export type McpTokenList = z.infer<typeof McpTokenList>;

export const CreateMcpTokenRequest = z.strictObject({
  name: z.string().trim().min(1, "give the token a name").max(MCP_LIMITS.name),
  start: McpStart.optional(),
});
export type CreateMcpTokenRequest = z.infer<typeof CreateMcpTokenRequest>;

// The token is shown once. The server keeps only a hash of it.
export const CreatedMcpToken = z.object({ record: McpToken, token: z.string() });
export type CreatedMcpToken = z.infer<typeof CreatedMcpToken>;
