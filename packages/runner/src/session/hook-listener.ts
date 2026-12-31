import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { basename, dirname, join } from "node:path";

export const HOOK_PATH = "/hook";
export const HOOK_BODY_LIMIT = 1024 * 1024;
export const SECRET_HEADER = "x-brt-hook-secret";
// Set by the hook config from BRT_RUN_ID, which the runner sets for the sessions it starts itself.
export const RUN_ID_HEADER = "x-brt-run-id";

export const hookSecretPath = (stateDir: string): string => join(stateDir, "hook-secret");
export const hookSocketPath = (stateDir: string): string => join(stateDir, "hooks", "hook.sock");
// sun_path holds 108 bytes with the closing zero.
export const MAX_SOCKET_PATH = 107;

// Made at the first start with mode 600. A file that others can read is made private again.
export function ensureHookSecret(stateDir: string): string {
  const path = hookSecretPath(stateDir);
  if (!existsSync(path)) {
    try {
      writeFileSync(path, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600, flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  if (statSync(path).mode & 0o077) chmodSync(path, 0o600);
  const secret = readFileSync(path, "utf8").trim();
  if (secret.length < 16) throw new Error(`${path} holds no usable secret; delete it and restart the runner`);
  return secret;
}

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

export function secretMatches(given: string | undefined, secret: string): boolean {
  return timingSafeEqual(digest(given ?? ""), digest(secret)) && given !== undefined && given !== "";
}

export interface HookRequest {
  payload: Record<string, unknown>;
  // Empty unless the session was started by a brt runner.
  brt_run_id: string;
}

interface HookHandlers {
  onHook: (request: HookRequest) => void;
  log: (level: "info" | "warn" | "error", message: string) => void;
}

export interface HookListenerOptions extends HookHandlers {
  port: number;
  secret: string;
}

export interface HookListener {
  readonly port: number;
  close(): Promise<void>;
}

export interface HookSocketOptions extends HookHandlers {
  path: string;
  // The user the folders must belong to. Absent: the runner's own user.
  uid?: number;
}

export interface HookSocket {
  readonly path: string;
  close(): Promise<void>;
}

const header = (req: IncomingMessage, name: string): string | undefined => {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

function reply(res: ServerResponse, status: number, body: object): void {
  if (res.headersSent) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), connection: "close" });
  res.end(text);
}

// Every accepted hook gets 200 with {} at once: no decision, so the session goes on as if there were no hook.
// `check` refuses a request before its body is read: [status, error], or null to go on.
function hookServer(options: HookHandlers, check: (req: IncomingMessage) => [number, string] | null): Server {
  const server = createServer((req, res) => {
    const refuse = (status: number, error: string) => {
      reply(res, status, { error });
      req.resume();
    };
    if (req.method !== "POST" || (req.url ?? "").split("?")[0] !== HOOK_PATH) return refuse(404, "not found");
    if (req.headers.origin !== undefined) return refuse(403, "requests from a web page are refused");
    const refused = check(req);
    if (refused !== null) return refuse(...refused);
    if (!/^application\/json\b/i.test(header(req, "content-type") ?? "")) return refuse(415, "JSON only");
    const declared = Number(header(req, "content-length") ?? "0");
    if (declared > HOOK_BODY_LIMIT) return refuse(413, "body too large");
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > HOOK_BODY_LIMIT) {
        done = true;
        reply(res, 413, { error: "body too large" });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      let payload: unknown;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return reply(res, 400, { error: "not JSON" });
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return reply(res, 400, { error: "not a JSON object" });
      reply(res, 200, {});
      const request: HookRequest = { payload: payload as Record<string, unknown>, brt_run_id: header(req, RUN_ID_HEADER)?.trim() ?? "" };
      setImmediate(() => {
        try {
          options.onHook(request);
        } catch (err) {
          options.log("error", `hook could not be handled: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
    });
    req.on("error", () => undefined);
  });
  server.headersTimeout = 5_000;
  server.requestTimeout = 10_000;
  return server;
}

const closeServer = (server: Server): Promise<void> =>
  new Promise<void>((done) => {
    server.closeAllConnections();
    server.close(() => done());
  });

// The HTTP hooks of older installs. Loopback only, with the secret in a header. Claude Code treats a refused or
// failed request as a non-blocking error.
export function startHookListener(options: HookListenerOptions): Promise<HookListener> {
  let port = options.port;
  const server = hookServer(options, (req) => {
    const host = header(req, "host");
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return [403, "wrong Host"];
    if (!secretMatches(header(req, SECRET_HEADER), options.secret)) return [401, "wrong or missing secret"];
    return null;
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => {
      server.off("error", reject);
      port = (server.address() as AddressInfo).port;
      resolve({ port, close: () => closeServer(server) });
    });
  });
}

const answers = (path: string): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

// The folder is the access check: it has mode 700 and belongs to the runner's user, so only that user and root
// can reach the socket. Its parent, the state folder, must not let another user swap it: it must belong to the
// runner's user or root, and a group or other write bit of the runner's own folder (umask 002) is removed. Links are
// followed first, so a state folder that is a link to a private folder is fine. Returns the real path of the socket.
function prepareSocketFolder(path: string, log: HookHandlers["log"], uid: number | undefined): string {
  const mine = (owner: number): boolean => uid === undefined || owner === uid;
  const stateDir = dirname(dirname(path));
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const realState = realpathSync(stateDir);
  const parent = statSync(realState);
  if (!parent.isDirectory()) throw new Error(`${realState} is not a folder`);
  if (!mine(parent.uid) && parent.uid !== 0) throw new Error(`${realState} belongs to another user`);
  if (parent.mode & 0o022 && !(parent.mode & 0o1000)) {
    if (!mine(parent.uid)) throw new Error(`${realState} can be changed by other users`);
    chmodSync(realState, parent.mode & 0o7755);
    log("warn", `${realState} could be changed by other users; its group and other write rights were removed`);
  }
  const dir = join(realState, basename(dirname(path)));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const folder = lstatSync(dir);
  if (!folder.isDirectory()) throw new Error(`${dir} is not a folder`);
  if (!mine(folder.uid)) throw new Error(`${dir} belongs to another user`);
  if (folder.mode & 0o077) chmodSync(dir, 0o700);
  const real = join(dir, basename(path));
  for (const p of new Set([path, real])) {
    if (Buffer.byteLength(p) > MAX_SOCKET_PATH) throw new Error(`the path ${p} is longer than ${MAX_SOCKET_PATH} bytes; set BRT_STATE_DIR to a shorter folder`);
  }
  return real;
}

// A lock older than this was left by a runner that died while it held it: the work under the lock takes
// milliseconds.
export const SOCKET_LOCK_STALE_MS = 2_000;
const SOCKET_LOCK_WAIT_MS = 3_000;

// Runs `work` while this process holds hooks/hook.lock, so the check of the final socket name and its rename or
// removal by two runners never interleave. A lock older than SOCKET_LOCK_STALE_MS is removed, so a crash cannot block
// a later start.
async function withSocketLock<T>(dir: string, work: () => T): Promise<T> {
  const lock = join(dir, "hook.lock");
  const deadline = Date.now() + SOCKET_LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    try {
      if (Date.now() - statSync(lock).mtimeMs > SOCKET_LOCK_STALE_MS) {
        unlinkSync(lock);
        continue;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    if (Date.now() > deadline) throw new Error(`${lock} is held by another runner`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  try {
    return work();
  } finally {
    rmSync(lock, { force: true });
  }
}

// Hooks of the current installs: a command hook posts its input to this socket with curl. No secret: only the
// runner's user can reach the socket. The socket is bound under a name of its own and then renamed over the final
// name, so two runners that start at the same time never remove each other's socket; the one that renames last
// is reached. On close the final name is removed only while it is still this socket; the lock keeps another runner
// from renaming its socket over the name between that check and the removal.
export async function startHookSocket(options: HookSocketOptions): Promise<HookSocket> {
  const real = prepareSocketFolder(options.path, options.log, options.uid ?? process.getuid?.());
  let old;
  try {
    old = lstatSync(real);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (old !== undefined && !old.isSocket()) throw new Error(`${options.path} exists and is not a socket`);
  if (old !== undefined && (await answers(real))) throw new Error(`another process listens on ${options.path}`);
  // No longer than "hook.sock", so the length check of the final name covers it.
  const temp = join(dirname(real), `.${randomBytes(4).toString("hex")}`);
  const server = hookServer(options, () => null);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(temp, () => {
      server.off("error", reject);
      resolve();
    });
  });
  let ino: number;
  try {
    chmodSync(temp, 0o600);
    ino = lstatSync(temp).ino;
    await withSocketLock(dirname(real), () => renameSync(temp, real));
  } catch (err) {
    await closeServer(server);
    throw err;
  }
  return {
    path: options.path,
    // While the server is open its socket keeps the inode, so no other socket can have it yet.
    close: async () => {
      try {
        await withSocketLock(dirname(real), () => {
          if (lstatSync(real).ino === ino) unlinkSync(real);
        });
      } catch {
        // Gone already, or the lock is held: the name stays, and the next runner replaces it.
      }
      await closeServer(server);
    },
  };
}
