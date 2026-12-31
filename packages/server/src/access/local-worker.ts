import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { BY_COMMAND } from "./access-log.ts";
import { enrolMachine, hashToken, newMachineToken } from "./machines.ts";
import type { Store } from "../store/store.ts";

// enrolled, reissued: the file holds a new token. kept: the file fits the database. The other three change nothing,
// because a person removed the machine, made a new token, or the file is lost: only a person decides that again.
export type LocalWorkerState = "enrolled" | "reissued" | "kept" | "removed" | "token-changed" | "file-missing";

const TOKEN = "BRT_RUNNER_TOKEN";
const MACHINE = "BRT_MACHINE_ID";

const valueIn = (text: string, name: string): string | undefined => new RegExp(`^${name}=(.*)$`, "m").exec(text)?.[1];

// Mode 0444: the runner of the other container has another user id, and only the two containers mount the volume.
function writeTokenFile(file: string, id: string, token: string): void {
  const next = `${file}.next`;
  mkdirSync(dirname(file), { recursive: true });
  rmSync(next, { force: true });
  writeFileSync(next, `${TOKEN}=${token}\n${MACHINE}=${id}\n`, { flag: "wx", mode: 0o400 });
  chmodSync(next, 0o444);
  renameSync(next, file);
}

/**
 * Enrols the worker that shares a volume with this server and writes its token to `file`, so no person copies it.
 * `again` makes a new token for it, also after a person removed the machine.
 */
export function enrolLocalWorker(store: Store, id: string, labels: string[], file: string, again = false): LocalWorkerState {
  const text = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  return store.transaction(() => {
    const record = store.getMachine(id);
    if (!again) {
      if (text !== undefined) {
        if (record === undefined) return "removed";
        const token = valueIn(text, TOKEN);
        return valueIn(text, MACHINE) === id && token !== undefined && record.token_hash === hashToken(token) ? "kept" : "token-changed";
      }
      if (record !== undefined) return "file-missing";
    }
    const made = record === undefined ? enrolMachine(store, { id, labels }, BY_COMMAND) : newMachineToken(store, id, BY_COMMAND);
    // Inside the transaction: a file that cannot be written leaves no machine that nobody has the token of.
    writeTokenFile(file, id, made.token);
    return record === undefined ? "enrolled" : "reissued";
  });
}
