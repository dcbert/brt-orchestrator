import type { ServerResponse } from "node:http";
import { DeleteProjectRequest, RemoveProjectMemberRequest, maskSettings } from "@brt/protocol";
import type { Auth } from "../access/auth.ts";
import { HttpError } from "../http-error.ts";
import { sendJson, type ApiRequest, readJson, parseBody, notAllowed } from "./http-helpers.ts";
import type { ProjectDelivery } from "../delivery/project-delivery.ts";
import { personWho } from "./request-login.ts";

// POST /api/projects/:id/members/remove and DELETE /api/projects/:id: the changes of a project that PUT /api/settings
// refuses because they can make a delivery less strict.
export async function handleProjects(projectDelivery: ProjectDelivery, auth: Auth, req: ApiRequest, res: ServerResponse, parts: string[]): Promise<void> {
  const method = req.method ?? "GET";
  const [, id, field, verb] = parts;
  if (id !== undefined && parts.length === 2) {
    if (method !== "DELETE") throw notAllowed("DELETE");
    const request = parseBody(DeleteProjectRequest, readJson(req, true));
    return sendJson(res, 200, maskSettings(projectDelivery.deleteProject(personWho(auth, req, request.name), id, request)));
  }
  if (id !== undefined && field === "members" && verb === "remove" && parts.length === 4) {
    if (method !== "POST") throw notAllowed("POST");
    const request = parseBody(RemoveProjectMemberRequest, readJson(req, true));
    return sendJson(res, 200, maskSettings(projectDelivery.removeMember(personWho(auth, req, request.name), id, request)));
  }
  throw new HttpError(404, "not found");
}
