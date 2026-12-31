import type { IncomingMessage } from "node:http";
import { AUTO_DELIVERY_LIMITS, redactTokens, type AutoDeliveryActor } from "@brt/protocol";
import type { AccessWho } from "../access/access-log.ts";
import type { Auth } from "../access/auth.ts";
import { HttpError } from "../http-error.ts";
import { type ApiRequest, errorText } from "./http-helpers.ts";
import { serverLog } from "../log.ts";
import { hashToken } from "../access/machines.ts";
import { personFromRequest, type PersonActor } from "../access/memory-actor.ts";
import type { AutoDeliveryWho, Login } from "../store/store.ts";

// The one check of the login. It throws, so it can also run inside the write transaction of a change. A login that
// cannot be read is neither valid nor ended: the caller gets a 503.
export function requireLogin(auth: Auth, req: IncomingMessage): void {
  if (!isLoggedIn(auth, req)) throw new HttpError(401, "login required");
}

const isLoggedIn = (auth: Auth, req: IncomingMessage): boolean => !auth.required || loginOf(auth, req) !== null;

export function loginOf(auth: Auth, req: IncomingMessage): Login | null {
  try {
    return auth.loginOf(req);
  } catch (error) {
    serverLog("error", `the login of a request could not be read: ${errorText(error)}`);
    throw new HttpError(503, "the login could not be checked, because the database of the server does not answer; try again in a few seconds");
  }
}

export function person(auth: Auth, req: IncomingMessage, refusal = "memory is changed with the login cookie of a person, not with a token"): PersonActor {
  const actor = personFromRequest(auth, req);
  if (actor === null) throw new HttpError(401, refusal);
  return actor;
}

// Same rule as memory: only the login cookie of a person, never a request with an Authorization header (runner,
// machine, metrics or UI token), also with BRT_AUTH=off.
export function personWho(auth: Auth, req: ApiRequest, name: string | undefined): AutoDeliveryWho {
  const person = personFromRequest(auth, req);
  if (person === null) throw new HttpError(401, "automatic delivery is changed with the login cookie of a person, not with a token");
  return { person, actor: actorOf(auth, req, person.user ?? null, name) };
}

// The one place that names who makes a request. typed: a name from the body, which nobody checked; it counts only for
// a login without a user.
function actorOf(auth: Auth, req: IncomingMessage, user: Login["user"], typed: string | undefined): AutoDeliveryActor {
  const loginHash = auth.required ? auth.loginHash(req) : null;
  const login = loginHash === null ? "no-login" : hashToken(loginHash).slice(0, 8);
  // A name can grow where a password in a URL is replaced, and a stored name over the limit is not read back.
  const stored = (name: string): string => redactTokens(name).slice(0, AUTO_DELIVERY_LIMITS.name);
  if (user !== null) return { login, name: stored(user.name), user: user.id };
  return typed === undefined ? { login } : { login, name: stored(typed) };
}

// For the changes that only need the login: an Authorization header, for example of a proxy, does not matter here.
export function whoFromRequest(auth: Auth, req: IncomingMessage): AccessWho {
  const login = auth.required ? loginOf(auth, req) : { user: null };
  if (login === null) throw new HttpError(401, "login required");
  return { actor: actorOf(auth, req, login.user, undefined), check: () => requireLogin(auth, req) };
}
