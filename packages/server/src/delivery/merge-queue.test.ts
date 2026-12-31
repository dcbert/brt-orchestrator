import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Command, Event, EventEnvelope, MergeRepoResult, Run, Settings } from "@brt/protocol";
import { runnerCapabilities } from "../../../runner/src/runs/capabilities.ts";
import { MERGE_GAP_MS, MERGE_WAIT_MS } from "./automatic.ts";
import { HOLD_OFFLINE_MS, STOPPED_OPEN_MS, aheadOf, mergeTurns, mergedInto, type MergeTurn } from "./merge-queue.ts";
import type { Facts } from "../runs/facts.ts";
import type { OrchestratorOptions } from "../orchestrator/orchestrator.ts";
import { allOn, shop, wsAnswer, wsMergeCommand, wsMerging } from "../testing/test-support-workspace.ts";
import { Harness, dirs, fence, gatesRound, toDecision, turn } from "../testing/test-support-delivery.ts";

type MergeCommand = Extract<Command, { type: "change_request.merge" }>;
type MergeBase = Extract<Command, { type: "run.merge_base" }>;

const BASE = "b".repeat(40);
const COMMIT = "c".repeat(40);
const ON = { loginRequired: true, autoDeliveryOn: true } satisfies Partial<OrchestratorOptions>;
const CAPABILITIES = runnerCapabilities({ ticket: true, reads_keys: false, workspace: false, preflight: false });
const DISK = { timeout: 30_000 };

const run = (h: Harness, id: string): Run => h.store.getRun(id) as Run;
const later = (ms = MERGE_GAP_MS + 1_000): number => Date.now() + ms;
const queued = (h: Harness, id: string): Event[] => h.events(id).filter((event) => event.type === "merge.queued");
const merges = (h: Harness): MergeCommand[] => h.sent.flatMap((f) => (f.type === "command" && f.command.type === "change_request.merge" ? [f.command] : []));

function harness(path = ":memory:"): Harness {
  const h = new Harness(path, ON, CAPABILITIES);
  h.base = BASE;
  h.tree = (round) => String(round).repeat(40);
  h.switchOn();
  return h;
}

function onDisk(): Harness {
  const dir = mkdtempSync(join(tmpdir(), "brt-tests-merge-queue-"));
  dirs.push(dir);
  return harness(join(dir, "db.sqlite"));
}

const deliver = (h: Harness, id: string): void => {
  h.take("run.deliver");
  h.emit(id, { type: "delivery.finished", ok: true, branch: h.branch, commit_sha: COMMIT, pr_url: "https://github.com/acme/solar/pull/7" });
};

// A run whose automatic delivery opened its change request.
function ready(h: Harness): string {
  const base = h.base;
  const id = toDecision(h);
  deliver(h, id);
  expect(run(h, id)).toMatchObject({ state: "merging" });
  expect(h.base).toBe(base);
  return id;
}

// Two runs of one repo, both ready before either was merged.
const twoReady = (h: Harness): [string, string] => [ready(h), ready(h)];

// A forge that refuses a merge while another one of the repository is at work, and a change that does not stand on the
// head of the base branch. It works on one command until `finish`, as long as the forge takes.
function forge(h: Harness) {
  let head = BASE;
  let merged = 0;
  const atWork: MergeCommand[] = [];
  const taken = new Set<string>();
  const answer = (command: MergeCommand, over: Partial<MergeRepoResult>): void => {
    const target = command.repos[0] as MergeCommand["repos"][number];
    const entry: MergeRepoResult = { repo: target.repo, commit_sha: target.commit_sha, state: "refused", ...over };
    h.emit(command.run_id, { type: "merge.finished", command_id: command.command_id as string, kind: command.kind, state: entry.state, repos: [entry] });
  };
  return {
    head: () => head,
    receive(): void {
      for (const command of merges(h)) {
        if (taken.has(command.command_id as string)) continue;
        taken.add(command.command_id as string);
        if (atWork.length > 0) answer(command, { code: "forge_refused" });
        else atWork.push(command);
      }
    },
    finish(tree: string): void {
      const command = atWork.shift() as MergeCommand;
      const target = command.repos[0] as MergeCommand["repos"][number];
      if (target.base_sha !== head) return answer(command, { code: "base_moved", base_sha_now: head });
      const before = head;
      merged += 1;
      head = String(merged + 4).repeat(40);
      answer(command, { state: "merged", method: "merge", merge_commit_sha: head, parents: [before, target.commit_sha], tree });
    },
  };
}

// From the base_moved answer to the next delivery: brt merges the new base into the run branch and checks it again.
function throughBaseMerge(h: Harness, id: string, head: string): void {
  const { command_id, commit_sha, from_base_sha, base_sha } = h.take("run.merge_base").command as MergeBase;
  expect(base_sha).toBe(head);
  h.emit(id, { type: "base.merged", command_id, ok: true, commit_sha, from_base_sha, base_sha, merge_commit_sha: COMMIT, tree: h.tree?.(2) as string, base_commits: 1 });
  const base = h.base;
  h.base = head;
  gatesRound(h, id, 0);
  gatesRound(h, id, 2);
  h.take("session.start");
  h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-again");
  turn(h, id, "s-again", fence({ summary: "ok", findings: [] }));
  h.take("session.end");
  h.emit(id, { type: "session.ended", outcome: "closed" }, "s-again");
  deliver(h, id);
  h.base = base;
}

const stopAll = (h: Harness): void => {
  const settings = h.orchestrator.settings;
  h.orchestrator.putSettings({ ...settings, auto_delivery: { repos: {}, workspaces: {}, ...settings.auto_delivery, stopped: { at: new Date().toISOString(), by: { login: "0123abcd", name: "Dana" } } } } as Settings);
};

describe("a worker whose login cannot read checks", () => {
  const preflight = (ageMs: number) => ({ finished_at: new Date(Date.now() - ageMs).toISOString(), duration_ms: 1, checks: [{ id: "checks_read", label: "PR checks", repo: "solar", status: "warn" as const, message: "cannot read checks" }] });
  const report = (h: Harness, value: ReturnType<typeof preflight>): void =>
    h.orchestrator.runnerHeartbeat("m1", { type: "heartbeat", ts: new Date().toISOString(), active_runs: [], preflight: value });
  const asks = (h: Harness) => h.sent.flatMap((f) => (f.type === "preflight.run" ? [f.request_id] : []));

  it("is asked for no merge, so its runs take no turn", () => {
    const h = harness();
    report(h, preflight(0));
    const id = toDecision(h);
    deliver(h, id);
    h.orchestrator.checkMerges(later());
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("cannot read the checks of solar") });
    expect([asks(h), merges(h), queued(h, id)]).toEqual([[], [], []]);
  });

  it("checks once more when the answer is old, and merges when the login is repaired", () => {
    const h = new Harness(":memory:", ON, runnerCapabilities({ ticket: true, reads_keys: false, workspace: false, preflight: true }));
    h.base = BASE;
    h.tree = (round) => String(round).repeat(40);
    h.switchOn();
    report(h, preflight(3_600_000));
    const id = toDecision(h);
    deliver(h, id);
    h.orchestrator.checkMerges(later());
    h.orchestrator.checkMerges(later(2 * MERGE_GAP_MS));
    expect(asks(h)).toHaveLength(1);
    expect(run(h, id)).toMatchObject({ state: "merging" });
    expect(merges(h)).toEqual([]);
    report(h, { ...preflight(0), checks: [] });
    h.orchestrator.runnerPreflightRun(h.conn, "m1", { type: "preflight.run", request_id: asks(h)[0] as string, ok: true });
    h.orchestrator.checkMerges(later());
    expect(merges(h).map((c) => c.run_id)).toEqual([id]);
  });
});

describe("two runs of one repo that are ready at the same moment", () => {
  it("are both merged, one after the other, by a forge that refuses parallel merges", () => {
    const h = harness();
    const [first, second] = twoReady(h);
    const solar = forge(h);

    h.orchestrator.checkMerges(later());
    h.orchestrator.checkMerges(later(2 * MERGE_GAP_MS + 2_000));
    solar.receive();
    expect(merges(h).map((c) => c.run_id)).toEqual([first]);
    expect(run(h, second)).toMatchObject({ state: "merging", merge: { state: "waiting", waits_for: first } });
    expect(run(h, first).merge).not.toHaveProperty("waits_for");
    // Said once, not at every check.
    expect(queued(h, second)).toEqual([{ type: "merge.queued", kind: "delivery", behind: first }]);

    solar.finish(h.tree?.(1) as string);
    expect(run(h, first)).toMatchObject({ state: "delivered", delivered_by: "auto" });
    h.orchestrator.checkMerges(later());
    solar.receive();
    expect(merges(h).map((c) => c.run_id)).toEqual([first, second]);
    expect(run(h, second).merge).not.toHaveProperty("waits_for");

    // The first merge moved the base branch: the run is checked again on the new base before its merge.
    solar.finish(h.tree?.(1) as string);
    throughBaseMerge(h, second, solar.head());
    h.orchestrator.checkMerges(later());
    solar.receive();
    solar.finish(h.tree?.(2) as string);
    expect(run(h, second)).toMatchObject({ state: "delivered", delivered_by: "auto" });
    expect(merges(h)).toHaveLength(3);
  });

  it("keep their order over a restart of the server: nothing is merged twice and the waiting one is not lost", DISK, () => {
    const h = onDisk();
    const [first, second] = twoReady(h);
    h.orchestrator.checkMerges(later());
    expect(merges(h).map((c) => c.command_id)).toEqual([`${first}:merge:1:1`]);

    h.restart();
    h.orchestrator.checkMerges(later());
    expect(merges(h)).toEqual([]);
    h.connect(CAPABILITIES);
    h.orchestrator.checkMerges(later());
    // The same command again, with the same id, and none of the run that waits.
    expect([...new Set(merges(h).map((c) => c.command_id))]).toEqual([`${first}:merge:1:1`]);
    expect(run(h, second).merge).toMatchObject({ waits_for: first });

    const solar = forge(h);
    solar.receive();
    solar.finish(h.tree?.(1) as string);
    h.orchestrator.checkMerges(later());
    expect(merges(h).at(-1)?.command_id).toBe(`${second}:merge:1:1`);
    expect(queued(h, second)).toHaveLength(1);
  });

  it("a merge command that is never answered holds the repo until the time limit of its run, and not longer", () => {
    const h = harness();
    const [first, second] = twoReady(h);
    h.orchestrator.checkMerges(later());
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS - 60_000));
    expect(merges(h).every((c) => c.run_id === first)).toBe(true);

    h.orchestrator.checkMerges(later(MERGE_WAIT_MS + 1_000));
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS + 1_000));
    expect(run(h, first)).toMatchObject({ state: "needs_attention", merge: { state: "unknown" } });
    // The wait for its turn did not count against the second run.
    expect(run(h, second).state).toBe("merging");
    expect(merges(h).at(-1)?.run_id).toBe(second);
  });

  it("a stopped run whose command has no answer holds the repo for two more minutes", () => {
    const h = harness();
    const [first, second] = twoReady(h);
    h.orchestrator.checkMerges(later());
    h.orchestrator.stop(first);
    h.orchestrator.checkMerges(later());
    expect(run(h, first).state).toBe("needs_attention");
    expect(merges(h).map((c) => c.run_id)).toEqual([first]);
    h.orchestrator.checkMerges(later(STOPPED_OPEN_MS + 1_000));
    expect(merges(h).map((c) => c.run_id)).toEqual([first, second]);
  });

  it("the answer to the command of a stopped run frees the repo at once", () => {
    const h = harness();
    const [first, second] = twoReady(h);
    const solar = forge(h);
    h.orchestrator.checkMerges(later());
    solar.receive();
    h.orchestrator.stop(first);
    h.orchestrator.checkMerges(later());
    solar.receive();
    solar.finish(h.tree?.(1) as string);
    h.orchestrator.checkMerges(later());
    expect(merges(h).map((c) => c.run_id)).toEqual([first, second]);
  });

  it("a person who stops the waiting run takes it out of the queue", () => {
    const h = harness();
    const [first, second] = twoReady(h);
    h.orchestrator.checkMerges(later());
    h.orchestrator.stop(second);
    h.orchestrator.checkMerges(later(2 * MERGE_GAP_MS + 2_000));
    expect(run(h, second)).toMatchObject({ state: "needs_attention" });
    expect(run(h, second).merge).not.toHaveProperty("waits_for");
    expect(merges(h).every((c) => c.run_id === first)).toBe(true);
  });

  it("Stop all ends the wait of both", () => {
    const h = harness();
    const ids = twoReady(h);
    h.orchestrator.checkMerges(later());
    stopAll(h);
    h.orchestrator.checkMerges(later());
    expect(ids.map((id) => run(h, id).state)).toEqual(["needs_attention", "needs_attention"]);
    expect(merges(h)).toHaveLength(1);
  });
});

describe("more runs of one repo than a run has base merges", () => {
  it.each([4, 5])("delivers all of %d runs, each with one base merge at most", (count) => {
    const h = harness();
    const ids = Array.from({ length: count }, () => ready(h));
    const solar = forge(h);
    const rechecked: string[] = [];
    for (let turns = 0; turns < 3 * count && ids.some((id) => run(h, id).state !== "delivered"); turns++) {
      h.orchestrator.checkMerges(later());
      solar.receive();
      solar.finish(h.tree?.(rechecked.includes(merges(h).at(-1)?.run_id as string) ? 2 : 1) as string);
      const moved = ids.find((id) => run(h, id).base_merge?.now !== undefined);
      if (moved === undefined) continue;
      // While it takes the new base in and checks it, no other run gets the turn.
      const sent = merges(h).length;
      h.orchestrator.checkMerges(later());
      expect(merges(h)).toHaveLength(sent);
      rechecked.push(moved);
      throughBaseMerge(h, moved, solar.head());
    }
    expect(ids.map((id) => run(h, id).state)).toEqual(ids.map(() => "delivered"));
    expect(rechecked).toEqual(ids.slice(1));
    expect(ids.map((id) => run(h, id).base_merge?.count ?? 0)).toEqual([0, ...ids.slice(1).map(() => 1)]);
  });

  // The second run is in its recheck, the third waits.
  function duringRecheck(h: Harness): [string, string, string] {
    const [first, second, third] = [ready(h), ready(h), ready(h)];
    const solar = forge(h);
    h.orchestrator.checkMerges(later());
    solar.receive();
    solar.finish(h.tree?.(1) as string);
    h.orchestrator.checkMerges(later());
    solar.receive();
    solar.finish(h.tree?.(1) as string);
    expect(run(h, second)).toMatchObject({ state: "running", base_merge: { now: "merging" } });
    h.orchestrator.checkMerges(later());
    expect(run(h, third).merge).toMatchObject({ waits_for: second });
    expect(merges(h).map((c) => c.run_id)).toEqual([first, second]);
    return [first, second, third];
  }

  it("a person who stops the run in its recheck lets the next one go on", () => {
    const h = harness();
    const [, second, third] = duringRecheck(h);
    h.orchestrator.stop(second);
    h.orchestrator.checkMerges(later());
    expect(merges(h).at(-1)?.run_id).toBe(third);
  });

  it("the recheck holds the others for 60 minutes from the start of its turn at most", () => {
    const h = harness();
    const [, , third] = duringRecheck(h);
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS - 60_000));
    expect(merges(h)).toHaveLength(2);
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS + 1_000));
    expect(merges(h).at(-1)?.run_id).toBe(third);
  });

  it("an offline machine keeps the turn of the recheck for five minutes", () => {
    const h = harness();
    const [, second, third] = duringRecheck(h);
    const project = run(h, second).base_merge;
    expect(project?.now).toBe("merging");
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.orchestrator.checkMerges(later(HOLD_OFFLINE_MS - 60_000));
    // The same machine does the third run, which is told nothing while it is away and keeps waiting.
    expect(run(h, third)).toMatchObject({ state: "merging", merge: { waits_for: second } });
  });
});

describe("a runner that is gone for a moment", () => {
  it("does not end a run that waited longer than 60 minutes for its turn", () => {
    const h = harness();
    const [first, second, third] = [ready(h), ready(h), ready(h)];
    h.orchestrator.checkMerges(later());
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS + 1_000));
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS + 1_000));
    expect(run(h, first).state).toBe("needs_attention");
    expect(merges(h).at(-1)?.run_id).toBe(second);
    expect(run(h, third).merge).toMatchObject({ waits_for: second });

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + MERGE_WAIT_MS + 3 * 60_000 });
    try {
      h.orchestrator.runnerHeartbeat("m1", { type: "heartbeat", ts: new Date().toISOString(), active_runs: [first, second, third] });
      h.orchestrator.runnerClosed(h.conn, "m1");
      h.orchestrator.checkMerges(Date.now() + 5_000);
      expect(run(h, third).state).toBe("merging");
      // Gone for the whole time limit, it goes to a person.
      h.orchestrator.checkMerges(Date.now() + MERGE_WAIT_MS + 1_000);
      expect(run(h, third).state).toBe("needs_attention");
    } finally {
      vi.useRealTimers();
    }
  });
});

// The clock of the server, so that stored events and the checks of the merge agree.
function onClock(test: (at: (minutes: number) => void) => void): void {
  const start = Date.now();
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  try {
    test((minutes) => vi.setSystemTime(start + minutes * 60_000));
  } finally {
    vi.useRealTimers();
  }
}

const pending = (h: Harness, id: string): void => {
  const command = merges(h).findLast((c) => c.run_id === id) as MergeCommand;
  const target = command.repos[0] as MergeCommand["repos"][number];
  h.emit(id, { type: "merge.finished", command_id: command.command_id as string, kind: "delivery", state: "waiting", repos: [{ repo: target.repo, commit_sha: target.commit_sha, state: "waiting", code: "checks_pending" }] });
};
const moved = (h: Harness, id: string, head: string): void => {
  const command = merges(h).findLast((c) => c.run_id === id) as MergeCommand;
  const target = command.repos[0] as MergeCommand["repos"][number];
  h.emit(id, { type: "merge.finished", command_id: command.command_id as string, kind: "delivery", state: "refused", repos: [{ repo: target.repo, commit_sha: target.commit_sha, state: "refused", code: "base_moved", base_sha_now: head }] });
};
const HEAD = "7".repeat(40);

describe("the time limit of a turn", () => {
  it("holds the others for 60 minutes at most, and the checks after a base merge have their whole time", () => {
    onClock((at) => {
      const h = harness();
      const first = ready(h);
      at(0.5);
      const second = ready(h);
      at(2);
      h.orchestrator.checkMerges();
      pending(h, first);
      at(40);
      h.orchestrator.checkMerges();
      moved(h, first, HEAD);
      at(50);
      throughBaseMerge(h, first, HEAD);
      at(55);
      h.orchestrator.checkMerges();
      pending(h, first);
      at(61);
      h.orchestrator.checkMerges();
      expect(run(h, second).merge).toMatchObject({ waits_for: first });
      // The command of that minute is answered too, so only the turn could hold the other run back.
      pending(h, first);
      at(63);
      h.orchestrator.checkMerges();
      h.orchestrator.checkMerges();
      expect(merges(h).at(-1)?.run_id).toBe(second);
      expect(run(h, first).state).toBe("merging");
      // Its own time began with this merge step, and stands still behind the other run.
      pending(h, second);
      at(100);
      h.orchestrator.checkMerges();
      expect(run(h, first)).toMatchObject({ state: "merging", merge: { waits_for: second } });
    });
  });

  it("stands still while the run waits behind a revert, also after a recheck with its machine gone", () => {
    onClock((at) => {
      const h = harness();
      const first = ready(h);
      const solar = forge(h);
      at(2);
      h.orchestrator.checkMerges();
      solar.receive();
      solar.finish(h.tree?.(1) as string);
      const second = ready(h);
      at(4);
      h.orchestrator.checkMerges();
      moved(h, second, HEAD);
      // A revert is asked for while the run takes the new base in: it goes first.
      h.orchestrator.requestRevert(first, { person: h.person(), actor: { login: "0123abcd", name: "Dana" } });
      const command = h.take("change_request.revert").command as Extract<Command, { type: "change_request.revert" }>;
      h.emit(first, { type: "revert.finished", command_id: command.command_id, ok: true, branch: command.branch, commit_sha: "a".repeat(40), base_sha: HEAD, tree: "9".repeat(40), pr_url: "https://github.com/acme/solar/pull/8" });
      h.orchestrator.runnerClosed(h.conn, "m1");
      at(10);
      h.connect(CAPABILITIES);
      throughBaseMerge(h, second, HEAD);
      at(12);
      h.orchestrator.checkMerges();
      h.orchestrator.checkMerges();
      expect(run(h, second).merge).toMatchObject({ waits_for: first });
      // The checks of the revert are slow, and the turn of the run began more than 60 minutes ago.
      at(64.5);
      h.orchestrator.checkMerges();
      expect(run(h, second)).toMatchObject({ state: "merging", merge: { waits_for: first } });
      at(66);
      h.orchestrator.checkMerges();
      h.orchestrator.checkMerges();
      expect(run(h, first).revert).toMatchObject({ held: true });
      at(69);
      h.orchestrator.checkMerges();
      expect(merges(h).at(-1)).toMatchObject({ run_id: second, kind: "delivery" });
      expect(run(h, second).state).toBe("merging");
    });
  });

  it("counts the two minutes of a stopped command from the stop", () => {
    onClock((at) => {
      const h = harness();
      const first = ready(h);
      at(0.5);
      const second = ready(h);
      at(2);
      h.orchestrator.checkMerges();
      at(20);
      h.orchestrator.stop(first);
      at(21.9);
      h.orchestrator.checkMerges();
      expect(merges(h).map((c) => c.run_id)).toEqual([first]);
      at(22.1);
      h.orchestrator.checkMerges();
      expect(merges(h).map((c) => c.run_id)).toEqual([first, second]);
    });
  });
});

describe("the turn of a run in its recheck", () => {
  const since = Date.parse("2026-01-01T00:00:00.000Z");
  const turns = (nowAfter: number, connected: boolean) =>
    mergeTurns([{ id: "a", state: "running", machine_id: "m2", base_merge: { count: 0, now: "checking" } } as Run], {
      now_ms: since + nowAfter,
      facts: () => ({ turn_since: new Date(since).toISOString(), turn_paused_ms: 0, stop_requested: false, base_merge: { request: { repo: "acme/solar" } } }) as Facts,
      events: () => [],
      automatic: () => undefined,
      online: () => connected,
      heard_ms: () => since,
    });

  it("is passed on when its machine is not heard for five minutes", () => {
    expect(turns(HOLD_OFFLINE_MS - 1, false)).toMatchObject([{ holds: true, online: true }]);
    expect(turns(HOLD_OFFLINE_MS, false)).toMatchObject([{ online: false }]);
    expect(turns(HOLD_OFFLINE_MS, true)).toMatchObject([{ online: true }]);
    expect(turns(MERGE_WAIT_MS, true)).toEqual([]);
  });
});

describe("a workspace run behind a merge", () => {
  it("goes to a person as soon as that merge is done, without a command", () => {
    const h = shop();
    allOn(h);
    const first = wsMerging(h, {}, false);
    const second = wsMerging(h, {}, false);
    const command = wsMergeCommand(h);
    h.orchestrator.checkMerges(later());
    expect(run(h, second).merge).toMatchObject({ waits_for: first });
    wsAnswer(h, first, command, ["merged", "merged", "merged"]);
    expect(run(h, first).state).toBe("delivered");
    h.orchestrator.checkMerges(later());
    expect(run(h, second)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("cannot take a new base into a workspace run") });
    expect(merges(h)).toHaveLength(1);
  });
});

describe("what went into a repo of a waiting run", () => {
  const at = "2026-01-01T10:00:00.000Z";
  const facts = () => ({ merge: { request: { repos: [{ repo: "acme/web" }] } } }) as unknown as Facts;
  const revertEvent = (repo: string, project: string) => ({ origin: "orchestrator", ts: at, event: { type: "revert.requested", repo, project: { path: project }, command_id: repo } }) as unknown as EventEnvelope;
  const events = () => [revertEvent("docs", "acme/docs")];
  const ahead = { id: "a", workspace: "shop", change_requests: [{ repo: "docs", merge: { state: "merged" }, revert: { state: "merged", merged_at: "2026-01-01T11:00:00.000Z" } }] } as unknown as Run;

  it("counts a revert only for a run that has its repo", () => {
    expect(mergedInto(["acme/web", "acme/api"], ahead, at, { facts, events })).toBe(false);
    expect(mergedInto(["Acme/Docs"], ahead, at, { facts, events })).toBe(true);
    expect(mergedInto(["acme/docs"], ahead, "2026-01-01T12:00:00.000Z", { facts, events })).toBe(false);
  });

  it("counts a delivery only for a run that has one of its repos", () => {
    const delivered = { id: "b", workspace: "shop", merge: { state: "merged", at: "2026-01-01T11:00:00.000Z" } } as unknown as Run;
    expect(mergedInto(["acme/web"], delivered, at, { facts, events: () => [] })).toBe(true);
    expect(mergedInto(["acme/api"], delivered, at, { facts, events: () => [] })).toBe(false);
  });
});

describe("whose turn it is", () => {
  const turnOf = (run_id: string, over: Partial<MergeTurn> = {}): MergeTurn => ({ run_id, revert: false, open: false, holds: false, started: false, since: "2026-01-01T00:00:00.000Z", online: true, projects: ["acme/solar"], ...over });
  const newer = { since: "2026-01-02T00:00:00.000Z" };

  it("goes by the forge project, not by the alias, and the oldest is first", () => {
    expect(aheadOf(turnOf("b", newer), [turnOf("a", { projects: ["Acme/Solar"] })])).toBe("a");
    expect(aheadOf(turnOf("a"), [turnOf("b", newer)])).toBeUndefined();
    expect(aheadOf(turnOf("b", newer), [turnOf("a", { projects: ["acme/other"] })])).toBeUndefined();
    expect(aheadOf(turnOf("b", { ...newer, projects: ["acme/x", "acme/solar"] }), [turnOf("a")])).toBe("a");
  });

  it("is that of a sent command, also of a newer run or an offline machine", () => {
    expect(aheadOf(turnOf("a"), [turnOf("b", { ...newer, open: true, online: false })])).toBe("b");
  });

  it("is not held by a run whose machine is offline and has no command at the forge", () => {
    expect(aheadOf(turnOf("b", newer), [turnOf("a", { online: false, started: true })])).toBeUndefined();
  });

  it("stays with the run that keeps it, except for a revert", () => {
    expect(aheadOf(turnOf("a", { started: true }), [turnOf("b", { ...newer, holds: true })])).toBe("b");
    expect(aheadOf(turnOf("a", { holds: true }), [turnOf("b", { ...newer, revert: true })])).toBe("b");
  });

  it("does not pass over a run that waits for another project, so that a run of two repos comes through", () => {
    const x = turnOf("a", { projects: ["acme/x"], open: true });
    const both = turnOf("w", { ...newer, projects: ["acme/x", "acme/y"] });
    const y = turnOf("b", { since: "2026-01-03T00:00:00.000Z", projects: ["acme/y"] });
    expect(aheadOf(y, [x, both])).toBe("w");
    expect(aheadOf(both, [x, y])).toBe("a");
  });

  it("goes to a revert, then to the run that waits for the forge already", () => {
    expect(aheadOf(turnOf("a"), [turnOf("b", { ...newer, started: true })])).toBe("b");
    expect(aheadOf(turnOf("a", { started: true }), [turnOf("b", { ...newer, revert: true })])).toBe("b");
    expect(aheadOf(turnOf("b", { ...newer, revert: true }), [turnOf("a", { started: true })])).toBeUndefined();
  });
});
