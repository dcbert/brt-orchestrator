import { ApiError, SessionInfo } from "@brt/protocol";

const listeners = new Set<() => void>();

// Every API call that answers 401 calls this: the login cookie is missing, expired or was revoked.
export function signalUnauthorized() {
  for (const l of [...listeners]) l();
}

export function onUnauthorized(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const sessionListeners = new Set<(session: SessionInfo) => void>();

// Every answer of the server about the login: another tab can log in as somebody else, and the cookie is shared.
export function onSession(listener: (session: SessionInfo) => void): () => void {
  sessionListeners.add(listener);
  return () => sessionListeners.delete(listener);
}

export async function fetchSession(): Promise<SessionInfo> {
  const res = await fetch("/api/session", { credentials: "same-origin", headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`The server answered ${res.status}.`);
  const session = SessionInfo.parse(await res.json());
  for (const l of [...sessionListeners]) l(session);
  return session;
}

export type LoginResult =
  | { ok: true }
  | { ok: false; reason: "invalid" }
  // retryAfter: seconds from the Retry-After header, null when the server sent none.
  | { ok: false; reason: "limited"; retryAfter: number | null }
  | { ok: false; reason: "network" }
  | { ok: false; reason: "other"; status: number; message: string | null };

export function parseRetryAfter(value: string | null, now: number = Date.now()): number | null {
  if (!value) return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : null;
}

export async function login(token: string): Promise<LoginResult> {
  let res: Response;
  try {
    res = await fetch("/api/login", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
  } catch {
    return { ok: false, reason: "network" };
  }
  if (res.ok) return { ok: true };
  if (res.status === 401) return { ok: false, reason: "invalid" };
  if (res.status === 429) return { ok: false, reason: "limited", retryAfter: parseRetryAfter(res.headers.get("retry-after")) };
  const body: unknown = await res.json().catch(() => null);
  const parsed = ApiError.safeParse(body);
  return { ok: false, reason: "other", status: res.status, message: parsed.success ? parsed.data.error : null };
}

// A 401 means the cookie was already invalid: the page is logged out either way.
export async function logout(): Promise<void> {
  let res: Response;
  try {
    res = await fetch("/api/logout", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: "{}" });
  } catch {
    throw new Error("Cannot reach the server. You are still logged in.");
  }
  if (!res.ok && res.status !== 401) throw new Error(`The server answered ${res.status}. You are still logged in.`);
}

// The browser does not show why a WebSocket upgrade failed, so a closed feed asks the server whether the
// login still holds before it tries again. A server that does not answer is retried as before.
export async function feedMayReconnect(): Promise<boolean> {
  try {
    const s = await fetchSession();
    if (s.required && !s.authenticated) {
      signalUnauthorized();
      return false;
    }
  } catch {
    return true;
  }
  return true;
}

export function waitText(seconds: number): string {
  if (seconds < 90) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minutes`;
}

export function loginError(result: Exclude<LoginResult, { ok: true }>): string {
  switch (result.reason) {
    case "invalid":
      return "This token is not valid.";
    case "limited":
      return result.retryAfter === null ? "Too many tries. Wait and try again." : `Too many tries. Wait ${waitText(result.retryAfter)} and try again.`;
    case "network":
      return "Cannot reach the server. Check that it is running, then try again.";
    case "other":
      return result.message ? `The server answered ${result.status}: ${result.message}` : `The server answered ${result.status}.`;
  }
}
