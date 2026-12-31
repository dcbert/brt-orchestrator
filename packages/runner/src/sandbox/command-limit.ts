import { readFileSync, readdirSync } from "node:fs";
import { MAX_TIMEOUT_MS } from "@brt/protocol";

// How long a sandbox may take to close after its command ended.
export const SANDBOX_CLOSE_MS = 300_000;
const CLOSE_CHECK_MS = 200;
// PF_EXITING in include/linux/sched.h.
const EXITING = 0x4;

export function childrenOf(pid: number): number[] {
  try {
    return readdirSync(`/proc/${pid}/task`).flatMap((task) =>
      readFileSync(`/proc/${pid}/task/${task}/children`, "utf8")
        .split(" ")
        .filter((word) => word.trim() !== "")
        .map(Number),
    );
  } catch {
    return [];
  }
}

function exiting(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[6]) & EXITING) !== 0;
  } catch {
    return false;
  }
}

/**
 * Calls stop when a sandboxed command has not ended after limitMs. bwrap returns only when the sandbox is gone, and
 * the unmount of an overlay first writes all unsaved data of the disk, also that of other programs. A command that has
 * ended keeps its result, so that time does not count, up to closeMs. Returns what cancels the limit.
 */
export function limitSandboxed(pid: number | undefined, limitMs: number, stop: () => void, closeMs = SANDBOX_CLOSE_MS): () => void {
  const until = Date.now() + limitMs + closeMs;
  const check = () => {
    const inner = pid === undefined ? [] : childrenOf(pid);
    if (inner.length > 0 && inner.every(exiting) && Date.now() < until) timer = setTimeout(check, CLOSE_CHECK_MS);
    else stop();
  };
  let timer = setTimeout(check, Math.min(limitMs, MAX_TIMEOUT_MS));
  return () => clearTimeout(timer);
}
