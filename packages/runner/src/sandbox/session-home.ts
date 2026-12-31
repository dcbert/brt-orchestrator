import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readdir, readlink, rm, statfs, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { removeTreeAsync } from "../workspace/workspace.ts";

/** A writable home folder of the worker and the changes that the setup and the gates of one run made to it. */
export interface RunCache {
  // Relative to the home folder.
  rel: string;
  upper: string;
  // The worker's own folder; null when it has none or the run started with an empty one.
  lower: string | null;
}

export interface SessionHome {
  // Everything of this session, to remove when it ends.
  root: string;
  dir: string;
  // Sets HOME for the Bash commands of the session. Outside `dir`, so that no command can change it.
  env_file: string;
  // Files of the run that are only a link to the copy of the gates, because a limit was reached.
  linked: number;
}

export const SESSION_HOME_DIR = ".session-home";

export interface SessionHomeLimits {
  // Links to files that only the worker has. Past it a whole folder becomes one link, which commands can only read.
  links: number;
  // After large_ms only files up to small_bytes are copied (the lock files and indexes that a tool opens for writing),
  // after all_ms none, and after give_up_ms the session gets no home folder.
  large_ms: number;
  all_ms: number;
  give_up_ms: number;
  small_bytes: number;
  // Bytes to copy, and never more than half of the free space.
  bytes: number;
}

// The server waits 30 s for the start of a session.
export const SESSION_HOME_LIMITS: SessionHomeLimits = { links: 40_000, large_ms: 5_000, all_ms: 9_000, give_up_ms: 14_000, small_bytes: 1024 * 1024, bytes: 4 * 1024 ** 3 };

const STOP_WAIT_MS = 5_000;
const PARALLEL = 16;
const CHUNK = 1024 * 1024;

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

// Runs up to PARALLEL tasks at the same time. add() waits for a free place, and throws the first error of any task.
function taskPool() {
  const running = new Set<Promise<void>>();
  let failure: { error: unknown } | null = null;
  const check = () => {
    if (failure) throw failure.error;
  };
  return {
    async add(task: () => Promise<void>): Promise<void> {
      while (running.size >= PARALLEL) await Promise.race(running);
      check();
      const one: Promise<void> = task()
        .catch((error: unknown) => void (failure ??= { error }))
        .finally(() => running.delete(one));
      running.add(one);
    },
    async done(): Promise<void> {
      while (running.size > 0) await Promise.race(running);
      check();
    },
    async idle(): Promise<void> {
      while (running.size > 0) await Promise.race(running);
    },
  };
}

/** Removes what earlier sessions of the run left, except `keep`. */
export async function removeSessionHomes(runDir: string, keep?: string): Promise<void> {
  const base = join(runDir, SESSION_HOME_DIR);
  if (!(await lstat(base).catch(() => null))?.isDirectory()) return;
  for (const name of await readdir(base)) if (join(base, name) !== keep) await removeTreeAsync(join(base, name));
}

/**
 * A home folder for the Bash commands of one session: the tool caches as the gates of the run see them, but a copy, so
 * that a command can write them and neither a gate nor the worker ever reads what it wrote. What only the worker has is
 * a link to the worker's file, which the session sandbox shows read-only, like the files past the limits. Made new for
 * each session and never on top of an earlier one: a command could have left links there. When it fails, nothing of it
 * stays.
 */
export async function makeSessionHome(
  runDir: string,
  home: string,
  caches: readonly RunCache[],
  tools: readonly string[],
  options: { limits?: Partial<SessionHomeLimits>; signal?: AbortSignal } = {},
): Promise<SessionHome> {
  const limits = { ...SESSION_HOME_LIMITS, ...options.limits };
  const base = join(runDir, SESSION_HOME_DIR);
  await mkdir(base, { recursive: true });
  if (!(await lstat(base)).isDirectory()) throw new Error(`${base} is not a folder`);
  const root = await mkdtemp(join(base, "s-"));
  // Not awaited: it can be large. What stays goes with the next session or with the run.
  removeSessionHomes(runDir, root).catch(() => undefined);
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const cancel = () => stop.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  const work = fill(root, home, caches, tools, limits, stop.signal);
  try {
    // One call to a busy disk can take longer than any limit, so the work itself is not waited for.
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        stop.signal.addEventListener("abort", () => reject(stop.signal.reason as Error), { once: true });
        if (stop.signal.aborted) reject(stop.signal.reason as Error);
        timer = setTimeout(() => stop.abort(new Error(`the copy of the tool caches was not ready after ${limits.give_up_ms / 1000} s`)), limits.give_up_ms);
      }),
    ]);
  } catch (err) {
    stop.abort(err);
    const removed = work
      .catch(() => undefined)
      .then(() => removeTreeAsync(root))
      .catch(() => undefined);
    // Whoever stops the run removes its folder next, and that fails while a copy still makes files in it.
    if (options.signal?.aborted) await Promise.race([removed, sleep(STOP_WAIT_MS, undefined, { ref: false })]);
    throw err;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
  }
}

async function fill(root: string, home: string, caches: readonly RunCache[], tools: readonly string[], limits: SessionHomeLimits, signal: AbortSignal): Promise<SessionHome> {
  const pool = taskPool();
  try {
    return await fillWith(pool, root, home, caches, tools, limits, signal);
  } finally {
    // Also after an error: no copy may write when the caller removes the folder.
    await pool.idle();
  }
}

async function fillWith(pool: ReturnType<typeof taskPool>, root: string, home: string, caches: readonly RunCache[], tools: readonly string[], limits: SessionHomeLimits, signal: AbortSignal): Promise<SessionHome> {
  const started = performance.now();
  const spent = () => performance.now() - started;
  const { bavail, bsize } = await statfs(root);
  let bytes = Math.min(limits.bytes, (bavail * bsize) / 2);
  let links = 0;
  let linked = 0;
  const later: { from: string; to: string }[] = [];
  const dir = join(root, "home");
  await mkdir(dir);

  // false: a limit was reached before the end, and nothing is at `to`.
  async function copyLarge(from: string, to: string): Promise<boolean> {
    try {
      await copyFile(from, to, constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL);
      return true;
    } catch {
      // A file system without shared blocks.
    }
    await rm(to, { force: true });
    const source = await open(from, "r");
    try {
      const target = await open(to, "wx", 0o600);
      try {
        const chunk = Buffer.alloc(CHUNK);
        for (;;) {
          signal.throwIfAborted();
          if (spent() > limits.large_ms) break;
          const { bytesRead } = await source.read(chunk, 0, CHUNK);
          if (bytesRead === 0) return true;
          await target.writeFile(chunk.subarray(0, bytesRead));
        }
      } finally {
        await target.close();
      }
    } finally {
      await source.close();
    }
    await rm(to, { force: true });
    return false;
  }

  async function copyOne(from: string, to: string): Promise<void> {
    signal.throwIfAborted();
    const { size, mode } = await lstat(from);
    const large = size > limits.small_bytes;
    const fits = size <= bytes && spent() <= (large ? limits.large_ms : limits.all_ms);
    if (fits) bytes -= size;
    if (fits && large && (await copyLarge(from, to))) return chmod(to, (mode & 0o777) | 0o600);
    if (fits && !large) {
      await copyFile(from, to, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      return chmod(to, (mode & 0o777) | 0o600);
    }
    linked += 1;
    await symlink(from, to);
  }

  async function copyUpper(upper: string, lower: string | null, to: string): Promise<void> {
    const own = await readdir(upper, { withFileTypes: true });
    const names = new Set(own.map((entry) => entry.name));
    const below = lower === null ? [] : await readdir(lower, { withFileTypes: true }).catch(() => []);
    const lowerDirs = new Set(below.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
    for (const entry of own) {
      signal.throwIfAborted();
      const from = join(upper, entry.name);
      const target = join(to, entry.name);
      if (entry.isDirectory()) {
        const under = lower !== null && lowerDirs.has(entry.name) ? join(lower, entry.name) : null;
        if (under === null && spent() > limits.all_ms) {
          linked += 1;
          await symlink(from, target);
          continue;
        }
        await mkdir(target);
        await copyUpper(from, under, target);
      } else if (entry.isSymbolicLink()) await symlink(await readlink(from), target);
      else if (entry.isFile()) await pool.add(() => copyOne(from, target));
      // A character device is how the overlay notes a removed file: it stays in `names`, so the worker's file is not shown.
    }
    if (lower !== null) await linkWorker(lower, below.filter((entry) => !names.has(entry.name)), to);
  }

  async function linkWorker(lower: string, entries: { name: string; isDirectory(): boolean }[], to: string): Promise<void> {
    for (const entry of entries) {
      signal.throwIfAborted();
      const from = join(lower, entry.name);
      if (entry.isDirectory()) later.push({ from, to: join(to, entry.name) });
      else {
        links += 1;
        await pool.add(() => symlink(from, join(to, entry.name)));
      }
    }
  }

  for (const cache of caches) {
    const to = join(dir, cache.rel);
    await mkdir(to, { recursive: true });
    await copyUpper(cache.upper, cache.lower, to);
  }
  // Level by level, so that the folders in which a tool makes its files are real ones for as long as the limits allow.
  for (let at = 0; at < later.length; at += 1) {
    signal.throwIfAborted();
    const { from, to } = later[at] as { from: string; to: string };
    const entries = spent() > limits.all_ms ? null : await readdir(from, { withFileTypes: true }).catch(() => null);
    if (entries === null || links + later.length - at + entries.length > limits.links) {
      await symlink(from, to);
      continue;
    }
    await mkdir(to);
    await linkWorker(from, entries, to);
  }
  await pool.done();
  for (const rel of tools) {
    const to = join(dir, rel);
    if (!(await lstat(join(home, rel)).catch(() => null))) continue;
    try {
      await mkdir(dirname(to), { recursive: true });
      await symlink(join(home, rel), to);
    } catch {
      // Inside a cache folder, which shows it already.
    }
  }
  const envFile = join(root, "env.sh");
  await writeFile(envFile, `export HOME=${quote(dir)}\n`, { flag: "wx", mode: 0o444 });
  signal.throwIfAborted();
  return { root, dir, env_file: envFile, linked };
}
