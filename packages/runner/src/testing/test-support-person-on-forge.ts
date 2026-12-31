// The real runner carries out the commands of the real server, on a bare repository and a forge that a person uses too.

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { CHANGE_REQUEST_CHECK, type Command, type Event, type Run } from "@brt/protocol";
import { createFakeDriver } from "@brt/testkit";
import { MERGE_GAP_MS } from "../../../server/src/delivery/automatic.ts";
import { Harness, IMPL, fence, turn } from "../../../server/src/testing/test-support-delivery.ts";
import { createRunner, type Runner } from "../runs/runner.ts";
import { RUN_RECORD } from "../runs/run-record.ts";
import { disk } from "./test-support-disk.ts";
import { LiveForge } from "./test-support-forge.ts";
import { FakeHub, TOKEN, gitT, must, waitFor } from "./test-support.ts";
import { removeTree } from "../workspace/workspace.ts";

export const BRANCH = "feature/GH-12";
export const ON = { loginRequired: true, autoDeliveryOn: true };
export type Frame = { command_id: string; command: Command };

export class Joined {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "brt-person-")));
  readonly hub = new FakeHub();
  readonly forge: LiveForge;
  readonly ssh: string;
  readonly bare: string;
  readonly seed = join(this.root, "seed");
  h!: Harness;
  id = "";
  runner!: Runner;
  #next = 0;
  #passed = 0;
  #reviews = 0;
  #implements = 0;
  // The implement session changes nothing.
  frozen = false;
  // How many of the next reviews find a blocker.
  blockers = 0;
  readonly #seen = new Set<string>();

  constructor(ssh: string) {
    this.ssh = ssh;
    this.bare = join(ssh, "acme", "solar.git");
    mkdirSync(join(ssh, "acme"), { recursive: true });
    mkdirSync(this.seed);
    gitT(this.seed, "init", "-q", "-b", "main");
    this.base("a.txt", false);
    gitT(this.root, "clone", "-q", "--bare", this.seed, this.bare);
    gitT(this.seed, "remote", "add", "origin", this.bare);
    const source = join(this.root, "solar");
    gitT(this.root, "clone", "-q", this.bare, source);
    gitT(source, "remote", "set-url", "origin", "git@github.com:acme/solar.git");
    const ws = join(this.root, "ws", "agent-docs");
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "workflow.env"), 'DEFAULT_BRANCH="main"\nTICKET_KEY="GH"\nREPOS=(\n  "solar|solar|acme/solar"\n)\n');
    writeFileSync(join(ws, "gates.json"), JSON.stringify({ solar: { gates: [{ id: "test", cmd: "true" }] } }));
    this.forge = new LiveForge(join(this.root, "bin"), this.bare, "acme/solar", BRANCH);
    this.start(source);
  }

  start(source = join(this.root, "solar")): void {
    this.runner = createRunner({
      sandbox: null,
      config: { server_url: this.hub.url, token: TOKEN, machine_id: "m1", hostname: "h", labels: [], state_dir: join(this.root, "state"), capacity: 2, workspace_ttl_days: 7, fetch_timeout_ms: 5000 },
      repos: new Map([["solar", source]]),
      workspace_root: join(this.root, "ws"),
      gh: this.forge.bin,
      driver: createFakeDriver({ messages: [] }),
      hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
      log: () => {},
    });
    this.runner.start();
  }

  // Somebody else's commit on the base branch.
  base(path: string, push = true): void {
    if (push) gitT(this.seed, "pull", "-q", "origin", "main");
    writeFileSync(join(this.seed, path), `${path}\n`);
    gitT(this.seed, "add", ".");
    gitT(this.seed, "commit", "-q", "-m", path);
    if (push) gitT(this.seed, "push", "-q", "origin", "HEAD:refs/heads/main");
  }

  capabilities(): string[] | undefined {
    return this.hub.frames.find((f) => f.type === "hello")?.capabilities;
  }

  // capabilities: what the runner says in its hello, as the server gets it.
  async run(capabilities: (own: string[]) => string[] = (own) => own, path = join(this.root, "server.sqlite")): Promise<void> {
    await waitFor(() => this.capabilities() !== undefined, undefined, "the hello of the runner");
    this.h = new Harness(path, ON, capabilities(must(this.capabilities())));
    this.h.switchOn();
    this.id = this.h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_number: 12, labels: [], limits: {}, priority: 0 }).id;
  }

  get state(): Run {
    return must(this.h.store.getRun(this.id));
  }

  // What the runner stored for the server since the last time. No sandbox runs here, so its report is filled in.
  #forward(): void {
    const events = this.hub.events(this.id);
    for (; this.#passed < events.length; this.#passed++) {
      const envelope = must(events[this.#passed]);
      const event = envelope.event.type === "gates.finished" ? { ...envelope.event, sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: true, gate_net: "proxy" as const, gate_cache: "overlay" as const } : envelope.event;
      this.h.emit(this.id, event as Event, envelope.session_id);
    }
  }

  // The sessions are played, everything else is done by the runner. Stops before the first command that `at` names.
  async until(at?: (command: Command) => boolean): Promise<boolean> {
    for (;;) {
      await this.#settle();
      const frame = this.h.sent[this.#next] as (Frame & { type: string }) | undefined;
      if (frame === undefined) return false;
      // Also a command that a new connection gets again.
      if (frame.type !== "command" || this.#seen.has(frame.command_id)) {
        this.#next += 1;
        continue;
      }
      if (at?.(frame.command) === true) return true;
      this.#next += 1;
      this.#seen.add(frame.command_id);
      await this.#carryOut(frame);
    }
  }

  async #settle(): Promise<void> {
    const waits: Partial<Record<Command["type"], string>> = { "run.start": "workspace.prepared", "gates.run": "gates.finished", "run.deliver": "delivery.finished", "run.merge_base": "base.merged", "change_request.merge": "merge.finished" };
    const last = this.#open === undefined ? undefined : waits[this.#open.type];
    if (last !== undefined) await waitFor(() => this.hub.events(this.id).slice(this.#passed).some((e) => e.event.type === last), undefined, last);
    this.#open = undefined;
    this.#forward();
  }
  #open: Command | undefined;

  async #carryOut(frame: Frame): Promise<void> {
    const { h, id } = this;
    const { command } = frame;
    if (command.type === "session.start" || command.type === "session.send" || command.type === "session.end") {
      h.orchestrator.runnerCommandResult({ type: "command.result", command_id: frame.command_id, ok: true });
      if (command.type === "session.end") h.emit(id, { type: "session.ended", outcome: "closed" }, command.session_id);
      else if (command.type === "session.send" || command.stage === "implement") {
        writeFileSync(join(this.root, "state", "runs", id, "solar", "ok.txt"), `ok ${this.frozen ? this.#implements : ++this.#implements}\n`);
        if (command.type === "session.start") h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, IMPL);
        turn(h, id, IMPL, fence({ summary: "Added a file.", commit_subject: "add a file", open_decisions: [] }));
      } else {
        const sid = `s-rev${++this.#reviews}`;
        h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, sid);
        turn(h, id, sid, fence({ summary: "Read.", findings: this.blockers > 0 && this.blockers-- > 0 ? [{ severity: "blocker", title: "Wrong", body: "b" }] : [] }));
      }
      return;
    }
    const result = await this.hub.command(frame.command_id, command);
    if (result.ok) this.#open = command;
    // The runner reports the workspace before it answers run.start.
    if (command.type === "run.start") await this.#settle();
    h.orchestrator.runnerCommandResult(result);
  }

  // To `merging`, and the base branch moves right before the first merge command.
  async toBaseMoved(): Promise<void> {
    await this.until();
    expect(this.state).toMatchObject({ state: "merging" });
    this.base("base.txt");
    this.time();
  }
  // A person merges the pull request after the runner looked at it, when it fetches the new base.
  mergeOnFetch(): void {
    writeFileSync(join(this.ssh, "on-fetch.sh"), this.forge.mergeScript());
  }
  // The process of the runner ends while it carries out the next command, as soon as `reached` exists: the next process finds
  // what is on the disk then. `release` lets the hanging call go.
  async crash(reached: string, release: string): Promise<void> {
    const { command_id, command } = this.h.sent[this.#next] as unknown as Frame;
    this.h.orchestrator.runnerCommandResult(await this.hub.command(command_id, command));
    await waitFor(() => existsSync(reached), 15_000, "the call that hangs");
    const state = join(this.root, "state");
    const stored = this.hub.stored.get(this.id);
    const seqs = new Set(stored?.keys());
    cpSync(state, join(this.root, "snap"), { recursive: true, verbatimSymlinks: true });
    writeFileSync(release, "");
    await this.runner.stop();
    removeTree(state);
    cpSync(join(this.root, "snap"), state, { recursive: true, verbatimSymlinks: true });
    for (const seq of [...(stored?.keys() ?? [])]) if (!seqs.has(seq)) stored?.delete(seq);
    this.start();
  }
  // The process of the runner ends right after its nth write for the next command, whose last event is `last`: the next
  // process and the forge go on from that moment. false: the runner writes less often.
  async endsAfterWrite(n: number, last: Event["type"], edit: (record: string) => string = (record) => record): Promise<boolean> {
    const { command_id, command } = this.h.sent[this.#next] as unknown as Frame;
    const state = join(this.root, "state");
    const forge = join(this.root, "bin");
    const places: [string, string][] = [[state, join(this.root, "snap")], [this.bare, join(this.root, "snap-bare")], [forge, join(this.root, "snap-bin")]];
    const seen = this.hub.events(this.id).length;
    const stored = this.hub.stored.get(this.id);
    // A late ack of an earlier event writes too, and would move the count.
    await waitFor(() => !existsSync(join(state, "spool", `${this.id}.jsonl`)), undefined, "the acks of the earlier events");
    let seqs: Set<number> | undefined;
    let left = n;
    disk.written = (path) => {
      if (!path.startsWith(`${state}/`) || seqs !== undefined || --left > 0) return;
      seqs = new Set(stored?.keys());
      for (const [from, to] of places) cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    };
    try {
      const result = await this.hub.command(command_id, command);
      await waitFor(() => this.hub.events(this.id).slice(seen).some((e) => e.event.type === last), 15_000, last);
      await this.runner.stop();
      if (seqs === undefined) return false;
      for (const [from, to] of places) {
        removeTree(from);
        cpSync(to, from, { recursive: true, verbatimSymlinks: true });
      }
      const record = join(state, "runs", this.id, RUN_RECORD);
      writeFileSync(record, edit(readFileSync(record, "utf8")));
      for (const seq of [...(stored?.keys() ?? [])]) if (!seqs.has(seq)) stored?.delete(seq);
      if (readFileSync(join(state, "commands.jsonl"), "utf8").includes(command_id)) this.h.orchestrator.runnerCommandResult(result);
      // What the hub acknowledged is stored at the server.
      this.#forward();
    } finally {
      disk.written = undefined;
    }
    this.start();
    return true;
  }
  // The server sends the open command again to the new process of the runner.
  again(): void {
    this.#seen.clear();
    this.h.orchestrator.runnerClosed(this.h.conn, "m1");
    this.h.instance = "p2";
    const at = this.h.sent.length;
    this.h.connect(must(this.capabilities()));
    this.#next = at;
  }
  // The runner carries out the next command, and the server does not hear of its end before hear().
  async unheard(last: Event["type"]): Promise<void> {
    const { command_id, command } = this.h.sent[this.#next] as unknown as Frame;
    const seen = this.hub.events(this.id).length;
    this.h.orchestrator.runnerCommandResult(await this.hub.command(command_id, command));
    await waitFor(() => this.hub.events(this.id).slice(seen).some((e) => e.event.type === last), 15_000, last);
  }
  hear(): void {
    this.#forward();
  }
  neverHears(): void {
    this.#passed = this.hub.events(this.id).length;
  }
  // The next process of the server, on the same database.
  serverRestarts(): void {
    this.h.restart();
    this.#next = 0;
    this.h.connect(must(this.capabilities()));
  }
  time(): void {
    this.h.orchestrator.checkMerges(Date.now() + MERGE_GAP_MS + 1_000);
  }

  async close(): Promise<void> {
    await this.runner.stop();
    await this.hub.close();
    removeTree(this.root);
    rmSync(this.bare, { recursive: true, force: true });
  }
}

export const MOMENTS: [string, (command: Command) => boolean][] = [
  ["while the checks run again", (c) => c.type === "gates.run" && c.round > 1],
  ["after the checks, before the second delivery", (c) => c.type === "run.deliver"],
];
export const LINK = "https://github.com/acme/solar/pull/7";
export const OLDER = (own: string[]): string[] => own.filter((word) => word !== CHANGE_REQUEST_CHECK);

// The steps of the tests in which a person acts while brt takes in the new base.
export function actSteps(get: () => Joined) {
  const finish = async (): Promise<void> => {
    const j = get();
    await j.until();
    for (let i = 0; i < 3; i++) {
      j.time();
      await j.until();
    }
  };
  // What the runner did to the forge by itself.
  const done = () => {
    const j = get();
    return { branch: j.forge.ref(BRANCH), prs: j.forge.prs().length, merges: j.forge.calls("pr merge").length };
  };
  // Plays up to `at`, lets the person act, and goes on to the end.
  const acts = async (at: (command: Command) => boolean, act: () => void): Promise<ReturnType<typeof done>> => {
    const j = get();
    await j.run();
    await j.toBaseMoved();
    if (!(await j.until(at))) {
      j.time();
      expect(await j.until(at)).toBe(true);
    }
    act();
    const before = done();
    await finish();
    return before;
  };
  const reason = () => get().h.events(get().id).flatMap((e) => (e.type === "run.state_changed" ? [e.reason] : [])).at(-1);
  const first = () => get().h.events(get().id).flatMap((e) => (e.type === "delivery.finished" && e.ok ? [must(e.commit_sha)] : []))[0] as string;
  return { finish, done, acts, reason, first };
}

// For the tests in which the runner ends after one of its writes.
export function writeSteps(ssh: string) {
  const settle = async (j: Joined): Promise<void> => {
    await j.until();
    for (let i = 0; i < 4; i++) {
      j.time();
      await j.until();
    }
  };
  // Every write in turn, each on a run of its own.
  const everyWrite = async (last: Event["type"], ready: (j: Joined) => Promise<void>, check: (j: Joined, n: number) => void, edit?: (record: string) => string): Promise<number> => {
    for (let n = 1; ; n++) {
      const j = new Joined(ssh);
      try {
        await j.run();
        await ready(j);
        if (!(await j.endsAfterWrite(n, last, edit))) {
          // Without the watcher of the writes, no write is seen and the loop would pass without a case.
          expect(n, "no write of the runner was seen").toBeGreaterThan(1);
          return n - 1;
        }
        j.again();
        await settle(j);
        check(j, n);
      } catch (err) {
        throw new Error(`write ${n}: ${j.state.state} ${j.state.attention_reason ?? ""}: ${String(err)}`, { cause: err });
      } finally {
        await j.close();
      }
    }
  };
  const to = async (j: Joined, type: Command["type"]): Promise<void> => {
    if (await j.until((c) => c.type === type)) return;
    j.time();
    expect(await j.until((c) => c.type === type)).toBe(true);
  };
  const commits = (j: Joined): number => Number(gitT(j.bare, "rev-list", "--count", `main..${BRANCH}`));
  const REFUSES = 'else if (call === "pr create") end("HTTP 502", 1);\nelse if (call === "never") {';
  const CREATES = 'else if (call === "pr create") {';
  // The first delivery failed at its pull request, and a person approves the same change.
  const approvedAgain = async (j: Joined): Promise<void> => {
    j.forge.patch(CREATES, REFUSES);
    await j.until();
    expect(j.state.state).toBe("needs_attention");
    j.h.orchestrator.evaluate(j.id, { decision: "approve", override: false, tree: must(j.h.orchestrator.evidence(j.id).tree) });
    await to(j, "run.deliver");
  };
  const older = (record: string): string => record.replaceAll(/,\s*"command_id": "[^"]*:deliver:[^"]*"/g, "");
  return { everyWrite, to, commits, REFUSES, CREATES, approvedAgain, older };
}
