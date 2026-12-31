import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { SessionInfo } from "@brt/protocol";
import { fetchSession, login, loginError, logout, onSession, onUnauthorized } from "../../auth.ts";
import { forgetRepo } from "../../last-repo.ts";
import { forgetTitles } from "../../ticket-title.ts";
import type { FeedStore } from "../../feed/store.ts";
import { Button } from "../../components/ui/button.tsx";
import { Logo } from "../../components/app/logo.tsx";
import { Unreachable } from "../../components/app/unreachable.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../components/ui/tabs.tsx";
import { dropAllDrafts } from "../evaluate/draft.ts";
import { SpinnerIcon } from "../shared/icons.tsx";
import { Notice } from "../shared/Notice.tsx";
import { AuthContext } from "../shared/useAuth.ts";

export const SESSION_ENDED = "Your login ended. Enter the token again.";
export const LOGGED_OUT = "You are logged out.";

const NEW_TOKEN = [
  { id: "docker", label: "Docker", command: "docker compose exec orchestrator node packages/server/src/main.ts ui-token", where: "Run it in the folder of the repo." },
  { id: "node", label: "Node", command: "node packages/server/src/main.ts ui-token", where: "Run it in the folder of the repo, with the server's BRT_DB." },
];

type Phase =
  | { kind: "checking" }
  | { kind: "unreachable" }
  | { kind: "login"; notice: string | null }
  | { kind: "in"; required: boolean; user?: SessionInfo["user"] };

// Shows the login page until the server accepts the browser's cookie, and starts the feed only then.
export function AuthGate({ store, children, retryMs = 3000 }: { store: FeedStore; children: ReactNode; retryMs?: number }) {
  const [phase, setPhase] = useState<Phase>({ kind: "checking" });
  const [attempt, setAttempt] = useState(0);
  const loggedInHere = useRef(false);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    fetchSession().then(
      (s) => {
        if (cancelled) return;
        // Still on the login page: a login just worked, but the browser did not keep its cookie.
        setPhase((p) => (s.authenticated || !s.required ? { kind: "in", required: s.required, user: s.user } : { kind: "login", notice: p.kind === "login" ? SESSION_ENDED : null }));
      },
      () => {
        if (cancelled) return;
        setPhase({ kind: "unreachable" });
        timer = setTimeout(() => setAttempt((n) => n + 1), retryMs);
      },
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [attempt, retryMs]);

  const signedIn = phase.kind === "in";
  useEffect(() => {
    if (!signedIn) return;
    store.start();
    return () => store.stop();
  }, [signedIn, store]);

  useEffect(
    () =>
      onUnauthorized(() => {
        store.stop();
        setPhase((p) => (p.kind === "login" ? p : { kind: "login", notice: SESSION_ENDED }));
      }),
    [store],
  );

  useEffect(
    () => onSession((s) => setPhase((p) => (p.kind === "in" && s.authenticated && (p.user?.id !== s.user?.id || p.user?.name !== s.user?.name) ? { ...p, user: s.user } : p))),
    [],
  );

  const doLogout = useCallback(async () => {
    await logout();
    // The next person who logs in on this browser must not see them.
    dropAllDrafts();
    forgetTitles();
    forgetRepo();
    store.stop();
    store.reset();
    setPhase({ kind: "login", notice: LOGGED_OUT });
  }, [store]);

  if (phase.kind === "checking" || phase.kind === "unreachable") {
    return (
      <div className="h-full bg-canvas">
        <Unreachable connecting={phase.kind === "checking"} />
      </div>
    );
  }
  if (phase.kind === "login") return <LoginPage notice={phase.notice} onDone={() => ((loggedInHere.current = true), setAttempt((n) => n + 1))} />;
  return <AuthContext.Provider value={{ required: phase.required, user: phase.user, loggedInHere: loggedInHere.current, logout: doLogout }}>{children}</AuthContext.Provider>;
}

export function LoginPage({ notice, onDone }: { notice: string | null; onDone: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const field = input.current;
    if (!field || pending) return;
    // Read straight from the field and clear it, so the token never sits in React state.
    const token = field.value.trim();
    field.value = "";
    if (!token) {
      setError("Enter the access token.");
      field.focus();
      return;
    }
    setPending(true);
    setError(null);
    const result = await login(token);
    setPending(false);
    if (result.ok) {
      onDone();
      return;
    }
    setError(loginError(result));
    input.current?.focus();
  };

  return (
    <main className="grid h-full place-items-center bg-floor px-4">
      <div className="w-full max-w-md rounded-lg bg-canvas px-8 py-8 max-sm:px-5">
        <Logo className="mb-8 h-9" />
        <h1 className="text-page font-extrabold">Log in</h1>
        <p className="mt-2 mb-6 text-body text-fg">This orchestrator runs code on your machines. Only a person with its access token can use it.</p>
        {notice && (
          <p key={notice} role="status" className="mb-4 rounded-md bg-raised px-3 py-2 text-body text-fg">
            {notice}
          </p>
        )}
        <form className="space-y-4" onSubmit={(e) => void submit(e)} noValidate>
          <div>
            <Label htmlFor="access-token" className="text-body">
              Access token
            </Label>
            <Input
              ref={input}
              id="access-token"
              name="token"
              type="password"
              autoComplete="current-password"
              maxLength={500}
              autoFocus
              aria-describedby="token-help"
              aria-invalid={error !== null}
              className="mt-2 font-mono"
            />
            <p id="token-help" className="mt-2 text-body text-muted">
              Your own token, or the shared one that the server printed at its first start. For a new shared token, pick how the server runs:
            </p>
            <Tabs defaultValue="docker" className="mt-2">
              <TabsList aria-label="How the server runs">
                {NEW_TOKEN.map((way) => (
                  <TabsTrigger key={way.id} value={way.id}>
                    {way.label}
                  </TabsTrigger>
                ))}
              </TabsList>
              {NEW_TOKEN.map((way) => (
                <TabsContent key={way.id} value={way.id}>
                  <code translate="no" className="block rounded-md bg-raised px-3 py-2 font-mono text-body break-words text-fg">{way.command}</code>
                  <p className="mt-1.5 text-body text-muted">{way.where}</p>
                </TabsContent>
              ))}
            </Tabs>
          </div>
          {error && <Notice key={error}>{error}</Notice>}
          <Button type="submit" className="w-full" disabled={pending}>
            {pending && <SpinnerIcon size={15} />}
            {/* An element of its own: a browser that translates replaces the text, and React puts the spinner before it. */}
            <span>Log in</span>
          </Button>
        </form>
      </div>
    </main>
  );
}
