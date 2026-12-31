import { randomUUID } from "node:crypto";
import {
  FILE_READ,
  FILE_READ_REASONS,
  MAX_READ_FILE_BYTES,
  MAX_READ_FILE_LINES,
  countLines,
  readPathProblem,
  type DiffFile,
  type FileReadReason,
  type FileReadResult,
  type RunnerFrame,
  type ServerFrame,
} from "@brt/protocol";
import { HttpError } from "../http-error.ts";
import { serverLog } from "../log.ts";
import type { Facts } from "../runs/facts.ts";
import type { Store } from "../store/store.ts";

// The whole file behind a diff, asked of the runner of the run when a person opens it. The answer goes to that one
// request: the server stores, logs and broadcasts nothing of it.

export const FILE_READ_TIMEOUT_MS = 20_000;
export const MAX_FILE_READS = 16;
export const MAX_FILE_READS_PER_LOGIN = 4;
// A runner reads 4 at once, so one person leaves a place for the next.
export const MAX_FILE_READS_PER_LOGIN_AND_MACHINE = 3;

type AskedConn = { send(frame: ServerFrame): boolean };
type FileContent = Extract<RunnerFrame, { type: "file.content" }>;

export interface FileReadPort {
  readonly store: Store;
  readonly timeoutMs: number;
  closed(): boolean;
  live(machineId: string): { conn: AskedConn | null; capabilities: readonly string[] } | undefined;
  facts(runId: string): Facts;
}

export interface FileReadRequest {
  repo: string | undefined;
  path: string;
  // The tree of the change on the page of the person: a newer capture answers 409.
  tree: string;
}

type Pending = { machineId: string; conn: AskedConn; login: string; tree: string; status: DiffFile["status"]; timer: NodeJS.Timeout; done: (result: FileReadResult) => void };

const unavailable = (reason: FileReadReason): FileReadResult => ({ status: "unavailable", reason, message: FILE_READ_REASONS[reason] });

// The capture that the evidence pack shows for this repo.
function shownCapture(facts: Facts, workspace: boolean, repo: string | undefined) {
  if (!workspace) return repo === undefined ? facts.capture : undefined;
  const last = facts.last_capture;
  const entry = last?.repos?.find((r) => r.repo === repo);
  return entry?.tree === undefined ? undefined : facts.rounds.get(last?.round ?? -1)?.diffs.find((d) => d.repo === entry.repo && d.tree === entry.tree);
}

export class FileReads {
  readonly #port: FileReadPort;
  readonly #pending = new Map<string, Pending>();

  constructor(port: FileReadPort) {
    this.#port = port;
  }

  read(runId: string, request: FileReadRequest, login: string): Promise<FileReadResult> {
    const run = this.#port.store.getRun(runId);
    if (run === undefined) throw new HttpError(404, `unknown run ${runId}`);
    if (run.kind !== "ticket") throw new HttpError(404, `${run.kind} runs have no evidence`);
    const capture = shownCapture(this.#port.facts(runId), run.workspace !== undefined, request.repo);
    if (capture?.tree === undefined || capture.tree !== request.tree) throw new HttpError(409, "the change was captured again; load the evaluation again");
    const file = capture.files.find((f) => f.path === request.path);
    if (file === undefined) throw new HttpError(404, "that file is not in the file list of this round");
    if (readPathProblem(file.path) !== null || (file.old_path !== undefined && readPathProblem(file.old_path) !== null)) return Promise.resolve(unavailable("path"));
    if (file.binary) return Promise.resolve(unavailable("binary"));

    const machineId = run.machine_id;
    const record = machineId === null ? undefined : this.#port.store.getMachine(machineId);
    if (machineId === null || record === undefined) return Promise.resolve(unavailable("machine_gone"));
    const live = this.#port.live(machineId);
    const conn = live?.conn ?? null;
    if (this.#port.closed() || live === undefined || conn === null || !record.enabled) return Promise.resolve(unavailable("offline"));
    if (!live.capabilities.includes(FILE_READ)) return Promise.resolve(unavailable("too_old"));
    const own = [...this.#pending.values()].filter((p) => p.login === login);
    const full = this.#pending.size >= MAX_FILE_READS || own.length >= MAX_FILE_READS_PER_LOGIN || own.filter((p) => p.machineId === machineId).length >= MAX_FILE_READS_PER_LOGIN_AND_MACHINE;
    if (full) return Promise.resolve(unavailable("busy"));

    const id = randomUUID();
    const { tree, base_sha } = capture;
    return new Promise((done) => {
      const timer = setTimeout(() => this.#end(id, unavailable("timeout")), this.#port.timeoutMs);
      this.#pending.set(id, { machineId, conn, login, tree, status: file.status, timer, done });
      const frame: ServerFrame = { type: "file.read", request_id: id, run_id: runId, base_sha, tree, path: file.path };
      if (request.repo !== undefined) frame.repo = request.repo;
      if (file.old_path !== undefined) frame.old_path = file.old_path;
      if (!conn.send(frame)) this.#end(id, unavailable("offline"));
    });
  }

  // Only the first answer to a request this server sent, on the connection it sent it on, reaches the person.
  answer(conn: AskedConn, machineId: string, report: FileContent): void {
    const asked = this.#pending.get(report.request_id);
    if (asked === undefined) return; // after the timeout, a second time, or never asked
    if (asked.machineId !== machineId || asked.conn !== conn) {
      serverLog("warn", `ignored a file from machine ${machineId}: it was asked of ${asked.machineId}`);
      return;
    }
    if (report.error_code !== undefined) {
      const code = report.error_code;
      return this.#end(report.request_id, unavailable(Object.hasOwn(FILE_READ_REASONS, code) ? (code as FileReadReason) : "failed"));
    }
    const sides = [report.old, report.new];
    const expected = [asked.status !== "added", asked.status !== "deleted"];
    const fits = sides.every((text, i) => (text !== undefined) === expected[i] && (text === undefined || (Buffer.byteLength(text) <= MAX_READ_FILE_BYTES && countLines(text) <= MAX_READ_FILE_LINES)));
    if (!fits) return this.#end(report.request_id, unavailable("failed"));
    const result: FileReadResult = { status: "ok", tree: asked.tree, redacted: report.redacted ?? 0 };
    if (report.old !== undefined) result.old = report.old;
    if (report.new !== undefined) result.new = report.new;
    this.#end(report.request_id, result);
  }

  // The questions sent on this connection will never be answered.
  runnerClosed(conn: AskedConn): void {
    for (const [id, asked] of this.#pending) if (asked.conn === conn) this.#end(id, unavailable("offline"));
  }

  close(): void {
    for (const id of [...this.#pending.keys()]) this.#end(id, unavailable("offline"));
  }

  #end(id: string, result: FileReadResult): void {
    const asked = this.#pending.get(id);
    if (asked === undefined) return;
    clearTimeout(asked.timer);
    this.#pending.delete(id);
    asked.done(result);
  }
}
