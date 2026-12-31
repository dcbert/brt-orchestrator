import { z } from "zod";
import { HttpError } from "../http-error.ts";
import { serverLog } from "../log.ts";

// The part of the Model Context Protocol that this server speaks over HTTP: the revisions that start with initialize,
// one JSON answer per POST, no session and no stream. A client of a newer revision gets 400 and then starts with
// initialize, as that revision describes.
// Not 2025-03-26: a server of that revision must take batches.
export const MCP_VERSIONS: readonly string[] = ["2025-11-25", "2025-06-18"];

export type McpTool = {
  name: string;
  description: string;
  input: z.ZodType;
  readOnly: boolean;
  // input: already parsed with the schema above.
  call(input: unknown): unknown;
};

export const mcpTool = <S extends z.ZodType>(tool: Omit<McpTool, "input" | "call"> & { input: S; call(input: z.output<S>): unknown }): McpTool => tool as McpTool;

export type RpcAnswer = { status: number; body?: unknown };

const Message = z.object({ jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.number()]).optional(), method: z.string().optional(), params: z.record(z.string(), z.unknown()).optional() });

const failure = (status: number, id: string | number | null, code: number, message: string): RpcAnswer => ({ status, body: { jsonrpc: "2.0", id, error: { code, message } } });

export function parseError(): RpcAnswer {
  return failure(400, null, -32700, "the body is not valid JSON");
}

// version: the MCP-Protocol-Version header of the request.
export function answerRpc(raw: unknown, version: string | undefined, instructions: string, tools: readonly McpTool[]): RpcAnswer {
  const parsed = Message.safeParse(raw);
  if (!parsed.success) return failure(400, null, -32600, "the body must be one JSON-RPC 2.0 message");
  const { id, method, params = {} } = parsed.data;
  if (version !== undefined && !MCP_VERSIONS.includes(version)) return failure(400, id ?? null, -32600, `this server speaks the MCP protocol versions ${MCP_VERSIONS.join(", ")}`);
  // A notification, or a response: there is nothing to answer.
  if (id === undefined || method === undefined) return { status: 202 };
  const result = (value: unknown): RpcAnswer => ({ status: 200, body: { jsonrpc: "2.0", id, result: value } });

  if (method === "initialize") {
    const asked = params.protocolVersion;
    return result({
      protocolVersion: typeof asked === "string" && MCP_VERSIONS.includes(asked) ? asked : MCP_VERSIONS[0],
      capabilities: { tools: {} },
      serverInfo: { name: "brt", version: "0.0.0" },
      instructions,
    });
  }
  if (method === "ping") return result({});
  if (method === "tools/list") {
    return result({
      tools: tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: z.toJSONSchema(tool.input, { io: "input" }), annotations: { readOnlyHint: tool.readOnly } })),
    });
  }
  if (method !== "tools/call") return failure(200, id, -32601, "method not found");
  const tool = tools.find((t) => t.name === params.name);
  if (tool === undefined) return failure(200, id, -32602, "this server has no tool of this name");
  const answer = (text: string, isError = false): RpcAnswer => result({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });
  const input = tool.input.safeParse(params.arguments ?? {});
  if (!input.success) return answer(z.prettifyError(input.error), true);
  try {
    return answer(JSON.stringify(tool.call(input.data), null, 1));
  } catch (error) {
    if (error instanceof HttpError) return answer(error.message, true);
    serverLog("error", `the MCP tool ${tool.name} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    return answer("internal error", true);
  }
}
