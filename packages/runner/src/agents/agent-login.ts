import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { COMPOSE_ENV, inCompose } from "@brt/protocol";

// The login of Grok Build on the worker: read from its own file, renewed only by its own program, never written here.

export const GROK_LOGIN_FILE = join(".grok", "auth.json");

const LOGIN_COMMAND = "grok login --device-auth";

// How a person gives the worker a Grok login, as claudeLoginFix for Claude.
export const grokLoginFix = (env: Record<string, string | undefined>): string =>
  inCompose(env)
    ? `Run \`docker compose run --rm --no-deps --entrypoint grok worker ${LOGIN_COMMAND.slice("grok ".length)}\`.`
    : env[COMPOSE_ENV] === "runner"
      ? "Run the setup step of the runner image (docs/guides/runner-image.md)."
      : `As the runner's user, run \`${LOGIN_COMMAND}\`.`;

export const noGrokLogin = (env: Record<string, string | undefined>): string => `Grok Build on the worker has no login. ${grokLoginFix(env)}`;
export const grokLoginProblem = (env: Record<string, string | undefined>): string => `The login of Grok Build on the worker has ended or was not accepted. Log in again: ${grokLoginFix(env)}`;

// The ids of the account, which the program inside the sandbox repeats in the headers of its requests.
export interface AccountIds {
  user: string;
  team: string;
}

export interface StoredLogin {
  key: string;
  ids: Partial<AccountIds>;
  // ms since 1970. Absent: the file does not say.
  expires_at?: number;
  // The program can renew it without a person.
  renewable: boolean;
}

const MAX_LOGIN_BYTES = 1024 * 1024;
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** The login with the latest end, or null. No error is passed on: that of JSON.parse quotes the file. */
export function readGrokLogin(file: string): StoredLogin | null {
  let parsed: unknown;
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > MAX_LOGIN_BYTES) return null;
      parsed = JSON.parse(readFileSync(fd, "utf8"));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const logins = Object.entries(parsed).flatMap(([name, value]): StoredLogin[] => {
    // Another issuer is the login of a company's own service, which the host of the proxy does not know.
    if (!/^https:\/\/(auth|accounts)\.x\.ai(::|\/)/.test(name) || typeof value !== "object" || value === null) return [];
    const entry = value as Record<string, unknown>;
    const key = text(entry.key);
    if (key === undefined || !/^[\x21-\x7e]{20,16384}$/.test(key)) return [];
    const end = Date.parse(text(entry.expires_at) ?? "");
    const user = text(entry.user_id);
    const team = text(entry.team_id);
    return [{ key, ids: { ...(user ? { user } : {}), ...(team ? { team } : {}) }, ...(Number.isNaN(end) ? {} : { expires_at: end }), renewable: text(entry.refresh_token) !== undefined }];
  });
  return logins.sort((a, b) => (b.expires_at ?? 0) - (a.expires_at ?? 0))[0] ?? null;
}

export type LoginAnswer = { login: StoredLogin } | { problem: string };

/** Gives the proxy the key of the worker's user for one request. */
export interface AgentLogin {
  current(): Promise<LoginAnswer>;
  // The host refused this key, also in a request of the proxy's own. Resolves with another one when there is one now.
  refused(key: string): Promise<LoginAnswer>;
}

export interface GrokLoginOptions {
  home: string;
  // Absent: nothing renews the login.
  program?: () => string | null;
  state_dir: string;
  env: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  now?: () => number;
  renew_timeout_ms?: number;
  // Between two tries of a renewal that did not work.
  retry_ms?: number;
}

const RENEW_BEFORE_MS = 10 * 60_000;
// With less than this left, a request waits for the renewal.
const WAIT_BEFORE_MS = 60_000;
// The same for the program, whose own default is 5 minutes. A little more, so that it agrees that it is time.
const PROGRAM_RENEWS_BEFORE_S = 15 * 60;
// The program may not be stopped between the answer of the login server and its write of the file: the old refresh token
// is used up by then. So it gets far more time than it needs (0.1 to 0.3 s against a local server).
const RENEW_TIMEOUT_MS = 60_000;
const KILL_AFTER_MS = 5_000;
const RETRY_MS = 60_000;

const RENEW_ENV = ["PATH", "USER", "LOGNAME", "LANG", "TZ", "http_proxy", "https_proxy", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"];

// Switches off what the program does besides the work: updates, usage data, crash reports, traces and experiments.
export const GROK_QUIET_ENV = {
  GROK_DISABLE_AUTOUPDATER: "1",
  GROK_TELEMETRY_ENABLED: "false",
  GROK_TELEMETRY_TRACE_UPLOAD: "false",
  GROK_FEEDBACK_ENABLED: "false",
  GROK_DISABLE_EXPERIMENTS: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
} as const;

export function createGrokLogin(options: GrokLoginOptions): AgentLogin {
  const file = join(options.home, GROK_LOGIN_FILE);
  const now = options.now ?? Date.now;
  let running: Promise<boolean> | null = null;
  let lastTry = -Infinity;
  // Digests of the keys that the host refused and that the program did not want to renew. A try that failed is not one.
  const tried = new Set<string>();

  // `grok models` lists the models. Before it asks for them it renews a login that is close to its end, as every command
  // of the program does, and it calls no model.
  // false: the program did not run to its good end.
  async function renewOnce(beforeS: number): Promise<boolean> {
    const program = options.program?.() ?? null;
    if (program === null) return false;
    mkdirSync(options.state_dir, { recursive: true, mode: 0o700 });
    // Empty, so that the program finds no configuration of a project.
    const cwd = mkdtempSync(join(options.state_dir, "agent-login-"));
    try {
      const env: Record<string, string> = { ...GROK_QUIET_ENV, HOME: options.home, GROK_AUTH_EARLY_INVALIDATION_SECS: String(beforeS) };
      for (const name of RENEW_ENV) if (options.env[name] !== undefined) env[name] = options.env[name];
      const how = await new Promise<string | null>((resolve) => {
        const child = spawn(program, ["models"], { cwd, env, stdio: "ignore" });
        let timedOut = false;
        let killer: NodeJS.Timeout | undefined;
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
          killer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
        }, options.renew_timeout_ms ?? RENEW_TIMEOUT_MS);
        const done = (said: string | null) => {
          clearTimeout(timer);
          clearTimeout(killer);
          resolve(said);
        };
        child.once("error", () => done("it could not start"));
        child.once("exit", (code) => done(timedOut ? "it took too long" : code === 0 ? null : `it ended with ${code ?? "a signal"}`));
      });
      if (how !== null) options.log?.(`\`grok models\`, which renews the login of Grok Build, did not work: ${how}`);
      return how === null;
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  const mayRenew = () => now() - lastTry >= (options.retry_ms ?? RETRY_MS);

  function renew(beforeS: number): Promise<boolean> {
    if (running !== null) return running;
    if (!mayRenew()) return Promise.resolve(false);
    lastTry = now();
    running = renewOnce(beforeS)
      .catch(() => false)
      .finally(() => (running = null));
    return running;
  }

  const answer = (login: StoredLogin | null): LoginAnswer => {
    if (login === null) return { problem: noGrokLogin(options.env) };
    return login.expires_at !== undefined && login.expires_at <= now() ? { problem: grokLoginProblem(options.env) } : { login };
  };

  return {
    async current() {
      const login = readGrokLogin(file);
      if (login?.expires_at === undefined || login.expires_at - now() > RENEW_BEFORE_MS) return answer(login);
      const renewed = renew(PROGRAM_RENEWS_BEFORE_S);
      if (login.expires_at - now() > WAIT_BEFORE_MS) return answer(login);
      await renewed;
      return answer(readGrokLogin(file));
    },
    async refused(key) {
      let login = readGrokLogin(file);
      const id = createHash("sha256").update(key).digest("hex");
      if (login?.key === key && (running !== null || (mayRenew() && !tried.has(id)))) {
        // The program renews a refused login only when it counts as close to its end: a little more than it has left. With
        // far more than that, the program renews the new one again before each of its requests.
        const worked = await renew(Math.max(PROGRAM_RENEWS_BEFORE_S, Math.ceil(((login.expires_at ?? now()) - now()) / 1000) + 60));
        login = readGrokLogin(file);
        if (worked && login?.key === key) tried.add(id);
      }
      return login === null || login.key === key ? { problem: grokLoginProblem(options.env) } : answer(login);
    },
  };
}
