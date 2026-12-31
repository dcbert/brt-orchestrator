import type { ServerResponse } from "node:http";
import {
  AcceptMemorySuggestionRequest,
  ConfirmMemoryNodeRequest,
  CreateMemoryNodeRequest,
  DismissMemorySuggestionRequest,
  RetireMemoryNodeRequest,
  UpdateMemoryNodeRequest,
} from "@brt/protocol";
import type { Auth } from "../access/auth.ts";
import { HttpError } from "../http-error.ts";
import { sendJson, type ApiRequest, readJson, parseBody, notAllowed, noContent } from "./http-helpers.ts";
import type { MemoryUse } from "../memory/memory-stats.ts";
import type { MemorySuggestions } from "../memory/memory-suggestions.ts";
import { type Memory, ifUpdatedAtFromUrl, listFilterFromUrl, logOptionsFromUrl, scopeFromUrl } from "../memory/memory.ts";
import { person } from "./request-login.ts";

// /api/memory/nodes[/:id[/retire|/restore|/confirm]], /api/memory/suggestions[/accept|/dismiss], /api/memory/log and /api/memory/stats. Every route names its repo or workspace in the query.
export async function handleMemory(memory: Memory, use: MemoryUse, suggestions: MemorySuggestions, auth: Auth, req: ApiRequest, res: ServerResponse, url: URL, parts: string[]): Promise<void> {
  const method = req.method ?? "GET";
  const [, collection, id, action] = parts;
  if (collection === "scopes" && parts.length === 2) {
    if (method !== "GET") throw notAllowed("GET");
    return sendJson(res, 200, memory.scopes());
  }
  if (collection === "stats" && parts.length === 2) {
    if (method !== "GET") throw notAllowed("GET");
    return sendJson(res, 200, await use.statsInParts(scopeFromUrl(url)));
  }
  if (collection === "log" && parts.length === 2) {
    if (method !== "GET") throw notAllowed("GET");
    return sendJson(res, 200, memory.log(scopeFromUrl(url), logOptionsFromUrl(url)));
  }
  if (collection === "suggestions" && parts.length === 2) {
    if (method !== "GET") throw notAllowed("GET");
    return sendJson(res, 200, await suggestions.list(scopeFromUrl(url)));
  }
  if (collection === "suggestions" && parts.length === 3 && (id === "accept" || id === "dismiss")) {
    if (method !== "POST") throw notAllowed("POST");
    const actor = person(auth, req);
    const scope = scopeFromUrl(url);
    const body = readJson(req, true);
    if (id === "accept") return sendJson(res, 201, suggestions.accept(actor, scope, parseBody(AcceptMemorySuggestionRequest, body)));
    suggestions.dismiss(actor, scope, parseBody(DismissMemorySuggestionRequest, body).key);
    return noContent(res);
  }
  if (collection !== "nodes" || parts.length > 4) throw new HttpError(404, "not found");
  if (id === undefined) {
    if (method === "GET") {
      const hidden = url.searchParams.get("hidden");
      if (hidden !== null && hidden !== "1") throw new HttpError(400, "hidden must be 1");
      if (hidden === "1") person(auth, req);
      return sendJson(res, 200, memory.list(scopeFromUrl(url), listFilterFromUrl(url), hidden === "1"));
    }
    if (method === "POST") {
      const request = parseBody(CreateMemoryNodeRequest, readJson(req, true));
      return sendJson(res, 201, memory.create(person(auth, req), request, "by_hand", ifUpdatedAtFromUrl(url)));
    }
    throw notAllowed("GET", "POST");
  }
  const scope = scopeFromUrl(url);
  if (action === undefined) {
    if (method === "GET") return sendJson(res, 200, memory.get(scope, id));
    if (method === "PATCH") {
      const update = parseBody(UpdateMemoryNodeRequest, readJson(req, true));
      return sendJson(res, 200, memory.edit(person(auth, req), scope, id, update, ifUpdatedAtFromUrl(url)));
    }
    if (method === "DELETE") {
      memory.delete(person(auth, req), scope, id, ifUpdatedAtFromUrl(url));
      res.writeHead(204);
      res.end();
      return;
    }
    throw notAllowed("GET", "PATCH", "DELETE");
  }
  if (action === "retire") {
    if (method !== "POST") throw notAllowed("POST");
    const { reason } = parseBody(RetireMemoryNodeRequest, readJson(req, true));
    return sendJson(res, 200, memory.retire(person(auth, req), scope, id, reason, ifUpdatedAtFromUrl(url)));
  }
  if (action === "restore") {
    if (method !== "POST") throw notAllowed("POST");
    return sendJson(res, 200, memory.restore(person(auth, req), scope, id, ifUpdatedAtFromUrl(url)));
  }
  if (action === "confirm") {
    if (method !== "POST") throw notAllowed("POST");
    const { touched_since } = parseBody(ConfirmMemoryNodeRequest, readJson(req, true));
    return sendJson(res, 200, memory.confirm(person(auth, req), scope, id, touched_since, ifUpdatedAtFromUrl(url)));
  }
  throw new HttpError(404, "not found");
}
