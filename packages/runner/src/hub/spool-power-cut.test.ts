import type * as Fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Spool, type SpoolInput } from "./spool.ts";
import { powerCut } from "../testing/test-support-power-cut.ts";

vi.mock("node:fs", async (importOriginal) => (await import("../testing/test-support-power-cut.ts")).followed(await importOriginal<typeof Fs>()));

const input = (message: string): SpoolInput => ({ machine_id: "m1", run_id: "a", session_id: "s1", agent_id: null, event: { type: "log", level: "info", message } });
const text = (spool: Spool) => spool.pending().map((e) => [e.seq, e.event.type === "log" ? e.event.message : ""]);

describe("the spool after a power cut", () => {
  let top: string;
  let dir: string;
  let logs: string[];
  const open = (at = dir, drop_after_ms = 0) => new Spool(at, "m1", { log: (level, message) => logs.push(`${level}: ${message}`), drop_after_ms });
  const spoolOf = (events: number, acked: number, at = dir): Spool => {
    const spool = open(at);
    for (let n = 0; n < events; n++) spool.append(input(`e${n}`));
    if (acked >= 0) spool.ack("a", acked);
    return spool;
  };
  beforeEach(() => {
    top = mkdtempSync(join(tmpdir(), "brt-spool-cut-"));
    dir = join(top, "spool");
    logs = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    powerCut.watch("");
    rmSync(top, { recursive: true, force: true });
  });

  it.each([
    ["empty", ""],
    ["cut off", '{"acke'],
    ["without a number", '{"acked":null}'],
  ])("takes the numbers from the spool file when the ack file is %s", (_what, content) => {
    spoolOf(5, 2);
    writeFileSync(join(dir, "a.ack.json"), content);
    const spool = open();
    expect(spool.firstSeqs()[0]?.first_seq).toBeLessThanOrEqual(3);
    expect(text(spool).slice(-2)).toEqual([[3, "e3"], [4, "e4"]]);
    expect(spool.append(input("new")).seq).toBe(5);
    expect(logs).toEqual([expect.stringContaining("a.ack.json")]);
  });

  it("does not make up the events before the first one of the spool file when the ack file is empty", () => {
    const first = spoolOf(5, 4);
    first.append(input("e5"));
    writeFileSync(join(dir, "a.ack.json"), "");
    const spool = open();
    expect(text(spool)).toEqual([[5, "e5"]]);
    expect(spool.firstSeqs()).toEqual([{ run_id: "a", first_seq: 5 }]);
  });

  it.each([
    ["empty", ""],
    ["cut off", '{"acked":4'],
  ])("gives no number to a run whose ack file is %s and whose spool file is gone", (_what, content) => {
    spoolOf(5, 4);
    writeFileSync(join(dir, "a.ack.json"), content);
    for (let start = 0; start < 2; start++) {
      const spool = open();
      expect(() => spool.append(input("new"))).toThrow(/event numbers of run a/);
      expect(spool.unreadable("a")).toBe(true);
      expect(spool.firstSeqs()).toEqual([]);
      expect(readFileSync(join(dir, "a.ack.json"), "utf8")).toBe(content);
    }
    expect(logs).toEqual([1, 2].map(() => expect.stringMatching(/^error: .*a\.ack\.json/)));
  });

  it("does not start on a disk error at a good ack file, and has its numbers at the next start", () => {
    spoolOf(5, 4);
    powerCut.watch(dir);
    powerCut.fault = (what) => what === "fsync";
    expect(() => open()).toThrow("EIO");
    powerCut.fault = undefined;
    const spool = open();
    expect(spool.unreadable("a")).toBe(false);
    expect(spool.append(input("new")).seq).toBe(5);
    expect(logs).toEqual([]);
  });

  it("goes on after the last ack when the spool file is empty, as an older version leaves it, without a log line", () => {
    spoolOf(5, 2);
    writeFileSync(join(dir, "a.jsonl"), "");
    const spool = open();
    expect(spool.pending()).toEqual([]);
    expect(spool.firstSeqs()).toEqual([{ run_id: "a", first_seq: 3 }]);
    expect(spool.append(input("new")).seq).toBe(3);
    expect(logs).toEqual([]);
  });

  it("keeps the numbers when a line that already had an ack cannot be read", () => {
    spoolOf(5, 2);
    const lines = Array.from({ length: 5 }, (_, seq) => ({ v: 1, origin: "runner", machine_id: "m1", run_id: "a", session_id: "s1", agent_id: null, seq, ts: new Date().toISOString(), event: { type: "log", level: "info", message: `e${seq}` } })).map((e) => JSON.stringify(e));
    lines[1] = "\0\0\0";
    writeFileSync(join(dir, "a.jsonl"), `${lines.join("\n")}\n`);
    const spool = open();
    expect(text(spool)).toEqual([[3, "e3"], [4, "e4"]]);
    expect(spool.append(input("new")).seq).toBe(5);
  });

  it("starts with the files of an older version with one fsync of the folder", () => {
    mkdirSync(dir);
    powerCut.watch(dir);
    powerCut.cut(new Map(Array.from({ length: 20 }, (_, n) => [[`r${n}.ack.json`, '{"acked":4}'], [`r${n}.jsonl`, ""]] as [string, string][]).flat()));
    const spool = open();
    expect(powerCut.syncs).toBe(41);
    expect(readdirSync(dir).filter((name) => name.endsWith(".jsonl"))).toEqual([]);
    expect(spool.firstSeqs()).toHaveLength(20);
    expect(logs).toEqual([]);
  });

  it("deletes the files of runs that end together one after the other", () => {
    vi.useFakeTimers();
    const spool = open(dir, 2000);
    const left = () => readdirSync(dir).filter((name) => name.endsWith(".jsonl")).length;
    for (let n = 0; n < 50; n++) spool.append({ ...input("e"), run_id: `r${n}` });
    for (let n = 0; n < 50; n++) spool.ack(`r${n}`, 0);
    vi.advanceTimersByTime(2000);
    expect(left()).toBe(49);
    for (let n = 49; n > 0; n--) {
      vi.advanceTimersByTime(100);
      expect(left()).toBe(n - 1);
    }
  });

  it("uses no number twice when an event of a killed process has no fsync and the power goes after its ack", () => {
    mkdirSync(dir);
    powerCut.watch(dir);
    const spool = open(dir, 2000);
    spool.append(input("e0"));
    powerCut.killIn = 1;
    expect(() => spool.append(input("e1"))).toThrow("killed");
    powerCut.restarted();
    const second = open(dir, 2000);
    expect(text(second)).toEqual([[0, "e0"], [1, "e1"]]);
    second.ack("a", 1);
    second.close();
    for (const files of powerCut.outcomes()) {
      powerCut.cut(files);
      expect(open().append(input("new")).seq).toBeGreaterThan(1);
    }
  });

  it.each(["write", "fsync"].flatMap((what) => [true, false].flatMap((waits) => [true, false].map((mends) => ({ what, waits, mends })))))("leaves nothing of an append that failed: $what, another event waits: $waits, the repair works: $mends", ({ what, waits, mends }) => {
    mkdirSync(dir);
    powerCut.watch(dir);
    const spool = open(dir, 2000);
    spool.append(input("e0"));
    if (!waits) spool.ack("a", 0);
    let left = mends ? 1 : Infinity;
    powerCut.fault = (kind) => kind === what && left-- > 0;
    expect(() => spool.append(input("not sent"))).toThrow(/ENOSPC|EIO/);
    if (!mends) expect(() => spool.append(input("not sent either"))).toThrow(/ENOSPC|EIO/);
    powerCut.fault = undefined;
    expect(spool.append(input("sent")).seq).toBe(1);
    for (const files of powerCut.outcomes()) {
      powerCut.cut(files);
      expect(text(open())).toEqual([...(waits ? [[0, "e0"]] : []), [1, "sent"]]);
    }
  });

  it("does not let the spool file grow while events always wait", () => {
    const spool = open();
    spool.append(input("e0"));
    for (let n = 1; n < 1000; n++) {
      spool.append(input(`e${n}`));
      spool.ack("a", n - 1);
    }
    expect(readFileSync(join(dir, "a.jsonl"), "utf8").split("\n").length).toBeLessThan(500);
    expect(text(open())).toEqual([[999, "e999"]]);
  });

  it("keeps the spool file for a while after the last ack, and close ends the wait", () => {
    vi.useFakeTimers();
    const spool = open(dir, 2000);
    const files = () => readdirSync(dir).sort();
    spool.append(input("e0"));
    spool.ack("a", 0);
    expect(files()).toEqual(["a.ack.json", "a.jsonl"]);
    vi.advanceTimersByTime(2000);
    expect(files()).toEqual(["a.ack.json"]);
    spool.append(input("e1"));
    spool.ack("a", 1);
    spool.close();
    vi.advanceTimersByTime(10_000);
    expect(files()).toEqual(["a.ack.json", "a.jsonl"]);
    expect(open().append(input("e2")).seq).toBe(2);
    expect(existsSync(join(dir, "a.jsonl"))).toBe(true);
  });

  // One run against a server that keeps the first event of a number. The runner sends what append returned, and at each
  // start everything that waits.
  const history = (seed: number, faults: boolean): string | null => {
    let state = seed;
    const pick = (n: number): number => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((state / 2_147_483_648) * n);
    };
    const at = join(top, `h${seed}`);
    mkdirSync(at);
    powerCut.watch(at);
    const server = new Map<number, string>();
    const sent = new Map<number, string>();
    let made = 0;
    let stored = -1;
    let acked = -1;
    let wrong: string | null = null;
    let spool = open(at, 2000);
    const take = (seq: number, message: string): void => {
      if ((server.get(seq) ?? message) !== message) wrong ??= `number ${seq} twice: ${server.get(seq)}, ${message}`;
      server.set(seq, message);
      while (server.has(stored + 1)) stored++;
    };
    const start = (): void => {
      spool.close();
      for (;;) {
        try {
          spool = open(at, 2000);
          break;
        } catch {
          powerCut.restarted();
        }
      }
      if (powerCut.killed) return again();
      if (spool.unreadable("a")) wrong ??= "unreadable";
      const waiting = new Map(text(spool) as [number, string][]);
      for (const [seq, message] of sent) if (seq > acked && waiting.get(seq) !== message) wrong ??= `event ${seq} gone`;
      if ((spool.firstSeqs()[0]?.first_seq ?? 0) > acked + 1) wrong ??= "first_seq too high";
      for (const [seq, message] of waiting) take(seq, message);
    };
    const again = (): void => {
      powerCut.restarted();
      if (pick(3) === 0) powerCut.killIn = 1 + pick(6);
      start();
    };
    for (let step = 0; step < 60 && wrong === null; step++) {
      const what = pick(20);
      if (what === 0) powerCut.killIn = 1 + pick(8);
      if (faults && what === 1) {
        const kind = pick(2) === 0 ? "write" : "fsync";
        let left = 1 + pick(3);
        powerCut.fault = (at) => at === kind && left-- > 0;
      }
      try {
        if (what < 11) {
          const message = `e${made++}`;
          const { seq } = spool.append(input(message));
          sent.set(seq, message);
          take(seq, message);
        } else if (what < 16) {
          const seq = Math.min(stored, acked + 1 + pick(4));
          if (seq > acked) {
            acked = seq;
            spool.ack("a", seq);
          }
        } else if (what < 18) vi.advanceTimersByTime(1500);
        else if (what === 18) again();
        else {
          const all = powerCut.outcomes();
          powerCut.cut(all[pick(all.length)] as Map<string, string>);
          start();
        }
      } catch (err) {
        if (!/killed|ENOSPC|EIO/.test(String(err))) throw err;
      }
      if (powerCut.killed) again();
    }
    spool.close();
    powerCut.watch("");
    rmSync(at, { recursive: true });
    return wrong === null ? null : `seed ${seed}: ${wrong}`;
  };

  it.each([
    ["kills", false],
    ["kills and disk faults", true],
  ])("uses no number twice in random histories of cuts, %s", (_what, faults) => {
    vi.useFakeTimers();
    const wrong = Array.from({ length: 1000 }, (_, i) => history(i + 1, faults)).filter((said) => said !== null);
    expect({ count: wrong.length, first: wrong.slice(0, 8) }).toEqual({ count: 0, first: [] });
  }, 60_000);

  it.each([
    ["at once", 0],
    ["later", 2000],
  ])("uses no number twice after a cut between any two file operations, the spool file deleted %s", (_when, wait) => {
    vi.useFakeTimers();
    mkdirSync(dir);
    powerCut.watch(dir);
    const spool = open(dir, wait);
    const sent: string[] = [];
    let acked = -1;
    let cuts = 0;
    const wrong = new Set<string>();
    const check = (): void => {
      powerCut.after = undefined;
      for (const files of powerCut.outcomes()) {
        const at = join(top, `cut-${cuts++}`);
        mkdirSync(at);
        for (const [name, content] of files) writeFileSync(join(at, name), content);
        const said = `after ${sent.length} sent and ack ${acked}: ${JSON.stringify([...files])}`;
        const after = open(at);
        const first = after.firstSeqs()[0]?.first_seq ?? 0;
        const waiting = new Map(after.pending().map((e) => [e.seq, e.event.type === "log" ? e.event.message : ""]));
        if (after.append(input("new")).seq < sent.length) wrong.add(`a number twice ${said}`);
        if (first > acked + 1) wrong.add(`first_seq ${first} ${said}`);
        for (let seq = acked + 1; seq < sent.length; seq++) if (waiting.get(seq) !== sent[seq]) wrong.add(`event ${seq} gone ${said}`);
        rmSync(at, { recursive: true });
      }
      powerCut.after = check;
    };
    powerCut.after = check;
    const send = (n: number): void => {
      for (; n > 0; n--) {
        const message = `e${sent.length}`;
        spool.append(input(message));
        sent.push(message);
        check();
      }
    };
    const ack = (seq: number): void => {
      acked = seq;
      spool.ack("a", seq);
      check();
      vi.advanceTimersByTime(700);
    };
    send(3);
    ack(0);
    ack(2);
    send(1);
    ack(3);
    send(2);
    ack(4);
    send(1);
    ack(6);
    vi.advanceTimersByTime(5000);
    send(2);
    ack(7);
    ack(8);
    vi.advanceTimersByTime(5000);
    expect([...wrong].slice(0, 5)).toEqual([]);
    expect(cuts).toBeGreaterThan(100);
  });
});
