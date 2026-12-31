import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EventEnvelope, MAX_QUIET_SPOOLS, PROTOCOL_VERSION, type Event, type RunKind } from "@brt/protocol";
import { guardEvent } from "./event-guard.ts";

interface RunSpool {
  next_seq: number;
  acked: number;
  pending: EventEnvelope[];
  used_ms: number;
  // Lines of the events file that have an ack, or null when there is no such file.
  acked_lines: number | null;
  unreadable: boolean;
  // A write failed, so the events file can hold what was never sent.
  damaged: boolean;
  drop_timer: NodeJS.Timeout | null;
}

export interface SpoolOptions {
  log?: (level: "warn" | "error", message: string, runId?: string) => void;
  // How long the events file stays after the last ack. 0: it is deleted at once.
  drop_after_ms?: number;
}

const MAX_ACKED_LINES = 200;
const DROP_GAP_MS = 100;

export interface SpoolInput {
  machine_id: string;
  run_id: string;
  session_id: string | null;
  agent_id: string | null;
  run_kind?: RunKind;
  event: Event;
}

const safeName = (runId: string) => encodeURIComponent(runId);

const seqOf = (line: string): number | null => {
  try {
    const { seq } = JSON.parse(line) as { seq?: unknown };
    return typeof seq === "number" && Number.isInteger(seq) && seq >= 0 ? seq : null;
  } catch {
    return null;
  }
};

// What a killed process wrote can be readable and not on the disk yet. The fsync comes first: a read changes the access time,
// and only the fsync of an unchanged file is cheap.
function readSynced(path: string): string {
  syncPath(path);
  return readFileSync(path, "utf8");
}

function syncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Per run: <run>.jsonl holds the events not acked yet, and some that are, and is deleted when none waits. <run>.ack.json
// holds the highest acked seq. The second file stays after the end of a run, so that a run that goes on takes new numbers.
// A power cut must not free a number that the server may know. So an event has its fsync before it can be sent, and the
// events file keeps the numbers while it exists: its first line is one past an acked seq. The ack file gets an fsync only
// before the events file is deleted; at any other time a power cut can leave it empty or old, and that does no harm.
// The next seq is one past the highest seq in either, so it survives a restart and a compaction.
export class Spool {
  private dir: string;
  private machineId: string | null;
  private runs = new Map<string, RunSpool>();
  private log: NonNullable<SpoolOptions["log"]>;
  private dropAfterMs: number;
  private waitingDrops = 0;

  constructor(dir: string, machineId: string | null = null, options: SpoolOptions = {}) {
    this.dir = dir;
    this.machineId = machineId;
    this.log = options.log ?? (() => {});
    this.dropAfterMs = options.drop_after_ms ?? 0;
    if (mkdirSync(dir, { recursive: true }) !== undefined) syncPath(dirname(dir));
    for (const file of readdirSync(dir)) {
      if (file.endsWith(".jsonl")) this.load(decodeURIComponent(file.slice(0, -".jsonl".length)));
      else if (file.endsWith(".ack.json")) this.load(decodeURIComponent(file.slice(0, -".ack.json".length)));
    }
    if (this.runs.size === 0) return;
    // Only then can a file without a waiting event go: the names of the ack files are on the disk.
    syncPath(dir);
    for (const [runId, run] of this.runs) if (run.pending.length === 0 && !run.unreadable) this.remove(runId, run);
  }

  private eventsPath(runId: string): string {
    return join(this.dir, `${safeName(runId)}.jsonl`);
  }

  private ackPath(runId: string): string {
    return join(this.dir, `${safeName(runId)}.ack.json`);
  }

  private load(runId: string): RunSpool {
    const known = this.runs.get(runId);
    if (known) return known;
    const ack = this.readAck(runId);
    let acked = ack ?? -1;
    const pending: EventEnvelope[] = [];
    let rewrite = false;
    let unreadable = ack === null;
    let ackedLines: number | null = null;
    if (existsSync(this.eventsPath(runId))) {
      const raw = readSynced(this.eventsPath(runId));
      // A last line without its newline was cut by a crash; a later append must not continue it.
      if (raw.length > 0 && !raw.endsWith("\n")) rewrite = true;
      const lines = raw.split("\n").filter((line) => line.trim());
      if (lines.length === 0 && ack === -1) this.log("warn", `the spool file ${this.eventsPath(runId)} is empty, and the run has no other; its numbers start at 0`, runId);
      let lastSeq = acked;
      const readable = lines.findIndex((line) => seqOf(line) !== null);
      if (readable >= 0) {
        lastSeq = Math.max((seqOf(lines[readable] ?? "") ?? 0) - readable, 0) - 1;
        acked = Math.max(acked, lastSeq);
        unreadable = false;
      }
      for (const line of lines) {
        // Lines are written in seq order, so a line that cannot be read had the seq after the one before it.
        const expected = lastSeq + 1;
        const read = this.readLine(runId, line, expected);
        const envelope = read === "valid" ? EventEnvelope.parse(JSON.parse(line)) : read;
        if (envelope.seq < expected) {
          rewrite = true;
          continue;
        }
        for (let seq = Math.max(expected, acked + 1); seq < envelope.seq; seq++) pending.push(this.placeholder(runId, seq, "is missing"));
        if (envelope.seq > acked) {
          if (read !== "valid" || envelope.seq > expected) rewrite = true;
          pending.push(envelope);
        }
        lastSeq = envelope.seq;
      }
      ackedLines = Math.max(lines.length - pending.length, 0);
    }
    if (ack === null) {
      const file = `the file ${this.ackPath(runId)} cannot be read`;
      if (unreadable) this.log("error", `${file}, and no spool file has the event numbers of the run: the runner cannot go on with this run. Start a new one`, runId);
      else this.log("warn", `${file}; the runner takes the event numbers of the run from its spool file`, runId);
    }
    const last = pending.at(-1)?.seq ?? -1;
    const run: RunSpool = { next_seq: Math.max(last, acked) + 1, acked, pending, used_ms: this.usedMs(runId), acked_lines: ackedLines, unreadable, damaged: false, drop_timer: null };
    this.runs.set(runId, run);
    if (rewrite && pending.length > 0) this.compact(runId, run);
    return run;
  }

  // -1 without a file, null when there is one that cannot be read.
  private readAck(runId: string): number | null {
    if (!existsSync(this.ackPath(runId))) return -1;
    // Outside the try: an error of the disk stops the start, as for the events file. Only damaged content ends the run.
    const raw = readSynced(this.ackPath(runId));
    try {
      const { acked } = JSON.parse(raw) as { acked?: unknown };
      return typeof acked === "number" && Number.isInteger(acked) && acked >= 0 ? acked : null;
    } catch {
      return null;
    }
  }

  // "valid", or a log placeholder that keeps the seq of a line that cannot be read.
  private readLine(runId: string, line: string, expected: number): "valid" | EventEnvelope {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return this.placeholder(runId, expected, "was cut by a crash");
    }
    if (EventEnvelope.safeParse(json).success) return "valid";
    const seq = (json as { seq?: unknown } | null)?.seq;
    const known = typeof seq === "number" && Number.isInteger(seq) && seq >= expected ? seq : expected;
    return this.placeholder(runId, known, "does not match the protocol");
  }

  private placeholder(runId: string, seq: number, why: string): EventEnvelope {
    return {
      v: PROTOCOL_VERSION,
      origin: "runner",
      machine_id: this.machineId,
      run_id: runId,
      session_id: null,
      agent_id: null,
      seq,
      ts: new Date().toISOString(),
      event: { type: "log", level: "error", message: `brt runner: the spooled event with seq ${seq} ${why}; it is lost` },
    };
  }

  private usedMs(runId: string): number {
    return Math.max(...[this.ackPath(runId), this.eventsPath(runId)].map((path) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0));
  }

  private replace(path: string, content: string, flush: boolean): void {
    writeFileSync(`${path}.tmp`, content, { flush });
    renameSync(`${path}.tmp`, path);
    if (flush) syncPath(this.dir);
  }

  private saveAck(runId: string, run: RunSpool, flush: boolean): void {
    this.replace(this.ackPath(runId), JSON.stringify({ acked: run.acked }), flush);
  }

  private compact(runId: string, run: RunSpool): void {
    run.damaged = true;
    this.replace(this.eventsPath(runId), run.pending.map((envelope) => `${JSON.stringify(envelope)}\n`).join(""), true);
    run.acked_lines = 0;
    run.damaged = false;
  }

  private drop(runId: string, run: RunSpool): void {
    if (run.acked_lines === null) return;
    if (run.acked >= 0) this.saveAck(runId, run, true);
    this.remove(runId, run);
  }

  private remove(runId: string, run: RunSpool): void {
    if (run.acked_lines === null) return;
    rmSync(this.eventsPath(runId), { force: true });
    run.acked_lines = null;
    run.damaged = false;
  }

  private repair(runId: string, run: RunSpool): void {
    if (run.pending.length > 0) this.compact(runId, run);
    else this.drop(runId, run);
  }

  // One after the other, so that many runs that end together do not stop the runner for a second.
  private dropLater(runId: string, run: RunSpool): void {
    run.drop_timer ??= setTimeout(() => {
      run.drop_timer = null;
      this.waitingDrops--;
      if (run.pending.length > 0) return;
      try {
        this.drop(runId, run);
      } catch (err) {
        this.log("warn", `the spool file ${this.eventsPath(runId)} could not be deleted: ${err instanceof Error ? err.message : String(err)}`, runId);
      }
    }, this.dropAfterMs + DROP_GAP_MS * this.waitingDrops++).unref();
  }

  append(input: SpoolInput, now: Date = new Date()): EventEnvelope {
    const run = this.load(input.run_id);
    if (run.unreadable) throw new Error(`the event numbers of run ${input.run_id} cannot be read`);
    if (run.damaged) this.repair(input.run_id, run);
    const envelope: EventEnvelope = {
      v: PROTOCOL_VERSION,
      origin: "runner",
      machine_id: input.machine_id,
      run_id: input.run_id,
      session_id: input.session_id,
      agent_id: input.agent_id,
      ...(input.run_kind === undefined ? {} : { run_kind: input.run_kind }),
      seq: run.next_seq,
      ts: now.toISOString(),
      event: guardEvent(input.event),
    };
    const created = run.acked_lines === null;
    run.acked_lines ??= 0;
    run.damaged = true;
    try {
      appendFileSync(this.eventsPath(input.run_id), `${JSON.stringify(envelope)}\n`, { flush: true });
      if (created) syncPath(this.dir);
    } catch (err) {
      try {
        this.repair(input.run_id, run);
      } catch {
        // The next append tries again before it writes.
      }
      throw err;
    }
    run.damaged = false;
    run.next_seq++;
    run.used_ms = now.getTime();
    run.pending.push(envelope);
    return envelope;
  }

  ack(runId: string, seq: number): void {
    const run = this.runs.get(runId);
    if (!run || run.unreadable || seq <= run.acked) return;
    run.acked = Math.min(seq, run.next_seq - 1);
    run.used_ms = Date.now();
    const waiting = run.pending.filter((envelope) => envelope.seq > run.acked);
    if (run.acked_lines !== null) run.acked_lines += run.pending.length - waiting.length;
    run.pending = waiting;
    if (waiting.length === 0 && this.dropAfterMs === 0) return this.drop(runId, run);
    this.saveAck(runId, run, false);
    if (waiting.length === 0) this.dropLater(runId, run);
    else if ((run.acked_lines ?? 0) > Math.max(MAX_ACKED_LINES, waiting.length)) this.compact(runId, run);
  }

  close(): void {
    for (const run of this.runs.values()) {
      if (run.drop_timer) clearTimeout(run.drop_timer);
      run.drop_timer = null;
    }
    this.waitingDrops = 0;
  }

  // The runner knows the run and cannot tell which numbers it used, so no event of it can have a number.
  unreadable(runId: string): boolean {
    return this.runs.get(runId)?.unreadable === true;
  }

  unreadableRuns(): string[] {
    return [...this.runs].flatMap(([runId, run]) => (run.unreadable ? [runId] : []));
  }

  // Every event not acked yet, in seq order per run.
  pending(): EventEnvelope[] {
    return [...this.runs.values()].flatMap((run) => run.pending);
  }

  // Per run the lowest seq that can still be sent: every lower one had an ack and is gone here.
  firstSeqs(quiet = MAX_QUIET_SPOOLS): { run_id: string; first_seq: number }[] {
    const all = [...this.runs].sort(([, a], [, b]) => b.used_ms - a.used_ms);
    const kept = [...all.filter(([, run]) => run.pending.length > 0), ...all.filter(([, run]) => run.pending.length === 0 && run.acked >= 0).slice(0, quiet)];
    return kept.map(([run_id, run]) => ({ run_id, first_seq: run.acked + 1 }));
  }

  nextSeq(runId: string): number {
    return this.load(runId).next_seq;
  }
}
