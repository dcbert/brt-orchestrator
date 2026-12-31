// The MCP tokens of the mock server. As on the server, only the login of a user has them: MOCK_AUTH=1 and "mock-user".
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { CreateMcpTokenRequest, type McpToken, type McpTokenList } from "@brt/protocol";

const tokens: McpToken[] = [{ id: "4f1c9a20", name: "work laptop", created_at: new Date(Date.now() - 3 * 86_400_000).toISOString(), start: { runs_per_hour: 5, max_cost_usd: 5 } }];

export async function mcpTokensRoute(req: IncomingMessage, res: ServerResponse, path: string, login: { auth: boolean; user: boolean }, body: () => Promise<unknown>, send: (res: ServerResponse, status: number, answer: unknown) => void): Promise<void> {
  const reason = !login.auth ? "The server runs with BRT_AUTH=off, so it has no MCP tokens." : !login.user ? "An MCP token belongs to a user. You are logged in with the shared token: log in with the token of your own user." : null;
  // MOCK_MCP_PLAIN=1: as a page over plain HTTP from another machine.
  const why = reason ?? (process.env.MOCK_MCP_PLAIN === "1" ? "An MCP token goes only over TLS or to the machine itself: open BRT as http://localhost, or put the server behind a TLS proxy or Tailscale and set BRT_TRUST_PROXY=1." : null);
  if (req.method === "GET") return send(res, 200, (why === null ? { available: true, tokens } : { available: false, reason: why, tokens: reason === null ? tokens : [] }) satisfies McpTokenList);
  if (reason !== null || (why !== null && req.method === "POST")) return send(res, 403, { error: why });
  if (req.method === "POST") {
    const parsed = CreateMcpTokenRequest.safeParse(await body());
    if (!parsed.success) return send(res, 400, { error: "Give the token a name." });
    const record = { id: randomBytes(4).toString("hex"), name: parsed.data.name, created_at: new Date().toISOString(), ...(parsed.data.start === undefined ? {} : { start: parsed.data.start }) };
    tokens.push(record);
    return send(res, 201, { record, token: `brt_mcp_${record.id}_${randomBytes(32).toString("base64url")}` });
  }
  const at = tokens.findIndex((t) => path.endsWith(`/${t.id}`));
  if (req.method !== "DELETE" || at < 0) return send(res, 404, { error: "you have no token with this id" });
  tokens.splice(at, 1);
  res.writeHead(204);
  res.end();
}
