import type { ServerResponse } from "node:http";
import {
  TicketLookupRequest,
  EnrolMachineRequest,
  LoginRequest,
  PROTOCOL_VERSION,
  SettingsUpdate,
  Timestamp,
  UpdateMachineRequest,
  applySettingsUpdate,
  isStaleSettingsUpdate,
  maskSettings,
  settingsUpdateError,
  type SessionInfo,
  PRESET_LIMITS,
  type PresetLogPage,
} from "@brt/protocol";
import { z } from "zod";
import type { AccessWho } from "../access/access-log.ts";
import type { Auth } from "../access/auth.ts";
import { type AutoDelivery, intParam } from "../delivery/auto-delivery.ts";
import { HttpError } from "../http-error.ts";
import { sendJson, pathParts, type ApiRequest, readJson, parseBody, Cursor, notAllowed, noContent } from "./http-helpers.ts";
import type { MemoryUse } from "../memory/memory-stats.ts";
import { MemorySuggestions } from "../memory/memory-suggestions.ts";
import type { Memory } from "../memory/memory.ts";
import { type Orchestrator, clientEvent } from "../orchestrator/orchestrator.ts";
import type { ProjectDelivery } from "../delivery/project-delivery.ts";
import { loginOf, person, whoFromRequest } from "./request-login.ts";
import { handleAdvice } from "./routes-advice.ts";
import { handleAutoDelivery } from "./routes-auto-delivery.ts";
import { handleMcpTokens } from "./routes-mcp-tokens.ts";
import { handleMemory } from "./routes-memory.ts";
import { handleProjects } from "./routes-projects.ts";
import { handleRuns } from "./routes-runs.ts";
import { handleSchedules } from "./routes-schedules.ts";
import type { Schedules } from "../schedules/schedules.ts";
import { type Store, type EventsWindow } from "../store/store.ts";

const EventsLimit = z.coerce.number().int().min(1).max(2000);

function eventsTime(url: URL, name: "since" | "until"): string | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  const parsed = Timestamp.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, `${name} must be an ISO time such as 2026-01-31T12:00:00Z`);
  return new Date(parsed.data).toISOString();
}

function presetLogPage(store: Store, url: URL): PresetLogPage {
  const limit = url.searchParams.get("limit");
  const before = url.searchParams.get("before");
  const options = { limit: limit === null ? PRESET_LIMITS.logPageDefault : intParam("limit", limit, 1, PRESET_LIMITS.logPageMax), ...(before === null ? {} : { before: intParam("before", before, 1, Number.MAX_SAFE_INTEGER) }) };
  const entries = store.presetLog(options);
  const last = entries.at(-1);
  return { entries, next_before: entries.length === options.limit && last !== undefined ? last.seq : null };
}

export async function handleApi(orchestrator: Orchestrator, memory: Memory, memoryUse: MemoryUse, autoDelivery: AutoDelivery, projectDelivery: ProjectDelivery, schedules: Schedules, auth: Auth, req: ApiRequest, res: ServerResponse, url: URL): Promise<void> {
  // For the changes that check the login again in their write transaction: another process can end it at any moment.
  const who = (): AccessWho => whoFromRequest(auth, req);
  const method = req.method ?? "GET";
  const parts = pathParts(url.pathname).slice(1);
  const [resource, id, action] = parts;

  if (resource === "health" && id === undefined) {
    if (method === "GET") return sendJson(res, 200, { ok: true, protocol: PROTOCOL_VERSION });
    throw notAllowed("GET");
  }
  if (resource === "session" && id === undefined) {
    if (method !== "GET") throw notAllowed("GET");
    const login = auth.required ? loginOf(auth, req) : null;
    return sendJson(res, 200, { required: auth.required, authenticated: !auth.required || login !== null, ...(login?.user ? { user: login.user } : {}) } satisfies SessionInfo);
  }
  if (resource === "login" && id === undefined) {
    if (method !== "POST") throw notAllowed("POST");
    const blocked = auth.retryAfter(req);
    if (blocked !== null) {
      res.setHeader("retry-after", String(blocked));
      throw new HttpError(429, "too many wrong tokens; try again later");
    }
    const { token } = parseBody(LoginRequest, readJson(req, true));
    const result = auth.login(req, token);
    if (result.ok) return noContent(res, result.cookies);
    if (result.retryAfterS !== undefined) {
      res.setHeader("retry-after", String(result.retryAfterS));
      throw new HttpError(429, "too many wrong tokens; try again later");
    }
    throw new HttpError(401, "wrong token");
  }
  if (resource === "logout" && id === undefined) {
    if (method !== "POST") throw notAllowed("POST");
    return noContent(res, auth.required ? auth.logout(req) : undefined);
  }

  if (resource === "machines") {
    if (id === undefined) {
      if (method === "GET") return sendJson(res, 200, orchestrator.listMachines());
      if (method === "POST") {
        const request = parseBody(EnrolMachineRequest, readJson(req));
        return sendJson(res, 201, orchestrator.enrolMachine(request, who()));
      }
      throw notAllowed("GET", "POST");
    }
    if (action === undefined) {
      if (method === "PATCH") {
        const request = parseBody(UpdateMachineRequest, readJson(req));
        return sendJson(res, 200, orchestrator.updateMachine(id, request, who()));
      }
      if (method === "DELETE") {
        orchestrator.deleteMachine(id, who());
        res.writeHead(204);
        res.end();
        return;
      }
      throw notAllowed("PATCH", "DELETE");
    }
    if (action === "token" && parts.length === 3) {
      if (method === "POST") return sendJson(res, 200, orchestrator.rotateToken(id, who()));
      throw notAllowed("POST");
    }
    if (action === "preflight" && parts.length === 3) {
      if (method !== "POST") throw notAllowed("POST");
      const refusal = orchestrator.preflightRunRefusal(id);
      if (refusal !== null) {
        if (refusal.retry_after_s !== undefined) res.setHeader("retry-after", String(refusal.retry_after_s));
        throw new HttpError(refusal.status, refusal.message);
      }
      return sendJson(res, 202, orchestrator.runPreflight(id));
    }
    throw new HttpError(404, "not found");
  }
  if (resource === "settings" && id === undefined) {
    if (method === "GET") return sendJson(res, 200, maskSettings(orchestrator.settings));
    if (method === "PUT") {
      const update = parseBody(SettingsUpdate, readJson(req, true));
      if (isStaleSettingsUpdate(orchestrator.settings, update)) throw new HttpError(409, "another save changed the settings first; reload them and make your change again");
      const tooLong = settingsUpdateError(orchestrator.settings, update, orchestrator.store.usedProjectIds());
      if (tooLong !== null) throw new HttpError(400, tooLong);
      const before = orchestrator.settings;
      const next = applySettingsUpdate(before, update);
      const actor = memory.switchesChange(before, next) ? person(auth, req) : null;
      const saved = orchestrator.putSettings(next, who());
      if (actor !== null) memory.settingsSaved(actor, before, saved);
      return sendJson(res, 200, maskSettings(saved));
    }
    throw notAllowed("GET", "PUT");
  }
  if (resource === "presets" && id === "log" && parts.length === 2) {
    if (method !== "GET") throw notAllowed("GET");
    return sendJson(res, 200, presetLogPage(orchestrator.store, url));
  }
  if (resource === "events" && id === undefined) {
    if (method !== "GET") throw notAllowed("GET");
    const after = Cursor.safeParse(url.searchParams.get("after") ?? 0);
    if (!after.success) throw new HttpError(400, "after must be a non-negative integer");
    const limit = EventsLimit.safeParse(url.searchParams.get("limit") ?? 500);
    if (!limit.success) throw new HttpError(400, "limit must be an integer from 1 to 2000");
    const since = eventsTime(url, "since");
    const until = eventsTime(url, "until");
    const carry = url.searchParams.get("carry");
    if (carry !== null && carry !== "state") throw new HttpError(400, "carry must be state");
    if (carry !== null && since === undefined) throw new HttpError(400, "carry needs since");
    if (since !== undefined && until !== undefined && since > until) throw new HttpError(400, "since must not be later than until");
    if (since === undefined && until === undefined) return sendJson(res, 200, orchestrator.store.allEventsAfter(after.data, limit.data).map(clientEvent));
    const window: EventsWindow = { carry: carry !== null };
    if (since !== undefined) window.since = since;
    if (until !== undefined) window.until = until;
    return sendJson(res, 200, orchestrator.store.allEventsInWindow(after.data, limit.data, window).map(clientEvent));
  }
  if (resource === "schedules") return handleSchedules(schedules, auth, req, res, parts);
  if (resource === "mcp-tokens") return handleMcpTokens(orchestrator.store, auth, req, res, parts);
  if (resource === "memory") return handleMemory(memory, memoryUse, new MemorySuggestions(orchestrator.store, memory), auth, req, res, url, parts);
  if (resource === "auto-delivery") return handleAutoDelivery(autoDelivery, projectDelivery, auth, req, res, url, parts);
  if (resource === "advice") return handleAdvice(orchestrator.store, req, res, url, parts);
  if (resource === "projects") return handleProjects(projectDelivery, auth, req, res, parts);
  if (resource === "tickets" && id === "lookup" && parts.length === 2) {
    if (method !== "POST") throw notAllowed("POST");
    const request = parseBody(TicketLookupRequest, readJson(req));
    return sendJson(res, 200, await orchestrator.lookupTicket(request));
  }
  if (resource !== "runs") throw new HttpError(404, "not found");

  return handleRuns(orchestrator, memory, memoryUse, auth, req, res, url, parts);
}
