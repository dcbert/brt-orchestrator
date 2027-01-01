import type { IncomingMessage, ServerResponse } from "node:http";
import type { Auth } from "../access/auth.ts";
import { mcpTokenRow, mcpTransportProblem } from "../access/mcp-tokens.ts";
import { HttpError } from "../http-error.ts";
import { readTools } from "../mcp/read-tools.ts";
import { answerRpc, parseError, type McpTool } from "../mcp/rpc.ts";
import { startTool } from "../mcp/start-run.ts";
import type { Orchestrator } from "../orchestrator/orchestrator.ts";
import type { McpTokenRow } from "../store/mcp-token-tables.ts";
import { notAllowed, readBody, sendJson } from "./http-helpers.ts";

const INSTRUCTIONS =
  "BRT runs coding agents, Claude by default, on the person's own machines. These tools read the state of its runs and, with a token that allows it, start new ones. None of them can approve, deliver, merge, stop or answer a run: a person does that in the web page, so give them the link.";

// The one route of an MCP token. The caller has checked Host and Origin.
export async function handleMcp(orchestrator: Orchestrator, auth: Auth, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!auth.required) throw new HttpError(401, "this server runs with BRT_AUTH=off, so it has no MCP tokens");
  const transport = mcpTransportProblem(auth, req);
  if (transport !== null) throw new HttpError(403, transport);
  // The scheme of HTTP has no case.
  const token = /^bearer +(\S+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? null;
  if (token === null) throw new HttpError(401, "this route needs an MCP token: Authorization: Bearer <token>");
  const login = (): McpTokenRow => {
    const row = mcpTokenRow(orchestrator.store, token);
    // Only a wrong token is held back: a valid one from the same address goes through, whatever others there send.
    if (row === null) {
      const blocked = auth.mcpRetryAfter(req);
      if (blocked !== null) {
        res.setHeader("retry-after", String(blocked));
        throw new HttpError(429, "too many wrong tokens; try again later");
      }
      auth.mcpFailed(req);
      throw new HttpError(401, "wrong or ended token");
    }
    return row;
  };
  login();
  if (req.method !== "POST") throw notAllowed("POST");
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "content-type must be application/json");
  const body = await readBody(req);
  // The client decides how long the body takes. The token may have ended since the first check.
  const row = login();

  const settings = orchestrator.settings;
  const base = (settings.public_url ?? `${auth.isHttps(req) ? "https" : "http"}://${req.headers.host}`).replace(/\/+$/, "");
  const context = { orchestrator, base };
  const tools: McpTool[] = readTools(context, row);
  if (row.runs_per_hour > 0) tools.push(startTool(context, token, row));
  let message: unknown;
  try {
    message = JSON.parse(body.toString("utf8"));
  } catch {
    const answer = parseError();
    return sendJson(res, answer.status, answer.body);
  }
  const version = req.headers["mcp-protocol-version"];
  const answer = answerRpc(message, Array.isArray(version) ? version[0] : version, INSTRUCTIONS, tools);
  if (answer.body === undefined) {
    res.writeHead(answer.status);
    res.end();
    return;
  }
  sendJson(res, answer.status, answer.body);
}
