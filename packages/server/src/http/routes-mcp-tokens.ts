import type { ServerResponse } from "node:http";
import { CreateMcpTokenRequest, MCP_LIMITS, type CreatedMcpToken, type McpToken, type McpTokenList } from "@brt/protocol";
import type { Auth } from "../access/auth.ts";
import { mcpTransportProblem, newMcpToken } from "../access/mcp-tokens.ts";
import { HttpError } from "../http-error.ts";
import type { McpTokenRow } from "../store/mcp-token-tables.ts";
import type { Store } from "../store/store.ts";
import { notAllowed, parseBody, readJson, sendJson, type ApiRequest } from "./http-helpers.ts";
import { person, whoFromRequest } from "./request-login.ts";

const record = ({ id, name, created_at, runs_per_hour, max_cost_usd }: McpTokenRow): McpToken => ({ id, name, created_at, ...(runs_per_hour > 0 ? { start: { runs_per_hour, max_cost_usd } } : {}) });

// /api/mcp-tokens: each person makes and ends their own, with the login cookie.
export function handleMcpTokens(store: Store, auth: Auth, req: ApiRequest, res: ServerResponse, parts: string[]): void {
  const [, id] = parts;
  if (parts.length > 2) throw new HttpError(404, "not found");
  const { user } = person(auth, req, "MCP tokens are made with the login cookie of a person, not with a token");
  const reason = !auth.required
    ? "The server runs with BRT_AUTH=off, so it has no MCP tokens."
    : user === undefined
      ? "An MCP token belongs to a user. You are logged in with the shared token: log in with the token of your own user."
      : null;
  if (req.method === "GET" && id === undefined) {
    // Said before the form. The tokens a user has are listed all the same: ending one needs no safe connection.
    const why = reason ?? mcpTransportProblem(auth, req);
    const tokens = reason !== null || user === undefined ? [] : store.liveMcpTokensOf(user.id).map(record);
    const list: McpTokenList = why === null ? { available: true, tokens } : { available: false, reason: why, tokens };
    return sendJson(res, 200, list);
  }
  if (reason !== null || user === undefined) throw new HttpError(403, reason ?? "no user");

  if (id === undefined) {
    if (req.method !== "POST") throw notAllowed("GET", "POST");
    const transport = mcpTransportProblem(auth, req);
    if (transport !== null) throw new HttpError(403, transport);
    const { name, start } = parseBody(CreateMcpTokenRequest, readJson(req, true));
    const made = newMcpToken();
    const row = store.addMcpToken({ id: made.id, userId: user.id, name, hash: made.hash, start }, MCP_LIMITS.tokensPerUser, whoFromRequest(auth, req));
    if (row === "too_many") throw new HttpError(409, `you have ${MCP_LIMITS.tokensPerUser} MCP tokens; end one first`);
    res.setHeader("cache-control", "no-store");
    return sendJson(res, 201, { record: record(row), token: made.token } satisfies CreatedMcpToken);
  }
  if (req.method !== "DELETE") throw notAllowed("DELETE");
  if (!store.endMcpToken(id, user.id, whoFromRequest(auth, req))) throw new HttpError(404, "you have no token with this id");
  res.writeHead(204);
  res.end();
}
