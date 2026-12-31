import type { ServerResponse } from "node:http";
import {
  AddBoundMachineRequest,
  ReleaseAutoDeliveryRequest,
  SetAutoDeliveryConditionRequest,
  SetAutoDeliveryEnabledRequest,
  SetProjectDeliveryEnabledRequest,
  StopAutoDeliveryRequest,
} from "@brt/protocol";
import type { Auth } from "../access/auth.ts";
import { type AutoDelivery, logOptionsFromUrl as settingsLogOptionsFromUrl, scopeFromPath } from "../delivery/auto-delivery.ts";
import { HttpError } from "../http-error.ts";
import { sendJson, type ApiRequest, readJson, parseBody, notAllowed } from "./http-helpers.ts";
import type { ProjectDelivery } from "../delivery/project-delivery.ts";
import { personWho } from "./request-login.ts";
import { isDatabaseBusy } from "../store/store.ts";

// /api/auto-delivery, /api/auto-delivery/{repos,workspaces}/:name/{enabled,binding,machines,machines/:id},
// /api/auto-delivery/repos/:alias/{condition,protection,deliveries}, /api/auto-delivery/projects/:id/{enabled,binding}, /api/auto-delivery/stop, /api/auto-delivery/release and /api/auto-delivery/log.
export async function handleAutoDelivery(autoDelivery: AutoDelivery, projectDelivery: ProjectDelivery, auth: Auth, req: ApiRequest, res: ServerResponse, url: URL, parts: string[]): Promise<void> {
  const method = req.method ?? "GET";
  const [, collection, name, field] = parts;
  if (collection === undefined) {
    if (method !== "GET") throw notAllowed("GET");
    return sendJson(res, 200, autoDelivery.state());
  }
  if (collection === "log" && parts.length === 2) {
    if (method !== "GET") throw notAllowed("GET");
    return sendJson(res, 200, autoDelivery.log(settingsLogOptionsFromUrl(url)));
  }
  if (collection === "stop" && parts.length === 2) {
    if (method !== "POST") throw notAllowed("POST");
    const { name: person } = parseBody(StopAutoDeliveryRequest, readJson(req));
    const who = personWho(auth, req, person);
    try {
      return sendJson(res, 200, autoDelivery.stop(who));
    } catch (error) {
      if (!isDatabaseBusy(error)) throw error;
      throw new HttpError(503, "automatic delivery may still be on: the database of the server is locked by another program, so the stop may not be stored; press Stop all again until this page says that it is stopped");
    }
  }
  if (collection === "release" && parts.length === 2) {
    if (method !== "POST") throw notAllowed("POST");
    const request = parseBody(ReleaseAutoDeliveryRequest, readJson(req, true));
    return sendJson(res, 200, autoDelivery.release(personWho(auth, req, request.name), request));
  }
  if (parts.length === 5 && field === "machines") {
    const target = scopeFromPath(collection, name);
    if (method !== "DELETE") throw notAllowed("DELETE");
    return sendJson(res, 200, autoDelivery.removeMachine(personWho(auth, req, undefined), target, parts[4] as string));
  }
  if (parts.length !== 4) throw new HttpError(404, "not found");
  if (collection === "projects" && field === "binding") {
    if (method !== "GET") throw notAllowed("GET");
    return sendJson(res, 200, projectDelivery.candidate(name as string));
  }
  if (collection === "projects" && field === "enabled") {
    if (method !== "PUT") throw notAllowed("PUT");
    const request = parseBody(SetProjectDeliveryEnabledRequest, readJson(req, true));
    projectDelivery.setEnabled(personWho(auth, req, request.name), name as string, request);
    return sendJson(res, 200, autoDelivery.state());
  }
  const target = scopeFromPath(collection, name);
  if (field === "binding") {
    if (method !== "GET") throw notAllowed("GET");
    return sendJson(res, 200, autoDelivery.candidate(target));
  }
  if (field === "machines") {
    if (method !== "POST") throw notAllowed("POST");
    const request = parseBody(AddBoundMachineRequest, readJson(req, true));
    return sendJson(res, 200, autoDelivery.addMachine(personWho(auth, req, request.name), target, request));
  }
  if (field === "enabled") {
    if (method !== "PUT") throw notAllowed("PUT");
    const request = parseBody(SetAutoDeliveryEnabledRequest, readJson(req, true));
    return sendJson(res, 200, autoDelivery.setEnabled(personWho(auth, req, request.name), target, request));
  }
  if (field === "protection" && target.scope === "repo") {
    if (method !== "POST") throw notAllowed("POST");
    return sendJson(res, 200, await autoDelivery.checkProtection(personWho(auth, req, undefined), target.name));
  }
  if (field === "deliveries" && target.scope === "repo") {
    if (method !== "GET") throw notAllowed("GET");
    return sendJson(res, 200, autoDelivery.deliveries(target.name));
  }
  if (field === "condition" && target.scope === "repo") {
    if (method !== "PUT") throw notAllowed("PUT");
    const request = parseBody(SetAutoDeliveryConditionRequest, readJson(req, true));
    return sendJson(res, 200, autoDelivery.setCondition(personWho(auth, req, request.name), target.name, request));
  }
  throw new HttpError(404, "not found");
}
