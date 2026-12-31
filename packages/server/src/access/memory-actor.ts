import type { IncomingMessage } from "node:http";
import type { AutoDeliveryActor } from "@brt/protocol";
import { Auth } from "./auth.ts";

// Who changes the shared memory and automatic delivery. Only a person can: an actor is made only from an HTTP request
// that the server's own Auth lets in, and every write of the store checks that it got one of those. A runner frame or a
// run event has no request, so code that handles them cannot make an actor; a hand-made { kind: "person" } is refused.
// user: absent for the shared login and with BRT_AUTH=off. check: throws when the login has ended since; a change that
// must not outlive the login calls it in its write transaction.
export type PersonActor = { readonly kind: "person"; readonly user?: { readonly id: string; readonly name: string }; readonly check: () => void };

export class LoginEndedError extends Error {
  constructor() {
    super("login required");
  }
}

const issued = new WeakSet<object>();

// null: not a person. A request with an Authorization header carries a token (runner, machine, metrics), not the
// login cookie, so it is refused also with BRT_AUTH=off, where every other caller counts as a person.
export function personFromRequest(auth: Auth, req: IncomingMessage): PersonActor | null {
  if (!Auth.isAuth(auth) || req.headers.authorization !== undefined ) return null;
  const login = auth.required ? auth.loginOf(req) : { user: null };
  if (login === null) return null;
  const { user } = login;
  const check = (): void => {
    if (!auth.isLoggedIn(req)) throw new LoginEndedError();
  };
  const actor: PersonActor = Object.freeze({ kind: "person", check, ...(user ? { user: Object.freeze({ ...user }) } : {}) });
  issued.add(actor);
  return actor;
}

// named: how a log names this person. A user in it that is not the one of the login is refused.
export function assertPerson(actor: unknown, named?: AutoDeliveryActor): asserts actor is PersonActor {
  if (typeof actor !== "object" || actor === null || !issued.has(actor)) throw new Error("only a logged-in person can change memory");
  if (named !== undefined && named.user !== (actor as PersonActor).user?.id) throw new Error("the named user is not the one of the login");
}
