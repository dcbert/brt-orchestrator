import type { ServerResponse } from "node:http";
import { ScheduleInput, ScheduleReplace, ScheduleSwitch } from "@brt/protocol";
import type { AccessWho } from "../access/access-log.ts";
import type { Auth } from "../access/auth.ts";
import { HttpError } from "../http-error.ts";
import type { Schedules } from "../schedules/schedules.ts";
import { sendJson, noContent, notAllowed, parseBody, readJson, type ApiRequest } from "./http-helpers.ts";
import { person, whoFromRequest } from "./request-login.ts";

// /api/schedules. A change needs a person in the web page: no machine, runner or MCP token makes runs start on its own.
export async function handleSchedules(schedules: Schedules, auth: Auth, req: ApiRequest, res: ServerResponse, parts: string[]): Promise<void> {
  const method = req.method ?? "GET";
  const [, id, action] = parts;
  const who = (): AccessWho => {
    person(auth, req, "schedules are changed with the login cookie of a person, not with a token");
    return whoFromRequest(auth, req);
  };
  if (id === undefined) {
    if (method === "GET") return sendJson(res, 200, { schedules: schedules.list() });
    if (method === "POST") {
      const by = who();
      return sendJson(res, 201, schedules.create(parseBody(ScheduleInput, readJson(req, true)), by));
    }
    throw notAllowed("GET", "POST");
  }
  if (action === undefined) {
    if (method === "PUT") {
      const by = who();
      const { rev, ...input } = parseBody(ScheduleReplace, readJson(req, true));
      return sendJson(res, 200, schedules.replace(id, input, rev, by));
    }
    if (method === "PATCH") {
      const by = who();
      return sendJson(res, 200, schedules.setEnabled(id, parseBody(ScheduleSwitch, readJson(req, true)).enabled, by));
    }
    if (method === "DELETE") {
      schedules.remove(id, who());
      return noContent(res);
    }
    throw notAllowed("PUT", "PATCH", "DELETE");
  }
  if (parts.length === 3 && action === "history") {
    if (method !== "GET") throw notAllowed("GET");
    return sendJson(res, 200, { entries: schedules.history(id) });
  }
  if (parts.length === 3 && action === "run") {
    if (method !== "POST") throw notAllowed("POST");
    return sendJson(res, 200, await schedules.runNow(id, who()));
  }
  throw new HttpError(404, "not found");
}
