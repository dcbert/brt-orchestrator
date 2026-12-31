import { createHash, randomUUID } from "node:crypto";
import { CHANGE_READ_REASONS, TYPED_TASK, patchFileName, type ChangeReadReason, type KeptChange, type RunnerFrame, type ServerFrame } from "@brt/protocol";
import { HttpError } from "../http-error.ts";
import { serverLog } from "../log.ts";
import type { Facts } from "../runs/facts.ts";
import type { Store } from "../store/store.ts";

// The patch file of a kept change, asked of the runner of the run for one download. Nothing of it is stored or logged.

// Up to 11 MB in one answer, over the link of the worker.
export const CHANGE_READ_TIMEOUT_MS = 5 * 60_000;
// Each answer can be megabytes, and it is held until it is sent.
export const MAX_CHANGE_READS = 16;
// One machine that does not answer leaves most of the room to the others.
export const MAX_CHANGE_READS_PER_MACHINE = 2;

type AskedConn = { send(frame: ServerFrame): boolean };
type ChangeContent = Extract<RunnerFrame, { type: "change.content" }>;

export interface ChangeReadPort {
  readonly store: Store;
  readonly timeoutMs: number;
  closed(): boolean;
  live(machineId: string): { conn: AskedConn | null; capabilities: readonly string[] } | undefined;
  facts(runId: string): Facts;
}

export interface KeptFile {
  name: string;
  bytes: Buffer;
}

type Reading = { id: string | undefined; result: Promise<Buffer | ChangeReadReason>; waiting: number };

type Pending = { machineId: string; conn: AskedConn; kept: KeptChange; timer: NodeJS.Timeout; done: (result: Buffer | ChangeReadReason) => void };

export class ChangeReads {
  readonly #port: ChangeReadPort;
  readonly #pending = new Map<string, Pending>();
  // Downloads of one run at the same time share one question to its runner.
  readonly #reading = new Map<string, Reading>();

  constructor(port: ChangeReadPort) {
    this.#port = port;
  }

  // gone: aborted when the client that waits for the file is no longer there.
  async read(runId: string, gone?: AbortSignal): Promise<KeptFile> {
    const run = this.#port.store.getRun(runId);
    if (run === undefined) throw new HttpError(404, `unknown run ${runId}`);
    if (run.task === undefined) throw new HttpError(404, "only a run with a typed task keeps its change as a file");
    // delivered is reached only through an approval (pipeline settleDelivery).
    const delivery = this.#port.facts(runId).delivery;
    const kept = run.state === "delivered" && delivery?.ok === true ? delivery.kept : undefined;
    if (kept === undefined) throw new HttpError(409, "the change can be downloaded only after it was approved and kept");
    const result = await this.#shared(run.machine_id, runId, kept, gone);
    if (typeof result === "string") throw new HttpError(409, CHANGE_READ_REASONS[result]);
    return { name: patchFileName(run.task.title, run.id), bytes: result };
  }

  async #shared(machineId: string | null, runId: string, kept: KeptChange, gone?: AbortSignal): Promise<Buffer | ChangeReadReason> {
    const reading = this.#reading.get(runId) ?? this.#start(machineId, runId, kept);
    reading.waiting++;
    // The question ends with its last client, so it holds no place while nobody waits.
    const left = (): void => {
      if (--reading.waiting > 0) return;
      this.#forget(runId, reading);
      if (reading.id !== undefined) this.#end(reading.id, "timeout");
    };
    if (gone?.aborted === true) left();
    else gone?.addEventListener("abort", left, { once: true });
    try {
      return await reading.result;
    } finally {
      gone?.removeEventListener("abort", left);
    }
  }

  #start(machineId: string | null, runId: string, kept: KeptChange): Reading {
    const reading: Reading = { ...this.#ask(machineId, runId, kept), waiting: 0 };
    this.#reading.set(runId, reading);
    const forget = (): void => this.#forget(runId, reading);
    void reading.result.then(forget, forget);
    return reading;
  }

  #forget(runId: string, reading: Reading): void {
    if (this.#reading.get(runId) === reading) this.#reading.delete(runId);
  }

  #ask(machineId: string | null, runId: string, kept: KeptChange): Omit<Reading, "waiting"> {
    const refused = (reason: ChangeReadReason) => ({ id: undefined, result: Promise.resolve(reason) });
    const record = machineId === null ? undefined : this.#port.store.getMachine(machineId);
    if (machineId === null || record === undefined) return refused("machine_gone");
    const live = this.#port.live(machineId);
    const conn = live?.conn ?? null;
    if (this.#port.closed() || live === undefined || conn === null || !record.enabled) return refused("offline");
    if (!live.capabilities.includes(TYPED_TASK)) return refused("too_old");
    const ofMachine = [...this.#pending.values()].filter((asked) => asked.machineId === machineId).length;
    if (this.#pending.size >= MAX_CHANGE_READS || ofMachine >= MAX_CHANGE_READS_PER_MACHINE) return refused("busy");
    const id = randomUUID();
    const result = new Promise<Buffer | ChangeReadReason>((done) => {
      const timer = setTimeout(() => this.#end(id, "timeout"), this.#port.timeoutMs);
      this.#pending.set(id, { machineId, conn, kept, timer, done });
      let sent = false;
      try {
        sent = conn.send({ type: "change.read", request_id: id, run_id: runId, sha256: kept.sha256 });
      } catch (error) {
        serverLog("warn", `could not ask machine ${machineId} for a file: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!sent) this.#end(id, "offline");
    });
    return { id, result };
  }

  // Only the first answer to a request this server sent, on the connection it sent it on, reaches the person.
  answer(conn: AskedConn, machineId: string, report: ChangeContent): void {
    const asked = this.#pending.get(report.request_id);
    if (asked === undefined) return;
    if (asked.machineId !== machineId || asked.conn !== conn) return serverLog("warn", `ignored a file from machine ${machineId}: it was asked of ${asked.machineId}`);
    const code = report.error_code;
    if (code !== undefined) return this.#end(report.request_id, Object.hasOwn(CHANGE_READ_REASONS, code) ? (code as ChangeReadReason) : "failed");
    const bytes = Buffer.from(report.data ?? "", "base64");
    // The size and hash that came with the approval: what the person gets is that file or nothing.
    const same = bytes.length === asked.kept.bytes && createHash("sha256").update(bytes).digest("hex") === asked.kept.sha256;
    this.#end(report.request_id, same ? bytes : "changed");
  }

  runnerClosed(conn: AskedConn): void {
    for (const [id, asked] of this.#pending) if (asked.conn === conn) this.#end(id, "offline");
  }

  close(): void {
    for (const id of [...this.#pending.keys()]) this.#end(id, "offline");
  }

  #end(id: string, result: Buffer | ChangeReadReason): void {
    const asked = this.#pending.get(id);
    if (asked === undefined) return;
    clearTimeout(asked.timer);
    this.#pending.delete(id);
    asked.done(result);
  }
}
