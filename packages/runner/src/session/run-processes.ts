import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

export interface RunProcess {
  pid: number;
  name: string;
}

const attempt = <T>(read: () => T): T | null => {
  try {
    return read();
  } catch {
    return null;
  }
};

// mountinfo writes a space, a tab, a newline and a backslash as octal.
const escaped = (path: string): string => path.replace(/[ \t\n\\]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`);

/** Of these processes, the ones that surely have a mount inside the folder: a sandbox that cannot be read is not one. */
export const withMountIn = (processes: readonly RunProcess[], dir: string, proc = "/proc"): RunProcess[] =>
  processes.filter(({ pid }) => attempt(() => readFileSync(`${proc}/${pid}/mountinfo`, "utf8"))?.includes(`${escaped(dir)}/`) === true);

/**
 * The processes of this user that belong to a session or a command of the run: a sandbox that has a mount inside the run
 * folder, or a process with BRT_RUN_ID of the run that names the folder in its environment or works in it. The mounts are
 * what counts for a command of a sandbox, since it can change its own environment, and its first process keeps them until
 * the sandbox is gone. null: /proc does not say.
 */
export function runProcesses(runId: string, runDir: string, proc = "/proc"): RunProcess[] | null {
  const own = attempt(() => readlinkSync(`${proc}/self/ns/mnt`));
  const uid = process.getuid?.();
  const names = attempt(() => readdirSync(proc));
  if (own === null || uid === undefined || names === null) return null;
  const marker = `BRT_RUN_ID=${runId}`;
  const inside = `${escaped(runDir)}/`;
  const found: RunProcess[] = [];
  for (const entry of names) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    const dir = `${proc}/${entry}`;
    const status = attempt(() => readFileSync(`${dir}/status`, "utf8"));
    if (status === null || Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]) !== uid || /^State:\s+Z/m.test(status)) continue;
    const name = /^Name:\s+(.*)$/m.exec(status)?.[1] ?? "?";
    const space = attempt(() => readlinkSync(`${dir}/ns/mnt`));
    const mounts = space === own ? "" : attempt(() => readFileSync(`${dir}/mountinfo`, "utf8"));
    const env = attempt(() => readFileSync(`${dir}/environ`, "utf8"))?.split("\0") ?? [];
    const ours = env.includes(marker) && (env.some((item) => item.includes(runDir)) || attempt(() => readlinkSync(`${dir}/cwd`))?.startsWith(runDir) === true);
    // The socat that Claude Code runs outside the sandbox outlives a killed session. It holds no mount and starts nothing.
    if (name === "socat" && !mounts?.includes(inside)) continue;
    // A sandbox that is just being set up may not be readable yet.
    if (ours || mounts?.includes(inside) || (mounts === null && name === "bwrap")) found.push({ pid: Number(entry), name });
  }
  return found;
}

// One scan reads all of /proc, 20 to 60 ms on a busy machine. Most sandboxes are gone after 2 s.
const POLL_MS = 100;
const SLOW_POLL_MS = 1_000;
const FAST_FOR_MS = 2_000;

/** Waits until no process of the run is left. What is left after `ms`, or null when nobody can know. */
export async function runProcessesGone(runId: string, runDir: string, ms: number, signal?: AbortSignal): Promise<RunProcess[] | null> {
  const started = performance.now();
  for (;;) {
    const left = runProcesses(runId, runDir);
    const waited = performance.now() - started;
    if (left === null || left.length === 0 || waited >= ms || signal?.aborted) return left;
    await sleep(Math.min(waited < FAST_FOR_MS ? POLL_MS : SLOW_POLL_MS, ms - waited), undefined, { signal }).catch(() => undefined);
  }
}
