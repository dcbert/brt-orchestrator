import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, type EventEnvelope, type ServerFrame } from "@brt/protocol";
import { Orchestrator, type RunnerConn } from "../../../server/src/orchestrator/orchestrator.ts";
import { Store } from "../../../server/src/store/store.ts";
import { Spool } from "./spool.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The same numbers for the same seed.
const random = (seed: number) => (): number => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed / 2_147_483_648;
};

// A runner's spool and a server, over a connection that drops at any moment: frames and acks on their way are gone then.
function world(seed: number) {
  const dir = mkdtempSync(join(tmpdir(), "brt-tests-lost-"));
  dirs.push(dir);
  const next = random(seed);
  const pick = (n: number): number => Math.floor(next() * n);
  let db = join(dir, "db.sqlite");
  let spool = new Spool(join(dir, "spool"), "m1");
  let store = new Store(db);
  let orchestrator = new Orchestrator({ store });
  orchestrator.enrolMachine({ id: "m1", labels: [] });
  let toServer: EventEnvelope[] = [];
  let toRunner: ServerFrame[] = [];
  let conn: RunnerConn | null = null;
  const made: string[] = [];

  const connect = (): void => {
    toServer = [];
    toRunner = [];
    const own: RunnerConn = { send: (frame) => (conn === own && toRunner.push(frame), conn === own), close: () => {} };
    conn = own;
    const hello = { type: "hello" as const, protocol: PROTOCOL_VERSION as 1, machine_id: "m1", hostname: "h", runner_version: "0", labels: [], repos: ["solar"], capacity: 1, capabilities: [], spools: spool.firstSeqs() };
    expect(orchestrator.runnerHello(own, hello, { kind: "machine", machineId: "m1", tokenHash: store.getMachine("m1")?.token_hash ?? "" })).toBe(true);
    toServer.push(...spool.pending());
  };
  connect();
  const run = orchestrator.createRun({ kind: "prompt", repo: "solar", prompt: "x", labels: [], limits: {}, priority: 0, machine_id: "m1" }).id;

  const serverTakes = (n: number): void => {
    for (const envelope of toServer.splice(0, n)) orchestrator.runnerEvents(conn as RunnerConn, "m1", [{ envelope }]);
  };
  const runnerTakes = (n: number): void => {
    for (const frame of toRunner.splice(0, n)) if (frame.type === "ack") spool.ack(frame.run_id, frame.seq);
  };
  const restartServer = (from = db): void => {
    orchestrator.close();
    store.close();
    db = from;
    store = new Store(db);
    orchestrator = new Orchestrator({ store });
    connect();
  };
  let copies = 0;
  const backup = (): string => {
    const copy = join(dir, `copy-${copies++}.sqlite`);
    const source = new DatabaseSync(db);
    source.exec(`VACUUM INTO '${copy}'`);
    source.close();
    return copy;
  };
  const act = (): void => {
    const what = pick(20);
    if (what < 8) {
      const message = `e${made.length}`;
      made.push(message);
      toServer.push(spool.append({ machine_id: "m1", run_id: run, session_id: "s1", agent_id: null, event: { type: "log", level: "info", message } }));
    } else if (what < 13) serverTakes(1 + pick(4));
    else if (what < 17) runnerTakes(1 + pick(3));
    else if (what < 19) connect();
    else if (pick(2) === 0) {
      spool = new Spool(join(dir, "spool"), "m1");
      connect();
    } else restartServer();
  };
  const settle = (): void => {
    connect();
    while (toServer.length > 0 || toRunner.length > 0) {
      serverTakes(toServer.length);
      runnerTakes(toRunner.length);
    }
  };
  const rows = () => store.eventsAfter(run, 0).map((row) => row.envelope);
  return {
    act,
    settle,
    backup,
    restore: (copy: string) => {
      const used = `${copy}-${copies++}`;
      cpSync(copy, used);
      restartServer(used);
    },
    made,
    spool: () => spool,
    seqs: () => rows().flatMap((e) => (e.origin === "runner" ? [e.seq] : [])).sort((a, b) => a - b),
    lost: () => rows().flatMap(({ origin, event }) => (origin === "orchestrator" && event.type === "log" && event.lost !== undefined ? [event.lost] : [])),
    contiguous: () => store.contiguousRunnerSeq(run),
    close: () => (orchestrator.close(), store.close()),
  };
}

const quiet = () => (["log", "warn", "error"] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
const SEEDS = Array.from({ length: 25 }, (_, i) => i + 1);

describe("the events of a run between the spool and the server", { timeout: 60_000 }, () => {
  it("no gap is ever taken for a lost one without a restore, whatever drops and restarts", () => {
    quiet();
    for (const seed of SEEDS) {
      const w = world(seed);
      for (let n = 0; n < 150; n++) {
        w.act();
        expect(w.lost(), `seed ${seed}, step ${n}`).toEqual([]);
      }
      w.settle();
      expect(w.seqs(), `seed ${seed}`).toEqual(w.made.map((_, i) => i));
      expect(w.spool().pending()).toEqual([]);
      expect(w.lost()).toEqual([]);
      w.close();
    }
  });

  it("after a restore exactly the events that are nowhere any more count as lost, and the spool empties", () => {
    quiet();
    let restored = 0;
    for (const seed of SEEDS) {
      const w = world(seed);
      for (let n = 0; n < 50; n++) w.act();
      const copy = w.backup();
      for (let n = 0; n < 50; n++) w.act();
      for (let again = 0; again < 2; again++) {
        w.restore(copy);
        for (let n = 0; n < 40; n++) w.act();
        w.settle();
        const here = new Set(w.seqs());
        const missing = w.made.map((_, i) => i).filter((seq) => !here.has(seq));
        const lost = w.lost();
        expect(lost.length, `seed ${seed}`).toBeLessThanOrEqual(1);
        expect(lost.reduce((sum, l) => sum + l.count, 0), `seed ${seed}`).toBe(missing.length);
        for (const seq of missing) expect(seq >= (lost[0]?.first_seq ?? Infinity) && seq <= (lost[0]?.last_seq ?? -1)).toBe(true);
        expect(w.contiguous()).toBe(w.made.length - 1);
        expect(w.spool().pending()).toEqual([]);
        restored += lost.length;
      }
      w.close();
    }
    expect(restored).toBeGreaterThan(20);
  });
});
